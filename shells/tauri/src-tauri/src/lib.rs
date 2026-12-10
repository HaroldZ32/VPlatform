//! Thin Tauri V2 desktop shell glue for VPlatform (0 business logic, 0 TCP ports).
//!
//! Spawns either local `vplatform-host serve --stdio-mux` or remote zero-port
//! `ssh -T -o BatchMode=yes -o ClearAllForwardings=yes -- <dest> <host_bin> serve --stdio-mux`
//! and streams interleaved JSON-RPC + binary frames to the WebView over `tauri::ipc::Channel<Vec<u8>>`.

#![forbid(unsafe_code)]

use serde::Deserialize;
use std::io::{BufReader, BufWriter};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use vp_protocol::{
    BINARY_HEADER_BYTES, BinaryFrame, BinaryFrameHeader, MuxFrame, read_mux_frame,
    write_mux_binary, write_mux_control,
};

const TAG_CONTROL: u8 = 0x01;
const TAG_BINARY: u8 = 0x02;

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum HostConnectSpec {
    Local {
        #[serde(default = "default_host_bin")]
        host_binary: String,
        vp_root: Option<String>,
    },
    Ssh {
        host: String,
        user: Option<String>,
        port: Option<u16>,
        identity_file: Option<String>,
        #[serde(default = "default_host_bin")]
        remote_host_binary: String,
        remote_vp_root: Option<String>,
    },
}

fn default_host_bin() -> String {
    "vplatform-host".to_string()
}

struct ActiveHost {
    child: Child,
    stdin: Option<BufWriter<ChildStdin>>,
}

#[derive(Default)]
struct ShellState {
    active: Mutex<Option<ActiveHost>>,
}

/// Gracefully shuts down `vplatform-host` by closing its control `stdin` (after a best-effort
/// `host/shutdown` request) and waiting up to 1.5s for `HostServer::shutdown()` to finish
/// cascading `killpg` cleanup of child daemons and task process groups before falling back to kill.
fn shutdown_active_host(mut active: ActiveHost) {
    if let Some(mut stdin) = active.stdin.take() {
        let req = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "host/shutdown",
            "params": {},
        });
        let _ = write_mux_control(&mut stdin, &req);
        drop(stdin);
    }
    let deadline = Instant::now() + Duration::from_millis(1500);
    loop {
        match active.child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(20));
            }
            _ => break,
        }
    }
    let _ = active.child.kill();
    let _ = active.child.wait();
}

impl Drop for ShellState {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.active.lock()
            && let Some(active) = guard.take()
        {
            shutdown_active_host(active);
        }
    }
}

fn posix_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn build_host_command(spec: &HostConnectSpec) -> Result<Command, String> {
    match spec {
        HostConnectSpec::Local {
            host_binary,
            vp_root,
        } => {
            let mut cmd = Command::new(host_binary);
            cmd.args(["serve", "--stdio-mux"]);
            if let Some(root) = vp_root {
                cmd.args(["--vp-root", root]);
            }
            Ok(cmd)
        }
        HostConnectSpec::Ssh {
            host,
            user,
            port,
            identity_file,
            remote_host_binary,
            remote_vp_root,
        } => {
            if host.trim().is_empty()
                || host.starts_with('-')
                || host.chars().any(char::is_whitespace)
            {
                return Err(format!("invalid SSH host '{host}'"));
            }
            if let Some(u) = user
                && (u.starts_with('-') || u.contains('@') || u.chars().any(char::is_whitespace))
            {
                return Err(format!("invalid SSH user '{u}'"));
            }
            if let Some(id_file) = identity_file
                && (id_file.trim().is_empty() || id_file.starts_with('-'))
            {
                return Err(format!("invalid SSH identity_file '{id_file}'"));
            }
            let mut cmd = Command::new("ssh");
            cmd.args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ClearAllForwardings=yes",
                "-o",
                "ServerAliveInterval=30",
            ]);
            if let Some(p) = port {
                cmd.args(["-p", &p.to_string()]);
            }
            if let Some(id_file) = identity_file {
                cmd.args(["-i", id_file]);
            }
            let dest = match user {
                Some(u) if !u.trim().is_empty() => format!("{u}@{host}"),
                _ => host.clone(),
            };
            let mut remote_cmd = format!("{} serve --stdio-mux", posix_quote(remote_host_binary));
            if let Some(root) = remote_vp_root {
                remote_cmd.push_str(" --vp-root ");
                remote_cmd.push_str(&posix_quote(root));
            }
            cmd.args(["--", &dest, &remote_cmd]);
            Ok(cmd)
        }
    }
}

