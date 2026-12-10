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
use crate::supervisor::NotifySink;
use crate::sys_unix::{
    configure_pty_child_session, open_pty_pair, set_pty_winsize, terminate_process_group,
};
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
use std::time::Duration;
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
}

pub struct PtyManager {
    env_snap: HostEnvSnapshot,
    notify_sink: NotifySink,
    binary_sink: Option<BinarySink>,
    next_pty_seq: AtomicU64,
    next_stream_id: AtomicU32,
    sessions: Arc<Mutex<BTreeMap<String, ActivePty>>>,
    stream_to_pty: Arc<Mutex<BTreeMap<u32, String>>>,
}

impl PtyManager {
    #[must_use]
    pub fn new(
        env_snap: HostEnvSnapshot,
        notify_sink: NotifySink,
        binary_sink: Option<BinarySink>,
    ) -> Self {
        Self {
            env_snap,
            notify_sink,
            binary_sink,
            next_pty_seq: AtomicU64::new(1),
            next_stream_id: AtomicU32::new(1000),
            sessions: Arc::new(Mutex::new(BTreeMap::new())),
            stream_to_pty: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    pub fn spawn(&self, req: PtySpawnRequest) -> Result<Value, (i32, String)> {
        let pty_id = req
            .pty_id
            .unwrap_or_else(|| format!("pty-{}", self.next_pty_seq.fetch_add(1, Ordering::SeqCst)));
        let stream_id = match req.stream_id.filter(|&id| id >= 1000) {
            Some(requested) => {
                let smap = self.stream_to_pty.lock().unwrap_or_else(|e| e.into_inner());
                if smap.contains_key(&requested) {
                    return Err((
                        -32602,
                        format!("PTY stream_id {requested} is already in use"),
                    ));
                }
                requested
            }
            None => self.next_stream_id.fetch_add(1, Ordering::SeqCst),
        };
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

        let mut child = cmd
            .spawn()
            .map_err(|e| (-32051, format!("failed to spawn PTY shell '{shell}': {e}")))?;
        let pid = child.id();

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
        {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                pty_id.clone(),
                ActivePty {
                    info: info.clone(),
                    master_writer: Arc::clone(&master_writer),
                },
            );
        }
        {
            let mut smap = self.stream_to_pty.lock().unwrap_or_else(|e| e.into_inner());
            smap.insert(stream_id, pty_id.clone());
        }

        let sessions_ref = Arc::clone(&self.sessions);
        let stream_map_ref = Arc::clone(&self.stream_to_pty);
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
        let _ = thread::Builder::new()
            .name(format!("vp-pty-wait-{pty_id}"))
            .spawn(move || {
                let status = child.wait().ok();
                if let Some(h) = reader_handle {
                    let _ = h.join();
                }
                if let Some(bs) = &binary_sink
                    && let Ok(eos) = BinaryFrame::new(stream_id, FLAG_END_OF_STREAM, Vec::new())
                {
                    bs(eos);
                }
                if let Ok(mut guard) = sessions_ref.lock() {
                    guard.remove(&pid_id);
                }
                if let Ok(mut smap) = stream_map_ref.lock() {
                    smap.remove(&stream_id);
                }
                notify_sink(json!({
                    "jsonrpc": "2.0",
                    "method": "host/pty.exit",
                    "params": {
                        "pty_id": pid_id,
                        "stream_id": stream_id,
                        "exit_code": status.and_then(|s| s.code()),
                    }
                }));
            });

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
        let mut f = writer.lock().unwrap_or_else(|e| e.into_inner());
        f.write_all(bytes)
            .and_then(|()| f.flush())
            .map_err(|e| (-32053, format!("failed to write to PTY '{pty_id}': {e}")))?;
        Ok(bytes.len())
    }

    /// Routes inbound zero-copy binary frames (`fd 3`) directly into the matching PTY master.
    pub fn write_by_stream_id(&self, stream_id: u32, bytes: &[u8]) -> bool {
        let pty_id = {
            let smap = self.stream_to_pty.lock().unwrap_or_else(|e| e.into_inner());
            smap.get(&stream_id).cloned()
        };
        match pty_id {
            Some(id) => self.write(&id, bytes).is_ok(),
            None => false,
        }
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
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(pty_id)
        };
        if let Some(session) = target {
            if let Ok(mut smap) = self.stream_to_pty.lock() {
                smap.remove(&session.info.stream_id);
            }
            terminate_process_group(session.info.pid, Duration::from_millis(300));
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
        let pids: Vec<u32> = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let pids = guard.values().map(|s| s.info.pid).collect();
            guard.clear();
            pids
        };
        if let Ok(mut smap) = self.stream_to_pty.lock() {
            smap.clear();
        }
        for pid in pids {
            terminate_process_group(pid, Duration::from_millis(300));
        }
    }
}

impl Drop for PtyManager {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}
