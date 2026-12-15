//! Audited Unix OS primitives for inherited binary pipe FDs, process-group cleanup (`killpg`),
//! private `0700` runtime directories, and `/proc` zero-port / loader introspection.

use std::fs::{self, File};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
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

pub(crate) fn nonblocking_pipe(pipe: &impl AsRawFd) -> io::Result<()> {
    let fd = pipe.as_raw_fd();
    #[allow(unsafe_code)]
    // SAFETY: The caller owns the open pipe throughout both calls. F_SETFL takes integer flags.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// Observe exit without releasing the leader PID until its group has been terminated.
pub(crate) fn child_exited(pid: u32) -> io::Result<bool> {
    #[allow(unsafe_code)]
    // SAFETY: siginfo_t is a C record. Zero initialization makes si_pid zero even
    // on kernels that leave the record untouched when WNOHANG has no event.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        if libc::waitid(
            libc::P_PID,
            pid,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        ) < 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(info.si_pid() != 0)
    }
}

/// Sends `SIGTERM` to process group `pgid`, waits up to `grace` for all processes in the group
/// to exit, and escalates to `SIGKILL` if any survive.
pub fn terminate_process_group(pgid: u32, grace: Duration) {
    terminate_process_groups([pgid], grace);
}

pub(crate) fn terminate_process_groups(pgids: impl IntoIterator<Item = u32>, grace: Duration) {
    let deadline = Instant::now() + grace;
    let mut remaining: Vec<i32> = pgids
        .into_iter()
        .filter_map(|pid| i32::try_from(pid).ok().filter(|pid| *pid > 0))
        .map(|pid| -pid)
        .filter(|&group| signal_group(group, libc::SIGTERM))
        .collect();
    while !remaining.is_empty() && Instant::now() < deadline {
        remaining.retain(|&group| signal_group(group, 0));
        if !remaining.is_empty() {
            thread::sleep(
                Duration::from_millis(10).min(deadline.saturating_duration_since(Instant::now())),
            );
        }
    }
    for group in remaining {
        signal_group(group, libc::SIGKILL);
    }
}

