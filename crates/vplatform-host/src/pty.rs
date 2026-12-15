//! `HostCleanEnv`-enforced POSIX PTY session manager for VPlatform's built-in terminal.
//!
//! - Strictly spawns shells under [`ExecEnvMode::HostClean`] so host native EDA binaries
//!   (`vcs`, `verdi`, `xrun`, `python3`, `git`, `svn`) never inherit VPlatform's private
//!   high-version `LD_LIBRARY_PATH` / `VP_RUNTIME_ROOT`.
//! - Streams raw PTY output over the dedicated zero-copy binary pipe (`fd 4`) AND emits
//!   `host/pty.output` / `host/pty.exit` notifications over control-plane JSON-RPC.
//! - Accepts keyboard input via `host/pty.write` OR inbound binary frames (`fd 3`).
//! - Cleans up entire PTY session process groups (`killpg`) on kill or host shutdown.
#![forbid(unsafe_code)]

use crate::env_isolation::HostEnvSnapshot;
use crate::processes::{Group, ProcessGroups};
use crate::streams::StreamIds;
use crate::supervisor::NotifySink;
use crate::sys_unix::{configure_pty_child_session, open_pty_pair, set_pty_winsize};
use crate::tasks::BinarySink;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use vp_protocol::{BinaryFrame, ExecEnvMode, FLAG_END_OF_STREAM};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PtySpawnRequest {
    #[serde(default)]
    pub pty_id: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    #[serde(default)]
    pub extra_env: BTreeMap<String, String>,
    #[serde(default)]
    pub stream_id: Option<u32>,
}

fn default_cols() -> u16 {
    80
}
fn default_rows() -> u16 {
    24
}

#[derive(Clone, Debug, Serialize)]
pub struct PtySessionInfo {
    pub pty_id: String,
    pub pid: u32,
    pub stream_id: u32,
    pub shell: String,
    pub cols: u16,
    pub rows: u16,
    pub env_mode: &'static str,
    pub output_channel: &'static str,
}

struct ActivePty {
    info: PtySessionInfo,
    master_writer: Arc<Mutex<File>>,
    group: Arc<Group>,
}

pub struct PtyManager {
    env_snap: HostEnvSnapshot,
    notify_sink: NotifySink,
    binary_sink: Option<BinarySink>,
    next_pty_seq: AtomicU64,
    next_stream_id: AtomicU32,
    sessions: Arc<Mutex<BTreeMap<String, ActivePty>>>,
    processes: Arc<ProcessGroups>,
    streams: Arc<StreamIds>,
}

impl PtyManager {
    #[must_use]
    pub fn new(
        env_snap: HostEnvSnapshot,
        notify_sink: NotifySink,
        binary_sink: Option<BinarySink>,
    ) -> Self {
        Self::with_resources(
            env_snap,
            notify_sink,
            binary_sink,
            Arc::default(),
            Arc::default(),
        )
    }

    pub(crate) fn with_resources(
        env_snap: HostEnvSnapshot,
        notify_sink: NotifySink,
        binary_sink: Option<BinarySink>,
        processes: Arc<ProcessGroups>,
        streams: Arc<StreamIds>,
    ) -> Self {
        Self {
            env_snap,
            notify_sink,
            binary_sink,
            next_pty_seq: AtomicU64::new(1),
            next_stream_id: AtomicU32::new(1000),
            sessions: Arc::new(Mutex::new(BTreeMap::new())),
            processes,
            streams,
        }
    }

    pub fn spawn(&self, req: PtySpawnRequest) -> Result<Value, (i32, String)> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let pty_id = match req.pty_id {
            Some(id) if sessions.contains_key(&id) => {
                return Err((-32602, format!("pty_id '{id}' is already active")));
            }
            Some(id) => id,
            None => loop {
                let id = format!("pty-{}", self.next_pty_seq.fetch_add(1, Ordering::Relaxed));
                if !sessions.contains_key(&id) {
                    break id;
                }
            },
        };
        let stream = self
            .streams
            .reserve(req.stream_id, &self.next_stream_id, 1000)?;
        let stream_id = stream.id;
        let cols = req.cols.max(10);
        let rows = req.rows.max(4);

