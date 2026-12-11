//! `vplatform.toml` configuration model, `$HOME`-bounded upward project root discovery,
//! and multi-layer deep merge with provenance tracking.

use crate::env::{Env, XdgDirs};
use crate::filelist::normalize_path;
use crate::provenance::{ConfigSource, Provenance, ProvenanceEntry};
use crate::secret::ApiKey;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Canonical project configuration filename at the workspace root.
pub const PROJECT_CONFIG_FILE: &str = "vplatform.toml";

/// How the workspace root directory was determined.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RootSource {
    VplatformToml,
    GitDir,
    Filelist,
    Fallback,
}

/// Target workflow category aligned 1:1 with `@vplatform/contracts` `TargetKind`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    #[default]
    Lint,
    Sim,
    Formal,
    Synth,
    Custom,
}

/// Upstream HDL generator specification slot (e.g. Chisel/SpinalHDL external plugin).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GeneratorSpec {
    pub id: String,
    pub kind: String,
    #[serde(alias = "working_dir")]
    pub working_dir: String,
    #[serde(default = "default_true")]
    pub offline: bool,
    #[serde(
        default,
        alias = "emitted_filelist",
        skip_serializing_if = "Option::is_none"
    )]
    pub emitted_filelist: Option<String>,
    #[serde(
        default,
        alias = "emitted_rtl_dir",
        skip_serializing_if = "Option::is_none"
    )]
    pub emitted_rtl_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, Value>>,
}

/// Downstream verification / simulation specification slot (e.g. Python cocotb external plugin).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SimVerificationSpec {
    pub id: String,
    pub framework: String,
    pub simulator: String,
    #[serde(default, alias = "test_entries")]
    pub test_entries: Vec<String>,
    #[serde(
        default,
        alias = "wave_format",
        skip_serializing_if = "Option::is_none"
    )]
    pub wave_format: Option<String>,
    #[serde(default, alias = "env_mode", skip_serializing_if = "Option::is_none")]
    pub env_mode: Option<String>,
    #[serde(default, alias = "extra_args", skip_serializing_if = "Option::is_none")]
    pub extra_args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, Value>>,
}

fn default_true() -> bool {
    true
}

/// Per-target overrides under `[targets.<name>]`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TargetConfig {
    pub kind: TargetKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_module: Option<String>,
    pub param_overrides: BTreeMap<String, String>,
    pub filelists: Vec<String>,
    pub include_dirs: Vec<String>,
    pub defines: Vec<String>,
    pub libdb_paths: Vec<String>,
    pub constraint_paths: Vec<String>,
    pub policy_paths: Vec<String>,
    pub waiver_paths: Vec<String>,
    pub variables: BTreeMap<String, String>,
    pub generators: Vec<GeneratorSpec>,
    pub verification: Vec<SimVerificationSpec>,
}

/// Shared project defaults under `[project]`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ProjectConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_module: Option<String>,
    pub param_overrides: BTreeMap<String, String>,
    pub filelists: Vec<String>,
    pub include_dirs: Vec<String>,
    pub defines: Vec<String>,
    pub libdb_paths: Vec<String>,
    pub constraint_paths: Vec<String>,
    pub policy_paths: Vec<String>,
    pub waiver_paths: Vec<String>,
    pub variables: BTreeMap<String, String>,
    pub generators: Vec<GeneratorSpec>,
    pub verification: Vec<SimVerificationSpec>,
}

/// UI preferences under `[ui]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct UiConfig {
    pub language: String,
    pub theme: String,
    pub vnc_crisp: bool,
}

impl Default for UiConfig {
    fn default() -> Self {
        Self {
            language: "zh-CN".to_string(),
            theme: "dark".to_string(),
            vnc_crisp: false,
        }
    }
}

/// Editor preferences under `[editor]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct EditorConfig {
    pub tab_width: u32,
    pub insert_spaces: bool,
    pub show_line_numbers: bool,
    pub highlight_current_line: bool,
}

impl Default for EditorConfig {
    fn default() -> Self {
        Self {
            tab_width: 4,
            insert_spaces: true,
            show_line_numbers: true,
            highlight_current_line: true,
        }
    }
}

/// Optional Fill-in-the-Middle completion configuration (`enabled = false` by default).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct FimConfig {
    pub enabled: bool,
    pub protocol: String,
    pub endpoint: String,
    pub model: String,
    pub timeout_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<ApiKey>,
}

