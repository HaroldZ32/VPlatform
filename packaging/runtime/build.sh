#!/usr/bin/env bash
set -euo pipefail

# Builds reproducible FUSE-free release archives and SHA256SUMS:
#   1. packaging/runtime/out/vplatform-<ver>-linux-x86_64.tar.zst
#   2. packaging/runtime/out/vplatform-sdk-<ver>.tar.gz
#   3. packaging/runtime/out/SHA256SUMS

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

VERSION="$(awk -F'"' '/^version = /{print $2; exit}' Cargo.toml)"
if [[ -z "${VERSION}" ]]; then
    echo "error: failed to read workspace version from Cargo.toml" >&2
    exit 1
fi

SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2>/dev/null || date +%s)}"
export SOURCE_DATE_EPOCH

if ! command -v zstd >/dev/null 2>&1; then
    echo "error: 'zstd' is required to pack reproducible .tar.zst archives" >&2
    exit 1
fi

OUT_ROOT="${REPO_ROOT}/packaging/runtime/out"
BUNDLE_NAME="vplatform-${VERSION}-linux-x86_64"
RUNTIME_ARCHIVE="${BUNDLE_NAME}.tar.zst"
SDK_DIR_NAME="vplatform-sdk-${VERSION}"
SDK_ARCHIVE="${SDK_DIR_NAME}.tar.gz"

bash "${SCRIPT_DIR}/assemble-runtime.sh"

echo "==> Packing reproducible ${RUNTIME_ARCHIVE} (SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH})..."
LC_ALL=C tar \
    --sort=name \
    --mtime="@${SOURCE_DATE_EPOCH}" \
    --owner=0 \
    --group=0 \
    --numeric-owner \
    -cf - \
    -C "${OUT_ROOT}" "${BUNDLE_NAME}" \
    | zstd -T0 -19 -f -q -o "${OUT_ROOT}/${RUNTIME_ARCHIVE}"

echo "==> Packing reproducible ${SDK_ARCHIVE} (external plugin SDK)..."
SDK_STAGE="${OUT_ROOT}/${SDK_DIR_NAME}"
rm -rf "${SDK_STAGE}"
mkdir -p "${SDK_STAGE}/dist"
cp "${REPO_ROOT}/packages/contracts/package.json" "${SDK_STAGE}/package.json"
cp "${REPO_ROOT}/LICENSE" "${SDK_STAGE}/LICENSE"
cp -a "${REPO_ROOT}/packages/contracts/dist/." "${SDK_STAGE}/dist/"

LC_ALL=C tar \
    --sort=name \
    --mtime="@${SOURCE_DATE_EPOCH}" \
    --owner=0 \
    --group=0 \
    --numeric-owner \
    -cf - \
    -C "${OUT_ROOT}" "${SDK_DIR_NAME}" \
    | gzip -n -9 > "${OUT_ROOT}/${SDK_ARCHIVE}"

rm -rf "${SDK_STAGE}"

echo "==> Generating and verifying SHA256SUMS..."
(
    cd "${OUT_ROOT}"
    LC_ALL=C sha256sum "${RUNTIME_ARCHIVE}" "${SDK_ARCHIVE}" > SHA256SUMS
    sha256sum -c SHA256SUMS
)

ls -lh "${OUT_ROOT}/${RUNTIME_ARCHIVE}" "${OUT_ROOT}/${SDK_ARCHIVE}" "${OUT_ROOT}/SHA256SUMS"
