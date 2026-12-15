//! Configuration provenance & unified tool-resolution precedence.
//!
//! Distilled from early VEdit `vd-config/src/provenance.rs`:
//! - Records which layer (`default` -> `user` -> `project` -> `env`) set each config leaf
//!   and which layers it shadowed, while automatically redacting secret leaves.
//! - Encodes the platform-wide tool resolution order:
//!   `explicit > platform-bundled > plugin-pack > local-checkout > host-path > env`.

use crate::secret::is_secret_name;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// Configuration layer in ascending precedence order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigSource {
    Default,
    User,
    Project,
    Env,
}

impl ConfigSource {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::User => "user",
            Self::Project => "project",
            Self::Env => "env",
        }
    }
}

/// Platform-wide tool resolution stages in strict probe order (lower wins).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ResolutionStage {
    Explicit,
    PlatformBundled,
    PluginPack,
    LocalCheckout,
    HostPath,
    Env,
}

impl ResolutionStage {
    pub const ORDER: [Self; 6] = [
        Self::Explicit,
        Self::PlatformBundled,
        Self::PluginPack,
        Self::LocalCheckout,
        Self::HostPath,
        Self::Env,
    ];

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Explicit => "explicit",
            Self::PlatformBundled => "platform-bundled",
            Self::PluginPack => "plugin-pack",
            Self::LocalCheckout => "local-checkout",
            Self::HostPath => "host-path",
            Self::Env => "env",
        }
    }
}

/// Redaction-safe projection of a configuration leaf value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ValueView {
    Text { text: String },
    Redacted { set: bool },
    List { len: usize },
    Number { value: i64 },
    Bool { value: bool },
}

/// Effective value and override history for a single dotted configuration key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProvenanceEntry {
    pub key: String,
    pub value: ValueView,
    pub source: ConfigSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overridden_by: Option<ConfigSource>,
    pub shadowed: Vec<ConfigSource>,
}

/// Accumulator recording layered configuration overrides in precedence order.
#[derive(Debug, Default)]
pub struct Provenance {
    entries: BTreeMap<String, ProvenanceEntry>,
}

impl Provenance {
    pub(crate) fn is_from_user(&self, key: &str) -> bool {
        self.entries
            .get(key)
            .is_some_and(|entry| entry.source == ConfigSource::User)
    }

    pub fn record_layer(&mut self, source: ConfigSource, layer: &Value) {
        let mut leaves = Vec::new();
        flatten_json("", layer, &mut leaves);
        for (key, value) in leaves {
            self.record(key, value, source);
        }
    }

    fn record(&mut self, key: String, value: ValueView, source: ConfigSource) {
        if let Some(existing) = self.entries.get_mut(&key) {
            existing.shadowed.push(existing.source);
            existing.overridden_by = Some(existing.source);
            existing.value = value;
            existing.source = source;
            return;
        }
        self.entries.insert(
            key.clone(),
            ProvenanceEntry {
                key,
                value,
                source,
                overridden_by: None,
                shadowed: Vec::new(),
            },
        );
    }

    #[must_use]
    pub fn into_entries(self) -> Vec<ProvenanceEntry> {
        self.entries.into_values().collect()
    }
}

fn flatten_json(prefix: &str, value: &Value, out: &mut Vec<(String, ValueView)>) {
    match value {
        Value::Object(map) => {
            for (k, child) in map {
                let path = if prefix.is_empty() {
                    k.clone()
                } else {
                    format!("{prefix}.{k}")
                };
                flatten_json(&path, child, out);
            }
        }
        other => out.push((prefix.to_string(), view_of(prefix, other))),
    }
}

fn is_secret_path(path: &str) -> bool {
    let leaf = path.rsplit('.').next().unwrap_or(path);
    leaf == "api_key" || is_secret_name(leaf)
}

fn view_of(path: &str, value: &Value) -> ValueView {
    if is_secret_path(path) {
        let set = match value {
            Value::Null => false,
            Value::String(s) => !s.trim().is_empty(),
            _ => true,
        };
        return ValueView::Redacted { set };
    }
    match value {
        Value::Bool(v) => ValueView::Bool { value: *v },
        Value::Number(n) => match n.as_i64() {
            Some(i) => ValueView::Number { value: i },
            None => ValueView::Text {
                text: n.to_string(),
            },
        },
        Value::String(s) => ValueView::Text { text: s.clone() },
        Value::Array(items) => ValueView::List { len: items.len() },
        Value::Null => ValueView::Text {
            text: String::new(),
        },
        Value::Object(_) => ValueView::Text {
            text: "<object>".to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::{ConfigSource, Provenance, ValueView};
    use serde_json::json;

    #[test]
    fn records_precedence_and_redacts_secret_leaves() {
        let mut p = Provenance::default();
        p.record_layer(
            ConfigSource::Default,
            &json!({ "editor": { "tab_width": 4 } }),
        );
        p.record_layer(ConfigSource::User, &json!({ "editor": { "tab_width": 2 } }));
        p.record_layer(
            ConfigSource::Project,
            &json!({
                "editor": { "tab_width": 8 },
                "fim": { "api_key": "live-secret-123" },
                "project": { "variables": { "API_TOKEN": "tok-999", "RTL_ROOT": "/proj/rtl" } }
            }),
        );
        let entries = p.into_entries();

        let tw = entries
            .iter()
            .find(|e| e.key == "editor.tab_width")
            .expect("tab_width");
        assert_eq!(tw.source, ConfigSource::Project);
        assert_eq!(tw.overridden_by, Some(ConfigSource::User));
        assert_eq!(tw.shadowed, vec![ConfigSource::Default, ConfigSource::User]);
        assert_eq!(tw.value, ValueView::Number { value: 8 });

        let fim_key = entries
            .iter()
            .find(|e| e.key == "fim.api_key")
            .expect("fim.api_key");
        assert_eq!(fim_key.value, ValueView::Redacted { set: true });

        let tok = entries
            .iter()
            .find(|e| e.key == "project.variables.API_TOKEN")
            .expect("API_TOKEN");
        assert_eq!(tok.value, ValueView::Redacted { set: true });

        let serialized = serde_json::to_string(&entries).expect("serialize");
        assert!(!serialized.contains("live-secret-123"));
        assert!(!serialized.contains("tok-999"));
        assert!(serialized.contains("/proj/rtl"));
    }
}
