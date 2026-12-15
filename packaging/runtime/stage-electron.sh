#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../scripts/versions.env
source "${SCRIPT_DIR}/../../scripts/versions.env"

DEST="${1:?Electron staging directory is required}"
CACHE_DIR="${2:?Electron ZIP cache directory is required}"
ARCHIVE="${3:-}"

verify_archive() {
    printf '%s  %s\n' "${VPLATFORM_ELECTRON_LINUX_X64_SHA256}" "$1" | sha256sum -c - >&2
}

if [[ -z "${ARCHIVE}" ]]; then
    mkdir -p "${CACHE_DIR}"
    ARCHIVE="${CACHE_DIR}/${VPLATFORM_ELECTRON_LINUX_X64_URL##*/}"
    if [[ ! -f "${ARCHIVE}" ]]; then
        DOWNLOAD="$(mktemp "${ARCHIVE}.part.XXXXXX")"
        trap 'rm -f -- "${DOWNLOAD}"' EXIT
        curl --fail --location --silent --show-error --retry 3 --max-time 300 \
            --output "${DOWNLOAD}" "${VPLATFORM_ELECTRON_LINUX_X64_URL}"
        verify_archive "${DOWNLOAD}"
        # Both the unique download and the fixed cache path are under CACHE_DIR.
        mv -fT -- "${DOWNLOAD}" "${ARCHIVE}"
    fi
fi

verify_archive "${ARCHIVE}"
unzip -q "${ARCHIVE}" -d "${DEST}"
if [[ ! -x "${DEST}/electron" || ! -s "${DEST}/LICENSE" || ! -s "${DEST}/LICENSES.chromium.html" || \
      "$(<"${DEST}/version")" != "${VPLATFORM_ELECTRON_VERSION}" ]]; then
    echo "error: Electron ZIP lacks the expected executable, version, or license files" >&2
    exit 1
fi
