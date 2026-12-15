//! End-to-end integration tests for M3-T1 (`vp-wave` + `host/wave.*` RPCs):
//! - Built-in pure-Rust `wellen` VCD indexing, scope/signal listing, `ScopePrefixMap` + bit-slice
//!   value queries (including `X`/`Z` and decimal string `BigInt` timestamps)
//! - External `WaveformBackend` subprocess protocol (mock `.fsdb` reader) proving `HostCleanEnv`
//!   restores `VP_ORIG_LD_LIBRARY_PATH` and strips `VP_RUNTIME_ROOT`
//! - `< 32KB` `VPW1` binary LOD delivery over the binary pipe (`serve_host_loop` + `FLAG_END_OF_STREAM`)
//! - Strict zero-TCP-port invariant (`tcp_listeners == 0`) and clean teardown.

use serde_json::{Value, json};
use std::fs;
use std::io::{BufReader, BufWriter, Cursor, Write};
use std::os::unix::net::UnixStream;
use std::process::{Command, Stdio};
use tempfile::tempdir;
use vp_protocol::{FLAG_END_OF_STREAM, read_binary_frame, read_jsonrpc_frame, write_jsonrpc_frame};
use vp_wave::{LodBucketKind, MAX_LOD_FRAME_BYTES, decode_lod_frame};
use vplatform_host::server::serve_host_loop;

const SAMPLE_VCD: &str = r#"$date Dec 10 2026 $end
$version VPlatform E2E $end
$timescale 1ns $end
$scope module tb $end
$var wire 1 ! clk $end
$scope module dut $end
$var wire 8 " bus [7:0] $end
$var wire 1 # valid $end
$upscope $end
$upscope $end
$enddefinitions $end
#0
0!
bxxxxxxxx "
x#
#10
1!
b11001010 "
1#
#20
0!
b0011zzzz "
0#
"#;

fn send_rpc(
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
fn host_wave_wellen_and_external_fsdb_host_clean_e2e() {
    let dir = tempdir().expect("tempdir");
    let vcd_path = dir.path().join("trace.vcd");
    fs::write(&vcd_path, SAMPLE_VCD).expect("write vcd");

    let fsdb_path = dir.path().join("chip.fsdb");
    fs::write(&fsdb_path, b"SYNTH_FSDB").expect("write fsdb");

    let mock_fsdb_py = dir.path().join("fsdb_sidecar.py");
    fs::write(
        &mock_fsdb_py,
        r#"import json, os, sys

def read_frame():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            return None
        s = line.decode("ascii", errors="replace").strip()
        if s == "":
            break
        if ":" in s:
            k, v = s.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    n = int(headers.get("content-length", "0"))
    return json.loads(sys.stdin.buffer.read(n).decode("utf-8"))

def write_frame(obj):
    data = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(f"Content-Length: {len(data)}\r\n\r\n".encode("ascii"))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()

while True:
    req = read_frame()
    if req is None:
        break
    rid = req.get("id")
    m = req.get("method")
    p = req.get("params") or {}
    if m == "wave/open":
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {
            "format": "fsdb",
            "timescale": "1ps",
            "timescale_fs": 1000,
            "min_time_ps": 0,
            "max_time_ps": 50000,
            "scope_count": 1,
            "signal_count": 1,
        }})
    elif m == "wave/queryValuesAtTime":
        ld = os.environ.get("LD_LIBRARY_PATH", "")
        rt = os.environ.get("VP_RUNTIME_ROOT", "")
        env_ok = (ld == "/opt/eda/verdi/lib") and (rt == "")
        vals = {sig: ("0xCAFE" if env_ok else f"LEAK:{ld}:{rt}") for sig in p.get("paths", [])}
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {"values": vals}})
    elif m == "wave/queryTransitions":
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {
            "tracks": [{
                "handle_id": 1,
                "path": "tb.dut.bus",
                "width": 16,
                "initial_value": "0x0000",
                "transitions": [[1000, "0xCAFE"], [2000, "0xXXXX"]],
            }]
        }})
    elif m == "wave/close":
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
        break
