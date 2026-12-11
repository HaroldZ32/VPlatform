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
trap 'chmod -R u+w -- "${SMOKE_ROOT}" 2>/dev/null || true; rm -rf -- "${SMOKE_ROOT}"' EXIT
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

# Exercise the default desktop path and native GTK folder dialog in two clean-room environments:
# 1. A simulated target Linux desktop with host icons/mime (if installed) but NO host glycin-loaders.
# 2. A minimal stripped host (XDG_DATA_DIRS=/nonexistent) lacking host icons, mime, and glycin-loaders.
FAKE_XDG_DATA="${SMOKE_ROOT}/xdg-no-glycin"
mkdir -p "${FAKE_XDG_DATA}"
if [[ -d /usr/share/icons ]]; then
    ln -s /usr/share/icons "${FAKE_XDG_DATA}/icons"
fi
if [[ -d /usr/share/mime ]]; then
    ln -s /usr/share/mime "${FAKE_XDG_DATA}/mime"
fi

run_desktop_smoke() {
    local label="$1"
    local xdg_dirs="$2"
    local out_log="${SMOKE_ROOT}/smoke-${label}.log"
    local rc=0
    printf '==> [desktop-smoke] %s (XDG_DATA_DIRS=%s)\n' "${label}" "${xdg_dirs}" | tee -a "${LOG}"
    (
        cd -- "${SMOKE_ROOT}/workspace"
        env -i PATH="/usr/bin:/bin" HOME="${SMOKE_ROOT}/home" TMPDIR="${SMOKE_ROOT}" \
            XDG_RUNTIME_DIR="${SMOKE_ROOT}/run" XDG_DATA_DIRS="${xdg_dirs}" \
            LANG=C.UTF-8 VP_GUI_SMOKE_TEST=1 VP_GUI_SMOKE_DIALOG=1 \
            VP_INITIAL_WORKSPACE="${SMOKE_ROOT}/workspace" \
            timeout --kill-after=5s 60s xvfb-run -a "${BUNDLE}/vplatform"
    ) </dev/null > "${out_log}" 2>&1 || rc=$?
    cat "${out_log}" >> "${LOG}"
    if [[ "${rc}" -ne 0 ]] || ! grep -q '^VP_GUI_SMOKE_OK .*"dialogOpened":true' "${out_log}"; then
        cat "${out_log}" >&2
        echo "error: desktop smoke '${label}' failed (exit=${rc})" | tee -a "${LOG}" >&2
        return 1
    fi
}

chmod -R a-w -- "${BUNDLE}"
run_desktop_smoke "no-host-glycin" "${FAKE_XDG_DATA}"
run_desktop_smoke "minimal-no-mime" "/nonexistent"
chmod -R u+w -- "${BUNDLE}"

# Negative-control falsification test: when libglycin-2 is bundled, removing bundled glycin-data
# must cause the GTK folder dialog smoke check on a non-glycin host to fail closed.
if [[ -f "${ELECTRON}/syslib/libglycin-2.so.0" ]]; then
    if [[ ! -x "${ELECTRON}/glycin-loaders/glycin-image-rs" ||
          ! -x "${ELECTRON}/glycin-loaders/glycin-svg" ||
          ! -s "${ELECTRON}/glycin-data/glycin-loaders/2+/conf.d/glycin-image-rs.conf" ||
          ! -s "${ELECTRON}/glycin-data/glycin-loaders/2+/conf.d/glycin-svg.conf" ]]; then
        echo "error: libglycin-2.so.0 is bundled without complete glycin-loaders and relocatable conf.d" | tee -a "${LOG}" >&2
        exit 1
    fi
    printf '==> [desktop-smoke] negative-control (disabled bundled glycin-data must fail closed)\n' | tee -a "${LOG}"
    mv "${ELECTRON}/glycin-data" "${ELECTRON}/glycin-data.disabled"
    NEG_LOG="${SMOKE_ROOT}/smoke-negative-control.log"
    NEG_RC=0
    (
        cd -- "${SMOKE_ROOT}/workspace"
        env -i PATH="/usr/bin:/bin" HOME="${SMOKE_ROOT}/home" TMPDIR="${SMOKE_ROOT}" \
            XDG_RUNTIME_DIR="${SMOKE_ROOT}/run" XDG_DATA_DIRS="${FAKE_XDG_DATA}" \
            LANG=C.UTF-8 VP_GUI_SMOKE_TEST=1 VP_GUI_SMOKE_DIALOG=1 \
            VP_INITIAL_WORKSPACE="${SMOKE_ROOT}/workspace" \
            timeout --kill-after=2s 10s xvfb-run -a "${BUNDLE}/vplatform"
    ) </dev/null > "${NEG_LOG}" 2>&1 || NEG_RC=$?
    mv "${ELECTRON}/glycin-data.disabled" "${ELECTRON}/glycin-data"
    cat "${NEG_LOG}" >> "${LOG}"
    if [[ "${NEG_RC}" -eq 0 ]] || grep -q '^VP_GUI_SMOKE_OK ' "${NEG_LOG}" ||
       ! grep -q 'No image loaders are configured' "${NEG_LOG}"; then
        echo "error: negative control FAILED — missing glycin-data did not fail closed with expected GTK/glycin error" | tee -a "${LOG}" >&2
        exit 1
    fi
    printf 'PASS: negative control rejected missing glycin-data (exit=%s)\n' "${NEG_RC}" | tee -a "${LOG}"
fi

echo "==> Desktop startup and GTK dialog verification PASSED (evidence saved to ${LOG})"
