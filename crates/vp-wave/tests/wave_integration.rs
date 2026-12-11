#![forbid(unsafe_code)]

use std::fs;
use tempfile::tempdir;
use vp_protocol::ExecEnvMode;
use vp_wave::{
    BackendProcessEnv, ExternalBackendSpec, LodBucketKind, MAX_LOD_FRAME_BYTES, ScopePrefixMap,
    SignalTrackTransitions, ValueFormat, ViewportLodRequest, WaveSessionManager,
    build_and_encode_bounded_lod_frame, decode_lod_frame,
};

const SAMPLE_VCD: &str = r#"$date
   Dec 10 2026
$end
$version
   VPlatform Synthetic VCD
$end
$timescale 1ns $end
$scope module tb_top $end
$var wire 1 ! clk $end
$scope module dut $end
$var wire 1 " rst_n $end
$scope module u_alu $end
$var wire 8 # data [7:0] $end
$var wire 1 $ err $end
$upscope $end
$upscope $end
$upscope $end
$enddefinitions $end
#0
0!
0"
bxxxxxxxx #
x$
#5
1!
#10
0!
1"
b10100101 #
0$
#15
1!
b1111zzzz #
1$
#20
0!
b00001111 #
0$
#25
1!
"#;

#[test]
fn wellen_backend_indexes_vcd_queries_values_slices_and_emits_bounded_lod() {
    let dir = tempdir().unwrap();
    let vcd_path = dir.path().join("alu_trace.vcd");
    fs::write(&vcd_path, SAMPLE_VCD).unwrap();

    let mut mgr = WaveSessionManager::new();
    let summary = mgr
        .open_with_env(&vcd_path, None, |_| BackendProcessEnv::default())
        .unwrap();
    assert_eq!(summary.format, "vcd");
    assert_eq!(summary.backend_id, "builtin-wellen");
    assert_eq!(summary.timescale, "1ns");
    assert_eq!(summary.min_time_ps, 0);
    assert_eq!(summary.max_time_ps, 25_000);
    assert_eq!(summary.scope_count, 3);
    assert_eq!(summary.signal_count, 4);

    // Scope traversal
    let roots = mgr.list_scopes(&summary.session_id, None).unwrap();
    assert_eq!(roots.len(), 1);
    assert_eq!(roots[0].full_path, "tb_top");
    let dut_scopes = mgr
        .list_scopes(&summary.session_id, Some("tb_top"))
        .unwrap();
    assert_eq!(dut_scopes.len(), 1);
    assert_eq!(dut_scopes[0].full_path, "tb_top.dut");

    // Signal listing & filtering
    let (total, sigs) = mgr
        .list_signals(&summary.session_id, Some("tb_top.dut.u_alu"), None, 0, 50)
        .unwrap();
    assert_eq!(total, 2);
    assert!(sigs.iter().any(|s| s.name == "data" && s.width == 8));

    // Query values at time using RTL <-> Wave ScopePrefixMap + bit-slice query!
    let scope_map = ScopePrefixMap {
        rtl_prefix: "soc_top".to_string(),
        wave_prefix: "tb_top.dut".to_string(),
    };

    // At t = 0ps: rst_n=0, data=0xXX, err=X
    let vals_t0 = mgr
        .query_values_at_time(
            &summary.session_id,
            &[
                "tb_top.clk".to_string(),
                "soc_top.rst_n".to_string(),
                "soc_top.u_alu.data".to_string(),
                "soc_top.u_alu.err".to_string(),
            ],
            0,
            Some(&scope_map),
            ValueFormat::Auto,
        )
        .unwrap();
    assert_eq!(vals_t0.get("tb_top.clk").map(String::as_str), Some("0"));
    assert_eq!(vals_t0.get("soc_top.rst_n").map(String::as_str), Some("0"));
    assert_eq!(
        vals_t0.get("soc_top.u_alu.data").map(String::as_str),
        Some("0xXX")
    );
    assert_eq!(
        vals_t0.get("soc_top.u_alu.err").map(String::as_str),
        Some("X")
    );

    // At t = 12_000ps (12ns): clk=0, rst_n=1, data=0xA5, data[7:4]=0xA, err=0
    let vals_t12 = mgr
        .query_values_at_time(
            &summary.session_id,
            &[
                "soc_top.u_alu.data".to_string(),
                "soc_top.u_alu.data[7:4]".to_string(),
                "soc_top.u_alu.err".to_string(),
            ],
            12_000,
            Some(&scope_map),
            ValueFormat::Hex,
        )
        .unwrap();
    assert_eq!(
        vals_t12.get("soc_top.u_alu.data").map(String::as_str),
        Some("0xA5")
    );
    assert_eq!(
        vals_t12.get("soc_top.u_alu.data[7:4]").map(String::as_str),
        Some("0xA")
    );
    assert_eq!(
        vals_t12.get("soc_top.u_alu.err").map(String::as_str),
        Some("0")
    );

    // At t = 15_000ps (15ns): data=0xFZ (high nibble 1111=F, low nibble zzzz=Z), err=1
    let vals_t15 = mgr
        .query_values_at_time(
            &summary.session_id,
            &[
                "soc_top.u_alu.data".to_string(),
                "soc_top.u_alu.err".to_string(),
            ],
            15_000,
            Some(&scope_map),
            ValueFormat::Hex,
        )
        .unwrap();
    assert_eq!(
        vals_t15.get("soc_top.u_alu.data").map(String::as_str),
        Some("0xFZ")
    );
    assert_eq!(
        vals_t15.get("soc_top.u_alu.err").map(String::as_str),
        Some("1")
    );

    // Viewport LOD binary frame (strictly < 32KB, decodes cleanly, preserves X/Z & bus labels)
    let (lod_frame, lod_bytes) = mgr
        .query_viewport_lod(
            &summary.session_id,
            &ViewportLodRequest {
                paths: vec![
                    "tb_top.clk".to_string(),
                    "soc_top.u_alu.data".to_string(),
                    "soc_top.u_alu.err".to_string(),
                ],
                start_time_ps: 0,
                end_time_ps: 25_000,
                pixel_width: 250,
                scope_map: Some(scope_map),
                format: ValueFormat::Hex,
            },
        )
        .unwrap();
    assert!(lod_bytes.len() <= MAX_LOD_FRAME_BYTES);
    assert_eq!(decode_lod_frame(&lod_bytes).unwrap(), lod_frame);
    assert_eq!(lod_frame.tracks.len(), 3);
    assert!(
        lod_frame.tracks[1]
            .labels
            .iter()
            .any(|l| l.text == "0xA5" || l.text == "0xFZ"),
        "zoomed-in bus track should carry human-readable 4-state hex labels"
    );
    assert!(
        lod_frame.tracks[2]
            .runs
            .iter()
            .any(|r| r.kind == LodBucketKind::StableX),
        "err track must preserve initial X state"
    );

    assert!(mgr.close(&summary.session_id));
}

