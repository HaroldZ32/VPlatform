//! Industrial `.f` / `-F` filelist preprocessor and parser.
//!
//! Distilled from early VEdit `vd-config/src/filelist.rs` and upgraded for VPlatform Contract 1:
//! - Strict distinction between **`-f <file>`** (relative paths resolve against the top-level
//!   base directory `top_base`) and **`-F <file>`** (relative paths resolve against the directory
//!   of the containing `.f` file), matching VCS / Verilator / Xcelium conventions.
//! - Variable expansion: `$NAME`, `${NAME}`, `$(NAME)`, `$$` (literal `$`), and leading `~/`
//!   (from `HOME`), with precedence `project > imported > env` and shell literal-`$` semantics
//!   (e.g., `out_dollar$.sv` stays a legal path).
//! - Unresolved variable names are batch-collected in `missing_variables` and reported as
//!   `var.undefined` (`file:line`), never silently dropped.
//! - Cycle detection (`include.cycle`) naming the full loop chain and 16-level nesting depth
//!   guard (`include.max_depth`).

use crate::env::{VariableLayer, Variables};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

mod library;

/// Maximum nesting depth for `-f` / `-F` recursion.
pub const MAX_INCLUDE_DEPTH: u32 = 16;

/// Machine-readable diagnostic codes aligned 1:1 with `@vplatform/contracts` `FilelistDiagnostic['code']`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FilelistDiagnosticCode {
    #[serde(rename = "var.undefined")]
    VarUndefined,
    #[serde(rename = "var.syntax")]
    VarSyntax,
    #[serde(rename = "path.missing")]
    PathMissing,
    #[serde(rename = "include.cycle")]
    IncludeCycle,
    #[serde(rename = "include.max_depth")]
    IncludeMaxDepth,
    #[serde(rename = "directive.unknown")]
    DirectiveUnknown,
}

/// Actionable `file:line` diagnostic emitted while parsing a `.f` / `-F` filelist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilelistDiagnostic {
    pub file: String,
    pub line: u32,
    pub code: FilelistDiagnosticCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_var_name: Option<String>,
}

/// Resolved result of parsing one or more top-level `.f` filelists.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedFilelists {
    pub filelists: Vec<PathBuf>,
    /// All configured and nested `-f`/`-F` filelist paths referenced during parsing (including missing ones).
    pub referenced_filelists: Vec<PathBuf>,
    pub source_files: Vec<PathBuf>,
    pub include_dirs: Vec<PathBuf>,
    pub defines: Vec<String>,
    pub lib_dirs: Vec<PathBuf>,
    pub library_source_files: Vec<PathBuf>,
    pub missing_variables: Vec<String>,
    pub referenced_variables: BTreeMap<String, VariableLayer>,
    pub diagnostics: Vec<FilelistDiagnostic>,
    pub skipped_lines: usize,
}

/// Parses a list of top-level `.f` filelists using `top_base` for `-f` relative resolution
/// and each file's own parent directory for `-F` relative resolution.
#[must_use]
pub fn parse_filelists(
    filelists: &[PathBuf],
    top_base: &Path,
    variables: &Variables,
) -> ParsedFilelists {
    parse_with_libraries(filelists, top_base, variables, &[])
}

pub(crate) fn parse_with_libraries(
    filelists: &[PathBuf],
    top_base: &Path,
    variables: &Variables,
    libraries: &[PathBuf],
) -> ParsedFilelists {
    let mut parser = Parser::new(normalize_path(top_base), variables);
    for fl in filelists {
        let abs_fl = resolve_against(&parser.top_base, &fl.to_string_lossy());
        if parser.referenced_fl_seen.insert(abs_fl.clone()) {
            parser.referenced_filelists.push(abs_fl.clone());
        }
        if !abs_fl.is_file() {
            parser.diagnostics.push(FilelistDiagnostic {
                file: abs_fl.to_string_lossy().into_owned(),
                line: 1,
                code: FilelistDiagnosticCode::PathMissing,
                message: format!("filelist does not exist: {}", abs_fl.display()),
                missing_var_name: None,
            });
            continue;
        }
        if parser.filelists_seen.insert(abs_fl.clone()) {
            parser.filelists.push(abs_fl.clone());
        }
        let initial_base = parser.top_base.clone();
        parser.visit(&abs_fl, &initial_base, 0);
    }
    let named: Vec<_> = libraries
        .iter()
        .filter(|p| parser.source_seen.insert((*p).clone()))
        .cloned()
        .collect();
    let mut result = parser.finish();
    result.library_source_files.splice(..0, named);
    result
}

/// Normalizes a path lexically (resolving `.` and `..` without touching the filesystem).
#[must_use]
pub fn normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        out
    }
}

