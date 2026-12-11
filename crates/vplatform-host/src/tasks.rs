//! Process-group-isolated task runner supporting `PlatformBundled` / `HostClean` execution,
//! `killpg` cancellation, timeouts, and binary stream output forwarding.

use crate::env_isolation::HostEnvSnapshot;
use crate::processes::{Group, ProcessGroups};
use crate::streams::StreamIds;
use crate::supervisor::NotifySink;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use vp_protocol::{BinaryFrame, ExecEnvMode, FLAG_END_OF_STREAM};

/// Optional callback for forwarding raw task stdout/stderr chunks onto the binary pipe (`fd 4`).
pub type BinarySink = Arc<dyn Fn(BinaryFrame) + Send + Sync>;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TaskSpawnRequest {
    #[serde(default)]
    pub task_id: Option<String>,
    pub label: String,
    pub owner_plugin_id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default = "default_host_clean")]
    pub env_mode: ExecEnvMode,
    #[serde(default)]
    pub extra_env: BTreeMap<String, String>,
    #[serde(default = "default_true")]
    pub kill_process_group: bool,
    #[serde(default)]
    pub timeout_sec: Option<u64>,
    #[serde(default)]
    pub stream_id: Option<u32>,
}

fn default_host_clean() -> ExecEnvMode {
    ExecEnvMode::HostClean
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize)]
pub struct ActiveTaskInfo {
    pub task_id: String,
    pub label: String,
    pub owner_plugin_id: String,
    pub pid: u32,
    pub stream_id: u32,
}

struct ActiveTask {
    info: ActiveTaskInfo,
    cancelled: Arc<AtomicBool>,
    kill_process_group: bool,
    group: Arc<Group>,
}

pub struct TaskRunner {
    env_snap: HostEnvSnapshot,
    notify_sink: NotifySink,
    binary_sink: Option<BinarySink>,
    next_task_seq: AtomicU64,
    next_stream_id: AtomicU32,
    active: Arc<Mutex<BTreeMap<String, ActiveTask>>>,
    processes: Arc<ProcessGroups>,
    streams: Arc<StreamIds>,
}

