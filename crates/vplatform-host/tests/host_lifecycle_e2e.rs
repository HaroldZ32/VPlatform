use serde_json::{Value, json};
use std::cell::RefCell;
use std::fs;
use std::io::{self, BufReader, BufWriter, Cursor, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use tempfile::tempdir;
use vp_protocol::{
    MuxFrame, read_jsonrpc_frame, read_mux_frame, write_jsonrpc_frame, write_mux_control,
};
use vplatform_host::server::serve_host_loop;

const NDJSON_SIDECAR: &str = r#"
import json, os, signal, socket, sys, time

signal.signal(signal.SIGTERM, signal.SIG_IGN)
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sys.argv[1])
server.listen()
conn, _ = server.accept()
with conn.makefile('rwb') as pipe:
    def send(value):
        pipe.write(json.dumps({'jsonrpc': '2.0', **value}).encode() + b'\n')
        pipe.flush()
    for line in pipe:
        request = json.loads(line)
        if request['method'] == 'mock/readWorkspace':
            send({'method': 'mock/progress', 'params': {'state': 'reading'}})
            time.sleep(5)
        elif request['method'] == 'mock/cannotReadWorkspace':
            sys.exit(7)
        if 'id' in request:
            send({'id': request['id'], 'result': {'pid': os.getpid(), 'params': request['params']}})
"#;

struct Host {
    child: Child,
    input: Option<BufWriter<ChildStdin>>,
    responses: mpsc::Receiver<Value>,
    buffered: RefCell<Vec<Value>>,
    next_request: u64,
    mux: bool,
}

impl Host {
    fn new(mux: bool) -> Self {
        Self::with_command(mux, Command::new(env!("CARGO_BIN_EXE_vplatform-host")))
    }

