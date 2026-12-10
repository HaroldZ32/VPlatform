//! Immutable `TargetSnapshot` construction, content-addressed SHA-256 `snapshotId`,
//! bounded workspace file-tree listing, and stateful `WorkspaceSession`.

use crate::config::{
    ConfigWarning, GeneratorSpec, LoadedWorkspaceConfig, RootSource, SimVerificationSpec,
    TargetConfig, TargetKind, load_workspace_config,
};
use crate::env::{Env, Variables};
use crate::filelist::{
    FilelistDiagnostic, normalize_define, normalize_path, parse_filelists, resolve_against,
};
use crate::provenance::ProvenanceEntry;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

const IGNORED_TREE_DIRS: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "target",
    ".bsp",
    ".metals",
    ".bloop",
    "__pycache__",
    "sim_build",
];

/// Immutable Contract 1 `TargetSnapshot` serialized with exact camelCase keys matching
/// `packages/contracts/src/types.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetSnapshot {
    pub snapshot_id: String,
    pub target_name: String,
    pub kind: TargetKind,
    pub root_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_module: Option<String>,
    pub param_overrides: BTreeMap<String, String>,
    pub filelists: Vec<String>,
    pub source_files: Vec<String>,
    pub external_files: Vec<String>,
    pub include_dirs: Vec<String>,
    pub defines: Vec<String>,
    pub libdb_paths: Vec<String>,
    pub constraint_paths: Vec<String>,
    pub policy_paths: Vec<String>,
    pub waiver_paths: Vec<String>,
    pub variables: BTreeMap<String, String>,
    pub missing_variables: Vec<String>,
    pub diagnostics: Vec<FilelistDiagnostic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generators: Option<Vec<GeneratorSpec>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification: Option<Vec<SimVerificationSpec>>,
}

/// Summary of an available target configured in the workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetSummary {
    pub name: String,
    pub kind: TargetKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_module: Option<String>,
}

/// One node in the workspace `Files` tree panel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub in_filelist: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<WorkspaceFileNode>,
}

/// Bounded workspace file tree + `externalFiles` (`From filelist (N)`) payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFilesListing {
    pub root_dir: String,
    pub tree: Vec<WorkspaceFileNode>,
    pub external_files: Vec<String>,
    pub filelist_count: usize,
}

/// Response bundle returned when opening, switching, reloading, or updating a workspace.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceOpenResult {
    pub snapshot: TargetSnapshot,
    pub targets: Vec<TargetSummary>,
    pub root_source: RootSource,
    pub config_warnings: Vec<ConfigWarning>,
    pub provenance: Vec<ProvenanceEntry>,
}

/// Stateful host-side workspace session managing active target, runtime variable overrides,
/// and deterministic snapshot generation.
#[derive(Debug, Clone)]
pub struct WorkspaceSession {
    env: Env,
    start_dir: PathBuf,
    loaded: LoadedWorkspaceConfig,
    active_target: String,
    runtime_variables: BTreeMap<String, String>,
    active_snapshot: TargetSnapshot,
}

impl WorkspaceSession {
    /// Opens a workspace starting from `start_dir`, discovering root, loading `vplatform.toml`,
    /// parsing `.f / -F` filelists, and producing the initial `TargetSnapshot`.
    #[must_use]
    pub fn open(
        start_dir: &Path,
        requested_target: Option<&str>,
        runtime_variables: BTreeMap<String, String>,
        env: Env,
    ) -> Self {
        let loaded = load_workspace_config(start_dir, &env);
        let active_target = choose_target_name(&loaded, requested_target);
        let active_snapshot =
            build_target_snapshot(&loaded, &active_target, &runtime_variables, &env);
        Self {
            env,
            start_dir: start_dir.to_path_buf(),
            loaded,
            active_target,
            runtime_variables,
            active_snapshot,
        }
    }

    #[must_use]
    pub fn active_snapshot(&self) -> &TargetSnapshot {
        &self.active_snapshot
    }

    #[must_use]
    pub fn targets(&self) -> Vec<TargetSummary> {
        list_target_summaries(&self.loaded)
    }

