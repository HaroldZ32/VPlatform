//! Full text snapshots for SVN. Unified patches omit unchanged lines and are never
//! used as source text, even when one side of a comparison is absent.
use crate::{
    Backend, CommandRunner, detect, first_line, validate_rel_path, validate_revision_token,
};
use roxmltree::Document;
use serde::Serialize;
use std::path::{Component, Path, PathBuf};

// Leave headroom for JSON escaping and framing. Never return a partial document.
const MAX_TEXT: usize = 8 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub title: String,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    pub title: String,
    pub left: Snapshot,
    pub right: Snapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<Snapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub working_text: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ComparisonResult {
    pub files: Vec<String>,
    pub comparison: Option<Comparison>,
}

/// An explicit file comparison does not require a difference between endpoints.
/// A project log names repository paths, while file logs follow the local peg.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileHistory {
    pub repository_path: Option<String>,
    pub copy_from: Option<String>,
}

pub(crate) fn encode_path(url: &mut String, path: &str) {
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~/".contains(&byte) {
            url.push(char::from(byte));
        } else {
            url.push_str(&format!("%{byte:02X}"));
        }
    }
}

struct Svn<'a, R> {
    root: &'a Path,
    runner: &'a R,
}

fn validate_file(name: &str) -> Result<(), String> {
    validate_rel_path(name)?;
    if name.contains("://")
        || name.starts_with("^/")
        || Path::new(name)
            .components()
            .any(|c| !matches!(c, Component::Normal(v) if v != ".svn"))
    {
        return Err("Expected a repository-relative SVN file".into());
    }
    Ok(())
}

fn parse_xml(xml: &str) -> Result<Document<'_>, String> {
    Document::parse(xml).map_err(|e| format!("Invalid SVN metadata: {e}"))
}

fn text_snapshot(title: String, text: String) -> Result<Snapshot, String> {
    if text.contains('\0') {
        return Err("Binary files cannot be compared in the text editor".into());
    }
    Ok(Snapshot { title, text })
}

fn read_local(runner: &impl CommandRunner, path: &Path) -> Result<String, String> {
    let metadata = path
        .symlink_metadata()
        .map_err(|e| format!("Cannot inspect '{}': {e}", path.display()))?;
    if !metadata.is_file() || metadata.len() > MAX_TEXT as u64 {
        return Err(format!(
            "Expected a regular file up to 8 MiB: {}",
            path.display()
        ));
    }
    let bytes =
        std::fs::read(path).map_err(|e| format!("Cannot read '{}': {e}", path.display()))?;
    let text = runner.decode_source(&bytes)?;
    if text.contains('\0') {
        return Err("Binary files cannot be compared in the text editor".into());
    }
    Ok(text)
}

