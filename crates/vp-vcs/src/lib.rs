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
                "-c".to_string(),
                "core.quotepath=false".to_string(),
                "status".to_string(),
                "--porcelain".to_string(),
                "--branch".to_string(),
                "-uall".to_string(),
                "-z".to_string(),
            ];
            match command_runner.run("git", &working_tree, &args) {
                Ok(out) if out.success => {
                    let (branch, changes) = if out.stdout.contains('\0') {
                        parse_git_status_z(&out.stdout)
                    } else {
                        parse_git_status(&out.stdout)
                    };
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
            vec![
                "-c".to_string(),
                "core.quotepath=false".to_string(),
                "diff".to_string(),
                "--".to_string(),
                rel_path.to_string(),
            ],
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
            // SVN filters by path history before applying the limit. Skipping by repository
            // revision number would miss entries whenever other paths were committed.
            let fetch_count = offset
                .saturating_add(clamped_limit + 1)
                .min(i32::MAX as usize);
            let args = vec![
                "log".to_string(),
                "--xml".to_string(),
                format!("--limit={fetch_count}"),
            ];
            let page = command_runner
                .run("svn", &working_tree, &args)
                .and_then(|out| {
                    if !out.success {
                        return Err(first_line(&out.stderr, "svn log failed"));
                    }
                    parse_svn_log_page(&out.stdout, offset, clamped_limit)
                });
            match page {
                Ok(mut commits) => {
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

fn parse_git_branch_header(header: &str) -> Option<String> {
    let trimmed = header
        .strip_prefix("No commits yet on ")
        .or_else(|| header.strip_prefix("Initial commit on "))
        .unwrap_or(header);
    let name = trimmed.split("...").next().unwrap_or(trimmed).trim();
    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

fn decode_git_quoted_path(raw: &str) -> String {
    let Some(inner) = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return raw.to_string();
    };
    let bytes = inner.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let next = bytes[i + 1];
            if (b'0'..=b'7').contains(&next)
                && i + 3 < bytes.len()
                && (b'0'..=b'7').contains(&bytes[i + 2])
                && (b'0'..=b'7').contains(&bytes[i + 3])
            {
                let oct = u16::from(next - b'0') * 64
                    + u16::from(bytes[i + 2] - b'0') * 8
                    + u16::from(bytes[i + 3] - b'0');
                if oct <= 0xFF {
                    out.push(oct as u8);
                    i += 4;
                    continue;
                }
            }
            let unescaped = match next {
                b'a' => b'\x07',
                b'b' => b'\x08',
                b'f' => b'\x0c',
                b'n' => b'\n',
                b'r' => b'\r',
                b't' => b'\t',
                b'v' => b'\x0b',
                b'\\' => b'\\',
                b'"' => b'"',
                other => other,
            };
            out.push(unescaped);
            i += 2;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parses NUL-delimited `git status --porcelain --branch -z` output without path quoting.
#[must_use]
pub fn parse_git_status_z(text: &str) -> (Option<String>, Vec<Change>) {
    let mut branch = None;
    let mut changes = Vec::new();
    let mut entries = text.split('\0');
    while let Some(entry) = entries.next() {
        if entry.is_empty() {
            continue;
        }
        if let Some(header) = entry.strip_prefix("## ") {
            if let Some(name) = parse_git_branch_header(header) {
                branch = Some(name);
            }
            continue;
        }
        let bytes = entry.as_bytes();
        if bytes.len() < 4
            || bytes[2] != b' '
            || !entry.is_char_boundary(2)
            || !entry.is_char_boundary(3)
        {
            continue;
        }
        let code = &entry[..2];
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let path = &entry[3..];
        // In `-z` porcelain mode, renames/copies (`R`/`C`) emit `XY <dest>\0<orig>\0`.
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            let _ = entries.next();
        }
        let staged = x != ' ' && x != '?';
        changes.push(Change {
            path: path.to_string(),
            kind: ChangeKind::from_git_pair(code),
            staged,
        });
    }
    (branch, changes)
}

#[must_use]
pub fn parse_git_status(text: &str) -> (Option<String>, Vec<Change>) {
    let mut branch = None;
    let mut changes = Vec::new();
    for line in text.lines() {
        if let Some(header) = line.strip_prefix("## ") {
            if let Some(name) = parse_git_branch_header(header) {
                branch = Some(name);
            }
            continue;
        }
        if line.len() < 4 || !line.is_char_boundary(2) || !line.is_char_boundary(3) {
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
            path: decode_git_quoted_path(path),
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

fn parse_svn_log_page(text: &str, offset: usize, limit: usize) -> Result<Vec<CommitEntry>, String> {
    use time::{OffsetDateTime, format_description::well_known::Rfc3339};

    let doc =
        roxmltree::Document::parse(text).map_err(|err| format!("invalid svn log XML: {err}"))?;
    let root = doc.root_element();
    if !root.has_tag_name("log") {
        return Err("invalid svn log XML: expected <log>".to_string());
    }
    root.children()
        .filter(|node| node.has_tag_name("logentry"))
        .skip(offset)
        .take(limit + 1)
        .map(|entry| {
            let revision = entry
                .attribute("revision")
                .and_then(|raw| raw.parse::<u64>().ok())
                .ok_or_else(|| "invalid svn log XML: missing or invalid revision".to_string())?;
            let field = |tag| {
                entry
                    .children()
                    .find(|node| node.has_tag_name(tag))
                    .and_then(|node| node.text())
            };
            let time = field("date")
                .map(|date| OffsetDateTime::parse(date, &Rfc3339))
                .transpose()
                .map_err(|err| format!("invalid SVN date for r{revision}: {err}"))?
                .map_or(0, OffsetDateTime::unix_timestamp);
            let hash = format!("r{revision}");
            Ok(CommitEntry {
                short_hash: hash.clone(),
                hash,
                author: field("author").unwrap_or_default().to_string(),
                email: String::new(),
                time,
                subject: field("msg").map_or_else(String::new, |msg| first_line(msg, "")),
            })
        })
        .collect()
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
    fn svn_history_pages_sparse_revisions_with_dates_and_subjects() {
        if !["svn", "svnadmin"].into_iter().all(|tool| {
            Command::new(tool)
                .arg("--version")
                .output()
                .is_ok_and(|out| out.status.success())
        }) {
            eprintln!("skipping real SVN history test: svn and svnadmin are required");
            return;
        }
        let dir = TempDir::new().expect("create temp directory");
        let repo = dir.path().join("repo");
        let checkout = dir.path().join("checkout");
        let repo_url = format!("file://{}", repo.display());
        let checked = |tool: &str, args: &[&str]| {
            let out = Command::new(tool)
                .args(args)
                .output()
                .expect("start SVN tool");
            assert!(
                out.status.success(),
                "{tool} {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        checked("svnadmin", &["create", repo.to_str().unwrap()]);
        for (entry, subject) in [
            ("trunk", "create trunk"),
            ("outside", "outside trunk"),
            ("trunk/one", "<middle> & relevant\n\nsecond line"),
            ("outside/two", "also outside"),
            ("trunk/two", "latest relevant"),
        ] {
            checked(
                "svn",
                &["mkdir", &format!("{repo_url}/{entry}"), "-m", subject],
            );
        }
        checked(
            "svn",
            &[
                "checkout",
                &format!("{repo_url}/trunk"),
                checkout.to_str().unwrap(),
            ],
        );
        let date = dir.path().join("date");
        std::fs::write(&date, "2024-02-29T12:34:56.123456Z").expect("write known date");
        checked(
            "svnadmin",
            &[
                "setrevprop",
                repo.to_str().unwrap(),
                "-r",
                "3",
                "svn:date",
                date.to_str().unwrap(),
            ],
        );

        let first = log_page_with(&checkout, 0, 1, &runner::SystemRunner);
        assert_eq!(first.note, None);
        assert!(first.has_more);
        assert_eq!(first.commits[0].hash, "r5");
        let second = log_page_with(&checkout, 1, 1, &runner::SystemRunner);
        assert_eq!(second.note, None);
        assert_eq!(second.offset, 1);
        assert!(second.has_more);
        assert_eq!(second.commits[0].hash, "r3");
        assert_eq!(second.commits[0].subject, "<middle> & relevant");
        assert_eq!(second.commits[0].time, 1_709_210_096);
        let last = log_page_with(&checkout, 2, 2, &runner::SystemRunner);
        assert_eq!(last.note, None);
        assert!(!last.has_more);
        assert_eq!(last.commits.len(), 1);
        assert_eq!(last.commits[0].hash, "r1");
        let past_end = log_page_with(&checkout, 3, 2, &runner::SystemRunner);
        assert!(past_end.commits.is_empty());
        assert!(!past_end.has_more);
    }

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

        // Regression (P1): GitBranchSwitch MUST NOT fall back to file checkout and overwrite
        // unstaged edits when no branch matches `<name>` but a tracked file has that name.
        std::fs::write(dir.path().join("topic"), "original\n").expect("write topic");
        let mut stage_topic = WriteRequest::new(dir.path(), WriteOp::GitStage);
        stage_topic.paths = vec!["topic".to_string()];
        assert!(
            run_write_with(&stage_topic, &SystemWriteRunner)
                .expect("stage topic")
                .success
        );
        let mut commit_topic = WriteRequest::new(dir.path(), WriteOp::GitCommit);
        commit_topic.message = Some("add topic file".to_string());
        assert!(
            run_write_with(&commit_topic, &SystemWriteRunner)
                .expect("commit topic")
                .success
        );
        std::fs::write(dir.path().join("topic"), "unsaved local edits\n").expect("edit topic");

        let mut bad_switch = WriteRequest::new(dir.path(), WriteOp::GitBranchSwitch);
        bad_switch.name = Some("topic".to_string());
        let bad_out = run_write_with(&bad_switch, &SystemWriteRunner).expect("run switch");
        assert!(
            !bad_out.success,
            "switching to non-existent branch 'topic' must fail instead of discarding file 'topic'"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("topic")).expect("read topic"),
            "unsaved local edits\n",
            "unstaged edits to tracked file 'topic' must remain intact"
        );

        // Switching to a real branch still succeeds and preserves unstaged edits.
        let mut create_br = WriteRequest::new(dir.path(), WriteOp::GitBranchCreate);
        create_br.name = Some("feat-branch".to_string());
        assert!(
            run_write_with(&create_br, &SystemWriteRunner)
                .expect("create branch")
                .success
        );
        let mut ok_switch = WriteRequest::new(dir.path(), WriteOp::GitBranchSwitch);
        ok_switch.name = Some("feat-branch".to_string());
        assert!(
            run_write_with(&ok_switch, &SystemWriteRunner)
                .expect("switch branch")
                .success
        );
        assert_eq!(status(dir.path()).branch.as_deref(), Some("feat-branch"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("topic")).expect("read topic after switch"),
            "unsaved local edits\n"
        );

        // Regression (P2): non-ASCII / CJK filenames must survive `status`, `stage`, `diff`, and `discard` unquoted.
        let cjk_name = "中文模块.sv";
        std::fs::write(dir.path().join(cjk_name), "module zh; endmodule\n").expect("write cjk");
        let st_cjk = status(dir.path());
        assert!(
            st_cjk.changes.iter().any(|c| c.path == cjk_name),
            "expected unquoted CJK filename '{cjk_name}', got: {:?}",
            st_cjk.changes
        );
        let mut stage_cjk = WriteRequest::new(dir.path(), WriteOp::GitStage);
        stage_cjk.paths = vec![cjk_name.to_string()];
        assert!(
            run_write_with(&stage_cjk, &SystemWriteRunner)
                .expect("stage cjk")
                .success
        );
        let mut commit_cjk = WriteRequest::new(dir.path(), WriteOp::GitCommit);
        commit_cjk.message = Some("add cjk module".to_string());
        assert!(
            run_write_with(&commit_cjk, &SystemWriteRunner)
                .expect("commit cjk")
                .success
        );
        std::fs::write(
            dir.path().join(cjk_name),
            "module zh; // 中文修改\nendmodule\n",
        )
        .expect("modify cjk");
        let cjk_diff = file_diff_with(dir.path(), cjk_name, &SystemRunner);
        assert!(cjk_diff.patch.contains("// 中文修改"));
        assert!(cjk_diff.patch.contains(cjk_name));
    }

    #[test]
    fn parse_git_status_handles_nul_renames_and_octal_quoted_paths() {
        let z_out = "## main\0R  new_rtl.sv\0old_rtl.sv\0 M 中文模块.sv\0?? 带 空格.sv\0";
        let (branch, changes) = parse_git_status_z(z_out);
        assert_eq!(branch.as_deref(), Some("main"));
        assert_eq!(changes.len(), 3);
        assert_eq!(changes[0].path, "new_rtl.sv");
        assert_eq!(changes[0].kind, ChangeKind::Renamed);
        assert!(changes[0].staged);
        assert_eq!(changes[1].path, "中文模块.sv");
        assert_eq!(changes[1].kind, ChangeKind::Modified);
        assert!(!changes[1].staged);
        assert_eq!(changes[2].path, "带 空格.sv");
        assert_eq!(changes[2].kind, ChangeKind::Added);

        // Fallback newline parser also decodes Git C-style octal-escaped UTF-8 paths.
        let quoted = "## main\n M \"\\344\\270\\255\\346\\226\\207.sv\"\n";
        let (b2, c2) = parse_git_status(quoted);
        assert_eq!(b2.as_deref(), Some("main"));
        assert_eq!(c2.len(), 1);
        assert_eq!(c2[0].path, "中文.sv");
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
