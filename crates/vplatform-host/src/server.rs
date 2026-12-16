//! Dual-channel JSON-RPC 2.0 host server for `vplatform-host`.

use crate::HOST_VERSION;
use crate::discovery::{DiscoveryReport, DiscoveryTier, default_search_roots, discover_plugins};
use crate::env_isolation::HostEnvSnapshot;
use crate::processes::ProcessGroups;
use crate::pty::{PtyManager, PtySpawnRequest};
use crate::streams::StreamIds;
use crate::supervisor::{DaemonRestartPolicy, DaemonSupervisor, DynamicDaemonSpec, NotifySink};
use crate::sys_unix::{count_listening_tcp_sockets, inspect_self_loader_maps};
use crate::tasks::{BinarySink, TaskRunner, TaskSpawnRequest};
use crate::text_encoding::TextEncoding;
use semver::Version;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::hash::{BuildHasher, RandomState};
use std::io::{self, BufRead, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};
use vp_fim::{
    ApiKey as FimApiKey, CompletionRequest, FimSettings, HttpTransport, Protocol as FimProtocol,
    complete_with_transport,
};
use vp_protocol::{
    BinaryFrame, BinaryFrameHeader, ExecEnvMode, FLAG_END_OF_STREAM, MuxFrame, read_binary_frame,
    read_jsonrpc_frame, read_mux_frame, write_binary_frame, write_jsonrpc_frame, write_mux_binary,
    write_mux_control,
};
use vp_search::{ReplaceRequest, ReplaceSession, TreeOptions, search_buffer, search_tree_page};
use vp_vcs::runner::{CommandOutput, CommandRunner, ensure_read_only};
use vp_vcs::write::{
    WriteError, WriteInvocation, WriteOp, WriteRequest, WriteRunner, ensure_write_allowed,
};
use vp_wave::{
    ExternalBackendSpec, ScopePrefixMap, ValueFormat, ViewportLodRequest, WaveSessionManager,
};
use vp_workspace::snapshot::WorkspaceTree;
use vp_workspace::{Env as WorkspaceEnv, FilelistScope, ResolutionStage, WorkspaceSession};

const MAX_FIM_IN_FLIGHT: usize = 4;

struct PublishedTree {
    snapshot_id: String,
    tree: Arc<WorkspaceTree>,
}

/// Core engine-neutral host state handling JSON-RPC requests over `stdin/stdout`.
pub struct HostServer {
    vp_root: Option<PathBuf>,
    host_version: Version,
    env_snap: HostEnvSnapshot,
    notify_sink: NotifySink,
    binary_sink: Option<BinarySink>,
    discovery: DiscoveryReport,
    supervisor: DaemonSupervisor,
    daemon_host_session: String,
    tasks: TaskRunner,
    pty: Arc<PtyManager>,
    processes: Arc<ProcessGroups>,
    streams: Arc<StreamIds>,
    wave: WaveSessionManager,
    next_wave_stream_id: AtomicU32,
    workspace: Option<WorkspaceSession>,
    published_tree: Arc<Mutex<Option<PublishedTree>>>,
    search_replace: ReplaceSession,
    vcs_workers: BTreeMap<&'static str, mpsc::SyncSender<VcsRequest>>,
    fim_settings: FimSettings,
    fim_generation: Arc<AtomicU64>,
    fim_in_flight: Arc<AtomicUsize>,
    shutting_down: Arc<AtomicBool>,
}

impl HostServer {
    #[must_use]
    pub fn new(
        vp_root: Option<PathBuf>,
        notify_sink: NotifySink,
        binary_sink: Option<BinarySink>,
    ) -> Self {
        let host_version = Version::parse(HOST_VERSION).unwrap_or_else(|_| Version::new(0, 1, 0));
        let env_snap = HostEnvSnapshot::from_process_env();
        let search_roots = default_search_roots(vp_root.as_deref());
        let discovery = discover_plugins(&search_roots, &host_version);
        let processes = Arc::new(ProcessGroups::default());
        let streams = Arc::new(StreamIds::default());
        let daemon_host_session = format!(
            "{:016x}{:016x}",
            RandomState::new().hash_one(0_u8),
            RandomState::new().hash_one(1_u8),
        );
        let daemon_sink: NotifySink = {
            let host_session = daemon_host_session.clone();
            let notify = Arc::clone(&notify_sink);
            Arc::new(move |mut event| {
                if let Some(params) = event.get_mut("params").and_then(Value::as_object_mut) {
                    params.insert("host_session".to_owned(), json!(host_session));
                }
                notify(event);
            })
        };
        let supervisor =
            DaemonSupervisor::with_processes(env_snap.clone(), daemon_sink, Arc::clone(&processes));
        let tasks = TaskRunner::with_resources(
            env_snap.clone(),
            Arc::clone(&notify_sink),
            binary_sink.clone(),
            Arc::clone(&processes),
            Arc::clone(&streams),
        );
        let pty = Arc::new(PtyManager::with_resources(
            env_snap.clone(),
            Arc::clone(&notify_sink),
            binary_sink.clone(),
            Arc::clone(&processes),
            Arc::clone(&streams),
        ));
        Self {
            vp_root,
            host_version,
            env_snap,
            notify_sink,
            binary_sink,
            discovery,
            supervisor,
            daemon_host_session,
            tasks,
            pty,
            processes,
            streams,
            wave: WaveSessionManager::new(),
            next_wave_stream_id: AtomicU32::new(20_000),
            workspace: None,
            published_tree: Arc::default(),
            search_replace: ReplaceSession::default(),
            vcs_workers: BTreeMap::new(),
            fim_settings: FimSettings::disabled(),
            fim_generation: Arc::new(AtomicU64::new(0)),
            fim_in_flight: Arc::new(AtomicUsize::new(0)),
            shutting_down: Arc::new(AtomicBool::new(false)),
        }
    }

    #[must_use]
    pub fn pty_manager(&self) -> Arc<PtyManager> {
        Arc::clone(&self.pty)
    }

