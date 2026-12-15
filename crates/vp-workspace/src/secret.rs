//! Secret material redaction enforced by the type system.
//!
//! Distilled from early VEdit `vd-config/src/secret.rs`:
//! - `ApiKey` implements redacted `Debug` and `Serialize`, and intentionally does NOT
//!   implement `Display`, so keys cannot accidentally leak through logging or JSON RPC.
//! - `is_secret_name` applies conservative substring matching (`TOKEN`, `SECRET`,
//!   `PASSWORD`, `KEY`) to mask sensitive environment/project variables in UI and logs.

use serde::{Deserialize, Deserializer, Serialize, Serializer};

const REDACTED: &str = "<redacted>";

/// Placeholder shown in UI/logs for variables whose name indicates secret material.
pub const MASKED_VALUE: &str = "<masked>";

/// Returns `true` when `name` should be masked by default (`TOKEN`/`SECRET`/`PASSWORD`/`KEY`).
#[must_use]
pub fn is_secret_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    ["TOKEN", "SECRET", "PASSWORD", "KEY"]
        .iter()
        .any(|marker| upper.contains(marker))
}

/// Secret API key whose raw value can only be read explicitly via [`ApiKey::expose_secret`].
#[derive(Clone, PartialEq, Eq)]
pub struct ApiKey(String);

impl ApiKey {
    #[must_use]
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.trim().is_empty()
    }

    /// Explicitly borrows the raw secret value. Call only at the transport boundary.
    #[must_use]
    pub fn expose_secret(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ApiKey(")?;
        f.write_str(REDACTED)?;
        f.write_str(")")
    }
}

impl Serialize for ApiKey {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(REDACTED)
    }
}

impl<'de> Deserialize<'de> for ApiKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self)
    }
}

#[cfg(test)]
mod tests {
    use super::{ApiKey, MASKED_VALUE, is_secret_name};

    const TEST_SECRET: &str = "sk-test-DO-NOT-LEAK-998877";

    #[test]
    fn debug_and_serialize_redact_secret() {
        let key = ApiKey::new(TEST_SECRET);
        let dbg = format!("{key:?}");
        assert!(dbg.contains("<redacted>"));
        assert!(!dbg.contains(TEST_SECRET));

        let json = serde_json::to_string(&key).expect("serialize");
        assert_eq!(json, "\"<redacted>\"");
        assert!(!json.contains(TEST_SECRET));
        assert_eq!(key.expose_secret(), TEST_SECRET);
        assert!(!key.is_empty());
        assert!(ApiKey::new("   ").is_empty());
    }

    #[test]
    fn secret_variable_names_are_detected() {
        for name in [
            "GITHUB_TOKEN",
            "api_key",
            "DB_PASSWORD",
            "MY_SECRET",
            "SSH_KEY_PATH",
        ] {
            assert!(is_secret_name(name), "expected {name} to be secret");
        }
        for name in ["RTL_ROOT", "IP_DIR", "PATH", "HOME", "TOP_MODULE"] {
            assert!(!is_secret_name(name), "expected {name} to stay visible");
        }
        assert_eq!(MASKED_VALUE, "<masked>");
    }
}
