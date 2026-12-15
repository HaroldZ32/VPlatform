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
use std::io::{self, BufReader, BufWriter};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::thread;
use std::time::{Duration, Instant};
use vp_protocol::{read_jsonrpc_frame, write_jsonrpc_frame};

/// Lifecycle handle for a spawned external waveform backend child process group.
///
/// Host supervisors can implement this trait to register spawned waveform
/// backends in a shared process-group registry so shutdown cancels stalled
/// opens and queries concurrently without PID-reuse races.
pub trait ManagedChild: Send {
    fn take_stdin(&mut self) -> Option<ChildStdin>;
    fn take_stdout(&mut self) -> Option<ChildStdout>;
    fn has_exited(&mut self) -> bool;
    fn terminate_and_reap(&mut self);
}

impl ManagedChild for Child {
    fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.stdin.take()
    }

    fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.stdout.take()
    }

    fn has_exited(&mut self) -> bool {
        child_has_exited(self)
    }

    fn terminate_and_reap(&mut self) {
        terminate(self);
    }
}

/// Optional process environment override supplied by the host supervisor (`HostCleanEnv` or
/// `PlatformBundledEnv`) so proprietary `.fsdb` sidecars run with clean EDA library paths.
#[derive(Clone, Debug, Default)]
pub struct BackendProcessEnv {
    pub clear_env: bool,
    pub vars: BTreeMap<String, String>,
}

const RPC_TIMEOUT: Duration = Duration::from_secs(30);

enum RpcReplyError {
    Protocol(String),
    Remote(String),
}

struct RpcCall {
    request: Value,
    id: u64,
    reply: SyncSender<Result<Value, RpcReplyError>>,
}

#[derive(serde::Deserialize)]
struct ValueQueryResult {
    values: BTreeMap<String, String>,
}

pub struct SubprocessWaveBackend {
    backend_id: String,
    summary: WaveSummary,
    child: Box<dyn ManagedChild>,
    calls: Option<SyncSender<RpcCall>>,
    rpc_timeout: Duration,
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
        cmd: Command,
    ) -> Result<Self, WaveError> {
        Self::open_with_spawner(session_id, backend_id, path, cmd, |command| {
            command
                .spawn()
                .map(|child| Box::new(child) as Box<dyn ManagedChild>)
        })
    }

    /// Spawns an already-configured [`Command`] via a caller-supplied process spawner (such as
    /// `vplatform-host`'s `ProcessGroups`) so shutdown cancels in-flight handshakes and queries.
    pub fn open_with_spawner<S>(
        session_id: String,
        backend_id: &str,
        path: &Path,
        cmd: Command,
        spawn_child: S,
    ) -> Result<Self, WaveError>
    where
        S: FnOnce(&mut Command) -> io::Result<Box<dyn ManagedChild>>,
    {
        Self::open_with_timeout_and_spawner(
            session_id,
            backend_id,
            path,
            cmd,
            RPC_TIMEOUT,
            spawn_child,
        )
    }

    #[cfg(test)]
    fn open_with_timeout(
        session_id: String,
        backend_id: &str,
        path: &Path,
        cmd: Command,
        rpc_timeout: Duration,
    ) -> Result<Self, WaveError> {
        Self::open_with_timeout_and_spawner(
            session_id,
            backend_id,
            path,
            cmd,
            rpc_timeout,
            |command| {
                command
                    .spawn()
                    .map(|child| Box::new(child) as Box<dyn ManagedChild>)
            },
        )
    }

    fn open_with_timeout_and_spawner<S>(
        session_id: String,
        backend_id: &str,
        path: &Path,
        mut cmd: Command,
        rpc_timeout: Duration,
        spawn_child: S,
    ) -> Result<Self, WaveError>
    where
        S: FnOnce(&mut Command) -> io::Result<Box<dyn ManagedChild>>,
    {
        let start = Instant::now();
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        let mut child = spawn_child(&mut cmd).map_err(|e| WaveError::ExternalBackend {
            backend: backend_id.to_string(),
            message: format!("failed to spawn external waveform backend: {e}"),
        })?;
        let (Some(child_stdin), Some(child_stdout)) = (child.take_stdin(), child.take_stdout())
        else {
            child.terminate_and_reap();
            return Err(WaveError::ExternalBackend {
                backend: backend_id.to_string(),
                message: "child stdio unavailable".to_string(),
            });
        };
        let (calls, pending) = mpsc::sync_channel::<RpcCall>(1);
        if let Err(err) = thread::Builder::new()
            .name("wave-backend-rpc".into())
            .spawn(move || {
                let mut stdin = BufWriter::new(child_stdin);
                let mut stdout = BufReader::new(child_stdout);
                for call in pending {
                    let result = exchange(&mut stdin, &mut stdout, &call);
                    if call.reply.send(result).is_err() {
                        break;
                    }
                }
            })
        {
            child.terminate_and_reap();
            return Err(WaveError::ExternalBackend {
                backend: backend_id.to_string(),
                message: format!("cannot start RPC worker: {err}"),
            });
        }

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
            calls: Some(calls),
            rpc_timeout,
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
        let (reply, response) = mpsc::sync_channel(1);
        let call = self.prepare_call(method, params, reply);
        let backend = self.backend_id.clone();
        let failure = |message| WaveError::ExternalBackend {
            backend: backend.clone(),
            message,
        };
        let calls = self
            .calls
            .as_ref()
            .ok_or_else(|| failure("external waveform backend is disconnected".into()))?;
        if let Err(error) = calls.try_send(call) {
            self.disconnect();
            return Err(failure(format!("send '{method}' failed: {error}")));
        }

        let problem = match response.recv_timeout(self.rpc_timeout) {
            Ok(Ok(value)) => return Ok(value),
            Ok(Err(RpcReplyError::Remote(message))) => {
                return Err(failure(format!("'{method}': {message}")));
            }
            Ok(Err(RpcReplyError::Protocol(message))) => format!("'{method}': {message}"),
            Err(RecvTimeoutError::Timeout) => {
                format!("'{method}' timed out after {:?}", self.rpc_timeout)
            }
            Err(RecvTimeoutError::Disconnected) => {
                format!("RPC worker disconnected during '{method}'")
            }
        };
        self.disconnect();
        Err(failure(problem))
    }

    fn disconnect(&mut self) {
        if self.calls.take().is_some() {
            self.child.terminate_and_reap();
        }
    }

    fn prepare_call(
        &mut self,
        method: &str,
        params: Value,
        reply: SyncSender<Result<Value, RpcReplyError>>,
    ) -> RpcCall {
        let id = self.next_id;
        self.next_id += 1;
        RpcCall {
            request: json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
            id,
            reply,
        }
    }
}

