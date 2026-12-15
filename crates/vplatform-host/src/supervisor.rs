//! Engine-neutral zero-port daemon supervisor for Unix sockets and stdio pipes.

use crate::daemon_rpc::Framing;
use crate::discovery::DiscoveredPlugin;
use crate::env_isolation::HostEnvSnapshot;
use crate::processes::{Group, ProcessGroups};
use crate::sys_unix::ensure_private_socket_dir;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};
use vp_protocol::{DaemonFramingKind, DaemonTransportKind, ExecEnvMode};

pub type NotifySink = Arc<dyn Fn(Value) + Send + Sync>;
type RpcResult<T> = Result<T, (i32, String)>;
type DaemonIo = (Box<dyn Read + Send>, Box<dyn Write + Send>);

const RESTART_LIMIT: u8 = 3;
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DaemonStatus {
    Stopped,
    Running,
    Degraded,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DaemonRestartPolicy {
    #[default]
    Never,
    OnCrash,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DynamicDaemonSpec {
    pub daemon_id: String,
    pub plugin_id: Option<String>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env_mode: ExecEnvMode,
    #[serde(default)]
    pub extra_env: BTreeMap<String, String>,
    #[serde(default)]
    pub transport: DaemonTransportKind,
    #[serde(default)]
    pub framing: DaemonFramingKind,
    #[serde(default)]
    pub restart_policy: DaemonRestartPolicy,
}

struct ManagedDaemon {
    group: Arc<Group>,
    generation: u64,
    socket_path: Option<PathBuf>,
    framing: Framing,
    writer: Mutex<BufWriter<Box<dyn Write + Send>>>,
    state: Mutex<RpcState>,
    next_request: AtomicU64,
    disconnected: AtomicBool,
}

struct RpcState {
    status: DaemonStatus,
    pending: BTreeMap<u64, mpsc::Sender<RpcResult<Value>>>,
}

/// Separate ordered submission from waiting for an optional long-running response.
pub(crate) struct PendingRequest {
    daemon: Arc<ManagedDaemon>,
    id: u64,
    rx: mpsc::Receiver<RpcResult<Value>>,
}

impl Drop for PendingRequest {
    fn drop(&mut self) {
        self.daemon
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending
            .remove(&self.id);
    }
}

impl PendingRequest {
    pub(crate) fn wait(self, method: &str, timeout_ms: u64) -> RpcResult<Value> {
        let closed = || (-32013, "daemon connection closed".to_string());
        if timeout_ms == 0 {
            return self.rx.recv().map_err(|_| closed())?;
        }
        self.rx
            .recv_timeout(Duration::from_millis(timeout_ms))
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => (
                    -32012,
                    format!("daemon request '{method}' timed out after {timeout_ms} ms"),
                ),
                mpsc::RecvTimeoutError::Disconnected => closed(),
            })?
    }
}

impl ManagedDaemon {
    fn status(&self) -> DaemonStatus {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).status
    }

    fn close(&self, status: DaemonStatus) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.status = status;
        for tx in std::mem::take(&mut state.pending).into_values() {
            // The caller may have already timed out.
            drop(tx.send(Err((-32013, "daemon connection closed".to_string()))));
        }
    }

    fn submit(self: &Arc<Self>, method: &str, params: Value) -> RpcResult<PendingRequest> {
        let id = self.next_request.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.status != DaemonStatus::Running || self.disconnected.load(Ordering::Acquire) {
                return Err((-32010, "daemon is not running".to_string()));
            }
            if state.pending.len() >= 64 {
                return Err((-32012, "Too many pending daemon requests".into()));
            }
            state.pending.insert(id, tx);
        }
        let payload = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let pending = PendingRequest {
            daemon: Arc::clone(self),
            id,
            rx,
        };
        self.write(&payload)?;
        Ok(pending)
    }

    fn notify(&self, method: &str, params: Value) -> RpcResult<()> {
        if self.status() != DaemonStatus::Running || self.disconnected.load(Ordering::Acquire) {
            return Err((-32010, "daemon is not running".to_string()));
        }
        self.write(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
    }

    fn write(&self, payload: &Value) -> RpcResult<()> {
        let mut writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        self.framing.write(&mut *writer, payload).map_err(|error| {
            if error.kind() != io::ErrorKind::InvalidInput {
                self.disconnected.store(true, Ordering::Release);
            }
            (-32011, format!("daemon write failed: {error}"))
        })
    }

    fn info(&self, daemon_id: &str) -> Value {
        json!({
            "daemon_id": daemon_id,
            "pid": self.group.pid,
            "generation": self.generation,
            "status": self.status(),
            "socket_path": self.socket_path,
        })
    }
}

