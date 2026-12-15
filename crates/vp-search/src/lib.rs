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
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::time::Instant;
use thiserror::Error;

mod replace;
pub use replace::{ReplaceRequest, ReplaceSession};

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
    #[error("replace requires the current preview for this workspace and these search parameters")]
    PreviewRequired,
    #[error("replace preview is stale: {0}; preview again before applying")]
    StalePreview(String),
    #[error("atomic replace failed for '{path}': {detail}")]
    ReplaceIo { path: PathBuf, detail: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
    pub preview_id: Option<String>,
    pub retry_preview_id: Option<String>,
    pub files_modified: usize,
    pub total_replacements: usize,
    pub previews: Vec<ReplaceFilePreview>,
    pub results: Vec<ReplaceFileResult>,
    pub skipped_unreadable: u32,
    pub skipped_binary: u32,
    pub skipped_too_large: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ReplaceFileResult {
    Modified {
        path: PathBuf,
        replacements: usize,
    },
    Unchanged {
        path: PathBuf,
    },
    Failed {
        path: PathBuf,
        error: String,
        retryable: bool,
    },
}

struct TreeScanner<'a> {
    root: &'a Path,
    matcher: &'a regex::Regex,
    extensions: &'a [String],
    options: &'a TreeOptions,
    started: Instant,
    page: Range<usize>,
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
                let hit_index = self.summary.hit_count as usize;
                if hit_index >= self.options.max_results {
                    self.summary.truncated = true;
                    return;
                }
                if self.page.contains(&hit_index) {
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
                }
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

/// Half-open UTF-16 offsets in the editor's unsaved buffer and optional expanded replacement.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct BufferHit(pub usize, pub usize, pub Option<String>);

/// Match in memory using the workspace matcher's Unicode boundaries and capture syntax.
/// Preserve the model's CRLF offsets and skip zero-width hits exactly as Replace does.
pub fn search_buffer(
    text: &str,
    query: &str,
    options: &TreeOptions,
    replacement: Option<&str>,
) -> Result<Vec<BufferHit>, SearchError> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let matcher = compile_matcher(query, options)?;
    let mut hits = Vec::new();
    let mut offset = 0;
    let mut output_size = 0;
    let references = replacement.map_or(0, |template| template.matches('$').count());
    let mut scan = |body: &str, ending_len: usize| -> Result<(), SearchError> {
        let mut last = 0;
        for captures in matcher.captures_iter(body) {
            let matched = captures.get(0).unwrap();
            if matched.is_empty() {
                continue;
            }
            if hits.len() == 100_000 {
                return Err(SearchError::InvalidQuery(
                    "More than 100,000 matches. Narrow your search.".into(),
                ));
            }
            offset += body[last..matched.start()].encode_utf16().count();
            let start = offset;
            offset += matched.as_str().encode_utf16().count();
            last = matched.end();
            let expanded = if let Some(template) = replacement {
                // Keep the JSON response within the transport budget, even with
                // repeated capture references and control characters.
                const MAX_OUTPUT: usize = 8 * 1024 * 1024;
                if template
                    .len()
                    .saturating_add(references.saturating_mul(matched.len()))
                    > MAX_OUTPUT
                {
                    return Err(SearchError::InvalidQuery(
                        "Replacement output too large".into(),
                    ));
                }
                let mut value = String::new();
                captures.expand(template, &mut value);
                output_size += value.len();
                if output_size > MAX_OUTPUT {
                    return Err(SearchError::InvalidQuery(
                        "Replacement output too large".into(),
                    ));
                }
                Some(value)
            } else {
                None
            };
            hits.push(BufferHit(start, offset, expanded));
        }
        offset += body[last..].encode_utf16().count() + ending_len;
        Ok(())
    };
    if query.contains('\n') || (options.regex && query.contains(r"\n")) {
        scan(text, 0)?;
    } else {
        for segment in text.split_inclusive('\n') {
            let body = segment.strip_suffix('\n').unwrap_or(segment);
            let body = body.strip_suffix('\r').unwrap_or(body);
            scan(body, segment.len() - body.len())?;
        }
    }
    Ok(hits)
}

