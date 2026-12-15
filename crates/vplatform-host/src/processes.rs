use crate::sys_unix::{child_exited, nonblocking_pipe, terminate_process_groups};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use vp_wave::ManagedChild;

#[derive(Default)]
pub(crate) struct ProcessGroups {
    state: Mutex<GroupState>,
}

#[derive(Default)]
struct GroupState {
    closed: bool,
    next_key: u64,
    entries: BTreeMap<u64, Arc<Group>>,
}

impl ProcessGroups {
    pub(crate) fn spawn(
        &self,
        command: &mut Command,
        socket: Option<PathBuf>,
    ) -> io::Result<Arc<Group>> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "host is shutting down",
            ));
        }
        let child = command.spawn()?;
        let key = state.next_key;
        state.next_key += 1;
        let group = Arc::new(Group {
            key,
            pid: child.id(),
            child: Mutex::new(child),
            socket,
            retired: AtomicBool::new(false),
        });
        state.entries.insert(key, Arc::clone(&group));
        Ok(group)
    }

    pub(crate) fn output(&self, command: &mut Command, timeout: Duration) -> io::Result<Output> {
        command
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let group = self.spawn(command, None)?;
        let result = group.capture(timeout);
        {
            // Serialize cleanup with shutdown. Neither path may signal a reaped leader's PGID.
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.entries.remove(&group.key).is_none() {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "host is shutting down",
                ));
            }
            group.terminate(if result.is_ok() {
                Duration::ZERO
            } else {
                Duration::from_millis(50)
            });
            group.retired.store(true, Ordering::Release);
        }
        group.reap_until(Instant::now() + Duration::from_millis(100));
        let (stdout, stderr) = result?;
        let status = group
            .child
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .wait()?;
        Ok(Output {
            status,
            stdout,
            stderr,
        })
    }

    pub(crate) fn spawn_managed_child(
        self: &Arc<Self>,
        command: &mut Command,
    ) -> io::Result<Box<dyn ManagedChild>> {
        let group = self.spawn(command, None)?;
        Ok(Box::new(ManagedWaveChild {
            processes: Arc::clone(self),
            group,
        }))
    }

    pub(crate) fn shutdown(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.closed = true;
        let entries = std::mem::take(&mut state.entries);
        terminate_process_groups(
            entries.values().map(|group| group.pid),
            Duration::from_millis(350),
        );
        let deadline = Instant::now() + Duration::from_millis(100);
        for group in entries.values() {
            group.retired.store(true, Ordering::Release);
            group.remove_socket();
            group.reap_until(deadline);
        }
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).closed
    }

    pub(crate) fn release(&self, group: &Group) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.entries.remove(&group.key).is_some() {
            group.retired.store(true, Ordering::Release);
            group.remove_socket();
        }
    }
}

pub(crate) struct Group {
    key: u64,
    pub(crate) pid: u32,
    pub(crate) child: Mutex<Child>,
    socket: Option<PathBuf>,
    retired: AtomicBool,
}