    #[must_use]
    pub fn open_result(&self) -> WorkspaceOpenResult {
        WorkspaceOpenResult {
            snapshot: self.active_snapshot.clone(),
            targets: self.targets(),
            root_source: self.loaded.root_source,
            config_warnings: self.loaded.warnings.clone(),
            provenance: self.loaded.provenance.clone(),
        }
    }

    /// Switches to `target_name` (creating a clean lint default view if targeting `"default"`).
    pub fn switch_target(&mut self, target_name: &str) -> Result<WorkspaceOpenResult, String> {
        let known: Vec<String> = self.targets().into_iter().map(|t| t.name).collect();
        if !known.iter().any(|n| n == target_name) {
            return Err(format!(
                "unknown target '{target_name}' (available: {})",
                known.join(", ")
            ));
        }
        self.active_target = target_name.to_string();
        self.active_snapshot = build_target_snapshot(
            &self.loaded,
            &self.active_target,
            &self.runtime_variables,
            &self.env,
        );
        Ok(self.open_result())
    }

    /// Reloads `vplatform.toml` and all `.f / -F` filelists from disk, keeping runtime variables.
    #[must_use]
    pub fn reload(&mut self) -> WorkspaceOpenResult {
        self.loaded = load_workspace_config(&self.start_dir, &self.env);
        self.active_target = choose_target_name(&self.loaded, Some(&self.active_target));
        self.active_snapshot = build_target_snapshot(
            &self.loaded,
            &self.active_target,
            &self.runtime_variables,
            &self.env,
        );
        self.open_result()
    }

    /// Merges interactive user-supplied variables (e.g. from the Missing Variables modal)
    /// and immediately rebuilds the active `TargetSnapshot`.
    #[must_use]
    pub fn update_variables(&mut self, vars: BTreeMap<String, String>) -> WorkspaceOpenResult {
        for (k, v) in vars {
            if v.trim().is_empty() {
                self.runtime_variables.remove(&k);
            } else {
                self.runtime_variables.insert(k, v);
            }
        }
        self.active_snapshot = build_target_snapshot(
            &self.loaded,
            &self.active_target,
            &self.runtime_variables,
            &self.env,
        );
        self.open_result()
    }

    /// Lists project files (bounded to `max_depth`) annotated with `inFilelist` plus
    /// `externalFiles` (`From filelist (N)`).
    #[must_use]
    pub fn list_files(&self, max_depth: usize) -> WorkspaceFilesListing {
        list_workspace_files(&self.loaded.root_dir, &self.active_snapshot, max_depth)
    }
}

fn choose_target_name(loaded: &LoadedWorkspaceConfig, requested: Option<&str>) -> String {
    if let Some(req) = requested
        && (loaded.config.targets.contains_key(req)
            || (loaded.config.targets.is_empty() && req == "default"))
    {
        return req.to_string();
    }
    if let Some(def) = &loaded.config.project.default_target
        && loaded.config.targets.contains_key(def)
    {
        return def.clone();
    }
    if let Some(first) = loaded.config.targets.keys().next() {
        return first.clone();
    }
    "default".to_string()
}

fn list_target_summaries(loaded: &LoadedWorkspaceConfig) -> Vec<TargetSummary> {
    if loaded.config.targets.is_empty() {
        return vec![TargetSummary {
            name: "default".to_string(),
            kind: TargetKind::Lint,
            top_module: loaded.config.project.top_module.clone(),
        }];
    }
    loaded
        .config
        .targets
        .iter()
        .map(|(name, tc)| TargetSummary {
            name: name.clone(),
            kind: tc.kind,
            top_module: tc
                .top_module
                .clone()
                .or_else(|| loaded.config.project.top_module.clone()),
        })
        .collect()
}

