//! Explicit, separate write allowlist and irreversible-action confirmation gate for Git & SVN.
//!
//! - Disjoint from the read-only gate (`runner.rs`): writes NEVER pass `ensure_read_only`.
//! - Typed `WriteOp` + `WriteRequest::invocation()` builds argv from validated fields so paths
//!   can never turn into flags (`-`) or escape the working tree (`..` / absolute).
//! - Irreversible operations (`GitDiscard`, `GitBranchDelete`, `GitReset`, `GitClean`,
//!   `SvnRevert`, `SvnRemove`) require `confirmed: true` or return `WriteError::ConfirmationRequired`.
//! - Credentials travel strictly in child process environment variables (zero on-disk files,
//!   redacted in `Debug` and captured output).
#![forbid(unsafe_code)]

use crate::runner::{CommandOutput, subcommand_index, subcommand_of};
use crate::{Backend, detect};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};
use std::process::Command;

/// Typed write operations supported by the disjoint VCS write seam.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteOp {
    GitStage,
    GitUnstage,
    GitDiscard,
    GitCommit,
    GitFetch,
    GitPull,
    GitPush,
    GitBranchCreate,
    GitBranchSwitch,
    GitBranchDelete,
    GitBranchRename,
    GitTagCreate,
    GitTagDelete,
    GitCheckout,
    GitRemoteAdd,
    GitRemoteRemove,
    GitRemoteSetUrl,
    GitSetUpstream,
    GitMerge,
    GitRebase,
    GitCherryPick,
    GitRevert,
    GitContinue,
    GitAbort,
    GitStashSave,
    GitStashPop,
    GitStashApply,
    GitStashDrop,
    GitReset,
    GitClean,
    SvnAdd,
    SvnCommit,
    SvnUpdate,
    SvnRevert,
    SvnRemove,
    SvnCleanup,
    SvnResolve,
    SvnLock,
    SvnUnlock,
    SvnChangelist,
    SvnMove,
    SvnBranch,
    SvnSwitch,
    SvnMerge,
    SvnCheckout,
    SvnIgnore,
}

impl WriteOp {
    #[must_use]
    pub const fn backend(self) -> Backend {
        match self {
            Self::GitStage
            | Self::GitUnstage
            | Self::GitDiscard
            | Self::GitCommit
            | Self::GitFetch
            | Self::GitPull
            | Self::GitPush
            | Self::GitBranchCreate
            | Self::GitBranchSwitch
            | Self::GitBranchDelete
            | Self::GitBranchRename
            | Self::GitTagCreate
            | Self::GitTagDelete
            | Self::GitCheckout
            | Self::GitRemoteAdd
            | Self::GitRemoteRemove
            | Self::GitRemoteSetUrl
            | Self::GitSetUpstream
            | Self::GitMerge
            | Self::GitRebase
            | Self::GitCherryPick
            | Self::GitRevert
            | Self::GitContinue
            | Self::GitAbort
            | Self::GitStashSave
            | Self::GitStashPop
            | Self::GitStashApply
            | Self::GitStashDrop
            | Self::GitReset
            | Self::GitClean => Backend::Git,
            Self::SvnAdd
            | Self::SvnCommit
            | Self::SvnUpdate
            | Self::SvnRevert
            | Self::SvnRemove
            | Self::SvnCleanup
            | Self::SvnResolve
            | Self::SvnLock
            | Self::SvnUnlock
            | Self::SvnChangelist
            | Self::SvnMove
            | Self::SvnBranch
            | Self::SvnSwitch
            | Self::SvnMerge
            | Self::SvnCheckout
            | Self::SvnIgnore => Backend::Svn,
        }
    }