/// Resolves `raw` against `base` and applies lexical normalization.
#[must_use]
pub fn resolve_against(base: &Path, raw: &str) -> PathBuf {
    let trimmed = unquote(raw.trim());
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        normalize_path(candidate)
    } else {
        normalize_path(&base.join(candidate))
    }
}

fn unquote(s: &str) -> &str {
    if s.len() >= 2
        && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')))
    {
        &s[1..s.len() - 1]
    } else {
        s
    }
}

struct Parser<'a> {
    top_base: PathBuf,
    variables: &'a Variables,
    filelists: Vec<PathBuf>,
    filelists_seen: BTreeSet<PathBuf>,
    referenced_filelists: Vec<PathBuf>,
    referenced_fl_seen: BTreeSet<PathBuf>,
    source_files: Vec<PathBuf>,
    source_seen: BTreeSet<PathBuf>,
    include_dirs: Vec<PathBuf>,
    include_seen: BTreeSet<PathBuf>,
    defines: Vec<String>,
    define_seen: BTreeSet<String>,
    lib_dirs: Vec<PathBuf>,
    lib_dir_seen: BTreeSet<PathBuf>,
    library_extensions: Vec<String>,
    missing: BTreeSet<String>,
    referenced: BTreeMap<String, VariableLayer>,
    diagnostics: Vec<FilelistDiagnostic>,
    visiting: Vec<(PathBuf, PathBuf)>,
    skipped_lines: usize,
}

impl<'a> Parser<'a> {
    fn new(top_base: PathBuf, variables: &'a Variables) -> Self {
        Self {
            top_base,
            variables,
            filelists: Vec::new(),
            filelists_seen: BTreeSet::new(),
            referenced_filelists: Vec::new(),
            referenced_fl_seen: BTreeSet::new(),
            source_files: Vec::new(),
            source_seen: BTreeSet::new(),
            include_dirs: Vec::new(),
            include_seen: BTreeSet::new(),
            defines: Vec::new(),
            define_seen: BTreeSet::new(),
            lib_dirs: Vec::new(),
            lib_dir_seen: BTreeSet::new(),
            library_extensions: Vec::new(),
            missing: BTreeSet::new(),
            referenced: BTreeMap::new(),
            diagnostics: Vec::new(),
            visiting: Vec::new(),
            skipped_lines: 0,
        }
    }

    fn finish(mut self) -> ParsedFilelists {
        if self.library_extensions.is_empty() {
            self.library_extensions
                .extend([".v".to_string(), ".sv".to_string()]);
        }
        let library_source_files = library::resolve_library_sources(
            &self.lib_dirs,
            &self.library_extensions,
            &self.source_seen,
        );
        ParsedFilelists {
            filelists: self.filelists,
            referenced_filelists: self.referenced_filelists,
            source_files: self.source_files,
            include_dirs: self.include_dirs,
            defines: self.defines,
            lib_dirs: self.lib_dirs,
            library_source_files,
            missing_variables: self.missing.into_iter().collect(),
            referenced_variables: self.referenced,
            diagnostics: self.diagnostics,
            skipped_lines: self.skipped_lines,
        }
    }