"#,
    )
    .expect("write mock fsdb");

    let host_bin = env!("CARGO_BIN_EXE_vplatform-host");
    let mut child = Command::new(host_bin)
        .arg("serve")
        .env("VP_RUNTIME_ROOT", "/opt/vplatform/runtime")
        .env("VP_ENV_SNAPSHOT_TAKEN", "1")
        .env("VP_ORIG_LD_LIBRARY_PATH", "/opt/eda/verdi/lib")
        .env("LD_LIBRARY_PATH", "/opt/vplatform/runtime/lib")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn vplatform-host");

    let mut writer = BufWriter::new(child.stdin.take().expect("stdin"));
    let mut reader = BufReader::new(child.stdout.take().expect("stdout"));

    // 1. Built-in wellen backend is listed by default.
    let backends = send_rpc(
        &mut writer,
        &mut reader,
        1,
        "host/wave.listBackends",
        json!({}),
    );
    assert_eq!(backends["result"]["backends"][0]["id"], "builtin-wellen");

    // 2. Open VCD via built-in wellen, query scopes/signals/values with ScopePrefixMap + slice.
    let opened = send_rpc(
        &mut writer,
        &mut reader,
        2,
        "host/wave.open",
        json!({ "path": vcd_path.to_string_lossy() }),
    );
    let sid = opened["result"]["session_id"]
        .as_str()
        .expect("session_id")
        .to_string();
    assert_eq!(opened["result"]["format"], "vcd");
    assert_eq!(opened["result"]["max_time_ps"], 20_000);

    let vals = send_rpc(
        &mut writer,
        &mut reader,
        3,
        "host/wave.queryValuesAtTime",
        json!({
            "session_id": sid,
            "paths": ["soc.bus", "soc.bus[7:4]", "soc.valid"],
            "time_ps": "10000",
            "scope_map": { "rtl_prefix": "soc", "wave_prefix": "tb.dut" },
            "format": "hex",
        }),
    );
    assert_eq!(vals["result"]["values"]["soc.bus"], "0xCA");
    assert_eq!(vals["result"]["values"]["soc.bus[7:4]"], "0xC");
    assert_eq!(vals["result"]["values"]["soc.valid"], "1");

    // 3. Register external .fsdb sidecar (HostCleanEnv) and verify clean EDA library isolation!
    let reg = send_rpc(
        &mut writer,
        &mut reader,
        4,
        "host/wave.registerBackend",
        json!({
            "id": "enterprise-fsdb",
            "extensions": [".fsdb"],
            "command": "python3",
            "args": [mock_fsdb_py.to_string_lossy()],
            "env_mode": "host-clean",
        }),
    );
    assert_eq!(reg["result"]["ok"], true);

    let fsdb_open = send_rpc(
        &mut writer,
        &mut reader,
        5,
        "host/wave.open",
        json!({ "path": fsdb_path.to_string_lossy() }),
    );
    let fsdb_sid = fsdb_open["result"]["session_id"]
        .as_str()
        .expect("fsdb session_id")
        .to_string();
    assert_eq!(fsdb_open["result"]["backend_id"], "enterprise-fsdb");

    let fsdb_vals = send_rpc(
        &mut writer,
        &mut reader,
        6,
        "host/wave.queryValuesAtTime",
        json!({
            "session_id": fsdb_sid,
            "paths": ["soc.bus"],
            "time_ps": 1000,
            "scope_map": { "rtl_prefix": "soc", "wave_prefix": "tb.dut" },
        }),
    );
    assert_eq!(
        fsdb_vals["result"]["values"]["soc.bus"], "0xCAFE",
        "external .fsdb backend must receive clean HostCleanEnv LD_LIBRARY_PATH and zero VP_RUNTIME_ROOT"
    );

    // 4. Confirm 0 listening TCP ports across host process.
    let ping = send_rpc(&mut writer, &mut reader, 7, "host/ping", json!({}));
    assert_eq!(ping["result"]["tcp_listeners"], 0);

    // 5. Close both sessions and shut down cleanly.
    let closed1 = send_rpc(
        &mut writer,
        &mut reader,
        8,
        "host/wave.close",
        json!({ "session_id": sid }),
    );
    assert_eq!(closed1["result"]["closed"], true);
    let closed2 = send_rpc(
        &mut writer,
        &mut reader,
        9,
        "host/wave.close",
        json!({ "session_id": fsdb_sid }),
    );
    assert_eq!(closed2["result"]["closed"], true);

    let _ = send_rpc(&mut writer, &mut reader, 10, "host/shutdown", json!({}));
    let status = child.wait().expect("wait host");
    assert!(status.success());
}

