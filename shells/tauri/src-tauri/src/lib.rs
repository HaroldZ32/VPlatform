//! Thin Tauri V2 desktop shell glue for VPlatform (0 business logic, 0 TCP ports).
//!
//! Spawns either local `vplatform-host serve --stdio-mux` or remote zero-port
//! `ssh -T -o BatchMode=yes -o ClearAllForwardings=yes -- <dest> <host_bin> serve --stdio-mux`
//! and streams interleaved JSON-RPC + binary frames to the WebView over `tauri::ipc::Channel`.

#![forbid(unsafe_code)]

mod host_session;
mod plugin_assets;

use host_session::ShellState;
use serde::Deserialize;
use std::process::Command;
use tauri::Manager;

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

pub fn run() {
    let builder = tauri::Builder::default()
        .manage(ShellState::default())
        .register_uri_scheme_protocol(plugin_assets::SCHEME, |context, request| {
            let roots = context.app_handle().state::<ShellState>().plugin_roots();
            plugin_assets::serve(&roots, &request)
        })
        .invoke_handler(tauri::generate_handler![
            host_session::vp_host_connect,
            host_session::vp_control_send,
            host_session::vp_binary_send,
            host_session::vp_host_disconnect,
        ]);

    #[cfg(target_os = "linux")]
    let builder = builder.setup(|app| {
        use webkit2gtk::{SecurityManagerExt, WebContextExt, WebViewExt};

        let window = app
            .get_webview_window("main")
            .ok_or("Main WebView unavailable")?;
        window.with_webview(|view| {
            if let Some(security) = view
                .inner()
                .context()
                .and_then(|context| context.security_manager())
            {
                security.register_uri_scheme_as_cors_enabled(plugin_assets::SCHEME);
            }
        })?;
        Ok(())
    });

    builder
        .run(tauri::generate_context!())
        .expect("error running VPlatform Tauri desktop shell");
}