    #[must_use]
    pub const fn subcommand(self) -> &'static str {
        match self {
            Self::GitStage => "add",
            Self::GitUnstage | Self::GitReset => "reset",
            Self::GitDiscard | Self::GitBranchSwitch | Self::GitCheckout => "checkout",
            Self::GitCommit => "commit",
            Self::GitFetch => "fetch",
            Self::GitPull => "pull",
            Self::GitPush => "push",
            Self::GitBranchCreate
            | Self::GitBranchDelete
            | Self::GitBranchRename
            | Self::GitSetUpstream => "branch",
            Self::GitTagCreate | Self::GitTagDelete => "tag",
            Self::GitRemoteAdd | Self::GitRemoteRemove | Self::GitRemoteSetUrl => "remote",
            Self::GitMerge => "merge",
            Self::GitRebase => "rebase",
            Self::GitCherryPick => "cherry-pick",
            Self::GitRevert => "revert",
            Self::GitContinue => "continue",
            Self::GitAbort => "abort",
            Self::GitStashSave | Self::GitStashPop | Self::GitStashApply | Self::GitStashDrop => {
                "stash"
            }
            Self::GitClean => "clean",
            Self::SvnAdd => "add",
            Self::SvnCommit => "commit",
            Self::SvnUpdate => "update",
            Self::SvnRevert => "revert",
            Self::SvnRemove => "remove",
            Self::SvnCleanup => "cleanup",
            Self::SvnResolve => "resolve",
            Self::SvnLock => "lock",
            Self::SvnUnlock => "unlock",
            Self::SvnChangelist => "changelist",
            Self::SvnMove => "move",
            Self::SvnBranch => "copy",
            Self::SvnSwitch => "switch",
            Self::SvnMerge => "merge",
            Self::SvnCheckout => "checkout",
            Self::SvnIgnore => "propset",
        }
    }

    #[must_use]
    pub const fn requires_paths(self) -> bool {
        matches!(
            self,
            Self::GitStage
                | Self::GitUnstage
                | Self::GitDiscard
                | Self::GitClean
                | Self::SvnAdd
                | Self::SvnRevert
                | Self::SvnRemove
                | Self::SvnResolve
                | Self::SvnLock
                | Self::SvnChangelist
                | Self::SvnMove
                | Self::SvnIgnore
                | Self::SvnUnlock
        )
    }

    #[must_use]
    pub const fn requires_message(self) -> bool {
        matches!(self, Self::GitCommit | Self::SvnCommit | Self::SvnBranch)
    }

    #[must_use]
    pub const fn is_network(self) -> bool {
        matches!(self, Self::GitFetch | Self::GitPull | Self::GitPush)
    }

    /// Irreversible operations require explicit user confirmation (`confirmed: true`) before execution.
    #[must_use]
    pub const fn is_irreversible(self) -> bool {
        matches!(
            self,
            Self::GitDiscard
                | Self::GitBranchDelete
                | Self::GitTagDelete
                | Self::GitRemoteRemove
                | Self::GitStashDrop
                | Self::GitAbort
                | Self::GitReset
                | Self::GitClean
                | Self::SvnRevert
                | Self::SvnMove
                | Self::SvnBranch
                | Self::SvnSwitch
                | Self::SvnMerge
                | Self::SvnCheckout
                | Self::SvnRemove
        )
    }

    #[must_use]
    pub const fn confirmation_prompt(self) -> &'static str {
        match self {
            Self::GitDiscard => "Discard uncommitted local modifications permanently?",
            Self::GitBranchDelete => "Delete Git branch permanently?",
            Self::GitTagDelete => "Delete Git tag permanently?",
            Self::GitRemoteRemove => "Remove Git remote configuration?",
            Self::GitStashDrop => "Drop Git stash entry permanently?",
            Self::GitAbort => "Abort in-progress Git operation and discard conflict edits?",
            Self::GitReset => "Reset Git HEAD / index?",
            Self::GitClean => "Delete untracked files permanently?",
            Self::SvnMove => "Rename this file and schedule the SVN move?",
            Self::SvnBranch => "Create a branch in the repository from HEAD?",
            Self::SvnSwitch => "Switch the entire working copy to this branch?",
            Self::SvnMerge => "Merge this branch into the working copy?",
            Self::SvnCheckout => "Check out into the selected empty directory?",
            Self::SvnRevert => "Revert local Subversion modifications permanently?",
            Self::SvnRemove => "Mark Subversion paths for deletion?",
            _ => "Confirm VCS write operation?",
        }
    }
}

pub const GIT_WRITE_ALLOWED: &[&str] = &[
    "add",
    "reset",
    "checkout",
    "commit",
    "fetch",
    "pull",
    "push",
    "branch",
    "clean",
    "tag",
    "merge",
    "rebase",
    "cherry-pick",
    "revert",
];
pub const SVN_WRITE_ALLOWED: &[&str] = &[
    "changelist",
    "move",
    "copy",
    "switch",
    "merge",
    "checkout",
    "propset",
    "add",
    "commit",
    "update",
    "revert",
    "remove",
    "cleanup",
    "resolve",
    "lock",
    "unlock",
];

