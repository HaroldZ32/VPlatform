use super::{
    ReplaceFilePreview, ReplaceFileResult, ReplaceOutcome, SearchError, TreeOptions, TreeSummary,
    compile_matcher, replace_non_empty_matches, search_tree, snippet_of,
};
use std::fs::{self, Metadata};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;
use tempfile::{NamedTempFile, TempPath};

const MAX_PLAN_BYTES: usize = 64 * 1024 * 1024;
static NEXT_PREVIEW_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, PartialEq, Eq)]
pub struct ReplaceRequest {
    pub root: PathBuf,
    pub workspace: Option<String>,
    pub query: String,
    pub replacement: String,
    pub options: TreeOptions,
}

#[derive(Default)]
pub struct ReplaceSession {
    pending: Option<Plan>,
}

struct Plan {
    id: String,
    request: ReplaceRequest,
    files: Vec<PlannedFile>,
    summary: TreeSummary,
    is_retry: bool,
}

struct PlannedFile {
    preview: ReplaceFilePreview,
    revision: FileRevision,
    original: Vec<u8>,
    replacement: String,
}

#[derive(PartialEq, Eq)]
struct FileRevision {
    modified: SystemTime,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl FileRevision {
    fn read(metadata: &Metadata) -> io::Result<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            modified: metadata.modified()?,
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
        })
    }
}

impl ReplaceSession {
    pub fn preview(&mut self, request: ReplaceRequest) -> Result<ReplaceOutcome, SearchError> {
        self.pending = None;
        let (paths, summary) = candidates(&request)?;
        let matcher = compile_matcher(&request.query, &request.options)?;
        let mut files = Vec::new();
        let mut plan_bytes = 0usize;
        for path in paths {
            let (original, revision, _) = read_source(&path, request.options.max_file_bytes)
                .map_err(|error| stale(&path, &error))?;
            let text = std::str::from_utf8(&original).map_err(|error| stale(&path, &error))?;
            let (replacement, sample_before, sample_after, match_count) =
                replace_text(text, &matcher, &request)?;
            if match_count == 0 {
                return Err(SearchError::StalePreview(path.display().to_string()));
            }
            plan_bytes = plan_bytes
                .saturating_add(original.len())
                .saturating_add(replacement.len());
            if plan_bytes > MAX_PLAN_BYTES {
                return Err(SearchError::InvalidQuery(
                    "replace preview is too large; narrow the search scope".into(),
                ));
            }
            let relative_path = path
                .strip_prefix(&request.root)
                .unwrap_or(&path)
                .to_path_buf();
            files.push(PlannedFile {
                preview: ReplaceFilePreview {
                    path,
                    relative_path,
                    match_count,
                    sample_before,
                    sample_after,
                },
                revision,
                original,
                replacement,
            });
        }
        let plan = Plan {
            id: next_id(),
            request,
            files,
            summary,
            is_retry: false,
        };
        let report = plan.report(true);
        self.pending = Some(plan);
        Ok(report)
    }

    pub fn apply(
        &mut self,
        request: &ReplaceRequest,
        preview_id: &str,
    ) -> Result<ReplaceOutcome, SearchError> {
        let plan = self
            .pending
            .as_ref()
            .filter(|plan| plan.id == preview_id && &plan.request == request)
            .ok_or(SearchError::PreviewRequired)?;
        if !plan.is_retry {
            let (paths, _) = candidates(request)?;
            if paths
                .iter()
                .ne(plan.files.iter().map(|item| &item.preview.path))
            {
                return Err(SearchError::StalePreview("matched files changed".into()));
            }
        }
        // Preflight all targets before any rename. An invalid snapshot blocks the entire write.
        let preflight = plan
            .files
            .iter()
            .map(|file| file.check(request.options.max_file_bytes))
            .collect::<Result<Vec<_>, _>>()?;
        let prepared = plan
            .files
            .iter()
            .zip(preflight)
            .map(|(file, metadata)| file.prepare(&metadata))
            .collect::<Vec<_>>();
        let mut plan = self.pending.take().ok_or(SearchError::PreviewRequired)?;
        let mut report = plan.report(false);
        report.total_replacements = 0;
        let mut retry = Vec::new();
        for (file, staged) in plan.files.drain(..).zip(prepared) {
            let path = &file.preview.path;
            let committed = staged.and_then(|temp| {
                if let Some(temp) = temp {
                    file.commit(temp, request.options.max_file_bytes)?;
                    return Ok(true);
                }
                Ok(false)
            });
            let result = match committed {
                Ok(true) => {
                    report.files_modified += 1;
                    report.total_replacements += file.preview.match_count;
                    ReplaceFileResult::Modified {
                        path: path.clone(),
                        replacements: file.preview.match_count,
                    }
                }
                Ok(false) => ReplaceFileResult::Unchanged { path: path.clone() },
                Err(error) => ReplaceFileResult::Failed {
                    path: path.clone(),
                    retryable: matches!(&error, SearchError::ReplaceIo { .. }),
                    error: error.to_string(),
                },
            };
            if matches!(
                &result,
                ReplaceFileResult::Failed {
                    retryable: true,
                    ..
                }
            ) {
                retry.push(file);
            }
            report.results.push(result);
        }
        if !retry.is_empty() {
            plan.id = next_id();
            plan.files = retry;
            plan.is_retry = true;
            report.retry_preview_id = Some(plan.id.clone());
            self.pending = Some(plan);
        }
        Ok(report)
    }
}