    fn visit(&mut self, file: &Path, active_base: &Path, depth: u32) {
        if depth > MAX_INCLUDE_DEPTH {
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: 1,
                code: FilelistDiagnosticCode::IncludeMaxDepth,
                message: format!(
                    "nested filelist recursion deeper than {MAX_INCLUDE_DEPTH}; skipped `{}`",
                    file.display()
                ),
                missing_var_name: None,
            });
            self.skipped_lines += 1;
            return;
        }
        let canonical = std::fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
        if self.visiting.iter().any(|(known, _)| known == &canonical) {
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: 1,
                code: FilelistDiagnosticCode::IncludeCycle,
                message: format!("nested filelist cycle at `{}`", file.display()),
                missing_var_name: None,
            });
            self.skipped_lines += 1;
            return;
        }

        let text = match std::fs::read_to_string(file) {
            Ok(t) => t,
            Err(err) => {
                self.diagnostics.push(FilelistDiagnostic {
                    file: file.to_string_lossy().into_owned(),
                    line: 1,
                    code: FilelistDiagnosticCode::PathMissing,
                    message: format!("failed to read filelist `{}`: {err}", file.display()),
                    missing_var_name: None,
                });
                self.skipped_lines += 1;
                return;
            }
        };

        self.visiting.push((canonical, file.to_path_buf()));
        let mut in_block_comment = false;
        for (idx, raw_line) in text.lines().enumerate() {
            let line_no = (idx + 1) as u32;
            let stripped = strip_comments(raw_line, &mut in_block_comment);
            let trimmed = stripped.trim();
            if trimmed.is_empty() {
                continue;
            }
            for item in filelist_items(trimmed) {
                self.consume_line(file, active_base, item, line_no, depth);
            }
        }
        self.visiting.pop();
    }

    fn consume_line(
        &mut self,
        file: &Path,
        active_base: &Path,
        line_text: &str,
        line_no: u32,
        depth: u32,
    ) {
        let expanded = expand_line(line_text, self.variables);
        if let Some(reason) = expanded.invalid {
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: line_no,
                code: FilelistDiagnosticCode::VarSyntax,
                message: format!("invalid variable expansion ({reason}); line skipped"),
                missing_var_name: None,
            });
            self.skipped_lines += 1;
            return;
        }
        for (name, layer) in expanded.referenced {
            self.referenced.insert(name, layer);
        }
        if !expanded.missing.is_empty() {
            for name in expanded.missing {
                self.missing.insert(name.clone());
                self.diagnostics.push(FilelistDiagnostic {
                    file: file.to_string_lossy().into_owned(),
                    line: line_no,
                    code: FilelistDiagnosticCode::VarUndefined,
                    message: format!(
                        "unresolved variable `${name}` (set it in project variables or environment); line skipped"
                    ),
                    missing_var_name: Some(name),
                });
            }
            self.skipped_lines += 1;
            return;
        }

        let text = expanded.text.trim();
        if text.is_empty() {
            return;
        }

        if let Some(rest) = text.strip_prefix("+incdir+") {
            self.consume_incdirs(active_base, rest, file, line_no);
            return;
        }
        if let Some(rest) = text.strip_prefix("+define+") {
            self.consume_defines(rest, file, line_no);
            return;
        }
        if let Some(rest) = text.strip_prefix("+libext+") {
            self.library_extensions.extend(
                rest.split('+')
                    .map(str::trim)
                    .filter(|ext| !ext.is_empty())
                    .map(|ext| format!(".{}", ext.trim_start_matches('.').to_ascii_lowercase())),
            );
            return;
        }
        if let Some(arg) = parse_flag_argument(text) {
            match arg {
                FlagArgument::NestedTopRelative(target) => {
                    // `-f`: resolves nested file AND relative paths inside it against `top_base`.
                    let base_for_lookup = self.top_base.clone();
                    self.consume_nested(
                        &base_for_lookup,
                        &base_for_lookup,
                        file,
                        target,
                        "-f",
                        line_no,
                        depth,
                    );
                }
                FlagArgument::NestedLocalRelative(target) => {
                    // `-F`: resolves nested file against `current_file.parent()`, AND relative
                    // paths inside the nested file against the nested file's own parent directory.
                    let current_dir = file
                        .parent()
                        .map(normalize_path)
                        .unwrap_or_else(|| active_base.to_path_buf());
                    let target_path = resolve_against(&current_dir, target);
                    let child_base = target_path
                        .parent()
                        .map(normalize_path)
                        .unwrap_or_else(|| current_dir.clone());
                    self.consume_nested(
                        &current_dir,
                        &child_base,
                        file,
                        target,
                        "-F",
                        line_no,
                        depth,
                    );
                }
                FlagArgument::Define(def) => self.consume_define(def, "-D", file, line_no),
                FlagArgument::IncludeDir(dir) => {
                    self.consume_incdir(active_base, dir, file, line_no);
                }
                FlagArgument::LibFile(lib_file) => {
                    let resolved = resolve_against(active_base, lib_file);
                    if !resolved.exists() {
                        self.diagnostics.push(FilelistDiagnostic {
                            file: file.to_string_lossy().into_owned(),
                            line: line_no,
                            code: FilelistDiagnosticCode::PathMissing,
                            message: format!(
                                "library file `{}` does not exist; kept in source list",
                                resolved.display()
                            ),
                            missing_var_name: None,
                        });
                    }
                    if self.source_seen.insert(resolved.clone()) {
                        self.source_files.push(resolved);
                    }
                }
                FlagArgument::LibDir(dir) => {
                    let resolved = resolve_against(active_base, dir);
                    if !resolved.is_dir() {
                        self.diagnostics.push(FilelistDiagnostic {
                            file: file.to_string_lossy().into_owned(),
                            line: line_no,
                            code: FilelistDiagnosticCode::PathMissing,
                            message: format!(
                                "library directory `{}` does not exist",
                                resolved.display()
                            ),
                            missing_var_name: None,
                        });
                    }
                    if self.lib_dir_seen.insert(resolved.clone()) {
                        self.lib_dirs.push(resolved);
                    }
                }
            }
            return;
        }

        if text.starts_with('+') || text.starts_with('-') {
            let token = text.split_whitespace().next().unwrap_or(text);
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: line_no,
                code: FilelistDiagnosticCode::DirectiveUnknown,
                message: format!("unsupported simulator directive `{token}`; skipped"),
                missing_var_name: None,
            });
            self.skipped_lines += 1;
            return;
        }

        let resolved = resolve_against(active_base, text);
        let needs_exist_warn = expanded.substituted || text.starts_with('~');
        if needs_exist_warn && !resolved.exists() {
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: line_no,
                code: FilelistDiagnosticCode::PathMissing,
                message: format!(
                    "expanded entry `{}` does not exist; kept so generated files are picked up",
                    resolved.display()
                ),
                missing_var_name: None,
            });
        }
        if self.source_seen.insert(resolved.clone()) {
            self.source_files.push(resolved);
        }
    }

    fn consume_incdirs(&mut self, base: &Path, rest: &str, file: &Path, line_no: u32) {
        for dir in rest.split('+').filter(|p| !p.trim().is_empty()) {
            self.consume_incdir(base, dir.trim(), file, line_no);
        }
    }

    fn consume_incdir(&mut self, base: &Path, dir: &str, file: &Path, line_no: u32) {
        let resolved = resolve_against(base, dir);
        if !resolved.is_dir() {
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: line_no,
                code: FilelistDiagnosticCode::PathMissing,
                message: format!(
                    "include directory `{dir}` does not exist (resolved `{}`); kept",
                    resolved.display()
                ),
                missing_var_name: None,
            });
        }
        if self.include_seen.insert(resolved.clone()) {
            self.include_dirs.push(resolved);
        }
    }

    fn consume_defines(&mut self, rest: &str, file: &Path, line_no: u32) {
        for tok in rest.split('+').filter(|p| !p.trim().is_empty()) {
            self.consume_define(tok.trim(), "+define+", file, line_no);
        }
    }

    fn consume_define(&mut self, token: &str, form: &str, file: &Path, line_no: u32) {
        if let Some(normalized) = normalize_define(token) {
            if self.define_seen.insert(normalized.clone()) {
                self.defines.push(normalized);
            }
        } else {
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: line_no,
                code: FilelistDiagnosticCode::DirectiveUnknown,
                message: format!("malformed {form} token `{token}`; skipped"),
                missing_var_name: None,
            });
            self.skipped_lines += 1;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn consume_nested(
        &mut self,
        lookup_base: &Path,
        child_active_base: &Path,
        file: &Path,
        nested: &str,
        flag: &str,
        line_no: u32,
        depth: u32,
    ) {
        let nested_path = resolve_against(lookup_base, nested);
        if self.referenced_fl_seen.insert(nested_path.clone()) {
            self.referenced_filelists.push(nested_path.clone());
        }
        if !nested_path.is_file() {
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: line_no,
                code: FilelistDiagnosticCode::PathMissing,
                message: format!(
                    "nested {flag} target `{nested}` does not exist (resolved `{}`); skipped",
                    nested_path.display()
                ),
                missing_var_name: None,
            });
            self.skipped_lines += 1;
            return;
        }
        let canonical = std::fs::canonicalize(&nested_path).unwrap_or_else(|_| nested_path.clone());
        if let Some(pos) = self.visiting.iter().position(|(k, _)| k == &canonical) {
            let chain: Vec<String> = self.visiting[pos..]
                .iter()
                .map(|(_, named)| named.display().to_string())
                .chain(std::iter::once(nested_path.display().to_string()))
                .collect();
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: line_no,
                code: FilelistDiagnosticCode::IncludeCycle,
                message: format!("nested {flag} cycle: {}; skipped", chain.join(" -> ")),
                missing_var_name: None,
            });
            self.skipped_lines += 1;
            return;
        }
        if depth + 1 > MAX_INCLUDE_DEPTH {
            self.diagnostics.push(FilelistDiagnostic {
                file: file.to_string_lossy().into_owned(),
                line: line_no,
                code: FilelistDiagnosticCode::IncludeMaxDepth,
                message: format!(
                    "nested {flag} recursion deeper than {MAX_INCLUDE_DEPTH}; skipped `{}`",
                    nested_path.display()
                ),
                missing_var_name: None,
            });
            self.skipped_lines += 1;
            return;
        }
        if self.filelists_seen.insert(nested_path.clone()) {
            self.filelists.push(nested_path.clone());
        }
        self.visit(&nested_path, child_active_base, depth + 1);
    }
}