    /// Handles a single JSON-RPC 2.0 frame and returns `(optional_response, should_exit)`.
    pub fn handle_message(&mut self, msg: Value) -> (Option<Value>, bool) {
        let id = msg.get("id").cloned();
        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            return (
                id.map(|req_id| rpc_error(req_id, -32600, "missing 'method' field")),
                false,
            );
        };
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        match method {
            "host/ping" => {
                let tcp_listeners = count_listening_tcp_sockets(std::process::id()).unwrap_or(0);
                let (loader, libc_path) = inspect_self_loader_maps();
                (
                    reply_opt(
                        id,
                        Ok(json!({
                            "ok": true,
                            "version": self.host_version.to_string(),
                            "pid": std::process::id(),
                            "tcp_listeners": tcp_listeners,
                            "loader": loader,
                            "libc": libc_path,
                        })),
                    ),
                    false,
                )
            }
            "host/plugins.list" => {
                let refresh = params
                    .get("refresh")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if refresh {
                    let roots = default_search_roots(self.vp_root.as_deref());
                    self.discovery = discover_plugins(&roots, &self.host_version);
                }
                let res = serde_json::to_value(&self.discovery)
                    .map_err(|e| (-32000, format!("failed to serialize discovery report: {e}")));
                (reply_opt(id, res), false)
            }
            "host/daemon.ensureStarted" => {
                let res = self.on_daemon_ensure_started(&params);
                (reply_opt(id, res), false)
            }
            "host/daemon.request" => {
                let res = self.on_daemon_request(&params, id.as_ref());
                match res {
                    Ok(None) => (None, false),
                    other => (
                        reply_opt(id, other.map(|v| v.unwrap_or(Value::Null))),
                        false,
                    ),
                }
            }
            "host/daemon.notify" => {
                let res = self.on_daemon_notify(&params);
                (reply_opt(id, res), false)
            }
            "host/daemon.status" => {
                let daemon_id = params
                    .get("daemon_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let status = self.supervisor.status(daemon_id);
                (
                    reply_opt(id, Ok(json!({ "daemon_id": daemon_id, "status": status }))),
                    false,
                )
            }
            "host/daemon.stop" => {
                let daemon_id = params
                    .get("daemon_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let stopped = self.daemon_session_matches(&params)
                    && self
                        .supervisor
                        .stop(daemon_id, params.get("generation").and_then(Value::as_u64));
                (
                    reply_opt(
                        id,
                        Ok(json!({ "daemon_id": daemon_id, "stopped": stopped })),
                    ),
                    false,
                )
            }
            "host/task.spawn" => {
                let res = serde_json::from_value::<TaskSpawnRequest>(params)
                    .map_err(|e| (-32602, format!("invalid host/task.spawn params: {e}")))
                    .and_then(|req| self.tasks.spawn(req));
                (reply_opt(id, res), false)
            }
            "host/task.cancel" => {
                let task_id = params.get("task_id").and_then(Value::as_str).unwrap_or("");
                let stream_id = match params.get("stream_id") {
                    Some(value) => match value.as_u64().and_then(|id| u32::try_from(id).ok()) {
                        Some(id) => Some(id),
                        None => {
                            return (
                                reply_opt(id, Err((-32602, "invalid task stream_id".to_string()))),
                                false,
                            );
                        }
                    },
                    None => None,
                };
                let cancelled = self.tasks.cancel(task_id, stream_id);
                (
                    reply_opt(
                        id,
                        Ok(json!({ "task_id": task_id, "cancelled": cancelled })),
                    ),
                    false,
                )
            }
            "host/task.list" => {
                let items = self.tasks.list();
                (reply_opt(id, Ok(json!({ "tasks": items }))), false)
            }
            "host/env.inspectClean" => {
                let res = self.on_env_inspect_clean();
                (reply_opt(id, res), false)
            }
            "host/workspace.open" => {
                let res = self.on_workspace_open(&params);
                (reply_opt(id, res), false)
            }
            "host/workspace.getSnapshot" => {
                let res = self.on_workspace_get_snapshot();
                (reply_opt(id, res), false)
            }
            "host/workspace.switchTarget" => {
                let res = self.on_workspace_switch_target(&params);
                (reply_opt(id, res), false)
            }
            "host/workspace.saveProject" => {
                let res = self.on_workspace_save_project(params);
                (reply_opt(id, res), false)
            }
            "host/workspace.reload" => {
                let res = self.on_workspace_reload();
                (reply_opt(id, res), false)
            }
            "host/workspace.updateVariables" => {
                let res = self.on_workspace_update_variables(&params);
                (reply_opt(id, res), false)
            }
            "host/workspace.listFiles" | "host/workspace.listDir" => {
                let res = Self::list_workspace(&self.published_tree, method, &params);
                (reply_opt(id, res), false)
            }
            "host/workspace.importFilelists" => {
                let res = self.on_workspace_import_filelists(&params);
                (reply_opt(id, res), false)
            }
            "host/workspace.removeFilelist" => {
                let res = self.on_workspace_remove_filelist(&params);
                (reply_opt(id, res), false)
            }
            "host/workspace.setFilelists" => {
                let res = self.on_workspace_set_filelists(&params);
                (reply_opt(id, res), false)
            }
            "host/workspace.pollHotReload" => {
                let res = self.on_workspace_poll_hot_reload();
                (reply_opt(id, res), false)
            }
            "host/workspace.getWatchedAssets" => {
                let res = self.on_workspace_get_watched_assets();
                (reply_opt(id, res), false)
            }
            "host/fs.readText" => {
                let res = Self::on_fs_read_text(&params);
                (reply_opt(id, res), false)
            }
            "host/fs.writeText" => {
                let res = self.on_fs_write_text(&params);
                (reply_opt(id, res), false)
            }
            "host/fs.createFile" => {
                let res = self.on_fs_create_file(&params);
                (reply_opt(id, res), false)
            }
            "host/fs.mkdir" => {
                let res = self.on_fs_mkdir(&params);
                (reply_opt(id, res), false)
            }
            "host/fs.rename" => {
                let res = self.on_fs_rename(&params);
                (reply_opt(id, res), false)
            }
            "host/fs.delete" => {
                let res = self.on_fs_delete(&params);
                (reply_opt(id, res), false)
            }
            "host/tool.resolve" => {
                let res = self.on_tool_resolve(&params);
                (reply_opt(id, res), false)
            }
            "host/search.buffer" => (reply_opt(id, Self::on_search_buffer(&params)), false),
            "host/search.query" => {
                let res = self.on_search_query(&params);
                (reply_opt(id, res), false)
            }
            "host/search.replace" => {
                let res = self.on_search_replace(&params);
                (reply_opt(id, res), false)
            }
            method if method.starts_with("host/vcs.") => {
                (self.dispatch_vcs(id, method, params), false)
            }
            "host/fim.configure" => {
                let res = self.on_fim_configure(&params);
                (reply_opt(id, res), false)
            }
            "host/fim.status" => {
                let res = self.on_fim_status();
                (reply_opt(id, res), false)
            }
            "host/fim.complete" => (self.dispatch_fim_complete(id, &params), false),
            "host/pty.spawn" => {
                let res = serde_json::from_value::<PtySpawnRequest>(params)
                    .map_err(|e| (-32602, format!("invalid host/pty.spawn params: {e}")))
                    .and_then(|mut req| {
                        if req.cwd.is_none()
                            && let Some(ws) = &self.workspace
                        {
                            req.cwd = Some(ws.active_snapshot().root_dir.clone());
                        }
                        self.pty.spawn(req)
                    });
                (reply_opt(id, res), false)
            }
            "host/pty.write" => {
                let res = self.on_pty_write(&params);
                (reply_opt(id, res), false)
            }
            "host/pty.resize" => {
                let res = self.on_pty_resize(&params);
                (reply_opt(id, res), false)
            }
            "host/pty.kill" => {
                let pty_id = params.get("pty_id").and_then(Value::as_str).unwrap_or("");
                let killed = self.pty.kill(pty_id);
                (
                    reply_opt(id, Ok(json!({ "pty_id": pty_id, "killed": killed }))),
                    false,
                )
            }
            "host/pty.list" => {
                let sessions = self.pty.list();
                (reply_opt(id, Ok(json!({ "sessions": sessions }))), false)
            }
            "host/wave.registerBackend" => {
                let res = self.on_wave_register_backend(&params);
                (reply_opt(id, res), false)
            }
            "host/wave.listBackends" => {
                let backends = self.wave.list_backends();
                (reply_opt(id, Ok(json!({ "backends": backends }))), false)
            }
            "host/wave.open" => {
                let res = self.on_wave_open(&params);
                (reply_opt(id, res), false)
            }
            "host/wave.listScopes" => {
                let res = self.on_wave_list_scopes(&params);
                (reply_opt(id, res), false)
            }
            "host/wave.listSignals" => {
                let res = self.on_wave_list_signals(&params);
                (reply_opt(id, res), false)
            }
            "host/wave.queryValuesAtTime" => {
                let res = self.on_wave_query_values(&params);
                (reply_opt(id, res), false)
            }
            "host/wave.queryViewportLod" => {
                let res = self.on_wave_query_viewport_lod(&params);
                (reply_opt(id, res), false)
            }
            "host/wave.close" => {
                let session_id = params
                    .get("session_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let closed = self.wave.close(session_id);
                (
                    reply_opt(
                        id,
                        Ok(json!({ "session_id": session_id, "closed": closed })),
                    ),
                    false,
                )
            }
            "host/shutdown" => {
                self.shutdown();
                (reply_opt(id, Ok(json!({ "ok": true }))), true)
            }
            _ => (
                id.map(|req_id| rpc_error(req_id, -32601, &format!("method not found: {method}"))),
                false,
            ),
        }
    }

    /// Gracefully terminates all supervised daemons, PTY sessions, waveform backends, and task process groups.
    pub fn shutdown(&mut self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.fim_generation.fetch_add(1, Ordering::SeqCst);
        self.processes.shutdown();
        self.wave.close_all();
    }

    fn on_daemon_ensure_started(&self, params: &Value) -> Result<Value, (i32, String)> {
        let spec = if let Some(daemon_id) = params.get("daemon_id").and_then(Value::as_str)
            && params.get("command").is_none()
            && let Some((plugin_id, short_id)) = daemon_id.split_once(':')
            && let Some(plugin) = self.discovery.active.iter().find(|p| p.id == plugin_id)
            && let Some(dm) = plugin.manifest.daemons.iter().find(|d| d.id == short_id)
        {
            DynamicDaemonSpec {
                daemon_id: daemon_id.to_string(),
                plugin_id: Some(plugin.id.clone()),
                command: dm.command.clone(),
                args: dm.args.clone(),
                cwd: Some(plugin.root_dir.to_string_lossy().into_owned()),
                env_mode: dm.env_mode,
                extra_env: BTreeMap::new(),
                transport: dm.transport,
                framing: dm.framing,
                restart_policy: match dm.restart_policy.as_str() {
                    "never" => DaemonRestartPolicy::Never,
                    "on-crash" => DaemonRestartPolicy::OnCrash,
                    policy => {
                        return Err((
                            -32602,
                            format!("unsupported daemon restart policy '{policy}'"),
                        ));
                    }
                },
            }
        } else {
            serde_json::from_value(params.clone())
                .map_err(|e| (-32602, format!("invalid daemon spec: {e}")))?
        };
        let mut started = self
            .supervisor
            .ensure_started(&spec, &self.discovery.active)?;
        started["host_session"] = json!(self.daemon_host_session);
        Ok(started)
    }

    fn daemon_session_matches(&self, params: &Value) -> bool {
        params
            .get("host_session")
            .is_none_or(|session| session.as_str() == Some(self.daemon_host_session.as_str()))
    }

    fn require_daemon_session(&self, params: &Value) -> Result<(), (i32, String)> {
        if self.daemon_session_matches(params) {
            Ok(())
        } else {
            Err((
                -32015,
                "daemon handle belongs to a previous host session".to_owned(),
            ))
        }
    }

    fn on_daemon_request(
        &self,
        params: &Value,
        id: Option<&Value>,
    ) -> Result<Option<Value>, (i32, String)> {
        self.require_daemon_session(params)?;
        let daemon_id = params
            .get("daemon_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'daemon_id'".to_string()))?;
        let method = params
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'method'".to_string()))?;
        let inner_params = params.get("params").cloned().unwrap_or(Value::Null);
        let generation = params.get("generation").and_then(Value::as_u64);
        let Some(timeout) = params.get("timeout_ms") else {
            return self
                .supervisor
                .request(daemon_id, generation, method, inner_params)
                .map(Some);
        };
        let timeout = timeout
            .as_u64()
            .ok_or_else(|| (-32602, "timeout_ms must be a non-negative integer".into()))?;
        // Submit in stream order, then free the dispatcher for stop, status and filesystem calls.
        let pending = self
            .supervisor
            .submit(daemon_id, generation, method, inner_params)?;
        let notify = Arc::clone(&self.notify_sink);
        let closing = Arc::clone(&self.shutting_down);
        let id = id.cloned();
        let method = method.to_owned();
        thread::Builder::new()
            .name("vp-daemon-reply".into())
            .spawn(move || {
                let result = pending.wait(&method, timeout);
                if !closing.load(Ordering::Acquire)
                    && let Some(reply) = reply_opt(id, result)
                {
                    notify(reply);
                }
            })
            .map_err(|e| (-32012, e.to_string()))?;
        Ok(None)
    }

    fn on_daemon_notify(&self, params: &Value) -> Result<Value, (i32, String)> {
        self.require_daemon_session(params)?;
        let daemon_id = params
            .get("daemon_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'daemon_id'".to_string()))?;
        let method = params
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'method'".to_string()))?;
        let inner_params = params.get("params").cloned().unwrap_or(Value::Null);
        self.supervisor.notify(
            daemon_id,
            params.get("generation").and_then(Value::as_u64),
            method,
            inner_params,
        )?;
        Ok(json!({ "ok": true }))
    }

