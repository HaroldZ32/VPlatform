//! Linear-time RE2 project search and pre-write verified atomic replace for VPlatform.
//!
//! Distilled from early `VEdit/crates/vd-search` (`#![forbid(unsafe_code)]`, zero GUI/FFI):
//! - Uses Rust `regex` (RE2 linear complexity — immune to catastrophic backtracking).
//! - Deterministic folder walk UNION explicit filelist members (scans each path once).
//! - Skips binary (NUL byte), oversized, and non-UTF-8/unreadable files with observable counters.
//! - Reports exact 1-based UTF-8 byte columns alongside character columns so jumping into
//!   `SourceSpan1Based` (`eda-1based-utf8`) on CJK comment lines has zero offset drift.
//! - Supports `dry_run` preview and pre-write verified atomic replacement preserving Unix modes.
#![forbid(unsafe_code)]

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Instant;
use thiserror::Error;

/// Largest file a tree scan reads by default (8 MiB).
pub const DEFAULT_TREE_MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// Default wall-clock budget for one tree scan (15s).
pub const DEFAULT_TREE_MAX_DURATION_MS: u64 = 15_000;
/// Default maximum hits collected in one scan.
pub const DEFAULT_TREE_MAX_RESULTS: usize = 2000;
/// Maximum preview characters per hit line.
pub const TREE_SNIPPET_CHARS: usize = 400;

