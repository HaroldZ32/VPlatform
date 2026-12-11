//! Engine-neutral waveform data plane (`vp-wave`).
//!
//! Combines pure-Rust `wellen` (VCD/FST/GHW) with a strict `< 32KB` pixel-bucket LOD binary
//! encoder (`VPW1`) and an open OS-process-isolated `WaveformBackend` subprocess protocol for
//! optional proprietary `.fsdb` readers without license contamination.

#![forbid(unsafe_code)]

pub mod external_backend;
pub mod lod;
pub mod types;
pub mod wellen_backend;

pub use external_backend::{BackendProcessEnv, ManagedChild, SubprocessWaveBackend};
pub use lod::{
    LOD_HEADER_BYTES, LOD_MAGIC, LOD_VERSION, LodBucketKind, LodFrame, LodLabel, LodRun, LodTrack,
    MAX_LOD_FRAME_BYTES, build_and_encode_bounded_lod_frame, build_lod_track, decode_lod_frame,
    encode_lod_frame,
};
pub use types::{
    BackendDescriptor, BitSliceQuery, ExternalBackendSpec, ScopePrefixMap, SignalTrackTransitions,
    ValueFormat, ViewportLodRequest, WaveError, WaveScope, WaveSignalMeta, WaveSummary,
    extract_bit_slice, format_4state_hex, format_logic_bits, split_signal_bit_slice,
    value_contains_xz,
};
pub use wellen_backend::WellenWaveBackend;

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use vp_protocol::ExecEnvMode;

/// Common trait shared by the built-in pure-Rust `wellen` backend and external subprocess
/// waveform backends (such as private `.fsdb` sidecars).
pub trait WaveBackend: Send {
    fn summary(&self) -> WaveSummary;

    fn list_scopes(&self, parent_path: Option<&str>) -> Result<Vec<WaveScope>, WaveError>;

    fn list_scopes_mut(&mut self, parent_path: Option<&str>) -> Result<Vec<WaveScope>, WaveError> {
        self.list_scopes(parent_path)
    }

