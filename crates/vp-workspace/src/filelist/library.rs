use super::strip_comments;
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

pub(super) fn resolve_library_sources(
    directories: &[PathBuf],
    extensions: &[String],
    explicit: &BTreeSet<PathBuf>,
) -> Vec<PathBuf> {
    if directories.is_empty() {
        return Vec::new();
    }
    let mut resolved_names = BTreeSet::new();
    for path in explicit {
        collect_module_names(path, &mut resolved_names);
    }

    let mut sources = Vec::new();
    for dir in directories {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        let mut candidates: Vec<_> = entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                let name = path.file_name()?.to_str()?;
                let lowercase = name.to_ascii_lowercase();
                let (rank, stem) = extensions.iter().enumerate().find_map(|(rank, ext)| {
                    let stem = lowercase.strip_suffix(ext)?;
                    Some((rank, name.get(..stem.len())?.to_owned()))
                })?;
                (path.is_file() && !explicit.contains(&path)).then_some((rank, path, stem))
            })
            .collect();
        candidates.sort();
        for (_, path, name) in candidates {
            if resolved_names.insert(name) {
                sources.push(path);
            }
        }
    }
    sources
}

// A -y lookup uses a module name as the filename stem. Explicit definitions may reside
// in another file, so collect their literal Verilog declarations before looking in -y dirs.
fn collect_module_names(path: &Path, names: &mut BTreeSet<String>) {
    if !path.is_file() {
        return;
    }
    let Ok(file) = File::open(path) else {
        return;
    };
    let mut block_comment = false;
    let mut need_name = false;
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let code = strip_comments(&line, &mut block_comment);
        if code.trim_start().starts_with('`') {
            continue;
        }
        for word in hdl_words(&code) {
            if matches!(word, "module" | "macromodule") {
                need_name = true;
            } else if need_name && !matches!(word, "automatic" | "static") {
                names.insert(word.trim_start_matches('\\').to_owned());
                need_name = false;
            }
        }
    }
}

fn hdl_words(line: &str) -> impl Iterator<Item = &str> {
    let mut chars = line.char_indices().peekable();
    std::iter::from_fn(move || {
        while let Some((start, ch)) = chars.next() {
            if ch == '"' {
                while let Some((_, next)) = chars.next() {
                    match next {
                        '"' => break,
                        '\\' => {
                            chars.next();
                        }
                        _ => {}
                    }
                }
                continue;
            }
            if ch == '\\' || is_identifier_char(ch) {
                while chars.peek().is_some_and(|(_, next)| {
                    if ch == '\\' {
                        !next.is_whitespace()
                    } else {
                        is_identifier_char(*next)
                    }
                }) {
                    chars.next();
                }
                let end = chars.peek().map_or(line.len(), |(end, _)| *end);
                return Some(&line[start..end]);
            }
        }
        None
    })
}

fn is_identifier_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '$')
}