fn exchange(
    stdin: &mut impl std::io::Write,
    stdout: &mut impl std::io::BufRead,
    call: &RpcCall,
) -> Result<Value, RpcReplyError> {
    let protocol = RpcReplyError::Protocol;
    write_jsonrpc_frame(stdin, &call.request)
        .map_err(|err| protocol(format!("write failed: {err}")))?;
    loop {
        let response = read_jsonrpc_frame(stdout)
            .map_err(|err| protocol(format!("read response failed: {err}")))?
            .ok_or_else(|| protocol("EOF waiting for response".into()))?;
        if response.get("method").is_some()
            || response.get("id").and_then(Value::as_u64) != Some(call.id)
        {
            continue;
        }
        if response.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Err(protocol("response must specify jsonrpc 2.0".into()));
        }
        return match (response.get("result"), response.get("error")) {
            (Some(result), None) if result.is_object() => Ok(result.clone()),
            (None, Some(error)) => Err(error.get("message").and_then(Value::as_str).map_or_else(
                || protocol("invalid JSON-RPC error response".into()),
                |message| RpcReplyError::Remote(message.to_owned()),
            )),
            _ => Err(protocol(
                "response must contain either a result object or an error".into(),
            )),
        };
    }
}

fn terminate(child: &mut Child) {
    // Keep the group leader unreaped until after signaling its group, so the ID cannot be reused.
    signal_backend(child);
    if let Err(error) = child.wait() {
        eprintln!("could not reap waveform backend process: {error}");
    }
}

fn signal_backend(child: &mut Child) {
    #[cfg(unix)]
    {
        use rustix::io::Errno;
        use rustix::process::{Pid, Signal, kill_process_group};

        let pid = Pid::from_child(child);
        if !pid.is_init() {
            match kill_process_group(pid, Signal::KILL) {
                Ok(()) => return,
                Err(Errno::SRCH) => {}
                Err(error) => {
                    eprintln!("could not signal waveform backend process group {pid}: {error}")
                }
            }
        }
    }
    if let Err(error) = child.kill() {
        eprintln!("could not stop waveform backend process: {error}");
    }
}

#[cfg(target_os = "linux")]
fn child_has_exited(child: &Child) -> bool {
    use rustix::process::{Pid, WaitId, WaitIdOptions, waitid};

    // Observe leader exit without reaping it. Descendants may still hold its IPC pipes.
    waitid(
        WaitId::Pid(Pid::from_child(child)),
        WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT,
    )
    .is_ok_and(|status| status.is_some())
}

