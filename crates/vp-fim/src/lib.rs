//! Default-off Fill-In-the-Middle (FIM) completion client for VPlatform.
//!
//! Distilled from early `VEdit/crates/vd-fim` (`#![forbid(unsafe_code)]`, zero OpenSSL):
//! - Default settings are **disabled** (zero network calls, zero background threads).
//! - Uses `ureq` with `rustls` exclusively (no `native-tls` / `openssl-sys`).
//! - Redacted `ApiKey` secret type: no `Display`, `Debug` & `Serialize` render `<redacted>`.
//! - Supports OpenAI-compatible `POST /v1/completions` (`prompt` + `suffix`, preserving full
//!   completion URLs like `/beta/completions`) and llama.cpp `POST /infill` (`input_prefix` + `input_suffix`).
//! - Structural error redaction: `FimError::reason()` never leaks endpoints, headers, or keys.
#![forbid(unsafe_code)]

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Default request timeout (ms).
pub const DEFAULT_TIMEOUT_MS: u64 = 5_000;
/// Lower clamp for configured timeout (ms).
pub const MIN_TIMEOUT_MS: u64 = 100;
/// Upper clamp for configured timeout (ms).
pub const MAX_TIMEOUT_MS: u64 = 60_000;
/// Default completion token budget.
pub const DEFAULT_MAX_TOKENS: u32 = 64;
/// Upper clamp for completion token budget.
pub const MAX_MAX_TOKENS: u32 = 512;
/// Hard cap for response body size (64 KiB).
pub const MAX_RESPONSE_BYTES: usize = 64 * 1024;
/// Maximum character length of a sanitized status reason.
pub const MAX_REASON_CHARS: usize = 80;

const REDACTED: &str = "<redacted>";

/// Redacted API key newtype. Never implements `Display`; `Debug` and `Serialize` emit `<redacted>`.
#[derive(Clone, PartialEq, Eq)]
pub struct ApiKey(String);

impl ApiKey {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.trim().is_empty()
    }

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    OpenAi,
    LlamaCpp,
}

impl Protocol {
    #[must_use]
    pub const fn request_path(self) -> &'static str {
        match self {
            Self::OpenAi => "/v1/completions",
            Self::LlamaCpp => "/infill",
        }
    }

    #[must_use]
    fn ends_with_completion_path(self, base: &str) -> bool {
        match self {
            Self::OpenAi => base.ends_with("/completions"),
            Self::LlamaCpp => base.ends_with(self.request_path()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FimSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_protocol")]
    pub protocol: Protocol,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub model: String,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
    #[serde(default)]
    pub api_key: Option<ApiKey>,
}

fn default_protocol() -> Protocol {
    Protocol::OpenAi
}
fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}
fn default_max_tokens() -> u32 {
    DEFAULT_MAX_TOKENS
}

impl Default for FimSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            protocol: Protocol::OpenAi,
            endpoint: String::new(),
            model: String::new(),
            timeout_ms: DEFAULT_TIMEOUT_MS,
            max_tokens: DEFAULT_MAX_TOKENS,
            api_key: None,
        }
    }
}

impl FimSettings {
    #[must_use]
    pub fn disabled() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS))
    }

    #[must_use]
    pub fn token_budget(&self) -> u32 {
        self.max_tokens.clamp(1, MAX_MAX_TOKENS)
    }

    #[must_use]
    pub fn unavailable(&self) -> Option<FimError> {
        if !self.enabled {
            return Some(FimError::Disabled);
        }
        if self.endpoint.trim().is_empty() {
            return Some(FimError::EndpointMissing);
        }
        if self.protocol == Protocol::OpenAi && self.model.trim().is_empty() {
            return Some(FimError::ModelMissing);
        }
        if !valid_endpoint(&self.endpoint) {
            return Some(FimError::InvalidEndpoint);
        }
        None
    }

    #[must_use]
    pub fn request_url(&self) -> Option<String> {
        if self.unavailable().is_some() {
            return None;
        }
        let base = self.endpoint.trim().trim_end_matches('/');
        if self.protocol.ends_with_completion_path(base) {
            Some(base.to_string())
        } else {
            Some(format!("{base}{}", self.protocol.request_path()))
        }
    }
}

