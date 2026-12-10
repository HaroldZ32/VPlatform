//! End-to-end verification of `vplatform-host serve --stdio-mux` (single-channel SSH/Tauri
//! multiplexed zero-port transport carrying interleaved JSON-RPC + binary PTY/VPW1 frames).

use serde_json::{Value, json};
use std::fs;
use std::io::{BufReader, BufWriter};
use std::process::{Command, Stdio};
use tempfile::tempdir;
use vp_protocol::{
    BinaryFrame, FLAG_END_OF_STREAM, MuxFrame, read_mux_frame, write_mux_binary, write_mux_control,
};
use vp_wave::decode_lod_frame;

fn send_mux_rpc(
    writer: &mut BufWriter<std::process::ChildStdin>,
    reader: &mut BufReader<std::process::ChildStdout>,
    id: u64,
    method: &str,
    params: Value,
    binary_rx: &mut Vec<BinaryFrame>,
) -> Value {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    write_mux_control(writer, &req).expect("write mux rpc");
    loop {
        match read_mux_frame(reader).expect("read mux").expect("EOF") {
            MuxFrame::Control(msg) => {
                if msg.get("id").and_then(Value::as_u64) == Some(id) {
                    return msg;
                }
            }
            MuxFrame::Binary(bf) => binary_rx.push(bf),
        }
    }
}

#[test]
fn stdio_mux_carries_control_loopback_and_vpw1_waveform_lod_over_single_pipe() {
    let dir = tempdir().expect("tempdir");
    let vcd = dir.path().join("mux.vcd");
    fs::write(
        &vcd,
        "$timescale 1ns $end\n$scope module tb $end\n$var wire 8 ! bus [7:0] $end\n$upscope $end\n$enddefinitions $end\n#0\nb10100101 !\n#10\nb11110000 !\n",
    )
    .expect("write vcd");

    let host_bin = env!("CARGO_BIN_EXE_vplatform-host");
    let mut child = Command::new(host_bin)
        .args(["serve", "--stdio-mux"])
        .env("VPLATFORM_DISABLE_AUTO_DISCOVERY", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn vplatform-host --stdio-mux");

    let mut writer = BufWriter::new(child.stdin.take().expect("stdin"));
    let mut reader = BufReader::new(child.stdout.take().expect("stdout"));
    let mut bin_rx = Vec::new();

    // 1. Control RPC works with tcp_listeners == 0.
    let ping = send_mux_rpc(
        &mut writer,
        &mut reader,
        1,
        "host/ping",
        json!({}),
        &mut bin_rx,
    );
    assert_eq!(ping["result"]["ok"], true);
    assert_eq!(ping["result"]["tcp_listeners"], 0);

    // 2. Binary loopback echo (stream_id == 0) round-trips over single stdio mux!
    let echo_frame = BinaryFrame::new(0, 0, b"SSH_MUX_HELLO".to_vec()).unwrap();
    write_mux_binary(&mut writer, &echo_frame).unwrap();
    let echoed = match read_mux_frame(&mut reader).unwrap().unwrap() {
        MuxFrame::Binary(b) => b,
        other => panic!("expected echoed Binary frame, got {other:?}"),
    };
    assert_eq!(echoed, echo_frame);

    // 3. Wave LOD binary frame (`VPW1`) arrives seamlessly interleaved over the exact same stdio pipe!
    let opened = send_mux_rpc(
        &mut writer,
        &mut reader,
        2,
        "host/wave.open",
        json!({ "path": vcd.to_string_lossy() }),
        &mut bin_rx,
    );
    let sid = opened["result"]["session_id"].as_str().unwrap().to_string();

    let lod_res = send_mux_rpc(
        &mut writer,
        &mut reader,
        3,
        "host/wave.queryViewportLod",
        json!({
            "session_id": sid,
            "paths": ["tb.bus"],
            "start_time_ps": 0,
            "end_time_ps": 10_000,
            "pixel_width": 100,
            "stream_id": 20_500,
        }),
        &mut bin_rx,
    );
    assert_eq!(lod_res["result"]["delivered_via_binary_pipe"], true);
    let vpw1_frame = bin_rx
        .iter()
        .find(|f| f.header.stream_id == 20_500)
        .expect("VPW1 binary frame must be received on multiplexed stdout");
    assert_eq!(
        vpw1_frame.header.flags & FLAG_END_OF_STREAM,
        FLAG_END_OF_STREAM
    );
    let decoded = decode_lod_frame(&vpw1_frame.payload).expect("decode VPW1");
    assert_eq!(decoded.tracks.len(), 1);
    assert_eq!(decoded.bucket_count, 100);

    let _ = send_mux_rpc(
        &mut writer,
        &mut reader,
        4,
        "host/shutdown",
        json!({}),
        &mut bin_rx,
    );
    assert!(child.wait().expect("wait").success());
}
