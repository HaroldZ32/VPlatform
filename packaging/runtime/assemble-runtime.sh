#!/usr/bin/env bash
set -euo pipefail

# Assembles a FUSE-free, self-contained, high-version Linux x86_64 portable
# VPlatform runtime bundle under packaging/runtime/out/vplatform-<ver>-linux-x86_64/.
#
# Key invariants:
# 1. Copies the build host's modern dynamic loader (`ld-linux-x86-64.so.2`) and
#    complete `.so` closure (`libc`, `libgcc_s`, `libstdc++`, `libm`, `libz`, ...)
#    into `runtime/` so both `vplatform-host` and modern C++20/Rust plugins
#    execute on legacy CentOS 7.9 (`glibc 2.17`) without root or FUSE.
# 2. Enforces MIT/permissive library hygiene (rejects banned GPL/LGPL system libs).
# 3. Generates the top-level `vplatform` launcher that snapshots clean host
#    environment variables (`VP_ORIG_*`) BEFORE setting `VP_RUNTIME_ROOT`, enabling
#    zero-leak `HostCleanEnv` for host EDA tools, PTY terminals, and cocotb VPI.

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

OUT_ROOT="${REPO_ROOT}/packaging/runtime/out"
BUNDLE_NAME="vplatform-${VERSION}-linux-x86_64"
BUNDLE_DIR="${OUT_ROOT}/${BUNDLE_NAME}"

HOST_BIN="${REPO_ROOT}/target/release/vplatform-host"
WEB_DIST="${REPO_ROOT}/shells/micro-client/dist/web"
CONTRACTS_DIST="${REPO_ROOT}/packages/contracts/dist"

if [[ ! -x "${HOST_BIN}" ]]; then
    echo "==> Building release vplatform-host..."
    cargo build --release -p vplatform-host
fi

if [[ ! -f "${WEB_DIST}/index.html" || ! -f "${CONTRACTS_DIST}/index.js" ]]; then
    echo "==> Building TypeScript workspace & Micro-Client web bundle..."
    pnpm -r build
fi

echo "==> Verifying host binary LDD closure before bundling..."
bash "${REPO_ROOT}/scripts/check-ldd-closure.sh" "${HOST_BIN}"

rm -rf "${BUNDLE_DIR}"
mkdir -p \
    "${BUNDLE_DIR}/bin" \
    "${BUNDLE_DIR}/runtime/lib" \
    "${BUNDLE_DIR}/runtime/fonts" \
    "${BUNDLE_DIR}/runtime/etc/fonts" \
    "${BUNDLE_DIR}/web" \
    "${BUNDLE_DIR}/shell" \
    "${BUNDLE_DIR}/plugins" \
    "${BUNDLE_DIR}/tools/packs"

install -m 0755 "${HOST_BIN}" "${BUNDLE_DIR}/bin/vplatform-host"

# 1. Resolve and bundle the modern dynamic linker (PT_INTERP).
INTERP_PATH="$(readelf -l "${HOST_BIN}" | awk -F': ' '/Requesting program interpreter/{gsub(/\]/, "", $2); print $2; exit}')"
if [[ -z "${INTERP_PATH}" || ! -r "${INTERP_PATH}" ]]; then
    echo "error: unable to locate PT_INTERP dynamic linker from ${HOST_BIN}" >&2
    exit 1
fi
cp -L "${INTERP_PATH}" "${BUNDLE_DIR}/runtime/ld-linux-x86-64.so.2"
chmod 0755 "${BUNDLE_DIR}/runtime/ld-linux-x86-64.so.2"

# 2. Bundle transitive `.so` closure for `vplatform-host` plus standard modern C++/system
#    shared libraries required by out-of-tree C++20/Rust EDA plugins on CentOS 7.9.
BANNED_SO_REGEX='^(libreadline|libbfd|libfftw3|libgmp|libmpfr)\.so'
declare -A BUNDLED_LIBS=()

bundle_so() {
    local soname="$1"
    local src_path="$2"

    if [[ -z "${soname}" || -z "${src_path}" || ! -r "${src_path}" ]]; then
        return 0
    fi
    if [[ "${soname}" == linux-vdso* || "${soname}" == ld-linux* ]]; then
        return 0
    fi
    if [[ "${soname}" =~ ${BANNED_SO_REGEX} ]]; then
        echo "error: banned copyleft library cannot be bundled into runtime: ${soname} (${src_path})" >&2
        exit 1
    fi
    if [[ -n "${BUNDLED_LIBS[${soname}]:-}" ]]; then
        return 0
    fi

    cp -L "${src_path}" "${BUNDLE_DIR}/runtime/lib/${soname}"
    chmod 0755 "${BUNDLE_DIR}/runtime/lib/${soname}"
    BUNDLED_LIBS["${soname}"]="${src_path}"
}

