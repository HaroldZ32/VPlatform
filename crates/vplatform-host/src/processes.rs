use crate::sys_unix::terminate_process_groups;
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command};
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