    fn list_signals(
        &self,
        scope_path: Option<&str>,
        filter: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<(usize, Vec<WaveSignalMeta>), WaveError>;

    fn list_signals_mut(
        &mut self,
        scope_path: Option<&str>,
        filter: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<(usize, Vec<WaveSignalMeta>), WaveError> {
        self.list_signals(scope_path, filter, offset, limit)
    }

    fn query_values_at_time(
        &mut self,
        paths: &[String],
        time_ps: u64,
        scope_map: Option<&ScopePrefixMap>,
        format: ValueFormat,
    ) -> Result<BTreeMap<String, String>, WaveError>;

    fn query_viewport_lod(
        &mut self,
        req: &ViewportLodRequest,
    ) -> Result<(LodFrame, Vec<u8>), WaveError>;
}

/// Manages open waveform sessions and extension-based routing between built-in `wellen`
/// (`.vcd`/`.fst`/`.ghw`) and registered external subprocess backends (e.g. `.fsdb`).
pub struct WaveSessionManager {
    next_seq: AtomicU64,
    external_backends: BTreeMap<String, ExternalBackendSpec>,
    sessions: BTreeMap<String, Box<dyn WaveBackend>>,
}

impl Default for WaveSessionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl WaveSessionManager {
    #[must_use]
    pub fn new() -> Self {
        Self {
            next_seq: AtomicU64::new(1),
            external_backends: BTreeMap::new(),
            sessions: BTreeMap::new(),
        }
    }

    pub fn register_backend(&mut self, mut spec: ExternalBackendSpec) -> Result<(), WaveError> {
        if spec.id.trim().is_empty() {
            return Err(WaveError::InvalidRequest(
                "backend id cannot be empty".to_string(),
            ));
        }
        if spec.command.trim().is_empty() {
            return Err(WaveError::InvalidRequest(
                "backend command cannot be empty".to_string(),
            ));
        }
        spec.extensions = spec
            .extensions
            .into_iter()
            .map(|e| normalize_extension(&e))
            .filter(|e| !e.is_empty())
            .collect();
        if spec.extensions.is_empty() {
            return Err(WaveError::InvalidRequest(
                "backend must declare at least one file extension".to_string(),
            ));
        }
        self.external_backends.insert(spec.id.clone(), spec);
        Ok(())
    }

    #[must_use]
    pub fn list_backends(&self) -> Vec<BackendDescriptor> {
        let mut out = vec![BackendDescriptor {
            id: "builtin-wellen".to_string(),
            kind: "builtin".to_string(),
            extensions: vec![".vcd".to_string(), ".fst".to_string(), ".ghw".to_string()],
            env_mode: "in-process".to_string(),
        }];
        for spec in self.external_backends.values() {
            out.push(BackendDescriptor {
                id: spec.id.clone(),
                kind: "external-subprocess".to_string(),
                extensions: spec.extensions.clone(),
                env_mode: match spec.env_mode {
                    ExecEnvMode::HostClean => "host-clean".to_string(),
                    ExecEnvMode::PlatformBundled => "platform-bundled".to_string(),
                },
            });
        }
        out
    }

    /// Resolves which external backend (if any) handles `path` based on extension or explicit `backend_id`.
    #[must_use]
    pub fn resolve_external_backend(
        &self,
        path: &Path,
        explicit_backend_id: Option<&str>,
    ) -> Option<&ExternalBackendSpec> {
        if let Some(id) = explicit_backend_id {
            if id == "builtin-wellen" {
                return None;
            }
            return self.external_backends.get(id);
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(normalize_extension)?;
        self.external_backends
            .values()
            .find(|spec| spec.extensions.iter().any(|e| e == &ext))
    }

    pub fn open_with_env<F>(
        &mut self,
        path: &Path,
        explicit_backend_id: Option<&str>,
        build_env: F,
    ) -> Result<WaveSummary, WaveError>
    where
        F: FnOnce(ExecEnvMode) -> BackendProcessEnv,
    {
        self.open_with_command(path, explicit_backend_id, |spec| {
            let env = build_env(spec.env_mode);
            let mut cmd = std::process::Command::new(&spec.command);
            cmd.args(&spec.args);
            if env.clear_env {
                cmd.env_clear();
            }
            for (k, v) in &env.vars {
                cmd.env(k, v);
            }
            for (k, v) in &spec.extra_env {
                cmd.env(k, v);
            }
            cmd
        })
    }

    /// Opens `path` using a caller-supplied [`std::process::Command`] builder when routed to an
    /// external subprocess backend (preserving `HostCleanEnv` or `PlatformBundledEnv` isolation).
    pub fn open_with_command<F>(
        &mut self,
        path: &Path,
        explicit_backend_id: Option<&str>,
        build_command: F,
    ) -> Result<WaveSummary, WaveError>
    where
        F: FnOnce(&ExternalBackendSpec) -> std::process::Command,
    {
        self.open_with_spawner(path, explicit_backend_id, build_command, |command| {
            command
                .spawn()
                .map(|child| Box::new(child) as Box<dyn ManagedChild>)
        })
    }

    /// Opens `path` using caller-supplied command and process spawner callbacks so the host can
    /// register external waveform subprocesses with its shared process-group shutdown registry.
    pub fn open_with_spawner<F, S>(
        &mut self,
        path: &Path,
        explicit_backend_id: Option<&str>,
        build_command: F,
        spawn_child: S,
    ) -> Result<WaveSummary, WaveError>
    where
        F: FnOnce(&ExternalBackendSpec) -> std::process::Command,
        S: FnOnce(&mut std::process::Command) -> std::io::Result<Box<dyn ManagedChild>>,
    {
        if !path.exists() {
            return Err(WaveError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("waveform file not found: {}", path.display()),
            )));
        }

        let session_id = format!("wave-{}", self.next_seq.fetch_add(1, Ordering::SeqCst));
        let backend: Box<dyn WaveBackend> = if let Some(spec) = self
            .resolve_external_backend(path, explicit_backend_id)
            .cloned()
        {
            let cmd = build_command(&spec);
            Box::new(SubprocessWaveBackend::open_with_spawner(
                session_id.clone(),
                &spec.id,
                path,
                cmd,
                spawn_child,
            )?)
        } else if let Some(id) = explicit_backend_id
            && id != "builtin-wellen"
        {
            return Err(WaveError::InvalidRequest(format!(
                "unknown waveform backend '{id}'"
            )));
        } else {
            Box::new(WellenWaveBackend::open(session_id.clone(), path)?)
        };

        let summary = backend.summary();
        self.sessions.insert(session_id, backend);
        Ok(summary)
    }

    pub fn get_summary(&self, session_id: &str) -> Result<WaveSummary, WaveError> {
        self.sessions
            .get(session_id)
            .map(|b| b.summary())
            .ok_or_else(|| WaveError::SessionNotFound(session_id.to_string()))
    }

    pub fn list_scopes(
        &mut self,
        session_id: &str,
        parent_path: Option<&str>,
    ) -> Result<Vec<WaveScope>, WaveError> {
        let backend = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| WaveError::SessionNotFound(session_id.to_string()))?;
        backend.list_scopes_mut(parent_path)
    }

    pub fn list_signals(
        &mut self,
        session_id: &str,
        scope_path: Option<&str>,
        filter: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<(usize, Vec<WaveSignalMeta>), WaveError> {
        let backend = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| WaveError::SessionNotFound(session_id.to_string()))?;
        backend.list_signals_mut(scope_path, filter, offset, limit)
    }

    pub fn query_values_at_time(
        &mut self,
        session_id: &str,
        paths: &[String],
        time_ps: u64,
        scope_map: Option<&ScopePrefixMap>,
        format: ValueFormat,
    ) -> Result<BTreeMap<String, String>, WaveError> {
        let backend = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| WaveError::SessionNotFound(session_id.to_string()))?;
        backend.query_values_at_time(paths, time_ps, scope_map, format)
    }

    pub fn query_viewport_lod(
        &mut self,
        session_id: &str,
        req: &ViewportLodRequest,
    ) -> Result<(LodFrame, Vec<u8>), WaveError> {
        let backend = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| WaveError::SessionNotFound(session_id.to_string()))?;
        backend.query_viewport_lod(req)
    }

    pub fn close(&mut self, session_id: &str) -> bool {
        self.sessions.remove(session_id).is_some()
    }

    pub fn close_all(&mut self) {
        self.sessions.clear();
    }
}

fn normalize_extension(ext: &str) -> String {
    let trimmed = ext.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with('.') {
        trimmed
    } else {
        format!(".{trimmed}")
    }
}
