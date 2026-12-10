//! Engine-neutral Unix Domain Socket & stdio multiplexed daemon supervisor.
//!
//! Guarantees:
//! - 0 TCP ports opened (only `0700` user-private Unix sockets or anonymous stdio pipes).
//! - Isolated child process groups (`process_group(0)`) cleaned up via `killpg`.
//! - Single persistent multiplexed connection per daemon forwarding both responses and
//!   server-pushed notifications without panicking on `EPIPE` or child crashes.

use crate::discovery::DiscoveredPlugin;
use crate::env_isolation::HostEnvSnapshot;
use crate::sys_unix::{ensure_private_socket_dir, terminate_process_group};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};
use vp_protocol::{
    DaemonFramingKind, DaemonTransportKind, ExecEnvMode, read_jsonrpc_frame, write_jsonrpc_frame,
};

/// Callback type for forwarding outbound JSON-RPC notifications from managed daemons.
pub type NotifySink = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DaemonStatus {
    Stopped,
    Running,
    Degraded,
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
}

type PendingResponse = Result<Value, (i32, String)>;
type PendingMap = Arc<Mutex<BTreeMap<u64, mpsc::Sender<PendingResponse>>>>;

struct ManagedDaemon {
    daemon_id: String,
    pid: u32,
    child: Mutex<Child>,
    writer: Mutex<BufWriter<Box<dyn Write + Send>>>,
    pending: PendingMap,
    next_id: AtomicU64,
    status: Arc<Mutex<DaemonStatus>>,
    stopping: Arc<AtomicBool>,
    socket_path: Option<PathBuf>,
}

impl ManagedDaemon {
    fn status(&self) -> DaemonStatus {
        *self.status.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn mark_degraded(&self) {
        if let Ok(mut s) = self.status.lock()
            && !self.stopping.load(Ordering::SeqCst)
        {
            *s = DaemonStatus::Degraded;
        }
    }

    fn send_request(&self, method: &str, params: Value, timeout: Duration) -> PendingResponse {
        if self.status() != DaemonStatus::Running {
            return Err((
                -32010,
                format!("daemon '{}' is not running", self.daemon_id),
            ));
        }
        let req_id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(req_id, tx);
        }

        let payload = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params,
        });

        let write_res = {
            let mut w = self.writer.lock().unwrap_or_else(|e| e.into_inner());
            write_jsonrpc_frame(&mut *w, &payload)
        };
        if let Err(err) = write_res {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&req_id);
            self.mark_degraded();
            return Err((
                -32011,
                format!("daemon '{}' write error: {err}", self.daemon_id),
            ));
        }

        match rx.recv_timeout(timeout) {
            Ok(res) => res,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&req_id);
                Err((
                    -32012,
                    format!("daemon '{}' request '{}' timed out", self.daemon_id, method),
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                self.mark_degraded();
                Err((-32013, format!("daemon '{}' disconnected", self.daemon_id)))
            }
        }
    }

    fn send_notify(&self, method: &str, params: Value) -> Result<(), (i32, String)> {
        if self.status() != DaemonStatus::Running {
            return Err((
                -32010,
                format!("daemon '{}' is not running", self.daemon_id),
            ));
        }
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let mut w = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(err) = write_jsonrpc_frame(&mut *w, &payload) {
            self.mark_degraded();
            return Err((
                -32011,
                format!("daemon '{}' notify write error: {err}", self.daemon_id),
            ));
        }
        Ok(())
    }

    fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        if let Ok(mut s) = self.status.lock() {
            *s = DaemonStatus::Stopped;
        }
        terminate_process_group(self.pid, Duration::from_millis(400));
        if let Ok(mut child) = self.child.lock() {
            let _ = child.wait();
        }
        if let Some(sock) = &self.socket_path {
            let _ = fs::remove_file(sock);
        }
        if let Ok(mut pending) = self.pending.lock() {
            for (_, tx) in pending.drain_filter_compat() {
                let _ = tx.send(Err((-32014, "daemon stopped".to_string())));
            }
        }
    }
}