/// Builds a deterministic Contract 1 [`TargetSnapshot`] from loaded workspace configuration,
/// target overrides, runtime variables, and environment.
#[must_use]
pub fn build_target_snapshot(
    loaded: &LoadedWorkspaceConfig,
    target_name: &str,
    runtime_variables: &BTreeMap<String, String>,
    env: &Env,
) -> TargetSnapshot {
    let root = &loaded.root_dir;
    let proj = &loaded.config.project;
    let target_cfg: TargetConfig = loaded
        .config
        .targets
        .get(target_name)
        .cloned()
        .unwrap_or_default();

    let mut effective_vars = proj.variables.clone();
    for (k, v) in &target_cfg.variables {
        effective_vars.insert(k.clone(), v.clone());
    }
    for (k, v) in runtime_variables {
        effective_vars.insert(k.clone(), v.clone());
    }

    let variables = Variables::new(effective_vars.clone(), BTreeMap::new(), env);

    // Determine configured filelists; if none configured in `vplatform.toml`, auto-discover
    // top-level `*.f` files sorted lexicographically inside `root_dir`.
    let mut configured_fls: Vec<PathBuf> = Vec::new();
    let mut fl_seen = BTreeSet::new();
    for raw in proj.filelists.iter().chain(target_cfg.filelists.iter()) {
        let p = resolve_against(root, raw);
        if fl_seen.insert(p.clone()) {
            configured_fls.push(p);
        }
    }
    if configured_fls.is_empty() {
        configured_fls = discover_top_level_filelists(root);
    }

    let parsed = parse_filelists(&configured_fls, root, &variables);

    // Merge include dirs: project -> target -> filelists (deduplicated, preserving order).
    let mut include_dirs = Vec::new();
    let mut inc_seen = BTreeSet::new();
    for raw in proj
        .include_dirs
        .iter()
        .chain(target_cfg.include_dirs.iter())
    {
        let p = resolve_against(root, raw);
        if inc_seen.insert(p.clone()) {
            include_dirs.push(p.to_string_lossy().into_owned());
        }
    }
    for p in parsed.include_dirs {
        if inc_seen.insert(p.clone()) {
            include_dirs.push(p.to_string_lossy().into_owned());
        }
    }

    // Merge defines: project -> target -> filelists.
    let mut defines = Vec::new();
    let mut def_seen = BTreeSet::new();
    for raw in proj.defines.iter().chain(target_cfg.defines.iter()) {
        if let Some(norm) = normalize_define(raw)
            && def_seen.insert(norm.clone())
        {
            defines.push(norm);
        }
    }
    for d in parsed.defines {
        if def_seen.insert(d.clone()) {
            defines.push(d);
        }
    }

    // Partition `sourceFiles` vs `externalFiles` (files outside canonical `root_dir`).
    let canon_root = std::fs::canonicalize(root).unwrap_or_else(|_| normalize_path(root));
    let mut source_files = Vec::with_capacity(parsed.source_files.len());
    let mut external_files = Vec::new();
    for src in parsed.source_files {
        let s = src.to_string_lossy().into_owned();
        let probe = std::fs::canonicalize(&src).unwrap_or_else(|_| normalize_path(&src));
        if !probe.starts_with(&canon_root) {
            external_files.push(s.clone());
        }
        source_files.push(s);
    }

    let resolve_list = |a: &[String], b: &[String]| -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        for raw in a.iter().chain(b.iter()) {
            let p = resolve_against(root, raw).to_string_lossy().into_owned();
            if seen.insert(p.clone()) {
                out.push(p);
            }
        }
        out
    };

    let mut param_overrides = proj.param_overrides.clone();
    for (k, v) in &target_cfg.param_overrides {
        param_overrides.insert(k.clone(), v.clone());
    }

    let generators: Vec<GeneratorSpec> = proj
        .generators
        .iter()
        .chain(target_cfg.generators.iter())
        .cloned()
        .collect();
    let verification: Vec<SimVerificationSpec> = proj
        .verification
        .iter()
        .chain(target_cfg.verification.iter())
        .cloned()
        .collect();

    let mut snapshot = TargetSnapshot {
        snapshot_id: String::new(),
        target_name: target_name.to_string(),
        kind: target_cfg.kind,
        root_dir: canon_root.to_string_lossy().into_owned(),
        top_module: target_cfg.top_module.or_else(|| proj.top_module.clone()),
        param_overrides,
        filelists: parsed
            .filelists
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
        source_files,
        external_files,
        include_dirs,
        defines,
        libdb_paths: resolve_list(&proj.libdb_paths, &target_cfg.libdb_paths),
        constraint_paths: resolve_list(&proj.constraint_paths, &target_cfg.constraint_paths),
        policy_paths: resolve_list(&proj.policy_paths, &target_cfg.policy_paths),
        waiver_paths: resolve_list(&proj.waiver_paths, &target_cfg.waiver_paths),
        variables: effective_vars,
        missing_variables: parsed.missing_variables,
        diagnostics: parsed.diagnostics,
        generators: (!generators.is_empty()).then_some(generators),
        verification: (!verification.is_empty()).then_some(verification),
    };

    let canonical_json = serde_json::to_vec(&snapshot).unwrap_or_default();
    snapshot.snapshot_id = sha256_hex(&canonical_json);
    snapshot
}

