#!/usr/bin/env bash
set -euo pipefail

# Clean-room fail-closed verifier for the portable high-version Linux runtime archive.
# Extracts vplatform-<ver>-linux-x86_64.tar.zst into an isolated temporary directory
# and writes 4 machine-checkable proof logs into packaging/runtime/out/evidence/:
#   01-proc-maps.log         : Private loader & libc strictly inside <bundle>/runtime/
#   02-zero-port.log         : 0 listening TCP sockets in selfcheck AND headless JSON-RPC ping
#   03-host-clean-env.log    : HostCleanEnv restores sentinel host LD_LIBRARY_PATH with 0 runtime leaks
#   04-negative-control.log  : Leak detector fails closed on synthetic runtime-polluted LD_LIBRARY_PATH

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

VERSION="$(awk -F'"' '/^version = /{print $2; exit}' Cargo.toml)"
OUT_ROOT="${REPO_ROOT}/packaging/runtime/out"
ARCHIVE="${1:-${OUT_ROOT}/vplatform-${VERSION}-linux-x86_64.tar.zst}"
EVIDENCE_DIR="${2:-${OUT_ROOT}/evidence}"

if [[ ! -f "${ARCHIVE}" ]]; then
    echo "error: runtime archive not found at ${ARCHIVE}; run packaging/runtime/build.sh first" >&2
    exit 1
fi

mkdir -p "${EVIDENCE_DIR}"
TMP_EXTRACT="$(mktemp -d "${TMPDIR:-/tmp}/vp-runtime-verify-XXXXXX")"
trap 'rm -rf "${TMP_EXTRACT}"' EXIT

echo "==> Extracting ${ARCHIVE} into clean-room dir ${TMP_EXTRACT}..."
zstd -d -c "${ARCHIVE}" | tar -xf - -C "${TMP_EXTRACT}"

BUNDLE_DIR="${TMP_EXTRACT}/vplatform-${VERSION}-linux-x86_64"
CANON_BUNDLE="$(cd -- "${BUNDLE_DIR}" && pwd -P)"
CANON_RUNTIME="${CANON_BUNDLE}/runtime"

if [[ ! -x "${CANON_BUNDLE}/vplatform" ]]; then
    echo "error: extracted bundle missing executable vplatform launcher" >&2
    exit 1
fi

extract_kv() {
    local line="$1"
    local key="$2"
    echo "${line}" | tr ' ' '\n' | awk -F'=' -v k="${key}" '$1 == k {sub(/^[^=]*=/, ""); print; exit}'
}

assert_no_runtime_leak() {
    local ld_val="$1"
    local runtime_prefix="$2"
    if [[ -n "${runtime_prefix}" && "${ld_val}" == *"${runtime_prefix}"* ]]; then
        echo "FAIL: HostCleanEnv leak detected: runtime prefix '${runtime_prefix}' found in '${ld_val}'" >&2
        return 1
    fi
    return 0
}

# ---------------- Proof 1: /proc/<pid>/maps private loader & libc isolation ----------------
echo "==> [verify 1/4] Private dynamic loader & libc isolation (/proc/<pid>/maps)"
SC_OUT="$("${CANON_BUNDLE}/vplatform" --selfcheck)"
{
    echo "host_glibc=$(ldd --version 2>&1 | head -n 1 || echo unknown)"
    echo "bundle_dir=${CANON_BUNDLE}"
    echo "selfcheck_output=${SC_OUT}"
} > "${EVIDENCE_DIR}/01-proc-maps.log"

SC_OK="$(extract_kv "${SC_OUT}" ok)"
SC_LOADER="$(extract_kv "${SC_OUT}" loader)"
SC_LIBC="$(extract_kv "${SC_OUT}" libc)"
SC_TCP="$(extract_kv "${SC_OUT}" tcp_listeners)"

if [[ "${SC_OK}" != "1" ]]; then
    echo "error: expected ok=1 from selfcheck, got: ${SC_OUT}" >&2
    exit 1
fi
if [[ "${SC_LOADER}" != "${CANON_RUNTIME}/"* ]]; then
    echo "error: loader '${SC_LOADER}' is NOT inside private runtime '${CANON_RUNTIME}/'" >&2
    exit 1
fi
if [[ "${SC_LIBC}" != "${CANON_RUNTIME}/lib/"* ]]; then
    echo "error: libc '${SC_LIBC}' is NOT inside private runtime '${CANON_RUNTIME}/lib/'" >&2
    exit 1
fi
echo "PASS: loader=${SC_LOADER} libc=${SC_LIBC}" >> "${EVIDENCE_DIR}/01-proc-maps.log"
echo "    PASS: loader & libc strictly isolated inside ${CANON_RUNTIME}/"

