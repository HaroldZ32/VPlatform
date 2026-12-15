//! End-to-end zero-port verification of `vplatform-host`:
//! - Out-of-tree plugin discovery via `$VPLATFORM_PLUGIN_PATH`
//! - Unix Domain Socket daemon supervision, multiplexed RPC & server-pushed notifications
//! - `HostCleanEnv` scrubbing of private runtime `LD_LIBRARY_PATH`
//! - Process-group (`killpg`) task cancellation
//! - `/proc/<pid>/net/tcp` assertion: 0 listening TCP ports on both host and child daemon
//! - Cascade teardown + socket cleanup on control `stdin` EOF

use serde_json::{Value, json};
use std::fs;
use std::io::{BufReader, BufWriter};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tempfile::tempdir;
use vp_protocol::{read_jsonrpc_frame, write_jsonrpc_frame};
use vplatform_host::sys_unix::count_listening_tcp_sockets;

const MOCK_DAEMON_PY: &str = r#"#!/usr/bin/env python3
import json, os, socket, sys

sock_path = sys.argv[1]
if os.path.exists(sock_path):
    os.unlink(sock_path)

srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(1)
conn, _ = srv.accept()

def send_frame(obj):
    data = json.dumps(obj).encode("utf-8")
    hdr = f"Content-Length: {len(data)}\r\n\r\n".encode("ascii")
    conn.sendall(hdr + data)

buf = b""
while True:
    chunk = conn.recv(4096)
    if not chunk:
        break
    buf += chunk
    while b"\r\n\r\n" in buf:
        hdr_raw, rest = buf.split(b"\r\n\r\n", 1)
        clen = 0
        for line in hdr_raw.decode("ascii").split("\r\n"):
            if line.lower().startswith("content-length:"):
                clen = int(line.split(":", 1)[1].strip())
        if len(rest) < clen:
            break
        body = rest[:clen]
        buf = rest[clen:]
        msg = json.loads(body.decode("utf-8"))
        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params", {})
        if method == "mock/echo":
            send_frame({"jsonrpc": "2.0", "id": req_id, "result": {"echo": params}})
        elif method == "mock/triggerNotify":
            send_frame({
                "jsonrpc": "2.0",
                "method": "mock/progress",
                "params": {"percent": 100, "tag": params.get("tag", "")},
            })
            send_frame({"jsonrpc": "2.0", "id": req_id, "result": {"triggered": True}})
        else:
            send_frame({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})
"#;

fn read_until_id<R: std::io::BufRead>(
    reader: &mut R,
    target_id: u64,
    notifications: &mut Vec<Value>,
) -> Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        let frame = read_jsonrpc_frame(reader)
            .expect("read frame")
            .expect("unexpected EOF waiting for response");
        if frame.get("id").and_then(Value::as_u64) == Some(target_id) {
            return frame;
        }
        notifications.push(frame);
    }
    panic!("timed out waiting for response id={target_id}");
}

