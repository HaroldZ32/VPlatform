#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../../scripts/versions.env
source "${REPO_ROOT}/scripts/versions.env"

VERSION="$(awk -F'"' '/^version = /{print $2; exit}' "${REPO_ROOT}/Cargo.toml")"
BUNDLE_NAME="vplatform-${VERSION}-linux-x86_64"
OUT_ROOT="${SCRIPT_DIR}/out"
ARCHIVE="${1:-${OUT_ROOT}/${BUNDLE_NAME}.tar.zst}"
LOG="${2:-${OUT_ROOT}/evidence/06-desktop-startup.log}"

mkdir -p "$(dirname -- "${LOG}")"
SMOKE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/vp-desktop-XXXXXX")"
trap 'rm -rf -- "${SMOKE_ROOT}"' EXIT
mkdir -p "${SMOKE_ROOT}/unpacked" "${SMOKE_ROOT}/home" "${SMOKE_ROOT}/workspace"
install -d -m 0700 "${SMOKE_ROOT}/run"
printf 'module top; endmodule\n' > "${SMOKE_ROOT}/workspace/top.sv"
printf 'top.sv\n' > "${SMOKE_ROOT}/workspace/top.f"

{
    printf 'checked_at=%s\n' "$(date -u +%FT%TZ)"
    printf 'tree_head=%s\n' "$(git -C "${REPO_ROOT}" rev-parse HEAD)"
    sha256sum "${ARCHIVE}"
} > "${LOG}"
zstd -dc "${ARCHIVE}" | tar -xf - -C "${SMOKE_ROOT}/unpacked"
BUNDLE="${SMOKE_ROOT}/unpacked/${BUNDLE_NAME}"
ELECTRON="${BUNDLE}/shell/electron"
if ! grep -qx 'electron_source=pinned-archive' "${BUNDLE}/runtime-manifest.txt" ||
   [[ ! -x "${ELECTRON}/electron" || ! -s "${ELECTRON}/LICENSE" ||
      ! -s "${ELECTRON}/LICENSES.chromium.html" ||
      ! -s "${ELECTRON}/version" || "$(<"${ELECTRON}/version")" != "${VPLATFORM_ELECTRON_VERSION}" ]]; then
    echo "error: extracted desktop archive lacks the pinned Electron distribution and notices" | tee -a "${LOG}" >&2
    exit 1
fi

# Exercise the default desktop path with a fresh home and workspace and without a host Electron override.
(
    cd -- "${SMOKE_ROOT}/workspace"
    env -i PATH="/usr/bin:/bin" HOME="${SMOKE_ROOT}/home" TMPDIR="${SMOKE_ROOT}" \
        XDG_RUNTIME_DIR="${SMOKE_ROOT}/run" LANG=C.UTF-8 VP_GUI_SMOKE_TEST=1 \
        VP_INITIAL_WORKSPACE="${SMOKE_ROOT}/workspace" \
        timeout --kill-after=5s 60s xvfb-run -a "${BUNDLE}/vplatform"
) 2>&1 | tee -a "${LOG}"
grep -q '^VP_GUI_SMOKE_OK ' "${LOG}"
echo "==> Desktop startup from release archive PASSED (evidence saved to ${LOG})"
