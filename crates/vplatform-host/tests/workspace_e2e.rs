//! Zero-port E2E integration test for `host/workspace.*` RPCs over stdio JSON-RPC.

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
    notifications: &mut Vec<Value>,
) -> Value {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    write_jsonrpc_frame(writer, &req).expect("write rpc request");

    loop {
        let msg = read_jsonrpc_frame(reader)
            .expect("read rpc frame")
            .expect("unexpected EOF from vplatform-host");
        if msg.get("id").and_then(Value::as_u64) == Some(id) {
            return msg;
        }
        notifications.push(msg);
    }
}

#[test]
fn host_workspace_rpc_multi_target_nested_f_and_external_ip_zero_port() {
    let dir = TempDir::new().expect("tempdir");
    let proj = dir.path().join("chip_ws");
    let ext_ip = dir.path().join("vendor_ip");
    fs::create_dir_all(proj.join("rtl")).expect("mkdir rtl");
    fs::create_dir_all(proj.join("sub/blk")).expect("mkdir sub/blk");
    fs::create_dir_all(proj.join("tb")).expect("mkdir tb");
    fs::create_dir_all(&ext_ip).expect("mkdir ext_ip");

    fs::write(proj.join("rtl/top.sv"), "module top; endmodule\n").expect("write top");
    fs::write(proj.join("sub/blk/fifo.sv"), "module fifo; endmodule\n").expect("write fifo");
    fs::write(proj.join("tb/tb_top.sv"), "module tb_top; endmodule\n").expect("write tb");
    fs::write(ext_ip.join("pll.sv"), "module pll; endmodule\n").expect("write pll");

    // `-F` resolves fifo.sv relative to sub/blk/
    fs::write(proj.join("sub/blk/blk.f"), "fifo.sv\n").expect("write blk.f");
    // Top filelist uses -F + missing $IP_LIB + $ENV_RTL
    fs::write(
        proj.join("rtl/chip.f"),
        "rtl/top.sv\n-F ../sub/blk/blk.f\n${IP_LIB}/pll.sv\n",
    )
    .expect("write chip.f");
    fs::write(proj.join("tb/sim.f"), "-f rtl/chip.f\ntb/tb_top.sv\n").expect("write sim.f");

    fs::write(
        proj.join("vplatform.toml"),
        r#"
[project]
name = "chip_ws"
default_target = "lint"
top_module = "top"

[targets.lint]
kind = "lint"
filelists = ["rtl/chip.f"]
defines = ["LINT=1"]

[targets.sim]
kind = "sim"
top_module = "tb_top"
filelists = ["tb/sim.f"]
defines = ["SIM=1"]
"#,
    )
    .expect("write vplatform.toml");

    let host_bin = env!("CARGO_BIN_EXE_vplatform-host");
    let mut child = Command::new(host_bin)
        .arg("serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn vplatform-host");

    let mut writer = BufWriter::new(child.stdin.take().expect("stdin"));
    let mut reader = BufReader::new(child.stdout.take().expect("stdout"));
    let mut notifs = Vec::new();

    // 1. Open workspace: IP_LIB missing, rtl/top.sv + sub/blk/fifo.sv resolved cleanly via -F.
    let open_resp = send_req(
        &mut writer,
        &mut reader,
        1,
        "host/workspace.open",
        json!({ "root_dir": proj.to_string_lossy() }),
        &mut notifs,
    );
    let open_res = &open_resp["result"];
    assert_eq!(open_res["snapshot"]["targetName"], "lint");
    assert_eq!(open_res["snapshot"]["missingVariables"], json!(["IP_LIB"]));
    assert_eq!(
        open_res["snapshot"]["sourceFiles"]
            .as_array()
            .expect("sourceFiles")
            .len(),
        2
    );
    assert!(
        notifs
            .iter()
            .any(|n| n["method"] == "workspace/snapshotChanged")
    );

    // 2. Supply missing variable IP_LIB -> resolves external IP and broadcasts updated snapshot.
    notifs.clear();
    let upd_resp = send_req(
        &mut writer,
        &mut reader,
        2,
        "host/workspace.updateVariables",
        json!({ "variables": { "IP_LIB": ext_ip.to_string_lossy() } }),
        &mut notifs,
    );
    let upd_snap = &upd_resp["result"]["snapshot"];
    assert_eq!(upd_snap["missingVariables"], json!([]));
    assert_eq!(
        upd_snap["sourceFiles"]
            .as_array()
            .expect("sourceFiles")
            .len(),
        3
    );
    assert_eq!(
        upd_snap["externalFiles"]
            .as_array()
            .expect("externalFiles")
            .len(),
        1
    );
    assert!(
        upd_snap["externalFiles"][0]
            .as_str()
            .expect("ext path")
            .ends_with("pll.sv")
    );
    assert!(
        notifs
            .iter()
            .any(|n| n["method"] == "workspace/snapshotChanged")
    );

    // 3. List files returns bounded tree + externalFiles (`From filelist (N)`).
    let files_resp = send_req(
        &mut writer,
        &mut reader,
        3,
        "host/workspace.listFiles",
        json!({ "max_depth": 6 }),
        &mut notifs,
    );
    assert_eq!(files_resp["result"]["filelistCount"], 3);
    assert_eq!(
        files_resp["result"]["externalFiles"]
            .as_array()
            .expect("ext")
            .len(),
        1
    );

    // 4. Switch target to `sim` -> topModule becomes tb_top, 4 source files total.
    let sw_resp = send_req(
        &mut writer,
        &mut reader,
        4,
        "host/workspace.switchTarget",
        json!({ "target_name": "sim" }),
        &mut notifs,
    );
    assert_eq!(sw_resp["result"]["snapshot"]["targetName"], "sim");
    assert_eq!(sw_resp["result"]["snapshot"]["topModule"], "tb_top");
    assert_eq!(
        sw_resp["result"]["snapshot"]["sourceFiles"]
            .as_array()
            .expect("sourceFiles")
            .len(),
        4
    );

    // 5. Verify 0 TCP listening sockets throughout.
    let ping = send_req(
        &mut writer,
        &mut reader,
        5,
        "host/ping",
        json!({}),
        &mut notifs,
    );
    assert_eq!(ping["result"]["ok"], true);
    assert_eq!(ping["result"]["tcp_listeners"], 0);

    // Clean shutdown.
    let _ = send_req(
        &mut writer,
        &mut reader,
        6,
        "host/shutdown",
        json!({}),
        &mut notifs,
    );
    drop(writer);
    let status = child.wait().expect("wait child");
    assert!(status.success());
}