collect_ldd_for_elf() {
    local elf_path="$1"
    local line soname resolved
    while IFS= read -r line; do
        if [[ "${line}" == *"=>"* ]]; then
            soname="$(echo "${line}" | awk '{print $1}')"
            resolved="$(echo "${line}" | awk '{print $3}')"
            if [[ -n "${resolved}" && "${resolved}" != "not" && -r "${resolved}" ]]; then
                bundle_so "${soname}" "${resolved}"
            fi
        fi
    done < <(ldd "${elf_path}" 2>/dev/null || true)
}

resolve_host_lib() {
    local soname="$1"
    local found=""
    if command -v ldconfig >/dev/null 2>&1; then
        found="$(ldconfig -p 2>/dev/null | awk -v lib="${soname}" '$1 == lib && $0 ~ /x86-64/ {print $NF; exit}')"
    fi
    if [[ -z "${found}" ]]; then
        for dir in /lib/x86_64-linux-gnu /usr/lib/x86_64-linux-gnu /lib64 /usr/lib64; do
            if [[ -r "${dir}/${soname}" ]]; then
                found="${dir}/${soname}"
                break
            fi
        done
    fi
    if [[ -n "${found}" ]]; then
        bundle_so "${soname}" "${found}"
        collect_ldd_for_elf "${found}"
    fi
}

collect_ldd_for_elf "${HOST_BIN}"

# Core modern runtime shared libraries provided to all `PlatformBundledEnv` plugins.
for extra_so in \
    libc.so.6 \
    libgcc_s.so.1 \
    libstdc++.so.6 \
    libm.so.6 \
    libdl.so.2 \
    libpthread.so.0 \
    librt.so.1 \
    libresolv.so.2 \
    libz.so.1; do
    resolve_host_lib "${extra_so}"
done

if [[ ! -f "${BUNDLE_DIR}/runtime/lib/libc.so.6" ]]; then
    echo "error: libc.so.6 missing from assembled runtime/lib closure" >&2
    exit 1
fi

# 3. Bundle open-licensed monospace fonts (when present on build host) + self-contained fontconfig.
if [[ -d /usr/share/fonts ]]; then
    while IFS= read -r font_path; do
        cp -L "${font_path}" "${BUNDLE_DIR}/runtime/fonts/$(basename -- "${font_path}")"
    done < <(find /usr/share/fonts -type f \( -name 'DejaVuSansMono*.ttf' -o -name 'DejaVuSans.ttf' \) 2>/dev/null | sort | head -n 8)
fi

cat > "${BUNDLE_DIR}/runtime/etc/fonts/fonts.conf" <<'EOF'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <dir prefix="relative">../../fonts</dir>
  <dir>/usr/share/fonts</dir>
  <cachedir prefix="xdg">vplatform-fontconfig</cachedir>
  <cachedir>/tmp/vplatform-fontconfig</cachedir>
</fontconfig>
EOF