#[must_use]
pub fn is_write_allowed(program: &str, args: &[String]) -> bool {
    let Some(idx) = subcommand_index(args) else {
        return false;
    };
    let Some(sub) = args.get(idx).map(String::as_str) else {
        return false;
    };
    match program {
        "git" => {
            if GIT_WRITE_ALLOWED.contains(&sub) {
                return true;
            }
            if sub == "remote" {
                return matches!(
                    args.get(idx + 1).map(String::as_str),
                    Some("add" | "remove" | "set-url")
                );
            }
            if sub == "stash" {
                return matches!(
                    args.get(idx + 1).map(String::as_str),
                    Some("push" | "save" | "pop" | "apply" | "drop")
                );
            }
            false
        }
        "svn" => SVN_WRITE_ALLOWED.contains(&sub),
        _ => false,
    }
}

pub fn ensure_write_allowed(program: &str, args: &[String]) -> Result<(), String> {
    if !matches!(program, "git" | "svn") {
        return Err(format!("unknown VCS tool '{program}': refused"));
    }
    let sub = subcommand_of(program, args);
    if sub.is_empty() {
        return Err(format!("{program} without a subcommand: refused"));
    }
    if !is_write_allowed(program, args) {
        return Err(format!(
            "operation '{program} {sub}' is not on the VCS write allowlist: refused"
        ));
    }
    Ok(())
}

#[derive(Clone, PartialEq, Eq)]
pub struct WriteRequest {
    pub root: PathBuf,
    pub op: WriteOp,
    pub paths: Vec<String>,
    pub message: Option<String>,
    pub author: Option<String>,
    pub amend: bool,
    pub name: Option<String>,
    pub target: Option<String>,
    pub mode: Option<String>,
    pub set_upstream: bool,
    pub confirmed: bool,
    pub credential_user: Option<String>,
    pub credential_password: Option<String>,
}

impl WriteRequest {
    #[must_use]
    pub fn new(root: impl Into<PathBuf>, op: WriteOp) -> Self {
        Self {
            root: root.into(),
            op,
            paths: Vec::new(),
            message: None,
            author: None,
            amend: false,
            name: None,
            target: None,
            mode: None,
            set_upstream: false,
            confirmed: false,
            credential_user: None,
            credential_password: None,
        }
    }
}

impl std::fmt::Debug for WriteRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WriteRequest")
            .field("root", &self.root)
            .field("op", &self.op)
            .field("paths", &self.paths)
            .field("message", &self.message)
            .field("author", &self.author)
            .field("amend", &self.amend)
            .field("name", &self.name)
            .field("target", &self.target)
            .field("mode", &self.mode)
            .field("set_upstream", &self.set_upstream)
            .field("confirmed", &self.confirmed)
            .field("credential_user", &self.credential_user)
            .field(
                "credential_password",
                &self.credential_password.as_ref().map(|_| "<redacted>"),
            )
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteInvocation {
    pub program: &'static str,
    pub working_tree: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteOutcome {
    pub backend: Backend,
    pub op: WriteOp,
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteError {
    ConfirmationRequired { op: WriteOp, prompt: &'static str },
    Invalid(String),
    Failed(String),
}

impl WriteError {
    #[must_use]
    pub fn message(&self) -> String {
        match self {
            Self::ConfirmationRequired { prompt, .. } => (*prompt).to_string(),
            Self::Invalid(m) | Self::Failed(m) => m.clone(),
        }
    }
}

pub fn validate_rel_path(path: &str) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("empty path".to_string());
    }
    if path.starts_with('-') {
        return Err(format!("path '{path}' must not start with '-'"));
    }
    if Path::new(path).is_absolute() {
        return Err(format!("path '{path}' must be repository-relative"));
    }
    if path.chars().any(char::is_control) {
        return Err(format!("path '{path}' contains control characters"));
    }
    for comp in Path::new(path).components() {
        if matches!(comp, Component::ParentDir) {
            return Err(format!("path '{path}' escapes working tree"));
        }
    }
    Ok(())
}

fn validate_ref(val: &str, label: &str) -> Result<(), String> {
    if val.trim().is_empty() {
        return Err(format!("empty {label}"));
    }
    if val.starts_with('-') {
        return Err(format!("{label} '{val}' must not start with '-'"));
    }
    if val.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!(
            "{label} '{val}' contains whitespace or control chars"
        ));
    }
    Ok(())
}

