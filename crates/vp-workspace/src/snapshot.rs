//! Immutable `TargetSnapshot` construction, content-addressed SHA-256 `snapshotId`,
//! bounded workspace file-tree listing, and stateful `WorkspaceSession`.

use crate::config::{
    ConfigWarning, GeneratorSpec, LoadedWorkspaceConfig, PROJECT_CONFIG_FILE, ProjectSettings,
    RootSource, SimVerificationSpec, TargetConfig, TargetKind, display_or_relative_path,
    load_workspace_config, persist_filelists_to_toml,
};
use crate::env::{Env, Variables, XdgDirs};
use crate::filelist::{
    FilelistDiagnostic, normalize_define, normalize_path, parse_with_libraries, resolve_against,
};
use crate::provenance::{ConfigSource, ProvenanceEntry};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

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

/// Read-only migration hints. Existing personal preferences always take priority.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUi {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vnc_crisp: Option<bool>,
}

impl ProjectUi {
    fn is_empty(&self) -> bool {
        self == &Self::default()
    }
}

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
    /// All parsed filelists, including recursive -f and -F includes.
    pub filelists: Vec<String>,
    /// Entry points discovered in the project root when no scope specifies filelists.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub auto_filelists: Vec<String>,
    #[serde(default)]
    pub project_filelists: Vec<String>,
    #[serde(default)]
    pub target_filelists: Vec<String>,
    #[serde(default, skip_serializing_if = "ProjectUi::is_empty")]
    pub project_ui: ProjectUi,
    #[serde(default)]
    pub default_target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_top_module: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_top_module: Option<String>,
    #[serde(default)]
    pub lib_search_paths: Vec<String>,
    #[serde(default)]
    pub lib_names: Vec<String>,
    #[serde(default)]
    pub resolved_lib_dirs: Vec<String>,
    pub source_files: Vec<String>,
    pub external_files: Vec<String>,
    pub include_dirs: Vec<String>,
    #[serde(default)]
    pub lib_dirs: Vec<String>,
    #[serde(default)]
    pub library_source_files: Vec<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_children: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<WorkspaceFileNode>,
}

/// Non-recursive single-directory listing used for lazy on-demand tree expansion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirListing {
    pub dir: String,
    pub entries: Vec<WorkspaceFileNode>,
}

/// Scope for adding, removing, or reordering workspace filelists.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FilelistScope {
    #[default]
    Project,
    Target,
}

/// Response returned after importing, removing, or reordering workspace filelists.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilelistMutationResult {
    pub snapshot: TargetSnapshot,
    pub targets: Vec<TargetSummary>,
    pub persisted: bool,
    pub added: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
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