#[test]
fn wellen_validates_declared_slice_indices_for_values_and_lod() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("declared-indices.vcd");
    fs::write(
        &path,
        r#"$timescale 1ps $end
$scope module tb $end
$var wire 4 ! desc [11:8] $end
$var wire 4 # asc [-2:1] $end
$var wire 1 $ bit [9] $end
$var real 1 % real_value $end
$upscope $end
$enddefinitions $end
#0
b1010 !
b1010 #
1$
r2.5 %
#1
b0101 !
b0110 #
#2
"#,
    )
    .unwrap();
    let mut mgr = WaveSessionManager::new();
    let summary = mgr
        .open_with_env(&path, None, |_| BackendProcessEnv::default())
        .unwrap();
    let paths = [
        "tb.desc[11:10]",
        "tb.asc[-2:-1]",
        "tb.bit[9]",
        "tb.desc[0]",
        "tb.asc[-3]",
        "tb.bit[0]",
        "tb.real_value[0]",
        "tb.desc[9223372036854775807:-9223372036854775808]",
    ]
    .map(String::from);
    let values = mgr
        .query_values_at_time(&summary.session_id, &paths, 0, None, ValueFormat::Bin)
        .unwrap();
    assert_eq!(values.get(&paths[0]).map(String::as_str), Some("0b10"));
    assert_eq!(values.get(&paths[1]).map(String::as_str), Some("0b10"));
    assert_eq!(values.get(&paths[2]).map(String::as_str), Some("1"));
    assert!(paths[3..].iter().all(|p| !values.contains_key(p)));
    let (lod, bytes) = mgr
        .query_viewport_lod(
            &summary.session_id,
            &ViewportLodRequest {
                paths: paths.into_iter().collect(),
                start_time_ps: 0,
                end_time_ps: 2,
                pixel_width: 2,
                scope_map: None,
                format: ValueFormat::Bin,
            },
        )
        .unwrap();
    assert_eq!(decode_lod_frame(&bytes).unwrap(), lod);
    assert_eq!(lod.tracks[0].bit_width, 2);
    assert_eq!(lod.tracks[1].bit_width, 2);
    assert_eq!(lod.tracks[2].bit_width, 1);
    assert!(lod.tracks[3..].iter().all(|track| {
        track.labels.is_empty()
            && track
                .runs
                .iter()
                .all(|run| run.kind == LodBucketKind::NoData)
    }));
}