trait DrainAll<K, V> {
    fn drain_filter_compat(&mut self) -> Vec<(K, V)>;
}

impl<K: Ord, V> DrainAll<K, V> for BTreeMap<K, V> {
    fn drain_filter_compat(&mut self) -> Vec<(K, V)> {
        let taken = std::mem::take(self);
        taken.into_iter().collect()
    }
}

/// Supervises plugin-declared and dynamically registered zero-port daemons.
pub struct DaemonSupervisor {
    env_snap: HostEnvSnapshot,
    notify_sink: NotifySink,
    daemons: Mutex<BTreeMap<String, Arc<ManagedDaemon>>>,
}

impl DaemonSupervisor {
    #[must_use]
    pub fn new(env_snap: HostEnvSnapshot, notify_sink: NotifySink) -> Self {
        Self {
            env_snap,
            notify_sink,
            daemons: Mutex::new(BTreeMap::new()),
        }
    }

    /// Starts a daemon by looking up `<plugin_id>:<daemon_id>` in discovered manifests or using an explicit spec.
    pub fn ensure_started(
        &self,
        spec: &DynamicDaemonSpec,
        plugins: &[DiscoveredPlugin],
    ) -> Result<Value, (i32, String)> {
        {
            let guard = self.daemons.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get(&spec.daemon_id)
                && existing.status() == DaemonStatus::Running
            {
                return Ok(json!({
                    "daemon_id": existing.daemon_id,
                    "pid": existing.pid,
                    "status": existing.status(),
                    "socket_path": existing.socket_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
                }));
            }
        }

        let plugin_root = spec.plugin_id.as_deref().and_then(|pid| {
            plugins
                .iter()
                .find(|p| p.id == pid)
                .map(|p| p.root_dir.clone())
        });

        let program_path = resolve_daemon_command(&spec.command, plugin_root.as_deref());
        let extra_lib_dir = plugin_root
            .as_deref()
            .map(|r| r.join("lib"))
            .filter(|d| d.is_dir());

        let (socket_path, resolved_args) = match spec.transport {
            DaemonTransportKind::UnixSocket => {
                let sock_dir = ensure_private_socket_dir()
                    .map_err(|e| (-32000, format!("failed to prepare 0700 socket dir: {e}")))?;
                let safe_name: String = spec
                    .daemon_id
                    .chars()
                    .map(|c| {
                        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                            c
                        } else {
                            '_'
                        }
                    })
                    .collect();
                let sock = sock_dir.join(format!("{safe_name}-{}.sock", std::process::id()));
                if sock.exists() {
                    let _ = fs::remove_file(&sock);
                }
                let sock_str = sock.to_string_lossy().into_owned();
                let args: Vec<String> = spec
                    .args
                    .iter()
                    .map(|a| a.replace("${VP_SOCKET}", &sock_str))
                    .collect();
                (Some(sock), args)
            }
            DaemonTransportKind::Stdio => (None, spec.args.clone()),
        };

        let mut cmd = self.env_snap.build_command(
            &program_path,
            &resolved_args,
            spec.env_mode,
            extra_lib_dir.as_deref(),
            &spec.extra_env,
        );
        if let Some(cwd) = &spec.cwd {
            cmd.current_dir(cwd);
        } else if let Some(root) = &plugin_root {
            cmd.current_dir(root);
        }
        cmd.process_group(0);
        cmd.stderr(Stdio::inherit());

        match spec.transport {
            DaemonTransportKind::UnixSocket => {
                cmd.stdin(Stdio::null());
                cmd.stdout(Stdio::null());
            }
            DaemonTransportKind::Stdio => {
                cmd.stdin(Stdio::piped());
                cmd.stdout(Stdio::piped());
            }
        }