/// Validates and normalizes a `NAME` or `NAME=VALUE` macro definition.
#[must_use]
pub fn normalize_define(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (name, value) = match trimmed.split_once('=') {
        Some((n, v)) => (n.trim(), Some(v.trim())),
        None => (trimmed, None),
    };
    let mut chars = name.chars();
    let first = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    match value {
        Some(v) => Some(format!("{name}={v}")),
        None => Some(name.to_string()),
    }
}

fn filelist_items(text: &str) -> Vec<&str> {
    let mut items = Vec::new();
    let mut start = 0;
    let mut quoted = None;
    let mut escaped = false;
    let mut after_space = false;
    for (at, ch) in text.char_indices() {
        if let Some(delimiter) = quoted {
            if escaped {
                escaped = false;
            } else if ch == delimiter {
                quoted = None;
            } else if ch == '\\' && delimiter == '"' {
                escaped = true;
            }
        } else {
            let tail = &text[at..];
            if after_space && matches!(ch, '+' | '-') && is_filelist_directive(tail) {
                items.push(text[start..at].trim_end());
                start = at;
            }
            if ch == '"' || (ch == '\'' && starts_single_quoted_segment(&text[..at], tail)) {
                quoted = Some(ch);
            }
        }
        after_space = ch.is_whitespace();
    }
    items.push(&text[start..]);
    items
}

