//! `plugin.toml` v1 manifest schema, path-traversal safety validation, and SemVer engine checking.

use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path};
use thiserror::Error;

/// Current `plugin.toml` schema version.
pub const PLUGIN_MANIFEST_SCHEMA_VERSION: u32 = 1;

/// Validation errors returned when parsing or checking a `plugin.toml` manifest.
#[derive(Debug, Error)]
pub enum ManifestError {
    #[error("failed to parse plugin.toml: {0}")]
    Toml(#[from] toml::de::Error),
    #[error(
        "unsupported plugin.toml schema_version {0} (expected {PLUGIN_MANIFEST_SCHEMA_VERSION})"
    )]
    UnsupportedSchemaVersion(u32),
    #[error("invalid plugin id '{0}': must match ^[a-z0-9][a-z0-9-]{{1,48}}$")]
    InvalidPluginId(String),
    #[error("invalid plugin version '{0}': {1}")]
    InvalidPluginVersion(String, semver::Error),
    #[error("invalid engines.vplatform requirement '{0}': {1}")]
    InvalidEngineRequirement(String, semver::Error),
    #[error("plugin '{plugin_id}' requires vplatform '{required}', host is '{host}'")]
    IncompatibleHostVersion {
        plugin_id: String,
        required: String,
        host: String,
    },
    #[error("unsafe relative path in field '{field}': '{value}'")]
    UnsafeRelativePath { field: String, value: String },
    #[error("duplicate daemon id '{0}' in plugin manifest")]
    DuplicateDaemonId(String),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PluginKind {
    Builtin,
    Bundled,
    #[default]
    External,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ExecEnvMode {
    #[default]
    PlatformBundled,
    HostClean,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DaemonTransportKind {
    #[default]
    UnixSocket,
    Stdio,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DaemonFramingKind {
    #[default]
    JsonrpcContentLength,
    Ndjson,
    RawBinary,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginMeta {
    pub id: String,
    pub name: String,
    pub version: String,
    pub license: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub kind: PluginKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnginesSpec {
    pub vplatform: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivationSpec {
    #[serde(default)]
    pub events: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServicesSpec {
    #[serde(default)]
    pub provide: Vec<String>,
    #[serde(default)]
    pub consume: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebEntrySpec {
    pub entry: String,
    #[serde(default = "default_export_name")]
    pub export_name: String,
}

fn default_export_name() -> String {
    "default".to_string()
}

fn default_true() -> bool {
    true
}

fn default_restart_policy() -> String {
    "on-crash".to_string()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonManifest {
    pub id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env_mode: ExecEnvMode,
    #[serde(default)]
    pub transport: DaemonTransportKind,
    #[serde(default)]
    pub framing: DaemonFramingKind,
    #[serde(default = "default_true")]
    pub multiplexed: bool,
    #[serde(default = "default_true")]
    pub lazy_start: bool,
    #[serde(default)]
    pub max_memory_mb: Option<u64>,
    #[serde(default = "default_restart_policy")]
    pub restart_policy: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolManifest {
    pub name: String,
    #[serde(default)]
    pub env_var: Option<String>,
    #[serde(default)]
    pub bundled_relpath: Option<String>,
    #[serde(default)]
    pub env_mode: ExecEnvMode,
    #[serde(default = "default_true")]
    pub optional: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LanguageContribution {
    pub id: String,
    #[serde(default)]
    pub extensions: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandContribution {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub category: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContributesSpec {
    #[serde(default)]
    pub languages: Vec<LanguageContribution>,
    #[serde(default)]
    pub commands: Vec<CommandContribution>,
}

/// Complete validated representation of a `plugin.toml` file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginManifest {
    pub schema_version: u32,
    pub plugin: PluginMeta,
    pub engines: EnginesSpec,
    #[serde(default)]
    pub activation: ActivationSpec,
    #[serde(default)]
    pub services: ServicesSpec,
    #[serde(default)]
    pub web: Option<WebEntrySpec>,
    #[serde(default)]
    pub daemons: Vec<DaemonManifest>,
    #[serde(default)]
    pub tools: Vec<ToolManifest>,
    #[serde(default)]
    pub contributes: ContributesSpec,
}

impl PluginManifest {
    /// Parses and validates a `plugin.toml` string against `host_version`.
    pub fn parse_and_validate(raw: &str, host_version: &Version) -> Result<Self, ManifestError> {
        let parsed: Self = toml::from_str(raw)?;
        parsed.validate(host_version)?;
        Ok(parsed)
    }

    /// Validates schema version, plugin ID, SemVer compatibility, and safe relative paths.
    pub fn validate(&self, host_version: &Version) -> Result<(), ManifestError> {
        if self.schema_version != PLUGIN_MANIFEST_SCHEMA_VERSION {
            return Err(ManifestError::UnsupportedSchemaVersion(self.schema_version));
        }
        if !is_valid_plugin_id(&self.plugin.id) {
            return Err(ManifestError::InvalidPluginId(self.plugin.id.clone()));
        }
        Version::parse(&self.plugin.version)
            .map_err(|e| ManifestError::InvalidPluginVersion(self.plugin.version.clone(), e))?;

        let req = VersionReq::parse(&self.engines.vplatform).map_err(|e| {
            ManifestError::InvalidEngineRequirement(self.engines.vplatform.clone(), e)
        })?;
        if !matches_host_version(&req, host_version) {
            return Err(ManifestError::IncompatibleHostVersion {
                plugin_id: self.plugin.id.clone(),
                required: self.engines.vplatform.clone(),
                host: host_version.to_string(),
            });
        }

        if let Some(web) = &self.web {
            validate_safe_relpath("web.entry", &web.entry)?;
        }

        let mut seen_daemons = std::collections::HashSet::new();
        for d in &self.daemons {
            if !is_valid_plugin_id(&d.id) {
                return Err(ManifestError::InvalidPluginId(d.id.clone()));
            }
            if !seen_daemons.insert(d.id.as_str()) {
                return Err(ManifestError::DuplicateDaemonId(d.id.clone()));
            }
            if !d.command.starts_with("PATH:") {
                validate_safe_relpath("daemons.command", &d.command)?;
            }
        }

        for t in &self.tools {
            if let Some(rel) = &t.bundled_relpath {
                validate_safe_relpath("tools.bundled_relpath", rel)?;
            }
        }

        Ok(())
    }
}

fn matches_host_version(requirement: &VersionReq, host: &Version) -> bool {
    if requirement.matches(host) {
        return true;
    }

    // Release candidates use the corresponding stable host version for stable-only ranges.
    let is_release_candidate = host
        .pre
        .as_str()
        .strip_prefix("rc.")
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|byte| byte.is_ascii_digit()));
    is_release_candidate
        && requirement.comparators.iter().all(|cmp| cmp.pre.is_empty())
        && requirement.matches(&Version::new(host.major, host.minor, host.patch))
}

/// Returns `true` if `id` matches `^[a-z0-9][a-z0-9-]{1,48}$`.
#[must_use]
pub fn is_valid_plugin_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() < 2 || bytes.len() > 49 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Ensures `rel` is a non-empty relative path containing no `..`, root dir, prefix, or null byte.
pub fn validate_safe_relpath(field: &str, rel: &str) -> Result<(), ManifestError> {
    if rel.is_empty() || rel.contains('\0') {
        return Err(ManifestError::UnsafeRelativePath {
            field: field.to_string(),
            value: rel.to_string(),
        });
    }
    let p = Path::new(rel);
    if p.is_absolute() {
        return Err(ManifestError::UnsafeRelativePath {
            field: field.to_string(),
            value: rel.to_string(),
        });
    }
    for comp in p.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ManifestError::UnsafeRelativePath {
                    field: field.to_string(),
                    value: rel.to_string(),
                });
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_manifest_parses_and_passes_semver() {
        let raw = r#"
schema_version = 1

[plugin]
id = "vp-ext-mock"
name = "Mock Extension"
version = "0.2.0"
license = "MIT"
kind = "external"

[engines]
vplatform = ">=0.1.0, <1.0.0"

[activation]
events = ["onLanguage:python"]

[services]
provide = []
consume = ["workspace", "command", "layout"]

[web]
entry = "web/index.mjs"

[[daemons]]
id = "worker"
command = "bin/mock-worker"
args = ["--socket", "${VP_SOCKET}"]
env_mode = "platform-bundled"
transport = "unix-socket"
"#;
        let host = Version::parse("0.1.0").expect("host ver");
        let parsed = PluginManifest::parse_and_validate(raw, &host).expect("valid");
        assert_eq!(parsed.plugin.id, "vp-ext-mock");
        assert_eq!(
            parsed.services.consume,
            vec!["workspace", "command", "layout"]
        );
        assert_eq!(parsed.daemons.len(), 1);
        assert_eq!(parsed.daemons[0].env_mode, ExecEnvMode::PlatformBundled);
    }

    #[test]
    fn rejects_path_traversal_and_incompatible_version() {
        let bad_path = r#"
schema_version = 1
[plugin]
id = "vp-ext-bad"
name = "Bad"
version = "0.1.0"
license = "MIT"
[engines]
vplatform = ">=0.1.0, <1.0.0"
[web]
entry = "../escape.mjs"
"#;
        let host = Version::parse("0.1.0").expect("host ver");
        assert!(matches!(
            PluginManifest::parse_and_validate(bad_path, &host),
            Err(ManifestError::UnsafeRelativePath { .. })
        ));

        let bad_ver = r#"
schema_version = 1
[plugin]
id = "vp-ext-future"
name = "Future"
version = "0.1.0"
license = "MIT"
[engines]
vplatform = ">=2.0.0"
"#;
        assert!(matches!(
            PluginManifest::parse_and_validate(bad_ver, &host),
            Err(ManifestError::IncompatibleHostVersion { .. })
        ));
    }
}