        let shell = req
            .shell
            .filter(|s| !s.trim().is_empty())
            .or_else(|| std::env::var("SHELL").ok().filter(|s| !s.trim().is_empty()))
            .unwrap_or_else(|| "/bin/sh".to_string());

        let pair = open_pty_pair(cols, rows)
            .map_err(|e| (-32050, format!("failed to allocate POSIX PTY: {e}")))?;

        let master_reader = pair
            .master
            .try_clone()
            .map_err(|e| (-32050, format!("failed to clone PTY master fd: {e}")))?;
        let master_writer = Arc::new(Mutex::new(pair.master));

        let slave_in = pair
            .slave
            .try_clone()
            .map_err(|e| (-32050, format!("failed to dup PTY slave stdin: {e}")))?;
        let slave_out = pair
            .slave
            .try_clone()
            .map_err(|e| (-32050, format!("failed to dup PTY slave stdout: {e}")))?;
        let slave_err = pair.slave;

        // Mandatory HostCleanEnv: built-in terminal ALWAYS runs in purified host environment.
        let mut extra_env = req.extra_env;
        extra_env
            .entry("TERM".to_string())
            .or_insert_with(|| "xterm-256color".to_string());
        let mut cmd = self.env_snap.build_command(
            Path::new(&shell),
            &req.args,
            ExecEnvMode::HostClean,
            None,
            &extra_env,
        );
        if let Some(cwd) = &req.cwd
            && !cwd.trim().is_empty()
        {
            cmd.current_dir(cwd);
        }
        cmd.stdin(Stdio::from(slave_in));
        cmd.stdout(Stdio::from(slave_out));
        cmd.stderr(Stdio::from(slave_err));
        configure_pty_child_session(&mut cmd);

        let group = self
            .processes
            .spawn(&mut cmd, None)
            .map_err(|e| (-32051, format!("failed to spawn PTY shell '{shell}': {e}")))?;
        let pid = group.pid;

        let output_channel = if self.binary_sink.is_some() {
            "binary"
        } else {
            "jsonrpc"
        };
        let info = PtySessionInfo {
            pty_id: pty_id.clone(),
            pid,
            stream_id,
            shell: shell.clone(),
            cols,
            rows,
            env_mode: "host-clean",
            output_channel,
        };
        sessions.insert(
            pty_id.clone(),
            ActivePty {
                info: info.clone(),
                master_writer,
                group: Arc::clone(&group),
            },
        );
        drop(sessions);

        let sessions_ref = Arc::clone(&self.sessions);
        let pty_group = Arc::clone(&group);
        let processes = Arc::clone(&self.processes);
        let notify_sink = Arc::clone(&self.notify_sink);
        let binary_sink = self.binary_sink.clone();
        let pid_id = pty_id.clone();