impl Default for FimConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            protocol: "open_ai".to_string(),
            endpoint: String::new(),
            model: String::new(),
            timeout_ms: 5_000,
            api_key: None,
        }
    }
}

/// Complete resolved `vplatform.toml` document.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct WorkspaceConfig {
    pub ui: UiConfig,
    pub editor: EditorConfig,
    pub fim: FimConfig,
    pub project: ProjectConfig,
    pub targets: BTreeMap<String, TargetConfig>,
}

/// Non-fatal configuration loading warning (missing optional files never produce errors).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfigWarning {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

/// Result of discovering project root and loading layered configuration.
#[derive(Debug, Clone)]
pub struct LoadedWorkspaceConfig {
    pub root_dir: PathBuf,
    pub root_source: RootSource,
    pub search_stop: PathBuf,
    pub config: WorkspaceConfig,
    pub provenance: Vec<ProvenanceEntry>,
    pub warnings: Vec<ConfigWarning>,
}

/// Discovers the workspace root starting at `start_dir`, climbing upward without ever crossing
/// past `$HOME` (when `start_dir` is inside `$HOME`).
///
/// Priority at each visited directory (nearest ancestor wins):
/// `vplatform.toml` > `.git` > direct `*.f` filelist > fallback (`start_dir`).
#[must_use]
pub fn discover_project_root(start_dir: &Path, env: &Env) -> (PathBuf, RootSource, PathBuf) {
    let start = if start_dir.is_file() {
        start_dir.parent().unwrap_or(start_dir)
    } else {
        start_dir
    };
    let start_canon = std::fs::canonicalize(start).unwrap_or_else(|_| normalize_path(start));
    let home_stop = env
        .home()
        .map(|h| std::fs::canonicalize(&h).unwrap_or_else(|_| normalize_path(&h)))
        .filter(|h| start_canon.starts_with(h));

    let stop_dir = home_stop
        .clone()
        .unwrap_or_else(|| PathBuf::from(std::path::MAIN_SEPARATOR_STR));

    let mut cur = start_canon.as_path();
    let mut git_candidate: Option<PathBuf> = None;
    let mut fl_candidate: Option<PathBuf> = None;

    loop {
        if cur.join(PROJECT_CONFIG_FILE).is_file() {
            return (cur.to_path_buf(), RootSource::VplatformToml, stop_dir);
        }
        if git_candidate.is_none() && cur.join(".git").exists() {
            git_candidate = Some(cur.to_path_buf());
        }
        if fl_candidate.is_none() && has_direct_filelist(cur) {
            fl_candidate = Some(cur.to_path_buf());
        }

        if let Some(ref home) = home_stop
            && cur == home.as_path()
        {
            break;
        }
        match cur.parent() {
            Some(parent) if parent != cur => cur = parent,
            _ => break,
        }
    }

    if let Some(root) = fl_candidate {
        // Direct `.f` filelist inside a subproject overrides an outer `.git` checkout root.
        return (root, RootSource::Filelist, stop_dir);
    }
    if let Some(root) = git_candidate {
        return (root, RootSource::GitDir, stop_dir);
    }
    (start_canon, RootSource::Fallback, stop_dir)
}

fn has_direct_filelist(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|e| {
        let p = e.path();
        p.is_file()
            && p.extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("f"))
    })
}

/// Converts `path` to a portable workspace-relative path if inside `root_dir`,
/// otherwise returns its normalized absolute path string.
#[must_use]
pub fn display_or_relative_path(root_dir: &Path, path: &Path) -> String {
    let canon_root = std::fs::canonicalize(root_dir).unwrap_or_else(|_| normalize_path(root_dir));
    let canon_path = std::fs::canonicalize(path).unwrap_or_else(|_| normalize_path(path));
    if let Ok(rel) = canon_path.strip_prefix(&canon_root) {
        let s = rel.to_string_lossy().replace('\\', "/");
        if !s.is_empty() {
            return s;
        }
    }
    canon_path.to_string_lossy().replace('\\', "/")
}

