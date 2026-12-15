//! Engine-neutral pure-Rust host supervisor for VPlatform.
//!
//! Responsibilities:
//! - Offline 3-tier `plugin.toml` discovery (`discovery`)
//! - Dual-environment isolation (`PlatformBundledEnv` vs `HostCleanEnv`) (`env_isolation`)
//! - Zero-port Unix Domain Socket / stdio multiplexed daemon supervision (`supervisor`)
//! - Process-group-isolated task runner with binary output streaming (`tasks`)
//! - Dual-channel JSON-RPC 2.0 + binary framing host server (`server`)

#![deny(unsafe_code)]

mod daemon_rpc;
pub mod discovery;
pub mod env_isolation;
mod processes;
pub mod pty;
pub mod server;
mod streams;
pub mod supervisor;
pub mod sys_unix;
pub mod tasks;
mod text_encoding;

/// Current host SemVer version string.
pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");