# ---------------- Proof 2: Zero-TCP-Port invariant (selfcheck + headless RPC) ----------------
echo "==> [verify 2/4] Zero-TCP-Port invariant (selfcheck + headless JSON-RPC host/ping)"
if [[ "${SC_TCP}" != "0" ]]; then
    echo "error: expected tcp_listeners=0 in selfcheck, got '${SC_TCP}'" >&2
    exit 1
fi

PING_PAYLOAD='{"jsonrpc":"2.0","id":1,"method":"host/ping","params":{}}'
PING_LEN="${#PING_PAYLOAD}"
PING_REQ="$(printf 'Content-Length: %d\r\n\r\n%s' "${PING_LEN}" "${PING_PAYLOAD}")"
PING_RESP="$(printf '%s' "${PING_REQ}" | "${CANON_BUNDLE}/vplatform" --headless)"

{
    echo "selfcheck_tcp_listeners=${SC_TCP}"
    echo "headless_ping_response=${PING_RESP}"
} > "${EVIDENCE_DIR}/02-zero-port.log"

if [[ "${PING_RESP}" != *'"ok":true'* || "${PING_RESP}" != *'"tcp_listeners":0'* ]]; then
    echo "error: headless host/ping did not confirm ok=true and tcp_listeners=0: ${PING_RESP}" >&2
    exit 1
fi
echo "PASS: tcp_listeners=0 verified in selfcheck and headless JSON-RPC" >> "${EVIDENCE_DIR}/02-zero-port.log"
echo "    PASS: tcp_listeners=0 confirmed in both selfcheck and headless RPC"

# ---------------- Proof 3: HostCleanEnv scrubbing with sentinel host EDA paths ----------------
echo "==> [verify 3/4] HostCleanEnv sentinel restoration & zero runtime leakage"
SENTINEL_LD="/opt/eda/vcs/lib:/opt/eda/verdi/lib"
SENTINEL_PATH="/opt/eda/vcs/bin:${PATH}"
CLEAN_OUT="$(env -u VP_ENV_SNAPSHOT_TAKEN -u VP_RUNTIME_ROOT \
    LD_LIBRARY_PATH="${SENTINEL_LD}" PATH="${SENTINEL_PATH}" \
    "${CANON_BUNDLE}/vplatform" --selfcheck)"

CLEAN_LD="$(extract_kv "${CLEAN_OUT}" clean_ld_library_path)"
CLEAN_LOADER="$(extract_kv "${CLEAN_OUT}" loader)"

{
    echo "injected_host_ld_library_path=${SENTINEL_LD}"
    echo "selfcheck_output=${CLEAN_OUT}"
    echo "observed_clean_ld_library_path=${CLEAN_LD}"
    echo "observed_host_loader=${CLEAN_LOADER}"
} > "${EVIDENCE_DIR}/03-host-clean-env.log"

if [[ "${CLEAN_LD}" != "${SENTINEL_LD}" ]]; then
    echo "error: HostCleanEnv failed to restore sentinel LD_LIBRARY_PATH (expected '${SENTINEL_LD}', got '${CLEAN_LD}')" >&2
    exit 1
fi
assert_no_runtime_leak "${CLEAN_LD}" "${CANON_RUNTIME}"
if [[ "${CLEAN_LOADER}" != "${CANON_RUNTIME}/"* ]]; then
    echo "error: host binary must remain isolated on private loader even when ambient LD_LIBRARY_PATH is set" >&2
    exit 1
fi
echo "PASS: HostCleanEnv restored sentinel verbatim with 0 private runtime leakage" >> "${EVIDENCE_DIR}/03-host-clean-env.log"
echo "    PASS: HostCleanEnv restored '${SENTINEL_LD}' cleanly (0 runtime leaks)"

# ---------------- Proof 4: Negative control — leak detector must fail closed ----------------
echo "==> [verify 4/4] Negative control (polluted LD_LIBRARY_PATH must be rejected)"
POLLUTED_LD="${CANON_RUNTIME}/lib:${SENTINEL_LD}"
NEG_RC=0
NEG_MSG="$(assert_no_runtime_leak "${POLLUTED_LD}" "${CANON_RUNTIME}" 2>&1)" || NEG_RC=$?
{
    echo "synthetic_polluted_ld=${POLLUTED_LD}"
    echo "detector_exit_code=${NEG_RC}"
    echo "detector_output=${NEG_MSG}"
} > "${EVIDENCE_DIR}/04-negative-control.log"

if [[ "${NEG_RC}" -eq 0 ]]; then
    echo "error: negative control FAILED — leak detector accepted polluted LD_LIBRARY_PATH!" >&2
    exit 1
fi
echo "PASS: negative control rejected polluted runtime path (exit=${NEG_RC})" >> "${EVIDENCE_DIR}/04-negative-control.log"
echo "    PASS: negative control rejected polluted LD_LIBRARY_PATH (exit=${NEG_RC})"

echo "==> Runtime verification PASSED (evidence saved to ${EVIDENCE_DIR})"
