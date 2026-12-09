//! Audited Unix OS primitives for inherited binary pipe FDs, process-group cleanup (`killpg`),
//! private `0700` runtime directories, and `/proc` zero-port / loader introspection.

use std::fs::{self, File};
use std::io;
use std::os::fd::FromRawFd;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

/// Returns the current effective Unix UID.
#[must_use]
pub fn current_uid() -> u32 {
    #[allow(unsafe_code)]
    // SAFETY: `geteuid` is an async-signal-safe, stateless POSIX getter with no preconditions.
    unsafe {
        libc::geteuid()
    }
}

/// Validates that `fd` is an open inherited file descriptor (`> 2`) and wraps it in a [`File`].
pub fn open_inherited_fd(fd: i32) -> io::Result<File> {
    if fd <= 2 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("inherited binary fd must be > 2, got {fd}"),
        ));
    }
    #[allow(unsafe_code)]
    // SAFETY: `fcntl(fd, F_GETFD)` safely checks descriptor validity without modifying state.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    #[allow(unsafe_code)]
    // SAFETY: Caller explicitly configured `fd` as a dedicated inherited binary pipe FD and
    // `F_GETFD` confirmed it is open. Ownership is transferred once to this `File`.
    Ok(unsafe { File::from_raw_fd(fd) })
}

/// Sends `SIGTERM` to process group `pgid`, waits up to `grace` for all processes in the group
/// to exit, and escalates to `SIGKILL` if any survive.
pub fn terminate_process_group(pgid: u32, grace: Duration) {
    if pgid == 0 {
        return;
    }
    let Ok(pgid_i32) = i32::try_from(pgid) else {
        return;
    };
    let neg_pgid = -pgid_i32;

    #[allow(unsafe_code)]
    // SAFETY: `kill(-pgid, SIGTERM)` targets the isolated child process group created via `process_group(0)`.
    let rc = unsafe { libc::kill(neg_pgid, libc::SIGTERM) };
    if rc != 0 {
        // Already exited (ESRCH) or inaccessible.
        return;
    }

    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        #[allow(unsafe_code)]
        // SAFETY: Signal 0 only probes whether any process remains in the group.
        let alive = unsafe { libc::kill(neg_pgid, 0) } == 0;
        if !alive {
            return;
        }
        thread::sleep(Duration::from_millis(20));
    }

    #[allow(unsafe_code)]
    // SAFETY: Escalates termination to `SIGKILL` on the isolated child process group after grace elapsed.
    let _ = unsafe { libc::kill(neg_pgid, libc::SIGKILL) };
}

/// Ensures the user-private `0700` socket directory (`/tmp/vplatform-<uid>`) exists with strict permissions.
pub fn ensure_private_socket_dir() -> io::Result<PathBuf> {
    let dir = PathBuf::from(format!("/tmp/vplatform-{}", current_uid()));
    if !dir.exists() {
        fs::create_dir_all(&dir)?;
    }
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    Ok(dir)
}

/// Counts TCP listening sockets (`state == 0A`) owned by `pid` by correlating `/proc/<pid>/fd`
/// socket inodes against `/proc/<pid>/net/tcp` and `/proc/<pid>/net/tcp6`.
pub fn count_listening_tcp_sockets(pid: u32) -> io::Result<usize> {
    let fd_dir = PathBuf::from(format!("/proc/{pid}/fd"));
    let mut owned_inodes = std::collections::HashSet::new();
    for entry in fs::read_dir(&fd_dir)? {
        let Ok(entry) = entry else {
            continue;
        };
        if let Ok(target) = fs::read_link(entry.path()) {
            let s = target.to_string_lossy();
            if let Some(rest) = s.strip_prefix("socket:[")
                && let Some(inode) = rest.strip_suffix(']')
            {
                owned_inodes.insert(inode.to_string());
            }
        }
    }

    let mut listeners = 0usize;
    for table in [
        format!("/proc/{pid}/net/tcp"),
        format!("/proc/{pid}/net/tcp6"),
    ] {
        let Ok(raw) = fs::read_to_string(&table) else {
            continue;
        };
        for line in raw.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            // Columns: sl local_address rem_address st ... inode (index 9)
            if cols.len() >= 10 && cols[3] == "0A" && owned_inodes.contains(cols[9]) {
                listeners += 1;
            }
        }
    }
    Ok(listeners)
}

/// Reads `/proc/self/maps` and returns resolved unique paths for `ld-linux` and `libc.so` mappings.
#[must_use]
pub fn inspect_self_loader_maps() -> (Option<String>, Option<String>) {
    let Ok(raw) = fs::read_to_string("/proc/self/maps") else {
        return (None, None);
    };
    let mut loader: Option<String> = None;
    let mut libc_path: Option<String> = None;
    for line in raw.lines() {
        let Some(path) = line.split_whitespace().nth(5) else {
            continue;
        };
        if loader.is_none() && path.contains("ld-linux") {
            loader = Some(path.to_string());
        }
        if libc_path.is_none() && (path.contains("/libc.so") || path.contains("/libc-")) {
            libc_path = Some(path.to_string());
        }
    }
    (loader, libc_path)
}

/// Returns `true` if `path` starts with the 4-byte ELF magic header (`\x7fELF`).
#[must_use]
pub fn is_elf_file(path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic).is_ok() && magic == [0x7F, b'E', b'L', b'F']
}