#[test]
fn host_wave_lod_streams_vpw1_binary_frame_over_binary_pipe() {
    let dir = tempdir().expect("tempdir");
    let vcd_path = dir.path().join("pipe_trace.vcd");
    fs::write(&vcd_path, SAMPLE_VCD).expect("write vcd");

    let mut req_buf = Vec::new();
    write_jsonrpc_frame(
        &mut req_buf,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "host/wave.open",
            "params": { "path": vcd_path.to_string_lossy() },
        }),
    )
    .unwrap();
    write_jsonrpc_frame(
        &mut req_buf,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "host/wave.queryViewportLod",
            "params": {
                "session_id": "wave-1",
                "paths": ["tb.clk", "tb.dut.bus"],
                "start_time_ps": 0,
                "end_time_ps": 20_000,
                "pixel_width": 200,
                "stream_id": 20_123,
            },
        }),
    )
    .unwrap();
    write_jsonrpc_frame(
        &mut req_buf,
        &json!({ "jsonrpc": "2.0", "id": 3, "method": "host/shutdown", "params": {} }),
    )
    .unwrap();

    let control_out: std::sync::Arc<std::sync::Mutex<Vec<u8>>> = Default::default();
    let binary_out: std::sync::Arc<std::sync::Mutex<Vec<u8>>> = Default::default();

    struct SharedWriter(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for SharedWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let (mut client, host_input) = UnixStream::pair().expect("control pipe");
    client
        .write_all(&req_buf)
        .expect("send requests without closing the control channel");
    serve_host_loop(
        BufReader::new(host_input),
        SharedWriter(std::sync::Arc::clone(&control_out)),
        None::<Cursor<Vec<u8>>>,
        Some(SharedWriter(std::sync::Arc::clone(&binary_out))),
        None,
    )
    .expect("serve_host_loop");

    // Inspect JSON-RPC control replies.
    let mut ctrl_reader = BufReader::new(Cursor::new(control_out.lock().unwrap().clone()));
    let r1 = read_jsonrpc_frame(&mut ctrl_reader).unwrap().unwrap();
    assert_eq!(r1["result"]["session_id"], "wave-1");
    let r2 = read_jsonrpc_frame(&mut ctrl_reader).unwrap().unwrap();
    assert_eq!(r2["result"]["delivered_via_binary_pipe"], true);
    assert_eq!(r2["result"]["stream_id"], 20_123);
    let byte_len = r2["result"]["byte_len"].as_u64().unwrap() as usize;
    assert!(byte_len > 32 && byte_len <= MAX_LOD_FRAME_BYTES);

    // Inspect raw binary frame delivered on fd 4 binary pipe!
    let mut bin_reader = Cursor::new(binary_out.lock().unwrap().clone());
    let bin_frame = read_binary_frame(&mut bin_reader).unwrap().unwrap();
    assert_eq!(bin_frame.header.stream_id, 20_123);
    assert_eq!(
        bin_frame.header.flags & FLAG_END_OF_STREAM,
        FLAG_END_OF_STREAM
    );
    assert_eq!(bin_frame.payload.len(), byte_len);

    let decoded = decode_lod_frame(&bin_frame.payload).expect("decode VPW1 LOD");
    assert_eq!(decoded.tracks.len(), 2);
    assert_eq!(decoded.bucket_count, 200);
    assert!(
        decoded.tracks[1]
            .runs
            .iter()
            .any(|r| r.kind == LodBucketKind::StableX),
        "bus track must preserve initial X state"
    );
}