struct DaemonSlot {
    spec: DynamicDaemonSpec,
    plugin_root: Option<PathBuf>,
    framing: Framing,
    state: Mutex<SlotState>,
}

#[derive(Default)]
struct SlotState {
    current: Option<Arc<ManagedDaemon>>,
    restart_count: u8,
    stopped: bool,
}

struct SupervisorState {
    env_snap: HostEnvSnapshot,
    notify_sink: NotifySink,
    processes: Arc<ProcessGroups>,
    slots: Mutex<BTreeMap<String, Arc<DaemonSlot>>>,
}

pub struct DaemonSupervisor(Arc<SupervisorState>);

impl DaemonSupervisor {
    #[must_use]
    pub fn new(env_snap: HostEnvSnapshot, notify_sink: NotifySink) -> Self {
        Self::with_processes(env_snap, notify_sink, Arc::default())
    }

    pub(crate) fn with_processes(
        env_snap: HostEnvSnapshot,
        notify_sink: NotifySink,
        processes: Arc<ProcessGroups>,
    ) -> Self {
        Self(Arc::new(SupervisorState {
            env_snap,
            notify_sink,
            processes,
            slots: Mutex::default(),
        }))
    }

    pub fn ensure_started(
        &self,
        spec: &DynamicDaemonSpec,
        plugins: &[DiscoveredPlugin],
    ) -> RpcResult<Value> {
        let framing = match spec.framing {
            DaemonFramingKind::JsonrpcContentLength => Framing::ContentLength,
            DaemonFramingKind::Ndjson => Framing::Ndjson,
            DaemonFramingKind::RawBinary => {
                return Err((
                    -32602,
                    "raw-binary framing is unsupported for daemon JSON-RPC".to_string(),
                ));
            }
        };
        let slot = Arc::clone(
            self.0
                .slots
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entry(spec.daemon_id.clone())
                .or_insert_with(|| {
                    Arc::new(DaemonSlot {
                        spec: spec.clone(),
                        plugin_root: plugins
                            .iter()
                            .find(|p| Some(p.id.as_str()) == spec.plugin_id.as_deref())
                            .map(|p| p.root_dir.clone()),
                        framing,
                        state: Mutex::default(),
                    })
                }),
        );
        let mut state = slot.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.stopped {
            return Err((-32010, "daemon was stopped".to_string()));
        }
        if let Some(existing) = &state.current
            && existing.status() == DaemonStatus::Running
        {
            return Ok(existing.info(&spec.daemon_id));
        }
        if state.restart_count >= RESTART_LIMIT {
            return Err((
                -32010,
                format!(
                    "daemon '{}' exhausted its restart budget; stop it before starting again",
                    spec.daemon_id
                ),
            ));
        }
        let daemon = self.0.launch(&slot).inspect_err(|_| {
            if state.current.is_none() {
                state.stopped = true;
                self.0
                    .slots
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&spec.daemon_id);
            }
        })?;
        let info = daemon.info(&spec.daemon_id);
        state.current = Some(daemon);
        Ok(info)
    }

    pub fn request(
        &self,
        daemon_id: &str,
        generation: Option<u64>,
        method: &str,
        params: Value,
    ) -> RpcResult<Value> {
        self.submit(daemon_id, generation, method, params)?
            .wait(method, 30_000)
    }

    pub(crate) fn submit(
        &self,
        daemon_id: &str,
        generation: Option<u64>,
        method: &str,
        params: Value,
    ) -> RpcResult<PendingRequest> {
        self.daemon(daemon_id, generation)?.submit(method, params)
    }

    pub fn notify(
        &self,
        daemon_id: &str,
        generation: Option<u64>,
        method: &str,
        params: Value,
    ) -> RpcResult<()> {
        self.daemon(daemon_id, generation)?.notify(method, params)
    }

    pub fn status(&self, daemon_id: &str) -> DaemonStatus {
        self.daemon(daemon_id, None)
            .map_or(DaemonStatus::Stopped, |d| d.status())
    }

    pub fn stop(&self, daemon_id: &str, generation: Option<u64>) -> bool {
        let Some(slot) = self.slot(daemon_id) else {
            return false;
        };
        let mut state = slot.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.stopped
            || generation.is_some_and(|expected| {
                !state
                    .current
                    .as_ref()
                    .is_some_and(|d| d.generation == expected)
            })
        {
            return false;
        }
        state.stopped = true;
        if let Some(daemon) = state.current.take() {
            daemon.close(DaemonStatus::Stopped);
            self.0.cleanup(&daemon.group);
            self.0
                .emit_status(daemon_id, daemon.generation, DaemonStatus::Stopped);
        }
        self.0
            .slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(daemon_id);
        true
    }

    pub fn shutdown_all(&self) {
        self.0.processes.shutdown();
    }

    fn slot(&self, id: &str) -> Option<Arc<DaemonSlot>> {
        self.0
            .slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
    }

    fn daemon(&self, id: &str, generation: Option<u64>) -> RpcResult<Arc<ManagedDaemon>> {
        let daemon = self
            .slot(id)
            .and_then(|slot| {
                slot.state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .current
                    .clone()
            })
            .ok_or_else(|| (-32004, format!("unknown daemon '{id}'")))?;
        if generation.is_some_and(|expected| daemon.generation != expected) {
            return Err((-32015, format!("daemon '{id}' generation changed")));
        }
        Ok(daemon)
    }
}