    fn on_env_inspect_clean(&self) -> Result<Value, (i32, String)> {
        let mut cmd = self.env_snap.build_command(
            Path::new("/usr/bin/env"),
            &[],
            ExecEnvMode::HostClean,
            None,
            &BTreeMap::new(),
        );
        let out = cmd.output().map_err(|e| {
            (
                -32030,
                format!("failed to run /usr/bin/env in HostCleanEnv: {e}"),
            )
        })?;
        if !out.status.success() {
            return Err((-32030, format!("/usr/bin/env exited with {}", out.status)));
        }
        let mut vars = BTreeMap::new();
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            if let Some((k, v)) = line.split_once('=') {
                vars.insert(k.to_string(), v.to_string());
            }
        }
        Ok(json!({
            "ld_library_path": vars.get("LD_LIBRARY_PATH").cloned(),
            "path": vars.get("PATH").cloned(),
            "vp_runtime_root": vars.get("VP_RUNTIME_ROOT").cloned(),
        }))
    }

    fn publish_tree(&self, snapshot_id: &str, tree: Arc<WorkspaceTree>) {
        *self
            .published_tree
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(PublishedTree {
            snapshot_id: snapshot_id.to_owned(),
            tree,
        });
    }

    fn emit_workspace_snapshot(&self, snapshot: &vp_workspace::TargetSnapshot) {
        if let Some(session) = &self.workspace {
            self.publish_tree(&snapshot.snapshot_id, session.tree());
        }
        if let Ok(params) = serde_json::to_value(snapshot) {
            (self.notify_sink)(json!({
                "jsonrpc": "2.0",
                "method": "workspace/snapshotChanged",
                "params": params,
            }));
        }
    }

    fn on_workspace_open(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let root_dir = params
            .get("root_dir")
            .or_else(|| params.get("rootDir"))
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'root_dir' parameter".to_string()))?;
        let target_name = params
            .get("target_name")
            .or_else(|| params.get("targetName"))
            .and_then(Value::as_str);
        let runtime_vars: BTreeMap<String, String> = params
            .get("variables")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let path = Path::new(root_dir);
        if !path.exists() {
            return Err((-32040, format!("workspace path does not exist: {root_dir}")));
        }

        let session = WorkspaceSession::open_with_root(
            path,
            target_name,
            runtime_vars,
            WorkspaceEnv::from_process(),
            |root, tree| {
                if params["preview"] != true
                    || self
                        .workspace
                        .as_ref()
                        .is_some_and(|ws| Path::new(&ws.active_snapshot().root_dir) == root)
                {
                    return;
                }
                let id = format!("opening:{}", root.display());
                self.publish_tree(&id, tree);
                (self.notify_sink)(json!({
                    "jsonrpc": "2.0",
                    "method": "workspace/opening",
                    "params": {"rootDir": root, "snapshotId": id}
                }));
            },
        );
        let result = session.open_result();
        self.workspace = Some(session);
        self.emit_workspace_snapshot(&result.snapshot);

        serde_json::to_value(&result)
            .map_err(|e| (-32000, format!("failed to serialize workspace result: {e}")))
    }

    fn on_workspace_get_snapshot(&self) -> Result<Value, (i32, String)> {
        match &self.workspace {
            Some(session) => serde_json::to_value(session.open_result()).map_err(|e| {
                (
                    -32000,
                    format!("failed to serialize workspace snapshot: {e}"),
                )
            }),
            None => Ok(json!({ "snapshot": null, "targets": [] })),
        }
    }

    fn on_workspace_switch_target(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let target_name = params
            .get("target_name")
            .or_else(|| params.get("targetName"))
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'target_name' parameter".to_string()))?;
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let result = session
            .switch_target(target_name)
            .map_err(|e| (-32042, e))?;
        self.emit_workspace_snapshot(&result.snapshot);
        serde_json::to_value(&result)
            .map_err(|e| (-32000, format!("failed to serialize workspace result: {e}")))
    }

    fn on_workspace_save_project(&mut self, params: Value) -> Result<Value, (i32, String)> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct FileEdit {
            snapshot_id: String,
            source_path: String,
            included: bool,
        }
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let result = if params.get("sourcePath").is_some() {
            let edit: FileEdit = serde_json::from_value(params)
                .map_err(|e| (-32602, format!("Invalid project file: {e}")))?;
            session.set_project_file(&edit.snapshot_id, &edit.source_path, edit.included)
        } else {
            let edit = serde_json::from_value(params)
                .map_err(|e| (-32602, format!("Invalid project settings: {e}")))?;
            session.save_project(edit)
        }
        .map_err(|e| (-32042, e))?;
        self.emit_workspace_snapshot(&result.snapshot);
        serde_json::to_value(result).map_err(|e| (-32000, e.to_string()))
    }

    fn on_workspace_reload(&mut self) -> Result<Value, (i32, String)> {
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let result = session.reload();
        if !session.config_reload_rejected() {
            self.emit_workspace_snapshot(&result.snapshot);
        }
        serde_json::to_value(&result)
            .map_err(|e| (-32000, format!("failed to serialize workspace result: {e}")))
    }

    fn on_workspace_update_variables(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let vars: BTreeMap<String, String> = params
            .get("variables")
            .ok_or_else(|| (-32602, "missing 'variables' parameter".to_string()))
            .and_then(|v| {
                serde_json::from_value(v.clone())
                    .map_err(|e| (-32602, format!("invalid 'variables' map: {e}")))
            })?;
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let result = session.update_variables(vars);
        self.emit_workspace_snapshot(&result.snapshot);
        serde_json::to_value(&result)
            .map_err(|e| (-32000, format!("failed to serialize workspace result: {e}")))
    }

    fn list_workspace(
        published: &Mutex<Option<PublishedTree>>,
        method: &str,
        params: &Value,
    ) -> Result<Value, (i32, String)> {
        // Pin the requested snapshot, never holding the lock across filesystem I/O.
        let tree = {
            let guard = published.lock().unwrap_or_else(|e| e.into_inner());
            let active = guard
                .as_ref()
                .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
            if let Some(id) = params["snapshot_id"].as_str()
                && id != active.snapshot_id
            {
                return Err((-32041, "workspace snapshot changed".to_string()));
            }
            Arc::clone(&active.tree)
        };
        if method == "host/workspace.listFiles" {
            let max_depth = params
                .get("max_depth")
                .or_else(|| params.get("maxDepth"))
                .and_then(Value::as_u64)
                .map_or(8, |v| v as usize);
            return serde_json::to_value(tree.list_files(max_depth))
                .map_err(|e| (-32000, format!("failed to serialize workspace files: {e}")));
        }
        let dir = params
            .get("dir")
            .or_else(|| params.get("path"))
            .and_then(Value::as_str)
            .map(resolve_file_uri_or_path)
            .transpose()?;
        let listing = tree.list_dir(dir.as_deref()).map_err(|e| (-32043, e))?;
        serde_json::to_value(&listing).map_err(|e| {
            (
                -32000,
                format!("failed to serialize directory listing: {e}"),
            )
        })
    }

    fn parse_filelist_scope(params: &Value) -> FilelistScope {
        match params.get("scope").and_then(Value::as_str) {
            Some("target") => FilelistScope::Target,
            _ => FilelistScope::Project,
        }
    }

    fn on_workspace_import_filelists(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let paths: Vec<String> = params
            .get("paths")
            .and_then(Value::as_array)
            .ok_or_else(|| (-32602, "missing 'paths' string array".to_string()))?
            .iter()
            .filter_map(Value::as_str)
            .map(ToOwned::to_owned)
            .collect();
        let scope = Self::parse_filelist_scope(params);
        let persist = params
            .get("persist")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let result = session
            .import_filelists(&paths, scope, persist)
            .map_err(|e| (-32042, e))?;
        self.emit_workspace_snapshot(&result.snapshot);
        serde_json::to_value(&result).map_err(|e| {
            (
                -32000,
                format!("failed to serialize filelist import result: {e}"),
            )
        })
    }

    fn on_workspace_remove_filelist(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let scope = Self::parse_filelist_scope(params);
        let persist = params
            .get("persist")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let result = session
            .remove_filelist(path, scope, persist)
            .map_err(|e| (-32042, e))?;
        self.emit_workspace_snapshot(&result.snapshot);
        serde_json::to_value(&result).map_err(|e| {
            (
                -32000,
                format!("failed to serialize filelist remove result: {e}"),
            )
        })
    }

    fn on_workspace_set_filelists(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let paths: Vec<String> = params
            .get("paths")
            .and_then(Value::as_array)
            .ok_or_else(|| (-32602, "missing 'paths' string array".to_string()))?
            .iter()
            .filter_map(Value::as_str)
            .map(ToOwned::to_owned)
            .collect();
        let scope = Self::parse_filelist_scope(params);
        let persist = params
            .get("persist")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let result = session
            .set_filelists(&paths, scope, persist)
            .map_err(|e| (-32042, e))?;
        self.emit_workspace_snapshot(&result.snapshot);
        serde_json::to_value(&result).map_err(|e| {
            (
                -32000,
                format!("failed to serialize filelist update result: {e}"),
            )
        })
    }

    fn on_workspace_poll_hot_reload(&mut self) -> Result<Value, (i32, String)> {
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        if let Some(report) = session.poll_watched_assets() {
            if report.reloaded {
                let assets_notif = json!({
                    "jsonrpc": "2.0",
                    "method": "workspace/assetsReloaded",
                    "params": {
                        "snapshotId": report.result.snapshot.snapshot_id,
                        "targetName": report.result.snapshot.target_name,
                        "changedAssets": report.changed_assets,
                    }
                });
                (self.notify_sink)(assets_notif);
                self.emit_workspace_snapshot(&report.result.snapshot);
            }
            Ok(json!({
                "reloaded": report.reloaded,
                "changedAssets": report.changed_assets,
                "snapshot": report.result.snapshot,
                "targets": report.result.targets,
                "watchedAssets": report.watched_assets,
                "configWarnings": report.result.config_warnings,
            }))
        } else {
            Ok(json!({
                "reloaded": false,
                "changedAssets": [],
                "watchedAssets": session.watched_assets(),
                "configWarnings": session.config_warnings(),
            }))
        }
    }

    fn on_workspace_get_watched_assets(&self) -> Result<Value, (i32, String)> {
        let session = self
            .workspace
            .as_ref()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        Ok(json!({
            "snapshotId": session.active_snapshot().snapshot_id,
            "watchedAssets": session.watched_assets(),
        }))
    }

    fn on_fs_read_text(params: &Value) -> Result<Value, (i32, String)> {
        const MAX_TEXT_FILE_BYTES: u64 = 64 * 1024 * 1024;
        let raw_path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let path = resolve_file_uri_or_path(raw_path)?;
        let meta = match std::fs::metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound && params["optional"] == true => {
                return Ok(Value::Null);
            }
            Err(e) => return Err((-32043, format!("cannot stat '{}': {e}", path.display()))),
        };
        if !meta.is_file() {
            return Err((-32043, format!("not a regular file: '{}'", path.display())));
        }
        if meta.len() > MAX_TEXT_FILE_BYTES {
            return Err((
                -32044,
                format!(
                    "file '{}' exceeds 64 MiB text buffer limit ({} bytes)",
                    path.display(),
                    meta.len()
                ),
            ));
        }
        let requested = TextEncoding::requested(params)?;
        let content = std::fs::read(&path)
            .map_err(|e| (-32045, format!("failed to read '{}': {e}", path.display())))?;
        let (encoding, bom, text) = TextEncoding::decode(&content, requested)
            .map_err(|e| (-32045, format!("cannot decode '{}': {e}", path.display())))?;
        let canon = std::fs::canonicalize(&path).unwrap_or(path);
        let line_count = text.lines().count().max(1);
        let path_str = canon.to_string_lossy().into_owned();
        Ok(json!({
            "path": path_str,
            "uri": format!("file://{path_str}"),
            "text": text,
            "encoding": encoding,
            "bom": bom,
            "bytes": content.len(),
            "lineCount": line_count,
        }))
    }

    fn on_fs_write_text(&self, params: &Value) -> Result<Value, (i32, String)> {
        let raw_path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let text = params
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'text' parameter".to_string()))?;
        let encoding = TextEncoding::requested(params)?.unwrap_or_default();
        let bytes = encoding
            .encode(text, params.get("bom").and_then(Value::as_bool))
            .map_err(|e| (-32047, e.to_owned()))?;
        let path = resolve_file_uri_or_path(raw_path)?;
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        if !parent.is_dir() {
            return Err((
                -32046,
                format!("parent directory does not exist: '{}'", parent.display()),
            ));
        }
        if let Some(expected) = params.get("expected_text") {
            let original = expected
                .as_str()
                .ok_or_else(|| (-32602, "expected_text must be a string".to_string()))?;
            if path.is_symlink()
                || std::fs::read(&path).as_deref().ok() != Some(original.as_bytes())
            {
                return Err((-32047, "File changed on disk. Reload before saving.".into()));
            }
        }
        let existing_perms = std::fs::metadata(&path).ok().map(|m| m.permissions());
        // Atomic write via sibling temp file + rename so crashes never truncate source files.
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("buffer");
        let tmp_path = parent.join(format!(".{file_name}.vplatform-tmp-{}", std::process::id()));
        write_temp_file(&tmp_path, &bytes, existing_perms.is_some()).map_err(|e| {
            (
                -32047,
                format!("failed to write temp file '{}': {e}", tmp_path.display()),
            )
        })?;
        if let Some(perms) = existing_perms
            && let Err(err) = std::fs::set_permissions(&tmp_path, perms)
        {
            let _ = std::fs::remove_file(&tmp_path);
            return Err((
                -32047,
                format!(
                    "failed to preserve file permissions on '{}': {err}",
                    tmp_path.display()
                ),
            ));
        }
        if let Err(err) = std::fs::rename(&tmp_path, &path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err((
                -32047,
                format!("failed to commit atomic save '{}': {err}", path.display()),
            ));
        }
        let canon = std::fs::canonicalize(&path).unwrap_or(path);
        let path_str = canon.to_string_lossy().into_owned();
        Ok(json!({
            "ok": true,
            "path": path_str,
            "uri": format!("file://{path_str}"),
            "bytes": bytes.len(),
            "encoding": encoding,
        }))
    }

    fn require_workspace_contained_path(
        &self,
        raw_path: &str,
        allow_root: bool,
    ) -> Result<(PathBuf, PathBuf), (i32, String)> {
        let session = self
            .workspace
            .as_ref()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let root_raw = PathBuf::from(&session.active_snapshot().root_dir);
        let canon_root = std::fs::canonicalize(&root_raw).unwrap_or(root_raw);
        let parsed = resolve_file_uri_or_path(raw_path)?;
        let candidate = if parsed.is_absolute() {
            parsed
        } else {
            canon_root.join(parsed)
        };
        let parent = candidate
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| (-32046, format!("invalid path: '{}'", candidate.display())))?;
        let canon_parent = std::fs::canonicalize(parent).map_err(|e| {
            (
                -32046,
                format!(
                    "parent directory does not exist '{}': {e}",
                    parent.display()
                ),
            )
        })?;
        if !canon_parent.starts_with(&canon_root) {
            return Err((
                -32048,
                format!(
                    "refused filesystem mutation outside active workspace: '{}'",
                    candidate.display()
                ),
            ));
        }
        let file_name = candidate.file_name().ok_or_else(|| {
            (
                -32046,
                format!("missing filename in '{}'", candidate.display()),
            )
        })?;
        let resolved = canon_parent.join(file_name);
        if !allow_root && resolved == canon_root {
            return Err((
                -32048,
                "refused to rename or delete the open workspace root".to_string(),
            ));
        }
        Ok((canon_root, resolved))
    }

    fn on_fs_create_file(&self, params: &Value) -> Result<Value, (i32, String)> {
        let raw_path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let content = params.get("content").and_then(Value::as_str).unwrap_or("");
        let (_root, path) = self.require_workspace_contained_path(raw_path, false)?;
        if path.exists() {
            return Err((-32047, format!("path already exists: '{}'", path.display())));
        }
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .and_then(|mut f| f.write_all(content.as_bytes()))
            .map_err(|e| {
                (
                    -32047,
                    format!("failed to create '{}': {e}", path.display()),
                )
            })?;
        let path_str = path.to_string_lossy().into_owned();
        Ok(json!({
            "ok": true,
            "path": path_str,
            "uri": format!("file://{path_str}"),
        }))
    }

    fn on_fs_mkdir(&self, params: &Value) -> Result<Value, (i32, String)> {
        let raw_path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let (_root, path) = self.require_workspace_contained_path(raw_path, false)?;
        if path.exists() {
            return Err((-32047, format!("path already exists: '{}'", path.display())));
        }
        std::fs::create_dir(&path).map_err(|e| {
            (
                -32047,
                format!("failed to create folder '{}': {e}", path.display()),
            )
        })?;
        Ok(json!({
            "ok": true,
            "path": path.to_string_lossy(),
        }))
    }

    fn on_fs_rename(&self, params: &Value) -> Result<Value, (i32, String)> {
        let old_raw = params
            .get("oldPath")
            .or_else(|| params.get("old_path"))
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'oldPath' parameter".to_string()))?;
        let new_raw = params
            .get("newPath")
            .or_else(|| params.get("new_path"))
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'newPath' parameter".to_string()))?;
        let (_root, old_path) = self.require_workspace_contained_path(old_raw, false)?;
        let (_root2, new_path) = self.require_workspace_contained_path(new_raw, false)?;
        if !old_path.exists() {
            return Err((
                -32043,
                format!("source does not exist: '{}'", old_path.display()),
            ));
        }
        if new_path.exists() {
            return Err((
                -32047,
                format!("target already exists: '{}'", new_path.display()),
            ));
        }
        std::fs::rename(&old_path, &new_path).map_err(|e| {
            (
                -32047,
                format!(
                    "failed to rename '{}' to '{}': {e}",
                    old_path.display(),
                    new_path.display()
                ),
            )
        })?;
        Ok(json!({
            "ok": true,
            "oldPath": old_path.to_string_lossy(),
            "newPath": new_path.to_string_lossy(),
        }))
    }

    fn on_fs_delete(&self, params: &Value) -> Result<Value, (i32, String)> {
        let raw_path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let (_root, path) = self.require_workspace_contained_path(raw_path, false)?;
        let meta = std::fs::symlink_metadata(&path)
            .map_err(|e| (-32043, format!("cannot stat '{}': {e}", path.display())))?;
        if params["unversioned_only"] == true {
            if !meta.is_file() || path != Path::new(raw_path) {
                return Err((-32047, "Expected a regular unversioned file".into()));
            }
            let status = vp_vcs::status_with(
                path.parent().unwrap_or(&path),
                &HostCleanVcsRunner {
                    line_processes: None,
                    env_snap: &self.env_snap,
                },
            );
            if status.backend != vp_vcs::Backend::Svn
                || !status.working_tree.is_some_and(|root| {
                    status
                        .changes
                        .iter()
                        .any(|ch| ch.untracked && root.join(&ch.path) == path)
                })
            {
                return Err((-32047, "The file is no longer unversioned".into()));
            }
            return std::fs::remove_file(path)
                .map(|()| json!({"deleted":true}))
                .map_err(|e| (-32047, e.to_string()));
        }
        if meta.is_dir() {
            std::fs::remove_dir_all(&path).map_err(|e| {
                (
                    -32047,
                    format!("failed to delete folder '{}': {e}", path.display()),
                )
            })?;
        } else {
            std::fs::remove_file(&path).map_err(|e| {
                (
                    -32047,
                    format!("failed to delete file '{}': {e}", path.display()),
                )
            })?;
        }
        Ok(json!({
            "ok": true,
            "path": path.to_string_lossy(),
        }))
    }

    fn on_tool_resolve(&self, params: &Value) -> Result<Value, (i32, String)> {
        let param = |key| {
            params
                .get(key)
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
        };
        let plugin_id = param("plugin_id").filter(|name| is_tool_name(name));
        let active_plugin =
            plugin_id.and_then(|id| self.discovery.active.iter().find(|p| p.id == id));
        let platform_root = self.vp_root.as_deref();
        let relpath = param("bundled_relpath").map(Path::new).filter(|path| {
            use std::path::Component;
            path.components()
                .all(|part| matches!(part, Component::Normal(_) | Component::CurDir))
        });
        let plugin_tool = |bundled| {
            let plugin = active_plugin.filter(|p| (p.tier == DiscoveryTier::Bundled) == bundled)?;
            Some(plugin.root_dir.join(relpath?))
        };
        let env_var = param("env_var");

        for source in ResolutionStage::ORDER {
            let candidate = match source {
                ResolutionStage::Explicit => {
                    first_executable(param("explicit_path").map(PathBuf::from))
                }
                ResolutionStage::PlatformBundled => {
                    let root_tool = platform_root.zip(relpath).map(|(root, rel)| root.join(rel));
                    first_executable(plugin_tool(true).into_iter().chain(root_tool))
                }
                ResolutionStage::PluginPack => {
                    let pack_tool = platform_root
                        .zip(plugin_id)
                        .map(|(root, id)| root.join("tools").join("packs").join(id));
                    let pack_tool = pack_tool.zip(relpath).map(|(root, rel)| root.join(rel));
                    first_executable(pack_tool.into_iter().chain(plugin_tool(false)))
                }
                ResolutionStage::LocalCheckout => relpath.and_then(|rel| {
                    let cwd = std::env::current_dir().ok()?;
                    let plugin_tool = plugin_id.map(|id| cwd.join("plugins").join(id).join(rel));
                    first_executable(plugin_tool.into_iter().chain([cwd.join(rel)]))
                }),
                ResolutionStage::HostPath => param("path_name")
                    .filter(|name| is_tool_name(name))
                    .and_then(find_on_path),
                ResolutionStage::Env => first_executable(
                    env_var
                        .and_then(|name| std::env::var(name).ok())
                        .map(|value| PathBuf::from(value.trim())),
                ),
            };
            if let Some(path) = candidate {
                return Ok(tool_found(source, &path, env_var));
            }
        }

        Ok(json!({
            "available": false,
            "source": "missing",
            "resolved_path": null,
            "note": "Optional tool binary not executable in any configured location",
        }))
    }

    fn resolve_root_param(&self, params: &Value) -> Result<PathBuf, (i32, String)> {
        if let Some(raw) = params.get("root").and_then(Value::as_str)
            && !raw.trim().is_empty()
        {
            return resolve_file_uri_or_path(raw);
        }
        if let Some(ws) = &self.workspace {
            return Ok(PathBuf::from(&ws.active_snapshot().root_dir));
        }
        Err((
            -32040,
            "no active workspace open and no 'root' parameter supplied".to_string(),
        ))
    }

    fn build_tree_options(&self, params: &Value) -> TreeOptions {
        let mut opts = TreeOptions::default();
        if let Some(v) = params.get("case_sensitive").and_then(Value::as_bool) {
            opts.case_sensitive = v;
        }
        if let Some(v) = params.get("whole_word").and_then(Value::as_bool) {
            opts.whole_word = v;
        }
        if let Some(v) = params.get("regex").and_then(Value::as_bool) {
            opts.regex = v;
        }
        if let Some(v) = params.get("all_matches").and_then(Value::as_bool) {
            opts.all_matches = v;
        }
        if let Some(v) = params.get("verilog_only").and_then(Value::as_bool) {
            opts.verilog_only = v;
        }
        if let Some(arr) = params.get("extensions").and_then(Value::as_array) {
            opts.extensions = arr
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect();
        }
        if let Some(max_res) = params.get("max_results").and_then(Value::as_u64) {
            opts.max_results = (max_res as usize).clamp(1, 50_000);
        }
        if let Some(arr) = params.get("files").and_then(Value::as_array) {
            opts.files = arr
                .iter()
                .filter_map(Value::as_str)
                .map(PathBuf::from)
                .collect();
        } else if params
            .get("include_filelist")
            .and_then(Value::as_bool)
            .unwrap_or(true)
            && let Some(ws) = &self.workspace
        {
            let snap = ws.active_snapshot();
            opts.files = snap.source_files.iter().map(PathBuf::from).collect();
        }
        opts
    }

    fn on_search_buffer(params: &Value) -> Result<Value, (i32, String)> {
        let Some(text) = params.get("text").and_then(Value::as_str) else {
            return Err((-32602, "Missing text buffer".into()));
        };
        let Some(query) = params.get("query").and_then(Value::as_str) else {
            return Err((-32602, "Missing query".into()));
        };
        let opts = TreeOptions {
            regex: params["regex"] == true,
            whole_word: params["whole_word"] == true,
            case_sensitive: params["case_sensitive"] == true,
            ..Default::default()
        };
        let replacement = params.get("replacement").and_then(Value::as_str);
        let hits = search_buffer(text, query, &opts, replacement)
            .map_err(|err| (-32060, err.to_string()))?;
        Ok(json!(hits))
    }

    fn on_search_query(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.resolve_root_param(params)?;
        let query = params.get("query").and_then(Value::as_str).unwrap_or("");
        let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .map(|v| v as usize)
            .unwrap_or(200)
            .clamp(1, 5000);
        let opts = self.build_tree_options(params);
        let outcome = search_tree_page(&root, query, &opts, offset..offset.saturating_add(limit))
            .map_err(|e| (-32060, e.to_string()))?;
        Ok(json!({
            "total": outcome.summary.hit_count,
            "offset": offset,
            "hits": outcome.hits,
            "summary": outcome.summary,
        }))
    }

    fn on_search_replace(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.resolve_root_param(params)?;
        let required_string = |key: &str| {
            params
                .get(key)
                .and_then(Value::as_str)
                .ok_or_else(|| (-32602, format!("missing or invalid '{key}' parameter")))
        };
        let request = ReplaceRequest {
            root: root.canonicalize().map_err(|e| {
                (
                    -32061,
                    format!("invalid search root '{}': {e}", root.display()),
                )
            })?,
            workspace: self
                .workspace
                .as_ref()
                .map(|ws| ws.active_snapshot().snapshot_id.clone()),
            query: required_string("query")?.to_owned(),
            replacement: required_string("replacement")?.to_owned(),
            options: self.build_tree_options(params),
        };
        let outcome = if params.get("dry_run").and_then(Value::as_bool) == Some(false) {
            let preview_id = required_string("preview_id")?;
            self.search_replace.apply(&request, preview_id)
        } else {
            self.search_replace.preview(request)
        }
        .map_err(|e| (-32061, e.to_string()))?;
        serde_json::to_value(outcome)
            .map_err(|e| (-32061, format!("failed to serialize replace outcome: {e}")))
    }

    /// Keep repository and network waits off the control stream. In particular a
    /// slow log must not hold up a local revert, typing or opening another file.
    fn dispatch_vcs(&mut self, id: Option<Value>, method: &str, params: Value) -> Option<Value> {
        let lane = match method {
            "host/vcs.write" => "write",
            "host/vcs.blame" if params.get("active_file").is_some() => "line",
            "host/vcs.info" if params.get("local_file").is_some() => "file",
            "host/vcs.status"
                if params["check_remote"] == true || params["checkRemote"] == true =>
            {
                "remote"
            }
            "host/vcs.status" | "host/vcs.info" | "host/vcs.svnRoots" => "local",
            "host/vcs.svnCompare" if params.get("from").is_none() => "compare",
            _ => "history",
        };
        let request = VcsRequest {
            line_processes: (lane == "line").then(|| Arc::clone(&self.processes)),
            root: self.resolve_root_param(&params),
            env_snap: self.env_snap.clone(),
            id: id.clone(),
            method: method.to_string(),
            params,
        };
        if !self.vcs_workers.contains_key(lane) {
            let (sender, receiver) =
                mpsc::sync_channel::<VcsRequest>(if matches!(lane, "write" | "line") {
                    1
                } else {
                    32
                });
            let sink = Arc::clone(&self.notify_sink);
            let closing = Arc::clone(&self.shutting_down);
            let worker = thread::Builder::new()
                .name(format!("vp-vcs-{lane}"))
                .spawn(move || {
                    for request in receiver {
                        if closing.load(Ordering::Acquire) {
                            break;
                        }
                        let result = request.run();
                        if let Some(reply) = reply_opt(request.id, result)
                            && !closing.load(Ordering::Acquire)
                        {
                            sink(reply);
                        }
                    }
                });
            if let Err(e) = worker {
                return reply_opt(id, Err((-32062, e.to_string())));
            }
            self.vcs_workers.insert(lane, sender);
        }
        if self.vcs_workers[lane].try_send(request).is_err() {
            return reply_opt(
                id,
                Err((
                    -32062,
                    "VCS is busy. Retry after pending requests finish.".into(),
                )),
            );
        }
        None
    }
}

