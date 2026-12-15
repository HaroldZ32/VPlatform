//! Working-copy operations with structured, locale-independent output.
use crate::{Backend, Change, ChangeKind, CommandRunner, detect, first_line, validate_rel_path};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};

pub(crate) fn status_xml(xml: &str) -> Result<Vec<Change>, String> {
    let doc = roxmltree::Document::parse(xml).map_err(|e| format!("Invalid SVN status: {e}"))?;
    let mut changes = Vec::new();
    for entry in doc.descendants().filter(|n| n.has_tag_name("entry")) {
        let Some(path) = entry.attribute("path") else {
            continue;
        };
        let Some(wc) = entry.children().find(|n| n.has_tag_name("wc-status")) else {
            continue;
        };
        let remote = entry.children().find(|n| n.has_tag_name("repos-status"));
        let out_of_date = remote.is_some_and(|n| {
            ["item", "props"]
                .iter()
                .any(|key| !matches!(n.attribute(*key), None | Some("none" | "normal")))
        });
        let item = wc.attribute("item");
        let code = match item {
            _ if wc.attribute("tree-conflicted") == Some("true")
                || wc.attribute("props") == Some("conflicted") =>
            {
                'C'
            }
            Some("modified") => 'M',
            Some("replaced") => 'R',
            Some("added") => 'A',
            Some("deleted") => 'D',
            Some("unversioned") => '?',
            Some("conflicted" | "obstructed") => 'C',
            Some("missing" | "incomplete") => '!',
            _ if wc.attribute("props") == Some("modified") => 'M',
            _ if out_of_date => '*',
            _ => continue,
        };
        changes.push(Change {
            is_directory: false,
            path: path.to_string(),
            kind: ChangeKind::from_svn_code(code),
            staged: false,
            untracked: code == '?',
            raw_status: Some(code.to_string()),
            out_of_date,
            changelist: entry
                .ancestors()
                .find(|n| n.has_tag_name("changelist"))
                .and_then(|n| n.attribute("name"))
                .map(str::to_owned),
        });
    }
    Ok(changes)
}

/// Discover checked-out directories, including externals. Never follow symlinks.
pub fn roots(folder: &Path, deep: bool) -> Vec<PathBuf> {
    let mut result = Vec::new();
    if let (Backend::Svn, Some(root)) = detect(folder) {
        result.push(root);
    }
    let mut queue = VecDeque::from([(folder.to_owned(), 0)]);
    let mut budget = if deep { 20000 } else { 2000 };
    while let Some((dir, depth)) = queue.pop_front() {
        if depth >= if deep { 12 } else { 5 } {
            continue;
        }
        let Ok(entries) = dir.read_dir() else {
            continue;
        };
        for entry in entries.flatten() {
            if budget == 0 || result.len() >= 100 {
                break;
            }
            budget -= 1;
            if matches!(
                entry.file_name().to_str(),
                Some(".git" | ".svn" | "node_modules" | "target")
            ) || !entry.file_type().is_ok_and(|t| t.is_dir())
            {
                continue;
            }
            let path = entry.path();
            if path.join(".svn").is_dir() {
                result.push(path.clone());
            }
            queue.push_back((path, depth + 1));
        }
        if budget == 0 || result.len() >= 100 {
            break;
        }
    }
    result.sort();
    result
}

pub fn patch(root: &Path, paths: &[String], runner: &impl CommandRunner) -> Result<String, String> {
    let (Backend::Svn, Some(wc)) = detect(root) else {
        return Err("Not a working copy".into());
    };
    if paths.is_empty() {
        return Err("Select versioned files".into());
    }
    let mut args = vec![
        "diff".into(),
        "--internal-diff".into(),
        "--depth".into(),
        "empty".into(),
        "--non-interactive".into(),
        "--".into(),
    ];
    for path in paths {
        validate_rel_path(path)?;
        if path.contains("://") || path.starts_with("^/") {
            return Err("Expected local files".into());
        }
        args.push(path.clone());
    }
    let out = runner.run("svn", &wc, &args)?;
    if !out.success {
        return Err(first_line(&out.stderr, "Unable to create SVN patch"));
    }
    if out.stdout.len() > 8 * 1024 * 1024 {
        return Err("Patch exceeds 8 MiB".into());
    }
    Ok(out.stdout)
}

pub fn validate_url(url: &str) -> Result<(), String> {
    if !["https://", "http://", "svn://", "file:///"]
        .iter()
        .any(|s| url.starts_with(s) && url.len() > s.len())
        || url.contains(['@', '?', '#'])
        || url.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("Use a file, HTTPS, HTTP or SVN URL without embedded credentials".into());
    }
    Ok(())
}

