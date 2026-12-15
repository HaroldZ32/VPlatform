//! Integration tests for `host/fs.{readText,writeText}` and `host/tool.resolve`.

use serde_json::{Value, json};
use std::fs;
use std::io::{BufReader, BufWriter};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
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
    write_tool(&env_tool, 0o755);
    write_tool(&explicit_tool, 0o755);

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
    assert_eq!(read2["result"]["encoding"], "utf-8");

    let legacy = dir.path().join("legacy.sv");
    let gbk = b"// \xd6\xd0\xce\xc4\r\n";
    fs::write(&legacy, gbk).unwrap();
    let opened = send_req(
        &mut writer,
        &mut reader,
        20,
        "host/fs.readText",
        json!({"path":legacy}),
    );
    assert_eq!(opened["result"]["encoding"], "gbk");
    assert_eq!(opened["result"]["bytes"], gbk.len());
    assert_eq!(opened["result"]["text"], "// 中文\r\n");
    let invalid = send_req(
        &mut writer,
        &mut reader,
        21,
        "host/fs.readText",
        json!({"path":legacy,"encoding":"utf-8"}),
    );
    assert!(invalid.get("error").is_some());
    for encoding in ["gbk", "unrecognized"] {
        let failed = send_req(
            &mut writer,
            &mut reader,
            22,
            "host/fs.writeText",
            json!({"path":legacy, "text":"// 🧪", "encoding":encoding}),
        );
        assert!(failed.get("error").is_some());
        assert_eq!(fs::read(&legacy).unwrap(), gbk);
    }
    let utf16 = send_req(
        &mut writer,
        &mut reader,
        23,
        "host/fs.writeText",
        json!({"path":legacy,"encoding":"utf-16le","text":opened["result"]["text"],
               "expected_revision":opened["result"]["revision"]}),
    );
    assert_eq!(utf16["result"]["encoding"], "utf-16le");
    assert_eq!(utf16["result"]["bytes"], 16);
    assert!(fs::read(&legacy).unwrap().starts_with(&[0xff, 0xfe]));
    let reopened = send_req(
        &mut writer,
        &mut reader,
        24,
        "host/fs.readText",
        json!({"path":legacy}),
    );
    assert_eq!(reopened["result"]["text"], "// 中文\r\n");
    assert_eq!(reopened["result"]["bom"], true);
    assert_eq!(reopened["result"]["encoding"], "utf-16le");

    // Equal decoded text with a different on-disk encoding must invalidate a save.
    let old_bytes = fs::read(&legacy).unwrap();
    for guard in [
        json!({"expected_revision":opened["result"]["revision"]}),
        json!({"expected_text":"stale text"}),
    ] {
        let mut request = guard;
        request["path"] = json!(legacy);
        request["text"] = json!("overwrite");
        let stale = send_req(&mut writer, &mut reader, 25, "host/fs.writeText", request);
        assert_eq!(stale["error"]["code"], -32047);
        assert_eq!(fs::read(&legacy).unwrap(), old_bytes);
    }
    assert!(
        !fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().contains("vplatform-tmp"))
    );
    let save = send_req(
        &mut writer,
        &mut reader,
        26,
        "host/fs.writeText",
        json!({"path":legacy,"encoding":"utf-8-bom","text":"// 新内容",
               "expected_revision":reopened["result"]["revision"]}),
    );
    assert_eq!(save["result"]["ok"], true);
    assert_eq!(fs::read_to_string(&legacy).unwrap(), "\u{feff}// 新内容");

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

fn write_tool(path: &Path, mode: u32) {
    fs::create_dir_all(path.parent().expect("tool parent")).expect("create tool directory");
    fs::write(path, "#!/bin/sh\nexit 0\n").expect("write tool");
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod tool");
}

#[test]
fn tool_resolve_ranks_executable_candidates_and_reports_their_sources() {
    let dir = TempDir::new().expect("tempdir");
    let platform = dir.path().join("platform");
    let shared = dir.path().join("shared");
    let local = dir.path().join("checkout");
    let original_path = [dir.path().join("first"), dir.path().join("second")];
    let wrapped_path = dir.path().join("wrapper");
    let name = "vp-test-resolve";
    let relative = format!("bin/{name}");
    let explicit = dir.path().join("explicit");
    let bundled = platform.join(&relative);
    let pack = platform.join("tools/packs/vp-ext-test").join(&relative);
    let shared_plugin = shared.join("vp-ext-test");
    let external = shared_plugin.join(&relative);
    let checkout = local.join(&relative);
    let host_path = original_path[1].join(name);
    let env = dir.path().join("env");
    let candidates = [
        ("explicit", &explicit),
        ("platform-bundled", &bundled),
        ("plugin-pack", &pack),
        ("plugin-pack", &external),
        ("local-checkout", &checkout),
        ("host-path", &host_path),
        ("env", &env),
    ];
    for (_, path) in candidates {
        write_tool(path, 0o755);
    }
    fs::write(
        shared_plugin.join("plugin.toml"),
        r#"schema_version = 1
[plugin]
id = "vp-ext-test"
name = "Test Tool"
version = "0.1.0"
license = "MIT"
[engines]
vplatform = ">=0.1.0, <1.0.0"
"#,
    )
    .expect("write shared plugin manifest");
    write_tool(&original_path[0].join(name), 0o644);
    write_tool(&wrapped_path.join(name), 0o755);

    let mut child = Command::new(env!("CARGO_BIN_EXE_vplatform-host"))
        .args(["serve", "--vp-root"])
        .arg(&platform)
        .current_dir(&local)
        .env("VP_ENV_SNAPSHOT_TAKEN", "1")
        .env(
            "VP_ORIG_PATH",
            std::env::join_paths(original_path).expect("join PATH"),
        )
        .env("PATH", wrapped_path)
        .env("VPLATFORM_PLUGIN_PATH", shared)
        .env("XDG_DATA_HOME", dir.path().join("data"))
        .env("VP_TEST_TOOL_BIN", &env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn vplatform-host");
    let mut writer = BufWriter::new(child.stdin.take().expect("stdin"));
    let mut reader = BufReader::new(child.stdout.take().expect("stdout"));
    let params = json!({
        "explicit_path": explicit,
        "plugin_id": "vp-ext-test",
        "bundled_relpath": relative,
        "path_name": name,
        "env_var": "VP_TEST_TOOL_BIN",
    });
    for (index, (source, path)) in candidates.into_iter().enumerate() {
        let reply = send_req(
            &mut writer,
            &mut reader,
            index as u64 + 1,
            "host/tool.resolve",
            params.clone(),
        );
        assert_eq!(reply["result"]["source"], source);
        assert_eq!(reply["result"]["available"], true);
        assert_eq!(
            reply["result"]["resolved_path"].as_str(),
            path.canonicalize().expect("canonical tool").to_str()
        );
        fs::set_permissions(path, fs::Permissions::from_mode(0o644)).expect("disable candidate");
    }

    let missing = send_req(&mut writer, &mut reader, 8, "host/tool.resolve", params);
    assert_eq!(missing["result"]["source"], "missing");
    assert_eq!(missing["result"]["available"], false);
    let _ = send_req(&mut writer, &mut reader, 9, "host/shutdown", json!({}));
    drop(writer);
    assert!(child.wait().expect("wait").success());
}