/// Category of workspace metadata/library/constraint file tracked for hot-reload.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WatchedAssetKind {
    #[serde(rename = "libdb")]
    LibDb,
    LibraryDir,
    LibrarySource,
    Constraint,
    Policy,
    Waiver,
    Filelist,
    Config,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetChangeKind {
    Added,
    Modified,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchedAssetStatus {
    pub path: String,
    pub kind: WatchedAssetKind,
    pub exists: bool,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchedAssetChange {
    pub path: String,
    pub kind: WatchedAssetKind,
    pub change: AssetChangeKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceHotReloadReport {
    pub reloaded: bool,
    pub changed_assets: Vec<WatchedAssetChange>,
    pub result: WorkspaceOpenResult,
    pub watched_assets: Vec<WatchedAssetStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AssetFingerprint {
    kind: WatchedAssetKind,
    exists: bool,
    size_bytes: u64,
    modified_ns: Option<u128>,
    content_sha256: Option<String>,
}

const MAX_LIBDB_CONTENT_HASH_BYTES: u64 = 64 * 1024;
const MAX_TEXT_ASSET_HASH_BYTES: u64 = 2 * 1024 * 1024;

fn fingerprint_asset(path: &str, kind: WatchedAssetKind) -> AssetFingerprint {
    let Ok(meta) = std::fs::metadata(path) else {
        return AssetFingerprint {
            kind,
            exists: false,
            size_bytes: 0,
            modified_ns: None,
            content_sha256: None,
        };
    };
    let size_bytes = meta.len();
    let modified_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos());

    let hash_limit = match kind {
        WatchedAssetKind::LibDb => MAX_LIBDB_CONTENT_HASH_BYTES,
        _ => MAX_TEXT_ASSET_HASH_BYTES,
    };
    let content_sha256 = if meta.is_file() && size_bytes <= hash_limit {
        std::fs::read(path).ok().map(|bytes| sha256_hex(&bytes))
    } else {
        None
    };

    AssetFingerprint {
        kind,
        exists: true,
        size_bytes,
        modified_ns,
        content_sha256,
    }
}

fn collect_watched_fingerprints(
    loaded: &LoadedWorkspaceConfig,
    target_name: &str,
    snapshot: &TargetSnapshot,
    referenced_filelists: &[String],
    runtime_project_filelists: Option<&[String]>,
    runtime_target_filelists: &BTreeMap<String, Vec<String>>,
    env: &Env,
) -> BTreeMap<String, AssetFingerprint> {
    let mut tracked: Vec<(String, WatchedAssetKind)> = Vec::new();
    if let Some(path) = XdgDirs::from_env(env).user_config_file() {
        tracked.push((
            path.to_string_lossy().into_owned(),
            WatchedAssetKind::Config,
        ));
    }
    let cfg_path = Path::new(&snapshot.root_dir)
        .join(PROJECT_CONFIG_FILE)
        .to_string_lossy()
        .into_owned();
    tracked.push((cfg_path, WatchedAssetKind::Config));
    for p in snapshot.lib_dirs.iter().chain(&snapshot.resolved_lib_dirs) {
        tracked.push((p.clone(), WatchedAssetKind::LibraryDir));
    }
    for p in &snapshot.library_source_files {
        tracked.push((p.clone(), WatchedAssetKind::LibrarySource));
    }
    for p in &snapshot.libdb_paths {
        tracked.push((p.clone(), WatchedAssetKind::LibDb));
    }
    for p in &snapshot.constraint_paths {
        tracked.push((p.clone(), WatchedAssetKind::Constraint));
    }
    for p in &snapshot.policy_paths {
        tracked.push((p.clone(), WatchedAssetKind::Policy));
    }
    for p in &snapshot.waiver_paths {
        tracked.push((p.clone(), WatchedAssetKind::Waiver));
    }

    // Track configured top-level filelists and all referenced nested `-f`/`-F` filelists even
    // when currently missing on disk so creation or delete-then-recreate triggers hot-reload.
    let root = &loaded.root_dir;
    for raw in effective_configured_filelists(
        loaded,
        target_name,
        runtime_project_filelists,
        runtime_target_filelists,
    ) {
        let resolved = resolve_against(root, &raw).to_string_lossy().into_owned();
        tracked.push((resolved, WatchedAssetKind::Filelist));
    }
    for p in referenced_filelists {
        tracked.push((p.clone(), WatchedAssetKind::Filelist));
    }
    for p in &snapshot.filelists {
        tracked.push((p.clone(), WatchedAssetKind::Filelist));
    }

    let mut out = BTreeMap::new();
    for (path, kind) in tracked {
        out.entry(path.clone())
            .or_insert_with(|| fingerprint_asset(&path, kind));
    }
    out
}

fn fingerprints_to_statuses(fps: &BTreeMap<String, AssetFingerprint>) -> Vec<WatchedAssetStatus> {
    fps.iter()
        .map(|(path, fp)| WatchedAssetStatus {
            path: path.clone(),
            kind: fp.kind,
            exists: fp.exists,
            size_bytes: fp.size_bytes,
            modified_ms: fp
                .modified_ns
                .and_then(|ns| u64::try_from(ns / 1_000_000).ok()),
        })
        .collect()
}

#[derive(Debug, Clone)]
struct RejectedConfig {
    warnings: Vec<ConfigWarning>,
    observations: BTreeMap<String, AssetFingerprint>,
}

/// Stateful host-side workspace session managing active target, runtime variable overrides,
/// watched `.libdb`/constraint asset fingerprints, and deterministic snapshot generation.
#[derive(Debug, Clone)]
pub struct WorkspaceSession {
    env: Env,
    start_dir: PathBuf,
    loaded: LoadedWorkspaceConfig,
    active_target: String,
    runtime_variables: BTreeMap<String, String>,
    runtime_project_filelists: Option<Vec<String>>,
    runtime_target_filelists: BTreeMap<String, Vec<String>>,
    active_snapshot: TargetSnapshot,
    tree: Arc<WorkspaceTree>,
    referenced_filelists: Vec<String>,
    watched_fingerprints: BTreeMap<String, AssetFingerprint>,
    rejected_config: Option<RejectedConfig>,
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
        Self::open_with_root(
            start_dir,
            requested_target,
            runtime_variables,
            env,
            |_, _| {},
        )
    }

    /// Allow read-only browsing of the discovered root while parsing filelists and libraries.
    #[must_use]
    pub fn open_with_root(
        start_dir: &Path,
        requested_target: Option<&str>,
        runtime_variables: BTreeMap<String, String>,
        env: Env,
        on_root: impl FnOnce(&Path, Arc<WorkspaceTree>),
    ) -> Self {
        let loaded = load_workspace_config(start_dir, &env);
        on_root(
            &loaded.root_dir,
            Arc::new(WorkspaceTree::new(loaded.root_dir.clone())),
        );
        let active_target = choose_target_name(&loaded, requested_target);
        let runtime_project_filelists = None;
        let runtime_target_filelists = BTreeMap::new();
        let built = build_target_snapshot_with_refs(
            &loaded,
            &active_target,
            &runtime_variables,
            runtime_project_filelists.as_deref(),
            &runtime_target_filelists,
            &env,
        );
        Self {
            env,
            start_dir: start_dir.to_path_buf(),
            loaded,
            active_target,
            runtime_variables,
            runtime_project_filelists,
            runtime_target_filelists,
            active_snapshot: built.snapshot,
            tree: Arc::new(built.tree),
            referenced_filelists: built.referenced_filelists,
            watched_fingerprints: built.watched_fingerprints,
            rejected_config: None,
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

    /// Configuration diagnostics from the latest load attempt, including rejected edits.
    #[must_use]
    pub fn config_warnings(&self) -> &[ConfigWarning] {
        self.rejected_config
            .as_ref()
            .map_or(&self.loaded.warnings, |rejected| &rejected.warnings)
    }

    #[must_use]
    pub fn config_reload_rejected(&self) -> bool {
        self.rejected_config.is_some()
    }

    #[must_use]
    pub fn open_result(&self) -> WorkspaceOpenResult {
        WorkspaceOpenResult {
            snapshot: self.active_snapshot.clone(),
            targets: self.targets(),
            root_source: self.loaded.root_source,
            config_warnings: self.config_warnings().to_vec(),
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
        self.rebuild_snapshot();
        Ok(self.open_result())
    }

    fn rebuild_snapshot(&mut self) {
        let built = build_target_snapshot_with_refs(
            &self.loaded,
            &self.active_target,
            &self.runtime_variables,
            self.runtime_project_filelists.as_deref(),
            &self.runtime_target_filelists,
            &self.env,
        );
        self.active_snapshot = built.snapshot;
        self.tree = Arc::new(built.tree);
        self.referenced_filelists = built.referenced_filelists;
        self.watched_fingerprints = built.watched_fingerprints;
    }

    /// Reloads `vplatform.toml`, `.f / -F` filelists, and `.libdb`/constraint fingerprints from disk.
    #[must_use]
    pub fn reload(&mut self) -> WorkspaceOpenResult {
        self.apply_reload(None);
        self.open_result()
    }

    fn apply_reload(&mut self, observed: Option<BTreeMap<String, AssetFingerprint>>) -> bool {
        let loaded = load_workspace_config(&self.start_dir, &self.env);
        if loaded.warnings.iter().any(|warning| {
            matches!(
                warning.code.as_str(),
                "config.unreadable" | "config.parse_failed" | "config.merge_failed"
            )
        }) {
            self.rejected_config = Some(RejectedConfig {
                warnings: loaded.warnings,
                observations: observed.unwrap_or_else(|| self.observe_watched_assets()),
            });
            return false;
        }
        self.rejected_config = None;
        self.loaded = loaded;
        self.active_target = choose_target_name(&self.loaded, Some(&self.active_target));
        self.rebuild_snapshot();
        true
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
        self.rebuild_snapshot();
        self.open_result()
    }

    fn check_project_edit(&self, snapshot_id: &str) -> Result<(), String> {
        let root = &self.loaded.root_dir;
        let path = root
            .join(PROJECT_CONFIG_FILE)
            .to_string_lossy()
            .into_owned();
        if snapshot_id != self.active_snapshot.snapshot_id
            || self.config_reload_rejected()
            || self.watched_fingerprints.get(&path)
                != Some(&fingerprint_asset(&path, WatchedAssetKind::Config))
        {
            return Err("Project changed. Reload before saving settings.".into());
        }
        Ok(())
    }

    /// Project-wide overrides leave automatic and nested filelists untouched.
    pub fn set_project_file(
        &mut self,
        snapshot_id: &str,
        source: &str,
        included: bool,
    ) -> Result<WorkspaceOpenResult, String> {
        self.check_project_edit(snapshot_id)?;
        let root = &self.loaded.root_dir;
        let file = resolve_against(root, source);
        if !file.starts_with(root) || !file.is_file() || source.chars().any(char::is_control) {
            return Err("Choose a file inside the workspace".into());
        }
        let path = display_or_relative_path(root, &file);
        let project = &self.loaded.config.project;
        let mut sources = project.source_files.clone();
        let mut excluded = project.excluded_files.clone();
        sources.retain(|p| resolve_against(root, p) != file);
        excluded.retain(|p| resolve_against(root, p) != file);
        if included {
            sources.push(path);
        } else {
            excluded.push(path);
        }
        crate::config::persist_project_sources(root, &sources, &excluded)?;
        self.loaded = load_workspace_config(&self.start_dir, &self.env);
        self.rebuild_snapshot();
        Ok(self.open_result())
    }

    /// Save a complete project edit in one write, then activate the edited target.
    pub fn save_project(
        &mut self,
        mut edit: ProjectSettings,
    ) -> Result<WorkspaceOpenResult, String> {
        self.check_project_edit(&edit.snapshot_id)?;
        let root = &self.loaded.root_dir;
        if edit.target_name != self.active_target
            && self.loaded.config.targets.contains_key(&edit.target_name)
        {
            return Err("Target already exists. Switch to that target to edit it.".into());
        }
        for entries in [&mut edit.project_filelists, &mut edit.target_filelists] {
            let mut seen = BTreeSet::new();
            for raw in entries.iter_mut() {
                let file = resolve_against(root, raw);
                if !file.is_file() {
                    return Err(format!("Filelist does not exist: {raw}"));
                }
                *raw = display_or_relative_path(root, &file);
            }
            entries.retain(|s| seen.insert(s.clone()));
        }
        let default = if self.loaded.config.targets.is_empty() {
            edit.target_name.as_str()
        } else {
            self.active_snapshot.default_target.as_str()
        };
        edit.persist(root, default)?;
        self.runtime_project_filelists = None;
        self.runtime_target_filelists.remove(&edit.target_name);
        self.active_target = edit.target_name;
        self.loaded = load_workspace_config(&self.start_dir, &self.env);
        self.rebuild_snapshot();
        Ok(self.open_result())
    }

    /// Imports 1..N filelists into the project or active target (preserving order, deduplicated),
    /// optionally persisting to `<root>/vplatform.toml` with read-only session fallback.
    pub fn import_filelists(
        &mut self,
        paths: &[String],
        scope: FilelistScope,
        persist: bool,
    ) -> Result<FilelistMutationResult, String> {
        if paths.is_empty() {
            return Err("import_filelists requires at least one filelist path".to_string());
        }
        let root = self.loaded.root_dir.clone();
        let mut validated = Vec::with_capacity(paths.len());
        for raw in paths {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let resolved = resolve_against(&root, trimmed);
            if !resolved.is_file() {
                return Err(format!(
                    "filelist does not exist or is not a file: '{trimmed}'"
                ));
            }
            let canon = std::fs::canonicalize(&resolved).unwrap_or(resolved);
            validated.push(canon);
        }
        if validated.is_empty() {
            return Err("no valid filelist paths provided".to_string());
        }

        let target_scope = match scope {
            FilelistScope::Project => None,
            FilelistScope::Target => Some(self.active_target.clone()),
        };

        let mut list = self.current_scope_filelists(target_scope.as_deref());
        // Auto-discovery previews the folder only. The first explicit import selects
        // exactly the requested filelists, which may belong to different workflows.
        let mut seen: BTreeSet<PathBuf> = list
            .iter()
            .map(|raw| {
                let p = resolve_against(&root, raw);
                std::fs::canonicalize(&p).unwrap_or(p)
            })
            .collect();

        let mut added = Vec::new();
        for canon in validated {
            if seen.insert(canon.clone()) {
                let entry = display_or_relative_path(&root, &canon);
                list.push(entry);
                added.push(canon.to_string_lossy().into_owned());
            }
        }

        let (persisted, note) = self.apply_scope_filelists(target_scope.as_deref(), list, persist);
        Ok(FilelistMutationResult {
            snapshot: self.active_snapshot.clone(),
            targets: self.targets(),
            persisted,
            added,
            note,
        })
    }

    /// Removes a filelist path from the project or active target (or whichever scope contains it).
    pub fn remove_filelist(
        &mut self,
        path: &str,
        scope: FilelistScope,
        persist: bool,
    ) -> Result<FilelistMutationResult, String> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err("remove_filelist requires a non-empty path".to_string());
        }
        let root = self.loaded.root_dir.clone();
        let target_canon = {
            let resolved = resolve_against(&root, trimmed);
            std::fs::canonicalize(&resolved).unwrap_or(resolved)
        };

        let preferred = match scope {
            FilelistScope::Project => None,
            FilelistScope::Target => Some(self.active_target.clone()),
        };
        let fallback = match scope {
            FilelistScope::Project => Some(self.active_target.clone()),
            FilelistScope::Target => None,
        };

        let remove_from = |items: &[String]| -> (Vec<String>, bool) {
            let mut next = Vec::with_capacity(items.len());
            let mut removed = false;
            for raw in items {
                let p = resolve_against(&root, raw);
                let canon = std::fs::canonicalize(&p).unwrap_or(p);
                if canon == target_canon || raw == trimmed {
                    removed = true;
                } else {
                    next.push(raw.clone());
                }
            }
            (next, removed)
        };

        let pref_list = self.current_scope_filelists(preferred.as_deref());
        let (pref_next, pref_removed) = remove_from(&pref_list);
        let (effective_scope, next_list) = if pref_removed {
            (preferred, pref_next)
        } else {
            let fb_list = self.current_scope_filelists(fallback.as_deref());
            let (fb_next, fb_removed) = remove_from(&fb_list);
            if fb_removed {
                (fallback, fb_next)
            } else if self.runtime_project_filelists.is_none()
                && !has_explicit_filelists_config(&self.loaded, &self.active_target)
                && self.loaded.config.project.filelists.is_empty()
                && self
                    .current_scope_filelists(Some(&self.active_target))
                    .is_empty()
            {
                // Removing an auto-discovered top-level *.f: convert remaining ones to explicit list.
                let auto_entries: Vec<String> = discover_top_level_filelists(&root)
                    .into_iter()
                    .map(|p| display_or_relative_path(&root, &p))
                    .collect();
                let (auto_next, _) = remove_from(&auto_entries);
                (None, auto_next)
            } else {
                (preferred, pref_next)
            }
        };

        let (persisted, note) =
            self.apply_scope_filelists(effective_scope.as_deref(), next_list, persist);
        Ok(FilelistMutationResult {
            snapshot: self.active_snapshot.clone(),
            targets: self.targets(),
            persisted,
            added: Vec::new(),
            note,
        })
    }

    /// Replaces the ordered filelist list for the project or active target (enables reordering).
    pub fn set_filelists(
        &mut self,
        paths: &[String],
        scope: FilelistScope,
        persist: bool,
    ) -> Result<FilelistMutationResult, String> {
        let root = self.loaded.root_dir.clone();
        let mut next = Vec::with_capacity(paths.len());
        let mut seen = BTreeSet::new();
        for raw in paths {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let resolved = resolve_against(&root, trimmed);
            if !resolved.is_file() {
                return Err(format!(
                    "filelist does not exist or is not a file: '{trimmed}'"
                ));
            }
            let canon = std::fs::canonicalize(&resolved).unwrap_or(resolved);
            if seen.insert(canon.clone()) {
                next.push(display_or_relative_path(&root, &canon));
            }
        }
        let target_scope = match scope {
            FilelistScope::Project => None,
            FilelistScope::Target => Some(self.active_target.clone()),
        };
        let (persisted, note) = self.apply_scope_filelists(target_scope.as_deref(), next, persist);
        Ok(FilelistMutationResult {
            snapshot: self.active_snapshot.clone(),
            targets: self.targets(),
            persisted,
            added: Vec::new(),
            note,
        })
    }

    fn current_scope_filelists(&self, target_name: Option<&str>) -> Vec<String> {
        if let Some(target) = target_name {
            if let Some(rt) = self.runtime_target_filelists.get(target) {
                return rt.clone();
            }
            return self
                .loaded
                .config
                .targets
                .get(target)
                .map(|t| t.filelists.clone())
                .unwrap_or_default();
        }
        if let Some(rt) = &self.runtime_project_filelists {
            return rt.clone();
        }
        self.loaded.config.project.filelists.clone()
    }

    fn apply_scope_filelists(
        &mut self,
        target_name: Option<&str>,
        list: Vec<String>,
        persist: bool,
    ) -> (bool, Option<String>) {
        let mut persisted = false;
        let mut note = None;
        if persist {
            match persist_filelists_to_toml(&self.loaded.root_dir, target_name, &list) {
                Ok(_) => {
                    persisted = true;
                    let reloaded = load_workspace_config(&self.start_dir, &self.env);
                    self.loaded = reloaded;
                    if let Some(target) = target_name {
                        self.runtime_target_filelists.remove(target);
                    } else {
                        self.runtime_project_filelists = None;
                    }
                }
                Err(err) => {
                    note = Some(format!(
                        "Applied in active session only (vplatform.toml not writable: {err})"
                    ));
                    if let Some(target) = target_name {
                        self.runtime_target_filelists
                            .insert(target.to_string(), list);
                    } else {
                        self.runtime_project_filelists = Some(list);
                    }
                }
            }
        } else if let Some(target) = target_name {
            self.runtime_target_filelists
                .insert(target.to_string(), list);
        } else {
            self.runtime_project_filelists = Some(list);
        }
        self.rebuild_snapshot();
        (persisted, note)
    }

    /// Returns live metadata for all tracked `.libdb`, constraint, policy, waiver, filelist, and config files.
    #[must_use]
    pub fn watched_assets(&self) -> Vec<WatchedAssetStatus> {
        let current = collect_watched_fingerprints(
            &self.loaded,
            &self.active_target,
            &self.active_snapshot,
            &self.referenced_filelists,
            self.runtime_project_filelists.as_deref(),
            &self.runtime_target_filelists,
            &self.env,
        );
        fingerprints_to_statuses(&current)
    }

    /// Polls all watched `.libdb`, constraint, policy, waiver, filelist, and `vplatform.toml` paths
    /// without consuming OS `inotify` handles (safe on massive NFS EDA trees).
    ///
    /// When any tracked asset was added, modified, or removed, automatically rebuilds the
    /// `TargetSnapshot` (producing a new `snapshot_id`) and returns the hot-reload report.
    #[must_use]
    pub fn poll_watched_assets(&mut self) -> Option<WorkspaceHotReloadReport> {
        let observed = self.observe_watched_assets();
        let previous = self
            .rejected_config
            .as_ref()
            .map_or(&self.watched_fingerprints, |rejected| {
                &rejected.observations
            });
        let mut changed_map = BTreeMap::new();
        for (path, now) in &observed {
            let old = previous.get(path);
            if old == Some(now) {
                continue;
            }
            let change = match (old.is_some_and(|fp| fp.exists), now.exists) {
                (false, true) => AssetChangeKind::Added,
                (true, false) => AssetChangeKind::Removed,
                _ => AssetChangeKind::Modified,
            };
            changed_map.insert(
                path.clone(),
                WatchedAssetChange {
                    path: path.clone(),
                    kind: now.kind,
                    change,
                },
            );
        }
        for (path, old) in previous {
            if old.exists && !observed.contains_key(path) {
                changed_map.insert(
                    path.clone(),
                    WatchedAssetChange {
                        path: path.clone(),
                        kind: old.kind,
                        change: AssetChangeKind::Removed,
                    },
                );
            }
        }
        let changed = !changed_map.is_empty();
        if !changed && !self.config_reload_rejected() {
            return None;
        }

        let prev_fps = self.watched_fingerprints.clone();
        if !self.apply_reload(Some(observed)) {
            if !changed {
                return None;
            }
            return Some(WorkspaceHotReloadReport {
                reloaded: false,
                changed_assets: changed_map.into_values().collect(),
                result: self.open_result(),
                watched_assets: self.watched_assets(),
            });
        }
        let result = self.open_result();

        // Also surface newly added/removed paths introduced by a reloaded `vplatform.toml`.
        for (path, new_fp) in &self.watched_fingerprints {
            if !prev_fps.contains_key(path) {
                changed_map
                    .entry(path.clone())
                    .or_insert(WatchedAssetChange {
                        path: path.clone(),
                        kind: new_fp.kind,
                        change: AssetChangeKind::Added,
                    });
            }
        }
        for (path, old_fp) in &prev_fps {
            if !self.watched_fingerprints.contains_key(path) {
                changed_map
                    .entry(path.clone())
                    .or_insert(WatchedAssetChange {
                        path: path.clone(),
                        kind: old_fp.kind,
                        change: AssetChangeKind::Removed,
                    });
            }
        }

        let watched_assets = fingerprints_to_statuses(&self.watched_fingerprints);
        Some(WorkspaceHotReloadReport {
            reloaded: true,
            changed_assets: changed_map.into_values().collect(),
            result,
            watched_assets,
        })
    }

    fn observe_watched_assets(&self) -> BTreeMap<String, AssetFingerprint> {
        let mut observed: BTreeMap<_, _> = self
            .watched_fingerprints
            .iter()
            .map(|(path, fp)| (path.clone(), fingerprint_asset(path, fp.kind)))
            .collect();
        if effective_configured_filelists(
            &self.loaded,
            &self.active_target,
            self.runtime_project_filelists.as_deref(),
            &self.runtime_target_filelists,
        )
        .is_empty()
            && self.runtime_project_filelists.is_none()
            && !self
                .runtime_target_filelists
                .contains_key(&self.active_target)
            && !has_explicit_filelists_config(&self.loaded, &self.active_target)
        {
            for path in discover_top_level_filelists(&self.loaded.root_dir) {
                let path = path.to_string_lossy().into_owned();
                observed
                    .entry(path.clone())
                    .or_insert_with(|| fingerprint_asset(&path, WatchedAssetKind::Filelist));
            }
        }
        observed
    }

    /// Lists project files (bounded to `max_depth`) annotated with `inFilelist` plus
    /// `externalFiles` (`From filelist (N)`).
    #[must_use]
    pub fn list_files(&self, max_depth: usize) -> WorkspaceFilesListing {
        self.tree.list_files(max_depth)
    }

    /// Lists direct children of a single directory inside the workspace (non-recursive, O(entries)).
    pub fn list_dir(&self, dir: Option<&Path>) -> Result<WorkspaceDirListing, String> {
        self.tree.list_dir(dir)
    }

    /// Share immutable filelist membership with readers across snapshot changes.
    #[must_use]
    pub fn tree(&self) -> Arc<WorkspaceTree> {
        Arc::clone(&self.tree)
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
    build_target_snapshot_with_refs(
        loaded,
        target_name,
        runtime_variables,
        None,
        &BTreeMap::new(),
        env,
    )
    .snapshot
}

struct BuiltSnapshot {
    snapshot: TargetSnapshot,
    tree: WorkspaceTree,
    referenced_filelists: Vec<String>,
    watched_fingerprints: BTreeMap<String, AssetFingerprint>,
}

fn build_target_snapshot_with_refs(
    loaded: &LoadedWorkspaceConfig,
    target_name: &str,
    runtime_variables: &BTreeMap<String, String>,
    runtime_project_filelists: Option<&[String]>,
    runtime_target_filelists: &BTreeMap<String, Vec<String>>,
    env: &Env,
) -> BuiltSnapshot {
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

    // Determine configured filelists; if none configured in `vplatform.toml` and no explicit
    // empty override was set (either in runtime session or persisted in `vplatform.toml`),
    // auto-discover top-level `*.f`/`*.F` files inside `root_dir`.
    let (project_raw, target_raw) = effective_scoped_filelists(
        loaded,
        target_name,
        runtime_project_filelists,
        runtime_target_filelists,
    );
    let resolve_scope_fls = |raws: &[String]| -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        for raw in raws {
            let p = resolve_against(root, raw).to_string_lossy().into_owned();
            if seen.insert(p.clone()) {
                out.push(p);
            }
        }
        out
    };
    let project_filelists = resolve_scope_fls(&project_raw);
    let target_filelists = resolve_scope_fls(&target_raw);

    let mut configured_fls: Vec<PathBuf> = Vec::new();
    let mut fl_seen = BTreeSet::new();
    for raw in project_raw.iter().chain(target_raw.iter()) {
        let p = resolve_against(root, raw);
        if fl_seen.insert(p.clone()) {
            configured_fls.push(p);
        }
    }
    let auto_filelists = if configured_fls.is_empty()
        && runtime_project_filelists.is_none()
        && !runtime_target_filelists.contains_key(target_name)
        && !has_explicit_filelists_config(loaded, target_name)
    {
        configured_fls = discover_top_level_filelists(root);
        configured_fls
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    } else {
        Vec::new()
    };

    let mut libraries = crate::libraries::resolve_libraries(root, &target_cfg, &variables);
    let mut parsed = parse_with_libraries(&configured_fls, root, &variables, &libraries.hdl);
    libraries.missing.extend(parsed.missing_variables);
    parsed.diagnostics.extend(libraries.diagnostics);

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
    let mut tree = WorkspaceTree::new(canon_root.clone());
    let mut source_files = Vec::with_capacity(parsed.source_files.len());
    let mut external_files = Vec::new();
    let excluded: BTreeSet<_> = proj
        .excluded_files
        .iter()
        .map(|p| resolve_against(root, p))
        .collect();
    let mut known = BTreeSet::new();
    let explicit = proj.source_files.iter().map(|p| resolve_against(root, p));
    for src in parsed.source_files.into_iter().chain(explicit) {
        if excluded.contains(&src) || !known.insert(src.clone()) {
            continue;
        }
        let s = src.to_string_lossy().into_owned();
        let probe = std::fs::canonicalize(&src).unwrap_or_else(|_| normalize_path(&src));
        if !probe.starts_with(&canon_root) {
            external_files.push(s.clone());
        }
        tree.insert(probe);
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

    let referenced_filelists: Vec<String> = parsed
        .referenced_filelists
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();

    let configured = |key: &str| {
        loaded
            .provenance
            .iter()
            .any(|entry| entry.key == key && entry.source != ConfigSource::Default)
    };
    let ui = &loaded.config.ui;
    let mut libdb_paths = resolve_list(&proj.libdb_paths, &target_cfg.libdb_paths);
    for file in libraries.cells {
        if !libdb_paths.contains(&file) {
            libdb_paths.push(file);
        }
    }

    let mut snapshot = TargetSnapshot {
        snapshot_id: String::new(),
        target_name: target_name.to_string(),
        kind: target_cfg.kind,
        root_dir: canon_root.to_string_lossy().into_owned(),
        target_top_module: target_cfg.top_module.clone(),
        project_top_module: proj.top_module.clone(),
        top_module: target_cfg.top_module.or_else(|| proj.top_module.clone()),
        param_overrides,
        filelists: parsed
            .filelists
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
        auto_filelists,
        project_filelists,
        target_filelists,
        project_ui: ProjectUi {
            language: configured("ui.language").then(|| ui.language.clone()),
            theme: configured("ui.theme").then(|| ui.theme.clone()),
            font_size: configured("ui.font_size").then_some(ui.font_size),
            vnc_crisp: configured("ui.vnc_crisp").then_some(ui.vnc_crisp),
        },
        default_target: choose_target_name(loaded, None),
        lib_search_paths: target_cfg.lib_search_paths,
        lib_names: target_cfg.lib_names,
        resolved_lib_dirs: libraries.dirs,
        source_files,
        external_files,
        include_dirs,
        lib_dirs: parsed
            .lib_dirs
            .into_iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect(),
        library_source_files: parsed
            .library_source_files
            .into_iter()
            .filter(|p| !excluded.contains(p))
            .map(|path| path.to_string_lossy().into_owned())
            .collect(),
        defines,
        libdb_paths,
        constraint_paths: resolve_list(&proj.constraint_paths, &target_cfg.constraint_paths),
        policy_paths: resolve_list(&proj.policy_paths, &target_cfg.policy_paths),
        waiver_paths: resolve_list(&proj.waiver_paths, &target_cfg.waiver_paths),
        variables: effective_vars,
        missing_variables: libraries.missing.into_iter().collect(),
        diagnostics: parsed.diagnostics,
        generators: (!generators.is_empty()).then_some(generators),
        verification: (!verification.is_empty()).then_some(verification),
    };

    let mut hash_input = serde_json::to_vec(&snapshot).unwrap_or_default();
    // Mix watched asset fingerprints into `snapshot_id` so in-place edits to constraints or
    // libraries always advance the snapshot digest.
    let asset_fps = collect_watched_fingerprints(
        loaded,
        target_name,
        &snapshot,
        &referenced_filelists,
        runtime_project_filelists,
        runtime_target_filelists,
        env,
    );
    for (path, fp) in &asset_fps {
        hash_input.extend_from_slice(path.as_bytes());
        hash_input.push(0);
        hash_input.push(u8::from(fp.exists));
        hash_input.extend_from_slice(&fp.size_bytes.to_le_bytes());
        if let Some(ns) = fp.modified_ns {
            hash_input.extend_from_slice(&ns.to_le_bytes());
        }
        if let Some(digest) = &fp.content_sha256 {
            hash_input.extend_from_slice(digest.as_bytes());
        }
        hash_input.push(0xff);
    }
    snapshot.snapshot_id = sha256_hex(&hash_input);
    tree.external_files.clone_from(&snapshot.external_files);
    BuiltSnapshot {
        snapshot,
        tree,
        referenced_filelists,
        watched_fingerprints: asset_fps,
    }
}

fn has_explicit_filelists_config(loaded: &LoadedWorkspaceConfig, target_name: &str) -> bool {
    let target_key = format!("targets.{target_name}.filelists");
    loaded.provenance.iter().any(|entry| {
        entry.source != ConfigSource::Default
            && (entry.key == "project.filelists" || entry.key == target_key)
    })
}

fn effective_scoped_filelists(
    loaded: &LoadedWorkspaceConfig,
    target_name: &str,
    runtime_project_filelists: Option<&[String]>,
    runtime_target_filelists: &BTreeMap<String, Vec<String>>,
) -> (Vec<String>, Vec<String>) {
    let proj_slice: &[String] =
        runtime_project_filelists.unwrap_or(&loaded.config.project.filelists);
    let target_slice: &[String] = runtime_target_filelists
        .get(target_name)
        .map(Vec::as_slice)
        .or_else(|| {
            loaded
                .config
                .targets
                .get(target_name)
                .map(|t| t.filelists.as_slice())
        })
        .unwrap_or(&[]);
    (proj_slice.to_vec(), target_slice.to_vec())
}

fn effective_configured_filelists(
    loaded: &LoadedWorkspaceConfig,
    target_name: &str,
    runtime_project_filelists: Option<&[String]>,
    runtime_target_filelists: &BTreeMap<String, Vec<String>>,
) -> Vec<String> {
    let (proj, target) = effective_scoped_filelists(
        loaded,
        target_name,
        runtime_project_filelists,
        runtime_target_filelists,
    );
    let mut out = Vec::with_capacity(proj.len() + target.len());
    out.extend(proj);
    out.extend(target);
    out
}

fn discover_top_level_filelists(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut found: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("f"))
                && p.is_file()
        })
        .map(|p| normalize_path(&p))
        .collect();
    found.sort();
    found
}

const MAX_SCAN_TREE_ENTRIES: usize = 10_000;

/// Index paths once per snapshot. Read directory contents live on each expansion.
#[derive(Debug)]
pub struct WorkspaceTree {
    root: PathBuf,
    files: BTreeSet<PathBuf>,
    dirs: BTreeSet<PathBuf>,
    filelist_count: usize,
    external_files: Vec<String>,
}

impl WorkspaceTree {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            files: BTreeSet::new(),
            dirs: BTreeSet::new(),
            filelist_count: 0,
            external_files: Vec::new(),
        }
    }

    fn insert(&mut self, path: PathBuf) {
        self.filelist_count += 1;
        for ancestor in path.ancestors().skip(1) {
            if !self.dirs.insert(ancestor.to_path_buf()) || ancestor == self.root {
                break;
            }
        }
        self.files.insert(path);
    }

    fn from_snapshot(root: &Path, snapshot: &TargetSnapshot) -> Self {
        let mut tree =
            Self::new(std::fs::canonicalize(root).unwrap_or_else(|_| normalize_path(root)));
        for path in &snapshot.source_files {
            let path = Path::new(path);
            tree.insert(std::fs::canonicalize(path).unwrap_or_else(|_| normalize_path(path)));
        }
        tree.external_files.clone_from(&snapshot.external_files);
        tree
    }
}