pub fn ignore_property(
    root: &Path,
    paths: &[String],
    pattern: Option<&str>,
    runner: &impl CommandRunner,
) -> Result<String, String> {
    let [file] = paths else {
        return Err("Select a single unversioned file".into());
    };
    validate_rel_path(file)?;
    let (Backend::Svn, Some(wc)) = detect(root) else {
        return Err("Not an SVN working copy".into());
    };
    let path = Path::new(file);
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("Invalid file")?;
    let value = pattern.unwrap_or(name);
    if value.trim().is_empty()
        || value.contains('/')
        || value.chars().any(char::is_control)
        || file.contains("://")
        || file.starts_with("^/")
    {
        return Err("Expected one ignore pattern for this directory".into());
    }
    let out = runner.run(
        "svn",
        &wc,
        &[
            "proplist".into(),
            "--xml".into(),
            "-v".into(),
            "--non-interactive".into(),
            "--".into(),
            format!("{}@", parent.display()),
        ],
    )?;
    if !out.success {
        return Err(first_line(&out.stderr, "Cannot read SVN ignore patterns"));
    }
    let doc = roxmltree::Document::parse(&out.stdout).map_err(|e| e.to_string())?;
    let prop = doc
        .descendants()
        .find(|n| n.has_tag_name("property") && n.attribute("name") == Some("svn:ignore"));
    if prop.is_some_and(|n| n.attribute("encoding").is_some()) {
        return Err("Cannot append to a binary property".into());
    }
    let mut current = prop.and_then(|n| n.text()).unwrap_or_default().to_string();
    if !current.lines().any(|line| line == value) {
        if !current.is_empty() && !current.ends_with('\n') {
            current.push('\n');
        }
        current.push_str(value);
        current.push('\n');
    }
    Ok(current)
}

#[derive(serde::Deserialize)]
pub struct BrowseQuery {
    url: String,
    revision: Option<String>,
    path: Option<String>,
    before: Option<u64>,
}

#[derive(serde::Serialize)]
#[serde(untagged)]
pub enum BrowseResult {
    History(Vec<RemoteRevision>),
    Snapshot { text: String },
}

#[derive(serde::Serialize)]
pub struct RemoteRevision {
    revision: u64,
    message: String,
    author: String,
    files: Vec<String>,
}

pub fn browse(
    root: &Path,
    query: BrowseQuery,
    runner: &impl CommandRunner,
) -> Result<BrowseResult, String> {
    validate_url(&query.url)?;
    let read = |sub: &str, args: &[&str]| {
        let mut argv = vec![
            sub.into(),
            "--non-interactive".into(),
            "--no-auth-cache".into(),
        ];
        argv.extend(args.iter().map(|s| s.to_string()));
        let out = runner.run("svn", root, &argv)?;
        if !out.success {
            return Err(first_line(&out.stderr, "Unable to browse SVN repository"));
        }
        if out.stdout.len() > 8 * 1024 * 1024 || out.stdout.contains('\0') {
            return Err("Expected SVN text up to 8 MiB".into());
        }
        Ok(out.stdout)
    };
    if let Some(file) = query.path {
        let rev = crate::validate_revision_token(
            query.revision.as_deref().unwrap_or_default(),
            Backend::Svn,
        )?;
        let info = crate::parse_svn_info_xml(&read("info", &["--xml", "--", &query.url])?)?;
        let mut url = info.repo_root.ok_or("Missing repository root")?;
        validate_url(&url)?;
        validate_rel_path(file.strip_prefix('/').ok_or("Expected a repository path")?)?;
        crate::svn_compare::encode_path(&mut url, &file);
        return Ok(BrowseResult::Snapshot {
            text: read("cat", &["-r", &rev, "--", &format!("{url}@{rev}")])?,
        });
    }
    let start = query
        .before
        .map_or_else(|| "HEAD".into(), |r| r.to_string());
    let xml = read(
        "log",
        &[
            "--xml",
            "-v",
            "--limit=50",
            "-r",
            &format!("{start}:1"),
            "--",
            &query.url,
        ],
    )?;
    let doc = roxmltree::Document::parse(&xml).map_err(|e| e.to_string())?;
    let mut commits = Vec::new();
    for entry in doc.descendants().filter(|n| n.has_tag_name("logentry")) {
        let field = |tag| {
            entry
                .children()
                .find(|n| n.has_tag_name(tag))
                .and_then(|n| n.text())
                .unwrap_or_default()
                .to_string()
        };
        let revision = entry
            .attribute("revision")
            .and_then(|s| s.parse().ok())
            .ok_or("Invalid revision")?;
        let files = entry
            .descendants()
            .filter(|n| {
                n.has_tag_name("path")
                    && n.attribute("kind") != Some("dir")
                    && n.attribute("action") != Some("D")
            })
            .filter_map(|n| n.text().map(str::to_owned))
            .collect();
        commits.push(RemoteRevision {
            revision,
            message: field("msg"),
            author: field("author"),
            files,
        });
    }
    Ok(BrowseResult::History(commits))
}