struct VcsRequest {
    line_processes: Option<Arc<ProcessGroups>>,
    root: Result<PathBuf, (i32, String)>,
    env_snap: HostEnvSnapshot,
    id: Option<Value>,
    method: String,
    params: Value,
}

impl VcsRequest {
    fn run(&self) -> Result<Value, (i32, String)> {
        let params = &self.params;
        match self.method.as_str() {
            "host/vcs.svnRoots" => self
                .root
                .clone()
                .map(|root| json!(vp_vcs::svn::roots(&root, params["deep"] == true))),
            "host/vcs.svnBrowse" => {
                let query = serde_json::from_value(params.clone())
                    .map_err(|e| (-32602, format!("Invalid SVN query: {e}")))?;
                let result = vp_vcs::svn::browse(&self.root.clone()?, query, &self.vcs_runner())
                    .map_err(|e| (-32062, e))?;
                serde_json::to_value(result).map_err(|e| (-32062, e.to_string()))
            }
            "host/vcs.status" => self.on_vcs_status(params),
            "host/vcs.info" => self.on_vcs_info(params),
            "host/vcs.diff" => self.on_vcs_diff(params),
            "host/vcs.log" => self.on_vcs_log(params),
            "host/vcs.show" => self.on_vcs_show(params),
            "host/vcs.compare" => self.on_vcs_compare(params),
            "host/vcs.svnCompare" => self.on_vcs_svn_compare(params),
            "host/vcs.blame" => self.on_vcs_blame(params),
            "host/vcs.write" => self.on_vcs_write(params),
            _ => Err((-32601, "Unknown VCS method".into())),
        }
    }