fn sort_workspace_nodes(nodes: &mut [WorkspaceFileNode]) {
    nodes.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
}

/// Lists direct children of a single directory inside `root_dir` (zero recursion, O(entries)).
pub fn list_dir_children(
    dir: &Path,
    root_dir: &Path,
    snapshot: &TargetSnapshot,
) -> Result<WorkspaceDirListing, String> {
    WorkspaceTree::from_snapshot(root_dir, snapshot).list_dir(Some(dir))
}

impl WorkspaceTree {
    pub fn list_dir(&self, dir: Option<&Path>) -> Result<WorkspaceDirListing, String> {
        let canon_root = &self.root;
        let dir = dir.unwrap_or(canon_root);
        let resolved_dir = if dir.is_absolute() {
            dir.to_path_buf()
        } else {
            canon_root.join(dir)
        };
        let canon_dir = std::fs::canonicalize(&resolved_dir)
            .map_err(|e| format!("cannot read directory '{}': {e}", resolved_dir.display()))?;
        if !canon_dir.starts_with(canon_root) {
            return Err(format!(
                "directory '{}' is outside workspace root",
                canon_dir.display()
            ));
        }
        if !canon_dir.is_dir() {
            return Err(format!("not a directory: '{}'", canon_dir.display()));
        }

        let entries = read_single_dir_nodes(&canon_dir, &self.files, &self.dirs);
        Ok(WorkspaceDirListing {
            dir: canon_dir.to_string_lossy().into_owned(),
            entries,
        })
    }
}