#[test]
fn external_subprocess_backend_plugs_in_losslessly_for_proprietary_fsdb_extension() {
    let dir = tempdir().unwrap();
    let mock_fsdb_file = dir.path().join("sim_dump.fsdb");
    fs::write(&mock_fsdb_file, b"MOCK_FSDB_HEADER").unwrap();

    let sidecar_script = dir.path().join("mock_fsdb_backend.py");
    fs::write(
        &sidecar_script,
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
    body = sys.stdin.buffer.read(n)
    return json.loads(body.decode("utf-8"))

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
        write_frame({"jsonrpc": "2.0", "method": "wave/progress", "params": {"percent": 50}})
        write_frame({"jsonrpc": "2.0", "id": rid + 100, "result": {"format": "wrong"}})
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {
            "format": "fsdb",
            "timescale": "1ps",
            "timescale_fs": 1000,
            "min_time_ps": 0,
            "max_time_ps": 10000,
            "scope_count": 2,
            "signal_count": 2,
        }})
    elif m == "wave/listScopes":
        parent = p.get("parent_path") or ""
        scopes = (
            [{"name": "tb", "full_path": "tb", "kind": "Module", "children_count": 1, "signal_count": 0}]
            if parent == "" else
            [{"name": "dut", "full_path": "tb.dut", "kind": "Module", "children_count": 0, "signal_count": 2}]
        )
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {"scopes": scopes}})
    elif m == "wave/listSignals":
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {
            "total": 2,
            "signals": [
                {"handle_id": 1, "name": "clk", "full_path": "tb.dut.clk", "width": 1, "var_type": "Wire"},
                {"handle_id": 2, "name": "bus", "full_path": "tb.dut.bus", "width": 8, "var_type": "Wire"},
            ],
        }})
    elif m == "wave/queryValuesAtTime":
        t = p.get("time_ps", 0)
        sentinel = os.environ.get("EDA_CLEAN_PROBE", "missing")
        vals = {}
        for sig in p.get("paths", []):
            if sig.endswith("clk"):
                vals[sig] = "1" if (t // 500) % 2 == 1 else "0"
            elif sig.endswith("bus"):
                vals[sig] = f"0xBEEF" if sentinel == "host-clean-ok" else "0xBAD"
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {"values": vals}})
    elif m == "wave/queryTransitions":
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {
            "tracks": [{
                "handle_id": 2,
                "path": "tb.dut.bus",
                "width": 8,
                "initial_value": "0x00",
                "transitions": [[1000, "0x12"], [2000, "0xXX"], [3000, "0x34"]],
            }]
        }})
    elif m == "wave/close":
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
        break
