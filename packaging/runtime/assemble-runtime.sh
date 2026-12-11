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
# 2. Applies the private runtime library exclusion list and stages system package notices.
# 3. Generates the top-level `vplatform` launcher that snapshots clean host
#    environment variables (`VP_ORIG_*`) BEFORE setting `VP_RUNTIME_ROOT`, enabling
#    zero-leak `HostCleanEnv` for host EDA tools, PTY terminals, and cocotb VPI.

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=system-library-notices.sh
source "${SCRIPT_DIR}/system-library-notices.sh"
cd "${REPO_ROOT}"

ELECTRON_DIR=""
ELECTRON_ARCHIVE=""
HEADLESS=0
EXTRA_PLUGINS=()
while [[ $# -gt 0 ]]; do
    case "$1" in
        --with-electron)
            if [[ $# -lt 2 ]]; then
                echo "error: --with-electron requires a directory path" >&2
                exit 2
            fi
            ELECTRON_DIR="$(realpath -e -- "$2")"
            shift 2
            ;;
        --electron-archive)
            if [[ $# -lt 2 ]]; then
                echo "error: --electron-archive requires a ZIP path" >&2
                exit 2
            fi
            ELECTRON_ARCHIVE="$(realpath -e -- "$2")"
            shift 2
            ;;
        --headless)
            HEADLESS=1
            shift
            ;;
        --with-plugin)
            if [[ $# -lt 2 ]]; then
                echo "error: --with-plugin requires a plugin dir or .vpext path" >&2
                exit 2
            fi
            EXTRA_PLUGINS+=("$2")
            shift 2
            ;;
        -h|--help)
            echo "Usage: $0 [--headless | --electron-archive <zip> | --with-electron <dev-dist-dir>] [--with-plugin <dir-or-.vpext> ...]" >&2
            exit 0
            ;;
        *)
            echo "error: unknown argument: $1" >&2
            exit 2
            ;;
    esac
done

if { [[ "${HEADLESS}" -eq 1 ]] && [[ -n "${ELECTRON_DIR}${ELECTRON_ARCHIVE}" ]]; } ||
   [[ -n "${ELECTRON_DIR}" && -n "${ELECTRON_ARCHIVE}" ]]; then
    echo "error: --headless, --electron-archive, and --with-electron are mutually exclusive" >&2
    exit 2
fi
if [[ "${HEADLESS}" -eq 0 && -z "${ELECTRON_DIR}${ELECTRON_ARCHIVE}" && -n "${VPLATFORM_ELECTRON_DIR:-}" ]]; then
    ELECTRON_DIR="$(realpath -e -- "${VPLATFORM_ELECTRON_DIR}")"
fi

VERSION="$(awk -F'"' '/^version = /{print $2; exit}' Cargo.toml)"
if [[ -z "${VERSION}" ]]; then
    echo "error: failed to read workspace version from Cargo.toml" >&2
    exit 1
fi

SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2>/dev/null || date +%s)}"
export SOURCE_DATE_EPOCH

OUT_ROOT="${REPO_ROOT}/packaging/runtime/out"
if [[ "${HEADLESS}" -eq 1 ]]; then
    OUT_ROOT="${OUT_ROOT}/headless-stage"
fi
BUNDLE_NAME="vplatform-${VERSION}-linux-x86_64"
BUNDLE_DIR="${OUT_ROOT}/${BUNDLE_NAME}"

HOST_BIN="${REPO_ROOT}/target/release/vplatform-host"
WEB_DIST="${REPO_ROOT}/shells/micro-client/dist/web"
SHELL_DIST="${REPO_ROOT}/shells/micro-client/dist/shell"

# Rebuild against the current manifests so a version rehearsal cannot reuse stale outputs.
echo "==> Building release vplatform-host..."
cargo build --locked --release -p vplatform-host
echo "==> Building TypeScript workspace & Micro-Client web/shell bundles..."
pnpm -r build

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
stage_system_library "${INTERP_PATH}" runtime/ld-linux-x86-64.so.2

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

    stage_system_library "${src_path}" "runtime/lib/${soname}"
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

# 4. Copy Micro-Client renderer web assets, self-contained shell bundles, bundled MIT plugin adapters, and notices.
cp -a "${WEB_DIST}/." "${BUNDLE_DIR}/web/"
cp -a "${SHELL_DIST}/." "${BUNDLE_DIR}/shell/"
touch "${BUNDLE_DIR}/plugins/.keep" "${BUNDLE_DIR}/tools/packs/.keep"

