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

#[test]
fn host_workspace_lazy_dir_multi_filelist_and_fs_crud_e2e() {
    let dir = TempDir::new().expect("tempdir");
    let proj = dir.path().join("multi_fl_ws");
    let outside = dir.path().join("outside");
    fs::create_dir_all(proj.join("rtl")).expect("mkdir rtl");
    fs::create_dir_all(proj.join("tb")).expect("mkdir tb");
    fs::create_dir_all(&outside).expect("mkdir outside");
    fs::write(proj.join("rtl/a.sv"), "module a; endmodule\n").expect("write a");
    fs::write(proj.join("tb/b.sv"), "module b; endmodule\n").expect("write b");
    fs::write(proj.join("fl_a.f"), "rtl/a.sv\n").expect("write fl_a");
    fs::write(proj.join("fl_b.f"), "tb/b.sv\n").expect("write fl_b");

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

    let _ = send_req(
        &mut writer,
        &mut reader,
        1,
        "host/workspace.open",
        json!({ "root_dir": proj.to_string_lossy() }),
        &mut notifs,
    );

    // 1. Lazy depth-0 listFiles returns collapsed root directories with `hasChildren: true`.
    let depth0 = send_req(
        &mut writer,
        &mut reader,
        2,
        "host/workspace.listFiles",
        json!({ "max_depth": 0 }),
        &mut notifs,
    );
    let tree = depth0["result"]["tree"].as_array().expect("tree array");
    let rtl_node = tree.iter().find(|n| n["name"] == "rtl").expect("rtl node");
    assert_eq!(rtl_node["hasChildren"], true);
    assert_eq!(
        rtl_node
            .get("children")
            .and_then(Value::as_array)
            .map_or(0, Vec::len),
        0
    );

    // 2. `host/workspace.listDir` loads immediate children of `rtl`.
    let rtl_dir = send_req(
        &mut writer,
        &mut reader,
        3,
        "host/workspace.listDir",
        json!({ "dir": proj.join("rtl").to_string_lossy() }),
        &mut notifs,
    );
    let entries = rtl_dir["result"]["entries"].as_array().expect("entries");
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["name"], "a.sv");

    // 3. Multi-filelist import persists and resolves both filelists.
    let imported = send_req(
        &mut writer,
        &mut reader,
        4,
        "host/workspace.importFilelists",
        json!({
            "paths": [
                proj.join("fl_a.f").to_string_lossy(),
                proj.join("fl_b.f").to_string_lossy(),
            ],
            "scope": "project",
            "persist": true,
        }),
        &mut notifs,
    );
    assert_eq!(imported["result"]["persisted"], true);
    let imp_fls = imported["result"]["snapshot"]["filelists"]
        .as_array()
        .expect("filelists");
    assert_eq!(imp_fls.len(), 2);
    assert_eq!(
        imported["result"]["snapshot"]["sourceFiles"]
            .as_array()
            .expect("sourceFiles")
            .len(),
        2
    );

    // 4. `setFilelists` reorders & `removeFilelist` removes one.
    let reordered = send_req(
        &mut writer,
        &mut reader,
        5,
        "host/workspace.setFilelists",
        json!({ "paths": ["fl_b.f", "fl_a.f"], "scope": "project", "persist": true }),
        &mut notifs,
    );
    let reord_fls = reordered["result"]["snapshot"]["filelists"]
        .as_array()
        .expect("reordered filelists");
    assert!(reord_fls[0].as_str().unwrap_or("").ends_with("fl_b.f"));
    assert!(reord_fls[1].as_str().unwrap_or("").ends_with("fl_a.f"));

    let removed = send_req(
        &mut writer,
        &mut reader,
        6,
        "host/workspace.removeFilelist",
        json!({ "path": "fl_b.f", "scope": "project", "persist": true }),
        &mut notifs,
    );
    let rem_fls = removed["result"]["snapshot"]["filelists"]
        .as_array()
        .expect("removed filelists");
    assert_eq!(rem_fls.len(), 1);
    assert!(rem_fls[0].as_str().unwrap_or("").ends_with("fl_a.f"));

    // 5. Workspace-contained FS CRUD (`createFile`, `mkdir`, `rename`, `delete`) + outside-root negative control.
    let mk = send_req(
        &mut writer,
        &mut reader,
        7,
        "host/fs.mkdir",
        json!({ "path": proj.join("rtl/new_dir").to_string_lossy() }),
        &mut notifs,
    );
    assert_eq!(mk["result"]["ok"], true);

    let cf = send_req(
        &mut writer,
        &mut reader,
        8,
        "host/fs.createFile",
        json!({ "path": proj.join("rtl/new_dir/c.sv").to_string_lossy(), "text": "module c; endmodule\n" }),
        &mut notifs,
    );
    assert_eq!(cf["result"]["ok"], true);

    let rn = send_req(
        &mut writer,
        &mut reader,
        9,
        "host/fs.rename",
        json!({
            "oldPath": proj.join("rtl/new_dir/c.sv").to_string_lossy(),
            "newPath": proj.join("rtl/new_dir/d.sv").to_string_lossy(),
        }),
        &mut notifs,
    );
    assert_eq!(rn["result"]["ok"], true);
    assert!(proj.join("rtl/new_dir/d.sv").exists());

    let del = send_req(
        &mut writer,
        &mut reader,
        10,
        "host/fs.delete",
        json!({ "path": proj.join("rtl/new_dir").to_string_lossy(), "recursive": true }),
        &mut notifs,
    );
    assert_eq!(del["result"]["ok"], true);
    assert!(!proj.join("rtl/new_dir").exists());

    // Negative control: creating a file outside the active workspace MUST fail.
    let esc = send_req(
        &mut writer,
        &mut reader,
        11,
        "host/fs.createFile",
        json!({ "path": outside.join("escape.sv").to_string_lossy() }),
        &mut notifs,
    );
    assert!(
        esc.get("error").is_some(),
        "outside-workspace write must return JSON-RPC error"
    );
    assert!(!outside.join("escape.sv").exists());

    let _ = send_req(
        &mut writer,
        &mut reader,
        12,
        "host/shutdown",
        json!({}),
        &mut notifs,
    );
    drop(writer);
    let status = child.wait().expect("wait child");
    assert!(status.success());
}