"#,
    )
    .unwrap();

    let mut mgr = WaveSessionManager::new();
    mgr.register_backend(ExternalBackendSpec {
        id: "mock-fsdb-reader".to_string(),
        extensions: vec![".fsdb".to_string()],
        command: "python3".to_string(),
        args: vec![sidecar_script.to_string_lossy().to_string()],
        env_mode: ExecEnvMode::HostClean,
        extra_env: Default::default(),
    })
    .unwrap();

    assert_eq!(mgr.list_backends().len(), 2);

    let summary = mgr
        .open_with_env(&mock_fsdb_file, None, |mode| {
            assert_eq!(mode, ExecEnvMode::HostClean);
            let mut env = BackendProcessEnv::default();
            env.vars
                .insert("EDA_CLEAN_PROBE".to_string(), "host-clean-ok".to_string());
            env
        })
        .unwrap();
    assert_eq!(summary.backend_id, "mock-fsdb-reader");
    assert_eq!(summary.format, "fsdb");

    let scopes = mgr.list_scopes(&summary.session_id, None).unwrap();
    assert_eq!(scopes[0].full_path, "tb");

    let scope_map = ScopePrefixMap {
        rtl_prefix: "soc_top".to_string(),
        wave_prefix: "tb.dut".to_string(),
    };
    let vals = mgr
        .query_values_at_time(
            &summary.session_id,
            &["soc_top.clk".to_string(), "soc_top.bus".to_string()],
            500,
            Some(&scope_map),
            ValueFormat::Hex,
        )
        .unwrap();
    assert_eq!(vals.get("soc_top.clk").map(String::as_str), Some("1"));
    assert_eq!(vals.get("soc_top.bus").map(String::as_str), Some("0xBEEF"));

    let (lod, bytes) = mgr
        .query_viewport_lod(
            &summary.session_id,
            &ViewportLodRequest {
                paths: vec!["soc_top.bus".to_string()],
                start_time_ps: 0,
                end_time_ps: 5000,
                pixel_width: 200,
                scope_map: Some(scope_map),
                format: ValueFormat::Hex,
            },
        )
        .unwrap();
    assert!(bytes.len() <= MAX_LOD_FRAME_BYTES);
    assert_eq!(decode_lod_frame(&bytes).unwrap(), lod);
    assert!(
        lod.tracks[0]
            .runs
            .iter()
            .any(|r| r.kind == LodBucketKind::StableX)
    );

    assert!(mgr.close(&summary.session_id));
}

#[test]
fn wellen_sub_picosecond_comparisons_and_delta_cycle_xz_glitches_are_exact() {
    let dir = tempdir().unwrap();

    // 1. Sub-picosecond timescale (100fs): ticks 0 (0fs -> 0), 5 (500fs -> 1), 10 (1000fs -> 0).
    let sub_ps_vcd = dir.path().join("sub_ps.vcd");
    fs::write(
        &sub_ps_vcd,
        r#"$timescale 100fs $end
$scope module tb $end
$var wire 1 ! sig $end
$upscope $end
$enddefinitions $end
#0
0!
#5
1!
#10
0!
"#,
    )
    .unwrap();

    let mut mgr = WaveSessionManager::new();
    let s1 = mgr
        .open_with_env(&sub_ps_vcd, None, |_| BackendProcessEnv::default())
        .unwrap();
    // Querying 0ps MUST return tick 0 ("0"), NOT tick 5 (500fs -> "1").
    let v0 = mgr
        .query_values_at_time(
            &s1.session_id,
            &["tb.sig".to_string()],
            0,
            None,
            ValueFormat::Auto,
        )
        .unwrap();
    assert_eq!(v0.get("tb.sig").map(String::as_str), Some("0"));
    let v1 = mgr
        .query_values_at_time(
            &s1.session_id,
            &["tb.sig".to_string()],
            1,
            None,
            ValueFormat::Auto,
        )
        .unwrap();
    assert_eq!(v1.get("tb.sig").map(String::as_str), Some("0"));

    // 2. Delta-cycle glitch `0 -> X -> 1` at the exact same timestamp #10:
    //    Point query selects final settled "1", while LOD preserves MultiToggleWithXZ!
    let delta_vcd = dir.path().join("delta_glitch.vcd");
    fs::write(
        &delta_vcd,
        r#"$timescale 1ns $end
$scope module tb $end
$var wire 1 ! sig $end
$upscope $end
$enddefinitions $end
#0
0!
#10
0!
x!
1!
#20
1!
"#,
    )
    .unwrap();
    let s2 = mgr
        .open_with_env(&delta_vcd, None, |_| BackendProcessEnv::default())
        .unwrap();
    let settled = mgr
        .query_values_at_time(
            &s2.session_id,
            &["tb.sig".to_string()],
            10_000,
            None,
            ValueFormat::Auto,
        )
        .unwrap();
    assert_eq!(settled.get("tb.sig").map(String::as_str), Some("1"));

    let (lod, bytes) = mgr
        .query_viewport_lod(
            &s2.session_id,
            &ViewportLodRequest {
                paths: vec!["tb.sig".to_string()],
                start_time_ps: 0,
                end_time_ps: 20_000,
                pixel_width: 20,
                scope_map: None,
                format: ValueFormat::Auto,
            },
        )
        .unwrap();
    assert!(bytes.len() <= MAX_LOD_FRAME_BYTES);
    assert_eq!(decode_lod_frame(&bytes).unwrap(), lod);
    assert!(
        lod.tracks[0]
            .runs
            .iter()
            .any(|r| r.kind == LodBucketKind::MultiToggleWithXZ),
        "delta-cycle 0 -> X -> 1 glitch at #10 must be flagged as MultiToggleWithXZ"
    );
}