impl Drop for DaemonSupervisor {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

impl SupervisorState {
    fn launch(self: &Arc<Self>, slot: &Arc<DaemonSlot>) -> RpcResult<Arc<ManagedDaemon>> {
        let spec = &slot.spec;
        let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
        let socket_path = match spec.transport {
            DaemonTransportKind::Stdio => None,
            DaemonTransportKind::UnixSocket => {
                let dir = ensure_private_socket_dir().map_err(|e| {
                    (
                        -32000,
                        format!("failed to prepare daemon socket directory: {e}"),
                    )
                })?;
                Some(dir.join(format!("host-{}-{generation}.sock", std::process::id())))
            }
        };
        let args = match &socket_path {
            Some(path) => spec
                .args
                .iter()
                .map(|arg| arg.replace("${VP_SOCKET}", &path.to_string_lossy()))
                .collect(),
            None => spec.args.clone(),
        };
        let program = resolve_command(&spec.command, slot.plugin_root.as_deref());
        let cwd = spec
            .cwd
            .as_deref()
            .map(Path::new)
            .or(slot.plugin_root.as_deref());
        let lib_dir = slot
            .plugin_root
            .as_deref()
            .map(|root| root.join("lib"))
            .filter(|dir| dir.is_dir());
        let mut cmd = self.env_snap.build_command_in(
            &program,
            &args,
            spec.env_mode,
            lib_dir.as_deref(),
            &spec.extra_env,
            cwd,
        );
        let stdio = socket_path.is_none();
        cmd.process_group(0)
            .stderr(Stdio::piped())
            .stdin(if stdio { Stdio::piped() } else { Stdio::null() })
            .stdout(if stdio { Stdio::piped() } else { Stdio::null() });
        let group = self
            .processes
            .spawn(&mut cmd, socket_path.clone())
            .map_err(|e| {
                (
                    -32002,
                    format!(
                        "failed to spawn daemon '{}' ({}): {e}",
                        spec.daemon_id,
                        program.display()
                    ),
                )
            })?;
        let result = self.connect_and_monitor(slot, &group, generation, socket_path);
        if result.is_err() {
            self.cleanup(&group);
        }
        result
    }

