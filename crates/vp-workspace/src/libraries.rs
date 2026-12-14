//! Named target libraries are selected explicitly. Filelist -y directories retain their
//! module lookup semantics and never cause an entire cell library directory to be loaded.
use crate::config::{PROJECT_CONFIG_FILE, TargetConfig, TargetKind};
use crate::env::Variables;
use crate::filelist::{FilelistDiagnostic, FilelistDiagnosticCode, expand_line, resolve_against};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

#[derive(Default)]
pub(crate) struct Libraries {
    pub dirs: Vec<String>,
    pub hdl: Vec<PathBuf>,
    pub cells: Vec<String>,
    pub diagnostics: Vec<FilelistDiagnostic>,
    pub missing: BTreeSet<String>,
}

pub(crate) fn resolve_libraries(root: &Path, target: &TargetConfig, vars: &Variables) -> Libraries {
    let mut result = Libraries::default();
    let diagnostic = |code, message, missing_var_name| FilelistDiagnostic {
        file: root
            .join(PROJECT_CONFIG_FILE)
            .to_string_lossy()
            .into_owned(),
        line: 1,
        code,
        message,
        missing_var_name,
    };
    for raw in &target.lib_search_paths {
        let expanded = expand_line(raw, vars);
        if let Some(err) = expanded.invalid {
            result
                .diagnostics
                .push(diagnostic(FilelistDiagnosticCode::VarSyntax, err, None));
            continue;
        }
        if !expanded.missing.is_empty() {
            for name in expanded.missing {
                if result.missing.insert(name.clone()) {
                    result.diagnostics.push(diagnostic(
                        FilelistDiagnosticCode::VarUndefined,
                        format!("Undefined library path variable: {name}"),
                        Some(name),
                    ));
                }
            }
            continue;
        }
        if !expanded.text.trim().is_empty() {
            let dir = resolve_against(root, &expanded.text)
                .to_string_lossy()
                .into_owned();
            if !result.dirs.contains(&dir) {
                result.dirs.push(dir);
            }
        }
    }
    if target.lib_search_paths.is_empty() && !target.lib_names.is_empty() {
        result.dirs.push(root.to_string_lossy().into_owned());
    }

    let suffixes = if target.kind == TargetKind::Sim {
        [".sv", ".v", ".vhd", ".vhdl", ".lib", ".libdb", ".vcilm"]
    } else {
        [".libdb", ".lib", ".vcilm", ".sv", ".v", ".vhd", ".vhdl"]
    };
    let mut seen = BTreeSet::new();
    for name in &target.lib_names {
        let name = name.trim();
        let explicit = suffixes
            .iter()
            .any(|ext| name.to_ascii_lowercase().ends_with(ext));
        let found = result.dirs.iter().find_map(|dir| {
            let base = Path::new(dir);
            if explicit {
                let path = resolve_against(base, name);
                return path.is_file().then_some(path);
            }
            suffixes
                .iter()
                .map(|ext| resolve_against(base, &format!("{name}{ext}")))
                .find(|p| p.is_file())
        });
        let Some(path) = found else {
            result.diagnostics.push(diagnostic(
                FilelistDiagnosticCode::PathMissing,
                format!("Library '{name}' not found in the target's lib_search_paths"),
                None,
            ));
            continue;
        };
        if seen.insert(path.clone()) {
            match path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str()
            {
                "v" | "sv" | "vhd" | "vhdl" => result.hdl.push(path),
                _ => result.cells.push(path.to_string_lossy().into_owned()),
            }
        }
    }
    result
}
