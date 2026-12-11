//! Dual execution environment isolation (`PlatformBundledEnv` vs `HostCleanEnv`).
//!
//! When launched inside VPlatform's portable high-version runtime wrapper, the launcher
//! captures original host environment variables into `VP_ORIG_*` BEFORE activating
//! `$VP_RUNTIME_ROOT`. This module ensures:
//! - `PlatformBundled`: modern ELF sidecars/tools execute via `$VP_RUNTIME_ROOT/ld-linux-x86-64.so.2`
//!   with `--library-path $VP_RUNTIME_ROOT/lib[:<extra_lib_dir>]`.
//! - `HostClean`: user PTY shells, host commercial EDA tools, and host simulator/VPI tasks
//!   restore `VP_ORIG_*` verbatim and strip all private runtime library paths.

use crate::sys_unix::is_elf_file;
use std::collections::BTreeMap;
use std::env;
use std::ffi::OsStr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use vp_protocol::ExecEnvMode;

const SNAPSHOT_VARS: &[(&str, &str)] = &[
    ("PATH", "VP_ORIG_PATH"),
    ("LD_LIBRARY_PATH", "VP_ORIG_LD_LIBRARY_PATH"),
    ("LD_PRELOAD", "VP_ORIG_LD_PRELOAD"),
    ("XDG_DATA_DIRS", "VP_ORIG_XDG_DATA_DIRS"),
    ("XDG_DATA_HOME", "VP_ORIG_XDG_DATA_HOME"),
    ("FONTCONFIG_FILE", "VP_ORIG_FONTCONFIG_FILE"),
    ("GSETTINGS_SCHEMA_DIR", "VP_ORIG_GSETTINGS_SCHEMA_DIR"),
    ("GSETTINGS_BACKEND", "VP_ORIG_GSETTINGS_BACKEND"),
    ("GDK_BACKEND", "VP_ORIG_GDK_BACKEND"),
    ("GDK_PIXBUF_MODULE_FILE", "VP_ORIG_GDK_PIXBUF_MODULE_FILE"),
    ("GLYCIN_DATA_DIR", "VP_ORIG_GLYCIN_DATA_DIR"),
    ("GLIBC_TUNABLES", "VP_ORIG_GLIBC_TUNABLES"),
];

const INTERNAL_WRAPPER_VARS: &[&str] = &[
    "VP_RUNTIME_ROOT",
    "VP_ENV_SNAPSHOT_TAKEN",
    "VP_EXEC_LOADER",
    "VP_EXEC_LIBPATH",
    "VP_EXEC_ELECTRON",
    "VP_EXEC_GLYCIN_DIR",
];

/// Snapshot of host-clean environment variables and optional private runtime root.
#[derive(Clone, Debug, Default)]
pub struct HostEnvSnapshot {
    pub runtime_root: Option<PathBuf>,
    pub orig_vars: BTreeMap<String, Option<String>>,
}

impl HostEnvSnapshot {
    /// Captures the current process environment and `VP_ORIG_*` launcher snapshots.
    #[must_use]
    pub fn from_process_env() -> Self {
        let runtime_root = env::var_os("VP_RUNTIME_ROOT")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);

        let has_snapshot_marker = env::var_os("VP_ENV_SNAPSHOT_TAKEN").is_some();
        let mut orig_vars = BTreeMap::new();

        for &(target, backup) in SNAPSHOT_VARS {
            let val = if has_snapshot_marker {
                match env::var(backup) {
                    Ok(v) if !v.is_empty() => Some(v),
                    _ => None,
                }
            } else {
                env::var(target).ok().filter(|v| !v.is_empty())
            };
            orig_vars.insert(target.to_string(), val);
        }