    fn vcs_runner(&self) -> HostCleanVcsRunner<'_> {
        HostCleanVcsRunner {
            line_processes: self.line_processes.as_deref(),
            env_snap: &self.env_snap,
        }
    }

    fn on_vcs_status(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.root.clone()?;
        let check_remote = params
            .get("check_remote")
            .or_else(|| params.get("checkRemote"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let st = vp_vcs::status_with_remote(&root, check_remote, &self.vcs_runner());
        serde_json::to_value(st)
            .map_err(|e| (-32062, format!("failed to serialize vcs status: {e}")))
    }

    fn on_vcs_info(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.root.clone()?;
        let runner = self.vcs_runner();
        let file = params
            .get("local_file")
            .and_then(Value::as_str)
            .map(resolve_file_uri_or_path)
            .transpose()?;
        let info = if let Some(path) = &file {
            vp_vcs::svn_local_info(path, true, &runner).map_err(|e| (-32062, e))?
        } else {
            vp_vcs::info_with(&root, &runner)
        };
        let mut result = serde_json::to_value(&info)
            .map_err(|e| (-32062, format!("failed to serialize vcs info: {e}")))?;
        if file.is_none()
            && info.backend == vp_vcs::Backend::Svn
            && params["local_versions"] == true
        {
            let local = if info.working_tree.as_ref() == Some(&root) {
                Some(info)
            } else {
                vp_vcs::svn_local_info(&root, false, &runner).ok()
            };
            result["project_revision"] = serde_json::json!(local.and_then(|i| i.revision));
            result["revision_range"] = serde_json::json!(vp_vcs::svn_range(&root, &runner));
        }
        Ok(result)
    }

    fn on_vcs_diff(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.root.clone()?;
        if let Some(list) = params.get("paths") {
            let paths: Vec<String> =
                serde_json::from_value(list.clone()).map_err(|e| (-32602, e.to_string()))?;
            return vp_vcs::svn::patch(&root, &paths, &self.vcs_runner())
                .map(|patch| json!({"patch":patch,"backend":"svn","path":"Selection","note":null}))
                .map_err(|e| (-32062, e));
        }
        let path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let staged = params
            .get("staged")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let diff = vp_vcs::file_diff_with_opts(&root, path, staged, &self.vcs_runner());
        serde_json::to_value(diff)
            .map_err(|e| (-32062, format!("failed to serialize vcs diff: {e}")))
    }

    fn on_vcs_log(&self, params: &Value) -> Result<Value, (i32, String)> {
        let active = params
            .get("active_file")
            .and_then(Value::as_str)
            .map(resolve_file_uri_or_path)
            .transpose()?;
        let (root, path) = if let Some(file) = &active {
            let (vp_vcs::Backend::Svn, Some(root)) = vp_vcs::detect(file.parent().unwrap_or(file))
            else {
                return Err((
                    -32062,
                    "The active file is outside an SVN working copy".into(),
                ));
            };
            let relative = file
                .strip_prefix(&root)
                .ok()
                .and_then(Path::to_str)
                .ok_or_else(|| (-32602, "Invalid working file path".into()))?;
            (root, Some(relative))
        } else {
            (
                self.root.clone()?,
                params.get("path").and_then(Value::as_str),
            )
        };
        let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
        let query = params.get("query").and_then(Value::as_str);
        let page =
            vp_vcs::log_page_with_opts(&root, offset, limit, path, query, &self.vcs_runner());
        let mut result = serde_json::to_value(page)
            .map_err(|e| (-32062, format!("failed to serialize vcs log: {e}")))?;
        if active.is_some() {
            result["working_tree"] = serde_json::json!(root);
            result["path"] = serde_json::json!(path);
        }
        Ok(result)
    }

    fn on_vcs_show(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.root.clone()?;
        let revision = params
            .get("revision")
            .or_else(|| params.get("hash"))
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'revision' parameter".to_string()))?;
        let detail = vp_vcs::commit_detail_options(
            &root,
            revision,
            &self.vcs_runner(),
            params
                .get("include_patch")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        );
        serde_json::to_value(detail).map_err(|e| {
            (
                -32062,
                format!("failed to serialize vcs commit detail: {e}"),
            )
        })
    }

    fn on_vcs_compare(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.root.clone()?;
        let from_rev = params
            .get("from")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'from' revision parameter".to_string()))?;
        let to_rev = params
            .get("to")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'to' revision parameter".to_string()))?;
        let diff = vp_vcs::compare_with(&root, from_rev, to_rev, &self.vcs_runner());
        serde_json::to_value(diff)
            .map_err(|e| (-32062, format!("failed to serialize vcs compare: {e}")))
    }

    fn on_vcs_svn_compare(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.root.clone()?;
        let file = params
            .get("file")
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()
            .map_err(|e| (-32602, format!("Invalid SVN file query: {e}")))?;
        let result = vp_vcs::svn_compare::compare_options(
            &root,
            params.get("path").and_then(Value::as_str),
            params.get("from").and_then(Value::as_str),
            params.get("to").and_then(Value::as_str),
            file.as_ref(),
            &self.vcs_runner(),
        )
        .map_err(|error| (-32062, error))?;
        serde_json::to_value(result)
            .map_err(|error| (-32062, format!("cannot serialize SVN snapshots: {error}")))
    }

    fn on_vcs_blame(&self, params: &Value) -> Result<Value, (i32, String)> {
        if let Some(active) = params.get("active_file") {
            let file = active
                .as_str()
                .ok_or_else(|| (-32602, "Invalid active_file".into()))?;
            let path = Path::new(file);
            let line = params["line"]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .filter(|n| *n > 0 && path.is_absolute())
                .ok_or_else(|| {
                    (
                        -32602,
                        "Expected an absolute file and a one-based line".into(),
                    )
                })?;
            return Ok(json!(vp_vcs::git_line_history(
                path,
                line,
                &self.vcs_runner()
            )));
        }
        let root = self.root.clone()?;
        let path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let blame = vp_vcs::blame_with(&root, path, &self.vcs_runner());
        serde_json::to_value(blame)
            .map_err(|e| (-32062, format!("failed to serialize vcs blame: {e}")))
    }

    fn on_vcs_write(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.root.clone()?;
        let op_val = params
            .get("op")
            .cloned()
            .ok_or_else(|| (-32602, "missing 'op' parameter".to_string()))?;
        let op: WriteOp = serde_json::from_value(op_val)
            .map_err(|e| (-32602, format!("invalid vcs write op: {e}")))?;

        let mut req = WriteRequest::new(root, op);
        if let Some(arr) = params.get("paths").and_then(Value::as_array) {
            req.paths = arr
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect();
        }
        req.message = params
            .get("message")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        req.author = params
            .get("author")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        req.amend = params
            .get("amend")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        req.name = params
            .get("name")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        req.target = params
            .get("target")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        req.mode = params
            .get("mode")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        req.set_upstream = params
            .get("set_upstream")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        req.confirmed = params
            .get("confirmed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        req.credential_user = params
            .get("credential_user")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        req.credential_password = params
            .get("credential_password")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        if req.op == WriteOp::SvnIgnore {
            req.message = Some(
                vp_vcs::svn::ignore_property(
                    &req.root,
                    &req.paths,
                    req.name.as_deref(),
                    &self.vcs_runner(),
                )
                .map_err(|e| (-32063, e))?,
            );
        }
        if req.op == WriteOp::SvnBranch && req.confirmed {
            req.name = vp_vcs::info_with(&req.root, &self.vcs_runner()).url;
        }
        match vp_vcs::run_write_with(&req, &self.vcs_runner()) {
            Ok(outcome) => Ok(json!({
                "requires_confirmation": false,
                "outcome": outcome,
            })),
            Err(WriteError::ConfirmationRequired { op, prompt }) => Ok(json!({
                "requires_confirmation": true,
                "op": op,
                "prompt": prompt,
            })),
            Err(err) => Err((-32063, err.message())),
        }
    }
}

impl HostServer {
    fn on_fim_configure(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let fields = params
            .as_object()
            .ok_or_else(|| (-32602, "FIM configuration must be an object".to_string()))?;
        let mut staged = self.fim_settings.clone();
        if let Some(enabled) = fim_config_field(fields, "enabled")? {
            staged.enabled = enabled;
        }
        if let Some(protocol) = fim_config_field::<FimProtocol>(fields, "protocol")? {
            staged.protocol = protocol;
        }
        if let Some(endpoint) = fim_config_field::<String>(fields, "endpoint")? {
            staged.endpoint = endpoint.trim().to_string();
        }
        if let Some(model) = fim_config_field::<String>(fields, "model")? {
            staged.model = model.trim().to_string();
        }
        if let Some(timeout_ms) = fim_config_field(fields, "timeout_ms")? {
            staged.timeout_ms = timeout_ms;
        }
        if let Some(max_tokens) = fim_config_field::<u64>(fields, "max_tokens")? {
            staged.max_tokens = u32::try_from(max_tokens).unwrap_or(u32::MAX);
        }
        if let Some(api_key) = fim_config_field::<Option<FimApiKey>>(fields, "api_key")? {
            staged.api_key = api_key.filter(|key| !key.is_empty());
        }
        self.fim_settings = staged;
        // Invalidate any in-flight FIM HTTP completions against the previous configuration.
        self.fim_generation.fetch_add(1, Ordering::SeqCst);
        self.on_fim_status()
    }

    fn on_fim_status(&self) -> Result<Value, (i32, String)> {
        let unavailable = self.fim_settings.unavailable();
        Ok(json!({
            "enabled": self.fim_settings.enabled,
            "available": unavailable.is_none(),
            "protocol": self.fim_settings.protocol,
            "endpoint": self.fim_settings.endpoint,
            "model": self.fim_settings.model,
            "timeout_ms": self.fim_settings.timeout().as_millis() as u64,
            "max_tokens": self.fim_settings.token_budget(),
            "api_key_configured": self.fim_settings.api_key.as_ref().is_some_and(|k| !k.is_empty()),
            "reason": unavailable.map(|e| e.reason()),
        }))
    }

    /// Dispatches `host/fim.complete` off the serial JSON-RPC loop so slow or unresponsive FIM
    /// endpoints never block `host/ping`, `host/fs.*`, `host/pty.*`, or `host/shutdown`.
    ///
    /// Preserves the zero-thread default-off invariant by returning synchronously whenever FIM is
    /// disabled or incomplete.
    fn dispatch_fim_complete(&self, id: Option<Value>, params: &Value) -> Option<Value> {
        let req_id = id?;
        if let Some(err) = self.fim_settings.unavailable() {
            return reply_opt(
                Some(req_id),
                Ok(json!({
                    "ok": false,
                    "error_reason": err.reason(),
                })),
            );
        }

        // Bound concurrent in-flight HTTP threads against hung upstream servers.
        let prev = self.fim_in_flight.fetch_add(1, Ordering::SeqCst);
        if prev >= MAX_FIM_IN_FLIGHT {
            self.fim_in_flight.fetch_sub(1, Ordering::SeqCst);
            return reply_opt(
                Some(req_id),
                Ok(json!({
                    "ok": false,
                    "error_reason": "too many concurrent FIM requests",
                })),
            );
        }

        let my_gen = self.fim_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let prefix = params
            .get("prefix")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let suffix = params
            .get("suffix")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let settings = self.fim_settings.clone();
        let generation = Arc::clone(&self.fim_generation);
        let in_flight = Arc::clone(&self.fim_in_flight);
        let shutting_down = Arc::clone(&self.shutting_down);
        let notify = Arc::clone(&self.notify_sink);

        let worker_id = req_id.clone();
        let spawned = thread::Builder::new()
            .name(format!("vp-fim-{my_gen}"))
            .spawn(move || {
                struct InFlightGuard(Arc<AtomicUsize>);
                impl Drop for InFlightGuard {
                    fn drop(&mut self) {
                        self.0.fetch_sub(1, Ordering::SeqCst);
                    }
                }
                let _guard = InFlightGuard(in_flight);

                if generation.load(Ordering::SeqCst) != my_gen {
                    if !shutting_down.load(Ordering::SeqCst) {
                        notify(json!({
                            "jsonrpc": "2.0",
                            "id": worker_id,
                            "result": {
                                "ok": false,
                                "cancelled": true,
                                "error_reason": "superseded",
                            },
                        }));
                    }
                    return;
                }

                let req = CompletionRequest::new(&prefix, &suffix);
                let result = complete_with_transport(&settings, &req, &HttpTransport);

                if shutting_down.load(Ordering::SeqCst) {
                    return;
                }
                if generation.load(Ordering::SeqCst) != my_gen {
                    notify(json!({
                        "jsonrpc": "2.0",
                        "id": worker_id,
                        "result": {
                            "ok": false,
                            "cancelled": true,
                            "error_reason": "superseded",
                        },
                    }));
                    return;
                }

                let payload = match result {
                    Ok(completion) => json!({
                        "ok": true,
                        "completion": completion,
                    }),
                    Err(err) => json!({
                        "ok": false,
                        "error_reason": err.reason(),
                    }),
                };
                notify(json!({
                    "jsonrpc": "2.0",
                    "id": worker_id,
                    "result": payload,
                }));
            });

        if let Err(err) = spawned {
            self.fim_in_flight.fetch_sub(1, Ordering::SeqCst);
            return reply_opt(
                Some(req_id),
                Ok(json!({
                    "ok": false,
                    "error_reason": format!("failed to spawn FIM worker: {err}"),
                })),
            );
        }

        // Response will be delivered asynchronously via `notify_sink` under the shared stdout lock.
        None
    }

    fn on_pty_write(&self, params: &Value) -> Result<Value, (i32, String)> {
        let pty_id = params
            .get("pty_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'pty_id'".to_string()))?;
        let data = params
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'data'".to_string()))?;
        let written = self.pty.write(pty_id, data.as_bytes())?;
        Ok(json!({ "ok": true, "bytes": written }))
    }

    fn on_pty_resize(&self, params: &Value) -> Result<Value, (i32, String)> {
        let pty_id = params
            .get("pty_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'pty_id'".to_string()))?;
        let cols = params
            .get("cols")
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .ok_or_else(|| (-32602, "missing or invalid 'cols'".to_string()))?;
        let rows = params
            .get("rows")
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .ok_or_else(|| (-32602, "missing or invalid 'rows'".to_string()))?;
        self.pty.resize(pty_id, cols, rows)?;
        Ok(json!({ "ok": true, "cols": cols, "rows": rows }))
    }

    fn on_wave_register_backend(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let spec: ExternalBackendSpec = serde_json::from_value(params.clone()).map_err(|e| {
            (
                -32602,
                format!("invalid host/wave.registerBackend params: {e}"),
            )
        })?;
        let id = spec.id.clone();
        self.wave
            .register_backend(spec)
            .map_err(|e| (-32602, e.to_string()))?;
        Ok(json!({ "ok": true, "id": id }))
    }

    fn on_wave_open(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let raw_path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path'".to_string()))?;
        let mut path = resolve_file_uri_or_path(raw_path)?;
        if path.is_relative()
            && let Some(ws) = &self.workspace
        {
            path = Path::new(&ws.active_snapshot().root_dir).join(path);
        }
        let backend_id = params.get("backend_id").and_then(Value::as_str);
        let env_snap = self.env_snap.clone();
        let processes = Arc::clone(&self.processes);
        let summary = self
            .wave
            .open_with_spawner(
                &path,
                backend_id,
                |spec| {
                    env_snap.build_command(
                        Path::new(&spec.command),
                        &spec.args,
                        spec.env_mode,
                        None,
                        &spec.extra_env,
                    )
                },
                |cmd| processes.spawn_managed_child(cmd),
            )
            .map_err(|e| (-32000, e.to_string()))?;
        serde_json::to_value(summary)
            .map_err(|e| (-32000, format!("failed to serialize wave summary: {e}")))
    }

    fn on_wave_list_scopes(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let session_id = params
            .get("session_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'session_id'".to_string()))?;
        let parent_path = params.get("parent_path").and_then(Value::as_str);
        let scopes = self
            .wave
            .list_scopes(session_id, parent_path)
            .map_err(|e| (-32000, e.to_string()))?;
        Ok(json!({ "scopes": scopes }))
    }

    fn on_wave_list_signals(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let session_id = params
            .get("session_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'session_id'".to_string()))?;
        let scope_path = params.get("scope_path").and_then(Value::as_str);
        let filter = params.get("filter").and_then(Value::as_str);
        let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(200)
            .clamp(1, 5000) as usize;
        let (total, signals) = self
            .wave
            .list_signals(session_id, scope_path, filter, offset, limit)
            .map_err(|e| (-32000, e.to_string()))?;
        Ok(json!({ "total": total, "signals": signals }))
    }

    fn on_wave_query_values(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let session_id = params
            .get("session_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'session_id'".to_string()))?;
        let paths: Vec<String> = params
            .get("paths")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .ok_or_else(|| (-32602, "missing 'paths' array".to_string()))?;
        let time_ps = parse_u64_flexible(params.get("time_ps"), "time_ps")?;
        let scope_map: Option<ScopePrefixMap> = params
            .get("scope_map")
            .filter(|v| !v.is_null())
            .map(|v| {
                serde_json::from_value(v.clone())
                    .map_err(|e| (-32602, format!("invalid 'scope_map': {e}")))
            })
            .transpose()?;
        let format: ValueFormat = params
            .get("format")
            .filter(|v| !v.is_null())
            .map(|v| {
                serde_json::from_value(v.clone())
                    .map_err(|e| (-32602, format!("invalid 'format': {e}")))
            })
            .transpose()?
            .unwrap_or_default();

        let values = self
            .wave
            .query_values_at_time(session_id, &paths, time_ps, scope_map.as_ref(), format)
            .map_err(|e| (-32000, e.to_string()))?;
        Ok(json!({
            "session_id": session_id,
            "time_ps": time_ps,
            "values": values,
        }))
    }

    fn on_wave_query_viewport_lod(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let session_id = params
            .get("session_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'session_id'".to_string()))?;
        let paths: Vec<String> = params
            .get("paths")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .ok_or_else(|| (-32602, "missing 'paths' array".to_string()))?;
        let start_time_ps = parse_u64_flexible(params.get("start_time_ps"), "start_time_ps")?;
        let end_time_ps = parse_u64_flexible(params.get("end_time_ps"), "end_time_ps")?;
        if end_time_ps < start_time_ps {
            return Err((-32602, "end_time_ps must be >= start_time_ps".to_string()));
        }
        let pixel_width = params
            .get("pixel_width")
            .and_then(Value::as_u64)
            .unwrap_or(512)
            .clamp(1, 4096) as u32;
        let scope_map: Option<ScopePrefixMap> = params
            .get("scope_map")
            .filter(|v| !v.is_null())
            .map(|v| {
                serde_json::from_value(v.clone())
                    .map_err(|e| (-32602, format!("invalid 'scope_map': {e}")))
            })
            .transpose()?;
        let format: ValueFormat = params
            .get("format")
            .filter(|v| !v.is_null())
            .map(|v| {
                serde_json::from_value(v.clone())
                    .map_err(|e| (-32602, format!("invalid 'format': {e}")))
            })
            .transpose()?
            .unwrap_or_default();

        let requested = params
            .get("stream_id")
            .filter(|value| !value.is_null())
            .map(|value| {
                value
                    .as_u64()
                    .and_then(|id| u32::try_from(id).ok())
                    .ok_or_else(|| (-32602, "stream_id out of u32 range".to_string()))
            })
            .transpose()?;
        let stream = self
            .streams
            .reserve(requested, &self.next_wave_stream_id, 20_000)?;
        let stream_id = stream.id;
        let include_inline_bytes = params
            .get("include_inline_bytes")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let req = ViewportLodRequest {
            paths,
            start_time_ps,
            end_time_ps,
            pixel_width,
            scope_map,
            format,
        };
        let (frame, bytes) = self
            .wave
            .query_viewport_lod(session_id, &req)
            .map_err(|e| (-32000, e.to_string()))?;

        let delivered_via_binary_pipe = if let Some(sink) = &self.binary_sink {
            sink(BinaryFrame {
                header: BinaryFrameHeader {
                    stream_id,
                    flags: FLAG_END_OF_STREAM,
                    payload_len: u32::try_from(bytes.len()).unwrap_or(0),
                },
                payload: bytes.clone(),
            });
            true
        } else {
            false
        };

        let mut res = json!({
            "session_id": session_id,
            "stream_id": stream_id,
            "delivered_via_binary_pipe": delivered_via_binary_pipe,
            "byte_len": bytes.len(),
            "signal_count": frame.tracks.len(),
            "bucket_count": frame.bucket_count,
            "start_time_ps": frame.start_time_ps,
            "end_time_ps": frame.end_time_ps,
        });
        if include_inline_bytes {
            res["payload_bytes"] = json!(bytes);
        }
        Ok(res)
    }
}

