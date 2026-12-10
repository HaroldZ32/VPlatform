//! Dual-channel JSON-RPC 2.0 host server for `vplatform-host`.

use crate::HOST_VERSION;
use crate::discovery::{DiscoveryReport, default_search_roots, discover_plugins};
use crate::env_isolation::HostEnvSnapshot;
use crate::pty::{PtyManager, PtySpawnRequest};
use crate::supervisor::{DaemonSupervisor, DynamicDaemonSpec, NotifySink};
use crate::sys_unix::{count_listening_tcp_sockets, inspect_self_loader_maps};
use crate::tasks::{BinarySink, TaskRunner, TaskSpawnRequest};
use semver::Version;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{self, BufRead, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use vp_fim::{
    ApiKey as FimApiKey, CompletionRequest, FimSettings, HttpTransport, Protocol as FimProtocol,
    complete_with_transport,
};
use vp_protocol::{
    BinaryFrame, BinaryFrameHeader, ExecEnvMode, FLAG_END_OF_STREAM, MuxFrame, read_binary_frame,
    read_jsonrpc_frame, read_mux_frame, write_binary_frame, write_jsonrpc_frame, write_mux_binary,
    write_mux_control,
};
use vp_search::{TreeOptions, replace_in_files, search_tree};
use vp_vcs::runner::{CommandOutput, CommandRunner, ensure_read_only};
use vp_vcs::write::{
    WriteError, WriteInvocation, WriteOp, WriteRequest, WriteRunner, ensure_write_allowed,
};
use vp_wave::{
    ExternalBackendSpec, ScopePrefixMap, ValueFormat, ViewportLodRequest, WaveSessionManager,
};
use vp_workspace::{Env as WorkspaceEnv, WorkspaceSession};

const MAX_FIM_IN_FLIGHT: usize = 4;

/// Core engine-neutral host state handling JSON-RPC requests over `stdin/stdout`.
pub struct HostServer {
    vp_root: Option<PathBuf>,
    host_version: Version,
    env_snap: HostEnvSnapshot,
    notify_sink: NotifySink,
    binary_sink: Option<BinarySink>,
    discovery: DiscoveryReport,
    supervisor: DaemonSupervisor,
    tasks: TaskRunner,
    pty: Arc<PtyManager>,
    wave: WaveSessionManager,
    next_wave_stream_id: AtomicU32,
    workspace: Option<WorkspaceSession>,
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
        let supervisor = DaemonSupervisor::new(env_snap.clone(), Arc::clone(&notify_sink));
        let tasks = TaskRunner::new(
            env_snap.clone(),
            Arc::clone(&notify_sink),
            binary_sink.clone(),
        );
        let pty = Arc::new(PtyManager::new(
            env_snap.clone(),
            Arc::clone(&notify_sink),
            binary_sink.clone(),
        ));
        Self {
            vp_root,
            host_version,
            env_snap,
            notify_sink,
            binary_sink,
            discovery,
            supervisor,
            tasks,
            pty,
            wave: WaveSessionManager::new(),
            next_wave_stream_id: AtomicU32::new(20_000),
            workspace: None,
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
                let res = self.on_daemon_request(&params);
                (reply_opt(id, res), false)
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
                let stopped = self.supervisor.stop(daemon_id);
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
                let cancelled = self.tasks.cancel(task_id);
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
            "host/workspace.reload" => {
                let res = self.on_workspace_reload();
                (reply_opt(id, res), false)
            }
            "host/workspace.updateVariables" => {
                let res = self.on_workspace_update_variables(&params);
                (reply_opt(id, res), false)
            }
            "host/workspace.listFiles" => {
                let res = self.on_workspace_list_files(&params);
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
                let res = self.on_fs_read_text(&params);
                (reply_opt(id, res), false)
            }
            "host/fs.writeText" => {
                let res = self.on_fs_write_text(&params);
                (reply_opt(id, res), false)
            }
            "host/tool.resolve" => {
                let res = self.on_tool_resolve(&params);
                (reply_opt(id, res), false)
            }
            "host/search.query" => {
                let res = self.on_search_query(&params);
                (reply_opt(id, res), false)
            }
            "host/search.replace" => {
                let res = self.on_search_replace(&params);
                (reply_opt(id, res), false)
            }
            "host/vcs.status" => {
                let res = self.on_vcs_status(&params);
                (reply_opt(id, res), false)
            }
            "host/vcs.diff" => {
                let res = self.on_vcs_diff(&params);
                (reply_opt(id, res), false)
            }
            "host/vcs.log" => {
                let res = self.on_vcs_log(&params);
                (reply_opt(id, res), false)
            }
            "host/vcs.blame" => {
                let res = self.on_vcs_blame(&params);
                (reply_opt(id, res), false)
            }
            "host/vcs.write" => {
                let res = self.on_vcs_write(&params);
                (reply_opt(id, res), false)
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
        self.wave.close_all();
        self.pty.shutdown_all();
        self.tasks.shutdown_all();
        self.supervisor.shutdown_all();
    }

    fn on_daemon_ensure_started(&self, params: &Value) -> Result<Value, (i32, String)> {
        if let Some(daemon_id) = params.get("daemon_id").and_then(Value::as_str)
            && params.get("command").is_none()
            && let Some((plugin_id, short_id)) = daemon_id.split_once(':')
            && let Some(plugin) = self.discovery.active.iter().find(|p| p.id == plugin_id)
            && let Some(dm) = plugin.manifest.daemons.iter().find(|d| d.id == short_id)
        {
            let spec = DynamicDaemonSpec {
                daemon_id: daemon_id.to_string(),
                plugin_id: Some(plugin.id.clone()),
                command: dm.command.clone(),
                args: dm.args.clone(),
                cwd: Some(plugin.root_dir.to_string_lossy().into_owned()),
                env_mode: dm.env_mode,
                extra_env: BTreeMap::new(),
                transport: dm.transport,
                framing: dm.framing,
            };
            return self
                .supervisor
                .ensure_started(&spec, &self.discovery.active);
        }

        let spec: DynamicDaemonSpec = serde_json::from_value(params.clone())
            .map_err(|e| (-32602, format!("invalid daemon spec: {e}")))?;
        self.supervisor
            .ensure_started(&spec, &self.discovery.active)
    }

    fn on_daemon_request(&self, params: &Value) -> Result<Value, (i32, String)> {
        let daemon_id = params
            .get("daemon_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'daemon_id'".to_string()))?;
        let method = params
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'method'".to_string()))?;
        let inner_params = params.get("params").cloned().unwrap_or(Value::Null);
        self.supervisor.request(daemon_id, method, inner_params)
    }

    fn on_daemon_notify(&self, params: &Value) -> Result<Value, (i32, String)> {
        let daemon_id = params
            .get("daemon_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'daemon_id'".to_string()))?;
        let method = params
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'method'".to_string()))?;
        let inner_params = params.get("params").cloned().unwrap_or(Value::Null);
        self.supervisor.notify(daemon_id, method, inner_params)?;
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

    fn emit_workspace_snapshot(&self, snapshot: &vp_workspace::TargetSnapshot) {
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

        let session = WorkspaceSession::open(
            path,
            target_name,
            runtime_vars,
            WorkspaceEnv::from_process(),
        );
        let result = session.open_result();
        self.emit_workspace_snapshot(&result.snapshot);
        self.workspace = Some(session);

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

    fn on_workspace_reload(&mut self) -> Result<Value, (i32, String)> {
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let result = session.reload();
        self.emit_workspace_snapshot(&result.snapshot);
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

    fn on_workspace_list_files(&self, params: &Value) -> Result<Value, (i32, String)> {
        let max_depth = params
            .get("max_depth")
            .or_else(|| params.get("maxDepth"))
            .and_then(Value::as_u64)
            .map_or(8, |v| v as usize);
        let session = self
            .workspace
            .as_ref()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        let listing = session.list_files(max_depth);
        serde_json::to_value(&listing)
            .map_err(|e| (-32000, format!("failed to serialize workspace files: {e}")))
    }

    fn on_workspace_poll_hot_reload(&mut self) -> Result<Value, (i32, String)> {
        let session = self
            .workspace
            .as_mut()
            .ok_or_else(|| (-32041, "no active workspace open".to_string()))?;
        if let Some(report) = session.poll_watched_assets() {
            let changed_val = serde_json::to_value(&report.changed_assets).unwrap_or(Value::Null);
            let assets_notif = json!({
                "jsonrpc": "2.0",
                "method": "workspace/assetsReloaded",
                "params": {
                    "snapshotId": report.result.snapshot.snapshot_id,
                    "targetName": report.result.snapshot.target_name,
                    "changedAssets": changed_val,
                }
            });
            (self.notify_sink)(assets_notif);
            self.emit_workspace_snapshot(&report.result.snapshot);
            Ok(json!({
                "reloaded": true,
                "changedAssets": report.changed_assets,
                "snapshot": report.result.snapshot,
                "targets": report.result.targets,
                "watchedAssets": report.watched_assets,
            }))
        } else {
            Ok(json!({
                "reloaded": false,
                "changedAssets": [],
                "watchedAssets": session.watched_assets(),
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

    fn on_fs_read_text(&self, params: &Value) -> Result<Value, (i32, String)> {
        const MAX_TEXT_FILE_BYTES: u64 = 64 * 1024 * 1024;
        let raw_path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let path = resolve_file_uri_or_path(raw_path)?;
        let meta = std::fs::metadata(&path)
            .map_err(|e| (-32043, format!("cannot stat '{}': {e}", path.display())))?;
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
        let text = std::fs::read_to_string(&path).map_err(|e| {
            (
                -32045,
                format!("failed to read UTF-8 file '{}': {e}", path.display()),
            )
        })?;
        let canon = std::fs::canonicalize(&path).unwrap_or(path);
        let line_count = text.lines().count().max(1);
        let bytes = text.len();
        let path_str = canon.to_string_lossy().into_owned();
        Ok(json!({
            "path": path_str,
            "uri": format!("file://{path_str}"),
            "text": text,
            "bytes": bytes,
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
        let existing_perms = std::fs::metadata(&path).ok().map(|m| m.permissions());
        // Atomic write via sibling temp file + rename so crashes never truncate source files.
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("buffer");
        let tmp_path = parent.join(format!(".{file_name}.vplatform-tmp-{}", std::process::id()));
        write_temp_file(&tmp_path, text.as_bytes(), existing_perms.is_some()).map_err(|e| {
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
            "bytes": text.len(),
        }))
    }

    fn on_tool_resolve(&self, params: &Value) -> Result<Value, (i32, String)> {
        let explicit_path = params.get("explicit_path").and_then(Value::as_str);
        let env_var = params.get("env_var").and_then(Value::as_str);
        let plugin_id = params.get("plugin_id").and_then(Value::as_str);
        let bundled_relpath = params.get("bundled_relpath").and_then(Value::as_str);
        let path_name = params.get("path_name").and_then(Value::as_str);

        // Unified resolution precedence:
        // explicit > platform-bundled > plugin-pack > local-checkout > host-path > env
        if let Some(exp) = explicit_path.filter(|s| !s.trim().is_empty()) {
            let p = PathBuf::from(exp);
            if p.is_file() {
                return Ok(tool_found("explicit", &p, "Resolved from explicit setting"));
            }
        }

        if let Some(rel) = bundled_relpath.filter(|s| !s.trim().is_empty()) {
            if let Some(pid) = plugin_id
                && let Some(plugin) = self.discovery.active.iter().find(|p| p.id == pid)
            {
                let candidate = plugin.root_dir.join(rel);
                if candidate.is_file() {
                    return Ok(tool_found(
                        "platform-bundled",
                        &candidate,
                        "Resolved from plugin bundle directory",
                    ));
                }
            }
            if let Some(vp_root) = &self.vp_root {
                if let Some(pid) = plugin_id {
                    let pack = vp_root.join("tools").join("packs").join(pid).join(rel);
                    if pack.is_file() {
                        return Ok(tool_found(
                            "plugin-pack",
                            &pack,
                            "Resolved from offline plugin pack",
                        ));
                    }
                }
                let root_candidate = vp_root.join(rel);
                if root_candidate.is_file() {
                    return Ok(tool_found(
                        "platform-bundled",
                        &root_candidate,
                        "Resolved from platform bundle root",
                    ));
                }
            }
        }

        if let Some(bin_name) = path_name.filter(|s| !s.trim().is_empty())
            && let Some(found) = find_on_path(bin_name)
        {
            return Ok(tool_found("host-path", &found, "Resolved from host PATH"));
        }

        if let Some(var_name) = env_var.filter(|s| !s.trim().is_empty())
            && let Ok(val) = std::env::var(var_name)
        {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                let p = PathBuf::from(trimmed);
                if p.is_file() {
                    return Ok(tool_found(
                        "env",
                        &p,
                        &format!("Resolved from environment variable {var_name}"),
                    ));
                }
            }
        }

        Ok(json!({
            "available": false,
            "source": "missing",
            "resolved_path": null,
            "note": "Optional tool binary not found in explicit, bundled, pack, PATH, or env locations",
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
        let outcome = search_tree(&root, query, &opts).map_err(|e| (-32060, e.to_string()))?;
        let total = outcome.hits.len();
        let page_hits: Vec<_> = outcome.hits.into_iter().skip(offset).take(limit).collect();
        Ok(json!({
            "total": total,
            "offset": offset,
            "hits": page_hits,
            "summary": outcome.summary,
        }))
    }

    fn on_search_replace(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.resolve_root_param(params)?;
        let query = params
            .get("query")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'query' parameter".to_string()))?;
        let replacement = params
            .get("replacement")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'replacement' parameter".to_string()))?;
        let dry_run = params
            .get("dry_run")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let expected_total = params
            .get("expected_total_matches")
            .and_then(Value::as_u64)
            .map(|v| v as usize);
        let opts = self.build_tree_options(params);
        let outcome = replace_in_files(&root, query, replacement, &opts, dry_run, expected_total)
            .map_err(|e| (-32061, e.to_string()))?;
        serde_json::to_value(outcome)
            .map_err(|e| (-32061, format!("failed to serialize replace outcome: {e}")))
    }

    fn vcs_runner(&self) -> HostCleanVcsRunner<'_> {
        HostCleanVcsRunner {
            env_snap: &self.env_snap,
        }
    }

    fn on_vcs_status(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.resolve_root_param(params)?;
        let st = vp_vcs::status_with(&root, &self.vcs_runner());
        serde_json::to_value(st)
            .map_err(|e| (-32062, format!("failed to serialize vcs status: {e}")))
    }

    fn on_vcs_diff(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.resolve_root_param(params)?;
        let path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let diff = vp_vcs::file_diff_with(&root, path, &self.vcs_runner());
        serde_json::to_value(diff)
            .map_err(|e| (-32062, format!("failed to serialize vcs diff: {e}")))
    }

    fn on_vcs_log(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.resolve_root_param(params)?;
        let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
        let page = vp_vcs::log_page_with(&root, offset, limit, &self.vcs_runner());
        serde_json::to_value(page)
            .map_err(|e| (-32062, format!("failed to serialize vcs log: {e}")))
    }

    fn on_vcs_blame(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.resolve_root_param(params)?;
        let path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'path' parameter".to_string()))?;
        let blame = vp_vcs::blame_with(&root, path, &self.vcs_runner());
        serde_json::to_value(blame)
            .map_err(|e| (-32062, format!("failed to serialize vcs blame: {e}")))
    }

    fn on_vcs_write(&self, params: &Value) -> Result<Value, (i32, String)> {
        let root = self.resolve_root_param(params)?;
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

    fn on_fim_configure(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        if let Some(enabled) = params.get("enabled").and_then(Value::as_bool) {
            self.fim_settings.enabled = enabled;
        }
        if let Some(proto) = params.get("protocol") {
            let parsed: FimProtocol = serde_json::from_value(proto.clone())
                .map_err(|e| (-32602, format!("invalid FIM protocol: {e}")))?;
            self.fim_settings.protocol = parsed;
        }
        if let Some(ep) = params.get("endpoint").and_then(Value::as_str) {
            self.fim_settings.endpoint = ep.trim().to_string();
        }
        if let Some(model) = params.get("model").and_then(Value::as_str) {
            self.fim_settings.model = model.trim().to_string();
        }
        if let Some(timeout_ms) = params.get("timeout_ms").and_then(Value::as_u64) {
            self.fim_settings.timeout_ms = timeout_ms;
        }
        if let Some(max_tokens) = params.get("max_tokens").and_then(Value::as_u64) {
            self.fim_settings.max_tokens = u32::try_from(max_tokens).unwrap_or(u32::MAX);
        }
        if let Some(api_key_val) = params.get("api_key") {
            if api_key_val.is_null() {
                self.fim_settings.api_key = None;
            } else if let Some(raw) = api_key_val.as_str() {
                self.fim_settings.api_key = if raw.trim().is_empty() {
                    None
                } else {
                    Some(FimApiKey::new(raw))
                };
            }
        }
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
        let summary = self
            .wave
            .open_with_command(&path, backend_id, |spec| {
                env_snap.build_command(
                    Path::new(&spec.command),
                    &spec.args,
                    spec.env_mode,
                    None,
                    &spec.extra_env,
                )
            })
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

        let stream_id = match params.get("stream_id").and_then(Value::as_u64) {
            Some(requested) => {
                let id = u32::try_from(requested)
                    .map_err(|_| (-32602, "stream_id out of u32 range".to_string()))?;
                if id < 20_000 {
                    return Err((
                        -32602,
                        "waveform stream_id must be >= 20000 (0..19999 reserved for echo/task/pty)"
                            .to_string(),
                    ));
                }
                id
            }
            None => self.next_wave_stream_id.fetch_add(1, Ordering::SeqCst),
        };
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
    env_snap: &'a HostEnvSnapshot,
}

impl CommandRunner for HostCleanVcsRunner<'_> {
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
        let out = cmd
            .output()
            .map_err(|e| format!("cannot run {program}: {e}"))?;
        Ok(CommandOutput {
            success: out.status.success(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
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

fn tool_found(source: &str, path: &Path, note: &str) -> Value {
    let canon = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    json!({
        "available": true,
        "source": source,
        "resolved_path": canon.to_string_lossy(),
        "note": note,
    })
}

fn find_on_path(bin_name: &str) -> Option<PathBuf> {
    let path_env = std::env::var_os("VP_ORIG_PATH").or_else(|| std::env::var_os("PATH"))?;
    for dir in std::env::split_paths(&path_env) {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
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
    R: BufRead,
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

    let mut server = HostServer::new(vp_root, notify_sink, binary_sink.clone());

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

    while let Some(msg) = read_jsonrpc_frame(&mut control_in)? {
        let (resp_opt, should_exit) = server.handle_message(msg);
        if let Some(resp) = resp_opt {
            let mut w = out_writer.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(err) = write_jsonrpc_frame(&mut *w, &resp) {
                if err.kind() == io::ErrorKind::BrokenPipe {
                    break;
                }
                server.shutdown();
                return Err(err);
            }
        }
        if should_exit {
            break;
        }
    }

    server.shutdown();
    Ok(())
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
    R: BufRead,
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

    let mut server = HostServer::new(vp_root, notify_sink, Some(Arc::clone(&binary_sink)));
    let pty_mgr = server.pty_manager();

    while let Some(frame) = read_mux_frame(&mut mux_in)? {
        match frame {
            MuxFrame::Control(msg) => {
                let (resp_opt, should_exit) = server.handle_message(msg);
                if let Some(resp) = resp_opt {
                    let mut w = out_writer.lock().unwrap_or_else(|e| e.into_inner());
                    if let Err(err) = write_mux_control(&mut *w, &resp) {
                        if err.kind() == io::ErrorKind::BrokenPipe {
                            break;
                        }
                        server.shutdown();
                        return Err(err);
                    }
                }
                if should_exit {
                    break;
                }
            }
            MuxFrame::Binary(bin_frame) => {
                if bin_frame.header.stream_id == 0 {
                    binary_sink(bin_frame);
                } else {
                    let _ =
                        pty_mgr.write_by_stream_id(bin_frame.header.stream_id, &bin_frame.payload);
                }
            }
        }
    }

    server.shutdown();
    Ok(())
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
