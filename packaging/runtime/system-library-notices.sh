#!/usr/bin/env bash
# Record package provenance when copying Debian/Ubuntu system libraries into the portable bundle.

SYSTEM_LIBRARY_MANIFEST=system-library-provenance.tsv
SYSTEM_LIBRARY_HEADER=$'archive_path\tsha256\tloader_path\tcanonical_path\tbinary_package\tbinary_version\tsource_package\tsource_version\tarchitecture\tcopyright_path'
declare -A SYSTEM_LIBRARY_SOURCES=()

stage_system_library() {
    local source="$1" archive_path="$2"
    install -m 0755 -- "${source}" "${BUNDLE_DIR}/${archive_path}"
    SYSTEM_LIBRARY_SOURCES["${archive_path}"]="${source}"
}

system_library_owner() {
    local reported="$1" canonical="$2" path listing owner
    local -a paths=("${canonical}" "${reported}")
    for path in "${canonical}" "${reported}"; do
        case "${path}" in
            /usr/lib/*|/usr/lib64/*) paths+=("${path#/usr}") ;;
            /lib/*|/lib64/*) paths+=("/usr${path}") ;;
        esac
    done
    for path in "${paths[@]}"; do
        listing="$(LC_ALL=C dpkg-query --search -- "${path}" 2>/dev/null)" || continue
        owner="${listing%": ${path}"}"
        if [[ "${listing}" == "${owner}: ${path}" &&
              "${owner}" =~ ^[a-z0-9][a-z0-9.+-]*(:[a-z0-9][a-z0-9-]*)?$ ]]; then
            printf '%s\n' "${owner}"
            return
        fi
    done
    echo "error: no unique installed Debian/Ubuntu package owns ${canonical} (reported as ${reported})" >&2
    return 1
}

common_license_names() {
    LC_ALL=C awk '{
        line = $0
        while (match(line, /\/usr\/share\/common-licenses\/[[:alnum:]][[:alnum:].+_-]*/)) {
            name = substr(line, RSTART, RLENGTH)
            line = substr(line, RSTART + RLENGTH)
            sub(/^.*\//, "", name)
            sub(/\.+$/, "", name)
            print name
        }
    }' "$1" | LC_ALL=C sort -u
}

stage_package_notices() {
    local package="$1" notice_dir="$2" name file references
    local doc_dir="/usr/share/doc/${package%%:*}"
    [[ -s "${BUNDLE_DIR}/${notice_dir}/copyright" ]] && return 0
    if [[ ! -s "${doc_dir}/copyright" ]]; then
        echo "error: installed package ${package} lacks ${doc_dir}/copyright" >&2
        return 1
    fi
    mkdir -p -- "${BUNDLE_DIR}/${notice_dir}" "${BUNDLE_DIR}/licenses/common-licenses"
    install -m 0644 -- "${doc_dir}/copyright" "${BUNDLE_DIR}/${notice_dir}/copyright"
    for file in "${doc_dir}"/*; do
        name="${file##*/}"
        case "${name,,}" in
            license*|copying*|notice*)
                if [[ -f "${file}" ]]; then
                    install -m 0644 -- "${file}" "${BUNDLE_DIR}/${notice_dir}/${name}"
                fi
                ;;
        esac
    done
    references="$(common_license_names "${doc_dir}/copyright")"
    while IFS= read -r name; do
        [[ -n "${name}" ]] || continue
        if [[ ! -s "/usr/share/common-licenses/${name}" ]]; then
            echo "error: package ${package} references unavailable common license ${name}" >&2
            return 1
        fi
        install -m 0644 -- "/usr/share/common-licenses/${name}" "${BUNDLE_DIR}/licenses/common-licenses/${name}"
    done <<< "${references}"
}