#[test]
fn zero_port_host_daemon_env_scrubbing_and_eof_cleanup() {
    let tmp = tempdir().expect("tempdir");
    let shared_plugins = tmp.path().join("shared-plugins");
    let plugin_dir = shared_plugins.join("vp-ext-mock");
    let bin_dir = plugin_dir.join("bin");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");

    let daemon_script = bin_dir.join("mock_daemon.py");
    fs::write(&daemon_script, MOCK_DAEMON_PY).expect("write mock daemon");
    fs::set_permissions(&daemon_script, fs::Permissions::from_mode(0o755)).expect("chmod");

    fs::write(
        plugin_dir.join("plugin.toml"),
        r#"
schema_version = 1

[plugin]
id = "vp-ext-mock"
name = "Mock Zero-Port Plugin"
version = "0.1.0"
license = "MIT"
kind = "external"

[engines]
vplatform = ">=0.1.0, <1.0.0"

[[daemons]]
id = "echo"
command = "bin/mock_daemon.py"
args = ["${VP_SOCKET}"]
env_mode = "host-clean"
transport = "unix-socket"
framing = "jsonrpc-content-length"
multiplexed = true
"#,
    )
    .expect("write plugin.toml");

    let host_bin = env!("CARGO_BIN_EXE_vplatform-host");
    let mut child = Command::new(host_bin)
        .arg("serve")
        .env("VPLATFORM_PLUGIN_PATH", &shared_plugins)
        .env("VP_ENV_SNAPSHOT_TAKEN", "1")
        .env("VP_ORIG_PATH", "/usr/bin:/bin")
        .env("VP_ORIG_LD_LIBRARY_PATH", "/host/eda/lib")
        .env("LD_LIBRARY_PATH", "/fake/private/runtime/lib")
        .env("VP_RUNTIME_ROOT", "/fake/private/runtime")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn vplatform-host");

    let host_pid = child.id();
    let mut writer = BufWriter::new(child.stdin.take().expect("stdin"));
    let mut reader = BufReader::new(child.stdout.take().expect("stdout"));
    let mut notifs: Vec<Value> = Vec::new();

    // 1. Ping & zero TCP listeners on host.
    write_jsonrpc_frame(
        &mut writer,
        &json!({"jsonrpc": "2.0", "id": 1, "method": "host/ping", "params": {}}),
    )
    .expect("send ping");
    let ping = read_until_id(&mut reader, 1, &mut notifs);
    assert_eq!(ping["result"]["ok"], json!(true));
    assert_eq!(ping["result"]["tcp_listeners"], json!(0));

    // 2. Discover external plugin from $VPLATFORM_PLUGIN_PATH.
    write_jsonrpc_frame(
        &mut writer,
        &json!({"jsonrpc": "2.0", "id": 2, "method": "host/plugins.list", "params": {}}),
    )
    .expect("send plugins.list");
    let plist = read_until_id(&mut reader, 2, &mut notifs);
    let active = plist["result"]["active"].as_array().expect("active array");
    assert!(active.iter().any(|p| p["id"] == json!("vp-ext-mock")));

    // 3. Start Unix-socket daemon declared by the external plugin.
    write_jsonrpc_frame(
        &mut writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "host/daemon.ensureStarted",
            "params": { "daemon_id": "vp-ext-mock:echo" }
        }),
    )
    .expect("send ensureStarted");
    let started = read_until_id(&mut reader, 3, &mut notifs);
    assert_eq!(started["result"]["status"], json!("running"));
    let daemon_pid = started["result"]["pid"].as_u64().expect("daemon pid") as u32;
    let sock_path = PathBuf::from(
        started["result"]["socket_path"]
            .as_str()
            .expect("socket_path"),
    );
    assert!(sock_path.exists());

    // 4. Multiplexed request & unsolicited server-pushed notification.
    write_jsonrpc_frame(
        &mut writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "host/daemon.request",
            "params": {
                "daemon_id": "vp-ext-mock:echo",
                "method": "mock/echo",
                "params": { "msg": "hello-zero-port" }
            }
        }),
    )
    .expect("send echo");
    let echo = read_until_id(&mut reader, 4, &mut notifs);
    assert_eq!(echo["result"]["echo"]["msg"], json!("hello-zero-port"));

    write_jsonrpc_frame(
        &mut writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "host/daemon.request",
            "params": {
                "daemon_id": "vp-ext-mock:echo",
                "method": "mock/triggerNotify",
                "params": { "tag": "m0" }
            }
        }),
    )
    .expect("send triggerNotify");
    let trig = read_until_id(&mut reader, 5, &mut notifs);
    assert_eq!(trig["result"]["triggered"], json!(true));
    assert!(notifs.iter().any(|n| {
        n["method"] == json!("host/daemon.notification")
            && n["params"]["method"] == json!("mock/progress")
            && n["params"]["params"]["tag"] == json!("m0")
    }));

    // 5. Verify HostCleanEnv strips private runtime paths and restores host LD_LIBRARY_PATH.
    write_jsonrpc_frame(
        &mut writer,
        &json!({"jsonrpc": "2.0", "id": 6, "method": "host/env.inspectClean", "params": {}}),
    )
    .expect("send inspectClean");
    let clean = read_until_id(&mut reader, 6, &mut notifs);
    assert_eq!(clean["result"]["ld_library_path"], json!("/host/eda/lib"));
    assert!(clean["result"]["vp_runtime_root"].is_null());

    // 6. Verify process-group task cancellation (`killpg`).
    write_jsonrpc_frame(
        &mut writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "host/task.spawn",
            "params": {
                "label": "sleep-tree",
                "owner_plugin_id": "vp-ext-mock",
                "command": "/bin/sh",
                "args": ["-c", "sleep 30 & sleep 30 & wait"],
                "env_mode": "host-clean",
                "kill_process_group": true
            }
        }),
    )
    .expect("spawn task");
    let spawned = read_until_id(&mut reader, 7, &mut notifs);
    let task_id = spawned["result"]["task_id"]
        .as_str()
        .expect("task_id")
        .to_string();

    write_jsonrpc_frame(
        &mut writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "host/task.cancel",
            "params": { "task_id": task_id }
        }),
    )
    .expect("cancel task");
    let cancelled = read_until_id(&mut reader, 8, &mut notifs);
    assert_eq!(cancelled["result"]["cancelled"], json!(true));

    // 7. Zero listening TCP sockets across BOTH host and supervised daemon.
    assert_eq!(count_listening_tcp_sockets(host_pid).expect("host tcp"), 0);
    assert_eq!(
        count_listening_tcp_sockets(daemon_pid).expect("daemon tcp"),
        0
    );

    // 8. Close host stdin (EOF) -> host and mock daemon must cascade-terminate and remove socket.
    drop(writer);
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            assert!(status.success(), "host exited with {status}");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "host failed to exit on stdin EOF"
        );
        std::thread::sleep(Duration::from_millis(25));
    }

    assert!(
        !sock_path.exists(),
        "unix socket {} was not cleaned up on host EOF",
        sock_path.display()
    );
}