# Electron and its GTK3/NSS/X11/XCB closure stay isolated from runtime/lib and HostCleanEnv.
ELECTRON_SOURCE=headless
if [[ "${HEADLESS}" -eq 0 ]]; then
    ELECTRON_STAGE="${BUNDLE_DIR}/shell/electron"
    if [[ -n "${ELECTRON_DIR}" ]]; then
        ELECTRON_SOURCE=developer-override
        if [[ ! -x "${ELECTRON_DIR}/electron" || ! -s "${ELECTRON_DIR}/LICENSE" ||
              ! -s "${ELECTRON_DIR}/LICENSES.chromium.html" ]]; then
            echo "error: --with-electron requires an Electron distribution with its license files" >&2
            exit 1
        fi
        mkdir -p "${ELECTRON_STAGE}"
        cp -a "${ELECTRON_DIR}/." "${ELECTRON_STAGE}/"
    else
        bash "${SCRIPT_DIR}/stage-electron.sh" "${ELECTRON_STAGE}" "${OUT_ROOT}/cache" "${ELECTRON_ARCHIVE}"
        ELECTRON_SOURCE=pinned-archive
    fi
    ELECTRON_DIR="${ELECTRON_STAGE}"
    if ! command -v gcc >/dev/null 2>&1 && ! command -v cc >/dev/null 2>&1; then
        echo "error: C compiler ('gcc' or 'cc') is required to build libvp_exec_shim.so" >&2
        exit 1
    fi
    echo "==> Embedding Electron runtime and isolated GUI libraries..."
    mkdir -p "${ELECTRON_STAGE}/syslib"

    # Co-locate a 230KB copy of private ld-linux inside shell/electron/ so dirname(/proc/self/exe)
    # resolves icudtl.dat, v8_context_snapshot.bin, and *.pak directly inside shell/electron/.
    stage_system_library "${INTERP_PATH}" shell/electron/ld-linux-x86-64.so.2

    CC_BIN="$(command -v gcc || command -v cc)"
    "${CC_BIN}" -O2 -shared -fPIC -Wall -Wextra \
        "${SCRIPT_DIR}/vp_exec_shim.c" \
        -o "${BUNDLE_DIR}/shell/electron/libvp_exec_shim.so" -ldl
    chmod 0755 "${BUNDLE_DIR}/shell/electron/libvp_exec_shim.so"

    collect_electron_syslibs() {
        local elf="$1"
        local line soname resolved dependencies
        dependencies="$(LC_ALL=C LD_LIBRARY_PATH="${ELECTRON_DIR}" ldd "${elf}")"
        while IFS= read -r line; do
            if [[ "${line}" == *"=>"* ]]; then
                soname="$(echo "${line}" | awk '{print $1}')"
                resolved="${line#*=> }"
                resolved="${resolved% \(0x*\)}"
                if [[ "${resolved}" != /* || ! -r "${resolved}" ]]; then
                    echo "error: Electron dependency ${soname} is unresolved for ${elf}" >&2
                    exit 1
                fi
                if [[ "${soname}" == linux-vdso* || "${soname}" == ld-linux* ]]; then
                    continue
                fi
                if [[ -f "${BUNDLE_DIR}/runtime/lib/${soname}" || -f "${BUNDLE_DIR}/shell/electron/${soname}" || -f "${BUNDLE_DIR}/shell/electron/syslib/${soname}" ]]; then
                    continue
                fi
                stage_system_library "${resolved}" "shell/electron/syslib/${soname}"
            fi
        done <<< "${dependencies}"
    }

    collect_electron_syslibs "${ELECTRON_DIR}/electron"
    for electron_lib in "${ELECTRON_DIR}"/*.so; do
        collect_electron_syslibs "${electron_lib}"
    done

    # Bundle Chromium Ozone X11/XCB & NSS runtime dlopen'd libraries (absent from static ldd).
    for extra_gui_so in \
        libX11-xcb.so.1 libxcb-dri3.so.0 libxcb-glx.so.0 libxcb-present.so.0 \
        libxcb-randr.so.0 libxcb-render.so.0 libxcb-shape.so.0 libxcb-shm.so.0 \
        libxcb-sync.so.1 libxcb-xfixes.so.0 libxcb-xkb.so.1 libxshmfence.so.1 \
        libXcursor.so.1 libXi.so.6 libXrender.so.1 libXtst.so.6 libXss.so.1 \
        libsoftokn3.so libfreeblpriv3.so libnssckbi.so libnssdbm3.so libsqlite3.so.0; do
        resolved_gui="$(ldconfig -p 2>/dev/null | awk -v lib="${extra_gui_so}" '$1 == lib && $0 ~ /x86-64/ {print $NF; exit}')"
        if [[ -n "${resolved_gui}" && -r "${resolved_gui}" && ! -f "${BUNDLE_DIR}/runtime/lib/${extra_gui_so}" && ! -f "${BUNDLE_DIR}/shell/electron/syslib/${extra_gui_so}" ]]; then
            stage_system_library "${resolved_gui}" "shell/electron/syslib/${extra_gui_so}"
            collect_electron_syslibs "${resolved_gui}"
        fi
    done

    for nss_extra in /usr/lib/x86_64-linux-gnu/nss/libsoftokn3.so /usr/lib/x86_64-linux-gnu/nss/libfreeblpriv3.so /usr/lib/x86_64-linux-gnu/nss/libnssdbm3.so; do
        if [[ -r "${nss_extra}" ]]; then
            nss_base="$(basename -- "${nss_extra}")"
            if [[ ! -f "${BUNDLE_DIR}/shell/electron/syslib/${nss_base}" ]]; then
                stage_system_library "${nss_extra}" "shell/electron/syslib/${nss_base}"
                collect_electron_syslibs "${nss_extra}"
            fi
        fi
    done

    # Bundle compiled GLib/GTK3 GSettings schemas (~100KB) for minimal CentOS 7 hosts.
    if [[ -r /usr/share/glib-2.0/schemas/gschemas.compiled ]]; then
        mkdir -p "${BUNDLE_DIR}/shell/electron/schemas"
        cp -L /usr/share/glib-2.0/schemas/gschemas.compiled "${BUNDLE_DIR}/shell/electron/schemas/gschemas.compiled"
    fi

    # When the build host's gdk-pixbuf delegates image decoding to libglycin-2 (e.g. Ubuntu 26.04+),
    # bundle the core image/SVG glycin loaders and relocatable configs so GTK3 file dialogs work
    # on target hosts (CentOS 7.9, Rocky 8/9, Ubuntu 22.04/24.04) that lack glycin-loaders.
    if [[ -f "${BUNDLE_DIR}/shell/electron/syslib/libglycin-2.so.0" ]]; then
        echo "==> Bundling relocatable glycin image loaders for libgdk_pixbuf..."
        mkdir -p \
            "${BUNDLE_DIR}/shell/electron/glycin-loaders" \
            "${BUNDLE_DIR}/shell/electron/glycin-data/glycin-loaders/2+/conf.d"

        for glycin_loader in image-rs svg; do
            glycin_conf_src="/usr/share/glycin-loaders/2+/conf.d/glycin-${glycin_loader}.conf"
            if [[ ! -r "${glycin_conf_src}" ]]; then
                echo "error: libglycin-2.so.0 is bundled, but ${glycin_conf_src} is missing (install glycin-loaders)" >&2
                exit 1
            fi
            glycin_exec_src="$(awk -F= '/^Exec=/{print $2; exit}' "${glycin_conf_src}")"
            if [[ -z "${glycin_exec_src}" || ! -x "${glycin_exec_src}" ]]; then
                echo "error: glycin loader binary referenced by ${glycin_conf_src} is missing or not executable: ${glycin_exec_src}" >&2
                exit 1
            fi
            stage_system_library "${glycin_exec_src}" "shell/electron/glycin-loaders/glycin-${glycin_loader}"
            collect_electron_syslibs "${glycin_exec_src}"

            glycin_conf_dst="${BUNDLE_DIR}/shell/electron/glycin-data/glycin-loaders/2+/conf.d/glycin-${glycin_loader}.conf"
            awk -v old="Exec=${glycin_exec_src}" -v repl="Exec=vp-glycin-${glycin_loader}" \
                '{ if ($0 == old) print repl; else print $0 }' \
                "${glycin_conf_src}" > "${glycin_conf_dst}"
            if ! grep -qx "Exec=vp-glycin-${glycin_loader}" "${glycin_conf_dst}" ||
               grep -Eq '^Exec=/' "${glycin_conf_dst}"; then
                echo "error: failed to rewrite relocatable Exec alias in ${glycin_conf_dst}" >&2
                exit 1
            fi
        done
    fi

    # Provide a minimal MIT-authored fallback MIME database (globs2 + magic) appended at the end of
    # XDG_DATA_DIRS so GTK3/gdk-pixbuf can still identify built-in PNG/SVG icons on minimal hosts
    # lacking /usr/share/mime, without shadowing any host MIME database or icon themes.
    mkdir -p "${BUNDLE_DIR}/shell/electron/mime-fallback/mime"
    cat > "${BUNDLE_DIR}/shell/electron/mime-fallback/mime/globs2" <<'EOF'
50:image/png:*.png
50:image/svg+xml:*.svg
50:image/svg+xml-compressed:*.svgz
50:image/jpeg:*.jpg
50:image/jpeg:*.jpeg
50:image/gif:*.gif
50:image/bmp:*.bmp
50:image/webp:*.webp
50:image/tiff:*.tif
50:image/tiff:*.tiff
50:image/x-xpixmap:*.xpm
50:image/vnd.microsoft.icon:*.ico
EOF
    {
        printf 'MIME-Magic\000\012'
        printf '[50:image/png]\012>0=\000\010\211PNG\015\012\032\012\012'
        printf '[50:image/svg+xml]\012>0=\000\004<svg+256\012>0=\000\015<!DOCTYPE svg+256\012'
        printf '[50:image/jpeg]\012>0=\000\003\377\330\377\012'
        printf '[50:image/gif]\012>0=\000\006GIF89a\012>0=\000\006GIF87a\012'
        printf '[50:image/bmp]\012>0=\000\002BM\012'
        printf '[50:image/vnd.microsoft.icon]\012>0=\000\004\000\000\001\000\012'
        printf '[50:image/x-xpixmap]\012>0=\000\011/* XPM */\012'
        printf '[50:image/tiff]\012>0=\000\004II*\000\012>0=\000\004MM\000*\012'
        printf '[50:image/webp]\012>0=\000\004RIFF\0121>8=\000\004WEBP\012'
    } > "${BUNDLE_DIR}/shell/electron/mime-fallback/mime/magic"
fi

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

for extra_plug in "${EXTRA_PLUGINS[@]}"; do
    if [[ -f "${extra_plug}" && "${extra_plug}" == *.vpext ]]; then
        node "${REPO_ROOT}/packages/create-vp-plugin/bin/create-vp-plugin.mjs" \
            unpack "${extra_plug}" --dest "${BUNDLE_DIR}/plugins" --overwrite --host-version "${VERSION}"
    elif [[ -d "${extra_plug}" && -f "${extra_plug}/plugin.toml" ]]; then
        plug_name="$(basename -- "${extra_plug}")"
        rm -rf "${BUNDLE_DIR}/plugins/${plug_name}"
        cp -a "${extra_plug}" "${BUNDLE_DIR}/plugins/${plug_name}"
    else
        echo "error: --with-plugin path must be a plugin directory or .vpext archive: ${extra_plug}" >&2
        exit 1
    fi
done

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
    export VP_ORIG_LD_PRELOAD="${LD_PRELOAD-}"
    export VP_ORIG_XDG_DATA_DIRS="${XDG_DATA_DIRS-}"
    export VP_ORIG_XDG_DATA_HOME="${XDG_DATA_HOME-}"
    export VP_ORIG_FONTCONFIG_FILE="${FONTCONFIG_FILE-}"
    export VP_ORIG_GSETTINGS_SCHEMA_DIR="${GSETTINGS_SCHEMA_DIR-}"
    export VP_ORIG_GSETTINGS_BACKEND="${GSETTINGS_BACKEND-}"
    export VP_ORIG_GDK_BACKEND="${GDK_BACKEND-}"
    export VP_ORIG_GDK_PIXBUF_MODULE_FILE="${GDK_PIXBUF_MODULE_FILE-}"
    export VP_ORIG_GLYCIN_DATA_DIR="${GLYCIN_DATA_DIR-}"
    export VP_ORIG_GLIBC_TUNABLES="${GLIBC_TUNABLES-}"
    export VP_ENV_SNAPSHOT_TAKEN="1"
fi

export VP_ROOT
export VP_RUNTIME_ROOT="${VP_ROOT}/runtime"
export FONTCONFIG_FILE="${VP_ROOT}/runtime/etc/fonts/fonts.conf"
# Disable glibc rseq registration by default so bundled modern glibc runs reliably on
# legacy Linux 3.10.0 kernels (e.g. CentOS 7.9); HostCleanEnv restores VP_ORIG_GLIBC_TUNABLES.
if [[ -z "${GLIBC_TUNABLES:-}" ]]; then
    export GLIBC_TUNABLES="glibc.pthread.rseq=0"
elif [[ ":${GLIBC_TUNABLES}:" != *":glibc.pthread.rseq="* ]]; then
    export GLIBC_TUNABLES="${GLIBC_TUNABLES}:glibc.pthread.rseq=0"
fi

VP_LOADER="${VP_RUNTIME_ROOT}/ld-linux-x86-64.so.2"
VP_LIB_DIR="${VP_RUNTIME_ROOT}/lib"
VP_HOST_BIN="${VP_ROOT}/bin/vplatform-host"

has_vp_root_flag() {
    local arg
    for arg in "$@"; do
        if [[ "${arg}" == "--vp-root" ]]; then
            return 0
        fi
    done
    return 1
}

if [[ $# -ge 1 ]]; then
    case "$1" in
        --selfcheck|selfcheck)
            shift
            if has_vp_root_flag "$@"; then
                exec env -u LD_LIBRARY_PATH -u LD_PRELOAD \
                    "${VP_LOADER}" --library-path "${VP_LIB_DIR}" \
                    "${VP_HOST_BIN}" selfcheck "$@"
            else
                exec env -u LD_LIBRARY_PATH -u LD_PRELOAD \
                    "${VP_LOADER}" --library-path "${VP_LIB_DIR}" \
                    "${VP_HOST_BIN}" selfcheck --vp-root "${VP_ROOT}" "$@"
            fi
            ;;
        --headless|serve)
            shift
            if has_vp_root_flag "$@"; then
                exec env -u LD_LIBRARY_PATH -u LD_PRELOAD \
                    "${VP_LOADER}" --library-path "${VP_LIB_DIR}" \
                    "${VP_HOST_BIN}" serve "$@"
            else
                exec env -u LD_LIBRARY_PATH -u LD_PRELOAD \
                    "${VP_LOADER}" --library-path "${VP_LIB_DIR}" \
                    "${VP_HOST_BIN}" serve --vp-root "${VP_ROOT}" "$@"
            fi
            ;;
        -h|--help)
            echo "VPlatform Portable Launcher (Zero-Port, High-Version Private Runtime)"
            echo "Usage:"
            echo "  ./vplatform [workspace-dir]      Launch Micro-Client workbench GUI"
            echo "  ./vplatform --workspace <dir>    Launch Micro-Client and open workspace"
            echo "  ./vplatform --selfcheck          Verify private loader, libc isolation, 0 TCP ports & HostCleanEnv"
            echo "  ./vplatform --headless [...]     Run vplatform-host serve over zero-port stdio/fd pipes"
            echo "  ./vplatform serve --stdio-mux    Run single-stdio multiplexed remote SSH host"
            exit 0
            ;;
    esac
fi

ELECTRON_BIN="${VPLATFORM_ELECTRON_BIN:-}"
if [[ -z "${ELECTRON_BIN}" && -x "${VP_ROOT}/shell/electron/electron" ]]; then
    ELECTRON_BIN="${VP_ROOT}/shell/electron/electron"
fi

if [[ -n "${ELECTRON_BIN}" && -x "${ELECTRON_BIN}" ]]; then
    ELECTRON_DIR="$(cd -- "$(dirname -- "${ELECTRON_BIN}")" && pwd)"
    export VP_HOST_BIN="${VP_ROOT}/vplatform"
    export VP_WEB_ROOT="${VP_ROOT}/web"
    export VPLATFORM_HOST_BIN="${VP_ROOT}/vplatform"
    export VPLATFORM_WEB_DIR="${VP_ROOT}/web"
    export VPLATFORM_ROOT="${VP_ROOT}"
    if [[ -d "${ELECTRON_DIR}/schemas" ]]; then
        export GSETTINGS_SCHEMA_DIR="${ELECTRON_DIR}/schemas"
    fi
    if [[ -d "${ELECTRON_DIR}/mime-fallback" ]]; then
        export XDG_DATA_DIRS="${XDG_DATA_DIRS:-/usr/local/share:/usr/share}:${ELECTRON_DIR}/mime-fallback"
    fi
    if [[ -d "${ELECTRON_DIR}/glycin-loaders" && -d "${ELECTRON_DIR}/glycin-data" ]]; then
        export GLYCIN_DATA_DIR="${ELECTRON_DIR}/glycin-data"
        export VP_EXEC_GLYCIN_DIR="${ELECTRON_DIR}/glycin-loaders"
    fi
    export GSETTINGS_BACKEND="${GSETTINGS_BACKEND:-memory}"
    export GDK_BACKEND="${GDK_BACKEND:-x11}"

    ELECTRON_LIBPATH="${VP_LIB_DIR}:${ELECTRON_DIR}"
    if [[ -d "${ELECTRON_DIR}/syslib" ]]; then
        ELECTRON_LIBPATH="${ELECTRON_LIBPATH}:${ELECTRON_DIR}/syslib"
    fi

    if [[ -x "${ELECTRON_DIR}/ld-linux-x86-64.so.2" && -r "${ELECTRON_DIR}/libvp_exec_shim.so" ]]; then
        export VP_EXEC_LOADER="${ELECTRON_DIR}/ld-linux-x86-64.so.2"
        export VP_EXEC_LIBPATH="${ELECTRON_LIBPATH}"
        export VP_EXEC_ELECTRON="${ELECTRON_BIN}"
        # Use bare SONAME in LD_PRELOAD so glibc resolves libvp_exec_shim.so via --library-path
        # even when VP_ROOT contains whitespace (glibc splits LD_PRELOAD on whitespace).
        exec env -u LD_LIBRARY_PATH \
            LD_PRELOAD="libvp_exec_shim.so" \
            "${VP_EXEC_LOADER}" --library-path "${VP_EXEC_LIBPATH}" \
            "${VP_EXEC_ELECTRON}" \
            --no-sandbox --no-zygote --disable-gpu --disable-dev-shm-usage --disable-crash-reporter \
            "${VP_ROOT}/shell/main.mjs" "$@"
    fi

    exec env -u LD_LIBRARY_PATH -u LD_PRELOAD \
        "${VP_LOADER}" --library-path "${ELECTRON_LIBPATH}" \
        "${ELECTRON_BIN}" "${VP_ROOT}/shell/main.mjs" "$@"
fi

echo "VPlatform portable runtime bundle is ready at: ${VP_ROOT}" >&2
echo "No Electron binary bundled in this headless runtime archive." >&2
echo "Options:" >&2
echo "  1. Local GUI:  VPLATFORM_ELECTRON_BIN=/path/to/electron ./vplatform [workspace-dir]" >&2
echo "  2. Remote SSH: connect with Tauri/Micro-Client using './vplatform serve --stdio-mux'" >&2
echo "  3. Self-check: ./vplatform --selfcheck" >&2
exit 2
EOF
chmod 0755 "${BUNDLE_DIR}/vplatform"

# 6. Record the exact distro packages and license files for copied system libraries.
write_system_library_notices
verify_system_library_notices "${BUNDLE_DIR}"

# 7. Write deterministic runtime manifest.
HOST_GLIBC_VER="$(ldd --version 2>&1 | awk 'NR==1')"
{
    echo "# VPlatform High-Version Private Runtime Manifest"
    echo "version=${VERSION}"
    echo "source_date_epoch=${SOURCE_DATE_EPOCH}"
    echo "build_host_glibc=${HOST_GLIBC_VER}"
    echo "pt_interp=${INTERP_PATH}"
    echo "electron_source=${ELECTRON_SOURCE}"
    echo ""
    echo "# SHA-256 inventory (sorted)"
    (
        cd "${BUNDLE_DIR}"
        find bin runtime web shell licenses "${SYSTEM_LIBRARY_MANIFEST}" -type f -print0 \
            | LC_ALL=C sort -z | xargs -0 sha256sum
    )
} > "${BUNDLE_DIR}/runtime-manifest.txt"

echo "==> Assembled portable runtime bundle at ${BUNDLE_DIR} (${#BUNDLED_LIBS[@]} shared libs)"
