//! Open OS-process-isolated `WaveformBackend` subprocess protocol (`Content-Length` JSON-RPC 2.0
//! over `stdin`/`stdout`, strictly zero TCP ports and zero dynamic library linking).
//!
//! Enables proprietary enterprise `.fsdb` readers (e.g. Synopsys NPI / FsdbReader wrappers) or
//! custom simulation trace sidecars to plug into `VPlatform` under `HostCleanEnv` with zero
//! license contamination.

use crate::WaveBackend;
use crate::lod::{LodFrame, build_and_encode_bounded_lod_frame};
use crate::types::{
    ExternalBackendSpec, ScopePrefixMap, SignalTrackTransitions, ValueFormat, ViewportLodRequest,
    WaveError, WaveScope, WaveSignalMeta, WaveSummary,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufReader, BufWriter};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::Instant;
use vp_protocol::{read_jsonrpc_frame, write_jsonrpc_frame};

/// Optional process environment override supplied by the host supervisor (`HostCleanEnv` or
/// `PlatformBundledEnv`) so proprietary `.fsdb` sidecars run with clean EDA library paths.
#[derive(Clone, Debug, Default)]
pub struct BackendProcessEnv {
    pub clear_env: bool,
    pub vars: BTreeMap<String, String>,
}

pub struct SubprocessWaveBackend {
    backend_id: String,
    summary: WaveSummary,
    child: Child,
    stdin: BufWriter<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl SubprocessWaveBackend {
    pub fn open(
        session_id: String,
        spec: &ExternalBackendSpec,
        path: &Path,
        env: &BackendProcessEnv,
    ) -> Result<Self, WaveError> {
        let mut cmd = Command::new(&spec.command);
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
        Self::open_with_command(session_id, &spec.id, path, cmd)
    }

    /// Spawns an already-configured [`Command`] (e.g. built by `HostEnvSnapshot::build_command`
    /// for `HostClean` or `PlatformBundled` isolation) and opens `path` over zero-port stdio JSON-RPC.
    pub fn open_with_command(
        session_id: String,
        backend_id: &str,
        path: &Path,
        mut cmd: Command,
    ) -> Result<Self, WaveError> {
        let start = Instant::now();
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        let mut child = cmd.spawn().map_err(|e| WaveError::ExternalBackend {
            backend: backend_id.to_string(),
            message: format!("failed to spawn external waveform backend: {e}"),
        })?;
        let child_stdin = child
            .stdin
            .take()
            .ok_or_else(|| WaveError::ExternalBackend {
                backend: backend_id.to_string(),
                message: "child stdin unavailable".to_string(),
            })?;
        let child_stdout = child
            .stdout
            .take()
            .ok_or_else(|| WaveError::ExternalBackend {
                backend: backend_id.to_string(),
                message: "child stdout unavailable".to_string(),
            })?;

        let placeholder_summary = WaveSummary {
            session_id: session_id.clone(),
            path: path.to_string_lossy().to_string(),
            format: format!("external:{backend_id}"),
            backend_id: backend_id.to_string(),
            timescale: "1ps".to_string(),
            timescale_fs: 1_000,
            timescale_ps: 1,
            min_time_ps: 0,
            max_time_ps: 0,
            scope_count: 0,
            signal_count: 0,
            index_ms: 0,
        };

        let mut backend = Self {
            backend_id: backend_id.to_string(),
            summary: placeholder_summary,
            child,
            stdin: BufWriter::new(child_stdin),
            stdout: BufReader::new(child_stdout),
            next_id: 1,
        };

        let res = backend.rpc(
            "wave/open",
            json!({
                "path": path.to_string_lossy(),
            }),
        )?;

        let timescale = res
            .get("timescale")
            .and_then(Value::as_str)
            .unwrap_or("1ps")
            .to_string();
        let timescale_fs = res
            .get("timescale_fs")
            .and_then(Value::as_u64)
            .unwrap_or(1_000);
        let format = res
            .get("format")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("external:{backend_id}"));
        let min_time_ps = res.get("min_time_ps").and_then(Value::as_u64).unwrap_or(0);
        let max_time_ps = res.get("max_time_ps").and_then(Value::as_u64).unwrap_or(0);
        let scope_count = res.get("scope_count").and_then(Value::as_u64).unwrap_or(0) as usize;
        let signal_count = res.get("signal_count").and_then(Value::as_u64).unwrap_or(0) as usize;

        backend.summary = WaveSummary {
            session_id,
            path: path.to_string_lossy().to_string(),
            format,
            backend_id: backend_id.to_string(),
            timescale,
            timescale_fs,
            timescale_ps: timescale_fs / 1000,
            min_time_ps,
            max_time_ps,
            scope_count,
            signal_count,
            index_ms: u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX),
        };
        Ok(backend)
    }

    fn rpc(&mut self, method: &str, params: Value) -> Result<Value, WaveError> {
        let id = self.next_id;
        self.next_id += 1;
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        write_jsonrpc_frame(&mut self.stdin, &req).map_err(|e| WaveError::ExternalBackend {
            backend: self.backend_id.clone(),
            message: format!("write '{method}' failed: {e}"),
        })?;
        let resp = read_jsonrpc_frame(&mut self.stdout)
            .map_err(|e| WaveError::ExternalBackend {
                backend: self.backend_id.clone(),
                message: format!("read '{method}' response failed: {e}"),
            })?
            .ok_or_else(|| WaveError::ExternalBackend {
                backend: self.backend_id.clone(),
                message: format!("EOF waiting for '{method}' response"),
            })?;

        if let Some(err) = resp.get("error") {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("external backend error");
            return Err(WaveError::ExternalBackend {
                backend: self.backend_id.clone(),
                message: msg.to_string(),
            });
        }
        Ok(resp.get("result").cloned().unwrap_or(Value::Null))
    }
}