fn parse_u64_flexible(val: Option<&Value>, field: &str) -> Result<u64, (i32, String)> {
    let v = val.ok_or_else(|| (-32602, format!("missing '{field}'")))?;
    if let Some(n) = v.as_u64() {
        return Ok(n);
    }
    if let Some(s) = v.as_str() {
        return s.trim().parse::<u64>().map_err(|_| {
            (
                -32602,
                format!("invalid unsigned integer for '{field}': '{s}'"),
            )
        });
    }
    Err((
        -32602,
        format!("invalid '{field}': expected u64 or decimal string"),
    ))
}

/// Runs VCS commands strictly inside `HostCleanEnv` so host `git`/`svn` never see bundled glibc.
struct HostCleanVcsRunner<'a> {
    line_processes: Option<&'a ProcessGroups>,
    env_snap: &'a HostEnvSnapshot,
}

impl CommandRunner for HostCleanVcsRunner<'_> {
    fn decode_source(&self, bytes: &[u8]) -> Result<String, String> {
        TextEncoding::decode(bytes, None)
            .map(|(_, _, text)| text.into_owned())
            .map_err(str::to_owned)
    }

    fn run(
        &self,
        program: &str,
        working_tree: &Path,
        args: &[String],
    ) -> Result<CommandOutput, String> {
        ensure_read_only(program, args)?;
        let mut extra_env = BTreeMap::new();
        extra_env.insert("GIT_TERMINAL_PROMPT".to_string(), "0".to_string());
        let mut cmd = self.env_snap.build_command(
            Path::new(program),
            args,
            ExecEnvMode::HostClean,
            None,
            &extra_env,
        );
        cmd.current_dir(working_tree);
        if let Some(processes) = self.line_processes {
            let bytes = processes
                .read_bounded(&mut cmd, 8 * 1024 * 1024, Duration::from_secs(5))
                .map_err(|e| e.to_string())?;
            return Ok(CommandOutput {
                success: true,
                stdout: self.decode_stdout(program, args, &bytes)?,
                stderr: String::new(),
            });
        }
        let out = cmd
            .output()
            .map_err(|e| format!("cannot run {program}: {e}"))?;
        Ok(CommandOutput {
            success: out.status.success(),
            stdout: self.decode_stdout(program, args, &out.stdout)?,
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        })
    }
}

