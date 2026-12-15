#!/usr/bin/env bash
set -euo pipefail

if [[ -d "${HOME}/.local/bin" ]]; then
    export PATH="${HOME}/.local/bin:${PATH}"
fi
if [[ -d "${HOME}/.cargo/bin" ]]; then
    export PATH="${HOME}/.cargo/bin:${PATH}"
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

JOB="all"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --job)
            if [[ $# -lt 2 ]]; then
                echo "error: --job requires an argument" >&2
                exit 2
            fi
            JOB="$2"
            shift 2
            ;;
        -h|--help)
            echo "Usage: $0 [--job <all|static-lint|license-audit|boundaries|rust-clippy|rust-test|ts-build-test|zero-port-e2e|ldd-closure|runtime-pack>]" >&2
            exit 0
            ;;
        *)
            echo "error: unknown argument: $1" >&2
            exit 2
            ;;
    esac
done

require_cmd() {
    local cmd="$1"
    local hint="$2"
    if ! command -v "${cmd}" >/dev/null 2>&1; then
        echo "error: required tool '${cmd}' not found in PATH. ${hint}" >&2
        exit 1
    fi
}

run_static_lint() {
    echo "==> [gate: static-lint] cargo fmt check"
    cargo fmt --all -- --check

    echo "==> [gate: static-lint] bash script syntax check"
    local sh_files=()
    mapfile -t sh_files < <(find scripts packaging/runtime -type f -name '*.sh' 2>/dev/null | sort)
    if [[ ${#sh_files[@]} -gt 0 ]]; then
        for f in "${sh_files[@]}"; do
            bash -n "${f}"
        done
        echo "bash -n OK (${#sh_files[@]} scripts)"
    fi

    echo "==> [gate: static-lint] required documentation presence"
    local req_docs=(
        "README.md"
        "AGENT.md"
        "LICENSE"
        "THIRD_PARTY_NOTICES.md"
        "docs/RELEASING.md"
        "docs/architecture/00-system-blueprint.md"
        "docs/architecture/01-contracts-and-protocols.md"
        "docs/architecture/02-plugin-extension-spec.md"
        "docs/architecture/03-roadmap-and-migration-plan.md"
    )
    for d in "${req_docs[@]}"; do
        if [[ ! -s "${d}" ]]; then
            echo "error: required doc missing or empty: ${d}" >&2
            exit 1
        fi
    done

    echo "==> [gate: static-lint] hygiene & secret guard"
    local bad_paths
    bad_paths="$({ git ls-files; git diff --cached --name-only; } | sort -u | grep -E '(^|/)\.internal/|^evidence/local-|\.libdb$|\.lib$|\.AppImage$|\.tar\.zst$' || true)"
    if [[ -n "${bad_paths}" ]]; then
        echo "error: forbidden tracked/staged path(s) detected:" >&2
        echo "${bad_paths}" >&2
        exit 1
    fi

    local pk_pat gh_pat aws_pat
    pk_pat="-----BEGIN ([A-Z0-9 ]+ )?PRIVATE"" KEY-----"
    gh_pat="ghp""_[A-Za-z0-9]{20,}"
    aws_pat="AKIA""[0-9A-Z]{16}"
    if git grep -n -I -E "${pk_pat}|${gh_pat}|${aws_pat}" -- ':!scripts/gates.sh' >/dev/null 2>&1; then
        echo "error: potential secret/private key material found in tracked files" >&2
        git grep -n -I -E "${pk_pat}|${gh_pat}|${aws_pat}" -- ':!scripts/gates.sh' >&2 || true
        exit 1
    fi

    echo "==> [gate: static-lint] conventional commits check"
    local base_ref=""
    if [[ -n "${GITHUB_BASE_REF:-}" ]] && git rev-parse --verify "origin/${GITHUB_BASE_REF}" >/dev/null 2>&1; then
        base_ref="origin/${GITHUB_BASE_REF}"
    elif git rev-parse --verify dev >/dev/null 2>&1; then
        local current_branch
        current_branch="$(git rev-parse --abbrev-ref HEAD)"
        if [[ "${current_branch}" != "dev" ]] && git merge-base dev HEAD >/dev/null 2>&1; then
            base_ref="dev"
        elif git rev-parse --verify main >/dev/null 2>&1 && git merge-base main HEAD >/dev/null 2>&1; then
            base_ref="main"
        fi
    elif git rev-parse --verify main >/dev/null 2>&1 && git merge-base main HEAD >/dev/null 2>&1; then
        base_ref="main"
    fi

    if [[ -n "${base_ref}" ]]; then
        local commit_subjects
        commit_subjects="$(git log --no-merges --format=%s "${base_ref}..HEAD")"
        if [[ -n "${commit_subjects}" ]]; then
            local cc_regex='^(feat|fix|perf|refactor|test|docs|build|ci|chore)(\([a-z0-9-]+\))?!?: .+'
            while IFS= read -r subj; do
                if [[ ! "${subj}" =~ ${cc_regex} ]]; then
                    echo "error: commit subject violates Conventional Commits: '${subj}'" >&2
                    exit 1
                fi
            done <<< "${commit_subjects}"
            echo "conventional commits OK ($(echo "${commit_subjects}" | wc -l) commit(s) checked against ${base_ref})"
        fi
    fi
}

run_license_audit() {
    echo "==> [gate: license-audit] cargo-deny check"
    require_cmd cargo-deny "Install via: cargo install --locked cargo-deny"
    if [[ "${CI:-false}" == "true" && "${CARGO_NET_OFFLINE:-false}" != "true" ]]; then
        cargo deny check licenses advisories bans
        return 0
    fi
    if [[ "${CARGO_NET_OFFLINE:-false}" != "true" ]] && cargo deny check licenses advisories bans 2>/dev/null; then
        return 0
    fi
    # Local/offline fallback: if ~/.cargo/advisory-dbs is read-only (e.g. sandbox), mirror into a temp CARGO_HOME.
    local src_cargo_home="${CARGO_HOME:-${HOME}/.cargo}"
    if [[ -d "${src_cargo_home}/advisory-dbs" && ! -w "${src_cargo_home}/advisory-dbs" ]]; then
        local tmp_home
        tmp_home="$(mktemp -d)"
        trap 'rm -rf "${tmp_home}"' RETURN
        ln -s "${src_cargo_home}/registry" "${tmp_home}/registry"
        cp -a "${src_cargo_home}/advisory-dbs" "${tmp_home}/advisory-dbs"
        CARGO_HOME="${tmp_home}" cargo deny --offline check licenses advisories bans
    else
        cargo deny --offline check licenses advisories bans
    fi
}

run_boundaries() {
    echo "==> [gate: boundaries] negative-control self-test & architecture audit"
    require_cmd node "Install Node.js >= 22"
    node scripts/check-boundaries.mjs --self-test
    node scripts/check-boundaries.mjs
}

run_rust_clippy() {
    echo "==> [gate: rust-clippy] cargo metadata & clippy"
    cargo metadata --format-version 1 --filter-platform x86_64-unknown-linux-gnu >/dev/null
    cargo clippy --workspace --all-targets -- -D warnings
}

run_rust_test() {
    echo "==> [gate: rust-test] debug & release workspace builds"
    cargo build --workspace
    cargo build --release --workspace

    if command -v cargo-nextest >/dev/null 2>&1; then
        echo "==> [gate: rust-test] cargo nextest run --workspace"
        cargo nextest run --workspace
    else
        echo "notice: cargo-nextest not found; falling back to cargo test --workspace"
        cargo test --workspace
    fi
}

run_ts_build_test() {
    echo "==> [gate: ts-build-test] pnpm build, typecheck & test"
    require_cmd pnpm "Install pnpm >= 9"
    pnpm -r build
    pnpm -r typecheck
    pnpm -r test
}

run_zero_port_e2e() {
    echo "==> [gate: zero-port-e2e] Rust 5-fd zero-port E2E & micro-client protocol/bridge E2E"
    if [[ ! -x "${REPO_ROOT}/target/release/vplatform-host" ]]; then
        cargo build --release -p vplatform-host
    fi
    cargo test --release -p vplatform-host --test zero_port_e2e -- --nocapture
    node --test shells/micro-client/tests/*.test.mjs
}

run_ldd_closure() {
    local host_bin="${REPO_ROOT}/target/release/vplatform-host"
    echo "==> [gate: ldd-closure] auditing ${host_bin}"
    if [[ ! -x "${host_bin}" ]]; then
        cargo build --release -p vplatform-host
    fi
    bash "${SCRIPT_DIR}/check-ldd-closure.sh" "${host_bin}"
}

run_runtime_pack() {
    echo "==> [gate: runtime-pack] build portable desktop archive & verify runtime and workbench startup"
    bash "${REPO_ROOT}/packaging/runtime/build.sh"
    bash "${REPO_ROOT}/packaging/runtime/verify-runtime.sh"
    bash "${REPO_ROOT}/packaging/runtime/verify-desktop.sh"
}

case "${JOB}" in
    all)
        run_static_lint
        run_license_audit
        run_boundaries
        run_rust_clippy
        run_rust_test
        run_ts_build_test
        run_zero_port_e2e
        run_ldd_closure
        run_runtime_pack
        ;;
    static-lint)
        run_static_lint
        ;;
    license-audit)
        run_license_audit
        ;;
    boundaries)
        run_boundaries
        ;;
    rust-clippy)
        run_rust_clippy
        ;;
    rust-test)
        run_rust_test
        ;;
    ts-build-test)
        run_ts_build_test
        ;;
    zero-port-e2e)
        run_zero_port_e2e
        ;;
    ldd-closure)
        run_ldd_closure
        ;;
    runtime-pack)
        run_runtime_pack
        ;;
    *)
        echo "error: invalid --job '${JOB}'" >&2
        exit 2
        ;;
esac

echo "==> gate '${JOB}' PASSED"