        let mut child = cmd.spawn().map_err(|e| {
            (
                -32002,
                format!(
                    "failed to spawn daemon '{}' ({}): {e}",
                    spec.daemon_id,
                    program_path.display()
                ),
            )
        })?;
        let pid = child.id();

        let (reader_box, writer_box): (Box<dyn Read + Send>, Box<dyn Write + Send>) =
            match spec.transport {
                DaemonTransportKind::UnixSocket => {
                    let sock = socket_path.as_ref().expect("socket path set");
                    let stream = wait_for_unix_socket(sock, &mut child, Duration::from_secs(5))
                        .map_err(|e| {
                            terminate_process_group(pid, Duration::from_millis(200));
                            let _ = child.wait();
                            let _ = fs::remove_file(sock);
                            (
                                -32003,
                                format!("daemon '{}' socket connect failed: {e}", spec.daemon_id),
                            )
                        })?;
                    let reader_stream = stream.try_clone().map_err(|e| {
                        terminate_process_group(pid, Duration::from_millis(200));
                        let _ = child.wait();
                        let _ = fs::remove_file(sock);
                        (-32003, format!("failed to clone unix stream: {e}"))
                    })?;
                    (Box::new(reader_stream), Box::new(stream))
                }
                DaemonTransportKind::Stdio => {
                    let child_in = child
                        .stdin
                        .take()
                        .ok_or_else(|| (-32003, "missing child stdin".to_string()))?;
                    let child_out = child
                        .stdout
                        .take()
                        .ok_or_else(|| (-32003, "missing child stdout".to_string()))?;
                    (Box::new(child_out), Box::new(child_in))
                }
            };

        let pending: PendingMap = Arc::new(Mutex::new(BTreeMap::new()));
        let status = Arc::new(Mutex::new(DaemonStatus::Running));
        let stopping = Arc::new(AtomicBool::new(false));

        spawn_reader_thread(
            spec.daemon_id.clone(),
            reader_box,
            Arc::clone(&pending),
            Arc::clone(&status),
            Arc::clone(&stopping),
            Arc::clone(&self.notify_sink),
        );

        let managed = Arc::new(ManagedDaemon {
            daemon_id: spec.daemon_id.clone(),
            pid,
            child: Mutex::new(child),
            writer: Mutex::new(BufWriter::new(writer_box)),
            pending,
            next_id: AtomicU64::new(1),
            status,
            stopping,
            socket_path: socket_path.clone(),
        });

        {
            let mut guard = self.daemons.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(old) = guard.insert(spec.daemon_id.clone(), Arc::clone(&managed)) {
                old.stop();
            }
        }

        Ok(json!({
            "daemon_id": spec.daemon_id,
            "pid": pid,
            "status": DaemonStatus::Running,
            "socket_path": socket_path.map(|p| p.to_string_lossy().into_owned()),
        }))
    }

    pub fn request(&self, daemon_id: &str, method: &str, params: Value) -> PendingResponse {
        let daemon = {
            let guard = self.daemons.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(daemon_id).cloned()
        }
        .ok_or_else(|| (-32004, format!("unknown daemon '{daemon_id}'")))?;
        daemon.send_request(method, params, Duration::from_secs(30))
    }

    pub fn notify(
        &self,
        daemon_id: &str,
        method: &str,
        params: Value,
    ) -> Result<(), (i32, String)> {
        let daemon = {
            let guard = self.daemons.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(daemon_id).cloned()
        }
        .ok_or_else(|| (-32004, format!("unknown daemon '{daemon_id}'")))?;
        daemon.send_notify(method, params)
    }

    #[must_use]
    pub fn status(&self, daemon_id: &str) -> DaemonStatus {
        let guard = self.daemons.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(daemon_id)
            .map_or(DaemonStatus::Stopped, |d| d.status())
    }

    pub fn stop(&self, daemon_id: &str) -> bool {
        let removed = {
            let mut guard = self.daemons.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(daemon_id)
        };
        if let Some(d) = removed {
            d.stop();
            true
        } else {
            false
        }
    }

    /// Cascade-terminates every supervised daemon and cleans up all socket files.
    pub fn shutdown_all(&self) {
        let all: Vec<Arc<ManagedDaemon>> = {
            let mut guard = self.daemons.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .drain_filter_compat()
                .into_iter()
                .map(|(_, v)| v)
                .collect()
        };
        for d in all {
            d.stop();
        }
    }
}

