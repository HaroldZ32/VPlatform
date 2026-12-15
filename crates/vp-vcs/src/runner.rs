//! Process seam and strictly read-only command allowlist for Git & Subversion.
//!
//! Every read invocation goes through [`ensure_read_only`] BEFORE any process is spawned.
//! Production callers can wrap [`HostCleanEnv`] inside [`CommandRunner`] so host `git`/`svn`
//! never inherit VPlatform's private `LD_LIBRARY_PATH`.
#![forbid(unsafe_code)]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

/// One executed (or recorded) read-only VCS tool invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub program: String,
    pub working_tree: PathBuf,
    pub args: Vec<String>,
}

impl Invocation {
    #[must_use]
    pub fn subcommand(&self) -> String {
        subcommand_of(&self.program, &self.args)
    }
}

/// Index of the first non-option subcommand token (skipping allowed global options).
#[must_use]
pub fn subcommand_index(args: &[String]) -> Option<usize> {
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "-c" || arg == "--git-dir" || arg == "--work-tree" {
            index += 2;
            continue;
        }
        if arg.starts_with('-') {
            index += 1;
            continue;
        }
        return Some(index);
    }
    None
}

#[must_use]
pub fn subcommand_of(_program: &str, args: &[String]) -> String {
    subcommand_index(args)
        .and_then(|i| args.get(i).cloned())
        .unwrap_or_default()
}

/// Read-only Git subcommands. `remote`, `stash`, and `worktree` are narrowed to listing forms only.
pub const GIT_READ_ONLY: &[&str] = &[
    "status",
    "rev-parse",
    "diff",
    "log",
    "show",
    "ls-files",
    "blame",
    "describe",
    "cat-file",
    "for-each-ref",
    "remote",
    "stash",
    "worktree",
];

/// Read-only Subversion subcommands.
pub const SVN_READ_ONLY: &[&str] = &[
    "status", "info", "diff", "log", "list", "cat", "propget", "proplist", "blame",
];

fn remote_listing_only(args: &[String]) -> bool {
    let Some(idx) = subcommand_index(args) else {
        return false;
    };
    if args.get(idx).map(String::as_str) != Some("remote") {
        return true;
    }
    let rest = &args[idx + 1..];
    rest.is_empty() || (rest.len() == 1 && (rest[0] == "-v" || rest[0] == "--verbose"))
}

fn listing_form(args: &[String], token: &str) -> bool {
    let Some(idx) = subcommand_index(args) else {
        return false;
    };
    if args.get(idx).map(String::as_str) != Some(token) {
        return true;
    }
    let rest = &args[idx + 1..];
    rest.first().map(String::as_str) == Some("list") && rest[1..].iter().all(|a| a.starts_with('-'))
}

fn read_only_table(program: &str) -> Option<&'static [&'static str]> {
    match program {
        "git" => Some(GIT_READ_ONLY),
        "svn" => Some(SVN_READ_ONLY),
        "svnversion" => Some(&["."]),
        _ => None,
    }
}

#[must_use]
pub fn is_read_allowed(program: &str, args: &[String]) -> bool {
    if program == "svnversion" {
        return args == ["-n", "."];
    }
    let Some(table) = read_only_table(program) else {
        return false;
    };
    let Some(idx) = subcommand_index(args) else {
        return false;
    };
    let Some(sub) = args.get(idx) else {
        return false;
    };
    if !table.contains(&sub.as_str()) {
        return false;
    }
    if program == "git" && sub == "remote" && !remote_listing_only(args) {
        return false;
    }
    if program == "git" && sub == "stash" && !listing_form(args, "stash") {
        return false;
    }
    if program == "git" && sub == "worktree" && !listing_form(args, "worktree") {
        return false;
    }
    true
}

/// Read-only gate enforced BEFORE spawning any subprocess.
pub fn ensure_read_only(program: &str, args: &[String]) -> Result<(), String> {
    if read_only_table(program).is_none() {
        return Err(format!("unknown VCS tool '{program}': refused"));
    }
    let sub = subcommand_of(program, args);
    if sub.is_empty() {
        return Err(format!("{program} without a subcommand: refused"));
    }
    if !is_read_allowed(program, args) {
        return Err(format!(
            "write operation '{program} {sub}' refused by read-only VCS gate"
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Injectable runner seam for read-only VCS commands.
pub trait CommandRunner {
    /// Use the editor's decoder for source snapshots where available. Never
    /// substitute invalid bytes with a replacement character in editable text.
    fn decode_source(&self, bytes: &[u8]) -> Result<String, String> {
        let text = std::str::from_utf8(bytes).map_err(|_| "SVN source is not valid UTF-8")?;
        Ok(text.strip_prefix('\u{feff}').unwrap_or(text).to_owned())
    }

    fn decode_stdout(
        &self,
        program: &str,
        args: &[String],
        bytes: &[u8],
    ) -> Result<String, String> {
        if program == "svn" && subcommand_of(program, args) == "cat" {
            return self.decode_source(bytes);
        }
        Ok(String::from_utf8_lossy(bytes).into_owned())
    }

    fn run(
        &self,
        program: &str,
        working_tree: &Path,
        args: &[String],
    ) -> Result<CommandOutput, String>;
}

/// Default runner spawning host `git`/`svn` with `LD_LIBRARY_PATH` stripped.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemRunner;

impl CommandRunner for SystemRunner {
    fn run(
        &self,
        program: &str,
        working_tree: &Path,
        args: &[String],
    ) -> Result<CommandOutput, String> {
        ensure_read_only(program, args)?;
        let out = Command::new(program)
            .current_dir(working_tree)
            .args(args)
            .env_remove("LD_LIBRARY_PATH")
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .map_err(|e| format!("cannot run {program}: {e}"))?;
        Ok(CommandOutput {
            success: out.status.success(),
            stdout: self.decode_stdout(program, args, &out.stdout)?,
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        })
    }
}

type CannedAnswer = (String, String, bool, String, String);

/// Deterministic test stub that enforces the exact same `ensure_read_only` gate as production.
#[derive(Debug, Default, Clone)]
pub struct RecordingRunner {
    invocations: Arc<Mutex<Vec<Invocation>>>,
    answers: Arc<Mutex<Vec<CannedAnswer>>>,
}

impl RecordingRunner {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn answer(
        &self,
        program: &str,
        subcommand: &str,
        success: bool,
        stdout: &str,
        stderr: &str,
    ) {
        if let Ok(mut guard) = self.answers.lock() {
            guard.push((
                program.to_string(),
                subcommand.to_string(),
                success,
                stdout.to_string(),
                stderr.to_string(),
            ));
        }
    }

    #[must_use]
    pub fn invocations(&self) -> Vec<Invocation> {
        self.invocations
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

impl CommandRunner for RecordingRunner {
    fn run(
        &self,
        program: &str,
        working_tree: &Path,
        args: &[String],
    ) -> Result<CommandOutput, String> {
        ensure_read_only(program, args)?;
        if let Ok(mut guard) = self.invocations.lock() {
            guard.push(Invocation {
                program: program.to_string(),
                working_tree: working_tree.to_path_buf(),
                args: args.to_vec(),
            });
        }
        let sub = subcommand_of(program, args);
        let answers = self.answers.lock().map(|g| g.clone()).unwrap_or_default();
        for (p, s, ok, stdout, stderr) in answers {
            if p == program && s == sub {
                return Ok(CommandOutput {
                    success: ok,
                    stdout,
                    stderr,
                });
            }
        }
        Ok(CommandOutput {
            success: true,
            stdout: String::new(),
            stderr: String::new(),
        })
    }
}