impl Plan {
    fn report(&self, dry_run: bool) -> ReplaceOutcome {
        ReplaceOutcome {
            dry_run,
            preview_id: dry_run.then(|| self.id.clone()),
            retry_preview_id: None,
            files_modified: 0,
            total_replacements: self.files.iter().map(|file| file.preview.match_count).sum(),
            previews: self.files.iter().map(|file| file.preview.clone()).collect(),
            results: Vec::new(),
            skipped_unreadable: self.summary.skipped_unreadable,
            skipped_binary: self.summary.skipped_binary,
            skipped_too_large: self.summary.skipped_too_large,
        }
    }
}

impl PlannedFile {
    fn check(&self, max_bytes: u64) -> Result<Metadata, SearchError> {
        let path = &self.preview.path;
        let (bytes, revision, metadata) =
            read_source(path, max_bytes).map_err(|error| stale(path, &error))?;
        if bytes != self.original || revision != self.revision {
            return Err(SearchError::StalePreview(path.display().to_string()));
        }
        Ok(metadata)
    }

    fn prepare(&self, metadata: &Metadata) -> Result<Option<TempPath>, SearchError> {
        if self.original == self.replacement.as_bytes() {
            return Ok(None);
        }
        let parent = self.preview.path.parent().unwrap_or_else(|| Path::new("."));
        let io_error = |error| self.io_error(error);
        let permissions = writable_permissions(metadata).map_err(io_error)?;
        let mut temp = NamedTempFile::with_prefix_in(".vp-replace-", parent).map_err(io_error)?;
        temp.write_all(self.replacement.as_bytes())
            .map_err(io_error)?;
        temp.as_file()
            .set_permissions(permissions)
            .map_err(io_error)?;
        temp.as_file().sync_all().map_err(io_error)?;
        Ok(Some(temp.into_temp_path()))
    }

    fn commit(&self, temp: TempPath, max_bytes: u64) -> Result<(), SearchError> {
        let current = self.check(max_bytes)?;
        let permissions = writable_permissions(&current).map_err(|error| self.io_error(error))?;
        fs::set_permissions(&temp, permissions).map_err(|error| self.io_error(error))?;
        temp.persist(&self.preview.path)
            .map_err(|error| self.io_error(error.error))
    }

    fn io_error(&self, error: io::Error) -> SearchError {
        SearchError::ReplaceIo {
            path: self.preview.path.clone(),
            detail: error.to_string(),
        }
    }
}

fn writable_permissions(metadata: &Metadata) -> io::Result<fs::Permissions> {
    let permissions = metadata.permissions();
    if permissions.readonly() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "file is read-only",
        ));
    }
    Ok(permissions)
}

fn next_id() -> String {
    NEXT_PREVIEW_ID.fetch_add(1, Ordering::Relaxed).to_string()
}

fn stale(path: &Path, error: &dyn std::fmt::Display) -> SearchError {
    SearchError::StalePreview(format!("'{}': {error}", path.display()))
}

fn candidates(request: &ReplaceRequest) -> Result<(Vec<PathBuf>, TreeSummary), SearchError> {
    if request.query.is_empty() {
        return Err(SearchError::InvalidQuery(
            "replace query must not be empty".into(),
        ));
    }
    let options = TreeOptions {
        all_matches: false,
        ..request.options.clone()
    };
    let scan = search_tree(&request.root, &request.query, &options)?;
    if scan.summary.truncated || scan.summary.timed_out {
        return Err(SearchError::InvalidQuery(
            "replace scan exceeded its limit; narrow the search scope".into(),
        ));
    }
    let mut paths: Vec<_> = scan.hits.into_iter().map(|hit| hit.path).collect();
    paths.sort_unstable();
    paths.dedup();
    Ok((paths, scan.summary))
}

fn read_source(path: &Path, max_bytes: u64) -> io::Result<(Vec<u8>, FileRevision, Metadata)> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file() || metadata.len() > max_bytes || path.canonicalize()? != path {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file identity or size changed",
        ));
    }
    let revision = FileRevision::read(&metadata)?;
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes
        || bytes.contains(&0)
        || revision != FileRevision::read(&fs::symlink_metadata(path)?)?
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file changed while reading",
        ));
    }
    Ok((bytes, revision, metadata))
}

fn replace_text(
    text: &str,
    matcher: &regex::Regex,
    request: &ReplaceRequest,
) -> Result<(String, String, String, usize), SearchError> {
    let mut output = String::with_capacity(text.len());
    let mut sample_before = String::new();
    let mut sample_after = String::new();
    let mut matches = 0;
    for segment in text.split_inclusive('\n') {
        let body = segment.strip_suffix('\n').unwrap_or(segment);
        let body = body.strip_suffix('\r').unwrap_or(body);
        let ending = &segment[body.len()..];
        let (replaced, line_matches) =
            replace_non_empty_matches(matcher, body, &request.replacement, request.options.regex);
        if line_matches == 0 {
            output.push_str(segment);
        } else {
            if matches == 0 {
                let start = matcher
                    .find_iter(body)
                    .find(|item| item.start() != item.end())
                    .and_then(|item| body[..item.start()].char_indices().rev().nth(79))
                    .map_or(0, |(offset, _)| offset);
                let leading = if start == 0 { "" } else { "…" };
                sample_before = format!("{leading}{}", snippet_of(&body[start..]));
                sample_after = format!("{leading}{}", snippet_of(&replaced[start..]));
            }
            output.push_str(&replaced);
            output.push_str(ending);
            matches += line_matches;
        }
        if output.len() > MAX_PLAN_BYTES {
            return Err(SearchError::InvalidQuery(
                "replacement output is too large".into(),
            ));
        }
    }
    Ok((output, sample_before, sample_after, matches))
}