/// Atomically updates `[project].filelists` or `[targets.<name>].filelists` in `<root_dir>/vplatform.toml`,
/// preserving all other sections and keys.
pub fn persist_filelists_to_toml(
    root_dir: &Path,
    target_name: Option<&str>,
    filelists: &[String],
) -> Result<PathBuf, String> {
    let cfg_path = root_dir.join(PROJECT_CONFIG_FILE);
    let mut doc: toml::Table = if cfg_path.exists() {
        let raw = std::fs::read_to_string(&cfg_path)
            .map_err(|e| format!("failed to read '{}': {e}", cfg_path.display()))?;
        toml::from_str::<toml::Table>(&raw)
            .map_err(|e| format!("failed to parse '{}': {e}", cfg_path.display()))?
    } else {
        toml::Table::new()
    };

    let arr = toml::Value::Array(
        filelists
            .iter()
            .map(|p| toml::Value::String(p.clone()))
            .collect(),
    );

    if let Some(target) = target_name {
        let targets_val = doc
            .entry("targets".to_string())
            .or_insert_with(|| toml::Value::Table(toml::Table::new()));
        let targets_tbl = targets_val
            .as_table_mut()
            .ok_or_else(|| "invalid [targets] section in vplatform.toml".to_string())?;
        let target_val = targets_tbl
            .entry(target.to_string())
            .or_insert_with(|| toml::Value::Table(toml::Table::new()));
        let target_tbl = target_val
            .as_table_mut()
            .ok_or_else(|| format!("invalid [targets.{target}] section in vplatform.toml"))?;
        target_tbl.insert("filelists".to_string(), arr);
    } else {
        let project_val = doc
            .entry("project".to_string())
            .or_insert_with(|| toml::Value::Table(toml::Table::new()));
        let project_tbl = project_val
            .as_table_mut()
            .ok_or_else(|| "invalid [project] section in vplatform.toml".to_string())?;
        project_tbl.insert("filelists".to_string(), arr);
    }

    let serialized = toml::to_string_pretty(&doc)
        .map_err(|e| format!("failed to serialize vplatform.toml: {e}"))?;
    let tmp_path = root_dir.join(format!(".vplatform.toml.tmp-{}", std::process::id()));
    std::fs::write(&tmp_path, serialized.as_bytes())
        .map_err(|e| format!("failed to write '{}': {e}", tmp_path.display()))?;
    if let Err(err) = std::fs::rename(&tmp_path, &cfg_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("failed to commit '{}': {err}", cfg_path.display()));
    }
    Ok(cfg_path)
}

/// Loads user (`$XDG_CONFIG_HOME/vplatform/vplatform.toml`) and project (`<root>/vplatform.toml`)
/// configuration layers with deep JSON merging and full provenance tracking.
#[must_use]
pub fn load_workspace_config(start_dir: &Path, env: &Env) -> LoadedWorkspaceConfig {
    let (root_dir, root_source, search_stop) = discover_project_root(start_dir, env);
    let mut warnings = Vec::new();
    let mut provenance = Provenance::default();

    let mut merged = serde_json::to_value(WorkspaceConfig::default()).unwrap_or(Value::Null);
    provenance.record_layer(ConfigSource::Default, &merged);

    let xdg = XdgDirs::from_env(env);
    if let Some(user_file) = xdg.user_config_file() {
        apply_toml_layer(
            &user_file,
            ConfigSource::User,
            &mut merged,
            &mut provenance,
            &mut warnings,
        );
    }

    let project_file = root_dir.join(PROJECT_CONFIG_FILE);
    apply_toml_layer(
        &project_file,
        ConfigSource::Project,
        &mut merged,
        &mut provenance,
        &mut warnings,
    );

    let config: WorkspaceConfig = match serde_json::from_value(merged) {
        Ok(cfg) => cfg,
        Err(err) => {
            warnings.push(ConfigWarning {
                code: "config.merge_failed".to_string(),
                message: format!("failed to materialize merged config; using defaults: {err}"),
                file: Some(project_file.to_string_lossy().into_owned()),
            });
            WorkspaceConfig::default()
        }
    };

    LoadedWorkspaceConfig {
        root_dir,
        root_source,
        search_stop,
        config,
        provenance: provenance.into_entries(),
        warnings,
    }
}