        // Reader thread pumps raw PTY output to binary pipe (`fd 4`) + JSON-RPC notification.
        let reader_notify = Arc::clone(&notify_sink);
        let reader_binary = binary_sink.clone();
        let reader_pty_id = pty_id.clone();
        let reader_handle = thread::Builder::new()
            .name(format!("vp-pty-rx-{pty_id}"))
            .spawn(move || {
                let mut r = master_reader;
                let mut buf = [0u8; 8192];
                loop {
                    match r.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let chunk = buf[..n].to_vec();
                            if let Some(bs) = &reader_binary {
                                if let Ok(frame) = BinaryFrame::new(stream_id, 0, chunk) {
                                    bs(frame);
                                }
                            } else {
                                reader_notify(json!({
                                    "jsonrpc": "2.0",
                                    "method": "host/pty.output",
                                    "params": {
                                        "pty_id": reader_pty_id,
                                        "stream_id": stream_id,
                                        "data": String::from_utf8_lossy(&chunk),
                                    }
                                }));
                            }
                        }
                        Err(_) => break,
                    }
                }
            })
            .ok();

        // Reaper thread waits for shell exit, joins reader, emits EOS + `host/pty.exit`.
        let reaper = thread::Builder::new()
            .name(format!("vp-pty-wait-{pty_id}"))
            .spawn(move || {
                let status = loop {
                    let status = pty_group
                        .child
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .try_wait();
                    match status {
                        Ok(Some(status)) => break Some(status),
                        Ok(None) => thread::sleep(Duration::from_millis(20)),
                        Err(error) => {
                            eprintln!("failed to reap PTY {pid_id}: {error}");
                            break None;
                        }
                    }
                };
                pty_group.terminate(Duration::from_millis(50));
                processes.release(&pty_group);
                if let Some(h) = reader_handle {
                    let _ = h.join();
                }
                if let Some(bs) = &binary_sink
                    && let Ok(eos) = BinaryFrame::new(stream_id, FLAG_END_OF_STREAM, Vec::new())
                {
                    bs(eos);
                }
                let mut sessions = sessions_ref.lock().unwrap_or_else(|e| e.into_inner());
                notify_sink(json!({
                    "jsonrpc": "2.0",
                    "method": "host/pty.exit",
                    "params": {
                        "pty_id": pid_id,
                        "stream_id": stream_id,
                        "exit_code": status.and_then(|s| s.code()),
                    }
                }));
                if sessions
                    .get(&pid_id)
                    .is_some_and(|pty| Arc::ptr_eq(&pty.group, &pty_group))
                {
                    sessions.remove(&pid_id);
                }
                drop(stream);
            });
        if let Err(error) = reaper {
            group.terminate(Duration::ZERO);
            group.reap_until(Instant::now() + Duration::from_millis(100));
            self.processes.release(&group);
            self.sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&pty_id);
            return Err((-32050, format!("failed to start PTY monitor: {error}")));
        }

        serde_json::to_value(&info)
            .map_err(|e| (-32050, format!("failed to serialize PTY session info: {e}")))
    }

    pub fn write(&self, pty_id: &str, bytes: &[u8]) -> Result<usize, (i32, String)> {
        let writer = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(pty_id)
                .map(|s| Arc::clone(&s.master_writer))
                .ok_or_else(|| (-32052, format!("unknown PTY session '{pty_id}'")))?
        };
        write_pty(&writer, bytes)
            .map_err(|e| (-32053, format!("failed to write to PTY '{pty_id}': {e}")))?;
        Ok(bytes.len())
    }

    /// Routes inbound zero-copy binary frames (`fd 3`) directly into the matching PTY master.
    pub fn write_by_stream_id(&self, stream_id: u32, bytes: &[u8]) -> bool {
        let writer = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .find(|pty| pty.info.stream_id == stream_id)
            .map(|pty| Arc::clone(&pty.master_writer));
        writer.is_some_and(|writer| write_pty(&writer, bytes).is_ok())
    }

    pub fn resize(&self, pty_id: &str, cols: u16, rows: u16) -> Result<(), (i32, String)> {
        let writer = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let entry = guard
                .get_mut(pty_id)
                .ok_or_else(|| (-32052, format!("unknown PTY session '{pty_id}'")))?;
            entry.info.cols = cols.max(10);
            entry.info.rows = rows.max(4);
            Arc::clone(&entry.master_writer)
        };
        let f = writer.lock().unwrap_or_else(|e| e.into_inner());
        set_pty_winsize(&f, cols.max(10), rows.max(4))
            .map_err(|e| (-32054, format!("failed to resize PTY '{pty_id}': {e}")))
    }

    pub fn kill(&self, pty_id: &str) -> bool {
        let target = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(pty_id).map(|pty| Arc::clone(&pty.group))
        };
        if let Some(group) = target {
            group.terminate(Duration::from_millis(250));
            true
        } else {
            false
        }
    }

    #[must_use]
    pub fn list(&self) -> Vec<PtySessionInfo> {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.values().map(|s| s.info.clone()).collect()
    }

    pub fn shutdown_all(&self) {
        self.processes.shutdown();
    }
}

fn write_pty(writer: &Mutex<File>, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = writer.lock().unwrap_or_else(|e| e.into_inner());
    file.write_all(bytes).and_then(|()| file.flush())
}

impl Drop for PtyManager {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}