impl Group {
    fn capture(&self, timeout: Duration) -> io::Result<(Vec<u8>, Vec<u8>)> {
        let deadline = Instant::now() + timeout;
        let (mut out, mut err) = {
            let mut child = self.child.lock().unwrap_or_else(|e| e.into_inner());
            (
                child
                    .stdout
                    .take()
                    .ok_or_else(|| io::Error::other("missing stdout"))?,
                child
                    .stderr
                    .take()
                    .ok_or_else(|| io::Error::other("missing stderr"))?,
            )
        };
        nonblocking_pipe(&out)?;
        nonblocking_pipe(&err)?;
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        let mut buf = [0; 32768];
        // Alternate pipes and check cancellation even if a hook continuously emits data
        // or a descendant keeps one of the descriptors open after the leader exits.
        loop {
            if self.is_retired() {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "host is shutting down",
                ));
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    format!("command timed out after {timeout:?}"),
                ));
            }
            // Observe exit *before* draining to keep the final writes made just before exit.
            let exited = child_exited(self.pid)?;
            let mut progress = false;
            for (pipe, bytes) in [
                (&mut out as &mut dyn Read, &mut stdout),
                (&mut err, &mut stderr),
            ] {
                match pipe.read(&mut buf) {
                    Ok(0) => {}
                    Ok(n) => {
                        bytes.extend_from_slice(&buf[..n]);
                        progress = true;
                    }
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                        ) => {}
                    Err(e) => return Err(e),
                }
            }
            if stdout.len() + stderr.len() > vp_protocol::MAX_JSONRPC_FRAME_BYTES {
                return Err(io::Error::other("command output exceeds RPC frame limit"));
            }
            if !progress {
                if exited {
                    return Ok((stdout, stderr));
                }
                thread::sleep(Duration::from_millis(2));
            }
        }
    }

    pub(crate) fn is_retired(&self) -> bool {
        self.retired.load(Ordering::Acquire)
    }

    pub(crate) fn terminate(&self, grace: Duration) {
        // A handle can outlive its process group and the OS can reuse the group ID.
        if !self.retired.load(Ordering::Acquire) {
            terminate_process_groups([self.pid], grace);
        }
    }

    pub(crate) fn reap_until(&self, deadline: Instant) {
        loop {
            let mut child = self.child.lock().unwrap_or_else(|e| e.into_inner());
            if !matches!(child.try_wait(), Ok(None)) || Instant::now() >= deadline {
                break;
            }
            drop(child);
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn remove_socket(&self) {
        if let Some(path) = &self.socket
            && let Err(error) = fs::remove_file(path)
            && error.kind() != io::ErrorKind::NotFound
        {
            eprintln!("failed to remove daemon socket {}: {error}", path.display());
        }
    }
}

struct ManagedWaveChild {
    processes: Arc<ProcessGroups>,
    group: Arc<Group>,
}

impl ManagedChild for ManagedWaveChild {
    fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.group
            .child
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .stdin
            .take()
    }

    fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.group
            .child
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .stdout
            .take()
    }

    fn has_exited(&mut self) -> bool {
        if self.group.is_retired() {
            return true;
        }
        #[cfg(target_os = "linux")]
        {
            // Observe leader exit without reaping so surviving process-group descendants
            // can still be signaled safely before `wait()`.
            let stat = format!("/proc/{}/stat", self.group.pid);
            fs::read_to_string(stat).is_ok_and(|line| {
                line.rsplit_once(") ")
                    .is_some_and(|(_, state)| state.starts_with(['Z', 'X']))
            })
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    fn terminate_and_reap(&mut self) {
        // Keep the leader unreaped while signaling its group so the PGID cannot be reused,
        // and deregister before waiting so concurrent shutdown cannot signal a reused PGID.
        self.group.terminate(Duration::ZERO);
        self.processes.release(&self.group);
        let mut child = self.group.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(error) = child.wait() {
            eprintln!("could not reap waveform backend process: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_timeout_allows_next_command_and_drains_both_pipes() {
        let groups = ProcessGroups::default();
        let start = Instant::now();
        let error = groups
            .output(
                Command::new("sh").args(["-c", "trap '' TERM; sleep 30 & wait"]),
                Duration::from_millis(100),
            )
            .expect_err("stalled command");
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(start.elapsed() < Duration::from_secs(2));

        let output = groups
            .output(
                Command::new("sh").args([
                    "-c",
                    "head -c 131072 /dev/zero >&2; head -c 131072 /dev/zero; printf done; exit 7",
                ]),
                Duration::from_secs(5),
            )
            .expect("capture large outputs");
        assert_eq!(output.status.code(), Some(7));
        assert_eq!(output.stdout.len(), 131076);
        assert!(output.stdout.ends_with(b"done"));
        assert_eq!(output.stderr.len(), 131072);
        assert!(groups.state.lock().expect("registry").entries.is_empty());
    }
}