fn discover_top_level_filelists(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut found: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.extension().is_some_and(|ext| ext == "f"))
        .map(|p| normalize_path(&p))
        .collect();
    found.sort();
    found
}

/// Builds a bounded directory tree for `root_dir` marking files included in the active filelist,
/// paired with `externalFiles` (`From filelist (N)`).
#[must_use]
pub fn list_workspace_files(
    root_dir: &Path,
    snapshot: &TargetSnapshot,
    max_depth: usize,
) -> WorkspaceFilesListing {
    let filelist_set: BTreeSet<PathBuf> = snapshot
        .source_files
        .iter()
        .map(|p| {
            let pb = PathBuf::from(p);
            std::fs::canonicalize(&pb).unwrap_or_else(|_| normalize_path(&pb))
        })
        .collect();

    let tree = scan_dir_tree(root_dir, &filelist_set, 0, max_depth.min(12));
    WorkspaceFilesListing {
        root_dir: snapshot.root_dir.clone(),
        tree,
        external_files: snapshot.external_files.clone(),
        filelist_count: snapshot.source_files.len(),
    }
}

fn scan_dir_tree(
    dir: &Path,
    filelist_set: &BTreeSet<PathBuf>,
    depth: usize,
    max_depth: usize,
) -> Vec<WorkspaceFileNode> {
    if depth > max_depth {
        return Vec::new();
    }
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    let mut files = Vec::new();

    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            if IGNORED_TREE_DIRS.contains(&name.as_str()) {
                continue;
            }
            let children = scan_dir_tree(&path, filelist_set, depth + 1, max_depth);
            let any_child_in_fl = children.iter().any(|c| c.in_filelist);
            dirs.push(WorkspaceFileNode {
                name,
                path: normalize_path(&path).to_string_lossy().into_owned(),
                is_dir: true,
                in_filelist: any_child_in_fl,
                children,
            });
        } else if meta.is_file() {
            let canon = std::fs::canonicalize(&path).unwrap_or_else(|_| normalize_path(&path));
            let in_fl = filelist_set.contains(&canon);
            files.push(WorkspaceFileNode {
                name,
                path: canon.to_string_lossy().into_owned(),
                is_dir: false,
                in_filelist: in_fl,
                children: Vec::new(),
            });
        }
    }

    dirs.sort_by(|a, b| a.name.cmp(&b.name));
    files.sort_by(|a, b| a.name.cmp(&b.name));
    dirs.extend(files);
    dirs
}

// ---------------- Pure-Rust FIPS 180-4 SHA-256 (0 external crate deps) ----------------

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

