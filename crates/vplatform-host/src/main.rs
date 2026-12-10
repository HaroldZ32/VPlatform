//! Entry point for `vplatform-host` (engine-neutral zero-port supervisor & selfcheck CLI).

#![deny(unsafe_code)]

use std::collections::BTreeMap;
use std::env;
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use vp_protocol::ExecEnvMode;
use vplatform_host::HOST_VERSION;
use vplatform_host::discovery::{default_search_roots, discover_plugins};
use vplatform_host::env_isolation::HostEnvSnapshot;
use vplatform_host::server::{serve_host_loop, serve_host_mux_loop};
use vplatform_host::sys_unix::{
    count_listening_tcp_sockets, inspect_self_loader_maps, open_inherited_fd,
};

enum CliCmd {
    Help,
    Serve {
        vp_root: Option<PathBuf>,
        binary_in_fd: Option<i32>,
        binary_out_fd: Option<i32>,
        stdio_mux: bool,
    },
    SelfCheck {
        vp_root: Option<PathBuf>,
    },
}

fn print_usage() {
    println!(
        "vplatform-host {HOST_VERSION} - Engine-neutral zero-port EDA platform supervisor\n\n\
         USAGE:\n\
         \x20 vplatform-host serve [--vp-root <dir>] [--stdio-mux | --binary-in-fd <n> --binary-out-fd <n>]\n\
         \x20 vplatform-host selfcheck [--vp-root <dir>]"
    );
}

fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Result<CliCmd, String> {
    let mut it = args.into_iter();
    let _bin = it.next();
    let Some(sub) = it.next() else {
        return Ok(CliCmd::Help);
    };
    match sub.as_str() {
        "-h" | "--help" | "help" => Ok(CliCmd::Help),
        "serve" => {
            let mut vp_root = env::var_os("VP_ROOT").map(PathBuf::from);
            let mut binary_in_fd = None;
            let mut binary_out_fd = None;
            let mut stdio_mux = false;
            while let Some(flag) = it.next() {
                match flag.as_str() {
                    "--vp-root" => {
                        let v = it.next().ok_or("--vp-root requires a path")?;
                        vp_root = Some(PathBuf::from(v));
                    }
                    "--stdio-mux" => {
                        stdio_mux = true;
                    }
                    "--binary-in-fd" => {
                        let v = it.next().ok_or("--binary-in-fd requires an integer fd")?;
                        binary_in_fd = Some(
                            v.parse::<i32>()
                                .map_err(|e| format!("invalid --binary-in-fd '{v}': {e}"))?,
                        );
                    }
                    "--binary-out-fd" => {
                        let v = it.next().ok_or("--binary-out-fd requires an integer fd")?;
                        binary_out_fd = Some(
                            v.parse::<i32>()
                                .map_err(|e| format!("invalid --binary-out-fd '{v}': {e}"))?,
                        );
                    }
                    other => return Err(format!("unknown flag for serve: {other}")),
                }
            }
            if stdio_mux && (binary_in_fd.is_some() || binary_out_fd.is_some()) {
                return Err(
                    "--stdio-mux cannot be combined with --binary-in-fd or --binary-out-fd"
                        .to_string(),
                );
            }
            Ok(CliCmd::Serve {
                vp_root,
                binary_in_fd,
                binary_out_fd,
                stdio_mux,
            })
        }
        "selfcheck" => {
            let mut vp_root = env::var_os("VP_ROOT").map(PathBuf::from);
            while let Some(flag) = it.next() {
                match flag.as_str() {
                    "--vp-root" => {
                        let v = it.next().ok_or("--vp-root requires a path")?;
                        vp_root = Some(PathBuf::from(v));
                    }
                    other => return Err(format!("unknown flag for selfcheck: {other}")),
                }
            }
            Ok(CliCmd::SelfCheck { vp_root })
        }
        other => Err(format!("unknown subcommand: {other}")),
    }
}

