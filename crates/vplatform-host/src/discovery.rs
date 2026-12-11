//! Offline 3-tier `plugin.toml` discovery across bundled, shared NFS (`$VPLATFORM_PLUGIN_PATH`),
//! and user plugin directories. Higher-priority tiers override lower tiers by `plugin.id`.

use semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use vp_protocol::PluginManifest;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiscoveryTier {
    Bundled,
    SharedPath,
    UserData,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiscoveredPlugin {
    pub id: String,
    pub root_dir: PathBuf,
    pub tier: DiscoveryTier,
    pub manifest: PluginManifest,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SkippedPlugin {
    pub path: PathBuf,
    pub tier: DiscoveryTier,
    pub reason: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct DiscoveryReport {
    pub active: Vec<DiscoveredPlugin>,
    pub skipped: Vec<SkippedPlugin>,
}

/// Computes the ordered offline search roots (`Bundled` < `SharedPath` < `UserData`).
#[must_use]
pub fn default_search_roots(vp_root: Option<&Path>) -> Vec<(DiscoveryTier, PathBuf)> {
    let mut roots = Vec::new();

    if let Some(root) = vp_root {
        roots.push((DiscoveryTier::Bundled, root.join("plugins")));
    }

    if let Ok(shared) = env::var("VPLATFORM_PLUGIN_PATH") {
        for segment in shared.split(':').filter(|s| !s.trim().is_empty()) {
            roots.push((DiscoveryTier::SharedPath, PathBuf::from(segment.trim())));
        }
    }

    let user_dir = env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(|v| PathBuf::from(v).join("vplatform").join("plugins"))
        .or_else(|| {
            env::var_os("HOME").map(|h| PathBuf::from(h).join(".vplatform").join("plugins"))
        });
    if let Some(ud) = user_dir {
        roots.push((DiscoveryTier::UserData, ud));
    }

    roots
}

/// Scans `search_roots` offline in ascending override priority and validates every `plugin.toml`.
#[must_use]
pub fn discover_plugins(
    search_roots: &[(DiscoveryTier, PathBuf)],
    host_version: &Version,
) -> DiscoveryReport {
    let mut by_id: BTreeMap<String, DiscoveredPlugin> = BTreeMap::new();
    let mut skipped: Vec<SkippedPlugin> = Vec::new();

    for (tier, dir) in search_roots {
        if !dir.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            skipped.push(SkippedPlugin {
                path: dir.clone(),
                tier: *tier,
                reason: "plugin search directory exists but could not be read".to_string(),
            });
            continue;
        };

        let mut child_dirs: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        child_dirs.sort();

        for plugin_dir in child_dirs {
            let manifest_path = plugin_dir.join("plugin.toml");
            if !manifest_path.is_file() {
                continue;
            }
            let raw = match fs::read_to_string(&manifest_path) {
                Ok(s) => s,
                Err(e) => {
                    skipped.push(SkippedPlugin {
                        path: manifest_path,
                        tier: *tier,
                        reason: format!("unreadable plugin.toml: {e}"),
                    });
                    continue;
                }
            };
            match PluginManifest::parse_and_validate(&raw, host_version) {
                Ok(manifest) => {
                    let canon_dir = fs::canonicalize(&plugin_dir).unwrap_or(plugin_dir);
                    let id = manifest.plugin.id.clone();
                    by_id.insert(
                        id.clone(),
                        DiscoveredPlugin {
                            id,
                            root_dir: canon_dir,
                            tier: *tier,
                            manifest,
                        },
                    );
                }
                Err(e) => {
                    skipped.push(SkippedPlugin {
                        path: manifest_path,
                        tier: *tier,
                        reason: e.to_string(),
                    });
                }
            }
        }
    }

    DiscoveryReport {
        active: by_id.into_values().collect(),
        skipped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write_manifest(dir: &Path, id: &str, ver: &str, req: &str) {
        let pdir = dir.join(id);
        fs::create_dir_all(&pdir).expect("mkdir");
        fs::write(
            pdir.join("plugin.toml"),
            format!(
                r#"
schema_version = 1
[plugin]
id = "{id}"
name = "{id}"
version = "{ver}"
license = "MIT"
[engines]
vplatform = "{req}"
"#
            ),
        )
        .expect("write");
    }

    #[test]
    fn published_manifest_examples_are_discovered_on_release_versions() {
        let root = tempdir().expect("plugin root");
        let spec = include_str!("../../../docs/architecture/02-plugin-extension-spec.md");
        let mut ids = Vec::new();
        for example in spec.split("```toml\n").skip(1) {
            let (manifest, _) = example.split_once("\n```").expect("closed TOML block");
            let parsed = PluginManifest::parse_and_validate(manifest, &Version::new(0, 1, 0))
                .expect("documented plugin manifest");
            let plugin_dir = root.path().join(&parsed.plugin.id);
            fs::create_dir(&plugin_dir).expect("plugin directory");
            fs::write(plugin_dir.join("plugin.toml"), manifest).expect("documented manifest");
            ids.push(parsed.plugin.id);
        }
        assert!(
            !ids.is_empty(),
            "the spec must contain discoverable TOML examples"
        );

        let roots = [(DiscoveryTier::SharedPath, root.path().to_path_buf())];
        for host in ["0.1.0-rc.1", "0.1.1", "0.2.0"] {
            let report = discover_plugins(&roots, &Version::parse(host).expect("host version"));
            assert!(report.skipped.is_empty(), "{host}: {:?}", report.skipped);
            assert_eq!(report.active.len(), ids.len(), "{host}");
            assert!(
                ids.iter()
                    .all(|id| report.active.iter().any(|plugin| plugin.id == *id))
            );
        }
        for host in ["0.1.0-beta.1", "1.0.0-rc.1", "1.0.0"] {
            let report = discover_plugins(&roots, &Version::parse(host).expect("host version"));
            assert!(report.active.is_empty(), "{host}");
            assert_eq!(report.skipped.len(), ids.len(), "{host}");
        }
    }

    #[test]
    fn explicit_prerelease_requirement_remains_strict() {
        let root = tempdir().expect("plugin root");
        write_manifest(root.path(), "vp-ext-rc", "0.1.0", ">=0.2.0-rc.2, <0.3.0");
        let roots = [(DiscoveryTier::SharedPath, root.path().to_path_buf())];
        for (host, matches) in [
            ("0.2.0-rc.1", false),
            ("0.2.0-rc.2", true),
            ("0.2.1-rc.1", false),
        ] {
            let report = discover_plugins(&roots, &Version::parse(host).expect("host version"));
            assert_eq!(!report.active.is_empty(), matches, "{host}");
        }
    }

    #[test]
    fn higher_tier_overrides_lower_tier_and_bad_manifest_is_skipped() {
        let bundled = tempdir().expect("bundled");
        let shared = tempdir().expect("shared");
        write_manifest(bundled.path(), "vp-ext-alpha", "0.1.0", ">=0.1.0, <1.0.0");
        write_manifest(shared.path(), "vp-ext-alpha", "0.2.0", ">=0.1.0, <1.0.0");
        write_manifest(shared.path(), "vp-ext-future", "1.0.0", ">=5.0.0");

        let host = Version::parse("0.1.0").expect("ver");
        let report = discover_plugins(
            &[
                (DiscoveryTier::Bundled, bundled.path().to_path_buf()),
                (DiscoveryTier::SharedPath, shared.path().to_path_buf()),
            ],
            &host,
        );
        assert_eq!(report.active.len(), 1);
        assert_eq!(report.active[0].manifest.plugin.version, "0.2.0");
        assert_eq!(report.active[0].tier, DiscoveryTier::SharedPath);
        assert_eq!(report.skipped.len(), 1);
    }
}
