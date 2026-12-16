//! Engine-neutral Git & Subversion (SVN) VCS backend for VPlatform.
//!
//! Distilled from early `VEdit/crates/vd-vcs` (`#![forbid(unsafe_code)]`, zero C/libgit2 bindings):
//! - Auto-detects `.git` vs `.svn` up to 64 ancestor directories.
//! - Enforces strictly disjoint read-only ([`runner`]) vs write ([`write`]) allowlists.
//! - Supports status, unified file diff, paginated commit log, line blame, and validated writes
//!   with mandatory confirmation gates on irreversible operations.
#![forbid(unsafe_code)]

pub mod runner;
pub mod svn;
pub mod svn_compare;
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_status: Option<String>,
    #[serde(default)]
    pub untracked: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_directory: bool,
    #[serde(default)]
    pub out_of_date: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changelist: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefKind {
    Branch,
    Tag,
    RemoteBranch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefEntry {
    pub name: String,
    pub kind: RefKind,
    pub current: bool,
    pub oid: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteEntry {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StashEntry {
    pub index: usize,
    pub reference: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoInfo {
    pub backend: Backend,
    pub working_tree: Option<PathBuf>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub revision: Option<String>,
    pub url: Option<String>,
    pub repo_root: Option<String>,
    pub last_author: Option<String>,
    pub last_changed_rev: Option<String>,
    pub operation: Option<String>,
    pub refs: Vec<RefEntry>,
    pub remotes: Vec<RemoteEntry>,
    pub stashes: Vec<StashEntry>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitDetailResult {
    pub backend: Backend,
    pub revision: String,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub message: String,
    pub changed_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub copy_sources: std::collections::BTreeMap<String, (String, String)>,
    pub patch: String,
    pub note: Option<String>,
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
    status_with_remote(root, false, command_runner)
}

#[must_use]
pub fn status_with_remote<R: CommandRunner>(
    root: &Path,
    check_remote: bool,
    command_runner: &R,
) -> RepoStatus {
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
            let mut args = vec![
                "status".to_string(),
                "--non-interactive".to_string(),
                "--xml".into(),
                "--ignore-externals".into(),
            ];
            if check_remote {
                args.push("-u".to_string());
            }
            match command_runner.run("svn", &working_tree, &args) {
                Ok(out) if out.success => {
                    let mut changes = if out.stdout.trim_start().starts_with('<') {
                        match svn::status_xml(&out.stdout) {
                            Ok(changes) => changes,
                            Err(note) => {
                                return RepoStatus {
                                    backend,
                                    working_tree: Some(working_tree),
                                    branch: None,
                                    changes: vec![],
                                    note: Some(note),
                                };
                            }
                        }
                    } else {
                        parse_svn_status(&out.stdout)
                    };
                    // A versioned directory is reported for its own changes (e.g. svn:ignore).
                    // Ancestors help identify removed directories but never create extra rows.
                    let parents: std::collections::HashSet<_> = changes
                        .iter()
                        .flat_map(|c| Path::new(&c.path).ancestors().skip(1).map(Path::to_owned))
                        .collect();
                    changes.retain_mut(|c| {
                        let path = Path::new(&c.path);
                        c.is_directory = path == Path::new(".")
                            || parents.contains(path)
                            || working_tree
                                .join(path)
                                .symlink_metadata()
                                .is_ok_and(|m| m.is_dir());
                        !(c.is_directory && c.untracked)
                    });
                    RepoStatus {
                        backend,
                        working_tree: Some(working_tree),
                        branch: None,
                        changes,
                        note: None,
                    }
                }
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

/// Strips credentials (`user:pass@`) from a remote/repository URL before returning to UI.
#[must_use]
pub fn sanitize_url(url: &str) -> String {
    let Some(scheme_end) = url.find("://") else {
        return url.to_string();
    };
    let rest = &url[scheme_end + 3..];
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let Some(at_pos) = authority.rfind('@') else {
        return url.to_string();
    };
    format!("{}://***@{}", &url[..scheme_end], &rest[at_pos + 1..])
}

#[must_use]
pub fn info_with<R: CommandRunner>(root: &Path, command_runner: &R) -> RepoInfo {
    let (backend, found) = detect(root);
    let Some(working_tree) = found else {
        return RepoInfo {
            backend: Backend::None,
            working_tree: None,
            branch: None,
            upstream: None,
            revision: None,
            url: None,
            repo_root: None,
            last_author: None,
            last_changed_rev: None,
            operation: None,
            refs: Vec::new(),
            remotes: Vec::new(),
            stashes: Vec::new(),
            note: Some("not a Git or Subversion working tree".to_string()),
        };
    };

    match backend {
        Backend::Git => {
            let branch = command_runner
                .run(
                    "git",
                    &working_tree,
                    &[
                        "rev-parse".to_string(),
                        "--abbrev-ref".to_string(),
                        "HEAD".to_string(),
                    ],
                )
                .ok()
                .filter(|o| o.success)
                .map(|o| o.stdout.trim().to_string())
                .filter(|s| !s.is_empty());

            let revision = command_runner
                .run(
                    "git",
                    &working_tree,
                    &[
                        "rev-parse".to_string(),
                        "--short".to_string(),
                        "HEAD".to_string(),
                    ],
                )
                .ok()
                .filter(|o| o.success)
                .map(|o| o.stdout.trim().to_string())
                .filter(|s| !s.is_empty());

            let upstream = command_runner
                .run(
                    "git",
                    &working_tree,
                    &[
                        "rev-parse".to_string(),
                        "--abbrev-ref".to_string(),
                        "@{u}".to_string(),
                    ],
                )
                .ok()
                .filter(|o| o.success)
                .map(|o| o.stdout.trim().to_string())
                .filter(|s| !s.is_empty());

            let mut refs = Vec::new();
            if let Ok(out) = command_runner.run(
                "git",
                &working_tree,
                &[
                    "for-each-ref".to_string(),
                    "--format=%(refname)%1f%(refname:short)%1f%(objectname:short)%1f%(HEAD)"
                        .to_string(),
                    "refs/heads".to_string(),
                    "refs/tags".to_string(),
                    "refs/remotes".to_string(),
                ],
            ) && out.success
            {
                for line in out.stdout.lines() {
                    let parts: Vec<&str> = line.split(FIELD_SEP).collect();
                    if parts.len() < 4 {
                        continue;
                    }
                    let full = parts[0];
                    let short = parts[1].to_string();
                    let oid = parts[2].to_string();
                    let current = parts[3].trim() == "*";
                    let kind = if full.starts_with("refs/heads/") {
                        RefKind::Branch
                    } else if full.starts_with("refs/tags/") {
                        RefKind::Tag
                    } else if full.starts_with("refs/remotes/") {
                        if short.ends_with("/HEAD") {
                            continue;
                        }
                        RefKind::RemoteBranch
                    } else {
                        continue;
                    };
                    refs.push(RefEntry {
                        name: short,
                        kind,
                        current,
                        oid,
                    });
                }
            }

            let mut remotes = Vec::new();
            if let Ok(out) = command_runner.run(
                "git",
                &working_tree,
                &["remote".to_string(), "-v".to_string()],
            ) && out.success
            {
                let mut seen = std::collections::BTreeSet::new();
                for line in out.stdout.lines() {
                    let mut parts = line.split_whitespace();
                    let Some(name) = parts.next() else { continue };
                    let Some(url) = parts.next() else { continue };
                    if seen.insert(name.to_string()) {
                        remotes.push(RemoteEntry {
                            name: name.to_string(),
                            url: sanitize_url(url),
                        });
                    }
                }
            }

            let mut stashes = Vec::new();
            if let Ok(out) = command_runner.run(
                "git",
                &working_tree,
                &[
                    "stash".to_string(),
                    "list".to_string(),
                    "--format=%gd%x1f%s".to_string(),
                ],
            ) && out.success
            {
                for (index, line) in out.stdout.lines().enumerate() {
                    let parts: Vec<&str> = line.split(FIELD_SEP).collect();
                    if parts.len() >= 2 {
                        stashes.push(StashEntry {
                            index,
                            reference: parts[0].to_string(),
                            message: parts[1].to_string(),
                        });
                    }
                }
            }

            let git_dir = working_tree.join(".git");
            let operation = if git_dir.join("MERGE_HEAD").exists() {
                Some("merge".to_string())
            } else if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists()
            {
                Some("rebase".to_string())
            } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
                Some("cherry-pick".to_string())
            } else if git_dir.join("REVERT_HEAD").exists() {
                Some("revert".to_string())
            } else {
                None
            };

            RepoInfo {
                backend,
                working_tree: Some(working_tree),
                branch,
                upstream,
                revision,
                url: remotes.first().map(|r| r.url.clone()),
                repo_root: None,
                last_author: None,
                last_changed_rev: None,
                operation,
                refs,
                remotes,
                stashes,
                note: None,
            }
        }
        Backend::Svn => {
            let args = vec![
                "info".to_string(),
                "--xml".to_string(),
                "--non-interactive".to_string(),
            ];
            match command_runner.run("svn", &working_tree, &args) {
                Ok(out) if out.success => {
                    let parsed = parse_svn_info_xml(&out.stdout);
                    match parsed {
                        Ok(mut info) => {
                            info.working_tree = Some(working_tree);
                            info
                        }
                        Err(err) => RepoInfo {
                            backend,
                            working_tree: Some(working_tree),
                            branch: None,
                            upstream: None,
                            revision: None,
                            url: None,
                            repo_root: None,
                            last_author: None,
                            last_changed_rev: None,
                            operation: None,
                            refs: Vec::new(),
                            remotes: Vec::new(),
                            stashes: Vec::new(),
                            note: Some(err),
                        },
                    }
                }
                Ok(out) => RepoInfo {
                    backend,
                    working_tree: Some(working_tree),
                    branch: None,
                    upstream: None,
                    revision: None,
                    url: None,
                    repo_root: None,
                    last_author: None,
                    last_changed_rev: None,
                    operation: None,
                    refs: Vec::new(),
                    remotes: Vec::new(),
                    stashes: Vec::new(),
                    note: Some(first_line(&out.stderr, "svn info failed")),
                },
                Err(err) => RepoInfo {
                    backend,
                    working_tree: Some(working_tree),
                    branch: None,
                    upstream: None,
                    revision: None,
                    url: None,
                    repo_root: None,
                    last_author: None,
                    last_changed_rev: None,
                    operation: None,
                    refs: Vec::new(),
                    remotes: Vec::new(),
                    stashes: Vec::new(),
                    note: Some(err),
                },
            }
        }
        Backend::None => unreachable!(),
    }
}

/// Local metadata only. Run svnversion once per project refresh, never per file.
pub fn svn_local_info(
    path: &Path,
    file: bool,
    runner: &impl CommandRunner,
) -> Result<RepoInfo, String> {
    let cwd = if file {
        path.parent().ok_or("Missing file parent")?
    } else {
        path
    };
    let (Backend::Svn, Some(root)) = detect(cwd) else {
        return Err("Not an SVN working copy".into());
    };
    let target = if file {
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("Invalid file name")?;
        format!("./{name}@")
    } else {
        ".".into()
    };
    let out = runner.run(
        "svn",
        cwd,
        &[
            "info".into(),
            "--xml".into(),
            "--non-interactive".into(),
            "--".into(),
            target,
        ],
    )?;
    if !out.success {
        return Err(first_line(&out.stderr, "No local SVN information"));
    }
    let mut info = parse_svn_info_xml(&out.stdout)?;
    info.working_tree = Some(root);
    Ok(info)
}

pub fn svn_range(path: &Path, runner: &impl CommandRunner) -> Option<String> {
    if detect(path).0 != Backend::Svn {
        return None;
    }
    let out = runner
        .run("svnversion", path, &["-n".into(), ".".into()])
        .ok()?;
    if !out.success {
        return None;
    }
    let raw = out.stdout.trim().trim_end_matches(['M', 'S', 'P']);
    let number = |s: &str| s.parse::<u64>().ok();
    if let Some((low, high)) = raw.split_once(':') {
        Some(format!("r{}–r{}", number(low)?, number(high)?))
    } else {
        Some(format!("r{}", number(raw)?))
    }
}

fn parse_svn_info_xml(xml: &str) -> Result<RepoInfo, String> {
    let doc =
        roxmltree::Document::parse(xml).map_err(|err| format!("invalid svn info XML: {err}"))?;
    let entry = doc
        .descendants()
        .find(|n| n.has_tag_name("entry"))
        .ok_or_else(|| "invalid svn info XML: missing <entry>".to_string())?;
    let revision = entry
        .attribute("revision")
        .and_then(|v| v.parse::<u64>().ok())
        .map(|r| format!("r{r}"));
    let url = entry
        .children()
        .find(|n| n.has_tag_name("url"))
        .and_then(|n| n.text())
        .map(sanitize_url);
    let rel_url = entry
        .children()
        .find(|n| n.has_tag_name("relative-url"))
        .and_then(|n| n.text())
        .map(|s| {
            s.trim_start_matches('^')
                .trim_start_matches('/')
                .to_string()
        })
        .filter(|s| !s.is_empty());
    let repo_root = entry
        .children()
        .find(|n| n.has_tag_name("repository"))
        .and_then(|repo| repo.children().find(|n| n.has_tag_name("root")))
        .and_then(|n| n.text())
        .map(sanitize_url);
    let commit = entry.children().find(|n| n.has_tag_name("commit"));
    let last_changed_rev = commit
        .and_then(|c| c.attribute("revision"))
        .map(|r| format!("r{r}"));
    let last_author = commit
        .and_then(|c| c.children().find(|n| n.has_tag_name("author")))
        .and_then(|n| n.text())
        .map(ToOwned::to_owned);
    let branch = rel_url.or_else(|| {
        url.as_deref()
            .and_then(|u| u.trim_end_matches('/').rsplit('/').next())
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    });
    Ok(RepoInfo {
        backend: Backend::Svn,
        working_tree: None,
        branch,
        upstream: None,
        revision,
        url,
        repo_root,
        last_author,
        last_changed_rev,
        operation: None,
        refs: Vec::new(),
        remotes: Vec::new(),
        stashes: Vec::new(),
        note: None,
    })
}

#[must_use]
pub fn file_diff_with<R: CommandRunner>(
    root: &Path,
    rel_path: &str,
    command_runner: &R,
) -> DiffResult {
    file_diff_with_opts(root, rel_path, false, command_runner)
}

#[must_use]
pub fn file_diff_with_opts<R: CommandRunner>(
    root: &Path,
    rel_path: &str,
    staged: bool,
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
        Backend::Git => {
            let mut a = vec![
                "-c".to_string(),
                "core.quotepath=false".to_string(),
                "diff".to_string(),
            ];
            if staged {
                a.push("--cached".to_string());
            }
            a.push("--".to_string());
            a.push(rel_path.to_string());
            ("git", a)
        }
        Backend::Svn => (
            "svn",
            vec![
                "diff".to_string(),
                "--non-interactive".to_string(),
                "--internal-diff".to_string(),
                rel_path.to_string(),
            ],
        ),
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
    log_page_with_opts(root, offset, limit, None, None, command_runner)
}

#[must_use]
pub fn log_page_with_opts<R: CommandRunner>(
    root: &Path,
    offset: usize,
    limit: usize,
    path: Option<&str>,
    query: Option<&str>,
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
    if let Some(p) = path.filter(|s| !s.trim().is_empty())
        && let Err(err) = validate_rel_path(p)
    {
        return CommitPage {
            backend,
            commits: Vec::new(),
            offset,
            has_more: false,
            note: Some(err),
        };
    }
    let trimmed_query = query.map(str::trim).filter(|s| !s.is_empty());
    let trimmed_path = path.map(str::trim).filter(|s| !s.is_empty());
    match backend {
        Backend::Git => {
            let fetch_count = clamped_limit + 1;
            let mut args = vec![
                "log".to_string(),
                format!("--skip={offset}"),
                format!("--max-count={fetch_count}"),
                "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%s".to_string(),
            ];
            if let Some(q) = trimmed_query {
                args.push("--fixed-strings".to_string());
                args.push("--regexp-ignore-case".to_string());
                args.push(format!("--grep={q}"));
            }
            if let Some(p) = trimmed_path {
                args.push("--follow".to_string());
                args.push("--".to_string());
                args.push(p.to_string());
            }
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
            let fetch_count = if trimmed_query.is_some() {
                offset.saturating_add(500).min(1000)
            } else {
                offset
                    .saturating_add(clamped_limit + 1)
                    .min(i32::MAX as usize)
            };
            let mut args = vec![
                "log".to_string(),
                "--xml".to_string(),
                "--non-interactive".to_string(),
                "-r".to_string(),
                "HEAD:1".to_string(),
                format!("--limit={fetch_count}"),
            ];
            if let Some(p) = trimmed_path {
                args.push("--".into());
                args.push(if p.contains('@') {
                    format!("{p}@")
                } else {
                    p.to_string()
                });
            }
            let page = command_runner
                .run("svn", &working_tree, &args)
                .and_then(|out| {
                    if !out.success {
                        return Err(first_line(&out.stderr, "svn log failed"));
                    }
                    parse_svn_log_filtered(&out.stdout, offset, clamped_limit, trimmed_query)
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

fn validate_revision_token(rev: &str, backend: Backend) -> Result<String, String> {
    let trimmed = rev.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(format!("invalid revision '{rev}'"));
    }
    if backend == Backend::Svn {
        let num = trimmed.strip_prefix('r').unwrap_or(trimmed);
        if num.is_empty() || !num.chars().all(|c| c.is_ascii_digit()) {
            return Err(format!("invalid SVN revision '{rev}'"));
        }
        return Ok(num.to_string());
    }
    Ok(trimmed.to_string())
}

#[must_use]
pub fn commit_detail_with<R: CommandRunner>(
    root: &Path,
    revision: &str,
    command_runner: &R,
) -> CommitDetailResult {
    commit_detail_options(root, revision, command_runner, true)
}

#[must_use]
pub fn commit_detail_options<R: CommandRunner>(
    root: &Path,
    revision: &str,
    command_runner: &R,
    include_patch: bool,
) -> CommitDetailResult {
    let (backend, found) = detect(root);
    let Some(working_tree) = found else {
        return CommitDetailResult {
            backend: Backend::None,
            revision: revision.to_string(),
            author: String::new(),
            email: String::new(),
            time: 0,
            message: String::new(),
            changed_paths: Vec::new(),
            copy_sources: Default::default(),
            patch: String::new(),
            note: Some("not a Git or Subversion working tree".to_string()),
        };
    };
    let clean_rev = match validate_revision_token(revision, backend) {
        Ok(r) => r,
        Err(err) => {
            return CommitDetailResult {
                backend,
                revision: revision.to_string(),
                author: String::new(),
                email: String::new(),
                time: 0,
                message: String::new(),
                changed_paths: Vec::new(),
                copy_sources: Default::default(),
                patch: String::new(),
                note: Some(err),
            };
        }
    };
    match backend {
        Backend::Git => {
            let args = vec![
                "-c".to_string(),
                "core.quotepath=false".to_string(),
                "show".to_string(),
                "--stat".to_string(),
                "--patch".to_string(),
                "--format=%H%x1f%an%x1f%ae%x1f%at%x1f%B%x1e".to_string(),
                clean_rev.clone(),
            ];
            match command_runner.run("git", &working_tree, &args) {
                Ok(out) if out.success => {
                    let (meta_part, patch_part) =
                        out.stdout.split_once('\u{1e}').unwrap_or(("", &out.stdout));
                    let fields: Vec<&str> = meta_part.split(FIELD_SEP).collect();
                    let rev = fields.first().copied().unwrap_or(&clean_rev).to_string();
                    let author = fields.get(1).copied().unwrap_or("").to_string();
                    let email = fields.get(2).copied().unwrap_or("").to_string();
                    let time = fields
                        .get(3)
                        .and_then(|s| s.trim().parse::<i64>().ok())
                        .unwrap_or(0);
                    let message = fields.get(4).copied().unwrap_or("").trim().to_string();
                    CommitDetailResult {
                        backend,
                        revision: rev,
                        author,
                        email,
                        time,
                        message,
                        changed_paths: Vec::new(),
                        copy_sources: Default::default(),
                        patch: patch_part.trim_start_matches('\n').to_string(),
                        note: None,
                    }
                }
                Ok(out) => CommitDetailResult {
                    backend,
                    revision: clean_rev,
                    author: String::new(),
                    email: String::new(),
                    time: 0,
                    message: String::new(),
                    changed_paths: Vec::new(),
                    copy_sources: Default::default(),
                    patch: String::new(),
                    note: Some(first_line(&out.stderr, "git show failed")),
                },
                Err(err) => CommitDetailResult {
                    backend,
                    revision: clean_rev,
                    author: String::new(),
                    email: String::new(),
                    time: 0,
                    message: String::new(),
                    changed_paths: Vec::new(),
                    copy_sources: Default::default(),
                    patch: String::new(),
                    note: Some(err),
                },
            }
        }
        Backend::Svn => {
            let log_args = vec![
                "log".to_string(),
                "--xml".to_string(),
                "-v".to_string(),
                "-r".to_string(),
                clean_rev.clone(),
                "--non-interactive".to_string(),
            ];
            let mut author = String::new();
            let mut time = 0i64;
            let mut message = String::new();
            let mut changed_paths = Vec::new();
            let mut copy_sources = std::collections::BTreeMap::new();
            let mut note = None;

            match command_runner.run("svn", &working_tree, &log_args) {
                Ok(out) if out.success => {
                    if let Ok(doc) = roxmltree::Document::parse(&out.stdout)
                        && let Some(entry) = doc.descendants().find(|n| n.has_tag_name("logentry"))
                    {
                        author = entry
                            .children()
                            .find(|n| n.has_tag_name("author"))
                            .and_then(|n| n.text())
                            .unwrap_or_default()
                            .to_string();
                        if let Some(date_str) = entry
                            .children()
                            .find(|n| n.has_tag_name("date"))
                            .and_then(|n| n.text())
                            && let Ok(dt) = time::OffsetDateTime::parse(
                                date_str,
                                &time::format_description::well_known::Rfc3339,
                            )
                        {
                            time = dt.unix_timestamp();
                        }
                        message = entry
                            .children()
                            .find(|n| n.has_tag_name("msg"))
                            .and_then(|n| n.text())
                            .unwrap_or_default()
                            .trim()
                            .to_string();
                        if let Some(paths_node) = entry.children().find(|n| n.has_tag_name("paths"))
                        {
                            for pnode in paths_node.children().filter(|n| n.has_tag_name("path")) {
                                if pnode.attribute("kind") == Some("dir") {
                                    continue;
                                }
                                let act = pnode.attribute("action").unwrap_or("M");
                                if let Some(txt) = pnode.text() {
                                    if let (Some(source), Some(rev)) = (
                                        pnode.attribute("copyfrom-path"),
                                        pnode.attribute("copyfrom-rev"),
                                    ) {
                                        copy_sources.insert(
                                            txt.to_string(),
                                            (source.to_string(), rev.to_string()),
                                        );
                                    }
                                    changed_paths.push(format!("{act} {txt}"));
                                }
                            }
                        }
                    }
                }
                Ok(out) => note = Some(first_line(&out.stderr, "svn log -v failed")),
                Err(err) => note = Some(err),
            }

            let diff_args = vec![
                "diff".to_string(),
                "-c".to_string(),
                clean_rev.clone(),
                "--non-interactive".to_string(),
                "--internal-diff".to_string(),
            ];
            let patch = if !include_patch {
                String::new()
            } else {
                match command_runner.run("svn", &working_tree, &diff_args) {
                    Ok(out) if out.success => out.stdout,
                    Ok(out) => {
                        if note.is_none() {
                            note = Some(first_line(&out.stderr, "svn diff -c failed"));
                        }
                        String::new()
                    }
                    Err(err) => {
                        if note.is_none() {
                            note = Some(err);
                        }
                        String::new()
                    }
                }
            };

            CommitDetailResult {
                backend,
                revision: format!("r{clean_rev}"),
                author,
                email: String::new(),
                time,
                message,
                changed_paths,
                copy_sources,
                patch,
                note,
            }
        }
        Backend::None => unreachable!(),
    }
}

#[must_use]
pub fn compare_with<R: CommandRunner>(
    root: &Path,
    from_rev: &str,
    to_rev: &str,
    command_runner: &R,
) -> DiffResult {
    let (backend, found) = detect(root);
    let label = format!("{from_rev}..{to_rev}");
    let Some(working_tree) = found else {
        return DiffResult {
            backend: Backend::None,
            path: label,
            patch: String::new(),
            note: Some("not a Git or Subversion working tree".to_string()),
        };
    };
    let (clean_from, clean_to) = match (
        validate_revision_token(from_rev, backend),
        validate_revision_token(to_rev, backend),
    ) {
        (Ok(a), Ok(b)) => (a, b),
        (Err(e), _) | (_, Err(e)) => {
            return DiffResult {
                backend,
                path: label,
                patch: String::new(),
                note: Some(e),
            };
        }
    };
    let (prog, args) = match backend {
        Backend::Git => (
            "git",
            vec![
                "-c".to_string(),
                "core.quotepath=false".to_string(),
                "diff".to_string(),
                "--stat".to_string(),
                "--patch".to_string(),
                clean_from,
                clean_to,
            ],
        ),
        Backend::Svn => (
            "svn",
            vec![
                "diff".to_string(),
                "-r".to_string(),
                format!("{clean_from}:{clean_to}"),
                "--non-interactive".to_string(),
                "--internal-diff".to_string(),
            ],
        ),
        Backend::None => unreachable!(),
    };
    match command_runner.run(prog, &working_tree, &args) {
        Ok(out) if out.success => DiffResult {
            backend,
            path: label,
            patch: out.stdout,
            note: None,
        },
        Ok(out) => DiffResult {
            backend,
            path: label,
            patch: String::new(),
            note: Some(first_line(&out.stderr, "compare diff failed")),
        },
        Err(err) => DiffResult {
            backend,
            path: label,
            patch: String::new(),
            note: Some(err),
        },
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
            let args = vec![
                "blame".to_string(),
                "--non-interactive".to_string(),
                rel_path.to_string(),
            ];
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
        let untracked = x == '?' && y == '?';
        changes.push(Change {
            is_directory: false,
            changelist: None,
            path: path.to_string(),
            kind: ChangeKind::from_git_pair(code),
            staged,
            raw_status: Some(code.trim().to_string()),
            untracked,
            out_of_date: false,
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
        let y = code.chars().nth(1).unwrap_or(' ');
        let staged = x != ' ' && x != '?';
        let untracked = x == '?' && y == '?';
        changes.push(Change {
            is_directory: false,
            changelist: None,
            path: decode_git_quoted_path(path),
            kind: ChangeKind::from_git_pair(code),
            staged,
            raw_status: Some(code.trim().to_string()),
            untracked,
            out_of_date: false,
        });
    }
    (branch, changes)
}

#[must_use]
pub fn parse_svn_status(text: &str) -> Vec<Change> {
    let mut changes = Vec::new();
    for line in text.lines() {
        if line.is_empty()
            || line.starts_with("Status against revision:")
            || line.starts_with("Summary of conflicts:")
            || line.starts_with("---")
            || line.starts_with('>')
        {
            continue;
        }
        let chars: Vec<char> = line.chars().collect();
        let c0 = chars.first().copied().unwrap_or(' ');
        let c1 = chars.get(1).copied().unwrap_or(' ');
        let c6 = chars.get(6).copied().unwrap_or(' ');
        let c8 = chars.get(8).copied().unwrap_or(' ');
        let out_of_date = c8 == '*';
        let has_local_change =
            !matches!(c0, ' ' | '-' | '>') || matches!(c1, 'M' | 'C') || c6 == 'C';
        if !has_local_change && !out_of_date {
            continue;
        }

        // Standard `svn status` has 7 status columns before path; `svn status -u` adds
        // column 8 (`*` or space) + optional working revision digits before the path.
        let rest = if chars.len() > 8 {
            let byte_idx = line
                .char_indices()
                .nth(if out_of_date || chars.get(8).is_some_and(|c| *c == ' ') {
                    9
                } else {
                    7
                })
                .map_or(line.len(), |(i, _)| i);
            let mut slice = line[byte_idx..].trim();
            // In `-u` mode, skip the optional working revision token (`42`, `-`, or `?`)
            // when preceded by the `-u` status column padding.
            if (out_of_date || line[byte_idx..].starts_with(' '))
                && let Some((first_tok, after)) = slice.split_once(char::is_whitespace)
                && !first_tok.is_empty()
                && (first_tok == "-"
                    || first_tok == "?"
                    || first_tok.chars().all(|c| c.is_ascii_digit()))
            {
                let after_trim = after.trim_start();
                if !after_trim.is_empty() {
                    slice = after_trim;
                }
            }
            slice
        } else if chars.len() > 1 {
            line[1..].trim()
        } else {
            ""
        };
        if rest.is_empty() {
            continue;
        }

        let kind = if c0 == 'C' || c1 == 'C' || c6 == 'C' {
            ChangeKind::Conflict
        } else if c0 != ' ' {
            ChangeKind::from_svn_code(c0)
        } else {
            ChangeKind::Modified
        };
        let mut raw = String::new();
        if c0 != ' ' {
            raw.push(c0);
        }
        if c1 != ' ' {
            raw.push(c1);
        }
        if c6 == 'C' && c0 != 'C' && c1 != 'C' {
            raw.push('C');
        }
        if out_of_date {
            raw.push('*');
        }
        changes.push(Change {
            is_directory: false,
            changelist: None,
            path: rest.to_string(),
            kind,
            staged: false,
            raw_status: (!raw.is_empty()).then_some(raw),
            untracked: c0 == '?',
            out_of_date,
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

fn parse_svn_log_filtered(
    text: &str,
    offset: usize,
    limit: usize,
    query: Option<&str>,
) -> Result<Vec<CommitEntry>, String> {
    use time::{OffsetDateTime, format_description::well_known::Rfc3339};

    let doc =
        roxmltree::Document::parse(text).map_err(|err| format!("invalid svn log XML: {err}"))?;
    let root = doc.root_element();
    if !root.has_tag_name("log") {
        return Err("invalid svn log XML: expected <log>".to_string());
    }
    let needle = query.map(str::to_lowercase);
    let mut matched = Vec::new();
    for entry in root.children().filter(|node| node.has_tag_name("logentry")) {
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
        let author = field("author").unwrap_or_default().to_string();
        let full_msg = field("msg").unwrap_or_default();
        let subject = first_line(full_msg, "");
        if let Some(ref q) = needle {
            let hay = format!("{hash} {author} {full_msg}").to_lowercase();
            if !hay.contains(q) {
                continue;
            }
        }
        matched.push(CommitEntry {
            short_hash: hash.clone(),
            hash,
            author,
            email: String::new(),
            time,
            subject,
        });
    }
    Ok(matched.into_iter().skip(offset).take(limit + 1).collect())
}

/// Compact editor response. An all-zero hash denotes a working-tree edit.
#[derive(Debug, Serialize)]
pub struct LineCommit {
    pub line: usize,
    pub short_hash: String,
    pub author: String,
    pub time: i64,
    pub subject: String,
}

/// Git supports bounded line queries. Never fall back to a whole-file annotation
/// (or a remote SVN operation) on an editor hover.
pub fn git_line_history(
    file: &Path,
    line: usize,
    runner: &impl CommandRunner,
) -> Option<Vec<LineCommit>> {
    const WINDOW: usize = 32;
    if line == 0
        || !file.is_absolute()
        || file
            .components()
            .any(|c| c == std::path::Component::ParentDir)
        || !file.symlink_metadata().ok()?.is_file()
    {
        return None;
    }
    let (Backend::Git, Some(root)) = detect(file.parent()?) else {
        return None;
    };
    let path = file.strip_prefix(&root).ok()?.to_str()?;
    validate_rel_path(path).ok()?;
    let first = (line - 1) / WINDOW * WINDOW + 1;
    let out = runner
        .run(
            "git",
            &root,
            &[
                "blame".into(),
                "--line-porcelain".into(),
                "-L".into(),
                format!("{first},+{WINDOW}"),
                "--".into(),
                path.into(),
            ],
        )
        .ok()?;
    if !out.success {
        return None;
    }
    Some(
        git_blame_records(&out.stdout)
            .take(WINDOW)
            .enumerate()
            .map(|(i, r)| LineCommit {
                line: first + i,
                short_hash: r.hash.chars().take(8).collect(),
                author: r.author.chars().take(128).collect(),
                time: r.time,
                subject: r.subject.chars().take(512).collect(),
            })
            .collect(),
    )
}

// --line-porcelain repeats metadata for every line. Keep it borrowed so
// editor queries can discard source text and the panel can discard subjects.
#[derive(Default)]
struct GitBlameRecord<'a> {
    hash: &'a str,
    author: &'a str,
    time: i64,
    subject: &'a str,
    text: &'a str,
}

fn git_blame_records(text: &str) -> impl Iterator<Item = GitBlameRecord<'_>> {
    let mut record = GitBlameRecord::default();
    text.lines().filter_map(move |raw| {
        if let Some(code) = raw.strip_prefix('\t') {
            record.text = code;
            return Some(std::mem::take(&mut record));
        } else if let Some(author) = raw.strip_prefix("author ") {
            record.author = author;
        } else if let Some(ts) = raw.strip_prefix("author-time ") {
            record.time = ts.trim().parse().unwrap_or(0);
        } else if let Some(subject) = raw.strip_prefix("summary ") {
            record.subject = subject;
        } else if let Some((hash, _)) = raw.split_once(' ')
            && matches!(hash.len(), 40 | 64)
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
        {
            record.hash = hash;
        }
        None
    })
}

#[must_use]
pub fn parse_git_blame(text: &str) -> (Vec<BlameLine>, bool) {
    let mut records = git_blame_records(text);
    let lines = records
        .by_ref()
        .take(MAX_BLAME_LINES)
        .enumerate()
        .map(|(idx, record)| BlameLine {
            line: idx + 1,
            hash: record.hash.to_owned(),
            short_hash: record.hash.chars().take(8).collect(),
            author: record.author.to_owned(),
            time: record.time,
            text: record.text.to_owned(),
        })
        .collect();
    (lines, records.next().is_some())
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
        let s = raw.trim_start();
        let rev_end = s.find(char::is_whitespace).unwrap_or(s.len());
        let rev = &s[..rev_end];
        let after_rev = s[rev_end..].trim_start();
        let author_end = after_rev
            .find(char::is_whitespace)
            .unwrap_or(after_rev.len());
        let author = &after_rev[..author_end];
        let rest = &after_rev[author_end..];
        let code = rest.strip_prefix(' ').unwrap_or(rest).to_string();
        let rev_label = if rev == "-" || rev.is_empty() {
            "-".to_string()
        } else {
            format!("r{rev}")
        };
        lines.push(BlameLine {
            line: idx + 1,
            short_hash: rev_label.clone(),
            hash: rev_label,
            author: author.to_string(),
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
    fn editor_history_bounds_git_queries_and_never_runs_svn() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let file = root.join("rtl/top level.sv");
        std::fs::create_dir(root.join("rtl")).unwrap();
        std::fs::write(&file, "test").unwrap();
        let runner = RecordingRunner::new();
        std::fs::create_dir(root.join(".svn")).unwrap();
        assert!(git_line_history(&file, 1, &runner).is_none());
        std::fs::create_dir(root.join(".git")).unwrap();
        assert!(git_line_history(&file, 0, &runner).is_none());
        assert!(git_line_history(&root.join("rtl/../rtl/top level.sv"), 1, &runner).is_none());
        assert!(runner.invocations().is_empty());

        let records = format!(
            "{} 3 20001 1\nauthor 林 A\nauthor-time 123\nsummary 时钟修复\n\tcode\n{} 4 20002 1\nauthor B\nauthor-time 456\nsummary other\n\tmore\n",
            "a".repeat(64),
            "b".repeat(40)
        );
        runner.answer("git", "blame", true, &records, "");
        let lines = git_line_history(&file, 20_002, &runner).unwrap();
        assert_eq!(lines[0].line, 20_001);
        assert_eq!(lines[0].author, "林 A");
        assert_eq!(lines[0].time, 123);
        assert_eq!(lines[0].subject, "时钟修复");
        assert_eq!(lines[1].short_hash, "bbbbbbbb");
        assert_eq!(lines[1].subject, "other");
        let calls = runner.invocations();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].working_tree, root);
        assert_eq!(
            calls[0].args,
            [
                "blame",
                "--line-porcelain",
                "-L",
                "20001,+32",
                "--",
                "rtl/top level.sv"
            ]
        );
        let (panel, truncated) = parse_git_blame(&records);
        assert!(!truncated);
        assert_eq!(panel[0].hash.len(), 64);
        assert_eq!(panel[1].text, "more");
    }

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

        // Regression: `info_with` must parse Git branches & tags via `for-each-ref` `%1f` delimiters.
        let mut tag_req = WriteRequest::new(dir.path(), WriteOp::GitTagCreate);
        tag_req.name = Some("v0.1.0-test".to_string());
        assert!(
            run_write_with(&tag_req, &SystemWriteRunner)
                .expect("create tag")
                .success
        );
        let git_info = info_with(dir.path(), &SystemRunner);
        assert_eq!(git_info.backend, Backend::Git);
        assert_eq!(git_info.branch.as_deref(), Some("feat-branch"));
        assert!(
            git_info
                .refs
                .iter()
                .any(|r| r.kind == RefKind::Branch && r.name == "feat-branch" && r.current),
            "expected active branch 'feat-branch' in refs, got: {:?}",
            git_info.refs
        );
        assert!(
            git_info
                .refs
                .iter()
                .any(|r| r.kind == RefKind::Tag && r.name == "v0.1.0-test"),
            "expected tag 'v0.1.0-test' in refs, got: {:?}",
            git_info.refs
        );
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

            std::fs::create_dir(wc.join("untracked-folder")).unwrap();
            std::fs::write(wc.join("unrelated.sv"), "leave me").unwrap();
            std::fs::write(wc.join("top.sv"), "module changed; endmodule").unwrap();
            assert_eq!(status(&wc).changes.len(), 2);
            add.paths = vec!["unrelated.sv".to_string()];
            assert!(run_write_with(&add, &SystemWriteRunner).unwrap().success);
            ci.paths = vec!["top.sv".to_string()];
            ci.message = Some("single file only".into());
            assert!(run_write_with(&ci, &SystemWriteRunner).unwrap().success);
            let remaining = status(&wc).changes;
            assert_eq!(remaining.len(), 1);
            assert_eq!(remaining[0].path, "unrelated.sv");
            let detail = commit_detail_options(&wc, "2", &SystemRunner, false);
            assert_eq!(detail.changed_paths, ["M /top.sv"]);
            assert!(detail.patch.is_empty());
            std::fs::write(wc.join("top.sv"), "revert me").unwrap();
            rev.paths = vec!["top.sv".into()];
            rev.root = wc.clone();
            assert!(run_write_with(&rev, &SystemWriteRunner).unwrap().success);
            assert_eq!(
                std::fs::read_to_string(wc.join("top.sv")).unwrap(),
                "module changed; endmodule"
            );
        }
    }

    #[test]
    fn svn_info_xml_status_u_blame_padding_and_extended_write_ops() {
        let dir = TempDir::new().expect("tempdir");
        std::fs::create_dir(dir.path().join(".svn")).expect("mkdir .svn");

        // 1. `parse_svn_status` never falsely sets `staged: true`, detects `-u` out-of-date `*`,
        //    property modifications (` M`), conflicts (`C`), and untracked (`?`).
        let status_out = concat!(
            "M       *       42   rtl/alu.sv\n",
            " M              42   rtl/prop_only.sv\n",
            "?                    rtl/untracked.sv\n",
            "A  +            -    rtl/copied.sv\n",
            "C               42   rtl/conflict.sv\n",
            "Status against revision:     45\n",
        );
        let parsed = parse_svn_status(status_out);
        assert_eq!(parsed.len(), 5);
        assert!(parsed.iter().all(|c| !c.staged), "SVN has no staging area");
        assert_eq!(parsed[0].path, "rtl/alu.sv");
        assert_eq!(parsed[0].kind, ChangeKind::Modified);
        assert!(parsed[0].out_of_date);
        assert_eq!(parsed[1].path, "rtl/prop_only.sv");
        assert_eq!(parsed[1].kind, ChangeKind::Modified);
        assert!(!parsed[1].out_of_date);
        assert_eq!(parsed[2].path, "rtl/untracked.sv");
        assert!(parsed[2].untracked);
        assert_eq!(parsed[3].path, "rtl/copied.sv");
        assert_eq!(parsed[3].kind, ChangeKind::Added);
        assert_eq!(parsed[4].path, "rtl/conflict.sv");
        assert_eq!(parsed[4].kind, ChangeKind::Conflict);

        // 2. `parse_svn_blame` handles multi-space padding between revision, author, and code.
        let blame_out = "    42      alice module alu(\n     7   bob_long   input logic clk\n";
        let (blame_lines, truncated) = parse_svn_blame(blame_out);
        assert!(!truncated);
        assert_eq!(blame_lines.len(), 2);
        assert_eq!(blame_lines[0].hash, "r42");
        assert_eq!(blame_lines[0].author, "alice");
        assert_eq!(blame_lines[0].text, "module alu(");
        assert_eq!(blame_lines[1].hash, "r7");
        assert_eq!(blame_lines[1].author, "bob_long");
        assert_eq!(blame_lines[1].text, "  input logic clk");

        // 3. `info_with`, `commit_detail_with`, `compare_with`, and `status_with_remote` on SVN stub.
        let stub = RecordingRunner::new();
        stub.answer(
            "svn",
            "info",
            true,
            concat!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
                "<info><entry kind=\"dir\" path=\".\" revision=\"108\">\n",
                "<url>https://svn.example.com/soc/trunk</url>\n",
                "<relative-url>^/trunk</relative-url>\n",
                "<repository><root>https://svn.example.com/soc</root><uuid>1111-2222</uuid></repository>\n",
                "</entry></info>\n",
            ),
            "",
        );
        stub.answer("svn", "status", true, status_out, "");
        stub.answer(
            "svn",
            "log",
            true,
            concat!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
                "<log><logentry revision=\"108\"><author>alice</author>",
                "<date>2026-12-10T09:00:00Z</date><msg>Fix ALU timing</msg>",
                "<paths><path action=\"M\">/trunk/rtl/alu.sv</path></paths>",
                "</logentry></log>\n",
            ),
            "",
        );
        stub.answer("svn", "diff", true, "Index: rtl/alu.sv\n-old\n+new\n", "");

        let info = info_with(dir.path(), &stub);
        assert_eq!(info.backend, Backend::Svn);
        assert_eq!(info.branch.as_deref(), Some("trunk"));
        assert_eq!(info.revision.as_deref(), Some("r108"));
        assert_eq!(
            info.url.as_deref(),
            Some("https://svn.example.com/soc/trunk")
        );
        assert_eq!(
            info.repo_root.as_deref(),
            Some("https://svn.example.com/soc")
        );

        let st_u = status_with_remote(dir.path(), true, &stub);
        assert_eq!(st_u.changes.len(), 5);
        assert!(st_u.changes[0].out_of_date);

        let detail = commit_detail_with(dir.path(), "r108", &stub);
        assert_eq!(detail.revision, "r108");
        assert_eq!(detail.author, "alice");
        assert_eq!(detail.changed_paths, vec!["M /trunk/rtl/alu.sv"]);
        assert!(detail.patch.contains("+new"));

        let cmp = compare_with(dir.path(), "r100", "r108", &stub);
        assert!(cmp.patch.contains("+new"));

        // 4. Extended SVN write ops: cleanup, resolve, lock, unlock.
        let cleanup_inv = WriteRequest::new(dir.path(), WriteOp::SvnCleanup)
            .invocation()
            .expect("svn cleanup");
        assert_eq!(cleanup_inv.args, vec!["cleanup", "--non-interactive"]);

        let mut resolve_req = WriteRequest::new(dir.path(), WriteOp::SvnResolve);
        resolve_req.paths = vec!["rtl/conflict.sv".to_string()];
        resolve_req.mode = Some("working".to_string());
        let resolve_inv = resolve_req.invocation().expect("svn resolve");
        assert_eq!(
            resolve_inv.args,
            vec![
                "resolve",
                "--non-interactive",
                "--accept=working",
                "rtl/conflict.sv"
            ]
        );

        let mut lock_req = WriteRequest::new(dir.path(), WriteOp::SvnLock);
        lock_req.paths = vec!["rtl/alu.sv".to_string()];
        lock_req.message = Some("editing alu".to_string());
        let lock_inv = lock_req.invocation().expect("svn lock");
        assert_eq!(
            lock_inv.args,
            vec![
                "lock",
                "--non-interactive",
                "-m",
                "editing alu",
                "rtl/alu.sv"
            ]
        );

        let mut unlock_req = WriteRequest::new(dir.path(), WriteOp::SvnUnlock);
        unlock_req.paths = vec!["rtl/alu.sv".to_string()];
        let unlock_inv = unlock_req.invocation().expect("svn unlock");
        assert_eq!(
            unlock_inv.args,
            vec!["unlock", "--non-interactive", "rtl/alu.sv"]
        );
    }
}