    fn connect_and_monitor(
        self: &Arc<Self>,
        slot: &Arc<DaemonSlot>,
        group: &Arc<Group>,
        generation: u64,
        socket_path: Option<PathBuf>,
    ) -> RpcResult<Arc<ManagedDaemon>> {
        // Drain before connecting. A daemon may fill its stderr pipe before binding its socket.
        let stderr = group
            .child
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .stderr
            .take();
        if let Some(stderr) = stderr {
            let notify = Arc::clone(&self.notify_sink);
            let id = slot.spec.daemon_id.clone();
            thread::Builder::new()
                .name("vp-daemon-stderr".into())
                .spawn(move || forward_stderr(stderr, &id, generation, &notify))
                .map_err(thread_error)?;
        }
        let (reader, writer) = self.connect(group, socket_path.as_deref()).map_err(|e| {
            (
                -32003,
                format!("failed to connect to daemon '{}': {e}", slot.spec.daemon_id),
            )
        })?;
        let daemon = Arc::new(ManagedDaemon {
            group: Arc::clone(group),
            generation,
            socket_path,
            framing: slot.framing,
            writer: Mutex::new(BufWriter::new(writer)),
            state: Mutex::new(RpcState {
                status: DaemonStatus::Running,
                pending: BTreeMap::new(),
            }),
            next_request: AtomicU64::new(1),
            disconnected: AtomicBool::new(false),
        });
        let reader_daemon = Arc::clone(&daemon);
        let reader_notify = Arc::clone(&self.notify_sink);
        let daemon_id = slot.spec.daemon_id.clone();
        thread::Builder::new()
            .name("vp-daemon-rx".to_string())
            .spawn(move || {
                read_daemon(&reader_daemon, &daemon_id, reader, &reader_notify);
            })
            .map_err(thread_error)?;
        let monitor_daemon = Arc::clone(&daemon);
        let supervisor = Arc::downgrade(self);
        let slot = Arc::downgrade(slot);
        thread::Builder::new()
            .name("vp-daemon-wait".to_string())
            .spawn(move || {
                while let Some(supervisor) = supervisor.upgrade() {
                    if supervisor.processes.is_closed() {
                        monitor_daemon.close(DaemonStatus::Stopped);
                        return;
                    }
                    if monitor_daemon.status() == DaemonStatus::Stopped {
                        return;
                    }
                    let disconnected = monitor_daemon.disconnected.load(Ordering::Acquire);
                    if disconnected {
                        thread::sleep(Duration::from_millis(40));
                    }
                    let status = monitor_daemon
                        .group
                        .child
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .try_wait();
                    let crashed = match status {
                        Ok(Some(status)) => !status.success(),
                        Ok(None) if !disconnected => {
                            thread::sleep(Duration::from_millis(20));
                            continue;
                        }
                        Ok(None) | Err(_) => true,
                    };
                    if let Some(slot) = slot.upgrade() {
                        supervisor.on_exit(&slot, &monitor_daemon, crashed);
                    }
                    return;
                }
            })
            .map_err(thread_error)?;
        Ok(daemon)
    }

    fn connect(&self, group: &Group, socket: Option<&Path>) -> io::Result<DaemonIo> {
        let Some(path) = socket else {
            let mut child = group.child.lock().unwrap_or_else(|e| e.into_inner());
            let input = child
                .stdin
                .take()
                .ok_or_else(|| io::Error::other("missing child stdin"))?;
            let output = child
                .stdout
                .take()
                .ok_or_else(|| io::Error::other("missing child stdout"))?;
            return Ok((Box::new(output), Box::new(input)));
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        while !self.processes.is_closed() && Instant::now() < deadline {
            if let Ok(stream) = UnixStream::connect(path) {
                stream.set_write_timeout(Some(Duration::from_secs(5)))?;
                return Ok((Box::new(stream.try_clone()?), Box::new(stream)));
            }
            if let Some(status) = group
                .child
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .try_wait()?
            {
                return Err(io::Error::other(format!(
                    "daemon exited before binding its socket ({status})"
                )));
            }
            thread::sleep(Duration::from_millis(15));
        }
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "daemon socket never became ready",
        ))
    }

    fn on_exit(
        self: &Arc<Self>,
        slot: &Arc<DaemonSlot>,
        daemon: &Arc<ManagedDaemon>,
        crashed: bool,
    ) {
        let mut state = slot.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.stopped
            || !state
                .current
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, daemon))
        {
            return;
        }
        daemon.close(DaemonStatus::Degraded);
        self.cleanup(&daemon.group);
        let id = &slot.spec.daemon_id;
        self.emit_status(id, daemon.generation, DaemonStatus::Degraded);
        if crashed && matches!(slot.spec.restart_policy, DaemonRestartPolicy::OnCrash) {
            while state.restart_count < RESTART_LIMIT && !self.processes.is_closed() {
                state.restart_count += 1;
                thread::sleep(Duration::from_millis(100 * u64::from(state.restart_count)));
                match self.launch(slot) {
                    Ok(next) => {
                        let generation = next.generation;
                        state.current = Some(next);
                        self.emit_status(id, generation, DaemonStatus::Running);
                        return;
                    }
                    Err((_, error)) => eprintln!("daemon '{id}' restart failed: {error}"),
                }
            }
        }
    }

    fn cleanup(&self, group: &Group) {
        group.terminate(Duration::from_millis(150));
        group.reap_until(Instant::now() + Duration::from_millis(80));
        self.processes.release(group);
    }

    fn emit_status(&self, daemon_id: &str, generation: u64, status: DaemonStatus) {
        (self.notify_sink)(json!({
            "jsonrpc": "2.0",
            "method": "host/daemon.statusChanged",
            "params": { "daemon_id": daemon_id, "generation": generation, "status": status },
        }));
    }
}

