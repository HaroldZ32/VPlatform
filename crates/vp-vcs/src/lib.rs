//! Engine-neutral Git & Subversion (SVN) VCS backend for VPlatform.
//!
//! Distilled from early `VEdit/crates/vd-vcs` (`#![forbid(unsafe_code)]`, zero C/libgit2 bindings):
//! - Auto-detects `.git` vs `.svn` up to 64 ancestor directories.
//! - Enforces strictly disjoint read-only ([`runner`]) vs write ([`write`]) allowlists.
//! - Supports status, unified file diff, paginated commit log, line blame, and validated writes
//!   with mandatory confirmation gates on irreversible operations.
#![forbid(unsafe_code)]

pub mod runner;
pub mod write;

use runner::{CommandRunner, SystemRunner};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use write::{
    WriteError, WriteOutcome, WriteRequest, WriteRunner, execute_write, validate_rel_path,
};

const MAX_ANCESTORS: usize = 64;
pub const MAX_PAGE: usize = 200;
pub const MAX_BLAME_LINES: usize = 20_000;
const FIELD_SEP: char = '\u{1f}';

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Backend {
    None,
    Git,
    Svn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Conflict,
    Unknown,
}

impl ChangeKind {
    fn from_git_pair(pair: &str) -> Self {
        let mut chars = pair.chars();
        let x = chars.next();
        let y = chars.next();
        match (x, y) {
            (Some('?'), Some('?')) => Self::Added,
            (Some('U'), _) | (_, Some('U')) => Self::Conflict,
            (Some('A'), Some('A')) | (Some('D'), Some('D')) => Self::Conflict,
            (Some('R'), _) | (_, Some('R')) => Self::Renamed,
            (Some('A'), _) => Self::Added,
            (Some('D'), _) | (_, Some('D')) => Self::Deleted,
            (Some('M'), _) | (_, Some('M')) => Self::Modified,
            _ => Self::Unknown,
        }
    }