impl Drop for DaemonSupervisor {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

fn resolve_daemon_command(command: &str, plugin_root: Option<&Path>) -> PathBuf {
    if let Some(bare) = command.strip_prefix("PATH:") {
        return PathBuf::from(bare);
    }
    let p = Path::new(command);
    if p.is_absolute() {
        return p.to_path_buf();
    }
    if let Some(root) = plugin_root {
        let candidate = root.join(p);
        if candidate.exists() {
            return candidate;
        }
    }
    p.to_path_buf()
}

fn wait_for_unix_socket(
    sock_path: &Path,
    child: &mut Child,
    timeout: Duration,
) -> io::Result<UnixStream> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(stream) = UnixStream::connect(sock_path) {
            return Ok(stream);
        }
        if let Some(exit) = child.try_wait()? {
            return Err(io::Error::other(format!(
                "daemon exited before binding socket (status: {exit})"
            )));
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("timed out waiting for socket {}", sock_path.display()),
            ));
        }
        thread::sleep(Duration::from_millis(15));
    }
}

fn spawn_reader_thread(
    daemon_id: String,
    reader: Box<dyn Read + Send>,
    pending: PendingMap,
    status: Arc<Mutex<DaemonStatus>>,
    stopping: Arc<AtomicBool>,
    notify_sink: NotifySink,
) {
    let _ = thread::Builder::new()
        .name(format!("vp-daemon-rx-{daemon_id}"))
        .spawn(move || {
            let mut buf_reader = BufReader::new(reader);
            while let Ok(Some(msg)) = read_jsonrpc_frame(&mut buf_reader) {
                if let Some(id_val) = msg.get("id").and_then(Value::as_u64)
                    && msg.get("method").is_none()
                {
                    let waiter = {
                        let mut guard = pending.lock().unwrap_or_else(|e| e.into_inner());
                        guard.remove(&id_val)
                    };
                    if let Some(tx) = waiter {
                        if let Some(err) = msg.get("error") {
                            let code =
                                err.get("code").and_then(Value::as_i64).unwrap_or(-32000) as i32;
                            let text = err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("daemon error")
                                .to_string();
                            let _ = tx.send(Err((code, text)));
                        } else {
                            let res = msg.get("result").cloned().unwrap_or(Value::Null);
                            let _ = tx.send(Ok(res));
                        }
                    }
                } else if let Some(method) = msg.get("method").and_then(Value::as_str) {
                    let params = msg.get("params").cloned().unwrap_or(Value::Null);
                    (notify_sink)(json!({
                        "jsonrpc": "2.0",
                        "method": "host/daemon.notification",
                        "params": {
                            "daemon_id": daemon_id,
                            "method": method,
                            "params": params,
                        }
                    }));
                }
            }

            if !stopping.load(Ordering::SeqCst) {
                if let Ok(mut s) = status.lock() {
                    *s = DaemonStatus::Degraded;
                }
                (notify_sink)(json!({
                    "jsonrpc": "2.0",
                    "method": "host/daemon.statusChanged",
                    "params": {
                        "daemon_id": daemon_id,
                        "status": DaemonStatus::Degraded,
                    }
                }));
            }
            if let Ok(mut guard) = pending.lock() {
                for (_, tx) in guard.drain_filter_compat() {
                    let _ = tx.send(Err((-32013, "daemon closed connection".to_string())));
                }
            }
        });
}
