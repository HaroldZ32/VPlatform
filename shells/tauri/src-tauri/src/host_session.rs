use super::{HostConnectSpec, build_host_command};
use crate::plugin_assets::{DiscoveryReport, PluginRoots};
use serde_json::Value;
use std::collections::BTreeSet;
use std::io::{BufReader, BufWriter};
use std::process::{Child, ChildStdin, ChildStdout, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::ipc::{Channel, InvokeResponseBody};
use vp_protocol::{
    BINARY_HEADER_BYTES, BinaryFrame, BinaryFrameHeader, MuxFrame, read_mux_frame,
    write_mux_binary, write_mux_control,
};

const TAG_CONTROL: u8 = 0x01;
const TAG_BINARY: u8 = 0x02;
const TAG_CLOSED: u8 = 0x03;
type HostChannel = Channel<InvokeResponseBody>;
type SharedHost = Arc<Mutex<Option<ActiveHost>>>;

struct ActiveHost {
    id: String,
    child: Child,
    stdin: BufWriter<ChildStdin>,
    events: HostChannel,
    local: bool,
    discovery_requests: BTreeSet<u64>,
    plugin_roots: PluginRoots,
}

impl ActiveHost {
    fn observe_response(&mut self, message: &Value) {
        let Some(id) = message.get("id").and_then(Value::as_u64) else {
            return;
        };
        if self.discovery_requests.remove(&id)
            && let Some(Ok(report)) = message
                .get("result")
                .map(|value| serde_json::from_value::<DiscoveryReport>(value.clone()))
        {
            self.plugin_roots = report.into_roots();
        }
    }
}

#[derive(Default)]
pub struct ShellState {
    active: SharedHost,
}

impl ShellState {
    pub fn plugin_roots(&self) -> PluginRoots {
        self.active
            .lock()
            .ok()
            .and_then(|active| active.as_ref().map(|host| host.plugin_roots.clone()))
            .unwrap_or_default()
    }
}

impl Drop for ShellState {
    fn drop(&mut self) {
        let host = self.active.lock().ok().and_then(|mut active| active.take());
        if let Some(host) = host {
            shutdown(host.child, host.stdin);
        }
    }
}

fn shutdown(mut child: Child, stdin: BufWriter<ChildStdin>) {
    drop(stdin);
    let deadline = Instant::now() + Duration::from_millis(1500);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => break,
        }
    }
    let _ = child.kill();
    if let Err(error) = child.wait() {
        eprintln!("[vplatform-tauri] failed to reap host: {error}");
    }
}

fn send(events: &HostChannel, tag: u8, body: &[u8]) -> tauri::Result<()> {
    let mut packet = Vec::with_capacity(1 + body.len());
    packet.push(tag);
    packet.extend_from_slice(body);
    events.send(InvokeResponseBody::Raw(packet))
}

fn close(host: ActiveHost, reason: &str) {
    if let Err(error) = send(&host.events, TAG_CLOSED, reason.as_bytes()) {
        eprintln!("[vplatform-tauri] could not report host closure: {error}");
    }
    shutdown(host.child, host.stdin);
}

fn lock(shared: &SharedHost) -> Result<MutexGuard<'_, Option<ActiveHost>>, String> {
    shared
        .lock()
        .map_err(|_| "shell state poisoned".to_string())
}

fn remove(shared: &SharedHost, id: &str) -> Option<ActiveHost> {
    let mut active = shared.lock().ok()?;
    if active.as_ref().is_some_and(|host| host.id == id) {
        return active.take();
    }
    None
}

fn read_events(stdout: ChildStdout, shared: &SharedHost, id: &str, events: &HostChannel) -> String {
    let mut reader = BufReader::new(stdout);
    loop {
        let delivered = match read_mux_frame(&mut reader) {
            Ok(Some(MuxFrame::Control(message))) => {
                if message.get("id").is_some()
                    && let Ok(mut active) = lock(shared)
                    && let Some(host) = active.as_mut().filter(|host| host.id == id)
                {
                    host.observe_response(&message);
                }
                let json = match serde_json::to_vec(&message) {
                    Ok(json) => json,
                    Err(error) => return format!("Host response encoding failed: {error}"),
                };
                send(events, TAG_CONTROL, &json)
            }
            Ok(Some(MuxFrame::Binary(frame))) => {
                let mut packet = Vec::with_capacity(1 + BINARY_HEADER_BYTES + frame.payload.len());
                packet.push(TAG_BINARY);
                packet.extend_from_slice(&frame.header.to_bytes());
                packet.extend_from_slice(&frame.payload);
                events.send(InvokeResponseBody::Raw(packet))
            }
            Ok(None) => return "Host closed its output".to_string(),
            Err(error) => return format!("Host output read failed: {error}"),
        };
        if let Err(error) = delivered {
            return format!("Host event channel closed: {error}");
        }
    }
}

