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
        -v "${EXTRACTED_BUNDLE}:/opt/vplatform:ro" \
        "${image}" \
        bash -euo pipefail -c '
            echo "container_os=$(cat /etc/os-release | grep PRETTY_NAME | head -n 1 || uname -a)"
            echo "container_glibc=$(ldd --version 2>&1 | head -n 1 || echo unknown)"
            OUT="$(/opt/vplatform/vplatform --selfcheck)"
            echo "selfcheck=${OUT}"
            echo "${OUT}" | grep -q "VP-SELFCHECK ok=1"
            echo "${OUT}" | grep -q "tcp_listeners=0"
            echo "${OUT}" | grep -q "loader=/opt/vplatform/runtime/"
            echo "${OUT}" | grep -q "libc=/opt/vplatform/runtime/lib/"

            SENTINEL="/opt/eda/legacy/lib"
            CLEAN_OUT="$(LD_LIBRARY_PATH="${SENTINEL}" /opt/vplatform/vplatform --selfcheck)"
            echo "clean_selfcheck=${CLEAN_OUT}"
            echo "${CLEAN_OUT}" | grep -q "clean_ld_library_path=${SENTINEL}"
            if echo "${CLEAN_OUT}" | grep -q "clean_ld_library_path=.*/opt/vplatform/runtime"; then
                echo "FAIL: runtime path leaked into HostCleanEnv" >&2
                exit 1
            fi
            echo "HOSTMATRIX_PASS=1"
        ' | tee "${log_file}"
}

run_distro_check "centos7" "centos:7"
if [[ "${CENTOS7_ONLY}" -eq 0 ]]; then
    run_distro_check "ubuntu2404" "ubuntu:24.04"
fi

echo "==> hostmatrix verification PASSED"