impl TaskRunner {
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
            next_task_seq: AtomicU64::new(1),
            next_stream_id: AtomicU32::new(100),
            active: Arc::new(Mutex::new(BTreeMap::new())),
            processes,
            streams,
        }
    }

    pub fn spawn(&self, req: TaskSpawnRequest) -> Result<Value, (i32, String)> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let task_id = match req.task_id {
            Some(id) if active.contains_key(&id) => {
                return Err((-32602, format!("task_id '{id}' is already active")));
            }
            Some(id) => id,
            None => loop {
                let id = format!(
                    "task-{}",
                    self.next_task_seq.fetch_add(1, Ordering::Relaxed)
                );
                if !active.contains_key(&id) {
                    break id;
                }
            },
        };
        let stream = self
            .streams
            .reserve(req.stream_id, &self.next_stream_id, 1)?;
        let stream_id = stream.id;

        let mut cmd = self.env_snap.build_command_in(
            Path::new(&req.command),
            &req.args,
            req.env_mode,
            None,
            &req.extra_env,
            req.cwd.as_deref().map(Path::new),
        );
        cmd.process_group(0);
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let group = self.processes.spawn(&mut cmd, None).map_err(|e| {
            (
                -32020,
                format!(
                    "failed to spawn task '{}' ({}): {e}",
                    req.label, req.command
                ),
            )
        })?;
        let pid = group.pid;
        let (stdout, stderr) = {
            let mut child = group.child.lock().unwrap_or_else(|e| e.into_inner());
            (child.stdout.take(), child.stderr.take())
        };
        let cancelled = Arc::new(AtomicBool::new(false));

        let info = ActiveTaskInfo {
            task_id: task_id.clone(),
            label: req.label.clone(),
            owner_plugin_id: req.owner_plugin_id.clone(),
            pid,
            stream_id,
        };
        active.insert(
            task_id.clone(),
            ActiveTask {
                info: info.clone(),
                cancelled: Arc::clone(&cancelled),
                kill_process_group: req.kill_process_group,
                group: Arc::clone(&group),
            },
        );
        drop(active);

        let active_map = Arc::clone(&self.active);
        let task_group = Arc::clone(&group);
        let processes = Arc::clone(&self.processes);
        let notify_sink = Arc::clone(&self.notify_sink);
        let binary_sink = self.binary_sink.clone();
        let timeout_sec = req.timeout_sec;
        let kill_pg = req.kill_process_group;
        let tid_thread = task_id.clone();

        let reaper = thread::Builder::new()
            .name(format!("vp-task-{tid_thread}"))
            .spawn(move || {
                let start = Instant::now();
                let pump = |pipe: Option<std::process::ChildStdout>,
                            bsink: Option<BinarySink>,
                            nsink: NotifySink,
                            tid: String,
                            sid: u32| {
                    thread::spawn(move || {
                        if let Some(mut r) = pipe {
                            let mut buf = [0u8; 8192];
                            while let Ok(n) = r.read(&mut buf) {
                                if n == 0 {
                                    break;
                                }
                                let chunk = buf[..n].to_vec();
                                if let Some(bs) = &bsink
                                    && let Ok(frame) = BinaryFrame::new(sid, 0, chunk.clone())
                                {
                                    bs(frame);
                                }
                                nsink(json!({
                                    "jsonrpc": "2.0",
                                    "method": "host/task.output",
                                    "params": {
                                        "task_id": tid,
                                        "stream_id": sid,
                                        "text": String::from_utf8_lossy(&chunk),
                                    }
                                }));
                            }
                        }
                    })
                };

                let t_out = pump(
                    stdout,
                    binary_sink.clone(),
                    Arc::clone(&notify_sink),
                    tid_thread.clone(),
                    stream_id,
                );
                let bsink_err = binary_sink.clone();
                let nsink_err = Arc::clone(&notify_sink);
                let tid_err = tid_thread.clone();
                let t_err = thread::spawn(move || {
                    if let Some(mut r) = stderr {
                        let mut buf = [0u8; 8192];
                        while let Ok(n) = r.read(&mut buf) {
                            if n == 0 {
                                break;
                            }
                            let chunk = buf[..n].to_vec();
                            if let Some(bs) = &bsink_err
                                && let Ok(frame) = BinaryFrame::new(stream_id, 0, chunk.clone())
                            {
                                bs(frame);
                            }
                            nsink_err(json!({
                                "jsonrpc": "2.0",
                                "method": "host/task.output",
                                "params": {
                                    "task_id": tid_err,
                                    "stream_id": stream_id,
                                    "text": String::from_utf8_lossy(&chunk),
                                }
                            }));
                        }
                    }
                });

                let mut timed_out = false;
                let exit_status = loop {
                    let status = task_group
                        .child
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .try_wait();
                    match status {
                        Ok(Some(st)) => break Some(st),
                        Ok(None) => {
                            if !timed_out
                                && timeout_sec.is_some_and(|limit| {
                                    start.elapsed() >= Duration::from_secs(limit)
                                })
                            {
                                timed_out = true;
                                signal_task(&task_group, kill_pg);
                            }
                            thread::sleep(Duration::from_millis(20));
                        }
                        Err(err) => {
                            eprintln!("failed to reap task {tid_thread}: {err}");
                            break None;
                        }
                    }
                };
                // Descendants can inherit the output pipes even after the group leader exits.
                if kill_pg {
                    task_group.terminate(Duration::from_millis(50));
                }
                let _ = t_out.join();
                let _ = t_err.join();
                processes.release(&task_group);

                if let Some(bs) = &binary_sink
                    && let Ok(eos) = BinaryFrame::new(stream_id, FLAG_END_OF_STREAM, Vec::new())
                {
                    bs(eos);
                }

                let state = if timed_out {
                    "timed_out"
                } else if cancelled.load(Ordering::SeqCst) {
                    "cancelled"
                } else if exit_status.is_some_and(|s| s.success()) {
                    "exited"
                } else {
                    "failed"
                };

                let mut active = active_map.lock().unwrap_or_else(|e| e.into_inner());
                notify_sink(json!({
                    "jsonrpc": "2.0",
                    "method": "host/task.finished",
                    "params": {
                        "task_id": tid_thread,
                        "stream_id": stream_id,
                        "state": state,
                        "exit_code": exit_status.and_then(|s| s.code()),
                        "duration_ms": start.elapsed().as_millis() as u64,
                        "output_truncated": false,
                    }
                }));
                if active
                    .get(&tid_thread)
                    .is_some_and(|task| Arc::ptr_eq(&task.group, &task_group))
                {
                    active.remove(&tid_thread);
                }
                drop(stream);
            });
        if let Err(error) = reaper {
            group.terminate(Duration::ZERO);
            group.reap_until(Instant::now() + Duration::from_millis(100));
            self.processes.release(&group);
            self.active
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&task_id);
            return Err((-32020, format!("failed to start task monitor: {error}")));
        }

        Ok(json!({
            "task_id": info.task_id,
            "pid": info.pid,
            "stream_id": info.stream_id,
            "output_channel": if self.binary_sink.is_some() { "binary" } else { "jsonrpc" },
        }))
    }

    pub fn cancel(&self, task_id: &str, stream_id: Option<u32>) -> bool {
        let target = {
            let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(task_id)
                .filter(|task| stream_id.is_none_or(|id| id == task.info.stream_id))
                .map(|task| {
                    task.cancelled.store(true, Ordering::SeqCst);
                    (Arc::clone(&task.group), task.kill_process_group)
                })
        };
        if let Some((group, kill_pg)) = target {
            signal_task(&group, kill_pg);
            true
        } else {
            false
        }
    }

    #[must_use]
    pub fn list(&self) -> Vec<ActiveTaskInfo> {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        guard.values().map(|t| t.info.clone()).collect()
    }

    pub fn shutdown_all(&self) {
        {
            let active = self.active.lock().unwrap_or_else(|e| e.into_inner());
            for task in active.values() {
                task.cancelled.store(true, Ordering::SeqCst);
            }
        }
        self.processes.shutdown();
    }
}

fn signal_task(group: &Group, kill_group: bool) {
    if kill_group {
        group.terminate(Duration::from_millis(250));
    } else {
        let mut child = group.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(error) = child.kill()
            && error.kind() != std::io::ErrorKind::InvalidInput
        {
            eprintln!("failed to stop task process {}: {error}", group.pid);
        }
    }
}

impl Drop for TaskRunner {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}
