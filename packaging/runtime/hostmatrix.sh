#!/usr/bin/env bash
set -euo pipefail

# Executes clean-room `verify-runtime.sh` inside Linux distribution containers
# to prove that the high-version private runtime bundle built on modern Ubuntu
# executes cleanly on legacy CentOS 7.9 (glibc 2.17) as well as Ubuntu 24.04.
#
# Usage:
#   bash packaging/runtime/hostmatrix.sh               # CentOS 7 + Ubuntu 24.04
#   bash packaging/runtime/hostmatrix.sh --centos7-only

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

CENTOS7_ONLY=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --centos7-only)
            CENTOS7_ONLY=1
            shift
            ;;
        -h|--help)
            echo "Usage: $0 [--centos7-only]" >&2
            exit 0
            ;;
        *)
            echo "error: unknown argument: $1" >&2
            exit 2
            ;;
    esac
done

VERSION="$(awk -F'"' '/^version = /{print $2; exit}' Cargo.toml)"
OUT_ROOT="${REPO_ROOT}/packaging/runtime/out"
ARCHIVE="${OUT_ROOT}/vplatform-${VERSION}-linux-x86_64.tar.zst"
EVIDENCE_DIR="${OUT_ROOT}/evidence"

if [[ ! -f "${ARCHIVE}" ]]; then
    echo "error: runtime archive not found at ${ARCHIVE}; run packaging/runtime/build.sh first" >&2
    exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
    echo "error: docker is required for hostmatrix container verification" >&2
    exit 1
fi
if ! docker info >/dev/null 2>&1; then
    echo "error: docker daemon is not reachable" >&2
    exit 1
fi

mkdir -p "${EVIDENCE_DIR}"

# Note: CentOS 7 stock image lacks `zstd`, so we extract on host into a clean-room
# temp directory mounted read-only inside the container, ensuring the container runs
# strictly against the extracted bundle's private ld-linux + glibc with zero host tools.
TMP_EXTRACT="$(mktemp -d "${TMPDIR:-/tmp}/vp-hostmatrix-XXXXXX")"
trap 'rm -rf "${TMP_EXTRACT}"' EXIT
zstd -d -c "${ARCHIVE}" | tar -xf - -C "${TMP_EXTRACT}"
EXTRACTED_BUNDLE="${TMP_EXTRACT}/vplatform-${VERSION}-linux-x86_64"

run_distro_check() {
    local label="$1"
    local image="$2"
    local log_file="${EVIDENCE_DIR}/hostmatrix-${label}.log"

    echo "==> [hostmatrix] Testing portable bundle inside ${image} (${label})..."
    docker run --rm --network=none \
        --user "$(id -u):$(id -g)" \
        -e HOME=/tmp \
        -v "${EXTRACTED_BUNDLE}:/opt/vplatform:ro" \
        "${image}" \
        bash -euo pipefail -c '
            echo "container_uid=$(id -u) container_gid=$(id -g)"
            echo "container_os=$(awk -F= "/^PRETTY_NAME=/{print \$2}" /etc/os-release)"
            echo "container_glibc=$(ldd --version 2>&1 | awk "NR==1")"

            # 1. Verify private dynamic loader, bundled libc, and 0 TCP ports via --selfcheck.
            OUT="$(/opt/vplatform/vplatform --selfcheck)"
            echo "selfcheck=${OUT}"
            echo "${OUT}" | grep -q "VP-SELFCHECK ok=1"
            echo "${OUT}" | grep -q "tcp_listeners=0"
            echo "${OUT}" | grep -q "loader=/opt/vplatform/runtime/"
            echo "${OUT}" | grep -q "libc=/opt/vplatform/runtime/lib/"

            # 2. Verify HostCleanEnv restores sentinel host LD_LIBRARY_PATH with zero runtime leak.
            SENTINEL="/opt/eda/legacy/lib"
            CLEAN_OUT="$(LD_LIBRARY_PATH="${SENTINEL}" /opt/vplatform/vplatform --selfcheck)"
            echo "clean_selfcheck=${CLEAN_OUT}"
            echo "${CLEAN_OUT}" | grep -q "clean_ld_library_path=${SENTINEL}"
            if echo "${CLEAN_OUT}" | grep -q "clean_ld_library_path=.*/opt/vplatform/runtime"; then
                echo "FAIL: runtime path leaked into HostCleanEnv" >&2
                exit 1
            fi

            # 3. Verify headless JSON-RPC: host/ping + PlatformBundled modern ELF task + HostClean native task.
            send_frame() {
                local body="$1"
                printf "Content-Length: %d\r\n\r\n%s" "${#body}" "${body}"
            }
            PING_BODY="{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"host/ping\",\"params\":{}}"
            BUNDLED_TASK="{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"host/task.spawn\",\"params\":{\"task_id\":\"t-bundled\",\"label\":\"modern-elf\",\"owner_plugin_id\":\"vp-smoke\",\"command\":\"/opt/vplatform/bin/vplatform-host\",\"args\":[\"selfcheck\"],\"env_mode\":\"platform-bundled\"}}"
            CLEAN_TASK="{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"host/task.spawn\",\"params\":{\"task_id\":\"t-clean\",\"label\":\"host-native\",\"owner_plugin_id\":\"vp-smoke\",\"command\":\"/usr/bin/env\",\"args\":[],\"env_mode\":\"host-clean\"}}"

            RPC_OUT="$({
                send_frame "${PING_BODY}"
                send_frame "${BUNDLED_TASK}"
                send_frame "${CLEAN_TASK}"
                sleep 1
            } | LD_LIBRARY_PATH="${SENTINEL}" /opt/vplatform/vplatform --headless)"
            echo "headless_rpc_bytes=${#RPC_OUT}"
            echo "${RPC_OUT}" | grep -q "\"ok\":true"
            echo "${RPC_OUT}" | grep -q "\"tcp_listeners\":0"
            echo "${RPC_OUT}" | grep -Eq "\"exit_code\":0.*\"state\":\"exited\".*\"task_id\":\"t-bundled\""
            echo "${RPC_OUT}" | grep -Eq "\"exit_code\":0.*\"state\":\"exited\".*\"task_id\":\"t-clean\""
            echo "${RPC_OUT}" | grep -Eq "\"task_id\":\"t-bundled\".*VP-SELFCHECK ok=1"
            echo "${RPC_OUT}" | grep -Eq "\"task_id\":\"t-clean\".*LD_LIBRARY_PATH=/opt/eda/legacy/lib"
            echo "HOSTMATRIX_PASS=1"
        ' | tee "${log_file}"
}

run_distro_check "centos7" "centos:7"
if [[ "${CENTOS7_ONLY}" -eq 0 ]]; then
    run_distro_check "ubuntu2404" "ubuntu:24.04"
fi

echo "==> hostmatrix verification PASSED"