fn read_single_dir_nodes(
    canon_dir: &Path,
    filelist_files: &BTreeSet<PathBuf>,
    filelist_dirs: &BTreeSet<PathBuf>,
) -> Vec<WorkspaceFileNode> {
    let Ok(read_dir) = std::fs::read_dir(canon_dir) else {
        return Vec::new();
    };
    let mut nodes = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let is_dir = if ft.is_symlink() {
            entry.metadata().is_ok_and(|m| m.is_dir())
        } else {
            ft.is_dir()
        };
        let is_file = if ft.is_symlink() {
            entry.metadata().is_ok_and(|m| m.is_file())
        } else {
            ft.is_file()
        };
        let child_path = canon_dir.join(&name);
        if is_dir {
            if IGNORED_TREE_DIRS.contains(&name.as_str()) {
                continue;
            }
            let in_fl = filelist_dirs.contains(&child_path);
            nodes.push(WorkspaceFileNode {
                name,
                path: child_path.to_string_lossy().into_owned(),
                is_dir: true,
                in_filelist: in_fl,
                has_children: Some(true),
                children: Vec::new(),
            });
        } else if is_file {
            let in_fl = filelist_files.contains(&child_path);
            nodes.push(WorkspaceFileNode {
                name,
                path: child_path.to_string_lossy().into_owned(),
                is_dir: false,
                in_filelist: in_fl,
                has_children: None,
                children: Vec::new(),
            });
        }
    }
    sort_workspace_nodes(&mut nodes);
    nodes
}