#[must_use]
pub fn sha256_hex(data: &[u8]) -> String {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = data.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{word:08x}");
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::{WorkspaceSession, sha256_hex};
    use crate::config::TargetKind;
    use crate::env::Env;
    use std::collections::BTreeMap;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn sha256_matches_fips_test_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn session_handles_multi_target_external_ip_and_missing_var_resolution() {
        let dir = TempDir::new().expect("tempdir");
        let proj = dir.path().join("soc_proj");
        let ext_ip = dir.path().join("shared_ip");
        fs::create_dir_all(proj.join("rtl")).expect("mkdir rtl");
        fs::create_dir_all(proj.join("tb")).expect("mkdir tb");
        fs::create_dir_all(&ext_ip).expect("mkdir ip");

        fs::write(proj.join("rtl/alu.sv"), "module alu; endmodule\n").expect("write alu");
        fs::write(proj.join("tb/tb_alu.sv"), "module tb_alu; endmodule\n").expect("write tb");
        fs::write(ext_ip.join("axi_xbar.sv"), "module axi_xbar; endmodule\n").expect("write ip");

        fs::write(
            proj.join("rtl/lint.f"),
            "rtl/alu.sv\n${COMMON_IP}/axi_xbar.sv\n",
        )
        .expect("write lint.f");
        fs::write(proj.join("tb/sim.f"), "-f rtl/lint.f\ntb/tb_alu.sv\n").expect("write sim.f");

        fs::write(
            proj.join("vplatform.toml"),
            r#"
[project]
name = "soc_demo"
default_target = "lint"
top_module = "alu"
libdb_paths = ["libs/stdcell.libdb"]
constraint_paths = ["constraints/top.sgdc"]

[[project.generators]]
id = "xbar-gen"
kind = "spinal-sbt"
workingDir = "hw_gen"
offline = true
emittedFilelist = "rtl/lint.f"

[targets.lint]
kind = "lint"
filelists = ["rtl/lint.f"]
defines = ["LINT_MODE"]

[targets.sim]
kind = "sim"
top_module = "tb_alu"
filelists = ["tb/sim.f"]
defines = ["SIM_MODE=1"]

[[targets.sim.verification]]
id = "alu-cocotb"
framework = "cocotb"
simulator = "verilator"
testEntries = ["tb/test_alu.py"]
waveFormat = "fst"
envMode = "host-clean"
"#,
        )
        .expect("write vplatform.toml");

        let env = Env::from_pairs([("HOME", dir.path().to_string_lossy().as_ref())]);
        let mut session = WorkspaceSession::open(&proj, None, BTreeMap::new(), env);

        // Initially COMMON_IP is missing -> collected in missing_variables, not crashed.
        let snap1 = session.active_snapshot().clone();
        assert_eq!(snap1.target_name, "lint");
        assert_eq!(snap1.kind, TargetKind::Lint);
        assert_eq!(snap1.missing_variables, vec!["COMMON_IP"]);
        assert_eq!(snap1.source_files.len(), 1);
        assert!(snap1.external_files.is_empty());
        assert_eq!(snap1.generators.as_ref().map(Vec::len), Some(1));

        // Resolve COMMON_IP dynamically -> external IP appears in both sourceFiles and externalFiles!
        let mut patch = BTreeMap::new();
        patch.insert(
            "COMMON_IP".to_string(),
            ext_ip.to_string_lossy().into_owned(),
        );
        let res2 = session.update_variables(patch);
        assert!(res2.snapshot.missing_variables.is_empty());
        assert_eq!(res2.snapshot.source_files.len(), 2);
        assert_eq!(res2.snapshot.external_files.len(), 1);
        assert!(res2.snapshot.external_files[0].ends_with("axi_xbar.sv"));
        assert_ne!(snap1.snapshot_id, res2.snapshot.snapshot_id);

        // File listing marks in_filelist and surfaces external_files for `From filelist (N)`.
        let files = session.list_files(6);
        assert_eq!(files.external_files.len(), 1);
        assert_eq!(files.filelist_count, 2);

        // Switch target to `sim` -> topModule becomes tb_alu, verification slot populated.
        let res3 = session.switch_target("sim").expect("switch to sim");
        assert_eq!(res3.snapshot.target_name, "sim");
        assert_eq!(res3.snapshot.kind, TargetKind::Sim);
        assert_eq!(res3.snapshot.top_module.as_deref(), Some("tb_alu"));
        assert_eq!(res3.snapshot.source_files.len(), 3);
        assert_eq!(res3.snapshot.verification.as_ref().map(Vec::len), Some(1));
    }
}