fn signal_group(group: i32, signal: i32) -> bool {
    #[allow(unsafe_code)]
    // SAFETY: Callers pass the negated positive ID of an isolated child process group.
    let result = unsafe { libc::kill(group, signal) };
    result == 0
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

/// Extracts column 6 (pathname) from a single `/proc/self/maps` line while preserving
/// embedded whitespace in paths (e.g. `/opt/vplatform trial/runtime/ld-linux-x86-64.so.2`).
fn extract_maps_pathname(line: &str) -> Option<&str> {
    let mut rest = line.trim_start();
    for _ in 0..5 {
        let end = rest.find(char::is_whitespace)?;
        rest = rest[end..].trim_start();
    }
    if rest.is_empty() {
        return None;
    }
    let trimmed = rest.trim_end();
    Some(trimmed.strip_suffix(" (deleted)").unwrap_or(trimmed))
}

/// Parses raw `/proc/self/maps` text and returns resolved unique paths for `ld-linux` and `libc.so`.
#[must_use]
pub fn parse_loader_maps(raw: &str) -> (Option<String>, Option<String>) {
    let mut loader: Option<String> = None;
    let mut libc_path: Option<String> = None;
    for line in raw.lines() {
        let Some(path) = extract_maps_pathname(line) else {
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

/// Reads `/proc/self/maps` and returns resolved unique paths for `ld-linux` and `libc.so` mappings.
#[must_use]
pub fn inspect_self_loader_maps() -> (Option<String>, Option<String>) {
    let Ok(raw) = fs::read_to_string("/proc/self/maps") else {
        return (None, None);
    };
    parse_loader_maps(&raw)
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

/// Owned POSIX PTY master/slave file pair opened strictly via `libc.so.6` (`posix_openpt`).
pub struct PtyPair {
    pub master: File,
    pub slave: File,
}

/// Opens a new POSIX pseudo-terminal pair using pure `libc` (`posix_openpt` / `grantpt` /
/// `unlockpt` / `ptsname_r`) with zero `libutil` dependency, and applies initial window size.
pub fn open_pty_pair(cols: u16, rows: u16) -> io::Result<PtyPair> {
    use std::ffi::CStr;

    #[allow(unsafe_code)]
    // SAFETY: `posix_openpt` is a standard POSIX syscall taking flag bits only.
    let master_fd = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC) };
    if master_fd < 0 {
        return Err(io::Error::last_os_error());
    }
    #[allow(unsafe_code)]
    // SAFETY: `master_fd` was just returned as a valid unique fd by `posix_openpt`.
    let master = unsafe { File::from_raw_fd(master_fd) };

    #[allow(unsafe_code)]
    // SAFETY: `grantpt` and `unlockpt` operate on the valid owned PTY master fd.
    let rc_grant = unsafe { libc::grantpt(master_fd) };
    if rc_grant != 0 {
        return Err(io::Error::last_os_error());
    }
    #[allow(unsafe_code)]
    // SAFETY: `unlockpt` unlocks the slave side of `master_fd`.
    let rc_unlock = unsafe { libc::unlockpt(master_fd) };
    if rc_unlock != 0 {
        return Err(io::Error::last_os_error());
    }

    let mut name_buf = [0 as libc::c_char; 256];
    #[allow(unsafe_code)]
    // SAFETY: `ptsname_r` writes a NUL-terminated slave device path into `name_buf` bounded by its length.
    let rc_name = unsafe { libc::ptsname_r(master_fd, name_buf.as_mut_ptr(), name_buf.len()) };
    if rc_name != 0 {
        return Err(io::Error::from_raw_os_error(rc_name));
    }

    #[allow(unsafe_code)]
    // SAFETY: `ptsname_r` succeeded and NUL-terminated `name_buf`.
    let slave_cstr = unsafe { CStr::from_ptr(name_buf.as_ptr()) };
    #[allow(unsafe_code)]
    // SAFETY: `slave_cstr` is a valid NUL-terminated `/dev/pts/N` path.
    let slave_fd = unsafe {
        libc::open(
            slave_cstr.as_ptr(),
            libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
        )
    };
    if slave_fd < 0 {
        return Err(io::Error::last_os_error());
    }
    #[allow(unsafe_code)]
    // SAFETY: `slave_fd` was just returned as a valid unique fd by `open`.
    let slave = unsafe { File::from_raw_fd(slave_fd) };

    let _ = set_pty_winsize(&master, cols, rows);
    Ok(PtyPair { master, slave })
}

/// Applies `TIOCSWINSZ` dimensions onto a PTY master file descriptor.
pub fn set_pty_winsize(master: &File, cols: u16, rows: u16) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let ws = libc::winsize {
        ws_row: rows.max(1),
        ws_col: cols.max(1),
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    #[allow(unsafe_code)]
    // SAFETY: `TIOCSWINSZ` reads a valid `libc::winsize` struct pointer for the open PTY fd.
    let rc = unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCSWINSZ, &ws) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Registers an async-signal-safe `pre_exec` hook creating a new session (`setsid`) and
/// attaching stdin (FD 0, the PTY slave) as the child's controlling terminal (`TIOCSCTTY`).
pub fn configure_pty_child_session(cmd: &mut std::process::Command) {
    use std::os::unix::process::CommandExt;
    #[allow(unsafe_code)]
    // SAFETY: The closure calls only async-signal-safe `setsid` and `ioctl(0, TIOCSCTTY, 0)`
    // after `std::process::Command` has already dup2'd the PTY slave onto FD 0/1/2.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_loader_maps_preserves_spaces_and_strips_deleted_suffix() {
        let sample = "\
555555554000-555555555000 r-xp 00000000 08:01 100  /opt/vplatform trial/bin/vplatform-host
7f0000000000-7f0000020000 rw-p 00000000 00:00 0
7f1000000000-7f10001c0000 r-xp 00000000 08:01 200  /opt/vplatform trial/runtime/lib/libc.so.6 (deleted)
7f2000000000-7f2000030000 r-xp 00000000 08:01 300  /opt/vplatform trial/runtime/ld-linux-x86-64.so.2
";
        let (loader, libc_path) = parse_loader_maps(sample);
        assert_eq!(
            loader.as_deref(),
            Some("/opt/vplatform trial/runtime/ld-linux-x86-64.so.2")
        );
        assert_eq!(
            libc_path.as_deref(),
            Some("/opt/vplatform trial/runtime/lib/libc.so.6")
        );
    }
}