impl<R: CommandRunner> Svn<'_, R> {
    fn run(&self, command: &str, args: &[&str]) -> Result<String, String> {
        let mut argv = vec![command.to_owned(), "--non-interactive".into()];
        argv.extend(args.iter().map(|a| (*a).to_string()));
        let out = self.runner.run("svn", self.root, &argv)?;
        if !out.success {
            return Err(first_line(
                &out.stderr,
                "SVN could not read the requested revision",
            ));
        }
        if out.stdout.len() > MAX_TEXT {
            return Err("SVN comparison exceeds the 8 MiB limit".into());
        }
        Ok(out.stdout)
    }

    fn conflict(&self, name: &str, path: &Path) -> Result<Comparison, String> {
        let xml = self.run("info", &["--xml", "--", &format!("{name}@")])?;
        let doc = parse_xml(&xml)?;
        let conflict = doc
            .descendants()
            .find(|n| n.has_tag_name("conflict") && n.attribute("type") == Some("text"))
            .ok_or("SVN has no text conflict metadata for this file")?;
        let side = |tag: &str, title: &str, version: &str| {
            let file = conflict
                .children()
                .find(|n| n.has_tag_name(tag))
                .and_then(|n| n.text())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    format!("SVN did not supply {tag}. Cannot reconstruct this conflict.")
                })?;
            // SVN reports absolute paths, or paths relative to the working tree.
            let side_path = self.root.join(file);
            if side_path.parent() != path.parent() || side_path == path {
                return Err("Invalid SVN conflict file location".to_string());
            }
            let revision = conflict
                .children()
                .find(|n| n.has_tag_name("version") && n.attribute("side") == Some(version))
                .and_then(|n| n.attribute("revision"));
            let label = revision.map_or_else(|| title.into(), |r| format!("{title} · r{r}"));
            text_snapshot(label, read_local(self.runner, &side_path)?)
        };
        Ok(Comparison {
            title: format!("Merge · {name}"),
            path: Some(path.to_owned()),
            left: side("cur-base-file", "Incoming", "source-right")?,
            right: side("prev-wc-file", "Local", "mine")?,
            base: Some(side("prev-base-file", "Base", "source-left")?),
            working_text: Some(read_local(self.runner, path)?),
        })
    }

    fn working(&self, name: &str) -> Result<Comparison, String> {
        let path = self.root.join(name);
        if path
            .parent()
            .and_then(|dir| dir.canonicalize().ok())
            .as_deref()
            != path.parent()
        {
            return Err("Invalid SVN working file directory".into());
        }
        let target = format!("{name}@");
        let xml = self.run("status", &["--xml", "--depth", "empty", "--", &target])?;
        let doc = parse_xml(&xml)?;
        let status = doc.descendants().find(|n| n.has_tag_name("wc-status"));
        let item = status.and_then(|n| n.attribute("item"));
        if status.is_some_and(|n| {
            n.attribute("tree-conflicted") == Some("true")
                || n.attribute("props") == Some("conflicted")
        }) {
            return Err(
                "Resolve SVN tree or property conflicts separately before merging text".into(),
            );
        }
        if item == Some("conflicted") {
            return self.conflict(name, &path);
        }
        let added = matches!(item, Some("added" | "unversioned"));
        let deleted = matches!(item, Some("deleted" | "missing"));
        let original = if added {
            String::new()
        } else {
            self.run("cat", &["-r", "BASE", "--", &target])?
        };
        let local = if deleted {
            String::new()
        } else {
            read_local(self.runner, &path)?
        };
        Ok(Comparison {
            title: format!("Compare · {name}"),
            path: (!deleted).then_some(path),
            left: text_snapshot(if added { "Not present" } else { "BASE" }.into(), original)?,
            right: text_snapshot(
                if deleted { "Deleted" } else { "Working copy" }.into(),
                local,
            )?,
            base: None,
            working_text: None,
        })
    }

    fn file_history(
        &self,
        name: &str,
        from: &str,
        to: &str,
        file: &FileHistory,
    ) -> Result<ComparisonResult, String> {
        let local = self.root.join(name);
        let target = format!("{name}@");
        let snapshot = |rev: &str, repo_path: Option<&str>| {
            if rev == "EMPTY" {
                return text_snapshot("Not present".into(), String::new());
            }
            if rev == "WORKING" {
                if local
                    .parent()
                    .and_then(|p| p.canonicalize().ok())
                    .as_deref()
                    != local.parent()
                {
                    return Err("Invalid SVN working file directory".into());
                }
                return text_snapshot("Working copy".into(), read_local(self.runner, &local)?);
            }
            let revision = match rev {
                "BASE" | "HEAD" => rev.to_owned(),
                _ => validate_revision_token(rev, Backend::Svn)?,
            };
            let (mut url, mut title) = (target.clone(), revision.clone());
            if revision != "BASE" && revision != "HEAD" {
                title = format!("r{revision}");
                if let Some(path) = repo_path {
                    let rel = path.strip_prefix('/').ok_or("Expected a repository path")?;
                    validate_file(rel)?;
                    url = "^/".to_string();
                    encode_path(&mut url, rel);
                    url.push_str(&format!("@{revision}"));
                    title.push_str(&format!(" · {path}"));
                }
            }
            text_snapshot(title, self.run("cat", &["-r", &revision, "--", &url])?)
        };
        let left = if from == "PREVIOUS" {
            let rev = validate_revision_token(to, Backend::Svn)?;
            let xml = self.run(
                "log",
                &[
                    "--xml",
                    "--limit=2",
                    "-r",
                    &format!("{rev}:1"),
                    "--",
                    &target,
                ],
            )?;
            let doc = parse_xml(&xml)?;
            let mut revisions = doc
                .descendants()
                .filter(|n| n.has_tag_name("logentry"))
                .filter_map(|n| n.attribute("revision"));
            if revisions.next() != Some(&rev) {
                return Err("This file did not change at that revision".into());
            }
            snapshot(revisions.next().unwrap_or("EMPTY"), None)?
        } else {
            snapshot(
                from,
                file.copy_from
                    .as_deref()
                    .or(file.repository_path.as_deref()),
            )?
        };
        let right = snapshot(to, file.repository_path.as_deref())?;
        Ok(ComparisonResult {
            files: vec![name.to_string()],
            comparison: Some(Comparison {
                title: format!("Compare · {name}"),
                left,
                right,
                path: (to == "WORKING").then_some(local),
                base: None,
                working_text: None,
            }),
        })
    }

    fn historical(
        &self,
        from: &str,
        to: &str,
        name: Option<&str>,
    ) -> Result<ComparisonResult, String> {
        let from = validate_revision_token(from, Backend::Svn)?;
        let to = validate_revision_token(to, Backend::Svn)?;
        let xml = self.run(
            "diff",
            &[
                "--summarize",
                "--xml",
                "-r",
                &format!("{from}:{to}"),
                "--",
                ".",
            ],
        )?;
        let doc = parse_xml(&xml)?;
        let mut files = Vec::new();
        let mut selected = None;
        for node in doc
            .descendants()
            .filter(|n| n.has_tag_name("path") && n.attribute("kind") == Some("file"))
        {
            let path = node.text().ok_or("Missing SVN path")?;
            files.push(path.to_owned());
            if name == Some(path) || (name.is_none() && files.len() == 1) {
                selected = Some((path, node.attribute("item")));
            }
        }
        if name.is_none() && files.len() != 1 {
            return Ok(ComparisonResult {
                files,
                comparison: None,
            });
        }
        let (path, action) = selected.ok_or("This file is not in the selected changes")?;
        validate_file(path)?;
        // A deleted file may no longer have a working-copy node. Address it by
        // repository-relative URL, with an explicit peg on the requested side.
        let info = self.run("info", &["--xml", "--", "."])?;
        let info_doc = parse_xml(&info)?;
        // Older SVN clients only include the repository root and absolute URL.
        let relative = info_doc
            .descendants()
            .find(|n| n.has_tag_name("relative-url"))
            .and_then(|n| n.text())
            .and_then(|v| v.strip_prefix("^/"))
            .or_else(|| {
                let value =
                    |tag: &str| info_doc.descendants().find(|n| n.has_tag_name(tag))?.text();
                value("url")?.strip_prefix(value("root")?).and_then(|s| {
                    if s.is_empty() {
                        Some("")
                    } else {
                        s.strip_prefix('/')
                    }
                })
            })
            .ok_or("Missing SVN repository-relative URL")?;
        let mut url = "^/".to_owned();
        if !relative.is_empty() {
            url.push_str(relative.trim_end_matches('/'));
            url.push('/');
        }
        encode_path(&mut url, path);
        let side = |rev: &str, absent: bool| {
            let text = if absent {
                String::new()
            } else {
                self.run("cat", &["-r", rev, "--", &format!("{url}@{rev}")])?
            };
            text_snapshot(format!("r{rev}"), text)
        };
        let comparison = Comparison {
            title: format!("Compare · {path}"),
            left: side(&from, action == Some("added"))?,
            right: side(&to, action == Some("deleted"))?,
            base: None,
            working_text: None,
            path: None,
        };
        Ok(ComparisonResult {
            files,
            comparison: Some(comparison),
        })
    }
}