# 4. Copy Micro-Client renderer web assets, Electron thin shell scripts, bundled MIT plugin adapters, and notices.
cp -a "${WEB_DIST}/." "${BUNDLE_DIR}/web/"
cp -a "${REPO_ROOT}/shells/micro-client/src/." "${BUNDLE_DIR}/shell/"
touch "${BUNDLE_DIR}/plugins/.keep" "${BUNDLE_DIR}/tools/packs/.keep"
if [[ -d "${REPO_ROOT}/plugins" ]]; then
    for plug_dir in "${REPO_ROOT}/plugins"/*; do
        if [[ -f "${plug_dir}/plugin.toml" && -f "${plug_dir}/web/index.mjs" ]]; then
            plug_name="$(basename -- "${plug_dir}")"
            mkdir -p "${BUNDLE_DIR}/plugins/${plug_name}/web"
            cp "${plug_dir}/plugin.toml" "${BUNDLE_DIR}/plugins/${plug_name}/plugin.toml"
            if [[ -f "${plug_dir}/LICENSE" ]]; then
                cp "${plug_dir}/LICENSE" "${BUNDLE_DIR}/plugins/${plug_name}/LICENSE"
            fi
            cp -a "${plug_dir}/web/." "${BUNDLE_DIR}/plugins/${plug_name}/web/"
        fi
    done
fi
cp "${REPO_ROOT}/LICENSE" "${BUNDLE_DIR}/LICENSE"
cp "${REPO_ROOT}/THIRD_PARTY_NOTICES.md" "${BUNDLE_DIR}/THIRD_PARTY_NOTICES.md"

# 5. Generate the FUSE-free top-level `vplatform` launcher.
cat > "${BUNDLE_DIR}/vplatform" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

VP_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# Snapshot clean host environment ONCE before touching any runtime variables.
# Subprocesses running in HostCleanEnv (PTY terminals, vcs/verdi/bsub, cocotb VPI)
# restore these verbatim and never see bundled glibc or ld-linux.
if [[ "${VP_ENV_SNAPSHOT_TAKEN:-0}" != "1" ]]; then
    export VP_ORIG_PATH="${PATH-}"
    export VP_ORIG_LD_LIBRARY_PATH="${LD_LIBRARY_PATH-}"
    export VP_ORIG_XDG_DATA_DIRS="${XDG_DATA_DIRS-}"
    export VP_ORIG_XDG_DATA_HOME="${XDG_DATA_HOME-}"
    export VP_ORIG_FONTCONFIG_FILE="${FONTCONFIG_FILE-}"
    export VP_ENV_SNAPSHOT_TAKEN="1"
fi

export VP_ROOT
export VP_RUNTIME_ROOT="${VP_ROOT}/runtime"
export FONTCONFIG_FILE="${VP_ROOT}/runtime/etc/fonts/fonts.conf"

VP_LOADER="${VP_RUNTIME_ROOT}/ld-linux-x86-64.so.2"
VP_LIB_DIR="${VP_RUNTIME_ROOT}/lib"
VP_HOST_BIN="${VP_ROOT}/bin/vplatform-host"

exec_bundled_host() {
    # Insulate the modern bundled host from ambient legacy host LD_LIBRARY_PATH/LD_PRELOAD
    # while preserving VP_ORIG_* for HostCleanEnv subprocess restoration.
    exec env -u LD_LIBRARY_PATH -u LD_PRELOAD \
        "${VP_LOADER}" --library-path "${VP_LIB_DIR}" \
        "${VP_HOST_BIN}" --vp-root "${VP_ROOT}" "$@"
}

if [[ $# -ge 1 ]]; then
    case "$1" in
        --selfcheck|selfcheck)
            shift
            exec env -u LD_LIBRARY_PATH -u LD_PRELOAD \
                "${VP_LOADER}" --library-path "${VP_LIB_DIR}" \
                "${VP_HOST_BIN}" selfcheck --vp-root "${VP_ROOT}" "$@"
            ;;
        --headless|serve)
            shift
            exec env -u LD_LIBRARY_PATH -u LD_PRELOAD \
                "${VP_LOADER}" --library-path "${VP_LIB_DIR}" \
                "${VP_HOST_BIN}" serve --vp-root "${VP_ROOT}" "$@"
            ;;
        -h|--help)
            echo "VPlatform Portable Launcher (Zero-Port, High-Version Private Runtime)"
            echo "Usage:"
            echo "  ./vplatform                  Launch Micro-Client workbench (requires bundled/configured Electron)"
            echo "  ./vplatform --selfcheck      Verify private loader, libc isolation, 0 TCP ports & HostCleanEnv"
            echo "  ./vplatform --headless [...] Run vplatform-host serve over zero-port stdio/fd pipes"
            exit 0
            ;;
    esac
fi

ELECTRON_BIN="${VPLATFORM_ELECTRON_BIN:-}"
if [[ -z "${ELECTRON_BIN}" && -x "${VP_ROOT}/shell/electron/electron" ]]; then
    ELECTRON_BIN="${VP_ROOT}/shell/electron/electron"
fi

if [[ -n "${ELECTRON_BIN}" && -x "${ELECTRON_BIN}" ]]; then
    export VPLATFORM_HOST_BIN="${VP_ROOT}/vplatform"
    export VPLATFORM_WEB_DIR="${VP_ROOT}/web"
    export VPLATFORM_ROOT="${VP_ROOT}"
    exec "${VP_LOADER}" --library-path "${VP_LIB_DIR}" \
        "${ELECTRON_BIN}" "${VP_ROOT}/shell/main.mjs" "$@"
fi

echo "VPlatform Micro-Client runtime bundle is ready at: ${VP_ROOT}" >&2
echo "No Electron binary bundled in this M0 build (set VPLATFORM_ELECTRON_BIN=/path/to/electron for GUI)." >&2
echo "Run './vplatform --selfcheck' or './vplatform --headless' for zero-port verification." >&2
exit 2
EOF
chmod 0755 "${BUNDLE_DIR}/vplatform"

# 6. Write deterministic runtime manifest.
HOST_GLIBC_VER="$(ldd --version 2>&1 | awk 'NR==1')"
{
    echo "# VPlatform High-Version Private Runtime Manifest"
    echo "version=${VERSION}"
    echo "source_date_epoch=${SOURCE_DATE_EPOCH}"
    echo "build_host_glibc=${HOST_GLIBC_VER}"
    echo "pt_interp=${INTERP_PATH}"
    echo ""
    echo "# SHA-256 inventory (sorted)"
    (
        cd "${BUNDLE_DIR}"
        LC_ALL=C find bin runtime web shell -type f | LC_ALL=C sort | xargs sha256sum
    )
} > "${BUNDLE_DIR}/runtime-manifest.txt"

echo "==> Assembled portable runtime bundle at ${BUNDLE_DIR} (${#BUNDLED_LIBS[@]} shared libs)"