#[test]
fn buffer_search_aligns_with_workspace_regex_and_preserves_crlf_offsets() {
    let opts = TreeOptions {
        regex: true,
        whole_word: true,
        ..Default::default()
    };
    let hits = search_buffer(
        "线💡 out1\r\nOUT2 OUT3_ $out4 out5字",
        r"(?P<sig>out)(\d)|$",
        &opts,
        Some("${sig}_$2$$"),
    )
    .unwrap();
    assert_eq!(
        hits,
        vec![
            BufferHit(4, 8, Some("out_1$".into())),
            BufferHit(10, 14, Some("OUT_2$".into())),
            BufferHit(22, 26, Some("out_4$".into())),
        ]
    );
    assert_eq!(
        search_buffer("a\r\nx\r\ny", "a\r\nx", &TreeOptions::default(), None).unwrap(),
        vec![BufferHit(0, 4, None)]
    );
    assert!(search_buffer("x", "(?", &opts, None).is_err());
    assert!(search_buffer("x", "$", &opts, None).unwrap().is_empty());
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
    search_tree_page(root, needle, options, 0..usize::MAX)
}

/// Runs the same capped scan while retaining hit details for the given zero-based range.
/// `summary.hit_count` includes every hit found by the scan.
pub fn search_tree_page(
    root: &Path,
    needle: &str,
    options: &TreeOptions,
    page: Range<usize>,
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
        page,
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

        for range in [0..1, 1..2, 2..3] {
            let page = search_tree_page(&proj, "sig_a", &opts, range.clone()).expect("page");
            assert_eq!(page.hits, out.hits.get(range).unwrap_or_default());
            assert_eq!(page.summary.hit_count, 2);
            assert_eq!(page.summary.files_scanned, 2);
            assert_eq!(page.summary.skipped_binary, 1);
        }

        let capped = TreeOptions {
            max_results: 1,
            ..opts
        };
        let page = search_tree_page(&proj, "sig_a", &capped, 1..2).expect("capped page");
        assert!(page.hits.is_empty());
        assert!(page.summary.truncated);
        assert_eq!(page.summary.hit_count, 1);
    }

    #[test]
    fn replace_requires_preview_and_preserves_unix_mode() {
        let dir = TempDir::new().expect("tempdir");
        let script = dir.path().join("run.sh");
        std::fs::write(&script, "#!/bin/sh\necho old_val\necho old_val\n").expect("write");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o750))
                .expect("chmod");
        }

        let request = replace_request(dir.path(), "old_val", "new_val", TreeOptions::default());
        let mut session = ReplaceSession::default();
        assert!(matches!(
            session.apply(&request, "missing"),
            Err(SearchError::PreviewRequired)
        ));
        let dry = session.preview(request.clone()).expect("preview");
        let preview_id = dry.preview_id.as_deref().expect("preview ID");
        assert_eq!(dry.files_modified, 0);
        assert_eq!(dry.total_replacements, 2);
        assert_eq!(dry.previews.len(), 1);
        assert!(dry.previews[0].sample_before.contains("old_val"));
        assert!(dry.previews[0].sample_after.contains("new_val"));
        assert!(
            std::fs::read_to_string(&script)
                .expect("read")
                .contains("old_val")
        );
        let applied = session.apply(&request, preview_id).expect("apply");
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
        let res = preview_and_apply(replace_request(dir.path(), "foo|$", "X", opts.clone()));
        assert_eq!(res.total_replacements, 1);
        assert_eq!(res.files_modified, 1);
        assert_eq!(
            std::fs::read_to_string(&sv).expect("read after foo|$"),
            "X bar\nwire sig_1, sig_2;\n",
            "zero-width `$` alternative must NOT be replaced when excluded from match count"
        );

        // Regex capture-group expansion still works in the unified single-pass replacer.
        let cap_res = preview_and_apply(replace_request(
            dir.path(),
            r"(sig)_(\d+)",
            "${1}_v${2}",
            opts,
        ));
        assert_eq!(cap_res.total_replacements, 2);
        assert_eq!(
            std::fs::read_to_string(&sv).expect("read after capture replace"),
            "X bar\nwire sig_v1, sig_v2;\n"
        );

        // Literal (non-regex) replace must NOT expand `$1` tokens.
        let lit_res = preview_and_apply(replace_request(
            dir.path(),
            "sig_v1",
            "$1_literal",
            TreeOptions::default(),
        ));
        assert_eq!(lit_res.total_replacements, 1);
        assert_eq!(
            std::fs::read_to_string(&sv).expect("read after literal replace"),
            "X bar\nwire $1_literal, sig_v2;\n"
        );
    }

    fn replace_request(
        root: &Path,
        query: &str,
        replacement: &str,
        options: TreeOptions,
    ) -> ReplaceRequest {
        ReplaceRequest {
            root: root.canonicalize().expect("canonical root"),
            workspace: Some("workspace-1".to_owned()),
            query: query.to_owned(),
            replacement: replacement.to_owned(),
            options,
        }
    }

    fn preview_and_apply(request: ReplaceRequest) -> ReplaceOutcome {
        let mut session = ReplaceSession::default();
        let preview = session.preview(request.clone()).expect("preview");
        session
            .apply(&request, preview.preview_id.as_deref().expect("preview ID"))
            .expect("apply")
    }

    #[test]
    fn replace_refuses_same_count_when_match_moves_or_file_changes() {
        let dir = TempDir::new().expect("tempdir");
        let first = dir.path().join("first.sv");
        let second = dir.path().join("second.sv");
        std::fs::write(&first, "old value\n").expect("write");
        std::fs::write(&second, "other value\n").expect("write");
        let request = replace_request(dir.path(), "old", "new", TreeOptions::default());
        let mut session = ReplaceSession::default();
        let preview = session.preview(request.clone()).expect("preview");
        let id = preview.preview_id.as_deref().expect("preview ID");
        let wrong_workspace = ReplaceRequest {
            workspace: Some("workspace-2".into()),
            ..request.clone()
        };
        assert!(matches!(
            session.apply(&wrong_workspace, id),
            Err(SearchError::PreviewRequired)
        ));
        let wrong_replacement = ReplaceRequest {
            replacement: "different".into(),
            ..request.clone()
        };
        assert!(matches!(
            session.apply(&wrong_replacement, id),
            Err(SearchError::PreviewRequired)
        ));
        std::fs::write(&first, "old edited\n").expect("write");
        assert!(matches!(
            session.apply(&request, id),
            Err(SearchError::StalePreview(_))
        ));
        std::fs::write(&first, "other value\n").expect("write");
        std::fs::write(&second, "old value\n").expect("write");
        assert!(matches!(
            session.apply(&request, id),
            Err(SearchError::StalePreview(_))
        ));
        assert_eq!(
            std::fs::read_to_string(second).expect("read"),
            "old value\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn replace_reports_partial_results_and_retries_only_failed_targets() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new().expect("tempdir");
        let first = dir.path().join("first.sv");
        let second = dir.path().join("second.sv");
        std::fs::write(&first, "old\n").expect("write");
        std::fs::write(&second, "old\n").expect("write");
        std::fs::set_permissions(&second, std::fs::Permissions::from_mode(0o444))
            .expect("make read-only");
        let request = replace_request(dir.path(), "old", "old_again", TreeOptions::default());
        let mut session = ReplaceSession::default();
        let preview = session.preview(request.clone()).expect("preview");
        let id = preview.preview_id.as_deref().expect("preview ID");
        let applied = session.apply(&request, id).expect("partial results");
        assert_eq!(applied.files_modified, 1);
        assert!(matches!(
            &applied.results[..],
            [
                ReplaceFileResult::Modified { .. },
                ReplaceFileResult::Failed {
                    retryable: true,
                    ..
                }
            ]
        ));
        assert_eq!(std::fs::read_to_string(&second).expect("read"), "old\n");
        assert!(matches!(
            session.apply(&request, id),
            Err(SearchError::PreviewRequired)
        ));
        std::fs::set_permissions(&second, std::fs::Permissions::from_mode(0o644))
            .expect("enable write");
        let retry = session
            .apply(
                &request,
                applied.retry_preview_id.as_deref().expect("retry ID"),
            )
            .expect("retry");
        assert_eq!(retry.files_modified, 1);
        assert!(retry.retry_preview_id.is_none());
        assert_eq!(
            std::fs::read_to_string(&first).expect("read"),
            "old_again\n"
        );
        assert_eq!(
            std::fs::read_to_string(&second).expect("read"),
            "old_again\n"
        );
        assert_eq!(std::fs::read_dir(dir.path()).expect("list").count(), 2);
    }
}
