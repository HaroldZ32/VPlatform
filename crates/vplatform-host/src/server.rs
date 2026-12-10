//! Dual-channel JSON-RPC 2.0 host server for `vplatform-host`.

use crate::HOST_VERSION;
use crate::discovery::{DiscoveryReport, default_search_roots, discover_plugins};
use crate::env_isolation::HostEnvSnapshot;
use crate::supervisor::{DaemonSupervisor, DynamicDaemonSpec, NotifySink};
use crate::sys_unix::{count_listening_tcp_sockets, inspect_self_loader_maps};
use crate::tasks::{BinarySink, TaskRunner, TaskSpawnRequest};
use semver::Version;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{self, BufRead, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use vp_protocol::{
    BinaryFrame, ExecEnvMode, read_binary_frame, read_jsonrpc_frame, write_binary_frame,
    write_jsonrpc_frame,
};
use vp_workspace::{Env as WorkspaceEnv, WorkspaceSession};

/// Core engine-neutral host state handling JSON-RPC requests over `stdin/stdout`.
pub struct HostServer {
    vp_root: Option<PathBuf>,
    host_version: Version,
    env_snap: HostEnvSnapshot,
    notify_sink: NotifySink,
    discovery: DiscoveryReport,
    supervisor: DaemonSupervisor,
    tasks: TaskRunner,
    workspace: Option<WorkspaceSession>,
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
        let tasks = TaskRunner::new(env_snap.clone(), Arc::clone(&notify_sink), binary_sink);
        Self {
            vp_root,
            host_version,
            env_snap,
            notify_sink,
            discovery,
            supervisor,
            tasks,
            workspace: None,
        }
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

    /// Gracefully terminates all supervised daemons and task process groups.
    pub fn shutdown(&mut self) {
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

    // Optional inbound binary channel handler (stream_id == 0 acts as a binary loopback echo for E2E verification).
    if let Some(mut bin_reader) = binary_in {
        let bsink = binary_sink.clone();
        let _ = thread::Builder::new()
            .name("vp-binary-rx".to_string())
            .spawn(move || {
                while let Ok(Some(frame)) = read_binary_frame(&mut bin_reader) {
                    if frame.header.stream_id == 0
                        && let Some(sink) = &bsink
                    {
                        sink(frame);
                    }
                }
            });
    }

    let mut server = HostServer::new(vp_root, notify_sink, binary_sink);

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
