//! Injected environment snapshot, XDG base directories, and layered variable lookup.
//!
//! Nothing in `vp-workspace` reads `std::env` implicitly when an [`Env`] is injected,
//! allowing deterministic, race-free parallel tests.

use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Immutable snapshot of environment variables visible to workspace resolution.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Env {
    vars: BTreeMap<String, String>,
}

impl Env {
    /// Captures the current process environment (non-Unicode keys/values skipped).
    #[must_use]
    pub fn from_process() -> Self {
        Self {
            vars: std::env::vars_os()
                .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
                .collect(),
        }
    }

    /// Builds an environment from explicit `(key, value)` pairs.
    #[must_use]
    pub fn from_pairs<I, K, V>(pairs: I) -> Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: Into<String>,
        V: Into<String>,
    {
        Self {
            vars: pairs
                .into_iter()
                .map(|(k, v)| (k.into(), v.into()))
                .collect(),
        }
    }

    #[must_use]
    pub fn get(&self, name: &str) -> Option<&str> {
        self.vars.get(name).map(String::as_str)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.vars.iter().map(|(k, v)| (k.as_str(), v.as_str()))
    }

    #[must_use]
    pub fn home(&self) -> Option<PathBuf> {
        self.get("HOME")
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .map(PathBuf::from)
    }
}

/// XDG base directories resolved per the XDG Base Directory Specification.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct XdgDirs {
    pub config_home: Option<PathBuf>,
    pub data_home: Option<PathBuf>,
    pub cache_home: Option<PathBuf>,
}

impl XdgDirs {
    #[must_use]
    pub fn from_env(env: &Env) -> Self {
        let home = env.home();
        Self {
            config_home: xdg_dir(
                env,
                "XDG_CONFIG_HOME",
                home.as_deref().map(|h| h.join(".config")),
            ),
            data_home: xdg_dir(
                env,
                "XDG_DATA_HOME",
                home.as_deref().map(|h| h.join(".local/share")),
            ),
            cache_home: xdg_dir(
                env,
                "XDG_CACHE_HOME",
                home.as_deref().map(|h| h.join(".cache")),
            ),
        }
    }

    /// User-level configuration file: `$XDG_CONFIG_HOME/vplatform/vplatform.toml`.
    #[must_use]
    pub fn user_config_file(&self) -> Option<PathBuf> {
        self.config_home
            .as_ref()
            .map(|dir| dir.join("vplatform").join("vplatform.toml"))
    }
}

fn xdg_dir(env: &Env, name: &str, fallback: Option<PathBuf>) -> Option<PathBuf> {
    let Some(raw) = env.get(name) else {
        return fallback;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return fallback;
    }
    let path = PathBuf::from(trimmed);
    if path.is_absolute() {
        Some(path)
    } else {
        fallback
    }
}

/// Which variable layer satisfied a `.f` variable reference (`Project > Imported > Environment`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VariableLayer {
    Project,
    Imported,
    Environment,
    Missing,
}

/// Layered variable table for `.f / -F` expansion:
/// `project_vars > imported_vars > process_env`, while `HOME` always comes from `env`.
#[derive(Debug, Clone, Default)]
pub struct Variables {
    project: BTreeMap<String, String>,
    imported: BTreeMap<String, String>,
    environment: BTreeMap<String, String>,
    home: Option<PathBuf>,
}

impl Variables {
    #[must_use]
    pub fn new(
        project: BTreeMap<String, String>,
        imported: BTreeMap<String, String>,
        env: &Env,
    ) -> Self {
        Self {
            project,
            imported,
            environment: env
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            home: env.home(),
        }
    }

    #[must_use]
    pub fn resolve_with_layer(&self, name: &str) -> Option<(&str, VariableLayer)> {
        if let Some(v) = self.project.get(name) {
            return Some((v.as_str(), VariableLayer::Project));
        }
        if let Some(v) = self.imported.get(name) {
            return Some((v.as_str(), VariableLayer::Imported));
        }
        self.environment
            .get(name)
            .map(|v| (v.as_str(), VariableLayer::Environment))
    }

    #[must_use]
    pub fn resolve(&self, name: &str) -> Option<&str> {
        self.resolve_with_layer(name).map(|(v, _)| v)
    }

    #[must_use]
    pub fn home(&self) -> Option<&Path> {
        self.home.as_deref()
    }

    #[must_use]
    pub fn project_vars(&self) -> &BTreeMap<String, String> {
        &self.project
    }
}

#[cfg(test)]
mod tests {
    use super::{Env, VariableLayer, Variables, XdgDirs};
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    #[test]
    fn variable_precedence_project_beats_imported_beats_env() {
        let env = Env::from_pairs([
            ("HOME", "/home/ic_user"),
            ("IP_ROOT", "/env/ip"),
            ("ONLY_ENV", "/env/only"),
        ]);
        let mut project = BTreeMap::new();
        project.insert("IP_ROOT".to_string(), "/proj/ip".to_string());
        let mut imported = BTreeMap::new();
        imported.insert("IP_ROOT".to_string(), "/imp/ip".to_string());
        imported.insert("IMP_ONLY".to_string(), "/imp/only".to_string());

        let vars = Variables::new(project, imported, &env);
        assert_eq!(
            vars.resolve_with_layer("IP_ROOT"),
            Some(("/proj/ip", VariableLayer::Project))
        );
        assert_eq!(
            vars.resolve_with_layer("IMP_ONLY"),
            Some(("/imp/only", VariableLayer::Imported))
        );
        assert_eq!(
            vars.resolve_with_layer("ONLY_ENV"),
            Some(("/env/only", VariableLayer::Environment))
        );
        assert_eq!(vars.resolve_with_layer("NO_SUCH"), None);
        assert_eq!(vars.home(), Some(PathBuf::from("/home/ic_user").as_path()));
    }

    #[test]
    fn xdg_ignores_relative_overrides() {
        let env = Env::from_pairs([
            ("HOME", "/home/ic_user"),
            ("XDG_CONFIG_HOME", "relative/path"),
        ]);
        let xdg = XdgDirs::from_env(&env);
        assert_eq!(
            xdg.config_home,
            Some(PathBuf::from("/home/ic_user/.config"))
        );
        assert_eq!(
            xdg.user_config_file(),
            Some(PathBuf::from(
                "/home/ic_user/.config/vplatform/vplatform.toml"
            ))
        );
    }
}