        Self {
            runtime_root,
            orig_vars,
        }
    }

    /// Builds a [`Command`] configured strictly for `mode` (`PlatformBundled` or `HostClean`).
    #[must_use]
    pub fn build_command(
        &self,
        program: &Path,
        args: &[String],
        mode: ExecEnvMode,
        extra_lib_dir: Option<&Path>,
        extra_env: &BTreeMap<String, String>,
    ) -> Command {
        self.build_command_in(program, args, mode, extra_lib_dir, extra_env, None)
    }

    #[must_use]
    pub(crate) fn build_command_in(
        &self,
        program: &Path,
        args: &[String],
        mode: ExecEnvMode,
        extra_lib_dir: Option<&Path>,
        extra_env: &BTreeMap<String, String>,
        cwd: Option<&Path>,
    ) -> Command {
        let mut cmd = match mode {
            ExecEnvMode::PlatformBundled => {
                let mut cmd = if let Some(rt) = &self.runtime_root {
                    let loader = rt.join("ld-linux-x86-64.so.2");
                    let rt_lib = rt.join("lib");
                    let path = extra_env
                        .get("PATH")
                        .map(OsStr::new)
                        .map(OsStr::to_os_string)
                        .or_else(|| env::var_os("PATH"));
                    if let Some(executable) = resolve_executable(program, cwd, path.as_deref())
                        && loader.is_file()
                        && is_elf_file(&executable)
                    {
                        let mut lib_path = rt_lib.to_string_lossy().into_owned();
                        if let Some(extra) = extra_lib_dir {
                            lib_path.push(':');
                            lib_path.push_str(&extra.to_string_lossy());
                        }
                        let mut c = Command::new(&loader);
                        c.arg("--library-path").arg(lib_path).arg(executable);
                        c.args(args);
                        c
                    } else {
                        let mut c = Command::new(program);
                        c.args(args);
                        c
                    }
                } else {
                    let mut c = Command::new(program);
                    c.args(args);
                    c
                };
                for (k, v) in extra_env {
                    cmd.env(k, v);
                }
                cmd
            }
            ExecEnvMode::HostClean => {
                let mut cmd = Command::new(program);
                cmd.args(args);
                // Strip internal runtime wrapper variables so host tools never touch bundled glibc or GUI shim.
                for &var in INTERNAL_WRAPPER_VARS {
                    cmd.env_remove(var);
                }
                for &(_, backup) in SNAPSHOT_VARS {
                    cmd.env_remove(backup);
                }
                for (target, orig) in &self.orig_vars {
                    match orig {
                        Some(val) => {
                            cmd.env(target, val);
                        }
                        None => {
                            cmd.env_remove(target);
                        }
                    }
                }
                // Extra explicit user env vars are applied on top of clean host env.
                for (k, v) in extra_env {
                    cmd.env(k, v);
                }
                cmd
            }
        };
        if let Some(cwd) = cwd {
            cmd.current_dir(cwd);
        }
        cmd
    }
}