fn apply_toml_layer(
    path: &Path,
    source: ConfigSource,
    merged: &mut Value,
    provenance: &mut Provenance,
    warnings: &mut Vec<ConfigWarning>,
) {
    if !path.exists() {
        // Optional config files being absent is never an error.
        return;
    }
    let raw = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) => {
            warnings.push(ConfigWarning {
                code: "config.unreadable".to_string(),
                message: format!("failed to read `{}`: {err}", path.display()),
                file: Some(path.to_string_lossy().into_owned()),
            });
            return;
        }
    };

    // Validate strictly against `WorkspaceConfig` (`deny_unknown_fields`) first so typos are caught.
    if let Err(err) = toml::from_str::<WorkspaceConfig>(&raw) {
        warnings.push(ConfigWarning {
            code: "config.parse_failed".to_string(),
            message: format!("invalid vplatform.toml syntax or unknown key: {err}"),
            file: Some(path.to_string_lossy().into_owned()),
        });
        return;
    }

    let table: toml::Value = match toml::from_str(&raw) {
        Ok(v) => v,
        Err(err) => {
            warnings.push(ConfigWarning {
                code: "config.parse_failed".to_string(),
                message: format!("failed to parse TOML value: {err}"),
                file: Some(path.to_string_lossy().into_owned()),
            });
            return;
        }
    };

    if let Ok(json_layer) = serde_json::to_value(table) {
        provenance.record_layer(source, &json_layer);
        deep_merge(merged, json_layer);
    }
}

fn deep_merge(target: &mut Value, patch: Value) {
    match (target, patch) {
        (Value::Object(t_map), Value::Object(p_map)) => {
            for (k, v) in p_map {
                match t_map.get_mut(&k) {
                    Some(existing) => deep_merge(existing, v),
                    None => {
                        t_map.insert(k, v);
                    }
                }
            }
        }
        (slot, replacement) => {
            *slot = replacement;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{PROJECT_CONFIG_FILE, RootSource, discover_project_root, load_workspace_config};
    use crate::env::Env;
    use crate::provenance::ConfigSource;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn upward_discovery_stops_at_home_boundary() {
        let outer = TempDir::new().expect("outer");
        // Place a rogue vplatform.toml ABOVE $HOME to verify discovery never crosses $HOME.
        fs::write(
            outer.path().join(PROJECT_CONFIG_FILE),
            "[project]\nname = \"outside_home\"\n",
        )
        .expect("write outer");

        let fake_home = outer.path().join("home_user");
        let work = fake_home.join("proj/sub");
        fs::create_dir_all(&work).expect("mkdir work");

        let env = Env::from_pairs([("HOME", fake_home.to_string_lossy().as_ref())]);
        let (root, source, stop) = discover_project_root(&work, &env);
        assert_eq!(source, RootSource::Fallback);
        assert_eq!(root, fs::canonicalize(&work).expect("canon work"));
        assert_eq!(stop, fs::canonicalize(&fake_home).expect("canon home"));
    }

    #[test]
    fn merges_user_and_project_layers_with_provenance_and_unknown_key_warning() {
        let dir = TempDir::new().expect("tempdir");
        let home = dir.path().join("home");
        let xdg_cfg = home.join(".config/vplatform");
        let proj = home.join("my_soc");
        fs::create_dir_all(&xdg_cfg).expect("mkdir xdg");
        fs::create_dir_all(&proj).expect("mkdir proj");

        fs::write(
            xdg_cfg.join("vplatform.toml"),
            "[editor]\ntab_width = 2\n[ui]\nvnc_crisp = true\n",
        )
        .expect("write user");

        fs::write(
            proj.join("vplatform.toml"),
            "[editor]\ntab_width = 8\n\
             [project]\n\
             default_target = \"lint\"\n\
             top_module = \"soc_top\"\n\
             filelists = [\"rtl/soc.f\"]\n\
             [targets.sim]\n\
             kind = \"sim\"\n\
             defines = [\"SIMULATION=1\"]\n",
        )
        .expect("write proj");

        let env = Env::from_pairs([("HOME", home.to_string_lossy().as_ref())]);
        let loaded = load_workspace_config(&proj, &env);
        assert!(loaded.warnings.is_empty(), "{:?}", loaded.warnings);
        assert_eq!(loaded.root_source, RootSource::VplatformToml);
        assert_eq!(loaded.config.editor.tab_width, 8);
        assert!(loaded.config.ui.vnc_crisp);
        assert_eq!(loaded.config.project.top_module.as_deref(), Some("soc_top"));
        assert!(loaded.config.targets.contains_key("sim"));

        let tw_prov = loaded
            .provenance
            .iter()
            .find(|e| e.key == "editor.tab_width")
            .expect("provenance for tab_width");
        assert_eq!(tw_prov.source, ConfigSource::Project);
        assert_eq!(tw_prov.overridden_by, Some(ConfigSource::User));

        // Unknown key emits parse warning without crashing.
        fs::write(proj.join("vplatform.toml"), "nonexistent_flag = true\n").expect("write bad");
        let bad = load_workspace_config(&proj, &env);
        assert!(bad.warnings.iter().any(|w| w.code == "config.parse_failed"));
    }
}
