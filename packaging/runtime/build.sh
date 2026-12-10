#!/usr/bin/env bash
set -euo pipefail

# Builds reproducible FUSE-free release archives and SHA256SUMS:
#   1. packaging/runtime/out/vplatform-<ver>-linux-x86_64.tar.zst (or custom --out-name)
#   2. packaging/runtime/out/vplatform-sdk-<ver>.tar.gz (standalone out-of-tree plugin SDK + vp-plugin CLI)
#   3. packaging/runtime/out/SHA256SUMS

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

ASSEMBLE_ARGS=()
OUT_NAME_OVERRIDE=""
EMIT_TAR_GZ=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --with-electron|--with-plugin)
            if [[ $# -lt 2 ]]; then
                echo "error: $1 requires an argument" >&2
                exit 2
            fi
            ASSEMBLE_ARGS+=("$1" "$2")
            shift 2
            ;;
        --out-name)
            if [[ $# -lt 2 ]]; then
                echo "error: --out-name requires a filename (without extension)" >&2
                exit 2
            fi
            OUT_NAME_OVERRIDE="$2"
            shift 2
            ;;
        --tar-gz)
            EMIT_TAR_GZ=1
            shift
            ;;
        -h|--help)
            echo "Usage: $0 [--with-electron <electron-dir>] [--with-plugin <dir-or-.vpext>] [--out-name <name>] [--tar-gz]" >&2
            exit 0
            ;;
        *)
            echo "error: unknown argument: $1" >&2
            exit 2
            ;;
    esac
done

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
BASE_OUT_NAME="${OUT_NAME_OVERRIDE:-${BUNDLE_NAME}}"
RUNTIME_ARCHIVE="${BASE_OUT_NAME}.tar.zst"
RUNTIME_GZ_ARCHIVE="${BASE_OUT_NAME}.tar.gz"
SDK_DIR_NAME="vplatform-sdk-${VERSION}"
SDK_ARCHIVE="${SDK_DIR_NAME}.tar.gz"

if [[ ${#ASSEMBLE_ARGS[@]} -gt 0 ]]; then
    bash "${SCRIPT_DIR}/assemble-runtime.sh" "${ASSEMBLE_ARGS[@]}"
else
    bash "${SCRIPT_DIR}/assemble-runtime.sh"
fi

if [[ ! -f "${REPO_ROOT}/packages/create-vp-plugin/dist/index.js" ]]; then
    echo "==> Building @vplatform/create-vp-plugin SDK CLI..."
    pnpm --filter @vplatform/create-vp-plugin build
fi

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

if [[ "${EMIT_TAR_GZ}" -eq 1 ]]; then
    echo "==> Packing reproducible ${RUNTIME_GZ_ARCHIVE} (for legacy CentOS 7 hosts without zstd)..."
    LC_ALL=C tar \
        --sort=name \
        --mtime="@${SOURCE_DATE_EPOCH}" \
        --owner=0 \
        --group=0 \
        --numeric-owner \
        -cf - \
        -C "${OUT_ROOT}" "${BUNDLE_NAME}" \
        | gzip -n -6 > "${OUT_ROOT}/${RUNTIME_GZ_ARCHIVE}"
fi

echo "==> Packing reproducible ${SDK_ARCHIVE} (standalone external plugin SDK + vp-plugin CLI)..."
SDK_STAGE="${OUT_ROOT}/${SDK_DIR_NAME}"
rm -rf "${SDK_STAGE}"
mkdir -p "${SDK_STAGE}/dist" "${SDK_STAGE}/bin" "${SDK_STAGE}/sdk/create-vp-plugin/bin" "${SDK_STAGE}/sdk/create-vp-plugin/dist"

# 1. @vplatform/contracts compiled ESM + TypeScript declarations at SDK root.
cp "${REPO_ROOT}/packages/contracts/package.json" "${SDK_STAGE}/package.json"
cp "${REPO_ROOT}/LICENSE" "${SDK_STAGE}/LICENSE"
cp -a "${REPO_ROOT}/packages/contracts/dist/." "${SDK_STAGE}/dist/"

# 2. @vplatform/create-vp-plugin zero-dependency scaffolder, validator & .vpext packager.
cp "${REPO_ROOT}/packages/create-vp-plugin/package.json" "${SDK_STAGE}/sdk/create-vp-plugin/package.json"
cp -a "${REPO_ROOT}/packages/create-vp-plugin/bin/." "${SDK_STAGE}/sdk/create-vp-plugin/bin/"
cp -a "${REPO_ROOT}/packages/create-vp-plugin/dist/." "${SDK_STAGE}/sdk/create-vp-plugin/dist/"
chmod 0755 "${SDK_STAGE}/sdk/create-vp-plugin/bin/create-vp-plugin.mjs"

# 3. Convenience offline CLI wrapper: ./bin/vp-plugin
cat > "${SDK_STAGE}/bin/vp-plugin" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SDK_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "${SDK_ROOT}/sdk/create-vp-plugin/bin/create-vp-plugin.mjs" "$@"
EOF
chmod 0755 "${SDK_STAGE}/bin/vp-plugin"

# 4. Offline quickstart guide for standalone external plugin repositories.
cat > "${SDK_STAGE}/README-SDK.md" <<EOF
# VPlatform Standalone External Plugin SDK (v${VERSION})

Build, validate, and package out-of-tree VPlatform plugins completely offline without cloning the VPlatform monorepo.

## Quickstart (Zero Network Required)

\`\`\`bash
# 1. Scaffold a new standalone plugin repository (e.g., cocotb runner or Scala HDL bridge)
./bin/vp-plugin init vp-ext-mytool --dir ../vp-ext-mytool --sdk-path "\$(pwd)" --with-task --with-waveform

# 2. Build web/index.mjs offline (uses esbuild if installed, or Node >=22 built-in TS stripping)
cd ../vp-ext-mytool
node scripts/build.mjs
node --test tests/plugin.test.mjs

# 3. Validate plugin.toml schema v1, Rust SemVer range, and zero-privilege import boundaries
../${SDK_DIR_NAME}/bin/vp-plugin validate .

# 4. Pack reproducible .vpext archive + .sha256 digest
../${SDK_DIR_NAME}/bin/vp-plugin pack . --out dist/vp-ext-mytool-0.1.0.vpext

# 5. Unpack into a shared NFS directory or ~/.vplatform/plugins
../${SDK_DIR_NAME}/bin/vp-plugin unpack dist/vp-ext-mytool-0.1.0.vpext --dest /shared/vplatform/plugins
export VPLATFORM_PLUGIN_PATH=/shared/vplatform/plugins
\`\`\`
EOF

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
SUM_FILES=("${RUNTIME_ARCHIVE}" "${SDK_ARCHIVE}")
if [[ "${EMIT_TAR_GZ}" -eq 1 ]]; then
    SUM_FILES=("${RUNTIME_ARCHIVE}" "${RUNTIME_GZ_ARCHIVE}" "${SDK_ARCHIVE}")
fi
(
    cd "${OUT_ROOT}"
    LC_ALL=C sha256sum "${SUM_FILES[@]}" > SHA256SUMS
    sha256sum -c SHA256SUMS
)

(
    cd "${OUT_ROOT}"
    ls -lh "${SUM_FILES[@]}" SHA256SUMS
)