impl WaveBackend for SubprocessWaveBackend {
    fn summary(&self) -> WaveSummary {
        self.summary.clone()
    }

    fn list_scopes(&self, _parent_path: Option<&str>) -> Result<Vec<WaveScope>, WaveError> {
        Err(WaveError::InvalidRequest(
            "use mutable list_scopes_mut for external subprocess backend".to_string(),
        ))
    }

    fn list_scopes_mut(&mut self, parent_path: Option<&str>) -> Result<Vec<WaveScope>, WaveError> {
        let res = self.rpc("wave/listScopes", json!({ "parent_path": parent_path }))?;
        let scopes = res.get("scopes").cloned().unwrap_or_else(|| json!([]));
        serde_json::from_value(scopes).map_err(|e| WaveError::ExternalBackend {
            backend: self.backend_id.clone(),
            message: format!("invalid wave/listScopes response: {e}"),
        })
    }

    fn list_signals(
        &self,
        _scope_path: Option<&str>,
        _filter: Option<&str>,
        _offset: usize,
        _limit: usize,
    ) -> Result<(usize, Vec<WaveSignalMeta>), WaveError> {
        Err(WaveError::InvalidRequest(
            "use mutable list_signals_mut for external subprocess backend".to_string(),
        ))
    }

    fn list_signals_mut(
        &mut self,
        scope_path: Option<&str>,
        filter: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<(usize, Vec<WaveSignalMeta>), WaveError> {
        let res = self.rpc(
            "wave/listSignals",
            json!({
                "scope_path": scope_path,
                "filter": filter,
                "offset": offset,
                "limit": limit,
            }),
        )?;
        let total = res.get("total").and_then(Value::as_u64).unwrap_or(0) as usize;
        let sigs_val = res.get("signals").cloned().unwrap_or_else(|| json!([]));
        let signals: Vec<WaveSignalMeta> =
            serde_json::from_value(sigs_val).map_err(|e| WaveError::ExternalBackend {
                backend: self.backend_id.clone(),
                message: format!("invalid wave/listSignals response: {e}"),
            })?;
        Ok((total, signals))
    }

    fn query_values_at_time(
        &mut self,
        paths: &[String],
        time_ps: u64,
        scope_map: Option<&ScopePrefixMap>,
        format: ValueFormat,
    ) -> Result<BTreeMap<String, String>, WaveError> {
        let mapped_pairs: Vec<(String, String)> = paths
            .iter()
            .map(|p| {
                let wave_p = scope_map
                    .map(|m| m.rtl_to_wave(p))
                    .unwrap_or_else(|| p.clone());
                (p.clone(), wave_p)
            })
            .collect();
        let wave_paths: Vec<String> = mapped_pairs.iter().map(|(_, w)| w.clone()).collect();

        let res = self.rpc(
            "wave/queryValuesAtTime",
            json!({
                "paths": wave_paths,
                "time_ps": time_ps,
                "format": format,
            }),
        )?;
        let raw_map: BTreeMap<String, String> =
            serde_json::from_value(res.get("values").cloned().unwrap_or_else(|| json!({})))
                .map_err(|e| WaveError::ExternalBackend {
                    backend: self.backend_id.clone(),
                    message: format!("invalid wave/queryValuesAtTime response: {e}"),
                })?;

        let mut out = BTreeMap::new();
        for (orig, mapped) in mapped_pairs {
            if let Some(v) = raw_map.get(&mapped).or_else(|| raw_map.get(&orig)) {
                out.insert(orig, v.clone());
            }
        }
        Ok(out)
    }

    fn query_viewport_lod(
        &mut self,
        req: &ViewportLodRequest,
    ) -> Result<(LodFrame, Vec<u8>), WaveError> {
        let mapped_paths: Vec<String> = req
            .paths
            .iter()
            .map(|p| {
                req.scope_map
                    .as_ref()
                    .map(|m| m.rtl_to_wave(p))
                    .unwrap_or_else(|| p.clone())
            })
            .collect();
        let res = self.rpc(
            "wave/queryTransitions",
            json!({
                "paths": mapped_paths,
                "start_time_ps": req.start_time_ps,
                "end_time_ps": req.end_time_ps,
                "format": req.format,
            }),
        )?;
        let tracks_val = res.get("tracks").cloned().unwrap_or_else(|| json!([]));
        let tracks: Vec<SignalTrackTransitions> =
            serde_json::from_value(tracks_val).map_err(|e| WaveError::ExternalBackend {
                backend: self.backend_id.clone(),
                message: format!("invalid wave/queryTransitions response: {e}"),
            })?;
        build_and_encode_bounded_lod_frame(
            &tracks,
            req.start_time_ps,
            req.end_time_ps,
            req.pixel_width,
        )
    }
}

impl Drop for SubprocessWaveBackend {
    fn drop(&mut self) {
        // Send a non-blocking shutdown request without blocking on stdout so a hung sidecar
        // cannot freeze teardown; poll briefly for clean exit before force-killing.
        let close_req = json!({
            "jsonrpc": "2.0",
            "id": self.next_id,
            "method": "wave/close",
            "params": {},
        });
        let _ = write_jsonrpc_frame(&mut self.stdin, &close_req);
        let deadline = Instant::now() + std::time::Duration::from_millis(50);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                _ => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