#[test]
fn project_file_round_trip_keeps_sim_and_lint_libraries_separate() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    let user_dir = root.join(".config/vplatform");
    fs::create_dir_all(&user_dir).unwrap();
    let user_config = user_dir.join("vplatform.toml");
    let personal = "[ui]\ntheme = \"bohe\"\nfont_size = 16\nvnc_crisp = false\n";
    fs::write(&user_config, personal).unwrap();
    for (name, text) in [
        ("rtl.f", "top.sv\n"),
        ("sim.f", "tb.sv\n"),
        ("top.sv", "module top; endmodule"),
        ("tb.sv", "module tb; endmodule"),
    ] {
        fs::write(root.join(name), text).unwrap();
    }
    for sub in ["first", "second"] {
        fs::create_dir(root.join(sub)).unwrap();
        fs::write(root.join(sub).join("cells.lib"), "library (test) {}").unwrap();
        fs::write(root.join(sub).join("cells.sv"), "module cells; endmodule").unwrap();
    }
    let config = root.join("vplatform.toml");
    let mut child = Command::new(env!("CARGO_BIN_EXE_vplatform-host"))
        .arg("serve")
        .env("HOME", root)
        .env("XDG_CONFIG_HOME", root.join(".config"))
        .env("PDK_TEST", "first")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut writer = BufWriter::new(child.stdin.take().unwrap());
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut id = 0;
    let mut call = |method, params| {
        id += 1;
        send_req(
            &mut writer,
            &mut reader,
            id,
            method,
            params,
            &mut Vec::new(),
        )
    };
    let open = call("host/workspace.open", json!({"root_dir":root}));
    assert_eq!(
        open["result"]["snapshot"]["filelists"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(!config.exists());
    let imported = call("host/workspace.importFilelists", json!({"paths":["rtl.f"]}));
    assert_eq!(
        imported["result"]["snapshot"]["filelists"],
        json!([root.join("rtl.f")])
    );
    let mut edit = json!({
        "snapshotId": imported["result"]["snapshot"]["snapshotId"],
        "targetName":"lint", "kind":"lint", "makeDefault":true, "topModule":"top",
        "projectFilelists":["rtl.f"], "targetFilelists":[],
        "libSearchPaths":["$PDK_TEST", "second"], "libNames":["cells","cells.lib"]
    });
    let saved = call("host/workspace.saveProject", edit.clone());
    let lint = &saved["result"]["snapshot"];
    assert_eq!(
        lint["libdbPaths"],
        json!([root.join("first/cells.lib")]),
        "{saved}"
    );
    assert_eq!(lint["librarySourceFiles"], json!([]));
    assert!(
        call("host/workspace.saveProject", edit.clone())
            .get("error")
            .is_some()
    );

    edit["snapshotId"] = lint["snapshotId"].clone();
    edit["targetName"] = json!("sim");
    edit["topModule"] = json!("tb");
    edit["kind"] = json!("sim");
    edit["makeDefault"] = json!(false);
    edit["targetFilelists"] = json!(["sim.f"]);
    edit["libSearchPaths"] = json!(["second"]);
    edit["libNames"] = json!(["cells"]);
    let sim = call("host/workspace.saveProject", edit.clone());
    let sim = &sim["result"]["snapshot"];
    assert_eq!(sim["topModule"], "tb");
    assert_eq!(sim["libdbPaths"], json!([]));
    assert_eq!(
        sim["librarySourceFiles"],
        json!([root.join("second/cells.sv")])
    );
    assert_eq!(
        sim["filelists"],
        json!([root.join("rtl.f"), root.join("sim.f")])
    );
    let reopened = call("host/workspace.open", json!({"root_dir":config}));
    let snap = &reopened["result"]["snapshot"];
    assert_eq!(snap["targetName"], "lint");
    assert_eq!(snap["topModule"], "top");
    assert_eq!(
        snap["projectUi"],
        json!({"theme":"bohe","fontSize":16,"vncCrisp":false})
    );
    assert!(!fs::read_to_string(&config).unwrap().contains("[ui]"));
    assert_eq!(fs::read_to_string(&user_config).unwrap(), personal);
    assert_eq!(snap["libSearchPaths"], json!(["$PDK_TEST", "second"]));
    assert_eq!(snap["libdbPaths"], lint["libdbPaths"]);
    assert_eq!(snap["filelists"], lint["filelists"]);
    let switched = call("host/workspace.switchTarget", json!({"target_name":"sim"}));
    assert_eq!(&switched["result"]["snapshot"], sim);
    edit["snapshotId"] = sim["snapshotId"].clone();
    let external = fs::read_to_string(&config).unwrap() + "\n[editor]\ntab_width = 2\n";
    fs::write(&config, &external).unwrap();
    assert!(
        call("host/workspace.saveProject", edit)
            .get("error")
            .is_some()
    );
    assert_eq!(fs::read_to_string(&config).unwrap(), external);
    call("host/shutdown", json!({}));
    drop(writer);
    assert!(child.wait().unwrap().success());
}
