//! Engine-neutral wire framing, CJK-safe dual coordinate conversion, and `plugin.toml`
//! manifest schema validation for VPlatform.

#![forbid(unsafe_code)]

pub mod coords;
pub mod framing;
pub mod manifest;

pub use coords::{
    InvalidSourceSpan, LspPosition0Based, LspRange0Based, SourceSpan1Based, lsp_range_to_span,
    span_to_lsp_range, utf8_col1_to_utf16_col0, utf16_col0_to_utf8_col1,
};
pub use framing::{
    BINARY_HEADER_BYTES, BinaryFrame, BinaryFrameHeader, CONTENT_TYPE_BINARY, FLAG_COMPRESSED_ZSTD,
    FLAG_END_OF_STREAM, FLAG_ERROR, MAX_BINARY_FRAME_BYTES, MAX_JSONRPC_FRAME_BYTES, MuxFrame,
    read_binary_frame, read_jsonrpc_frame, read_mux_frame, write_binary_frame, write_jsonrpc_frame,
    write_mux_binary, write_mux_control,
};
pub use manifest::{
    ActivationSpec, CommandContribution, ContributesSpec, DaemonFramingKind, DaemonManifest,
    DaemonTransportKind, EnginesSpec, ExecEnvMode, LanguageContribution, ManifestError,
    PLUGIN_MANIFEST_SCHEMA_VERSION, PluginKind, PluginManifest, PluginMeta, ServicesSpec,
    ToolManifest, WebEntrySpec,
};