fn forward_stderr(stderr: impl Read, id: &str, generation: u64, notify: &NotifySink) {
    let mut reader = BufReader::new(stderr);
    let mut line = Vec::new();
    let mut window = Instant::now();
    let mut sent = 0;
    let emit = |text: &str| {
        notify(json!({
            "jsonrpc": "2.0", "method": "host/daemon.stderr",
            "params": { "daemon_id": id, "generation": generation, "text": text }
        }));
    };
    loop {
        line.clear();
        match reader.by_ref().take(4096).read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let truncated = line.len() == 4096 && !line.ends_with(b"\n");
        if truncated && reader.skip_until(b'\n').is_err() {
            break;
        }
        if window.elapsed() >= Duration::from_secs(1) {
            window = Instant::now();
            sent = 0;
        }
        // Keep draining noisy processes without flooding the control channel.
        if sent >= 50 {
            if sent == 50 {
                emit("Warning: daemon stderr rate limited (50 lines/s)");
                sent += 1;
            }
            continue;
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        sent += 1;
        let upper = text.to_ascii_uppercase();
        let sensitive_field = text.match_indices(['=', ':']).any(|(i, _)| {
            let name = text[..i].trim_end_matches([' ', '\t', '"', '\'']);
            let field = name
                .rsplit([' ', '\t', '"', '\'', ','])
                .next()
                .unwrap_or("");
            vp_workspace::is_secret_name(field)
        });
        if sensitive_field
            || upper.contains("AUTHORIZATION")
            || upper.contains("BEARER ")
            || upper.contains("LICENSE_FILE")
        {
            emit("Sensitive daemon output <masked>");
        } else if truncated {
            emit(&format!("{text} …"));
        } else {
            emit(text);
        }
    }
}

fn thread_error(error: io::Error) -> (i32, String) {
    (-32003, format!("failed to start daemon monitor: {error}"))
}

fn resolve_command(command: &str, plugin_root: Option<&Path>) -> PathBuf {
    if let Some(bare) = command.strip_prefix("PATH:") {
        return PathBuf::from(bare);
    }
    let program = Path::new(command);
    if let Some(root) = plugin_root {
        let candidate = root.join(program);
        if candidate.is_file() {
            return candidate;
        }
    }
    program.to_path_buf()
}

fn read_daemon(
    daemon: &ManagedDaemon,
    daemon_id: &str,
    reader: Box<dyn Read + Send>,
    notify: &NotifySink,
) {
    let mut reader = BufReader::new(reader);
    while let Ok(Some(message)) = daemon.framing.read(&mut reader) {
        if daemon.status() != DaemonStatus::Running {
            return;
        }
        if let Some(id) = message.get("id").and_then(Value::as_u64)
            && message.get("method").is_none()
        {
            let sender = daemon
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .pending
                .remove(&id);
            if let Some(sender) = sender {
                let result = match message.get("error") {
                    Some(error) => Err((
                        error
                            .get("code")
                            .and_then(Value::as_i64)
                            .and_then(|code| i32::try_from(code).ok())
                            .unwrap_or(-32000),
                        error
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("daemon error")
                            .to_string(),
                    )),
                    None => message
                        .get("result")
                        .cloned()
                        .ok_or_else(|| (-32013, "daemon response is missing result".to_string())),
                };
                // The caller may have timed out after the response was removed from the pending map.
                drop(sender.send(result));
            }
        } else if let Some(method) = message.get("method").and_then(Value::as_str) {
            notify(json!({
                "jsonrpc": "2.0",
                "method": "host/daemon.notification",
                "params": { "daemon_id": daemon_id, "generation": daemon.generation, "method": method, "params": message.get("params") },
            }));
        }
    }
    daemon.disconnected.store(true, Ordering::Release);
}