impl WriteRunner for HostCleanVcsRunner<'_> {
    fn run_write(&self, inv: &WriteInvocation) -> Result<CommandOutput, String> {
        ensure_write_allowed(inv.program, &inv.args)?;
        let mut extra_env = BTreeMap::new();
        for (k, v) in &inv.env {
            extra_env.insert(k.clone(), v.clone());
        }
        let mut cmd = self.env_snap.build_command(
            Path::new(inv.program),
            &inv.args,
            ExecEnvMode::HostClean,
            None,
            &extra_env,
        );
        cmd.current_dir(&inv.working_tree);
        let out = cmd
            .output()
            .map_err(|e| format!("cannot run {}: {e}", inv.program))?;
        Ok(CommandOutput {
            success: out.status.success(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        })
    }
}

fn resolve_file_uri_or_path(raw: &str) -> Result<PathBuf, (i32, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err((-32602, "file path must not be empty".to_string()));
    }
    if let Some(rest) = trimmed.strip_prefix("file://") {
        Ok(PathBuf::from(rest))
    } else if trimmed.contains("://") {
        Err((-32602, format!("unsupported URI scheme: {trimmed}")))
    } else {
        Ok(PathBuf::from(trimmed))
    }
}

fn fim_config_field<'a, T: serde::Deserialize<'a>>(
    fields: &'a serde_json::Map<String, Value>,
    name: &str,
) -> Result<Option<T>, (i32, String)> {
    fields
        .get(name)
        .map(T::deserialize)
        .transpose()
        .map_err(|_| (-32602, format!("invalid FIM {name}")))
}

fn tool_found(source: ResolutionStage, path: &Path, env_var: Option<&str>) -> Value {
    let note = match source {
        ResolutionStage::Explicit => "Resolved from explicit setting".to_string(),
        ResolutionStage::PlatformBundled => "Resolved from platform bundle".to_string(),
        ResolutionStage::PluginPack => "Resolved from offline plugin pack".to_string(),
        ResolutionStage::LocalCheckout => "Resolved from local checkout".to_string(),
        ResolutionStage::HostPath => "Resolved from host PATH".to_string(),
        ResolutionStage::Env => format!(
            "Resolved from environment variable {}",
            env_var.unwrap_or_default()
        ),
    };
    json!({
        "available": true,
        "source": source.as_str(),
        "resolved_path": path.to_string_lossy(),
        "note": note,
    })
}

fn is_tool_name(name: &str) -> bool {
    Path::new(name)
        .file_name()
        .is_some_and(|file_name| file_name == name)
}

