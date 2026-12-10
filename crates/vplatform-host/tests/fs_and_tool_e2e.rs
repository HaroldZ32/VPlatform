//! Integration tests for `host/fs.{readText,writeText}` and `host/tool.resolve`.

use serde_json::{Value, json};
use std::fs;
use std::io::{BufReader, BufWriter};
use std::process::{Command, Stdio};
use tempfile::TempDir;
use vp_protocol::{read_jsonrpc_frame, write_jsonrpc_frame};

fn send_req(
    writer: &mut BufWriter<std::process::ChildStdin>,
    reader: &mut BufReader<std::process::ChildStdout>,
    id: u64,
    method: &str,
    params: Value,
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
    }
}

#[test]
fn host_fs_atomic_roundtrip_and_tool_resolve_precedence() {
    let dir = TempDir::new().expect("tempdir");
    let sv_file = dir.path().join("alu_zh.sv");
    let initial = "// 中文注释：加法器\nmodule alu(input logic a, output logic y);\n  assign y = a;\nendmodule\n";
    fs::write(&sv_file, initial).expect("write initial");

    let env_tool = dir.path().join("fake_tool_env");
    let explicit_tool = dir.path().join("fake_tool_explicit");
    fs::write(&env_tool, "#!/bin/sh\nexit 0\n").expect("write env tool");
    fs::write(&explicit_tool, "#!/bin/sh\nexit 0\n").expect("write explicit tool");

    let host_bin = env!("CARGO_BIN_EXE_vplatform-host");
    let mut child = Command::new(host_bin)
        .arg("serve")
        .env("VP_TEST_TOOL_BIN", &env_tool)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn vplatform-host");

    let mut writer = BufWriter::new(child.stdin.take().expect("stdin"));
    let mut reader = BufReader::new(child.stdout.take().expect("stdout"));

    // 1. Read UTF-8 CJK file.
    let read_res = send_req(
        &mut writer,
        &mut reader,
        1,
        "host/fs.readText",
        json!({ "path": sv_file.to_string_lossy() }),
    );
    assert_eq!(read_res["result"]["text"], initial);
    assert_eq!(read_res["result"]["lineCount"], 4);

    // 2. Atomic write updated content and re-read via file:// URI, preserving executable/private modes.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&sv_file, fs::Permissions::from_mode(0o750)).expect("chmod 0750");
    }
    let updated = "// 中文注释：已修改\nmodule alu(input logic a, output logic y);\n  assign y = ~a;\nendmodule\n";
    let write_res = send_req(
        &mut writer,
        &mut reader,
        2,
        "host/fs.writeText",
        json!({
            "path": format!("file://{}", sv_file.to_string_lossy()),
            "text": updated,
        }),
    );
    assert_eq!(write_res["result"]["ok"], true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&sv_file).expect("stat").permissions().mode() & 0o777;
        assert_eq!(
            mode, 0o750,
            "atomic save must preserve existing Unix file permissions"
        );
    }

    let read2 = send_req(
        &mut writer,
        &mut reader,
        3,
        "host/fs.readText",
        json!({ "path": format!("file://{}", sv_file.to_string_lossy()) }),
    );
    assert_eq!(read2["result"]["text"], updated);

    // 3. Tool resolve: explicit wins over env; env works when explicit absent; missing degrades cleanly.
    let res_explicit = send_req(
        &mut writer,
        &mut reader,
        4,
        "host/tool.resolve",
        json!({
            "explicit_path": explicit_tool.to_string_lossy(),
            "env_var": "VP_TEST_TOOL_BIN",
        }),
    );
    assert_eq!(res_explicit["result"]["available"], true);
    assert_eq!(res_explicit["result"]["source"], "explicit");

    let res_env = send_req(
        &mut writer,
        &mut reader,
        5,
        "host/tool.resolve",
        json!({ "env_var": "VP_TEST_TOOL_BIN" }),
    );
    assert_eq!(res_env["result"]["available"], true);
    assert_eq!(res_env["result"]["source"], "env");

    let res_missing = send_req(
        &mut writer,
        &mut reader,
        6,
        "host/tool.resolve",
        json!({ "env_var": "VP_NONEXISTENT_TOOL_999" }),
    );
    assert_eq!(res_missing["result"]["available"], false);
    assert_eq!(res_missing["result"]["source"], "missing");

    let _ = send_req(&mut writer, &mut reader, 7, "host/shutdown", json!({}));
    drop(writer);
    assert!(child.wait().expect("wait").success());
}