write_system_library_notices() {
    if ! command -v dpkg-query >/dev/null 2>&1; then
        echo 'error: portable release assembly requires Debian/Ubuntu package metadata (dpkg-query)' >&2
        return 1
    fi
    local archive_path source canonical owner metadata binary version source_package source_version arch
    local notice_dir sum source_sum paths
    paths="$(printf '%s\n' "${!SYSTEM_LIBRARY_SOURCES[@]}" | LC_ALL=C sort)"
    {
        printf '%s\n' "${SYSTEM_LIBRARY_HEADER}"
        while IFS= read -r archive_path; do
            source="${SYSTEM_LIBRARY_SOURCES[${archive_path}]}"
            canonical="$(realpath -e -- "${source}")"
            owner="$(system_library_owner "${source}" "${canonical}")"
            metadata="$(LC_ALL=C dpkg-query --show --showformat='${binary:Package}\t${Version}\t${source:Package}\t${source:Version}\t${Architecture}\n' -- "${owner}")"
            IFS=$'\t' read -r binary version source_package source_version arch <<< "${metadata}"
            if [[ "${binary}" != "${owner}" || -z "${version}" || -z "${source_package}" ||
                  -z "${source_version}" || "${arch}" != amd64 ]]; then
                echo "error: incomplete or unexpected installed package metadata for ${owner}" >&2
                return 1
            fi
            notice_dir="licenses/system-packages/${binary}"
            stage_package_notices "${binary}" "${notice_dir}"
            sum="$(sha256sum < "${BUNDLE_DIR}/${archive_path}")"
            source_sum="$(sha256sum < "${canonical}")"
            if [[ "${sum}" != "${source_sum}" ]]; then
                echo "error: copied library ${archive_path} differs from ${canonical}" >&2
                return 1
            fi
            printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
                "${archive_path}" "${sum%% *}" "${source}" "${canonical}" "${binary}" \
                "${version}" "${source_package}" "${source_version}" "${arch}" "${notice_dir}/copyright"
        done <<< "${paths}"
    } > "${BUNDLE_DIR}/${SYSTEM_LIBRARY_MANIFEST}"
}

verify_system_library_notices() {
    local bundle="$1" path checksum reported canonical package version source source_version arch notice
    local header expected sum refs name covered=0
    local -a roots=(runtime/lib runtime/ld-linux-x86-64.so.2)
    local -A expected_paths=() packages_checked=()
    if [[ -d "${bundle}/shell/electron" ]]; then
        roots+=(shell/electron/syslib shell/electron/ld-linux-x86-64.so.2)
        if [[ -d "${bundle}/shell/electron/glycin-loaders" ]]; then
            roots+=(shell/electron/glycin-loaders)
        fi
    fi
    expected="$(cd -- "${bundle}" && find "${roots[@]}" ! -type d -print)" || return 1
    if [[ -z "${expected}" ]]; then
        echo 'error: extracted bundle contains no system libraries' >&2
        return 1
    fi
    while IFS= read -r path; do
        expected_paths["${path}"]=1
    done <<< "${expected}"
    if [[ ! -s "${bundle}/${SYSTEM_LIBRARY_MANIFEST}" ]]; then
        echo "error: missing ${SYSTEM_LIBRARY_MANIFEST} in ${bundle}" >&2
        return 1
    fi
    {
        IFS= read -r header
        if [[ "${header}" != "${SYSTEM_LIBRARY_HEADER}" ]]; then
            echo "error: invalid system library provenance header in ${bundle}" >&2
            return 1
        fi
        while IFS=$'\t' read -r path checksum reported canonical package version source source_version arch notice; do
            if [[ -z "${path}" || "${expected_paths[${path}]:-}" != 1 ]]; then
                echo "error: unexpected or duplicate system library inventory path ${path}" >&2
                return 1
            fi
            if [[ ! "${package}" =~ ^[a-z0-9][a-z0-9.+-]*(:[a-z0-9][a-z0-9-]*)?$ ||
                  "${notice}" != "licenses/system-packages/${package}/copyright" ||
                  ! -s "${bundle}/${notice}" || ! -f "${bundle}/${path}" || -L "${bundle}/${path}" ||
                  "${reported}" != /* || "${canonical}" != /* || -z "${version}" || -z "${source}" ||
                  -z "${source_version}" || "${arch}" != amd64 ]]; then
                echo "error: library provenance or package copyright missing for ${path}" >&2
                return 1
            fi
            sum="$(sha256sum < "${bundle}/${path}")" || return 1
            if [[ "${sum%% *}" != "${checksum}" ]]; then
                echo "error: library provenance checksum mismatch for ${path}" >&2
                return 1
            fi
            if [[ -z "${packages_checked[${package}]:-}" ]]; then
                refs="$(common_license_names "${bundle}/${notice}")" || return 1
                while IFS= read -r name; do
                    [[ -n "${name}" ]] || continue
                    if [[ ! -s "${bundle}/licenses/common-licenses/${name}" ]]; then
                        echo "error: common license ${name} referenced by ${package} is missing" >&2
                        return 1
                    fi
                done <<< "${refs}"
                packages_checked["${package}"]=1
            fi
            expected_paths["${path}"]=0
            covered=$((covered + 1))
        done
    } < "${bundle}/${SYSTEM_LIBRARY_MANIFEST}"
    if [[ "${covered}" != "${#expected_paths[@]}" ]]; then
        echo 'error: system library provenance inventory differs from archived files' >&2
        return 1
    fi
    printf 'Verified distro notices for %s system libraries from %s packages\n' "${covered}" "${#packages_checked[@]}"
}