fn first_executable(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;

    candidates.into_iter().find_map(|path| {
        let metadata = path.metadata().ok()?;
        if metadata.is_file() && metadata.permissions().mode() & 0o111 != 0 {
            return path.canonicalize().ok();
        }
        None
    })
}

fn find_on_path(bin_name: &str) -> Option<PathBuf> {
    let original = std::env::var_os("VP_ORIG_PATH");
    let path_env = if std::env::var_os("VP_ENV_SNAPSHOT_TAKEN").is_some() {
        original.filter(|path| !path.is_empty())
    } else {
        original.or_else(|| std::env::var_os("PATH"))
    }?;
    first_executable(std::env::split_paths(&path_env).map(|dir| dir.join(bin_name)))
}

/// Runs the blocking control-plane JSON-RPC loop and optional binary echo/stream listener.
pub fn serve_host_loop<R, W, BR, BW>(
    mut control_in: R,
    control_out: W,
    binary_in: Option<BR>,
    binary_out: Option<BW>,
    vp_root: Option<PathBuf>,
) -> io::Result<()>
where
    R: BufRead + Send + 'static,
    W: Write + Send + 'static,
    BR: Read + Send + 'static,
    BW: Write + Send + 'static,
{
    let out_writer = Arc::new(Mutex::new(BufWriter::new(control_out)));
    let notify_writer = Arc::clone(&out_writer);
    let notify_sink: NotifySink = Arc::new(move |msg: Value| {
        if let Ok(mut w) = notify_writer.lock() {
            let _ = write_jsonrpc_frame(&mut *w, &msg);
        }
    });

    let binary_sink: Option<BinarySink> = binary_out.map(|bw| {
        let bin_writer = Arc::new(Mutex::new(BufWriter::new(bw)));
        let sink: BinarySink = Arc::new(move |frame: BinaryFrame| {
            if let Ok(mut w) = bin_writer.lock() {
                let _ = write_binary_frame(&mut *w, &frame);
            }
        });
        sink
    });

    let server = HostServer::new(vp_root, notify_sink, binary_sink.clone());

    // Optional inbound binary channel handler:
    // - stream_id == 0 acts as a binary loopback echo for E2E verification.
    // - stream_id >= 1000 routes raw keyboard bytes directly to the matching PTY master.
    if let Some(mut bin_reader) = binary_in {
        let bsink = binary_sink;
        let pty_mgr = server.pty_manager();
        let _ = thread::Builder::new()
            .name("vp-binary-rx".to_string())
            .spawn(move || {
                while let Ok(Some(frame)) = read_binary_frame(&mut bin_reader) {
                    if frame.header.stream_id == 0 {
                        if let Some(sink) = &bsink {
                            sink(frame);
                        }
                    } else {
                        let _ = pty_mgr.write_by_stream_id(frame.header.stream_id, &frame.payload);
                    }
                }
            });
    }

    run_control_loop(
        server,
        move || read_jsonrpc_frame(&mut control_in).map(|msg| msg.map(MuxFrame::Control)),
        move |response| {
            let mut writer = out_writer.lock().unwrap_or_else(|e| e.into_inner());
            write_jsonrpc_frame(&mut *writer, response)
        },
        None,
    )
}

/// Runs the single-channel multiplexed stdio loop (`vplatform-host serve --stdio-mux`) designed
/// for zero-port remote SSH tunnels (`ssh -T <host> vplatform-host serve --stdio-mux`) and Tauri
/// IPC shells where only one bidirectional `stdin`/`stdout` pipe exists.
///
/// Reuses 100% of `HostServer` RPC handlers and Rust services with 0 plugin or service changes.
pub fn serve_host_mux_loop<R, W>(
    mut mux_in: R,
    mux_out: W,
    vp_root: Option<PathBuf>,
) -> io::Result<()>
where
    R: BufRead + Send + 'static,
    W: Write + Send + 'static,
{
    let out_writer = Arc::new(Mutex::new(BufWriter::new(mux_out)));

    let notify_writer = Arc::clone(&out_writer);
    let notify_sink: NotifySink = Arc::new(move |msg: Value| {
        if let Ok(mut w) = notify_writer.lock() {
            let _ = write_mux_control(&mut *w, &msg);
        }
    });

    let bin_writer = Arc::clone(&out_writer);
    let binary_sink: BinarySink = Arc::new(move |frame: BinaryFrame| {
        if let Ok(mut w) = bin_writer.lock() {
            let _ = write_mux_binary(&mut *w, &frame);
        }
    });

    let server = HostServer::new(vp_root, notify_sink, Some(Arc::clone(&binary_sink)));
    run_control_loop(
        server,
        move || read_mux_frame(&mut mux_in),
        move |response| {
            let mut writer = out_writer.lock().unwrap_or_else(|e| e.into_inner());
            write_mux_control(&mut *writer, response)
        },
        Some(binary_sink),
    )
}

fn run_control_loop(
    mut server: HostServer,
    mut read_frame: impl FnMut() -> io::Result<Option<MuxFrame>> + Send + 'static,
    mut write_response: impl FnMut(&Value) -> io::Result<()> + Send + 'static,
    binary_sink: Option<BinarySink>,
) -> io::Result<()> {
    enum ControlEnd {
        Input(io::Result<Instant>),
        Dispatch(io::Result<()>),
    }

    let (frames_tx, frames_rx) = mpsc::sync_channel(256);
    let (finished_tx, finished_rx) = mpsc::channel();
    let reader_done = finished_tx.clone();
    let shutting_down = Arc::clone(&server.shutting_down);
    let processes = Arc::clone(&server.processes);
    let abort_dispatch = Arc::new(AtomicBool::new(false));
    let reader_abort = Arc::clone(&abort_dispatch);
    let dispatcher_abort = Arc::clone(&abort_dispatch);
    // Bounded, read-only requests can bypass long analysis and VCS calls. Keep
    // ordinary reads (including pre-save checks) ordered with writes in dispatch.
    let (browse_tx, browse_rx) = mpsc::sync_channel::<Value>(8);
    let browse_sink = Arc::clone(&server.notify_sink);
    let published_tree = Arc::clone(&server.published_tree);
    let browse_worker = thread::Builder::new()
        .name("vp-browse".into())
        .spawn(move || {
            for msg in browse_rx {
                let method = msg["method"].as_str().unwrap_or_default();
                let result = if method == "host/fs.readText" {
                    HostServer::on_fs_read_text(&msg["params"])
                } else {
                    HostServer::list_workspace(&published_tree, method, &msg["params"])
                };
                if let Some(response) = reply_opt(msg.get("id").cloned(), result) {
                    browse_sink(response);
                }
            }
        })?;
    // Keep reading while a sidecar request, PTY write, or response write waits in the dispatcher.
    thread::Builder::new()
        .name("vp-control-rx".to_string())
        .spawn(move || {
            let result = loop {
                let frame = match read_frame() {
                    Ok(Some(frame)) => frame,
                    Ok(None) => break Ok(Instant::now() + Duration::from_millis(800)),
                    Err(error) => break Err(error),
                };
                let frame = match frame {
                    MuxFrame::Control(msg)
                        if (msg["method"] == "host/fs.readText"
                            && msg["params"]["independent"] == true)
                            || (msg["params"]["snapshot_id"].is_string()
                                && (msg["method"] == "host/workspace.listDir"
                                    || (msg["method"] == "host/workspace.listFiles"
                                        && msg["params"]["max_depth"] == 0))) =>
                    {
                        match browse_tx.try_send(msg) {
                            Ok(()) => continue,
                            Err(
                                mpsc::TrySendError::Full(msg)
                                | mpsc::TrySendError::Disconnected(msg),
                            ) => MuxFrame::Control(msg),
                        }
                    }
                    other => other,
                };
                match frames_tx.try_send(frame) {
                    Ok(()) => {}
                    Err(mpsc::TrySendError::Disconnected(_)) => return,
                    Err(mpsc::TrySendError::Full(_)) => {
                        break Err(io::Error::other("host input queue is full"));
                    }
                }
            };
            if result.is_err() {
                reader_abort.store(true, Ordering::SeqCst);
            }
            // Publish the input outcome before dropping the queue's sender and waking dispatch.
            drop(reader_done.send(ControlEnd::Input(result)));
        })?;

    thread::Builder::new()
        .name("vp-control-dispatch".to_string())
        .spawn(move || {
            let result = (|| {
                for frame in frames_rx {
                    if dispatcher_abort.load(Ordering::SeqCst) {
                        break;
                    }
                    match frame {
                        MuxFrame::Control(msg) => {
                            let (response, should_exit) = server.handle_message(msg);
                            if let Some(response) = response
                                && !dispatcher_abort.load(Ordering::SeqCst)
                            {
                                write_response(&response)?;
                            }
                            if should_exit {
                                // An explicit shutdown does not require the client to close stdin.
                                return Ok(());
                            }
                        }
                        MuxFrame::Binary(frame) => {
                            if frame.header.stream_id == 0 {
                                if let Some(sink) = &binary_sink {
                                    sink(frame);
                                }
                            } else {
                                server
                                    .pty
                                    .write_by_stream_id(frame.header.stream_id, &frame.payload);
                            }
                        }
                    }
                }
                // The input thread has closed both queues. Drain accepted reads on EOF.
                drop(browse_worker.join());
                Ok(())
            })();
            drop(finished_tx.send(ControlEnd::Dispatch(result)));
            server.shutdown();
        })?;

    let first_end = finished_rx.recv().map_err(io::Error::other);
    shutting_down.store(true, Ordering::SeqCst);
    // Cancel supervised work immediately. Only clean EOF allows parsed requests to drain.
    processes.shutdown();
    let result = match first_end? {
        ControlEnd::Dispatch(result) => result,
        ControlEnd::Input(Err(error)) => Err(error),
        ControlEnd::Input(Ok(deadline)) => {
            match finished_rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(ControlEnd::Dispatch(result)) => result,
                Err(mpsc::RecvTimeoutError::Timeout) => Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "control requests did not finish before the stdin EOF deadline",
                )),
                Ok(ControlEnd::Input(_)) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    Err(io::Error::other("control dispatcher did not finish"))
                }
            }
        }
    };
    abort_dispatch.store(true, Ordering::SeqCst);
    result.or_else(|error| {
        if error.kind() == io::ErrorKind::BrokenPipe {
            Ok(())
        } else {
            Err(error)
        }
    })
}

fn reply_opt(id: Option<Value>, res: Result<Value, (i32, String)>) -> Option<Value> {
    let req_id = id?;
    match res {
        Ok(result) => Some(json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": result,
        })),
        Err((code, message)) => Some(rpc_error(req_id, code, &message)),
    }
}

fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        }
    })
}

fn write_temp_file(path: &Path, bytes: &[u8], restrictive_initial_mode: bool) -> io::Result<()> {
    #[cfg(unix)]
    if restrictive_initial_mode {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        f.write_all(bytes)?;
        return f.flush();
    }
    let _ = restrictive_initial_mode;
    std::fs::write(path, bytes)
}