/// Directories pruned by default during workspace folder walk (explicit `options.files`
/// members still get scanned even if located outside `root` or inside a pruned dir).
pub const DEFAULT_EXCLUDED_DIRS: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "build",
    "target",
    "node_modules",
    ".cache",
    ".idea",
    ".vscode",
    "CMakeFiles",
    ".ccache",
    ".venv",
    "dist",
];

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SearchError {
    #[error("project root is not a directory: {0}")]
    MissingRoot(PathBuf),
    #[error("project root is not readable: {0}")]
    UnreadableRoot(PathBuf),
    #[error("invalid search query: {0}")]
    InvalidQuery(String),
    #[error("pre-write replace validation mismatch: expected {expected} match(es), found {actual}")]
    ValidationMismatch { expected: usize, actual: usize },
    #[error("atomic replace failed for '{path}': {detail}")]
    ReplaceIo { path: PathBuf, detail: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeOptions {
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub all_matches: bool,
    #[serde(default)]
    pub verilog_only: bool,
    #[serde(default = "default_excluded_dirs")]
    pub excluded_dir_names: Vec<String>,
    #[serde(default)]
    pub files: Vec<PathBuf>,
    #[serde(default = "default_max_results")]
    pub max_results: usize,
    #[serde(default = "default_max_file_bytes")]
    pub max_file_bytes: u64,
    #[serde(default = "default_max_duration_ms")]
    pub max_duration_ms: u64,
}

fn default_excluded_dirs() -> Vec<String> {
    DEFAULT_EXCLUDED_DIRS
        .iter()
        .map(|s| (*s).to_string())
        .collect()
}

fn default_max_results() -> usize {
    DEFAULT_TREE_MAX_RESULTS
}

fn default_max_file_bytes() -> u64 {
    DEFAULT_TREE_MAX_FILE_BYTES
}

fn default_max_duration_ms() -> u64 {
    DEFAULT_TREE_MAX_DURATION_MS
}

impl Default for TreeOptions {
    fn default() -> Self {
        Self {
            case_sensitive: false,
            whole_word: false,
            regex: false,
            extensions: Vec::new(),
            all_matches: false,
            verilog_only: false,
            excluded_dir_names: default_excluded_dirs(),
            files: Vec::new(),
            max_results: DEFAULT_TREE_MAX_RESULTS,
            max_file_bytes: DEFAULT_TREE_MAX_FILE_BYTES,
            max_duration_ms: DEFAULT_TREE_MAX_DURATION_MS,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TreeSummary {
    pub files_scanned: u32,
    pub files_matched: u32,
    pub hit_count: u32,
    pub skipped_binary: u32,
    pub skipped_too_large: u32,
    pub skipped_unreadable: u32,
    pub truncated: bool,
    pub timed_out: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TreeHit {
    /// Absolute path on disk (ready for `SourceSpan1Based.file` / `editor.openSpan`).
    pub path: PathBuf,
    /// Display path relative to `root` when inside `root`, otherwise absolute path.
    pub relative_path: PathBuf,
    /// 1-based line number.
    pub line: u32,
    /// 1-based character column of the match start.
    pub column: u32,
    /// 1-based exclusive character column after match end (`end_column - column == match_length`).
    pub end_column: u32,
    /// Match length in Unicode scalar values.
    pub match_length: u32,
    /// 1-based UTF-8 byte column of the match start (for `SourceSpan1Based`).
    pub byte_start_col: u32,
    /// 1-based inclusive UTF-8 byte column of the match end (for `SourceSpan1Based`).
    pub byte_end_col: u32,
    /// Trimmed & capped preview text of the matched line.
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeOutcome {
    pub hits: Vec<TreeHit>,
    pub summary: TreeSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplaceFilePreview {
    pub path: PathBuf,
    pub relative_path: PathBuf,
    pub match_count: usize,
    pub sample_before: String,
    pub sample_after: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplaceOutcome {
    pub dry_run: bool,
    pub files_modified: usize,
    pub total_replacements: usize,
    pub previews: Vec<ReplaceFilePreview>,
    pub skipped_unreadable: u32,
    pub skipped_binary: u32,
    pub skipped_too_large: u32,
}

struct TreeScanner<'a> {
    root: &'a Path,
    matcher: &'a regex::Regex,
    extensions: &'a [String],
    options: &'a TreeOptions,
    started: Instant,
    hits: Vec<TreeHit>,
    summary: TreeSummary,
    visited: HashSet<PathBuf>,
}

impl TreeScanner<'_> {
    fn stopped(&mut self) -> bool {
        if self.summary.truncated || self.summary.timed_out {
            return true;
        }
        if self.started.elapsed().as_millis() as u64 >= self.options.max_duration_ms {
            self.summary.timed_out = true;
            return true;
        }
        false
    }

    fn walk(&mut self, directory: &Path, depth: usize) {
        if depth > 64 || self.stopped() {
            return;
        }
        let Ok(entries) = std::fs::read_dir(directory) else {
            self.summary.skipped_unreadable += 1;
            return;
        };
        let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
        entries.sort_by_key(|entry| entry.file_name().to_string_lossy().to_lowercase());
        for entry in entries {
            if self.stopped() {
                return;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.') {
                continue;
            }
            let Ok(file_type) = entry.file_type() else {
                self.summary.skipped_unreadable += 1;
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                if self
                    .options
                    .excluded_dir_names
                    .iter()
                    .any(|excluded| excluded == name.as_ref())
                {
                    continue;
                }
                self.walk(&entry.path(), depth + 1);
                continue;
            }
            if file_type.is_file() {
                self.scan_file(&entry.path());
            }
        }
    }

    fn scan_file_set(&mut self) {
        let mut files: Vec<&PathBuf> = self.options.files.iter().collect();
        files.sort();
        for file in files {
            if self.stopped() {
                return;
            }
            let resolved = if file.is_absolute() {
                file.to_path_buf()
            } else {
                self.root.join(file)
            };
            self.scan_file(&resolved);
        }
    }

    fn scan_file(&mut self, path: &Path) {
        if self.stopped() {
            return;
        }
        let canonical_key = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if !self.visited.insert(canonical_key.clone()) {
            return;
        }
        if !self.extensions.is_empty() {
            if !has_extension(path, self.extensions) {
                return;
            }
        } else if self.options.verilog_only && !is_hdl_path(path) {
            return;
        }
        let Ok(metadata) = std::fs::metadata(path) else {
            self.summary.skipped_unreadable += 1;
            return;
        };
        if !metadata.is_file() {
            return;
        }
        if metadata.len() > self.options.max_file_bytes {
            self.summary.skipped_too_large += 1;
            return;
        }
        let Ok(bytes) = std::fs::read(path) else {
            self.summary.skipped_unreadable += 1;
            return;
        };
        if bytes.contains(&0) {
            self.summary.skipped_binary += 1;
            return;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            self.summary.skipped_binary += 1;
            return;
        };
        self.summary.files_scanned += 1;

        let relative = path.strip_prefix(self.root).unwrap_or(path).to_path_buf();
        let mut matched_this_file = false;
        for (index, raw) in text.split('\n').enumerate() {
            if index % 256 == 0 && self.stopped() {
                return;
            }
            if self.summary.truncated {
                return;
            }
            let raw = raw.strip_suffix('\r').unwrap_or(raw);
            if raw.is_empty() {
                continue;
            }
            let mut search_from = 0_usize;
            while let Some(found) = self.matcher.find_at(raw, search_from) {
                if found.start() == found.end() {
                    search_from = next_char_boundary(raw, found.end());
                    if search_from > raw.len() {
                        break;
                    }
                    continue;
                }
                if self.summary.hit_count as usize >= self.options.max_results {
                    self.summary.truncated = true;
                    return;
                }
                let start_char = raw[..found.start()].chars().count();
                let end_char = raw[..found.end()].chars().count();
                let byte_start_col = u32::try_from(found.start() + 1).unwrap_or(u32::MAX);
                let byte_end_col =
                    u32::try_from(found.end().max(found.start() + 1)).unwrap_or(u32::MAX);
                self.hits.push(TreeHit {
                    path: canonical_key.clone(),
                    relative_path: relative.clone(),
                    line: u32::try_from(index + 1).unwrap_or(u32::MAX),
                    column: u32::try_from(start_char + 1).unwrap_or(u32::MAX),
                    end_column: u32::try_from(end_char + 1).unwrap_or(u32::MAX),
                    match_length: u32::try_from(end_char - start_char).unwrap_or(u32::MAX),
                    byte_start_col,
                    byte_end_col,
                    text: snippet_of(raw),
                });
                self.summary.hit_count += 1;
                matched_this_file = true;
                if !self.options.all_matches {
                    break;
                }
                search_from = found.end();
            }
            if self.summary.truncated {
                return;
            }
        }
        if matched_this_file {
            self.summary.files_matched += 1;
        }
    }
}

fn is_hdl_path(path: &Path) -> bool {
    let Some(extension) = path.extension().and_then(|ext| ext.to_str()) else {
        return false;
    };
    matches!(
        extension.to_ascii_lowercase().as_str(),
        "v" | "vh" | "vlg" | "sv" | "svh" | "vhd" | "vhdl"
    )
}

fn has_extension(path: &Path, extensions: &[String]) -> bool {
    let Some(extension) = path.extension().and_then(|ext| ext.to_str()) else {
        return false;
    };
    let extension = extension.to_ascii_lowercase();
    extensions.iter().any(|wanted| wanted == &extension)
}

fn normalise_extensions(extensions: &[String]) -> Vec<String> {
    extensions
        .iter()
        .map(|entry| entry.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect()
}

fn compile_matcher(needle: &str, options: &TreeOptions) -> Result<regex::Regex, SearchError> {
    let mut pattern = if options.regex {
        needle.to_string()
    } else {
        regex::escape(needle)
    };
    if options.whole_word {
        pattern = format!(r"\b(?:{pattern})\b");
    }
    RegexBuilder::new(&pattern)
        .case_insensitive(!options.case_sensitive)
        .build()
        .map_err(|error| SearchError::InvalidQuery(error.to_string()))
}

fn snippet_of(line: &str) -> String {
    let trimmed = line.trim();
    let mut snippet: String = trimmed.chars().take(TREE_SNIPPET_CHARS).collect();
    if trimmed.chars().count() > TREE_SNIPPET_CHARS {
        snippet.push('…');
    }
    snippet
}

fn next_char_boundary(text: &str, at: usize) -> usize {
    text[at..]
        .chars()
        .next()
        .map_or(text.len() + 1, |character| at + character.len_utf8())
}

/// Walks `root` UNION `options.files` deterministically using RE2 linear regex matching.
pub fn search_tree(
    root: &Path,
    needle: &str,
    options: &TreeOptions,
) -> Result<TreeOutcome, SearchError> {
    let started = Instant::now();
    if !root.is_dir() {
        return Err(SearchError::MissingRoot(root.to_path_buf()));
    }
    if std::fs::read_dir(root).is_err() {
        return Err(SearchError::UnreadableRoot(root.to_path_buf()));
    }
    if needle.is_empty() {
        return Ok(TreeOutcome {
            hits: Vec::new(),
            summary: TreeSummary {
                elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                ..TreeSummary::default()
            },
        });
    }
    let matcher = compile_matcher(needle, options)?;
    let extensions = normalise_extensions(&options.extensions);
    let mut scanner = TreeScanner {
        root,
        matcher: &matcher,
        extensions: &extensions,
        options,
        started,
        hits: Vec::new(),
        summary: TreeSummary::default(),
        visited: HashSet::new(),
    };
    scanner.walk(root, 0);
    scanner.scan_file_set();
    scanner.summary.elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    Ok(TreeOutcome {
        hits: scanner.hits,
        summary: scanner.summary,
    })
}

/// Pre-write verified search-and-replace across `root` UNION `options.files`.
///
/// - When `dry_run == true`, returns exact replacement counts & before/after line samples with zero disk writes.
/// - When `expected_total_matches` is supplied and differs from the verified match count, returns
///   `Err(SearchError::ValidationMismatch)` BEFORE mutating any file on disk.
/// - Atomic per-file replacement writes to a sibling temp file (`0o600` initial mode on Unix),
///   preserves original file permissions, and commits via `rename`.
pub fn replace_in_files(
    root: &Path,
    needle: &str,
    replacement: &str,
    options: &TreeOptions,
    dry_run: bool,
    expected_total_matches: Option<usize>,
) -> Result<ReplaceOutcome, SearchError> {
    if !root.is_dir() {
        return Err(SearchError::MissingRoot(root.to_path_buf()));
    }
    if needle.is_empty() {
        return Err(SearchError::InvalidQuery(
            "replace query must not be empty".to_string(),
        ));
    }
    let matcher = compile_matcher(needle, options)?;
    let extensions = normalise_extensions(&options.extensions);

    // Phase 1: discover candidate files deterministically (walk UNION explicit files).
    // Refuse partial replacement if the discovery scan hits max_results or max_duration_ms.
    let mut all_opts = options.clone();
    all_opts.all_matches = false;
    let scan = search_tree(root, needle, &all_opts)?;
    if scan.summary.truncated || scan.summary.timed_out {
        return Err(SearchError::InvalidQuery(
            "replace aborted: candidate scan exceeded max_results or max_duration_ms; narrow scope before replacing"
                .to_string(),
        ));
    }

    let mut unique_paths: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for hit in &scan.hits {
        if seen.insert(hit.path.clone()) {
            unique_paths.push(hit.path.clone());
        }
    }

    // Phase 2: prepare & validate every file's new content in memory BEFORE touching disk.
    let mut planned: Vec<(PathBuf, ReplaceFilePreview, String)> = Vec::new();
    let mut total_replacements = 0usize;
    let mut skipped_unreadable = scan.summary.skipped_unreadable;
    let mut skipped_binary = scan.summary.skipped_binary;
    let mut skipped_too_large = scan.summary.skipped_too_large;

    for path in unique_paths {
        if !extensions.is_empty() && !has_extension(&path, &extensions) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            skipped_unreadable += 1;
            continue;
        };
        if meta.len() > options.max_file_bytes {
            skipped_too_large += 1;
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            skipped_unreadable += 1;
            continue;
        };
        if bytes.contains(&0) {
            skipped_binary += 1;
            continue;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            skipped_binary += 1;
            continue;
        };

        let mut match_count = 0usize;
        let mut sample_before = String::new();
        let mut sample_after = String::new();
        let mut new_text = String::with_capacity(text.len());

        for segment in text.split_inclusive('\n') {
            let (body, ending) = if let Some(b) = segment.strip_suffix("\r\n") {
                (b, "\r\n")
            } else if let Some(b) = segment.strip_suffix('\n') {
                (b, "\n")
            } else {
                (segment, "")
            };

            let (replaced_line, line_matches) =
                replace_non_empty_matches(&matcher, body, replacement, options.regex);
            if line_matches > 0 {
                if sample_before.is_empty() {
                    sample_before = snippet_of(body);
                    sample_after = snippet_of(&replaced_line);
                }
                match_count += line_matches;
                new_text.push_str(&replaced_line);
                new_text.push_str(ending);
            } else {
                new_text.push_str(segment);
            }
        }

        if match_count > 0 {
            total_replacements += match_count;
            let relative_path = path.strip_prefix(root).unwrap_or(&path).to_path_buf();
            planned.push((
                path,
                ReplaceFilePreview {
                    path: PathBuf::new(), // populated below
                    relative_path,
                    match_count,
                    sample_before,
                    sample_after,
                },
                new_text,
            ));
        }
    }

    if let Some(expected) = expected_total_matches
        && expected != total_replacements
    {
        return Err(SearchError::ValidationMismatch {
            expected,
            actual: total_replacements,
        });
    }

    let mut previews = Vec::with_capacity(planned.len());
    let mut files_modified = 0usize;
    for (path, mut preview, new_text) in planned {
        preview.path = path.clone();
        if !dry_run {
            atomic_write_preserving_perms(&path, new_text.as_bytes()).map_err(|err| {
                SearchError::ReplaceIo {
                    path: path.clone(),
                    detail: err.to_string(),
                }
            })?;
            files_modified += 1;
        }
        previews.push(preview);
    }

    Ok(ReplaceOutcome {
        dry_run,
        files_modified,
        total_replacements,
        previews,
        skipped_unreadable,
        skipped_binary,
        skipped_too_large,
    })
}

/// Replaces strictly non-empty regex matches in a single pass so replacement counts and
/// resulting text always stay in exact lockstep (even for patterns like `foo|$`).
fn replace_non_empty_matches(
    matcher: &Regex,
    body: &str,
    replacement: &str,
    expand_regex: bool,
) -> (String, usize) {
    let mut out = String::with_capacity(body.len());
    let mut last_end = 0usize;
    let mut count = 0usize;
    if expand_regex {
        for caps in matcher.captures_iter(body) {
            let Some(m) = caps.get(0) else {
                continue;
            };
            if m.start() == m.end() {
                continue;
            }
            out.push_str(&body[last_end..m.start()]);
            caps.expand(replacement, &mut out);
            last_end = m.end();
            count += 1;
        }
    } else {
        for m in matcher.find_iter(body) {
            if m.start() == m.end() {
                continue;
            }
            out.push_str(&body[last_end..m.start()]);
            out.push_str(replacement);
            last_end = m.end();
            count += 1;
        }
    }
    if count == 0 {
        return (String::new(), 0);
    }
    out.push_str(&body[last_end..]);
    (out, count)
}

fn atomic_write_preserving_perms(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let existing_perms = std::fs::metadata(path).ok().map(|m| m.permissions());
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("search");
    let tmp_path = parent.join(format!(
        ".{file_name}.vp-replace-tmp-{}",
        std::process::id()
    ));

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp_path)?;
        f.write_all(bytes)?;
        f.flush()?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&tmp_path, bytes)?;
    }

    if let Some(perms) = existing_perms
        && let Err(err) = std::fs::set_permissions(&tmp_path, perms)
    {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn search_handles_cjk_byte_and_char_columns_and_union_external_files() {
        let dir = TempDir::new().expect("tempdir");
        let proj = dir.path().join("soc");
        let ext = dir.path().join("ext_ip");
        std::fs::create_dir_all(&proj).expect("mkdir proj");
        std::fs::create_dir_all(&ext).expect("mkdir ext");

        let sv = proj.join("alu.sv");
        // "// 中文注释 wire sig_a;"
        // UTF-8 bytes before sig_a: 3 + 12 + 6 = 21 -> byte_start_col = 22
        // Chars before sig_a: 3 + 4 + 6 = 13 -> column = 14
        std::fs::write(&sv, "// 中文注释 wire sig_a;\nmodule alu; endmodule\n").expect("write sv");
        let ext_sv = ext.join("pll.sv");
        std::fs::write(&ext_sv, "wire sig_a;\n").expect("write ext");
        // Binary file with NUL must be skipped cleanly.
        std::fs::write(proj.join("blob.bin"), b"sig_a\0binary").expect("write bin");

        let opts = TreeOptions {
            files: vec![ext_sv.clone(), sv.clone()], // sv listed twice -> scanned once!
            ..TreeOptions::default()
        };
        let out = search_tree(&proj, "sig_a", &opts).expect("search");
        assert_eq!(out.summary.files_scanned, 2);
        assert_eq!(out.summary.skipped_binary, 1);
        assert_eq!(out.hits.len(), 2);

        let alu_hit = out
            .hits
            .iter()
            .find(|h| h.relative_path == Path::new("alu.sv"))
            .expect("alu hit");
        assert_eq!(alu_hit.line, 1);
        assert_eq!(alu_hit.column, 14);
        assert_eq!(alu_hit.byte_start_col, 22);
        assert_eq!(alu_hit.byte_end_col, 26);
    }

    #[test]
    fn replace_validates_expected_count_and_preserves_unix_mode() {
        let dir = TempDir::new().expect("tempdir");
        let script = dir.path().join("run.sh");
        std::fs::write(&script, "#!/bin/sh\necho old_val\necho old_val\n").expect("write");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o750))
                .expect("chmod");
        }

        // Dry run previews without mutating disk.
        let dry = replace_in_files(
            dir.path(),
            "old_val",
            "new_val",
            &TreeOptions::default(),
            true,
            None,
        )
        .expect("dry run");
        assert_eq!(dry.total_replacements, 2);
        assert_eq!(dry.files_modified, 0);
        assert!(
            std::fs::read_to_string(&script)
                .expect("read")
                .contains("old_val")
        );

        // Mismatched expected count refuses BEFORE touching disk.
        let mismatch = replace_in_files(
            dir.path(),
            "old_val",
            "new_val",
            &TreeOptions::default(),
            false,
            Some(99),
        );
        assert!(matches!(
            mismatch,
            Err(SearchError::ValidationMismatch {
                expected: 99,
                actual: 2
            })
        ));
        assert!(
            std::fs::read_to_string(&script)
                .expect("read")
                .contains("old_val")
        );

        // Verified atomic replace updates content and preserves 0o750 mode.
        let applied = replace_in_files(
            dir.path(),
            "old_val",
            "new_val",
            &TreeOptions::default(),
            false,
            Some(2),
        )
        .expect("apply");
        assert_eq!(applied.files_modified, 1);
        assert_eq!(applied.total_replacements, 2);
        assert_eq!(
            std::fs::read_to_string(&script).expect("read"),
            "#!/bin/sh\necho new_val\necho new_val\n"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&script)
                .expect("stat")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o750);
        }
    }

    #[test]
    fn replace_skips_zero_width_alternatives_consistently_with_count() {
        let dir = TempDir::new().expect("tempdir");
        let sv = dir.path().join("zero_width.sv");
        std::fs::write(&sv, "foo bar\nwire sig_1, sig_2;\n").expect("write");

        let opts = TreeOptions {
            regex: true,
            ..TreeOptions::default()
        };
        let res = replace_in_files(dir.path(), "foo|$", "X", &opts, false, Some(1))
            .expect("replace foo|$");
        assert_eq!(res.total_replacements, 1);
        assert_eq!(res.files_modified, 1);
        assert_eq!(
            std::fs::read_to_string(&sv).expect("read after foo|$"),
            "X bar\nwire sig_1, sig_2;\n",
            "zero-width `$` alternative must NOT be replaced when excluded from match count"
        );

        // Regex capture-group expansion still works in the unified single-pass replacer.
        let cap_res = replace_in_files(
            dir.path(),
            r"(sig)_(\d+)",
            "${1}_v${2}",
            &opts,
            false,
            Some(2),
        )
        .expect("replace captures");
        assert_eq!(cap_res.total_replacements, 2);
        assert_eq!(
            std::fs::read_to_string(&sv).expect("read after capture replace"),
            "X bar\nwire sig_v1, sig_v2;\n"
        );

        // Literal (non-regex) replace must NOT expand `$1` tokens.
        let lit_res = replace_in_files(
            dir.path(),
            "sig_v1",
            "$1_literal",
            &TreeOptions::default(),
            false,
            Some(1),
        )
        .expect("literal replace");
        assert_eq!(lit_res.total_replacements, 1);
        assert_eq!(
            std::fs::read_to_string(&sv).expect("read after literal replace"),
            "X bar\nwire $1_literal, sig_v2;\n"
        );
    }
}