pub fn compare_with<R: CommandRunner>(
    root: &Path,
    name: Option<&str>,
    from: Option<&str>,
    to: Option<&str>,
    runner: &R,
) -> Result<ComparisonResult, String> {
    compare_options(root, name, from, to, None, runner)
}

pub fn compare_options<R: CommandRunner>(
    root: &Path,
    name: Option<&str>,
    from: Option<&str>,
    to: Option<&str>,
    file: Option<&FileHistory>,
    runner: &R,
) -> Result<ComparisonResult, String> {
    let (Backend::Svn, Some(root)) = detect(root) else {
        return Err("Not an SVN working copy".into());
    };
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let svn = Svn {
        root: &root,
        runner,
    };
    if let Some(name) = name {
        validate_file(name)?;
    }
    let result = if let Some(file) = file {
        let (Some(name), Some(from), Some(to)) = (name, from, to) else {
            return Err("Specify a file and two endpoints".into());
        };
        svn.file_history(name, from, to, file)?
    } else {
        match (name, from, to) {
            (_, Some(from), Some(to)) => svn.historical(from, to, name)?,
            (Some(name), None, None) => ComparisonResult {
                files: vec![name.to_owned()],
                comparison: Some(svn.working(name)?),
            },
            _ => return Err("Specify a working file or two SVN revisions".into()),
        }
    };
    if let Some(c) = &result.comparison
        && c.left.text.len()
            + c.right.text.len()
            + c.base.as_ref().map_or(0, |s| s.text.len())
            + c.working_text.as_ref().map_or(0, String::len)
            > MAX_TEXT
    {
        return Err("Combined SVN comparison exceeds 8 MiB. No data was truncated.".into());
    }
    Ok(result)
}