impl WriteRequest {
    /// Validates parameters, enforces irreversible confirmation gate, and constructs the safe argv.
    pub fn invocation(&self) -> Result<WriteInvocation, WriteError> {
        if !self.root.is_dir() {
            return Err(WriteError::Invalid(format!(
                "not a directory: {}",
                self.root.display()
            )));
        }
        let (backend, found) = if self.op == WriteOp::SvnCheckout {
            if self
                .root
                .read_dir()
                .map_err(|e| WriteError::Invalid(e.to_string()))?
                .next()
                .is_some()
            {
                return Err(WriteError::Invalid(
                    "Choose an empty directory for checkout".into(),
                ));
            }
            (Backend::Svn, Some(self.root.clone()))
        } else {
            detect(&self.root)
        };
        let Some(working_tree) = found else {
            return Err(WriteError::Invalid(format!(
                "not a Git or Subversion working tree: {}",
                self.root.display()
            )));
        };
        if backend != self.op.backend() {
            return Err(WriteError::Invalid(format!(
                "operation '{:?}' does not match detected backend '{:?}'",
                self.op, backend
            )));
        }
        if self.op.is_irreversible() && !self.confirmed {
            return Err(WriteError::ConfirmationRequired {
                op: self.op,
                prompt: self.op.confirmation_prompt(),
            });
        }

        let takes_paths = self.op.requires_paths()
            || matches!(
                self.op,
                WriteOp::GitCommit | WriteOp::SvnCommit | WriteOp::SvnUpdate | WriteOp::SvnCleanup
            );
        if self.op.requires_paths() && self.paths.is_empty() {
            return Err(WriteError::Invalid(format!(
                "{:?} requires at least one path",
                self.op
            )));
        }
        if !takes_paths && !self.paths.is_empty() {
            return Err(WriteError::Invalid(format!(
                "{:?} does not accept paths",
                self.op
            )));
        }
        for p in &self.paths {
            validate_rel_path(p).map_err(WriteError::Invalid)?;
            if backend == Backend::Svn && (p.starts_with("^/") || p.contains("://")) {
                return Err(WriteError::Invalid("Expected a local SVN path".into()));
            }
        }
        if self.op.requires_message()
            && self
                .message
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
        {
            return Err(WriteError::Invalid(format!(
                "{:?} requires a non-empty commit message",
                self.op
            )));
        }
        if self.amend && self.op != WriteOp::GitCommit {
            return Err(WriteError::Invalid(
                "--amend is only valid for GitCommit".to_string(),
            ));
        }

        match (&self.credential_user, &self.credential_password) {
            (None, None) => {}
            (Some(u), Some(p)) => {
                if !self.op.is_network() {
                    return Err(WriteError::Invalid(format!(
                        "{:?} does not accept credentials",
                        self.op
                    )));
                }
                if u.is_empty() || p.is_empty() {
                    return Err(WriteError::Invalid(
                        "credentials must be non-empty when provided".to_string(),
                    ));
                }
            }
            _ => {
                return Err(WriteError::Invalid(
                    "credential_user and credential_password must be provided together".to_string(),
                ));
            }
        }

        let mut args: Vec<String> = Vec::new();
        let mut env: Vec<(String, String)> = Vec::new();
        let program = match backend {
            Backend::Git => "git",
            Backend::Svn => "svn",
            Backend::None => unreachable!(),
        };

        if backend == Backend::Git && self.op.is_network() {
            env.push(("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()));
            if let (Some(user), Some(password)) = (&self.credential_user, &self.credential_password)
            {
                // Pure child-environment credential passing: never in argv (`ps`) or on disk.
                env.push(("VP_GIT_USERNAME".to_string(), user.clone()));
                env.push(("VP_GIT_PASSWORD".to_string(), password.clone()));
                args.push("-c".to_string());
                args.push("credential.helper=".to_string());
                args.push("-c".to_string());
                args.push(
                    "credential.helper=!f() { if [ \"$1\" = get ]; then printf 'username=%s\\npassword=%s\\n' \"$VP_GIT_USERNAME\" \"$VP_GIT_PASSWORD\"; fi; }; f"
                        .to_string(),
                );
            }
        }

        if !matches!(self.op, WriteOp::GitContinue | WriteOp::GitAbort) {
            args.push(self.op.subcommand().to_string());
        }
        let svn_paths = || {
            self.paths.iter().map(|p| {
                if p.contains('@') {
                    format!("{p}@")
                } else {
                    p.clone()
                }
            })
        };
        match self.op {
            WriteOp::GitStage | WriteOp::GitDiscard => {
                args.push("--".to_string());
                args.extend(self.paths.iter().cloned());
            }
            WriteOp::GitUnstage => {
                args.push("HEAD".to_string());
                args.push("--".to_string());
                args.extend(self.paths.iter().cloned());
            }
            WriteOp::GitCommit => {
                args.push("-m".to_string());
                args.push(
                    self.message
                        .as_deref()
                        .unwrap_or_default()
                        .trim()
                        .to_string(),
                );
                if let Some(author) = self
                    .author
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    args.push(format!("--author={author}"));
                }
                if self.amend {
                    args.push("--amend".to_string());
                }
                if !self.paths.is_empty() {
                    args.push("--".to_string());
                    args.extend(self.paths.iter().cloned());
                }
            }
            WriteOp::GitFetch => {
                if let Some(remote) = self.target.as_deref() {
                    validate_ref(remote, "remote").map_err(WriteError::Invalid)?;
                    args.push(remote.to_string());
                }
            }
            WriteOp::GitPull => {
                args.push("--ff-only".to_string());
                if let Some(remote) = self.target.as_deref() {
                    validate_ref(remote, "remote").map_err(WriteError::Invalid)?;
                    args.push(remote.to_string());
                }
                if let Some(branch) = self.name.as_deref() {
                    validate_ref(branch, "branch").map_err(WriteError::Invalid)?;
                    args.push(branch.to_string());
                }
            }
            WriteOp::GitPush => {
                if self.set_upstream {
                    args.push("--set-upstream".to_string());
                }
                if let Some(remote) = self.target.as_deref() {
                    validate_ref(remote, "remote").map_err(WriteError::Invalid)?;
                    args.push(remote.to_string());
                }
                if let Some(branch) = self.name.as_deref() {
                    validate_ref(branch, "branch").map_err(WriteError::Invalid)?;
                    args.push(branch.to_string());
                }
            }
            WriteOp::GitBranchCreate => {
                let name = self
                    .name
                    .as_deref()
                    .ok_or_else(|| WriteError::Invalid("branch name required".to_string()))?;
                validate_ref(name, "branch").map_err(WriteError::Invalid)?;
                args.push(name.to_string());
                if let Some(start) = self.target.as_deref() {
                    validate_ref(start, "start point").map_err(WriteError::Invalid)?;
                    args.push(start.to_string());
                }
            }
            WriteOp::GitBranchSwitch | WriteOp::GitCheckout => {
                let name = self
                    .name
                    .as_deref()
                    .or(self.target.as_deref())
                    .ok_or_else(|| WriteError::Invalid("ref name required".to_string()))?;
                validate_ref(name, "ref").map_err(WriteError::Invalid)?;
                args.push(name.to_string());
                // Trailing `--` disambiguates `<branch>` as a tree-ish ref (Git 1.5+ / CentOS 7
                // compatible) so Git never falls back to `git checkout <file>` and silently
                // discards unstaged edits to a tracked file sharing the same name.
                args.push("--".to_string());
            }
            WriteOp::GitBranchDelete => {
                let name = self
                    .name
                    .as_deref()
                    .ok_or_else(|| WriteError::Invalid("branch name required".to_string()))?;
                validate_ref(name, "branch").map_err(WriteError::Invalid)?;
                args.push("-d".to_string());
                args.push(name.to_string());
            }
            WriteOp::GitBranchRename => {
                let old_name = self.name.as_deref().ok_or_else(|| {
                    WriteError::Invalid("existing branch name required".to_string())
                })?;
                let new_name = self
                    .target
                    .as_deref()
                    .ok_or_else(|| WriteError::Invalid("new branch name required".to_string()))?;
                validate_ref(old_name, "branch").map_err(WriteError::Invalid)?;
                validate_ref(new_name, "new branch").map_err(WriteError::Invalid)?;
                args.push("-m".to_string());
                args.push(old_name.to_string());
                args.push(new_name.to_string());
            }
            WriteOp::GitTagCreate => {
                let name = self
                    .name
                    .as_deref()
                    .ok_or_else(|| WriteError::Invalid("tag name required".to_string()))?;
                validate_ref(name, "tag").map_err(WriteError::Invalid)?;
                args.push(name.to_string());
                if let Some(target) = self.target.as_deref().filter(|s| !s.trim().is_empty()) {
                    validate_ref(target, "target").map_err(WriteError::Invalid)?;
                    args.push(target.to_string());
                }
            }
            WriteOp::GitTagDelete => {
                let name = self
                    .name
                    .as_deref()
                    .ok_or_else(|| WriteError::Invalid("tag name required".to_string()))?;
                validate_ref(name, "tag").map_err(WriteError::Invalid)?;
                args.push("-d".to_string());
                args.push(name.to_string());
            }
            WriteOp::GitRemoteAdd | WriteOp::GitRemoteSetUrl => {
                let name = self
                    .name
                    .as_deref()
                    .ok_or_else(|| WriteError::Invalid("remote name required".to_string()))?;
                let url = self
                    .target
                    .as_deref()
                    .ok_or_else(|| WriteError::Invalid("remote URL required".to_string()))?;
                validate_ref(name, "remote").map_err(WriteError::Invalid)?;
                validate_ref(url, "remote URL").map_err(WriteError::Invalid)?;
                args.push(if self.op == WriteOp::GitRemoteAdd {
                    "add".to_string()
                } else {
                    "set-url".to_string()
                });
                args.push(name.to_string());
                args.push(url.to_string());
            }
            WriteOp::GitRemoteRemove => {
                let name = self
                    .name
                    .as_deref()
                    .ok_or_else(|| WriteError::Invalid("remote name required".to_string()))?;
                validate_ref(name, "remote").map_err(WriteError::Invalid)?;
                args.push("remove".to_string());
                args.push(name.to_string());
            }
            WriteOp::GitSetUpstream => {
                let upstream = self
                    .target
                    .as_deref()
                    .ok_or_else(|| WriteError::Invalid("upstream ref required".to_string()))?;
                validate_ref(upstream, "upstream").map_err(WriteError::Invalid)?;
                args.push(format!("--set-upstream-to={upstream}"));
                if let Some(branch) = self.name.as_deref().filter(|s| !s.trim().is_empty()) {
                    validate_ref(branch, "branch").map_err(WriteError::Invalid)?;
                    args.push(branch.to_string());
                }
            }
            WriteOp::GitMerge | WriteOp::GitRebase | WriteOp::GitCherryPick => {
                let target = self
                    .target
                    .as_deref()
                    .or(self.name.as_deref())
                    .ok_or_else(|| WriteError::Invalid("target ref required".to_string()))?;
                validate_ref(target, "target").map_err(WriteError::Invalid)?;
                args.push(target.to_string());
            }
            WriteOp::GitRevert => {
                let target = self
                    .target
                    .as_deref()
                    .or(self.name.as_deref())
                    .ok_or_else(|| WriteError::Invalid("commit ref required".to_string()))?;
                validate_ref(target, "commit").map_err(WriteError::Invalid)?;
                args.push("--no-edit".to_string());
                args.push(target.to_string());
            }
            WriteOp::GitContinue => {
                let op_kind = self.target.as_deref().unwrap_or("merge");
                match op_kind {
                    "merge" => {
                        args.push("commit".to_string());
                        args.push("--no-edit".to_string());
                    }
                    "rebase" | "cherry-pick" | "revert" => {
                        args.push(op_kind.to_string());
                        args.push("--continue".to_string());
                    }
                    other => {
                        return Err(WriteError::Invalid(format!(
                            "unsupported continue operation '{other}'"
                        )));
                    }
                }
            }
            WriteOp::GitAbort => {
                let op_kind = self.target.as_deref().unwrap_or("merge");
                match op_kind {
                    "merge" | "rebase" | "cherry-pick" | "revert" => {
                        args.push(op_kind.to_string());
                        args.push("--abort".to_string());
                    }
                    other => {
                        return Err(WriteError::Invalid(format!(
                            "unsupported abort operation '{other}'"
                        )));
                    }
                }
            }
            WriteOp::GitStashSave => {
                args.push("push".to_string());
                if let Some(msg) = self
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    args.push("-m".to_string());
                    args.push(msg.to_string());
                }
            }
            WriteOp::GitStashPop | WriteOp::GitStashApply | WriteOp::GitStashDrop => {
                let sub = match self.op {
                    WriteOp::GitStashPop => "pop",
                    WriteOp::GitStashApply => "apply",
                    WriteOp::GitStashDrop => "drop",
                    _ => unreachable!(),
                };
                args.push(sub.to_string());
                if let Some(stash_ref) = self.target.as_deref().filter(|s| !s.trim().is_empty()) {
                    validate_ref(stash_ref, "stash ref").map_err(WriteError::Invalid)?;
                    args.push(stash_ref.to_string());
                }
            }
            WriteOp::GitReset => {
                let mode = self.mode.as_deref().unwrap_or("mixed").trim();
                if !matches!(mode, "soft" | "mixed" | "hard") {
                    return Err(WriteError::Invalid(
                        "reset mode must be soft, mixed, or hard".to_string(),
                    ));
                }
                let target = self.target.as_deref().unwrap_or("HEAD");
                validate_ref(target, "target").map_err(WriteError::Invalid)?;
                args.push(format!("--{mode}"));
                args.push(target.to_string());
            }
            WriteOp::GitClean => {
                args.push("-f".to_string());
                args.push("--".to_string());
                args.extend(self.paths.iter().cloned());
            }
            WriteOp::SvnChangelist => {
                args.push("--non-interactive".into());
                if self.mode.as_deref() == Some("remove") {
                    args.push("--remove".into());
                } else {
                    let name = self.name.as_deref().unwrap_or("").trim();
                    if name.is_empty()
                        || name.starts_with('-')
                        || name.chars().any(char::is_control)
                    {
                        return Err(WriteError::Invalid("Invalid changelist name".into()));
                    }
                    args.push(name.into());
                }
                args.push("--".into());
                args.extend(self.paths.iter().map(|p| format!("{p}@")));
            }
            WriteOp::SvnMove => {
                let target = self.target.as_deref().unwrap_or("");
                validate_rel_path(target).map_err(WriteError::Invalid)?;
                if self.paths.len() != 1
                    || target.contains("://")
                    || target.starts_with("^/")
                    || working_tree.join(target).exists()
                {
                    return Err(WriteError::Invalid(
                        "Choose one file and a new local path".into(),
                    ));
                }
                args.extend([
                    "--non-interactive".into(),
                    "--".into(),
                    format!("{}@", self.paths[0]),
                    target.into(),
                ]);
            }
            WriteOp::SvnIgnore => {
                if self.paths.len() != 1 {
                    return Err(WriteError::Invalid("Choose one file to ignore".into()));
                }
                let parent = Path::new(&self.paths[0])
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .unwrap_or(Path::new("."));
                let value = self
                    .message
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| WriteError::Invalid("Missing ignore property".into()))?;
                args.extend([
                    "--non-interactive".into(),
                    "--".into(),
                    "svn:ignore".into(),
                    value.into(),
                    format!("{}@", parent.display()),
                ]);
            }
            WriteOp::SvnBranch | WriteOp::SvnSwitch | WriteOp::SvnMerge | WriteOp::SvnCheckout => {
                let target = self.target.as_deref().unwrap_or("").trim();
                validate_ref(target, "SVN target").map_err(WriteError::Invalid)?;
                args.extend(["--non-interactive".into(), "--no-auth-cache".into()]);
                if self.op != WriteOp::SvnMerge {
                    args.push("--ignore-externals".into());
                }
                if self.op == WriteOp::SvnCheckout {
                    crate::svn::validate_url(target).map_err(WriteError::Invalid)?;
                } else {
                    let Some(path) = target.strip_prefix("^/") else {
                        return Err(WriteError::Invalid(
                            "Use a repository-relative ^/ path".into(),
                        ));
                    };
                    validate_rel_path(path).map_err(WriteError::Invalid)?;
                    if path.contains(['@', '%', '?', '#', ':']) {
                        return Err(WriteError::Invalid("Use a plain repository path".into()));
                    }
                }
                if self.op == WriteOp::SvnBranch {
                    let source = self.name.as_deref().unwrap_or("");
                    crate::svn::validate_url(source).map_err(WriteError::Invalid)?;
                    args.extend([
                        "-m".into(),
                        self.message.clone().unwrap_or_default(),
                        "--parents".into(),
                        "--".into(),
                        format!("{source}@HEAD"),
                        target.into(),
                    ]);
                } else {
                    args.extend(["--".into(), target.into(), ".".into()]);
                }
            }
            WriteOp::SvnAdd => {
                args.push("--non-interactive".to_string());
                args.extend(svn_paths());
            }
            WriteOp::SvnCommit => {
                if !self.paths.is_empty() {
                    args.extend(["--depth".to_string(), "empty".to_string()]);
                }
                args.push("--non-interactive".to_string());
                args.push("--no-auth-cache".to_string());
                args.push("-m".to_string());
                args.push(
                    self.message
                        .as_deref()
                        .unwrap_or_default()
                        .trim()
                        .to_string(),
                );
                args.extend(svn_paths());
            }
            WriteOp::SvnUpdate => {
                args.push("--non-interactive".to_string());
                args.push("--no-auth-cache".to_string());
                args.extend(svn_paths());
            }
            WriteOp::SvnRevert | WriteOp::SvnRemove | WriteOp::SvnCleanup => {
                args.push("--non-interactive".to_string());
                args.extend(svn_paths());
            }
            WriteOp::SvnResolve => {
                let accept = self.mode.as_deref().unwrap_or("working").trim();
                if !matches!(accept, "working" | "mine-full" | "theirs-full" | "base") {
                    return Err(WriteError::Invalid(
                        "svn resolve mode must be working, mine-full, theirs-full, or base"
                            .to_string(),
                    ));
                }
                args.push("--non-interactive".to_string());
                args.push(format!("--accept={accept}"));
                args.extend(svn_paths());
            }
            WriteOp::SvnLock => {
                args.push("--non-interactive".to_string());
                if let Some(msg) = self
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    args.push("-m".to_string());
                    args.push(msg.to_string());
                }
                args.extend(svn_paths());
            }
            WriteOp::SvnUnlock => {
                args.push("--non-interactive".to_string());
                args.extend(svn_paths());
            }
        }

        ensure_write_allowed(program, &args).map_err(WriteError::Failed)?;
        Ok(WriteInvocation {
            program,
            working_tree,
            args,
            env,
        })
    }
}

