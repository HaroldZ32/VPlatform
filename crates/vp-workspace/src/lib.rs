//! Engine-neutral workspace configuration, provenance, secret redaction,
//! and industrial `.f / -F` filelist resolution for VPlatform (Contract 1).

#![forbid(unsafe_code)]

pub mod config;
pub mod env;
pub mod filelist;
mod libraries;
pub mod provenance;
pub mod secret;
pub mod snapshot;

pub use config::{
    ConfigWarning, EditorConfig, FimConfig, GeneratorSpec, LoadedWorkspaceConfig,
    PROJECT_CONFIG_FILE, ProjectConfig, ProjectSettings, RootSource, SimVerificationSpec,
    TargetConfig, TargetKind, UiConfig, WorkspaceConfig, discover_project_root,
    display_or_relative_path, load_workspace_config, persist_filelists_to_toml,
};
pub use env::{Env, VariableLayer, Variables, XdgDirs};
pub use filelist::{
    FilelistDiagnostic, FilelistDiagnosticCode, MAX_INCLUDE_DEPTH, ParsedFilelists,
    normalize_define, normalize_path, parse_filelists, resolve_against,
};
pub use provenance::{ConfigSource, Provenance, ProvenanceEntry, ResolutionStage, ValueView};
pub use secret::{ApiKey, MASKED_VALUE, is_secret_name};
pub use snapshot::{
    AssetChangeKind, FilelistMutationResult, FilelistScope, TargetSnapshot, TargetSummary,
    WatchedAssetChange, WatchedAssetKind, WatchedAssetStatus, WorkspaceDirListing,
    WorkspaceFileNode, WorkspaceFilesListing, WorkspaceHotReloadReport, WorkspaceOpenResult,
    WorkspaceSession, build_target_snapshot, list_dir_children, list_workspace_files, sha256_hex,
};