fn is_filelist_directive(text: &str) -> bool {
    ["+incdir+", "+define+", "+libext+", "-D", "-I"]
        .iter()
        .any(|prefix| text.starts_with(prefix))
        || matches!(
            text.split_whitespace().next(),
            Some("-f" | "-F" | "-v" | "-y")
        )
}

enum FlagArgument<'a> {
    NestedTopRelative(&'a str),
    NestedLocalRelative(&'a str),
    Define(&'a str),
    IncludeDir(&'a str),
    LibFile(&'a str),
    LibDir(&'a str),
}

fn parse_flag_argument(line: &str) -> Option<FlagArgument<'_>> {
    if let Some(rest) = line.strip_prefix("-f") {
        let trimmed = rest.trim_start();
        if trimmed.len() == rest.len() {
            return None;
        }
        let arg = trimmed.trim();
        return (!arg.is_empty()).then_some(FlagArgument::NestedTopRelative(arg));
    }
    if let Some(rest) = line.strip_prefix("-F") {
        let trimmed = rest.trim_start();
        if trimmed.len() == rest.len() {
            return None;
        }
        let arg = trimmed.trim();
        return (!arg.is_empty()).then_some(FlagArgument::NestedLocalRelative(arg));
    }
    if let Some(rest) = line.strip_prefix("-D") {
        let arg = rest.trim();
        return (!arg.is_empty()).then_some(FlagArgument::Define(arg));
    }
    if let Some(rest) = line.strip_prefix("-I") {
        let arg = rest.trim();
        return (!arg.is_empty()).then_some(FlagArgument::IncludeDir(arg));
    }
    if let Some(rest) = line.strip_prefix("-v") {
        let trimmed = rest.trim_start();
        if trimmed.len() == rest.len() {
            return None;
        }
        let arg = trimmed.trim();
        return (!arg.is_empty()).then_some(FlagArgument::LibFile(arg));
    }
    if let Some(rest) = line.strip_prefix("-y") {
        let trimmed = rest.trim_start();
        if trimmed.len() == rest.len() {
            return None;
        }
        let arg = trimmed.trim();
        return (!arg.is_empty()).then_some(FlagArgument::LibDir(arg));
    }
    None
}

pub(crate) struct ExpandedLine {
    pub(crate) text: String,
    pub(crate) missing: Vec<String>,
    referenced: Vec<(String, VariableLayer)>,
    substituted: bool,
    pub(crate) invalid: Option<String>,
}

impl ExpandedLine {
    fn invalid(reason: impl Into<String>) -> Self {
        Self {
            text: String::new(),
            missing: Vec::new(),
            referenced: Vec::new(),
            substituted: false,
            invalid: Some(reason.into()),
        }
    }
}

pub(crate) fn expand_line(text: &str, variables: &Variables) -> ExpandedLine {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut missing = Vec::new();
    let mut referenced = Vec::new();
    let mut substituted = false;
    let mut index = 0usize;

    while index < bytes.len() {
        let Some(ch) = text[index..].chars().next() else {
            break;
        };
        if ch == '~' && at_token_boundary(&out) {
            let followed_by_sep = index + 1 == bytes.len() || bytes[index + 1] == b'/';
            if followed_by_sep {
                match variables.home() {
                    Some(home) => {
                        out.push_str(&home.to_string_lossy());
                        substituted = true;
                        index += 1;
                        continue;
                    }
                    None => {
                        return ExpandedLine::invalid(
                            "`~` cannot be expanded because HOME is unset",
                        );
                    }
                }
            }
        }
        if ch != '$' {
            out.push(ch);
            index += ch.len_utf8();
            continue;
        }
        let after = index + 1;
        if after >= bytes.len() {
            out.push('$');
            index = after;
            continue;
        }
        let intro = bytes[after];
        if intro == b'$' {
            out.push('$');
            index = after + 1;
            continue;
        }
        let (name, consumed_end) = if intro == b'(' || intro == b'{' {
            let opener = intro as char;
            let close = if intro == b'(' { ')' } else { '}' };
            let rest = &text[after + 1..];
            match rest.find(close) {
                Some(offset) => {
                    let var_name = rest[..offset].trim();
                    if var_name.is_empty() {
                        return ExpandedLine::invalid(format!(
                            "empty `${opener}{close}` variable reference"
                        ));
                    }
                    (var_name.to_string(), after + 1 + offset + close.len_utf8())
                }
                None => {
                    return ExpandedLine::invalid(format!("`${opener}` has no closing `{close}`"));
                }
            }
        } else if intro.is_ascii_alphabetic() || intro == b'_' {
            let mut end = after;
            while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
                end += 1;
            }
            (text[after..end].to_string(), end)
        } else {
            // Literal `$` followed by non-identifier char (e.g. `out_dollar$.sv`).
            out.push('$');
            index = after;
            continue;
        };

        match variables.resolve_with_layer(&name) {
            Some((val, layer)) => {
                out.push_str(val);
                substituted = true;
                referenced.push((name, layer));
            }
            None => {
                referenced.push((name.clone(), VariableLayer::Missing));
                missing.push(name);
            }
        }
        index = consumed_end;
    }

    ExpandedLine {
        text: out,
        missing,
        referenced,
        substituted,
        invalid: None,
    }
}

fn at_token_boundary(out: &str) -> bool {
    match out.chars().next_back() {
        None => true,
        Some(prev) => prev.is_whitespace() || prev == '+' || prev == '=',
    }
}

/// Strips `/* ... */` block comments, `//` line comments, and `#` comments (line start or
/// preceded by whitespace), respecting quoted segments.
fn strip_comments(line: &str, in_block_comment: &mut bool) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0usize;
    let mut in_single = false;
    let mut in_double = false;

    while i < bytes.len() {
        if *in_block_comment {
            if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                *in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        let b = bytes[i];
        if b == b'\'' && !in_double {
            if in_single {
                in_single = false;
                out.push('\'');
                i += 1;
                continue;
            }
            if starts_single_quoted_segment(&out, &line[i..]) {
                in_single = true;
                out.push('\'');
                i += 1;
                continue;
            }
        }
        if b == b'"' && !in_single {
            in_double = !in_double;
            out.push('"');
            i += 1;
            continue;
        }
        if !in_single && !in_double {
            if i + 1 < bytes.len() && b == b'/' && bytes[i + 1] == b'*' {
                *in_block_comment = true;
                i += 2;
                continue;
            }
            if i + 1 < bytes.len() && b == b'/' && bytes[i + 1] == b'/' {
                break;
            }
            if b == b'#'
                && (out.is_empty() || out.chars().next_back().is_some_and(char::is_whitespace))
            {
                break;
            }
        }
        let ch = line[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Returns `true` only when a `'` starts a genuine single-quoted path/token rather than
/// a Verilog/SystemVerilog numeric literal apostrophe (e.g. `8'hff`, `4'b1010`, `'h1`, `'0`).
fn starts_single_quoted_segment(preceding: &str, rest_from_quote: &str) -> bool {
    let at_boundary = match preceding.chars().next_back() {
        None => true,
        Some(prev) => prev.is_whitespace() || prev == '+' || prev == '=',
    };
    if !at_boundary {
        return false;
    }
    let after = &rest_from_quote[1..];
    if !after.contains('\'') {
        return false;
    }
    !is_unsized_hdl_literal(after)
}

/// Detects unsized SystemVerilog tick literals following `'` (`'0`, `'1`, `'x`, `'z`,
/// `'hff`, `'sh1a`, `'b1010`, `'d42`, `'o77`).
fn is_unsized_hdl_literal(after_tick: &str) -> bool {
    let bytes = after_tick.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let is_end = |idx: usize| {
        idx >= bytes.len()
            || bytes[idx].is_ascii_whitespace()
            || matches!(bytes[idx], b'+' | b'/' | b'#' | b',' | b';' | b')')
    };
    // Unsized fill literal: `'0`, `'1`, `'x`, `'X`, `'z`, `'Z`
    if matches!(bytes[0], b'0' | b'1' | b'x' | b'X' | b'z' | b'Z') && is_end(1) {
        return true;
    }
    // Unsized based literal: `'[sS]?[bBoOdDhH][0-9a-fA-F_xXzZ?]+`
    let mut idx = 0usize;
    if matches!(bytes[idx], b's' | b'S') {
        idx += 1;
    }
    if idx >= bytes.len()
        || !matches!(
            bytes[idx],
            b'b' | b'B' | b'o' | b'O' | b'd' | b'D' | b'h' | b'H'
        )
    {
        return false;
    }
    idx += 1;
    let digits_start = idx;
    while idx < bytes.len()
        && (bytes[idx].is_ascii_hexdigit()
            || matches!(bytes[idx], b'_' | b'x' | b'X' | b'z' | b'Z' | b'?'))
    {
        idx += 1;
    }
    idx > digits_start && is_end(idx)
}

#[cfg(test)]
mod tests {
    use super::{FilelistDiagnosticCode, MAX_INCLUDE_DEPTH, parse_filelists};
    use crate::env::{Env, VariableLayer, Variables};
    use std::collections::BTreeMap;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn inline_library_flags_preserve_quotes_and_search_order() {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path();
        fs::create_dir(root.join("early +libext+literal")).expect("first library directory");
        fs::create_dir(root.join("late")).expect("second library directory");
        for (path, text) in [
            (
                "explicit_names.sv",
                "module top; endmodule\nmodule automatic shadowed; endmodule\n// module leaf;",
            ),
            ("early +libext+literal/leaf.v", "module leaf; endmodule"),
            ("early +libext+literal/leaf.vx", "module leaf; endmodule"),
            (
                "early +libext+literal/shadowed.vx",
                "module shadowed; endmodule",
            ),
            ("late/leaf.vx", "module leaf; endmodule"),
            ("late/other.vx", "module other; endmodule"),
        ] {
            fs::write(root.join(path), text).expect("write HDL fixture");
        }
        let filelist = root.join("design.f");
        fs::write(
            &filelist,
            "explicit_names.sv\n-y 'early +libext+literal' -y late +libext+.vx+.v\n",
        )
        .expect("write filelist");
        let variables = Variables::new(BTreeMap::new(), BTreeMap::new(), &Env::default());
        let parsed = parse_filelists(&[filelist], root, &variables);
        assert_eq!(
            parsed.lib_dirs,
            [root.join("early +libext+literal"), root.join("late")]
        );
        assert_eq!(
            parsed.library_source_files,
            [
                root.join("early +libext+literal/leaf.vx"),
                root.join("late/other.vx")
            ],
        );
        assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    }

    #[test]
    fn distinguishes_lowercase_f_top_relative_from_uppercase_f_local_relative() {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path();
        fs::create_dir_all(root.join("rtl")).expect("mkdir rtl");
        fs::create_dir_all(root.join("sub/ip/rtl")).expect("mkdir sub/ip/rtl");
        fs::create_dir_all(root.join("sub/ip/inc")).expect("mkdir sub/ip/inc");

        fs::write(root.join("rtl/top_rel.sv"), "module top_rel; endmodule\n").expect("write");
        fs::write(
            root.join("sub/ip/rtl/local_rel.sv"),
            "module local_rel; endmodule\n",
        )
        .expect("write");

        // `-f` nested file uses paths relative to top_base (root)
        fs::write(root.join("sub/via_lower_f.f"), "rtl/top_rel.sv\n").expect("write");

        // `-F` nested file uses paths relative to its own directory (sub/ip/)
        fs::write(
            root.join("sub/ip/via_upper_f.f"),
            "+incdir+inc\nrtl/local_rel.sv\n",
        )
        .expect("write");

        // Top-level filelist references sub/via_lower_f.f via -f and sub/ip/via_upper_f.f via -F
        let top_f = root.join("top.f");
        fs::write(
            &top_f,
            "// Top-level filelist\n\
             +define+SYNTHESIS+WIDTH=32\n\
             -f sub/via_lower_f.f\n\
             -F sub/ip/via_upper_f.f\n",
        )
        .expect("write");

        let env = Env::default();
        let vars = Variables::new(BTreeMap::new(), BTreeMap::new(), &env);
        let parsed = parse_filelists(&[top_f], root, &vars);

        assert!(
            parsed.diagnostics.is_empty(),
            "unexpected diagnostics: {:?}",
            parsed.diagnostics
        );
        assert_eq!(parsed.source_files.len(), 2);
        assert_eq!(parsed.source_files[0], root.join("rtl/top_rel.sv"));
        assert_eq!(parsed.source_files[1], root.join("sub/ip/rtl/local_rel.sv"));
        assert_eq!(parsed.include_dirs, vec![root.join("sub/ip/inc")]);
        assert_eq!(parsed.defines, vec!["SYNTHESIS", "WIDTH=32"]);
    }

    #[test]
    fn expands_variables_collects_missing_in_batch_and_keeps_literal_dollar() {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path();
        let ip_dir = dir.path().join("external_ip");
        fs::create_dir_all(&ip_dir).expect("mkdir ip");
        fs::write(ip_dir.join("bus.sv"), "module bus; endmodule\n").expect("write");
        fs::write(root.join("out_dollar$.sv"), "module d; endmodule\n").expect("write");
        fs::write(root.join("esc$1.sv"), "module e; endmodule\n").expect("write");

        let top_f = root.join("chip.f");
        fs::write(
            &top_f,
            "${IP_ROOT}/bus.sv\n\
             $(MISSING_A)/a.sv\n\
             $MISSING_B/b.sv\n\
             out_dollar$.sv\n\
             esc$$1.sv\n\
             ${UNCLOSED\n\
             +vcs+lic+wait\n",
        )
        .expect("write");

        let env = Env::from_pairs([("IP_ROOT", "/wrong/env/ip")]);
        let mut proj = BTreeMap::new();
        proj.insert("IP_ROOT".to_string(), ip_dir.to_string_lossy().into_owned());
        let vars = Variables::new(proj, BTreeMap::new(), &env);

        let parsed = parse_filelists(&[top_f], root, &vars);
        assert_eq!(parsed.missing_variables, vec!["MISSING_A", "MISSING_B"]);
        assert_eq!(
            parsed.referenced_variables.get("IP_ROOT"),
            Some(&VariableLayer::Project)
        );
        assert_eq!(
            parsed.referenced_variables.get("MISSING_A"),
            Some(&VariableLayer::Missing)
        );
        assert_eq!(
            parsed.source_files,
            vec![
                ip_dir.join("bus.sv"),
                root.join("out_dollar$.sv"),
                root.join("esc$1.sv"),
            ]
        );
        assert!(
            parsed
                .diagnostics
                .iter()
                .any(|d| d.code == FilelistDiagnosticCode::VarSyntax)
        );
        assert!(
            parsed
                .diagnostics
                .iter()
                .any(|d| d.code == FilelistDiagnosticCode::DirectiveUnknown)
        );
    }

    #[test]
    fn detects_include_cycle_and_max_depth() {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path();

        // Cycle: a.f -> b.f -> a.f
        fs::write(root.join("a.f"), "-F b.f\n").expect("write a");
        fs::write(root.join("b.f"), "-F a.f\n").expect("write b");

        let env = Env::default();
        let vars = Variables::new(BTreeMap::new(), BTreeMap::new(), &env);
        let cyc = parse_filelists(&[root.join("a.f")], root, &vars);
        let cyc_diag = cyc
            .diagnostics
            .iter()
            .find(|d| d.code == FilelistDiagnosticCode::IncludeCycle)
            .expect("expected IncludeCycle diagnostic");
        assert!(cyc_diag.message.contains("a.f"));
        assert!(cyc_diag.message.contains("b.f"));

        // Depth > MAX_INCLUDE_DEPTH (16)
        for i in 0..=(MAX_INCLUDE_DEPTH + 2) {
            let next = format!("-F d{}.f\n", i + 1);
            fs::write(root.join(format!("d{i}.f")), next).expect("write depth file");
        }
        fs::write(
            root.join(format!("d{}.f", MAX_INCLUDE_DEPTH + 3)),
            "// leaf\n",
        )
        .expect("write leaf");
        let deep = parse_filelists(&[root.join("d0.f")], root, &vars);
        assert!(
            deep.diagnostics
                .iter()
                .any(|d| d.code == FilelistDiagnosticCode::IncludeMaxDepth)
        );
    }

    #[test]
    fn strips_inline_comments_after_hdl_literal_apostrophes_and_preserves_quoted_paths() {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path();
        fs::create_dir_all(root.join("dir with space")).expect("mkdir spaced");
        fs::write(
            root.join("dir with space/quoted.sv"),
            "module quoted; endmodule\n",
        )
        .expect("write quoted");

        let top_f = root.join("defines.f");
        fs::write(
            &top_f,
            "+define+RESET=8'hff // reset value\n\
             +define+A='h1+B='h2 // two unsized literals\n\
             +define+ZERO='0 # all zeros\n\
             -DMASK=4'b1010 // bit mask\n\
             'dir with space/quoted.sv' // quoted path with trailing comment\n",
        )
        .expect("write defines.f");

        let env = Env::default();
        let vars = Variables::new(BTreeMap::new(), BTreeMap::new(), &env);
        let parsed = parse_filelists(&[top_f], root, &vars);

        assert!(
            parsed.diagnostics.is_empty(),
            "unexpected diagnostics: {:?}",
            parsed.diagnostics
        );
        assert_eq!(
            parsed.defines,
            vec!["RESET=8'hff", "A='h1", "B='h2", "ZERO='0", "MASK=4'b1010"]
        );
        assert_eq!(
            parsed.source_files,
            vec![root.join("dir with space/quoted.sv")]
        );
    }
}