pub trait WriteRunner {
    fn run_write(&self, inv: &WriteInvocation) -> Result<CommandOutput, String>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemWriteRunner;

impl WriteRunner for SystemWriteRunner {
    fn run_write(&self, inv: &WriteInvocation) -> Result<CommandOutput, String> {
        ensure_write_allowed(inv.program, &inv.args)?;
        let mut cmd = Command::new(inv.program);
        cmd.current_dir(&inv.working_tree)
            .args(&inv.args)
            .env_remove("LD_LIBRARY_PATH");
        for (k, v) in &inv.env {
            cmd.env(k, v);
        }
        let out = cmd
            .output()
            .map_err(|e| format!("cannot run {}: {e}", inv.program))?;
        Ok(CommandOutput {
            success: out.status.success(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        })
    }
}

/// Executes a validated write request, redacting any password from captured output.
pub fn execute_write<R: WriteRunner>(
    req: &WriteRequest,
    runner: &R,
) -> Result<WriteOutcome, WriteError> {
    let inv = req.invocation()?;
    let mut out = runner.run_write(&inv).map_err(WriteError::Failed)?;
    if let Some(secret) = req.credential_password.as_deref().filter(|s| !s.is_empty()) {
        out.stdout = out.stdout.replace(secret, "<redacted>");
        out.stderr = out.stderr.replace(secret, "<redacted>");
    }
    Ok(WriteOutcome {
        backend: req.op.backend(),
        op: req.op,
        success: out.success,
        stdout: out.stdout,
        stderr: out.stderr,
    })
}