#[cfg(not(target_os = "linux"))]
fn child_has_exited(_: &Child) -> bool {
    false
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
        let raw_map = match serde_json::from_value::<ValueQueryResult>(res) {
            Ok(parsed) => parsed.values,
            Err(error) => {
                self.disconnect();
                return Err(WaveError::ExternalBackend {
                    backend: self.backend_id.clone(),
                    message: format!("invalid wave/queryValuesAtTime values: {error}"),
                });
            }
        };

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
        let Some(calls) = self.calls.take() else {
            return;
        };
        let (reply, _response) = mpsc::sync_channel(1);
        if calls
            .try_send(self.prepare_call("wave/close", json!({}), reply))
            .is_err()
        {
            self.child.terminate_and_reap();
            return;
        }
        drop(calls);
        let deadline = Instant::now() + Duration::from_millis(50);
        while Instant::now() < deadline && !self.child.has_exited() {
            thread::sleep(Duration::from_millis(5));
        }
        self.child.terminate_and_reap();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn stalled_handshake_times_out_and_reaps_child() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "exec sleep 60"]);
        let started = Instant::now();
        let result = SubprocessWaveBackend::open_with_timeout(
            "test".into(),
            "stalled",
            Path::new("sample.fsdb"),
            cmd,
            Duration::from_millis(50),
        );
        assert!(
            matches!(result, Err(WaveError::ExternalBackend { message, .. }) if message.contains("timed out"))
        );
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn timeout_protocol_errors_and_close_stop_backend_descendants() {
        for (reply, expected) in [
            ("", Some("timed out")),
            (r#"{"jsonrpc":"2.0","id":1}"#, Some("result object")),
            (r#"{"jsonrpc":"2.0","id":1,"result":{}}"#, None),
        ] {
            let dir = tempfile::tempdir().expect("tempdir");
            let pid_file = dir.path().join("descendant.pid");
            let mut cmd = Command::new("sh");
            cmd.args([
                "-c",
                r#"sleep 60 & echo $! > "$1"; if [ -n "$2" ]; then printf 'Content-Length: %s\r\n\r\n%s' "${#2}" "$2"; fi; if [ "$3" = 'wait' ]; then wait; fi"#,
                "wave-test",
            ])
            .arg(&pid_file)
            .arg(reply)
            .arg(if expected.is_some() { "wait" } else { "exit" });
            let result = SubprocessWaveBackend::open_with_timeout(
                "test".into(),
                "group",
                Path::new("sample.fsdb"),
                cmd,
                Duration::from_millis(250),
            );
            if let Some(expected) = expected {
                assert!(
                    matches!(result, Err(WaveError::ExternalBackend { message, .. }) if message.contains(expected))
                );
            } else {
                drop(result.expect("open before closing a backend that has exited"));
            }
            let pid = std::fs::read_to_string(&pid_file).expect("descendant pid");
            let stat = format!("/proc/{}/stat", pid.trim());
            let is_running = || {
                std::fs::read_to_string(&stat).is_ok_and(|line| {
                    line.rsplit_once(") ")
                        .is_some_and(|(_, state)| !state.starts_with(['Z', 'X']))
                })
            };
            let deadline = Instant::now() + Duration::from_secs(1);
            while is_running() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            if is_running() {
                Command::new("kill")
                    .args(["-KILL", pid.trim()])
                    .status()
                    .expect("clean up leaked test process");
                panic!(
                    "descendant still running after {}",
                    expected.unwrap_or("close")
                );
            }
        }
    }

    #[test]
    fn value_query_rejects_missing_values_but_accepts_explicit_empty_map() {
        for (payload, valid) in [
            ("{}", false),
            (r#"{"values":5}"#, false),
            (r#"{"values":{}}"#, true),
        ] {
            let mut cmd = Command::new("sh");
            cmd.args([
                "-c",
                r#"open='{"jsonrpc":"2.0","id":1,"result":{}}'; query="{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":$1}"; printf 'Content-Length: %s\r\n\r\n%s' "${#open}" "$open"; printf 'Content-Length: %s\r\n\r\n%s' "${#query}" "$query"; while IFS= read -r line; do :; done"#,
                "wave-test", payload,
            ]);
            let mut backend = SubprocessWaveBackend::open_with_timeout(
                "test".into(),
                "payload",
                Path::new("sample.fsdb"),
                cmd,
                Duration::from_secs(1),
            )
            .expect("open test backend");
            let result =
                backend.query_values_at_time(&["tb.signal".into()], 0, None, ValueFormat::Bin);
            if valid {
                assert!(result.expect("empty result map").is_empty());
            } else {
                assert!(
                    matches!(result, Err(WaveError::ExternalBackend { message, .. }) if message.contains("values")),
                    "invalid payload: {payload}"
                );
            }
        }
    }

    #[test]
    fn matching_reply_requires_one_result_or_error() {
        for rejected in [
            json!({"jsonrpc": "2.0", "id": 1}),
            json!({"jsonrpc": "2.0", "id": 1, "result": null}),
            json!({"jsonrpc": "2.0", "id": 1, "result": {}, "error": {"message": "ambiguous"}}),
        ] {
            let mut response = Vec::new();
            write_jsonrpc_frame(&mut response, &rejected).unwrap();
            let (reply, _rx) = mpsc::sync_channel(1);
            let call = RpcCall {
                request: json!({}),
                id: 1,
                reply,
            };
            let result = exchange(&mut Vec::new(), &mut response.as_slice(), &call);
            assert!(
                matches!(result, Err(RpcReplyError::Protocol(message)) if message.contains("result object or an error"))
            );
        }
    }
}