fn resolve_executable(program: &Path, cwd: Option<&Path>, path: Option<&OsStr>) -> Option<PathBuf> {
    let cwd = match cwd {
        Some(path) if path.is_absolute() => path.to_path_buf(),
        Some(path) => env::current_dir().ok()?.join(path),
        None => env::current_dir().ok()?,
    };
    let executable = |candidate: &PathBuf| {
        candidate
            .metadata()
            .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
    };
    if program.as_os_str().as_encoded_bytes().contains(&b'/') {
        let candidate = cwd.join(program);
        return executable(&candidate).then_some(candidate);
    }
    env::split_paths(path.unwrap_or(OsStr::new("/bin:/usr/bin")))
        .map(|dir| cwd.join(dir).join(program))
        .find(executable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_clean_restores_orig_and_strips_runtime_root() {
        let mut orig_vars = BTreeMap::new();
        orig_vars.insert("PATH".to_string(), Some("/usr/bin:/bin".to_string()));
        orig_vars.insert(
            "LD_LIBRARY_PATH".to_string(),
            Some("/opt/eda/lib".to_string()),
        );
        orig_vars.insert("XDG_DATA_DIRS".to_string(), None);
        orig_vars.insert("GDK_PIXBUF_MODULE_FILE".to_string(), None);
        orig_vars.insert("GLYCIN_DATA_DIR".to_string(), None);

        let snap = HostEnvSnapshot {
            runtime_root: Some(PathBuf::from("/opt/vplatform/runtime")),
            orig_vars,
        };

        let mut cmd = snap.build_command(
            Path::new("/usr/bin/env"),
            &[],
            ExecEnvMode::HostClean,
            None,
            &BTreeMap::new(),
        );
        let out = cmd.output().expect("run env");
        assert!(out.status.success());
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("LD_LIBRARY_PATH=/opt/eda/lib"));
        assert!(!stdout.contains("/opt/vplatform/runtime"));
        assert!(!stdout.contains("VP_RUNTIME_ROOT="));
        assert!(!stdout.contains("VP_EXEC_LOADER="));
        assert!(!stdout.contains("VP_EXEC_LIBPATH="));
        assert!(!stdout.contains("VP_EXEC_ELECTRON="));
        assert!(!stdout.contains("VP_EXEC_GLYCIN_DIR="));
        assert!(!stdout.contains("GLYCIN_DATA_DIR="));
        assert!(!stdout.contains("GDK_PIXBUF_MODULE_FILE="));
    }

    #[test]
    fn bundled_loader_launches_elfs_through_the_effective_cwd_and_path() {
        use crate::sys_unix::inspect_self_loader_maps;
        use std::fs;
        use std::os::unix::fs::symlink;

        let scratch = tempfile::tempdir().expect("temporary workspace");
        let cwd = scratch.path().join("workspace");
        let runtime = scratch.path().join("runtime");
        fs::create_dir_all(cwd.join("bin")).expect("workspace bin");
        fs::create_dir(cwd.join("first")).expect("first PATH entry");
        fs::write(cwd.join("first/probe"), "readme").expect("non-executable PATH candidate");
        fs::create_dir_all(runtime.join("lib")).expect("runtime library directory");
        let executable = cwd.join("bin/probe");
        symlink(env::current_exe().expect("Rust test ELF"), &executable).expect("link test ELF");
        let (system_loader, _) = inspect_self_loader_maps();
        let loader = runtime.join("ld-linux-x86-64.so.2");
        symlink(
            system_loader.expect("test process uses an ELF loader"),
            &loader,
        )
        .expect("link system ELF loader");
        let snap = HostEnvSnapshot {
            runtime_root: Some(runtime),
            orig_vars: BTreeMap::new(),
        };
        let env = BTreeMap::from([("PATH".to_string(), "first:bin".to_string())]);

        for program in [
            Path::new("probe"),
            Path::new("./bin/probe"),
            executable.as_path(),
        ] {
            let mut command = snap.build_command_in(
                program,
                &["--list".to_string()],
                ExecEnvMode::PlatformBundled,
                None,
                &env,
                Some(&cwd),
            );
            assert_eq!(command.get_program(), loader);
            let output = command
                .output()
                .expect("run ELF through private loader path");
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(
                String::from_utf8_lossy(&output.stdout).contains(
                    "bundled_loader_launches_elfs_through_the_effective_cwd_and_path: test"
                )
            );
        }
    }

    #[test]
    fn host_clean_unsets_ld_library_path_when_orig_was_empty() {
        let mut orig_vars = BTreeMap::new();
        orig_vars.insert("PATH".to_string(), Some("/usr/bin:/bin".to_string()));
        orig_vars.insert("LD_LIBRARY_PATH".to_string(), None);
        orig_vars.insert("GDK_PIXBUF_MODULE_FILE".to_string(), None);
        orig_vars.insert("GLYCIN_DATA_DIR".to_string(), None);
        orig_vars.insert("GLIBC_TUNABLES".to_string(), None);

        let snap = HostEnvSnapshot {
            runtime_root: Some(PathBuf::from("/opt/vplatform/runtime")),
            orig_vars,
        };

        let mut cmd = snap.build_command(
            Path::new("/usr/bin/env"),
            &[],
            ExecEnvMode::HostClean,
            None,
            &BTreeMap::new(),
        );
        let out = cmd.output().expect("run env");
        assert!(out.status.success());
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(!stdout.lines().any(|l| l.starts_with("LD_LIBRARY_PATH=")));
        assert!(
            !stdout
                .lines()
                .any(|l| l.starts_with("GDK_PIXBUF_MODULE_FILE="))
        );
        assert!(!stdout.lines().any(|l| l.starts_with("GLYCIN_DATA_DIR=")));
        assert!(!stdout.lines().any(|l| l.starts_with("GLIBC_TUNABLES=")));
        assert!(!stdout.lines().any(|l| l.starts_with("VP_EXEC_GLYCIN_DIR=")));
    }
}
