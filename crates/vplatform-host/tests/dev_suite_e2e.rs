//! Integration tests for M1-T4 host services:
//! - `host/search.{query,replace}` (RE2 regex, CJK byte cols, pre-write validation & atomic perms)
//! - `host/vcs.{status,diff,log,blame,write}` (real Git repo + SVN gate + HostCleanEnv)
//! - `host/pty.{spawn,write,resize,kill,list}` (real POSIX PTY + HostCleanEnv stripping + 0 TCP ports)
//! - `host/fim.{status,configure,complete}` (default-off, redacted API key, zero-OpenSSL rustls HTTP)

use serde_json::{Value, json};
use std::fs;
use std::io::{BufReader, BufWriter, Read, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use vp_protocol::{read_jsonrpc_frame, write_jsonrpc_frame};

fn send_req(
    writer: &mut BufWriter<std::process::ChildStdin>,
    reader: &mut BufReader<std::process::ChildStdout>,
    id: u64,
    method: &str,
    params: Value,
    notifications: &mut Vec<Value>,
) -> Value {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    write_jsonrpc_frame(writer, &req).expect("write rpc");
    loop {
        let msg = read_jsonrpc_frame(reader)
            .expect("read rpc")
            .expect("unexpected EOF");
        if msg.get("id").and_then(Value::as_u64) == Some(id) {
            return msg;
        }
        notifications.push(msg);
    }
}

#[test]
fn host_search_vcs_pty_host_clean_and_fim_e2e() {
    let dir = TempDir::new().expect("tempdir");
    let proj = dir.path().join("soc_repo");
    fs::create_dir_all(&proj).expect("mkdir proj");

    // Initialize a real Git repo.
    let run_git = |args: &[&str]| {
        let st = Command::new("git")
            .current_dir(&proj)
            .args(args)
            .env("GIT_AUTHOR_NAME", "IC Dev")
            .env("GIT_AUTHOR_EMAIL", "ic@example.com")
            .env("GIT_COMMITTER_NAME", "IC Dev")
            .env("GIT_COMMITTER_EMAIL", "ic@example.com")
            .status()
            .expect("run git");
        assert!(st.success(), "git {:?} failed", args);
    };
    run_git(&["init"]);
    run_git(&["config", "user.name", "IC Dev"]);
    run_git(&["config", "user.email", "ic@example.com"]);

    let sv_path = proj.join("alu.sv");
    fs::write(
        &sv_path,
        "// 中文注释 wire target_sig;\nmodule alu; endmodule\n",
    )
    .expect("write sv");

    // Spawn vplatform-host with simulated private-runtime env vars to prove PTY & VCS enforce HostCleanEnv!
    let host_bin = env!("CARGO_BIN_EXE_vplatform-host");
    let mut child = Command::new(host_bin)
        .arg("serve")
        .env("VP_RUNTIME_ROOT", "/opt/vplatform/runtime")
        .env("VP_ENV_SNAPSHOT_TAKEN", "1")
        .env("VP_ORIG_LD_LIBRARY_PATH", "/opt/eda/host_libs")
        .env("LD_LIBRARY_PATH", "/opt/vplatform/runtime/lib")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn vplatform-host");

    let mut writer = BufWriter::new(child.stdin.take().expect("stdin"));
    let mut reader = BufReader::new(child.stdout.take().expect("stdout"));
    let mut notifs = Vec::new();

    // 1. Search query (CJK byte column accuracy) + dry-run & verified replace.
    let search_res = send_req(
        &mut writer,
        &mut reader,
        1,
        "host/search.query",
        json!({ "root": proj.to_string_lossy(), "query": "target_sig" }),
        &mut notifs,
    );
    assert_eq!(search_res["result"]["total"], 1);
    assert_eq!(search_res["result"]["hits"][0]["byte_start_col"], 22);

    // The single-file matcher has no path or workspace dependency. It returns
    // UTF-16 offsets and capture expansions without touching files on disk.
    let buffer = send_req(
        &mut writer,
        &mut reader,
        900,
        "host/search.buffer",
        json!({"text":"中文🧪 wire x;\r\nwire y;", "query":r"wire (\w+)|$",
            "regex":true, "replacement":"reg $1"}),
        &mut notifs,
    );
    assert_eq!(
        buffer["result"],
        json!([[5, 11, "reg x"], [14, 20, "reg y"]])
    );

    let replace = json!({
        "root": proj.to_string_lossy(),
        "query": "target_sig",
        "replacement": "renamed_sig",
    });
    let mut apply = replace.clone();
    apply["dry_run"] = json!(false);
    apply["expected_total_matches"] = json!(1);
    let unpreviewed = send_req(
        &mut writer,
        &mut reader,
        901,
        "host/search.replace",
        apply.clone(),
        &mut notifs,
    );
    assert!(unpreviewed.get("error").is_some());
    let preview = send_req(
        &mut writer,
        &mut reader,
        902,
        "host/search.replace",
        replace,
        &mut notifs,
    );
    assert_eq!(preview["result"]["files_modified"], 0);
    assert_eq!(preview["result"]["total_replacements"], 1);
    apply["preview_id"] = preview["result"]["preview_id"].clone();
    let rep_res = send_req(
        &mut writer,
        &mut reader,
        2,
        "host/search.replace",
        apply,
        &mut notifs,
    );
    assert_eq!(rep_res["result"]["files_modified"], 1);
    assert!(
        fs::read_to_string(&sv_path)
            .expect("read")
            .contains("renamed_sig")
    );

    // 2. Real Git VCS via HostCleanEnv: status -> stage -> commit -> edit -> diff -> log -> unconfirmed discard -> confirmed discard.
    let st = send_req(
        &mut writer,
        &mut reader,
        3,
        "host/vcs.status",
        json!({ "root": proj.to_string_lossy() }),
        &mut notifs,
    );
    assert_eq!(st["result"]["backend"], "git");
    assert_eq!(st["result"]["changes"][0]["path"], "alu.sv");

    let _ = send_req(
        &mut writer,
        &mut reader,
        4,
        "host/vcs.write",
        json!({ "root": proj.to_string_lossy(), "op": "git_stage", "paths": ["alu.sv"] }),
        &mut notifs,
    );
    let commit = send_req(
        &mut writer,
        &mut reader,
        5,
        "host/vcs.write",
        json!({ "root": proj.to_string_lossy(), "op": "git_commit", "message": "init alu" }),
        &mut notifs,
    );
    assert_eq!(commit["result"]["outcome"]["success"], true);

    fs::write(&sv_path, "// modified locally\nmodule alu; endmodule\n").expect("modify");
    let diff = send_req(
        &mut writer,
        &mut reader,
        6,
        "host/vcs.diff",
        json!({ "root": proj.to_string_lossy(), "path": "alu.sv" }),
        &mut notifs,
    );
    assert!(
        diff["result"]["patch"]
            .as_str()
            .unwrap_or("")
            .contains("modified locally")
    );

    let lines = send_req(
        &mut writer,
        &mut reader,
        601,
        "host/vcs.blame",
        json!({ "active_file": sv_path, "line": 2 }),
        &mut notifs,
    );
    let entries = lines["result"].as_array().expect("line history");
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["short_hash"], "00000000");
    assert_eq!(entries[1]["line"], 2);
    assert_eq!(entries[1]["author"], "IC Dev");
    assert!(entries[1]["time"].as_i64().unwrap() > 0);
    assert_eq!(entries[1]["subject"], "init alu");
    assert!(entries[1].get("text").is_none());
    let invalid = send_req(
        &mut writer,
        &mut reader,
        602,
        "host/vcs.blame",
        json!({ "active_file": sv_path, "line": 0 }),
        &mut notifs,
    );
    assert_eq!(invalid["error"]["code"], -32602);

    let unconfirmed = send_req(
        &mut writer,
        &mut reader,
        7,
        "host/vcs.write",
        json!({ "root": proj.to_string_lossy(), "op": "git_discard", "paths": ["alu.sv"], "confirmed": false }),
        &mut notifs,
    );
    assert_eq!(unconfirmed["result"]["requires_confirmation"], true);

    let confirmed = send_req(
        &mut writer,
        &mut reader,
        8,
        "host/vcs.write",
        json!({ "root": proj.to_string_lossy(), "op": "git_discard", "paths": ["alu.sv"], "confirmed": true }),
        &mut notifs,
    );
    assert_eq!(confirmed["result"]["outcome"]["success"], true);
    assert!(
        fs::read_to_string(&sv_path)
            .expect("read restored")
            .contains("renamed_sig")
    );

    // 3. Real POSIX PTY under mandatory HostCleanEnv: verify controlling tty, resize, and zero runtime LD leak!
    let pty = send_req(
        &mut writer,
        &mut reader,
        9,
        "host/pty.spawn",
        json!({
            "shell": "/bin/sh",
            "cwd": proj.to_string_lossy(),
            "cols": 80,
            "rows": 24,
        }),
        &mut notifs,
    );
    let pty_id = pty["result"]["pty_id"]
        .as_str()
        .expect("pty_id")
        .to_string();
    assert_eq!(pty["result"]["env_mode"], "host-clean");

    let resize_res = send_req(
        &mut writer,
        &mut reader,
        10,
        "host/pty.resize",
        json!({ "pty_id": pty_id, "cols": 120, "rows": 40 }),
        &mut notifs,
    );
    assert_eq!(resize_res["result"]["ok"], true);

    let _ = send_req(
        &mut writer,
        &mut reader,
        11,
        "host/pty.write",
        json!({
            "pty_id": pty_id,
            "data": "echo PTY_CHECK_LD=$LD_LIBRARY_PATH PTY_CHECK_RT=$VP_RUNTIME_ROOT; tty; stty size; exit 0\n"
        }),
        &mut notifs,
    );

    let mut pty_text = String::new();
    let mut saw_exit = false;
    for msg in notifs.drain(..) {
        if msg["method"] == "host/pty.output" {
            pty_text.push_str(msg["params"]["data"].as_str().unwrap_or(""));
        }
        if msg["method"] == "host/pty.exit" {
            saw_exit = true;
        }
    }
    while !saw_exit {
        let msg = read_jsonrpc_frame(&mut reader)
            .expect("read notif")
            .expect("eof waiting for pty exit");
        if msg["method"] == "host/pty.output" {
            pty_text.push_str(msg["params"]["data"].as_str().unwrap_or(""));
        } else if msg["method"] == "host/pty.exit" {
            saw_exit = true;
        }
    }
    assert!(
        pty_text.contains("PTY_CHECK_LD=/opt/eda/host_libs PTY_CHECK_RT="),
        "PTY must restore HostCleanEnv and strip VP_RUNTIME_ROOT, got:\n{pty_text}"
    );
    assert!(
        !pty_text.contains("/opt/vplatform/runtime/lib"),
        "PTY must never leak bundled runtime lib into LD_LIBRARY_PATH:\n{pty_text}"
    );
    assert!(
        pty_text.contains("/dev/pts/"),
        "PTY must attach real controlling tty (/dev/pts/*), got:\n{pty_text}"
    );
    assert!(
        pty_text.contains("40 120"),
        "PTY stty size must reflect TIOCSWINSZ resize (40 120), got:\n{pty_text}"
    );

    // 4. FIM default-off + redacted API key + live ureq HTTP completion against test-local loopback server.
    let fim_default = send_req(
        &mut writer,
        &mut reader,
        12,
        "host/fim.status",
        json!({}),
        &mut notifs,
    );
    assert_eq!(fim_default["result"]["enabled"], false);
    assert_eq!(fim_default["result"]["available"], false);

    // Ephemeral mock HTTP server owned by this test (NOT vplatform-host!) to exercise real ureq
    // transport AND prove slow FIM HTTP requests do NOT block the serial JSON-RPC loop.
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock fim");
    let port = listener.local_addr().expect("addr").port();
    let server_thread = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut req_buf = [0u8; 4096];
            let n = stream.read(&mut req_buf).unwrap_or(0);
            let req_str = String::from_utf8_lossy(&req_buf[..n]);
            assert!(req_str.contains("POST /v1/completions"));
            assert!(req_str.contains("Bearer sk-host-secret-123"));
            thread::sleep(Duration::from_millis(450));
            let body = r#"{"choices":[{"text":" <= a ^ b;"}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
        listener
    });

    let fim_cfg = send_req(
        &mut writer,
        &mut reader,
        13,
        "host/fim.configure",
        json!({
            "enabled": true,
            "protocol": "open_ai",
            "endpoint": format!("http://127.0.0.1:{port}"),
            "model": "qwen2.5-coder",
            "api_key": "sk-host-secret-123",
        }),
        &mut notifs,
    );
    assert_eq!(fim_cfg["result"]["available"], true);
    assert_eq!(fim_cfg["result"]["api_key_configured"], true);
    assert!(
        !fim_cfg.to_string().contains("sk-host-secret-123"),
        "FIM configure response must never echo plaintext api_key"
    );

    // Send slow `host/fim.complete` (id=14) and immediately pipeline `host/ping` (id=15);
    // `host/ping` MUST return first and well before the 450ms FIM server delay finishes!
    let t0 = Instant::now();
    write_jsonrpc_frame(
        &mut writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 14,
            "method": "host/fim.complete",
            "params": { "prefix": "assign y", "suffix": "\nendmodule" },
        }),
    )
    .expect("write fim.complete");
    write_jsonrpc_frame(
        &mut writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "host/fim.configure",
            "params": { "enabled": false, "protocol": "invalid", "api_key": null },
        }),
    )
    .expect("write invalid FIM configure");
    write_jsonrpc_frame(
        &mut writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 15,
            "method": "host/ping",
            "params": {},
        }),
    )
    .expect("write concurrent ping");

    let mut rejected_config = None;
    let mut first_resp: Option<Value> = None;
    let mut second_resp: Option<Value> = None;
    let mut ping_elapsed = Duration::MAX;
    while first_resp.is_none() || second_resp.is_none() {
        let msg = read_jsonrpc_frame(&mut reader)
            .expect("read concurrent rpc")
            .expect("eof waiting for fim + ping");
        let msg_id = msg.get("id").and_then(Value::as_u64);
        if msg_id == Some(20) {
            rejected_config = Some(msg);
        } else if msg_id == Some(15) {
            ping_elapsed = t0.elapsed();
            if first_resp.is_none() {
                first_resp = Some(msg);
            } else {
                second_resp = Some(msg);
            }
        } else if msg_id == Some(14) {
            if first_resp.is_none() {
                first_resp = Some(msg);
            } else {
                second_resp = Some(msg);
            }
        } else {
            notifs.push(msg);
        }
    }

    let first = first_resp.expect("first resp");
    let second = second_resp.expect("second resp");
    assert_eq!(
        first["id"], 15,
        "host/ping (id=15) must bypass slow in-flight host/fim.complete (id=14)"
    );
    assert!(
        ping_elapsed < Duration::from_millis(350),
        "host/ping should reply immediately while FIM HTTP is in flight, took {ping_elapsed:?}"
    );
    assert_eq!(first["result"]["tcp_listeners"], 0);
    assert_eq!(second["id"], 14);
    assert_eq!(second["result"]["ok"], true);
    assert_eq!(second["result"]["completion"], " <= a ^ b;");
    let listener = server_thread.join().expect("mock fim thread");
    assert_eq!(
        rejected_config.expect("FIM configure reply")["error"]["code"],
        -32602
    );
    for (id, invalid) in [
        (21, json!({ "model": "changed", "max_tokens": "bad" })),
        (
            22,
            json!({ "model": "changed", "api_key": ["vp-test-private-value"] }),
        ),
    ] {
        let reply = send_req(
            &mut writer,
            &mut reader,
            id,
            "host/fim.configure",
            invalid,
            &mut notifs,
        );
        assert_eq!(reply["error"]["code"], -32602);
        assert!(!reply.to_string().contains("vp-test-private-value"));
    }
    let fim_after = send_req(
        &mut writer,
        &mut reader,
        23,
        "host/fim.status",
        json!({}),
        &mut notifs,
    );
    assert_eq!(fim_after["result"], fim_cfg["result"]);

    write_jsonrpc_frame(
        &mut writer,
        &json!({
            "jsonrpc": "2.0",
            "id": 24,
            "method": "host/fim.complete",
            "params": { "prefix": "assign y", "suffix": "\nendmodule" },
        }),
    )
    .expect("write completion to supersede");
    let (mut backend, _) = listener.accept().expect("accept in-flight completion");
    let changed = send_req(
        &mut writer,
        &mut reader,
        25,
        "host/fim.configure",
        json!({ "enabled": false, "api_key": null }),
        &mut notifs,
    );
    assert_eq!(changed["result"]["enabled"], false);
    assert_eq!(changed["result"]["api_key_configured"], false);
    assert_eq!(changed["result"]["model"], fim_cfg["result"]["model"]);

    let body = r#"{"choices":[{"text":"old"}]}"#;
    write!(
        backend,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len(),
    )
    .expect("respond to superseded request");
    let cancelled = read_jsonrpc_frame(&mut reader)
        .expect("read superseded completion")
        .expect("expected superseded completion");
    assert_eq!(cancelled["id"], 24);
    assert_eq!(cancelled["result"]["cancelled"], true);

    // 5. Confirm vplatform-host STILL has 0 TCP listening sockets!
    let ping = send_req(
        &mut writer,
        &mut reader,
        16,
        "host/ping",
        json!({}),
        &mut notifs,
    );
    assert_eq!(ping["result"]["tcp_listeners"], 0);

    let _ = send_req(
        &mut writer,
        &mut reader,
        17,
        "host/shutdown",
        json!({}),
        &mut notifs,
    );
    drop(writer);
    assert!(child.wait().expect("wait host").success());
}