#[test]
fn wellen_viewport_matches_formatted_lod_for_slices_and_duplicate_paths() {
    let dir = tempdir().unwrap();
    let trace = dir.path().join("sliced.vcd");
    fs::write(
        &trace,
        "$timescale 100fs $end\n$scope module tb $end\n$var wire 8 ! bus [7:0] $end\n$upscope $end\n$enddefinitions $end\n#0\nb01010000 !\n#5\nb0101x001 !\nb01010001 !\n#20\nb01010011 !\n#40\nb01011111 !\n#41\nb11111111 !\n",
    )
    .unwrap();
    let mut mgr = WaveSessionManager::new();
    let summary = mgr
        .open_with_env(&trace, None, |_| BackendProcessEnv::default())
        .unwrap();
    let paths = ["tb.bus[3:0]", "tb.bus", "tb.bus[3:0]", "tb.missing"];

    for (format, slice_values, bus_values) in [
        (
            ValueFormat::Hex,
            ["0x0", "0xX", "0x1", "0x3", "0xF"],
            ["0x50", "0x5X", "0x51", "0x53", "0x5F"],
        ),
        (
            ValueFormat::Unsigned,
            ["0", "0xX", "1", "3", "15"],
            ["80", "0x5X", "81", "83", "95"],
        ),
    ] {
        for (start, end, pixels) in [(0, 4, 8), (0, 4, 1), (2, 4, 8), (4, 4, 8)] {
            let expected_track = |path: &str, width, values: [&str; 5]| SignalTrackTransitions {
                handle_id: 1,
                path: path.into(),
                width,
                initial_value: Some(
                    values[match start {
                        0 => 0,
                        2 => 3,
                        _ => 4,
                    }]
                    .into(),
                ),
                transitions: [1, 1, 2, 4]
                    .into_iter()
                    .zip(values.into_iter().skip(1))
                    .filter(|(time, _)| *time > start)
                    .map(|(time, value)| (time, value.into()))
                    .collect(),
            };
            let slice = expected_track(paths[0], 4, slice_values);
            let expected = build_and_encode_bounded_lod_frame(
                &[
                    slice.clone(),
                    expected_track(paths[1], 8, bus_values),
                    slice,
                    SignalTrackTransitions {
                        handle_id: 3,
                        path: paths[3].into(),
                        width: 1,
                        initial_value: None,
                        transitions: Vec::new(),
                    },
                ],
                start,
                end,
                pixels,
            )
            .unwrap();
            let actual = mgr
                .query_viewport_lod(
                    &summary.session_id,
                    &ViewportLodRequest {
                        paths: paths.map(String::from).to_vec(),
                        start_time_ps: start,
                        end_time_ps: end,
                        pixel_width: pixels,
                        scope_map: None,
                        format,
                    },
                )
                .unwrap();
            assert_eq!(actual, expected, "{format:?} at {start}..={end} ps");
        }
    }
}