#[tauri::command]
fn vp_host_connect(
    state: tauri::State<'_, ShellState>,
    spec: HostConnectSpec,
    on_event: Channel<Vec<u8>>,
) -> Result<(), String> {
    let mut cmd = build_host_command(&spec)?;
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn vplatform-host transport: {e}"))?;
    let stdin = child.stdin.take().ok_or("host stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("host stdout unavailable")?;

    // Replace any previously active host session cleanly (graceful EOF teardown first).
    let prev = {
        let mut guard = state.active.lock().map_err(|_| "shell state poisoned")?;
        guard.replace(ActiveHost {
            child,
            stdin: Some(BufWriter::new(stdin)),
        })
    };
    if let Some(old) = prev {
        shutdown_active_host(old);
    }

    thread::Builder::new()
        .name("vp-tauri-mux-rx".to_string())
        .spawn(move || {
            let mut reader = BufReader::new(stdout);
            while let Ok(Some(frame)) = read_mux_frame(&mut reader) {
                match frame {
                    MuxFrame::Control(val) => {
                        if let Ok(json_bytes) = serde_json::to_vec(&val) {
                            let mut packet = Vec::with_capacity(1 + json_bytes.len());
                            packet.push(TAG_CONTROL);
                            packet.extend_from_slice(&json_bytes);
                            let _ = on_event.send(packet);
                        }
                    }
                    MuxFrame::Binary(bf) => {
                        let mut packet =
                            Vec::with_capacity(1 + BINARY_HEADER_BYTES + bf.payload.len());
                        packet.push(TAG_BINARY);
                        packet.extend_from_slice(&bf.header.to_bytes());
                        packet.extend_from_slice(&bf.payload);
                        let _ = on_event.send(packet);
                    }
                }
            }
        })
        .map_err(|e| format!("failed to spawn mux reader thread: {e}"))?;

    Ok(())
}

#[tauri::command]
fn vp_control_send(state: tauri::State<'_, ShellState>, json: String) -> Result<(), String> {
    let val: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| format!("invalid JSON-RPC payload: {e}"))?;
    let mut guard = state.active.lock().map_err(|_| "shell state poisoned")?;
    let active = guard.as_mut().ok_or("host transport not connected")?;
    let stdin = active.stdin.as_mut().ok_or("host stdin closed")?;
    write_mux_control(stdin, &val).map_err(|e| format!("write control failed: {e}"))
}

#[tauri::command]
fn vp_binary_send(state: tauri::State<'_, ShellState>, bytes: Vec<u8>) -> Result<(), String> {
    if bytes.len() < BINARY_HEADER_BYTES {
        return Err("binary frame shorter than 9-byte header".to_string());
    }
    let hdr_bytes: [u8; BINARY_HEADER_BYTES] = bytes[..BINARY_HEADER_BYTES]
        .try_into()
        .map_err(|_| "header slice error")?;
    let header = BinaryFrameHeader::from_bytes(hdr_bytes);
    let payload = bytes[BINARY_HEADER_BYTES..].to_vec();
    let frame = BinaryFrame { header, payload };

    let mut guard = state.active.lock().map_err(|_| "shell state poisoned")?;
    let active = guard.as_mut().ok_or("host transport not connected")?;
    let stdin = active.stdin.as_mut().ok_or("host stdin closed")?;
    write_mux_binary(stdin, &frame).map_err(|e| format!("write binary failed: {e}"))
}

#[tauri::command]
fn vp_host_disconnect(state: tauri::State<'_, ShellState>) -> Result<(), String> {
    let prev = {
        let mut guard = state.active.lock().map_err(|_| "shell state poisoned")?;
        guard.take()
    };
    if let Some(active) = prev {
        shutdown_active_host(active);
    }
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .manage(ShellState::default())
        .invoke_handler(tauri::generate_handler![
            vp_host_connect,
            vp_control_send,
            vp_binary_send,
            vp_host_disconnect,
        ])
        .run(tauri::generate_context!())
        .expect("error running VPlatform Tauri desktop shell");
}