#[tauri::command]
pub async fn vp_host_connect(
    state: tauri::State<'_, ShellState>,
    session_id: String,
    spec: HostConnectSpec,
    on_event: HostChannel,
) -> Result<(), String> {
    let mut command = build_host_command(&spec)?;
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);

    let mut active = lock(&state.active)?;
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not start host: {error}"))?;
    let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Host pipes unavailable".to_string());
    };
    let previous = active.replace(ActiveHost {
        id: session_id.clone(),
        child,
        stdin: BufWriter::new(stdin),
        events: on_event.clone(),
        local: matches!(spec, HostConnectSpec::Local { .. }),
        discovery_requests: BTreeSet::new(),
        plugin_roots: PluginRoots::new(),
    });
    drop(active);

    if let Some(previous) = previous {
        close(previous, "Host session replaced");
    }
    let shared = Arc::clone(&state.active);
    let reader_id = session_id.clone();
    if let Err(error) = thread::Builder::new()
        .name("vp-tauri-mux-rx".to_string())
        .spawn(move || {
            let reason = read_events(stdout, &shared, &reader_id, &on_event);
            if let Some(host) = remove(&shared, &reader_id) {
                close(host, &reason);
            }
        })
    {
        let reason = format!("Could not start host reader: {error}");
        if let Some(host) = remove(&state.active, &session_id) {
            close(host, &reason);
        }
        return Err(reason);
    }
    Ok(())
}

fn write_to_host(
    shared: &SharedHost,
    id: &str,
    write: impl FnOnce(&mut ActiveHost) -> Result<(), String>,
) -> Result<(), String> {
    let mut active = lock(shared)?;
    let host = active
        .as_mut()
        .filter(|host| host.id == id)
        .ok_or("Host session unavailable")?;
    if let Err(reason) = write(host) {
        let host = active.take();
        drop(active);
        if let Some(host) = host {
            close(host, &reason);
        }
        return Err(reason);
    }
    Ok(())
}

#[tauri::command]
pub fn vp_control_send(
    state: tauri::State<'_, ShellState>,
    session_id: String,
    json: String,
) -> Result<(), String> {
    let message: Value =
        serde_json::from_str(&json).map_err(|error| format!("Invalid JSON-RPC: {error}"))?;
    write_to_host(&state.active, &session_id, |host| {
        if host.local
            && message.get("method").and_then(Value::as_str) == Some("host/plugins.list")
            && let Some(id) = message.get("id").and_then(Value::as_u64)
        {
            host.discovery_requests.insert(id);
        }
        write_mux_control(&mut host.stdin, &message)
            .map_err(|error| format!("Host control write failed: {error}"))
    })
}

#[tauri::command]
pub fn vp_binary_send(
    state: tauri::State<'_, ShellState>,
    session_id: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let (header, payload) = bytes
        .split_first_chunk::<BINARY_HEADER_BYTES>()
        .ok_or("Binary header missing")?;
    let frame = BinaryFrame {
        header: BinaryFrameHeader::from_bytes(*header),
        payload: payload.to_vec(),
    };
    write_to_host(&state.active, &session_id, |host| {
        write_mux_binary(&mut host.stdin, &frame)
            .map_err(|error| format!("Host binary write failed: {error}"))
    })
}

#[tauri::command]
pub async fn vp_host_disconnect(
    state: tauri::State<'_, ShellState>,
    session_id: String,
) -> Result<(), String> {
    if let Some(host) = remove(&state.active, &session_id) {
        close(host, "Host disconnected");
    }
    Ok(())
}