/// Builds a bounded directory tree for `root_dir` marking files included in the active filelist,
/// paired with `externalFiles` (`From filelist (N)`).
#[must_use]
pub fn list_workspace_files(
    root_dir: &Path,
    snapshot: &TargetSnapshot,
    max_depth: usize,
) -> WorkspaceFilesListing {
    WorkspaceTree::from_snapshot(root_dir, snapshot).list_files(max_depth)
}

impl WorkspaceTree {
    #[must_use]
    pub fn list_files(&self, max_depth: usize) -> WorkspaceFilesListing {
        let mut remaining = MAX_SCAN_TREE_ENTRIES;
        let tree = scan_dir_tree(
            &self.root,
            &self.files,
            &self.dirs,
            0,
            max_depth.min(12),
            &mut remaining,
        );
        WorkspaceFilesListing {
            root_dir: self.root.to_string_lossy().into_owned(),
            tree,
            external_files: self.external_files.clone(),
            filelist_count: self.filelist_count,
        }
    }
}

fn scan_dir_tree(
    canon_dir: &Path,
    filelist_files: &BTreeSet<PathBuf>,
    filelist_dirs: &BTreeSet<PathBuf>,
    depth: usize,
    max_depth: usize,
    remaining: &mut usize,
) -> Vec<WorkspaceFileNode> {
    if depth > max_depth || *remaining == 0 {
        return Vec::new();
    }
    let mut nodes = read_single_dir_nodes(canon_dir, filelist_files, filelist_dirs);
    if nodes.len() > *remaining {
        nodes.truncate(*remaining);
    }
    *remaining = remaining.saturating_sub(nodes.len());

    if depth < max_depth && *remaining > 0 {
        for node in &mut nodes {
            if !node.is_dir || *remaining == 0 {
                continue;
            }
            let children = scan_dir_tree(
                Path::new(&node.path),
                filelist_files,
                filelist_dirs,
                depth + 1,
                max_depth,
                remaining,
            );
            node.has_children = Some(!children.is_empty());
            if children.iter().any(|c| c.in_filelist) {
                node.in_filelist = true;
            }
            node.children = children;
        }
    }
    nodes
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

    for chunk in padded.as_chunks::<64>().0 {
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
    use super::{AssetChangeKind, WatchedAssetKind, WorkspaceSession, sha256_hex};
    use crate::config::TargetKind;
    use crate::env::Env;
    use std::collections::BTreeMap;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn project_sources_survive_reload_without_changing_filelists() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::write(root.join("design.f"), "top.sv\n").unwrap();
        fs::write(root.join("top.sv"), "module top; endmodule").unwrap();
        fs::write(root.join("other.sv"), "module other; endmodule").unwrap();
        let env = Env::from_pairs([("HOME", root.to_str().unwrap())]);
        let mut session = WorkspaceSession::open(root, None, BTreeMap::new(), env.clone());
        let id = session.active_snapshot().snapshot_id.clone();
        let added = session.set_project_file(&id, "other.sv", true).unwrap();
        assert_eq!(added.snapshot.source_files.len(), 2);
        assert!(session.set_project_file(&id, "top.sv", false).is_err());
        session
            .set_project_file(&added.snapshot.snapshot_id, "top.sv", false)
            .unwrap();
        let reopened = WorkspaceSession::open(root, None, BTreeMap::new(), env);
        assert_eq!(
            reopened.active_snapshot().source_files,
            [root.join("other.sv").to_string_lossy()]
        );
        assert_eq!(
            fs::read_to_string(root.join("design.f")).unwrap(),
            "top.sv\n"
        );
        assert!(root.join("top.sv").is_file());
    }

    #[test]
    fn saving_top_preserves_discovered_filelist_entry_points_and_nested_paths() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("sub/inc")).unwrap();
        fs::create_dir(root.join("inc")).unwrap();
        fs::write(root.join("design.f"), "-F sub/rtl.f\n").unwrap();
        fs::write(root.join("sub/rtl.f"), "+incdir+inc\ntop.sv\n").unwrap();
        fs::write(root.join("sub/top.sv"), "module top; endmodule").unwrap();
        fs::write(root.join("top.sv"), "module unrelated; endmodule").unwrap();

        let env = Env::from_pairs([("HOME", root.to_str().unwrap())]);
        let mut session = WorkspaceSession::open(root, None, BTreeMap::new(), env.clone());
        let initial = session.active_snapshot().clone();
        let path = |name: &str| root.join(name).to_string_lossy().into_owned();
        assert_eq!(initial.auto_filelists, [path("design.f")]);
        assert_eq!(initial.filelists, [path("design.f"), path("sub/rtl.f")]);
        assert_eq!(initial.source_files, [path("sub/top.sv")]);
        assert_eq!(initial.include_dirs, [path("sub/inc")]);

        let saved = session
            .save_project(crate::ProjectSettings {
                snapshot_id: initial.snapshot_id,
                target_name: initial.target_name,
                kind: initial.kind,
                top_module: "top".into(),
                make_default: true,
                project_filelists: initial.auto_filelists.clone(),
                target_filelists: vec![],
                lib_search_paths: vec![],
                lib_names: vec![],
            })
            .unwrap();
        let reopened = WorkspaceSession::open(root, None, BTreeMap::new(), env);
        assert!(
            !fs::read_to_string(root.join("vplatform.toml"))
                .unwrap()
                .contains("[ui]")
        );
        for snapshot in [&saved.snapshot, reopened.active_snapshot()] {
            assert!(snapshot.project_ui.is_empty());
            assert_eq!(snapshot.top_module.as_deref(), Some("top"));
            assert!(snapshot.auto_filelists.is_empty());
            assert_eq!(snapshot.project_filelists, initial.auto_filelists);
            assert!(snapshot.target_filelists.is_empty());
            assert_eq!(snapshot.filelists, initial.filelists);
            assert_eq!(snapshot.source_files, initial.source_files);
            assert_eq!(snapshot.include_dirs, initial.include_dirs);
        }
    }

    #[test]
    fn auto_filelists_and_config_layers_hot_reload() {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path().join("project");
        let user_config = dir.path().join("vplatform/vplatform.toml");
        fs::create_dir_all(root.join("lib")).expect("create project and library directory");
        fs::create_dir_all(dir.path().join("vplatform")).expect("create user config directory");
        fs::write(root.join("top.sv"), "module top; leaf u(); endmodule").expect("write top");
        fs::write(root.join("lib/leaf.sv"), "module leaf; endmodule").expect("write library");
        // Keep root discovery inside this fixture even on hosts with a Git checkout
        // or a project file in an ancestor of the system temporary directory.
        let env = Env::from_pairs([
            ("HOME", dir.path().to_str().unwrap()),
            ("XDG_CONFIG_HOME", dir.path().to_str().unwrap()),
        ]);
        let mut session = WorkspaceSession::open(&root, None, BTreeMap::new(), env);
        assert!(session.active_snapshot().filelists.is_empty());

        let filelist = root.join("added.f");
        fs::write(root.join("lib/ignored.v"), "module ignored; endmodule")
            .expect("write excluded library file");
        fs::write(&filelist, "top.sv\n-y lib\n-y ./lib\n+libext+.sv\n").expect("add filelist");
        let added = session
            .poll_watched_assets()
            .expect("discover new filelist");
        assert!(
            added
                .changed_assets
                .iter()
                .any(|c| c.path.ends_with("added.f") && c.change == AssetChangeKind::Added)
        );
        assert_eq!(added.result.snapshot.source_files.len(), 1);
        let snapshot = serde_json::to_value(&added.result.snapshot).expect("serialize snapshot");
        assert_eq!(snapshot["libDirs"], serde_json::json!([root.join("lib")]));
        assert_eq!(
            snapshot["librarySourceFiles"],
            serde_json::json!([root.join("lib/leaf.sv")])
        );
        assert!(added.result.snapshot.diagnostics.is_empty());

        let project_config = root.join("vplatform.toml");
        fs::write(&project_config, "[project]\nfilelists = ['explicit.f']\n")
            .expect("create config");
        let configured = session
            .poll_watched_assets()
            .expect("project config created");
        assert!(configured.result.snapshot.source_files.is_empty());
        fs::write(root.join("unconfigured.f"), "top.sv\n").expect("add an unconfigured filelist");
        assert!(session.poll_watched_assets().is_none());
        fs::remove_file(&project_config).expect("remove config");
        assert_eq!(
            session
                .poll_watched_assets()
                .expect("project config removed")
                .result
                .snapshot
                .filelists
                .len(),
            2
        );

        fs::remove_file(&filelist).expect("remove discovered filelist");
        let removed = session.poll_watched_assets().expect("discover removal");
        assert!(
            removed
                .changed_assets
                .iter()
                .any(|c| c.path.ends_with("added.f") && c.change == AssetChangeKind::Removed)
        );
        assert_eq!(removed.result.snapshot.filelists.len(), 1);
        assert!(session.poll_watched_assets().is_none());

        fs::write(&user_config, "[project]\ndefines = ['USER_CONFIG=1']\n")
            .expect("create user config");
        let changed = session.poll_watched_assets().expect("user config created");
        assert_eq!(changed.result.snapshot.defines, ["USER_CONFIG=1"]);
        fs::remove_file(&user_config).expect("remove user config");
        let changed = session.poll_watched_assets().expect("user config removed");
        assert!(changed.result.snapshot.defines.is_empty());
    }

    #[test]
    fn library_edit_and_malformed_config_preserve_the_last_good_snapshot() {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path().join("project");
        let user_config = dir.path().join("vplatform/vplatform.toml");
        fs::create_dir_all(root.join("lib")).expect("create project and library directory");
        fs::create_dir_all(user_config.parent().expect("config directory"))
            .expect("create user config directory");
        let library = root.join("lib/leaf.vx");
        fs::write(&library, "module leaf; endmodule").expect("write library");
        fs::write(root.join("top.sv"), "module top; leaf u(); endmodule").expect("write source");
        fs::write(root.join("design.f"), "top.sv\n-y lib\n+libext+.vx\n").expect("write filelist");
        fs::write(&user_config, "[project]\ninclude_dirs = ['lib']\n").expect("write config");
        let env = Env::from_pairs([("XDG_CONFIG_HOME", dir.path().to_string_lossy().as_ref())]);
        let mut session = WorkspaceSession::open(&root, None, BTreeMap::new(), env);

        let original = session.active_snapshot().snapshot_id.clone();
        fs::write(&library, "module leaf; wire changed; endmodule").expect("modify library");
        let changed = session
            .poll_watched_assets()
            .expect("selected library modification");
        assert!(changed.reloaded);
        assert_ne!(changed.result.snapshot.snapshot_id, original);
        assert!(changed.changed_assets.iter().any(|change| {
            change.path == library.to_string_lossy() && change.change == AssetChangeKind::Modified
        }));

        let good = changed.result.snapshot.snapshot_id;
        fs::write(&user_config, "[project\n").expect("write malformed config");
        let rejected = session
            .poll_watched_assets()
            .expect("rejected config report");
        assert!(!rejected.reloaded);
        assert_eq!(rejected.result.snapshot.snapshot_id, good);
        assert_eq!(
            rejected.result.snapshot.include_dirs,
            [root.join("lib").to_string_lossy()]
        );
        assert_eq!(
            rejected.result.config_warnings[0].code,
            "config.parse_failed"
        );
        assert_eq!(
            session.open_result().config_warnings,
            rejected.result.config_warnings
        );
        let watch_keys = |assets: &[super::WatchedAssetStatus]| {
            assets
                .iter()
                .map(|asset| (asset.path.clone(), asset.kind))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            watch_keys(&rejected.watched_assets),
            watch_keys(&changed.watched_assets)
        );
        assert!(session.poll_watched_assets().is_none());

        fs::write(&user_config, "[project]\ninclude_dirs = ['recovered']\n")
            .expect("repair config");
        let recovered = session
            .poll_watched_assets()
            .expect("valid config recovered");
        assert!(recovered.reloaded);
        assert_eq!(
            recovered.result.snapshot.include_dirs,
            [root.join("recovered").to_string_lossy()]
        );
        assert!(recovered.result.config_warnings.is_empty());
        assert!(session.poll_watched_assets().is_none());
    }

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

        // M2-T2 Hot-Reload: adding and editing `.libdb` & `.sgdc` constraint files changes `snapshot_id`.
        assert!(session.poll_watched_assets().is_none());
        fs::create_dir_all(proj.join("libs")).expect("mkdir libs");
        fs::create_dir_all(proj.join("constraints")).expect("mkdir constraints");
        fs::write(proj.join("libs/stdcell.libdb"), b"SYNTH_LIBDB_V1").expect("write libdb");
        fs::write(
            proj.join("constraints/top.sgdc"),
            "clock -name clk -period 10\n",
        )
        .expect("write sgdc");

        let report1 = session
            .poll_watched_assets()
            .expect("adding libdb and sgdc must trigger hot-reload");
        assert!(report1.reloaded);
        assert_ne!(
            report1.result.snapshot.snapshot_id,
            res3.snapshot.snapshot_id
        );
        assert!(
            report1
                .changed_assets
                .iter()
                .any(|c| c.kind == WatchedAssetKind::LibDb && c.change == AssetChangeKind::Added)
        );
        assert!(
            report1
                .changed_assets
                .iter()
                .any(|c| c.kind == WatchedAssetKind::Constraint
                    && c.change == AssetChangeKind::Added)
        );

        // Subsequent poll with no changes is a quiet no-op.
        assert!(session.poll_watched_assets().is_none());

        // Same-length in-place edit to constraint still triggers Modified hot-reload via content hash!
        let prev_id = report1.result.snapshot.snapshot_id.clone();
        fs::write(
            proj.join("constraints/top.sgdc"),
            "clock -name clk -period 20\n",
        )
        .expect("edit sgdc");
        let report2 = session
            .poll_watched_assets()
            .expect("in-place constraint edit must trigger hot-reload");
        assert_ne!(report2.result.snapshot.snapshot_id, prev_id);
        assert!(report2.changed_assets.iter().any(|c| {
            c.kind == WatchedAssetKind::Constraint && c.change == AssetChangeKind::Modified
        }));

        // Regression: deleting a configured/nested filelist and recreating it later MUST still
        // be detected by `poll_watched_assets` (missing filelists stay in the watched set).
        let nested_fl = proj.join("rtl/lint.f");
        let saved_fl_content = fs::read_to_string(&nested_fl).expect("read lint.f");
        fs::remove_file(&nested_fl).expect("remove lint.f");
        let report_del = session
            .poll_watched_assets()
            .expect("deleting nested filelist must trigger hot-reload");
        assert!(report_del.changed_assets.iter().any(|c| {
            c.kind == WatchedAssetKind::Filelist
                && c.change == AssetChangeKind::Removed
                && c.path.ends_with("lint.f")
        }));
        assert!(
            session
                .watched_assets()
                .iter()
                .any(|a| a.kind == WatchedAssetKind::Filelist
                    && !a.exists
                    && a.path.ends_with("lint.f")),
            "missing referenced filelist must remain tracked in watched_assets"
        );

        fs::write(&nested_fl, saved_fl_content).expect("recreate lint.f");
        let report_recreate = session
            .poll_watched_assets()
            .expect("recreating previously deleted filelist must trigger hot-reload");
        assert!(report_recreate.changed_assets.iter().any(|c| {
            c.kind == WatchedAssetKind::Filelist
                && c.change == AssetChangeKind::Added
                && c.path.ends_with("lint.f")
        }));
        assert_eq!(report_recreate.result.snapshot.source_files.len(), 3);
    }

    #[test]
    fn lazy_list_dir_multi_filelist_persistence_and_uppercase_f_discovery() {
        use crate::FilelistScope;

        let dir = TempDir::new().expect("tempdir");
        let proj = dir.path().join("soc_fl");
        fs::create_dir_all(proj.join("rtl/sub")).expect("mkdir rtl/sub");
        fs::create_dir_all(proj.join("tb")).expect("mkdir tb");
        fs::write(proj.join("rtl/top.sv"), "module top; endmodule\n").expect("write top");
        fs::write(proj.join("rtl/sub/leaf.sv"), "module leaf; endmodule\n").expect("write leaf");
        fs::write(proj.join("tb/tb.sv"), "module tb; endmodule\n").expect("write tb");
        // Uppercase `.F` should be auto-discovered when no vplatform.toml exists!
        fs::write(proj.join("design.F"), "rtl/top.sv\nrtl/sub/leaf.sv\n").expect("write design.F");
        fs::write(proj.join("extra.f"), "tb/tb.sv\n").expect("write extra.f");

        let env = Env::from_pairs([("HOME", dir.path().to_string_lossy().as_ref())]);
        let mut session = WorkspaceSession::open(&proj, None, BTreeMap::new(), env);
        assert_eq!(session.open_result().snapshot.source_files.len(), 3);

        // `list_files(0)` returns ONLY top-level entries with `has_children` metadata (collapsed-by-default!).
        let top_listing = session.list_files(0);
        let rtl_node = top_listing
            .tree
            .iter()
            .find(|n| n.name == "rtl")
            .expect("rtl dir present");
        assert!(rtl_node.is_dir);
        assert!(
            rtl_node.in_filelist,
            "ancestor of filelist source must be marked"
        );
        assert_eq!(rtl_node.has_children, Some(true));
        assert!(
            rtl_node.children.is_empty(),
            "depth 0 must not expand subdirectories"
        );

        // Lazy `list_dir` returns only immediate children of `rtl/`.
        let rtl_dir = session
            .list_dir(Some(proj.join("rtl").as_path()))
            .expect("list_dir rtl");
        assert_eq!(rtl_dir.entries.len(), 2);
        let sub_node = rtl_dir
            .entries
            .iter()
            .find(|n| n.name == "sub")
            .expect("sub dir present");
        assert!(sub_node.is_dir);
        assert!(sub_node.in_filelist);
        assert_eq!(sub_node.has_children, Some(true));
        assert!(sub_node.children.is_empty());

        // Negative control: `list_dir` outside workspace root is rejected.
        let outside = dir.path().join("outside_dir");
        fs::create_dir_all(&outside).expect("mkdir outside");
        assert!(session.list_dir(Some(outside.as_path())).is_err());

        // Import multiple filelists + persist to `vplatform.toml` cleanly.
        let imp = session
            .import_filelists(
                &[
                    proj.join("design.F").to_string_lossy().into_owned(),
                    proj.join("extra.f").to_string_lossy().into_owned(),
                    proj.join("design.F").to_string_lossy().into_owned(), // duplicate ignored
                ],
                FilelistScope::Project,
                true,
            )
            .expect("import_filelists");
        assert!(imp.persisted);
        assert_eq!(imp.snapshot.filelists.len(), 2);
        assert!(imp.snapshot.filelists[0].ends_with("design.F"));
        assert!(imp.snapshot.filelists[1].ends_with("extra.f"));
        assert_eq!(imp.snapshot.source_files.len(), 3);
        let toml_text =
            fs::read_to_string(proj.join("vplatform.toml")).expect("read vplatform.toml");
        assert!(toml_text.contains("design.F"));
        assert!(toml_text.contains("extra.f"));

        // Reorder via `set_filelists` and remove via `remove_filelist`.
        let reordered = session
            .set_filelists(
                &["extra.f".to_string(), "design.F".to_string()],
                FilelistScope::Project,
                true,
            )
            .expect("set_filelists");
        assert!(reordered.snapshot.filelists[0].ends_with("extra.f"));
        assert!(reordered.snapshot.filelists[1].ends_with("design.F"));

        let removed = session
            .remove_filelist("extra.f", FilelistScope::Project, true)
            .expect("remove_filelist");
        assert_eq!(removed.snapshot.filelists.len(), 1);
        assert!(removed.snapshot.filelists[0].ends_with("design.F"));
        assert_eq!(removed.snapshot.source_files.len(), 2);
        let tb = session.list_dir(Some(proj.join("tb").as_path())).unwrap();
        assert!(!tb.entries[0].in_filelist);
        fs::write(proj.join("tb/new.sv"), "").unwrap();
        assert_eq!(
            session
                .list_dir(Some(proj.join("tb").as_path()))
                .unwrap()
                .entries
                .len(),
            2
        );

        // Regression (Codex #3): removing the last filelist persists `filelists = []` and MUST NOT
        // re-trigger top-level `.f`/`.F` autodiscovery after closing and reopening the workspace.
        let cleared = session
            .remove_filelist("design.F", FilelistScope::Project, true)
            .expect("remove last filelist");
        assert!(cleared.persisted);
        assert!(cleared.snapshot.filelists.is_empty());
        assert!(cleared.snapshot.source_files.is_empty());

        let reopen_env = Env::from_pairs([("HOME", dir.path().to_string_lossy().as_ref())]);
        let mut reopened = WorkspaceSession::open(&proj, None, BTreeMap::new(), reopen_env);
        assert!(
            reopened.active_snapshot().filelists.is_empty(),
            "persisted explicit empty filelists = [] must remain empty after reopen"
        );
        assert!(reopened.active_snapshot().source_files.is_empty());

        // Importing a single filelist after reopen must NOT resurrect previously deleted top-level `design.F`.
        let reimported = reopened
            .import_filelists(
                &[proj.join("extra.f").to_string_lossy().into_owned()],
                FilelistScope::Project,
                true,
            )
            .expect("reimport single filelist");
        assert_eq!(reimported.snapshot.project_filelists.len(), 1);
        assert!(reimported.snapshot.project_filelists[0].ends_with("extra.f"));
        assert!(reimported.snapshot.target_filelists.is_empty());
        assert_eq!(reimported.snapshot.source_files.len(), 1);

        // Regression (Codex #1): target-scoped filelists stay isolated in `target_filelists`
        // and never bleed into `project_filelists`.
        let target_imp = reopened
            .import_filelists(
                &[proj.join("design.F").to_string_lossy().into_owned()],
                FilelistScope::Target,
                true,
            )
            .expect("import target filelist");
        assert_eq!(target_imp.snapshot.project_filelists.len(), 1);
        assert!(target_imp.snapshot.project_filelists[0].ends_with("extra.f"));
        assert_eq!(target_imp.snapshot.target_filelists.len(), 1);
        assert!(target_imp.snapshot.target_filelists[0].ends_with("design.F"));
        assert_eq!(target_imp.snapshot.filelists.len(), 2);
    }
}