    fn with_command(mux: bool, mut command: Command) -> Self {
        command.arg("serve");
        if mux {
            command.arg("--stdio-mux");
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("start host");
        let input = Some(BufWriter::new(child.stdin.take().expect("host stdin")));
        let mut output = BufReader::new(child.stdout.take().expect("host stdout"));
        let (sender, responses) = mpsc::channel();
        thread::spawn(move || {
            if mux {
                while let Ok(Some(frame)) = read_mux_frame(&mut output) {
                    if let MuxFrame::Control(value) = frame
                        && sender.send(value).is_err()
                    {
                        return;
                    }
                }
            } else {
                while let Ok(Some(value)) = read_jsonrpc_frame(&mut output) {
                    if sender.send(value).is_err() {
                        return;
                    }
                }
            }
        });
        Self {
            child,
            input,
            responses,
            buffered: RefCell::default(),
            next_request: 1,
            mux,
        }
    }

    fn send(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next_request;
        self.next_request += 1;
        let frame = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let input = self.input.as_mut().expect("connected host");
        if self.mux {
            write_mux_control(input, &frame)
        } else {
            write_jsonrpc_frame(input, &frame)
        }
        .expect("send host request");
        id
    }

    fn until(&self, mut matches: impl FnMut(&Value) -> bool) -> Value {
        let mut buffered = self.buffered.borrow_mut();
        if let Some(index) = buffered.iter().position(&mut matches) {
            return buffered.remove(index);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let value = self
                .responses
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("receive host response");
            if matches(&value) {
                return value;
            }
            buffered.push(value);
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.send(method, params);
        self.until(|value| value["id"] == id)
    }

    fn start_daemon(&mut self, script: &Path, id: &str, restart: &str) -> Value {
        let response = self.call("host/daemon.ensureStarted", json!({
            "daemon_id": id, "command": "PATH:python3", "args": [script, "${VP_SOCKET}"],
            "env_mode": "host-clean", "transport": "unix-socket", "framing": "ndjson", "restart_policy": restart,
        }));
        assert_eq!(response["result"]["status"], "running", "{response}");
        response["result"].clone()
    }

    fn close_within_second(&mut self) {
        let now = Instant::now();
        drop(self.input.take());
        loop {
            if let Some(status) = self.child.try_wait().expect("poll host") {
                assert!(status.success(), "{status}");
                assert!(now.elapsed() < Duration::from_secs(1));
                return;
            }
            assert!(
                now.elapsed() < Duration::from_secs(1),
                "host did not exit after stdin closed"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        drop(self.input.take());
        if self.child.try_wait().is_ok_and(|status| status.is_none()) {
            let deadline = Instant::now() + Duration::from_secs(1);
            while self.child.try_wait().is_ok_and(|status| status.is_none())
                && Instant::now() < deadline
            {
                thread::sleep(Duration::from_millis(10));
            }
            if self.child.try_wait().is_ok_and(|status| status.is_none()) {
                drop(self.child.kill());
                drop(self.child.wait());
            }
        }
    }
}

#[test]
fn closing_piped_input_keeps_complete_request_replies() {
    for mux in [false, true] {
        let mut host = Host::new(mux);
        let first_ping = host.send("host/ping", json!({}));
        let unknown = host.send("host/unknown", json!({}));
        let last_ping = host.send("host/ping", json!({}));
        host.close_within_second();

        let first = host.until(|value| value["id"] == first_ping);
        assert_eq!(first["result"]["ok"], true);
        assert_eq!(first["result"]["tcp_listeners"], 0);
        assert_eq!(
            host.until(|value| value["id"] == unknown)["error"]["code"],
            -32601
        );
        assert_eq!(
            host.until(|value| value["id"] == last_ping)["result"]["ok"],
            true
        );
    }
}

#[test]
fn closing_piped_input_bounds_a_blocked_response_writer() {
    struct BlockedWriter {
        entered: mpsc::Sender<()>,
        reader_closed: mpsc::Receiver<()>,
    }

    impl Write for BlockedWriter {
        fn write(&mut self, _bytes: &[u8]) -> io::Result<usize> {
            let _ = self.entered.send(());
            let _ = self.reader_closed.recv();
            Err(io::ErrorKind::BrokenPipe.into())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let (close_reader, reader_closed) = mpsc::channel();
    let (entered, writer_entered) = mpsc::channel();
    let mut input = Vec::new();
    write_jsonrpc_frame(
        &mut input,
        &json!({"jsonrpc":"2.0","id":1,"method":"host/ping"}),
    )
    .expect("frame piped ping");

    let start = Instant::now();
    let result = serve_host_loop(
        Cursor::new(input),
        BlockedWriter {
            entered,
            reader_closed,
        },
        None::<Cursor<Vec<u8>>>,
        None::<Vec<u8>>,
        None,
    );
    drop(close_reader);
    assert_eq!(
        result
            .expect_err("blocked output reaches the EOF deadline")
            .kind(),
        io::ErrorKind::TimedOut
    );
    assert!(
        writer_entered.try_recv().is_ok(),
        "dispatcher began the response"
    );
    assert!(
        start.elapsed() < Duration::from_secs(1),
        "host exceeded its shutdown bound"
    );
}

#[test]
fn editor_and_folder_reads_do_not_wait_for_background_analysis() {
    let temp = tempdir().unwrap();
    let script = temp.path().join("sidecar.py");
    fs::write(&script, NDJSON_SIDECAR).unwrap();
    let rtl = temp.path().join("rtl");
    fs::create_dir(&rtl).unwrap();
    fs::write(rtl.join("top.sv"), "module top; endmodule").unwrap();
    fs::write(temp.path().join("top.f"), "rtl/top.sv\n").unwrap();
    for mux in [false, true] {
        let mut host = Host::new(mux);
        let opened = host.call(
            "host/workspace.open",
            json!({"root_dir":temp.path(),"preview":true}),
        );
        let snapshot = &opened["result"]["snapshot"]["snapshotId"];
        assert!(snapshot.is_string());
        let preview = host.until(|value| value["method"] == "workspace/opening");
        assert_eq!(
            preview["params"]["rootDir"],
            opened["result"]["snapshot"]["rootDir"]
        );
        let expired = host.call(
            "host/workspace.listDir",
            json!({"snapshot_id":preview["params"]["snapshotId"],"dir":rtl}),
        );
        assert_eq!(expired["error"]["code"], -32041);
        host.start_daemon(&script, "workspace", "never");
        let busy = host.send(
            "host/daemon.request",
            json!({"daemon_id":"workspace","method":"mock/readWorkspace"}),
        );
        host.until(|value| value["params"]["method"] == "mock/progress");
        let read = host.send(
            "host/fs.readText",
            json!({"path":rtl.join("top.sv"),"independent":true}),
        );
        let root = host.send(
            "host/workspace.listFiles",
            json!({"snapshot_id":snapshot,"max_depth":0}),
        );
        let folder = host.send(
            "host/workspace.listDir",
            json!({"snapshot_id":snapshot,"dir":rtl}),
        );
        let before_analysis = |id| {
            let response = host.until(|value| value["id"] == id || value["id"] == busy);
            assert_eq!(response["id"], id, "read was blocked by analysis");
            response["result"].clone()
        };
        assert_eq!(before_analysis(read)["text"], "module top; endmodule");
        assert_eq!(before_analysis(root)["tree"][0]["inFilelist"], true);
        assert_eq!(before_analysis(folder)["entries"][0]["inFilelist"], true);
        host.close_within_second();
    }
}

#[test]
fn closing_connected_client_reaps_busy_daemon_and_other_groups() {
    let temp = tempdir().expect("temporary test directory");
    let script = temp.path().join("sidecar.py");
    fs::write(&script, NDJSON_SIDECAR).expect("write sidecar");
    for mux in [false, true] {
        let mut host = Host::new(mux);
        let daemons = ["workspace", "waveform", "schematic"]
            .map(|id| host.start_daemon(&script, id, "never"));
        let task = host.call(
            "host/task.spawn",
            json!({"command":"/bin/sleep","args":["10"],"label":"test","owner_plugin_id":"mock"}),
        );
        let pty = host.call(
            "host/pty.spawn",
            json!({"shell":"/bin/sleep","args":["10"]}),
        );
        let pending = host.send(
            "host/daemon.request",
            json!({"daemon_id":"workspace","method":"mock/readWorkspace"}),
        );
        host.until(|value| value["params"]["method"] == "mock/progress");
        let ping = host.send("host/ping", json!({}));
        host.close_within_second();
        assert_eq!(
            host.until(|value| value["id"] == pending)["error"]["code"],
            -32013
        );
        assert_eq!(
            host.until(|value| value["id"] == ping)["result"]["ok"],
            true
        );
        for daemon in &daemons {
            assert!(!Path::new(daemon["socket_path"].as_str().expect("socket path")).exists());
        }
        for process in daemons.iter().chain([&task["result"], &pty["result"]]) {
            let pid = process["pid"].as_u64().expect("child PID");
            assert!(
                !Path::new(&format!("/proc/{pid}")).exists(),
                "child {pid} was not reaped"
            );
        }
    }
}

#[test]
fn daemon_stderr_is_bounded_and_identified_before_socket_connect() {
    let temp = tempdir().unwrap();
    let script = temp.path().join("logging.py");
    fs::write(&script, format!(
        "import sys\nprint('x' * 200000, file=sys.stderr)\nprint('error: design.f:42:3', file=sys.stderr)\nprint('API_KEY=fixture', file=sys.stderr)\n{NDJSON_SIDECAR}"
    )).unwrap();
    let mut host = Host::new(false);
    let started = host.start_daemon(&script, "fixture", "never");
    let next = || host.until(|value| value["method"] == "host/daemon.stderr")["params"].clone();
    assert!(next()["text"].as_str().unwrap().len() < 4200);
    let entry = next();
    assert_eq!(entry["daemon_id"], "fixture");
    assert_eq!(entry["generation"], started["generation"]);
    assert_eq!(entry["text"], "error: design.f:42:3");
    assert_eq!(next()["text"], "Sensitive daemon output <masked>");
    host.close_within_second();
}

#[test]
fn daemon_round_trip_reconnects_after_a_failed_workspace_read() {
    let temp = tempdir().expect("temporary test directory");
    let script = temp.path().join("sidecar.py");
    fs::write(&script, NDJSON_SIDECAR).expect("write sidecar");
    let mut host = Host::new(false);
    let unsupported = host.call(
        "host/daemon.ensureStarted",
        json!({
            "daemon_id":"unsupported", "command":"/no/such/executable", "framing":"raw-binary",
        }),
    );
    assert_eq!(unsupported["error"]["code"], -32602);
    assert!(
        unsupported["error"]["message"]
            .as_str()
            .expect("error")
            .contains("raw-binary")
    );

    let first = host.start_daemon(&script, "workspace", "on-crash");
    let old_path = Path::new(first["socket_path"].as_str().expect("socket path"));
    let generation = &first["generation"];
    let initial = host.call("host/daemon.request", json!({
        "daemon_id":"workspace", "generation": generation, "method":"mock/stat", "params":{"project":"demo"},
    }));
    assert_eq!(initial["result"]["params"]["project"], "demo");
    let failed = host.call(
        "host/daemon.request",
        json!({
            "daemon_id":"workspace", "generation": generation, "method":"mock/cannotReadWorkspace",
        }),
    );
    assert_eq!(failed["error"]["code"], -32013);
    let event = host.until(|value| {
        value["method"] == "host/daemon.statusChanged" && value["params"]["status"] == "running"
    });
    let replacement = host.start_daemon(&script, "workspace", "on-crash");
    assert_eq!(replacement["generation"], event["params"]["generation"]);
    assert_ne!(replacement["generation"], first["generation"]);
    assert_ne!(replacement["socket_path"], first["socket_path"]);
    assert!(!old_path.exists());
    let stale = host.call(
        "host/daemon.request",
        json!({"daemon_id":"workspace","generation":generation,"method":"mock/stat"}),
    );
    assert_eq!(stale["error"]["code"], -32015);
    let fresh = host.call("host/daemon.request", json!({"daemon_id":"workspace","generation":replacement["generation"],"method":"mock/stat"}));
    assert_eq!(fresh["result"]["pid"], replacement["pid"]);
    for attempt in 1..=3 {
        let failed = host.call(
            "host/daemon.request",
            json!({
                "daemon_id":"workspace", "method":"mock/cannotReadWorkspace",
            }),
        );
        assert_eq!(failed["error"]["code"], -32013);
        if attempt < 3 {
            host.until(|value| {
                value["method"] == "host/daemon.statusChanged"
                    && value["params"]["status"] == "running"
            });
        }
    }
    let exhausted = host.call(
        "host/daemon.ensureStarted",
        json!({
            "daemon_id":"workspace", "command":"PATH:python3", "args":[script,"${VP_SOCKET}"],
            "env_mode":"host-clean", "framing":"ndjson", "restart_policy":"on-crash",
        }),
    );
    assert_eq!(exhausted["error"]["code"], -32010);
    assert!(
        exhausted["error"]["message"]
            .as_str()
            .expect("budget error")
            .contains("restart budget")
    );
    let stopped = host.call("host/daemon.stop", json!({"daemon_id":"workspace"}));
    assert_eq!(stopped["result"]["stopped"], true);
    assert!(
        !Path::new(
            replacement["socket_path"]
                .as_str()
                .expect("replacement socket path")
        )
        .exists()
    );
}

#[test]
fn running_task_and_pty_keep_their_ids_and_streams() {
    let mut host = Host::new(true);
    let task = json!({"task_id":"analysis","stream_id":22000,"command":"/bin/sleep","args":["10"],"label":"test","owner_plugin_id":"mock"});
    let first = host.call("host/task.spawn", task.clone());
    assert_eq!(first["result"]["output_channel"], "binary");
    let mut duplicate_task = task.clone();
    duplicate_task["stream_id"] = json!(22001);
    let duplicate_task = host.call("host/task.spawn", duplicate_task);
    assert_eq!(duplicate_task["error"]["code"], -32602);
    let pty = json!({"pty_id":"terminal","stream_id":22000,"shell":"/bin/sleep","args":["10"]});
    assert_eq!(
        host.call("host/pty.spawn", pty.clone())["error"]["code"],
        -32602
    );
    let mut pty = pty;
    pty["stream_id"] = json!(22001);
    assert_eq!(
        host.call("host/pty.spawn", pty.clone())["result"]["stream_id"],
        22001
    );
    assert_eq!(host.call("host/pty.spawn", pty)["error"]["code"], -32602);
    assert_eq!(
        host.call("host/task.cancel", json!({"task_id":"analysis"}))["result"]["cancelled"],
        true
    );
    host.until(|value| {
        value["method"] == "host/task.finished" && value["params"]["task_id"] == "analysis"
    });
    assert_ne!(
        host.call("host/task.spawn", task)["result"]["pid"],
        first["result"]["pid"]
    );
    host.close_within_second();
}

#[test]
fn closing_stdin_terminates_stalled_external_wave_open_and_query_descendants() {
    let temp = tempdir().expect("temporary test directory");
    let fsdb_path = temp.path().join("chip.fsdb");
    fs::write(&fsdb_path, b"SYNTH_FSDB").expect("write synthetic fsdb");
    let wave_backend = temp.path().join("stalled_wave_backend.py");
    fs::write(
        &wave_backend,
        r#"import json, os, signal, subprocess, sys, time

signal.signal(signal.SIGTERM, signal.SIG_IGN)
mode = sys.argv[1]
pid_file = sys.argv[2]
ready_file = sys.argv[3]

descendant = subprocess.Popen(["/bin/sleep", "60"])
with open(pid_file + ".tmp", "w", encoding="utf-8") as f:
    f.write(f"{os.getpid()} {descendant.pid}\n")
os.replace(pid_file + ".tmp", pid_file)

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
    method = req.get("method")
    if method == "wave/open":
        if mode == "stall-open":
            with open(ready_file, "w", encoding="utf-8") as f:
                f.write("stalled-open\n")
            time.sleep(60)
        write_frame({"jsonrpc": "2.0", "id": rid, "result": {
            "format": "fsdb",
            "timescale": "1ps",
            "timescale_fs": 1000,
            "min_time_ps": 0,
            "max_time_ps": 50000,
            "scope_count": 1,
            "signal_count": 1,
        }})
    elif method == "wave/queryValuesAtTime":
        with open(ready_file, "w", encoding="utf-8") as f:
            f.write("stalled-query\n")
        time.sleep(60)
"#,
    )
    .expect("write stalled wave backend");

    for (mode, mux) in [
        ("stall-open", false),
        ("stall-open", true),
        ("stall-query", false),
        ("stall-query", true),
    ] {
        let pid_file = temp.path().join(format!("{mode}-{mux}.pids"));
        let ready_file = temp.path().join(format!("{mode}-{mux}.ready"));
        let mut host = Host::new(mux);
        let reg = host.call(
            "host/wave.registerBackend",
            json!({
                "id": "stalled-fsdb",
                "extensions": [".fsdb"],
                "command": "python3",
                "args": [&wave_backend, mode, &pid_file, &ready_file],
                "env_mode": "host-clean",
            }),
        );
        assert_eq!(reg["result"]["ok"], true, "{reg}");

        if mode == "stall-open" {
            let _pending = host.send(
                "host/wave.open",
                json!({ "path": fsdb_path.to_string_lossy() }),
            );
        } else {
            let opened = host.call(
                "host/wave.open",
                json!({ "path": fsdb_path.to_string_lossy() }),
            );
            let sid = opened["result"]["session_id"]
                .as_str()
                .expect("session_id")
                .to_string();
            let _pending = host.send(
                "host/wave.queryValuesAtTime",
                json!({
                    "session_id": sid,
                    "paths": ["tb.sig"],
                    "time_ps": 0,
                }),
            );
        }

        let wait_deadline = Instant::now() + Duration::from_secs(5);
        while (!pid_file.exists() || !ready_file.exists()) && Instant::now() < wait_deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            pid_file.exists() && ready_file.exists(),
            "stalled waveform backend ({mode}, mux={mux}) never reached stalled state"
        );

        let pids: Vec<String> = fs::read_to_string(&pid_file)
            .expect("read wave backend pids")
            .split_whitespace()
            .map(str::to_string)
            .collect();
        assert_eq!(pids.len(), 2, "expected backend and descendant PIDs");

        host.close_within_second();

        for pid in &pids {
            let reap_deadline = Instant::now() + Duration::from_secs(1);
            while is_pid_running(pid) && Instant::now() < reap_deadline {
                thread::sleep(Duration::from_millis(5));
            }
            if is_pid_running(pid) {
                let _ = Command::new("kill").args(["-KILL", pid]).status();
                panic!("waveform process {pid} survived stdin EOF ({mode}, mux={mux})");
            }
        }
    }
}

#[test]
fn long_daemon_wait_does_not_block_ping_or_stop_and_deadlines_are_per_request() {
    let temp = tempdir().unwrap();
    let script = temp.path().join("slow.py");
    fs::write(&script, NDJSON_SIDECAR).unwrap();
    for mux in [false, true] {
        let mut host = Host::new(mux);
        host.start_daemon(&script, "test", "never");
        let long = host.send(
            "host/daemon.request",
            json!({
                "daemon_id":"test","method":"mock/readWorkspace","timeout_ms":0
            }),
        );
        host.until(|v| v["params"]["method"] == "mock/progress");
        let ping = host.call("host/ping", json!({}));
        assert!(ping["result"].is_object());
        let short = host.call(
            "host/daemon.request",
            json!({
                "daemon_id":"test","method":"mock/stat","timeout_ms":30
            }),
        );
        assert_eq!(short["error"]["code"], -32012);
        let invalid = host.call(
            "host/daemon.request",
            json!({
                "daemon_id":"test","method":"mock/stat","timeout_ms":-1
            }),
        );
        assert_eq!(invalid["error"]["code"], -32602);
        host.call("host/daemon.stop", json!({"daemon_id":"test"}));
        assert_eq!(host.until(|v| v["id"] == long)["error"]["code"], -32013);
        host.close_within_second();
    }
}

fn is_pid_running(pid: &str) -> bool {
    fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|line| {
        line.rsplit_once(") ")
            .is_some_and(|(_, state)| !state.starts_with(['Z', 'X']))
    })
}

#[test]
fn closing_stdin_terminates_stalled_vcs_reads_writes_and_descendants() {
    use std::os::unix::fs::PermissionsExt;
    for (program, method) in [("svn", "host/vcs.status"), ("git", "host/vcs.write")] {
        let temp = tempdir().expect("working tree");
        let root = temp.path();
        fs::create_dir(root.join(format!(".{program}"))).expect("repository marker");
        fs::write(root.join("rtl.sv"), "module rtl; endmodule").expect("source");
        let exe = root.join(program);
        fs::write(
            &exe,
            r#"#!/bin/sh
trap '' TERM
/bin/sleep 30 &
echo "$$ $!" > pids
wait
"#,
        )
        .expect("stalled VCS");
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).expect("executable");
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_vplatform-host"));
        cmd.env("PATH", root).env("VP_ORIG_PATH", root);
        let mut host = Host::with_command(false, cmd);
        host.send(
            method,
            json!({"root": root, "op": "git_stage", "paths": ["rtl.sv"]}),
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        let pids = loop {
            if let Ok(ids) = fs::read_to_string(root.join("pids"))
                && ids.split_whitespace().count() == 2
            {
                break ids;
            }
            assert!(
                Instant::now() < deadline,
                "{method} never launched {program}"
            );
            thread::sleep(Duration::from_millis(10));
        };
        host.close_within_second();
        let deadline = Instant::now() + Duration::from_secs(1);
        for pid in pids.split_whitespace() {
            while is_pid_running(pid) && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
            assert!(!is_pid_running(pid), "{method} left process {pid} alive");
        }
    }
}