fn run_selfcheck(vp_root: Option<PathBuf>) -> Result<(), String> {
    let host_ver = semver::Version::parse(HOST_VERSION).map_err(|e| e.to_string())?;
    let roots = default_search_roots(vp_root.as_deref());
    let report = discover_plugins(&roots, &host_ver);
    let tcp_listeners = count_listening_tcp_sockets(std::process::id()).unwrap_or(0);
    let (loader, libc_path) = inspect_self_loader_maps();

    // Verify HostCleanEnv strips private runtime library paths from spawned host commands.
    let env_snap = HostEnvSnapshot::from_process_env();
    let mut cmd = env_snap.build_command(
        Path::new("/usr/bin/env"),
        &[],
        ExecEnvMode::HostClean,
        None,
        &BTreeMap::new(),
    );
    let out = cmd
        .output()
        .map_err(|e| format!("HostCleanEnv probe failed to execute /usr/bin/env: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "HostCleanEnv probe exited non-zero: {}",
            out.status
        ));
    }
    let clean_stdout = String::from_utf8_lossy(&out.stdout);
    let clean_ld = clean_stdout
        .lines()
        .find_map(|l| l.strip_prefix("LD_LIBRARY_PATH="))
        .unwrap_or("");
    if let Some(rt) = &env_snap.runtime_root {
        let rt_str = rt.to_string_lossy();
        if clean_ld.contains(rt_str.as_ref()) {
            return Err(format!(
                "HostCleanEnv leak detected: runtime root '{}' present in child LD_LIBRARY_PATH='{}'",
                rt_str, clean_ld
            ));
        }
    }

    if tcp_listeners != 0 {
        return Err(format!(
            "zero-port invariant violated: observed {tcp_listeners} listening TCP socket(s)"
        ));
    }

    println!(
        "VP-SELFCHECK ok=1 version={} pid={} tcp_listeners={} plugins_active={} plugins_skipped={} loader={} libc={} clean_ld_library_path={}",
        HOST_VERSION,
        std::process::id(),
        tcp_listeners,
        report.active.len(),
        report.skipped.len(),
        loader.as_deref().unwrap_or("unknown"),
        libc_path.as_deref().unwrap_or("unknown"),
        clean_ld,
    );
    Ok(())
}

fn main() -> ExitCode {
    match parse_args(env::args()) {
        Ok(CliCmd::Help) => {
            print_usage();
            ExitCode::SUCCESS
        }
        Ok(CliCmd::SelfCheck { vp_root }) => match run_selfcheck(vp_root) {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => {
                eprintln!("vplatform-host selfcheck failed: {err}");
                ExitCode::FAILURE
            }
        },
        Ok(CliCmd::Serve {
            vp_root,
            binary_in_fd,
            binary_out_fd,
            stdio_mux,
        }) => {
            let stdin = io::stdin();
            let stdout = io::stdout();
            if stdio_mux {
                if let Err(err) = serve_host_mux_loop(BufReader::new(stdin.lock()), stdout, vp_root)
                {
                    eprintln!("vplatform-host serve --stdio-mux error: {err}");
                    return ExitCode::FAILURE;
                }
                return ExitCode::SUCCESS;
            }

            let bin_in = match binary_in_fd {
                Some(fd) => match open_inherited_fd(fd) {
                    Ok(f) => Some(f),
                    Err(e) => {
                        eprintln!("vplatform-host failed to open --binary-in-fd {fd}: {e}");
                        return ExitCode::FAILURE;
                    }
                },
                None => None,
            };
            let bin_out = match binary_out_fd {
                Some(fd) => match open_inherited_fd(fd) {
                    Ok(f) => Some(f),
                    Err(e) => {
                        eprintln!("vplatform-host failed to open --binary-out-fd {fd}: {e}");
                        return ExitCode::FAILURE;
                    }
                },
                None => None,
            };

            if let Err(err) = serve_host_loop(
                BufReader::new(stdin.lock()),
                stdout,
                bin_in,
                bin_out,
                vp_root,
            ) {
                eprintln!("vplatform-host serve error: {err}");
                return ExitCode::FAILURE;
            }
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("error: {err}");
            print_usage();
            ExitCode::from(2)
        }
    }
}