    fn from_svn_code(code: char) -> Self {
        match code {
            '?' | 'A' => Self::Added,
            'M' => Self::Modified,
            'D' | '!' => Self::Deleted,
            'C' | '~' => Self::Conflict,
            'R' => Self::Renamed,
            _ => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Change {
    pub path: String,
    pub kind: ChangeKind,
    pub staged: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoStatus {
    pub backend: Backend,
    pub working_tree: Option<PathBuf>,
    pub branch: Option<String>,
    pub changes: Vec<Change>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffResult {
    pub backend: Backend,
    pub path: String,
    pub patch: String,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitEntry {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub subject: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitPage {
    pub backend: Backend,
    pub commits: Vec<CommitEntry>,
    pub offset: usize,
    pub has_more: bool,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlameLine {
    pub line: usize,
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub time: i64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlameResult {
    pub backend: Backend,
    pub path: String,
    pub lines: Vec<BlameLine>,
    pub truncated: bool,
    pub note: Option<String>,
}

/// Walks up from `start` (at most 64 ancestors) detecting `.git` or `.svn`.
#[must_use]
pub fn detect(start: &Path) -> (Backend, Option<PathBuf>) {
    let mut dir = start.to_path_buf();
    for _ in 0..MAX_ANCESTORS {
        if dir.join(".git").exists() {
            return (Backend::Git, Some(dir));
        }
        if dir.join(".svn").exists() {
            return (Backend::Svn, Some(dir));
        }
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => break,
        }
    }
    (Backend::None, None)
}

#[must_use]
pub fn status(root: &Path) -> RepoStatus {
    status_with(root, &SystemRunner)
}

#[must_use]
pub fn status_with<R: CommandRunner>(root: &Path, command_runner: &R) -> RepoStatus {
    let (backend, found) = detect(root);
    let Some(working_tree) = found else {
        return RepoStatus {
            backend: Backend::None,
            working_tree: None,
            branch: None,
            changes: Vec::new(),
            note: Some("not a Git or Subversion working tree".to_string()),
        };
    };
    match backend {
        Backend::Git => {
            let args = vec![
                "status".to_string(),
                "--porcelain".to_string(),
                "--branch".to_string(),
                "-uall".to_string(),
            ];
            match command_runner.run("git", &working_tree, &args) {
                Ok(out) if out.success => {
                    let (branch, changes) = parse_git_status(&out.stdout);
                    RepoStatus {
                        backend,
                        working_tree: Some(working_tree),
                        branch,
                        changes,
                        note: None,
                    }
                }
                Ok(out) => RepoStatus {
                    backend,
                    working_tree: Some(working_tree),
                    branch: None,
                    changes: Vec::new(),
                    note: Some(first_line(&out.stderr, "git status failed")),
                },
                Err(err) => RepoStatus {
                    backend,
                    working_tree: Some(working_tree),
                    branch: None,
                    changes: Vec::new(),
                    note: Some(err),
                },
            }
        }
        Backend::Svn => {
            let args = vec!["status".to_string()];
            match command_runner.run("svn", &working_tree, &args) {
                Ok(out) if out.success => RepoStatus {
                    backend,
                    working_tree: Some(working_tree),
                    branch: None,
                    changes: parse_svn_status(&out.stdout),
                    note: None,
                },
                Ok(out) => RepoStatus {
                    backend,
                    working_tree: Some(working_tree),
                    branch: None,
                    changes: Vec::new(),
                    note: Some(first_line(&out.stderr, "svn status failed")),
                },
                Err(err) => RepoStatus {
                    backend,
                    working_tree: Some(working_tree),
                    branch: None,
                    changes: Vec::new(),
                    note: Some(err),
                },
            }
        }
        Backend::None => unreachable!(),
    }
}

#[must_use]
pub fn file_diff_with<R: CommandRunner>(
    root: &Path,
    rel_path: &str,
    command_runner: &R,
) -> DiffResult {
    let (backend, found) = detect(root);
    let Some(working_tree) = found else {
        return DiffResult {
            backend: Backend::None,
            path: rel_path.to_string(),
            patch: String::new(),
            note: Some("not a Git or Subversion working tree".to_string()),
        };
    };
    if let Err(err) = validate_rel_path(rel_path) {
        return DiffResult {
            backend,
            path: rel_path.to_string(),
            patch: String::new(),
            note: Some(err),
        };
    }
    let (prog, args) = match backend {
        Backend::Git => (
            "git",
            vec!["diff".to_string(), "--".to_string(), rel_path.to_string()],
        ),
        Backend::Svn => ("svn", vec!["diff".to_string(), rel_path.to_string()]),
        Backend::None => unreachable!(),
    };
    match command_runner.run(prog, &working_tree, &args) {
        Ok(out) if out.success => DiffResult {
            backend,
            path: rel_path.to_string(),
            patch: out.stdout,
            note: None,
        },
        Ok(out) => DiffResult {
            backend,
            path: rel_path.to_string(),
            patch: String::new(),
            note: Some(first_line(&out.stderr, "diff failed")),
        },
        Err(err) => DiffResult {
            backend,
            path: rel_path.to_string(),
            patch: String::new(),
            note: Some(err),
        },
    }
}

#[must_use]
pub fn log_page_with<R: CommandRunner>(
    root: &Path,
    offset: usize,
    limit: usize,
    command_runner: &R,
) -> CommitPage {
    let (backend, found) = detect(root);
    let clamped_limit = limit.clamp(1, MAX_PAGE);
    let Some(working_tree) = found else {
        return CommitPage {
            backend: Backend::None,
            commits: Vec::new(),
            offset,
            has_more: false,
            note: Some("not a Git or Subversion working tree".to_string()),
        };
    };
    match backend {
        Backend::Git => {
            let fetch_count = clamped_limit + 1;
            let args = vec![
                "log".to_string(),
                format!("--skip={offset}"),
                format!("--max-count={fetch_count}"),
                "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%s".to_string(),
            ];
            match command_runner.run("git", &working_tree, &args) {
                Ok(out) if out.success => {
                    let mut commits = parse_git_log(&out.stdout);
                    let has_more = commits.len() > clamped_limit;
                    commits.truncate(clamped_limit);
                    CommitPage {
                        backend,
                        commits,
                        offset,
                        has_more,
                        note: None,
                    }
                }
                Ok(out) => CommitPage {
                    backend,
                    commits: Vec::new(),
                    offset,
                    has_more: false,
                    note: Some(first_line(&out.stderr, "git log failed")),
                },
                Err(err) => CommitPage {
                    backend,
                    commits: Vec::new(),
                    offset,
                    has_more: false,
                    note: Some(err),
                },
            }
        }
        Backend::Svn => {
            let args = vec![
                "log".to_string(),
                "-l".to_string(),
                clamped_limit.to_string(),
            ];
            match command_runner.run("svn", &working_tree, &args) {
                Ok(out) if out.success => CommitPage {
                    backend,
                    commits: parse_svn_log(&out.stdout),
                    offset,
                    has_more: false,
                    note: None,
                },
                Ok(out) => CommitPage {
                    backend,
                    commits: Vec::new(),
                    offset,
                    has_more: false,
                    note: Some(first_line(&out.stderr, "svn log failed")),
                },
                Err(err) => CommitPage {
                    backend,
                    commits: Vec::new(),
                    offset,
                    has_more: false,
                    note: Some(err),
                },
            }
        }
        Backend::None => unreachable!(),
    }
}

#[must_use]
pub fn blame_with<R: CommandRunner>(
    root: &Path,
    rel_path: &str,
    command_runner: &R,
) -> BlameResult {
    let (backend, found) = detect(root);
    let Some(working_tree) = found else {
        return BlameResult {
            backend: Backend::None,
            path: rel_path.to_string(),
            lines: Vec::new(),
            truncated: false,
            note: Some("not a Git or Subversion working tree".to_string()),
        };
    };
    if let Err(err) = validate_rel_path(rel_path) {
        return BlameResult {
            backend,
            path: rel_path.to_string(),
            lines: Vec::new(),
            truncated: false,
            note: Some(err),
        };
    }
    match backend {
        Backend::Git => {
            let args = vec![
                "blame".to_string(),
                "--line-porcelain".to_string(),
                "--".to_string(),
                rel_path.to_string(),
            ];
            match command_runner.run("git", &working_tree, &args) {
                Ok(out) if out.success => {
                    let (lines, truncated) = parse_git_blame(&out.stdout);
                    BlameResult {
                        backend,
                        path: rel_path.to_string(),
                        lines,
                        truncated,
                        note: None,
                    }
                }
                Ok(out) => BlameResult {
                    backend,
                    path: rel_path.to_string(),
                    lines: Vec::new(),
                    truncated: false,
                    note: Some(first_line(&out.stderr, "git blame failed")),
                },
                Err(err) => BlameResult {
                    backend,
                    path: rel_path.to_string(),
                    lines: Vec::new(),
                    truncated: false,
                    note: Some(err),
                },
            }
        }
        Backend::Svn => {
            let args = vec!["blame".to_string(), rel_path.to_string()];
            match command_runner.run("svn", &working_tree, &args) {
                Ok(out) if out.success => {
                    let (lines, truncated) = parse_svn_blame(&out.stdout);
                    BlameResult {
                        backend,
                        path: rel_path.to_string(),
                        lines,
                        truncated,
                        note: None,
                    }
                }
                Ok(out) => BlameResult {
                    backend,
                    path: rel_path.to_string(),
                    lines: Vec::new(),
                    truncated: false,
                    note: Some(first_line(&out.stderr, "svn blame failed")),
                },
                Err(err) => BlameResult {
                    backend,
                    path: rel_path.to_string(),
                    lines: Vec::new(),
                    truncated: false,
                    note: Some(err),
                },
            }
        }
        Backend::None => unreachable!(),
    }
}

pub fn run_write_with<R: WriteRunner>(
    req: &WriteRequest,
    runner: &R,
) -> Result<WriteOutcome, WriteError> {
    execute_write(req, runner)
}

#[must_use]
pub fn parse_git_status(text: &str) -> (Option<String>, Vec<Change>) {
    let mut branch = None;
    let mut changes = Vec::new();
    for line in text.lines() {
        if let Some(header) = line.strip_prefix("## ") {
            let trimmed = header
                .strip_prefix("No commits yet on ")
                .or_else(|| header.strip_prefix("Initial commit on "))
                .unwrap_or(header);
            let name = trimmed.split("...").next().unwrap_or(trimmed).trim();
            if !name.is_empty() {
                branch = Some(name.to_string());
            }
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let code = &line[..2];
        let mut path = line[3..].trim();
        if let Some((_, dest)) = path.split_once(" -> ") {
            path = dest.trim();
        }
        let x = code.chars().next().unwrap_or(' ');
        let staged = x != ' ' && x != '?';
        changes.push(Change {
            path: path.trim_matches('"').to_string(),
            kind: ChangeKind::from_git_pair(code),
            staged,
        });
    }
    (branch, changes)
}

#[must_use]
pub fn parse_svn_status(text: &str) -> Vec<Change> {
    let mut changes = Vec::new();
    for line in text.lines() {
        let Some(first) = line.chars().next() else {
            continue;
        };
        if matches!(first, ' ' | '-' | '>') {
            continue;
        }
        // Standard `svn status` puts 7 status columns followed by whitespace and path.
        let path = if line.len() > 8 {
            line[7..].trim()
        } else {
            line[1..].trim()
        };
        if path.is_empty() {
            continue;
        }
        changes.push(Change {
            path: path.to_string(),
            kind: ChangeKind::from_svn_code(first),
            staged: first == 'A' || first == 'D' || first == 'R',
        });
    }
    changes
}

#[must_use]
pub fn parse_git_log(text: &str) -> Vec<CommitEntry> {
    let mut out = Vec::new();
    for line in text.lines() {
        let parts: Vec<&str> = line.split(FIELD_SEP).collect();
        if parts.len() < 6 {
            continue;
        }
        out.push(CommitEntry {
            hash: parts[0].to_string(),
            short_hash: parts[1].to_string(),
            author: parts[2].to_string(),
            email: parts[3].to_string(),
            time: parts[4].parse::<i64>().unwrap_or(0),
            subject: parts[5].to_string(),
        });
    }
    out
}

#[must_use]
pub fn parse_svn_log(text: &str) -> Vec<CommitEntry> {
    let mut out = Vec::new();
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        if line.starts_with("r") && line.contains(" | ") {
            let cols: Vec<&str> = line.split(" | ").collect();
            if cols.len() >= 3 {
                let rev = cols[0].trim().to_string();
                let author = cols[1].trim().to_string();
                let mut subject = String::new();
                for next in lines.by_ref() {
                    if next.starts_with("--------") {
                        break;
                    }
                    let trimmed = next.trim();
                    if !trimmed.is_empty() && subject.is_empty() {
                        subject = trimmed.to_string();
                    }
                }
                out.push(CommitEntry {
                    short_hash: rev.clone(),
                    hash: rev,
                    author,
                    email: String::new(),
                    time: 0,
                    subject,
                });
            }
        }
    }
    out
}

#[must_use]
pub fn parse_git_blame(text: &str) -> (Vec<BlameLine>, bool) {
    let mut lines = Vec::new();
    let mut cur_hash = String::new();
    let mut cur_author = String::new();
    let mut cur_time: i64 = 0;
    let mut line_no = 0usize;
    let mut truncated = false;

    for raw in text.lines() {
        if let Some(code_line) = raw.strip_prefix('\t') {
            line_no += 1;
            if lines.len() >= MAX_BLAME_LINES {
                truncated = true;
                break;
            }
            let short_hash = cur_hash.chars().take(8).collect();
            lines.push(BlameLine {
                line: line_no,
                hash: cur_hash.clone(),
                short_hash,
                author: cur_author.clone(),
                time: cur_time,
                text: code_line.to_string(),
            });
        } else if let Some(author) = raw.strip_prefix("author ") {
            cur_author = author.to_string();
        } else if let Some(ts) = raw.strip_prefix("author-time ") {
            cur_time = ts.trim().parse::<i64>().unwrap_or(0);
        } else if raw.len() >= 40 && raw.bytes().take(40).all(|b| b.is_ascii_hexdigit()) {
            cur_hash = raw[..40].to_string();
        }
    }
    (lines, truncated)
}

#[must_use]
pub fn parse_svn_blame(text: &str) -> (Vec<BlameLine>, bool) {
    let mut lines = Vec::new();
    let mut truncated = false;
    for (idx, raw) in text.lines().enumerate() {
        if lines.len() >= MAX_BLAME_LINES {
            truncated = true;
            break;
        }
        let trimmed = raw.trim_start();
        let mut parts = trimmed.splitn(3, char::is_whitespace);
        let rev = parts.next().unwrap_or("").to_string();
        let rest = parts.next().unwrap_or("").trim_start();
        let author = rest.to_string();
        let code = parts.next().unwrap_or("").trim_start().to_string();
        lines.push(BlameLine {
            line: idx + 1,
            short_hash: format!("r{rev}"),
            hash: format!("r{rev}"),
            author,
            time: 0,
            text: code,
        });
    }
    (lines, truncated)
}

fn first_line(stderr: &str, fallback: &str) -> String {
    stderr
        .lines()
        .find(|l| !l.trim().is_empty())
        .map(|l| l.trim().to_string())
        .unwrap_or_else(|| fallback.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use runner::{RecordingRunner, ensure_read_only};
    use std::process::Command;
    use tempfile::TempDir;
    use write::{GIT_WRITE_ALLOWED, SVN_WRITE_ALLOWED, SystemWriteRunner, WriteOp};

    #[test]
    fn read_and_write_allowlists_are_strictly_disjoint() {
        for sub in GIT_WRITE_ALLOWED {
            assert!(
                ensure_read_only("git", &[(*sub).to_string()]).is_err(),
                "git write subcommand '{sub}' must be refused by read gate"
            );
        }
        for sub in SVN_WRITE_ALLOWED {
            assert!(
                ensure_read_only("svn", &[(*sub).to_string()]).is_err(),
                "svn write subcommand '{sub}' must be refused by read gate"
            );
        }
        assert!(ensure_read_only("git", &["status".to_string()]).is_ok());
        assert!(ensure_read_only("git", &["remote".to_string(), "-v".to_string()]).is_ok());
        assert!(
            ensure_read_only(
                "git",
                &[
                    "remote".to_string(),
                    "add".to_string(),
                    "origin".to_string()
                ]
            )
            .is_err()
        );
        assert!(ensure_read_only("svn", &["status".to_string()]).is_ok());
    }

    #[test]
    fn real_git_repository_lifecycle_and_confirmation_gate() {
        let dir = TempDir::new().expect("tempdir");
        let run_git = |args: &[&str]| {
            let st = Command::new("git")
                .current_dir(dir.path())
                .args(args)
                .env("GIT_AUTHOR_NAME", "Tester")
                .env("GIT_AUTHOR_EMAIL", "tester@example.com")
                .env("GIT_COMMITTER_NAME", "Tester")
                .env("GIT_COMMITTER_EMAIL", "tester@example.com")
                .status()
                .expect("run git");
            assert!(st.success(), "git {:?} failed", args);
        };
        run_git(&["init"]);
        run_git(&["config", "user.name", "Tester"]);
        run_git(&["config", "user.email", "tester@example.com"]);
        std::fs::write(dir.path().join("alu.sv"), "module alu; endmodule\n").expect("write");

        let st1 = status(dir.path());
        assert_eq!(st1.backend, Backend::Git);
        assert_eq!(st1.changes.len(), 1);
        assert_eq!(st1.changes[0].kind, ChangeKind::Added);

        // Stage + commit via write seam.
        let mut stage = WriteRequest::new(dir.path(), WriteOp::GitStage);
        stage.paths = vec!["alu.sv".to_string()];
        assert!(
            run_write_with(&stage, &SystemWriteRunner)
                .expect("stage")
                .success
        );

        let mut commit = WriteRequest::new(dir.path(), WriteOp::GitCommit);
        commit.message = Some("feat: add alu".to_string());
        assert!(
            run_write_with(&commit, &SystemWriteRunner)
                .expect("commit")
                .success
        );

        // Modify file -> status + diff + blame + log.
        std::fs::write(
            dir.path().join("alu.sv"),
            "module alu; // edited\nendmodule\n",
        )
        .expect("edit");
        let diff = file_diff_with(dir.path(), "alu.sv", &SystemRunner);
        assert!(diff.patch.contains("// edited"));

        let log = log_page_with(dir.path(), 0, 10, &SystemRunner);
        assert_eq!(log.commits.len(), 1);
        assert_eq!(log.commits[0].subject, "feat: add alu");

        let blame = blame_with(dir.path(), "alu.sv", &SystemRunner);
        assert!(!blame.lines.is_empty());

        // Irreversible discard without confirmation MUST be refused before spawning!
        let mut discard = WriteRequest::new(dir.path(), WriteOp::GitDiscard);
        discard.paths = vec!["alu.sv".to_string()];
        assert!(matches!(
            run_write_with(&discard, &SystemWriteRunner),
            Err(WriteError::ConfirmationRequired {
                op: WriteOp::GitDiscard,
                ..
            })
        ));

        // Confirmed discard succeeds and restores file.
        discard.confirmed = true;
        assert!(
            run_write_with(&discard, &SystemWriteRunner)
                .expect("discard")
                .success
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("alu.sv")).expect("read"),
            "module alu; endmodule\n"
        );
    }

    #[test]
    fn svn_working_copy_detection_parsers_and_write_gates() {
        let dir = TempDir::new().expect("tempdir");
        std::fs::create_dir(dir.path().join(".svn")).expect("mkdir .svn");
        assert_eq!(detect(dir.path()).0, Backend::Svn);

        let stub = RecordingRunner::new();
        stub.answer(
            "svn",
            "status",
            true,
            "M       rtl/alu.sv\n?       rtl/new.sv\nC       rtl/conf.sv\n",
            "",
        );
        stub.answer("svn", "diff", true, "Index: rtl/alu.sv\n-a\n+b\n", "");
        let st = status_with(dir.path(), &stub);
        assert_eq!(st.backend, Backend::Svn);
        assert_eq!(st.changes.len(), 3);
        assert_eq!(st.changes[0].kind, ChangeKind::Modified);
        assert_eq!(st.changes[1].kind, ChangeKind::Added);
        assert_eq!(st.changes[2].kind, ChangeKind::Conflict);

        let diff = file_diff_with(dir.path(), "rtl/alu.sv", &stub);
        assert!(diff.patch.contains("+b"));

        // Mismatched Git op inside SVN working copy MUST be rejected!
        let mut wrong = WriteRequest::new(dir.path(), WriteOp::GitStage);
        wrong.paths = vec!["rtl/alu.sv".to_string()];
        assert!(matches!(wrong.invocation(), Err(WriteError::Invalid(_))));

        // Irreversible SvnRevert requires confirmation!
        let mut rev = WriteRequest::new(dir.path(), WriteOp::SvnRevert);
        rev.paths = vec!["rtl/alu.sv".to_string()];
        assert!(matches!(
            rev.invocation(),
            Err(WriteError::ConfirmationRequired {
                op: WriteOp::SvnRevert,
                ..
            })
        ));
        rev.confirmed = true;
        let inv = rev.invocation().expect("confirmed svn revert");
        assert_eq!(inv.program, "svn");
        assert_eq!(inv.args, vec!["revert", "--non-interactive", "rtl/alu.sv"]);

        // If real `svn` & `svnadmin` exist on this host, exercise a real SVN repo too!
        let has_svn = Command::new("svn").arg("--version").output().is_ok()
            && Command::new("svnadmin").arg("--version").output().is_ok();
        if has_svn {
            let svn_tmp = TempDir::new().expect("svn tmp");
            let repo = svn_tmp.path().join("repo");
            let wc = svn_tmp.path().join("wc");
            assert!(
                Command::new("svnadmin")
                    .arg("create")
                    .arg(&repo)
                    .status()
                    .expect("svnadmin")
                    .success()
            );
            let repo_url = format!("file://{}", repo.display());
            assert!(
                Command::new("svn")
                    .args(["checkout", &repo_url])
                    .arg(&wc)
                    .status()
                    .expect("co")
                    .success()
            );
            std::fs::write(wc.join("top.sv"), "module top; endmodule\n").expect("write");
            let mut add = WriteRequest::new(&wc, WriteOp::SvnAdd);
            add.paths = vec!["top.sv".to_string()];
            assert!(
                run_write_with(&add, &SystemWriteRunner)
                    .expect("svn add")
                    .success
            );
            let mut ci = WriteRequest::new(&wc, WriteOp::SvnCommit);
            ci.message = Some("initial rtl".to_string());
            assert!(
                run_write_with(&ci, &SystemWriteRunner)
                    .expect("svn commit")
                    .success
            );
            let st_real = status(&wc);
            assert_eq!(st_real.backend, Backend::Svn);
            assert!(st_real.changes.is_empty());
        }
    }
}