fn valid_endpoint(endpoint: &str) -> bool {
    let rest = endpoint
        .trim()
        .strip_prefix("https://")
        .or_else(|| endpoint.trim().strip_prefix("http://"));
    let Some(rest) = rest else {
        return false;
    };
    let host = rest.split('/').next().unwrap_or_default();
    !host.is_empty() && !host.contains(char::is_whitespace)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportCategory {
    ConnectionRefused,
    HostNotFound,
    Tls,
    Io,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FimError {
    Disabled,
    EndpointMissing,
    ModelMissing,
    InvalidEndpoint,
    Timeout { after_ms: u64 },
    HttpStatus { status: u16 },
    ResponseTooLarge { limit_bytes: usize },
    InvalidResponse { detail: &'static str },
    Transport { category: TransportCategory },
}

impl FimError {
    /// Sanitized status-bar-safe sentence (never embeds URL, header, or API key).
    #[must_use]
    pub fn reason(&self) -> String {
        match self {
            Self::Disabled => "FIM disabled".to_string(),
            Self::EndpointMissing => "FIM endpoint missing".to_string(),
            Self::ModelMissing => "FIM model missing".to_string(),
            Self::InvalidEndpoint => "FIM endpoint invalid".to_string(),
            Self::Timeout { after_ms } => format!("FIM timeout ({after_ms}ms)"),
            Self::HttpStatus { status } => format!("FIM HTTP {status}"),
            Self::ResponseTooLarge { .. } => "FIM response too large".to_string(),
            Self::InvalidResponse { .. } => "FIM invalid response format".to_string(),
            Self::Transport { category } => match category {
                TransportCategory::ConnectionRefused => "FIM connection refused".to_string(),
                TransportCategory::HostNotFound => "FIM host not found".to_string(),
                TransportCategory::Tls => "FIM TLS handshake failed".to_string(),
                TransportCategory::Io => "FIM network I/O error".to_string(),
                TransportCategory::Other => "FIM transport error".to_string(),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletionRequest {
    pub prefix: String,
    pub suffix: String,
}

impl CompletionRequest {
    #[must_use]
    pub fn new(prefix: impl Into<String>, suffix: impl Into<String>) -> Self {
        Self {
            prefix: prefix.into(),
            suffix: suffix.into(),
        }
    }
}

#[must_use]
pub fn openai_request_body(model: &str, prompt: &str, suffix: &str, max_tokens: u32) -> Value {
    json!({
        "model": model,
        "prompt": prompt,
        "suffix": suffix,
        "max_tokens": max_tokens,
    })
}

#[must_use]
pub fn llama_cpp_request_body(prompt: &str, suffix: &str, n_predict: u32) -> Value {
    json!({
        "input_prefix": prompt,
        "input_suffix": suffix,
        "n_predict": n_predict,
    })
}

pub fn parse_openai_response(body: &str) -> Result<String, FimError> {
    let value: Value = serde_json::from_str(body).map_err(|_| FimError::InvalidResponse {
        detail: "body is not JSON",
    })?;
    let text = value
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("text"))
        .and_then(Value::as_str)
        .ok_or(FimError::InvalidResponse {
            detail: "missing choices[0].text",
        })?;
    Ok(text.trim_end_matches(['\n', '\r']).to_string())
}

pub fn parse_llama_cpp_response(body: &str) -> Result<String, FimError> {
    let value: Value = serde_json::from_str(body).map_err(|_| FimError::InvalidResponse {
        detail: "body is not JSON",
    })?;
    let text = value
        .get("content")
        .and_then(Value::as_str)
        .ok_or(FimError::InvalidResponse {
            detail: "missing content",
        })?;
    Ok(text.trim_end_matches(['\n', '\r']).to_string())
}

pub trait Transport: Send + Sync {
    fn post_json(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        body: &Value,
        timeout: Duration,
        max_response_bytes: usize,
    ) -> Result<String, FimError>;
}

/// Real HTTP transport using `ureq` + `rustls` (zero OpenSSL dynamic libraries).
#[derive(Debug, Default, Clone, Copy)]
pub struct HttpTransport;

impl Transport for HttpTransport {
    fn post_json(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        body: &Value,
        timeout: Duration,
        max_response_bytes: usize,
    ) -> Result<String, FimError> {
        let cfg = ureq::Agent::config_builder()
            .timeout_global(Some(timeout))
            .build();
        let agent = ureq::Agent::new_with_config(cfg);
        let mut req = agent.post(url);
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let resp = req
            .send_json(body)
            .map_err(|err| map_ureq_error(&err, timeout))?;
        let limit = max_response_bytes.saturating_add(1) as u64;
        let text = resp
            .into_body()
            .with_config()
            .limit(limit)
            .read_to_string()
            .map_err(|err| map_ureq_error(&err, timeout))?;
        if text.len() > max_response_bytes {
            return Err(FimError::ResponseTooLarge {
                limit_bytes: max_response_bytes,
            });
        }
        Ok(text)
    }
}

fn map_ureq_error(error: &ureq::Error, timeout: Duration) -> FimError {
    let after_ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
    match error {
        ureq::Error::StatusCode(status) => FimError::HttpStatus { status: *status },
        ureq::Error::Timeout(_) => FimError::Timeout { after_ms },
        ureq::Error::HostNotFound => FimError::Transport {
            category: TransportCategory::HostNotFound,
        },
        ureq::Error::BadUri(_) => FimError::InvalidEndpoint,
        ureq::Error::ConnectionFailed => FimError::Transport {
            category: TransportCategory::ConnectionRefused,
        },
        ureq::Error::Io(io_err) => match io_err.kind() {
            std::io::ErrorKind::ConnectionRefused => FimError::Transport {
                category: TransportCategory::ConnectionRefused,
            },
            std::io::ErrorKind::TimedOut => FimError::Timeout { after_ms: 0 },
            _ => FimError::Transport {
                category: TransportCategory::Io,
            },
        },
        _ => FimError::Transport {
            category: TransportCategory::Other,
        },
    }
}

/// Executes one FIM completion against `settings` using `transport`.
/// When `settings.enabled == false` (default), returns `Err(FimError::Disabled)` with 0 network calls.
pub fn complete_with_transport(
    settings: &FimSettings,
    request: &CompletionRequest,
    transport: &dyn Transport,
) -> Result<String, FimError> {
    if let Some(err) = settings.unavailable() {
        return Err(err);
    }
    let url = settings.request_url().ok_or(FimError::InvalidEndpoint)?;
    let mut owned_headers: Vec<(&'static str, String)> =
        vec![("Content-Type", "application/json".to_string())];
    if let Some(key) = settings.api_key.as_ref().filter(|k| !k.is_empty()) {
        owned_headers.push(("Authorization", format!("Bearer {}", key.expose_secret())));
    }
    let borrowed: Vec<(&str, &str)> = owned_headers
        .iter()
        .map(|(k, v)| (*k, v.as_str()))
        .collect();
    let body = match settings.protocol {
        Protocol::OpenAi => openai_request_body(
            &settings.model,
            &request.prefix,
            &request.suffix,
            settings.token_budget(),
        ),
        Protocol::LlamaCpp => {
            llama_cpp_request_body(&request.prefix, &request.suffix, settings.token_budget())
        }
    };
    let raw = transport.post_json(
        &url,
        &borrowed,
        &body,
        settings.timeout(),
        MAX_RESPONSE_BYTES,
    )?;
    match settings.protocol {
        Protocol::OpenAi => parse_openai_response(&raw),
        Protocol::LlamaCpp => parse_llama_cpp_response(&raw),
    }
}

/// Recorded mock HTTP call `(url, headers, body)`.
pub type RecordedHttpCall = (String, Vec<(String, String)>, Value);

/// Deterministic mock transport for unit tests (zero sockets).
#[derive(Clone, Debug)]
pub struct RecordingTransport {
    response: Result<String, FimError>,
    calls: Arc<Mutex<Vec<RecordedHttpCall>>>,
}

impl RecordingTransport {
    #[must_use]
    pub fn answering(body: impl Into<String>) -> Self {
        Self {
            response: Ok(body.into()),
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    #[must_use]
    pub fn failing(err: FimError) -> Self {
        Self {
            response: Err(err),
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    #[must_use]
    pub fn call_count(&self) -> usize {
        self.calls.lock().map(|g| g.len()).unwrap_or(0)
    }

    #[must_use]
    pub fn last_call(&self) -> Option<RecordedHttpCall> {
        self.calls.lock().ok().and_then(|g| g.last().cloned())
    }
}

impl Transport for RecordingTransport {
    fn post_json(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        body: &Value,
        _timeout: Duration,
        max_response_bytes: usize,
    ) -> Result<String, FimError> {
        if let Ok(mut guard) = self.calls.lock() {
            guard.push((
                url.to_string(),
                headers
                    .iter()
                    .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                    .collect(),
                body.clone(),
            ));
        }
        match &self.response {
            Ok(text) if text.len() > max_response_bytes => Err(FimError::ResponseTooLarge {
                limit_bytes: max_response_bytes,
            }),
            other => other.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_default_makes_zero_network_calls_and_redacts_api_key() {
        let secret = "sk-vplatform-secret-99999";
        let key = ApiKey::new(secret);
        assert_eq!(format!("{key:?}"), "ApiKey(<redacted>)");
        assert_eq!(serde_json::to_string(&key).expect("ser"), "\"<redacted>\"");

        let transport = RecordingTransport::answering(r#"{"choices":[{"text":" <= 0;"}]}"#);
        let err = complete_with_transport(
            &FimSettings::disabled(),
            &CompletionRequest::new("q", ";"),
            &transport,
        );
        assert_eq!(err, Err(FimError::Disabled));
        assert_eq!(transport.call_count(), 0);
    }

    #[test]
    fn openai_and_llama_cpp_wire_contracts_and_deepseek_verbatim_url() {
        let transport = RecordingTransport::answering(r#"{"choices":[{"text":" <= a + b;\n"}]}"#);
        let settings = FimSettings {
            enabled: true,
            protocol: Protocol::OpenAi,
            endpoint: "https://api.deepseek.com/beta/completions".to_string(),
            model: "deepseek-chat".to_string(),
            api_key: Some(ApiKey::new("sk-top-secret")),
            ..FimSettings::default()
        };
        let out = complete_with_transport(
            &settings,
            &CompletionRequest::new("assign y", ";\nendmodule"),
            &transport,
        )
        .expect("complete");
        assert_eq!(out, " <= a + b;");
        let (url, headers, body) = transport.last_call().expect("recorded");
        assert_eq!(url, "https://api.deepseek.com/beta/completions");
        assert!(
            headers
                .iter()
                .any(|(k, v)| k == "Authorization" && v == "Bearer sk-top-secret")
        );
        assert_eq!(body["prompt"], "assign y");
        assert_eq!(body["suffix"], ";\nendmodule");

        let llama_t = RecordingTransport::answering(r#"{"content":" posedge clk"}"#);
        let llama_cfg = FimSettings {
            enabled: true,
            protocol: Protocol::LlamaCpp,
            endpoint: "http://127.0.0.1:8080".to_string(),
            model: String::new(), // not required for llama.cpp
            ..FimSettings::default()
        };
        let out2 = complete_with_transport(
            &llama_cfg,
            &CompletionRequest::new("always_ff @(", ") begin"),
            &llama_t,
        )
        .expect("llama complete");
        assert_eq!(out2, " posedge clk");
        let (url2, headers2, body2) = llama_t.last_call().expect("recorded2");
        assert_eq!(url2, "http://127.0.0.1:8080/infill");
        assert!(
            !headers2
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("authorization"))
        );
        assert_eq!(body2["input_prefix"], "always_ff @(");
        assert_eq!(body2["input_suffix"], ") begin");
    }

    #[test]
    fn errors_are_structurally_redacted() {
        let bad_uri = map_ureq_error(
            &ureq::Error::BadUri("https://user:pw@llm.corp/?key=secret".to_string()),
            Duration::from_millis(200),
        );
        assert_eq!(bad_uri, FimError::InvalidEndpoint);
        assert!(!bad_uri.reason().contains("secret"));
        assert!(!bad_uri.reason().contains("llm.corp"));
        assert!(bad_uri.reason().chars().count() <= MAX_REASON_CHARS);
    }
}
