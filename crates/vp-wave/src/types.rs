//! Core engine-neutral data types, 4-state/9-state value formatting, and RTL <-> Wave scope mapping.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use thiserror::Error;
use vp_protocol::ExecEnvMode;

#[derive(Debug, Error)]
pub enum WaveError {
    #[error("waveform I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("waveform parse error: {0}")]
    Parse(String),
    #[error("waveform session not found: '{0}'")]
    SessionNotFound(String),
    #[error("unsupported or invalid waveform request: {0}")]
    InvalidRequest(String),
    #[error("external waveform backend '{backend}' failed: {message}")]
    ExternalBackend { backend: String, message: String },
    #[error("LOD frame encoding/decoding error: {0}")]
    LodCodec(String),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ValueFormat {
    #[default]
    Auto,
    Bin,
    Hex,
    Unsigned,
    Signed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScopePrefixMap {
    pub rtl_prefix: String,
    pub wave_prefix: String,
}

impl ScopePrefixMap {
    /// Maps an RTL hierarchical path (e.g. `soc_top.u_alu.y[7:0]`) to a waveform hierarchy path
    /// (e.g. `tb_top.dut.u_alu.y[7:0]`) without corrupting sibling prefixes like `soc_top_2`.
    #[must_use]
    pub fn rtl_to_wave(&self, rtl_path: &str) -> String {
        remap_prefix(rtl_path, &self.rtl_prefix, &self.wave_prefix)
    }

    /// Maps a waveform hierarchy path back to canonical RTL hierarchy path.
    #[must_use]
    pub fn wave_to_rtl(&self, wave_path: &str) -> String {
        remap_prefix(wave_path, &self.wave_prefix, &self.rtl_prefix)
    }
}

fn remap_prefix(path: &str, from_prefix: &str, to_prefix: &str) -> String {
    let from = from_prefix.trim_matches('.');
    let to = to_prefix.trim_matches('.');
    if from.is_empty() {
        return if to.is_empty() {
            path.to_string()
        } else {
            format!("{to}.{path}")
        };
    }
    if path == from {
        return to.to_string();
    }
    if let Some(rest) = path.strip_prefix(from)
        && (rest.starts_with('.') || rest.starts_with('['))
    {
        if to.is_empty() {
            return rest.trim_start_matches('.').to_string();
        }
        return format!("{to}{rest}");
    }
    path.to_string()
}

/// Optional bit slice parsed from a signal query such as `top.u_alu.y[7:4]` or `top.u_alu.y[3]`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BitSliceQuery {
    pub msb: i64,
    pub lsb: i64,
}

/// Splits `top.u_alu.y[7:4]` into `("top.u_alu.y", Some(BitSliceQuery { msb: 7, lsb: 4 }))`.
#[must_use]
pub fn split_signal_bit_slice(path: &str) -> (&str, Option<BitSliceQuery>) {
    let trimmed = path.trim();
    let Some(open) = trimmed.rfind('[') else {
        return (trimmed, None);
    };
    if !trimmed.ends_with(']') || open == 0 {
        return (trimmed, None);
    }
    let inside = &trimmed[open + 1..trimmed.len() - 1];
    let slice = if let Some((hi, lo)) = inside.split_once(':') {
        match (hi.trim().parse::<i64>(), lo.trim().parse::<i64>()) {
            (Ok(msb), Ok(lsb)) => Some(BitSliceQuery { msb, lsb }),
            _ => None,
        }
    } else {
        inside
            .trim()
            .parse::<i64>()
            .ok()
            .map(|idx| BitSliceQuery { msb: idx, lsb: idx })
    };
    match slice {
        Some(s) => (&trimmed[..open], Some(s)),
        None => (trimmed, None),
    }
}

impl BitSliceQuery {
    fn positions(self, width: usize, var_range: Option<(i64, i64)>) -> Option<(usize, usize)> {
        let (first, last) = match var_range {
            Some(range) => range,
            None => (i64::try_from(width.checked_sub(1)?).ok()?, 0),
        };
        let to_position = |index: i64| {
            if !(first.min(last)..=first.max(last)).contains(&index) {
                return None;
            }
            let offset = usize::try_from(first.abs_diff(index)).ok()?;
            (offset < width).then_some(offset)
        };
        Some((to_position(self.msb)?, to_position(self.lsb)?))
    }

    pub(crate) fn width(self, width: u32, var_range: Option<(i64, i64)>) -> Option<u32> {
        let (start, end) = self.positions(width as usize, var_range)?;
        u32::try_from(start.abs_diff(end) + 1).ok()
    }
}

/// Extracts a bit slice `[slice.msb:slice.lsb]` from an MSB-first bit string whose declared
/// index range is `var_range` (defaults to `[width-1 : 0]`).
#[must_use]
pub fn extract_bit_slice(
    bit_str: &str,
    var_range: Option<(i64, i64)>,
    slice: BitSliceQuery,
) -> Option<String> {
    let bits: Vec<char> = bit_str.chars().collect();
    let (start, end) = slice.positions(bits.len(), var_range)?;
    let value = if start <= end {
        bits[start..=end].iter().collect()
    } else {
        bits[end..=start].iter().rev().collect()
    };
    Some(value)
}

/// Formats an MSB-first 4-state/9-state logic bit string according to `ValueFormat`.
#[must_use]
pub fn format_logic_bits(raw_bits: &str, width: u32, format: ValueFormat) -> String {
    let cleaned = raw_bits.trim();
    if cleaned.is_empty() {
        return "X".to_string();
    }
    let upper = cleaned.to_ascii_uppercase();
    if width <= 1 || upper.len() == 1 {
        return upper;
    }

    match format {
        ValueFormat::Bin => format!("0b{upper}"),
        ValueFormat::Hex | ValueFormat::Auto => format_4state_hex(&upper),
        ValueFormat::Unsigned => {
            if upper.len() <= 128 && upper.bytes().all(|b| b == b'0' || b == b'1') {
                u128::from_str_radix(&upper, 2)
                    .map(|v| v.to_string())
                    .unwrap_or_else(|_| format_4state_hex(&upper))
            } else {
                format_4state_hex(&upper)
            }
        }
        ValueFormat::Signed => {
            if upper.len() <= 128
                && upper.bytes().all(|b| b == b'0' || b == b'1')
                && let Ok(u) = u128::from_str_radix(&upper, 2)
            {
                let bits = upper.len() as u32;
                let signed = if bits < 128 && upper.starts_with('1') {
                    let sign_ext = (!0u128) << bits;
                    (u | sign_ext) as i128
                } else {
                    u as i128
                };
                return signed.to_string();
            }
            format_4state_hex(&upper)
        }
    }
}

/// Formats an MSB-first bit string into 4-state hexadecimal (`0x...`), preserving `X` and `Z`
/// nibbles so unknown/high-impedance bits are never masked.
#[must_use]
pub fn format_4state_hex(upper_bits: &str) -> String {
    let rem = upper_bits.len() % 4;
    let padded = if rem == 0 {
        upper_bits.to_string()
    } else {
        let pad_ch = match upper_bits.as_bytes()[0] {
            b'X' | b'U' | b'W' => 'X',
            b'Z' => 'Z',
            _ => '0',
        };
        let mut s = String::with_capacity(upper_bits.len() + (4 - rem));
        for _ in 0..(4 - rem) {
            s.push(pad_ch);
        }
        s.push_str(upper_bits);
        s
    };

    let mut hex = String::with_capacity(2 + padded.len() / 4);
    hex.push_str("0x");
    for chunk in padded.as_bytes().as_chunks::<4>().0 {
        if chunk.iter().all(|&b| b == b'0' || b == b'1') {
            let val = ((chunk[0] - b'0') << 3)
                | ((chunk[1] - b'0') << 2)
                | ((chunk[2] - b'0') << 1)
                | (chunk[3] - b'0');
            let digit = if val < 10 {
                (b'0' + val) as char
            } else {
                (b'A' + (val - 10)) as char
            };
            hex.push(digit);
        } else if chunk.iter().all(|&b| b == b'Z') {
            hex.push('Z');
        } else {
            hex.push('X');
        }
    }
    hex
}

#[must_use]
pub fn value_contains_xz(val: &str) -> bool {
    let s = val
        .strip_prefix("0x")
        .or_else(|| val.strip_prefix("0b"))
        .unwrap_or(val);
    s.bytes()
        .any(|b| matches!(b, b'x' | b'X' | b'z' | b'Z' | b'u' | b'U' | b'w' | b'W'))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WaveSummary {
    pub session_id: String,
    pub path: String,
    pub format: String,
    pub backend_id: String,
    pub timescale: String,
    pub timescale_fs: u64,
    pub timescale_ps: u64,
    pub min_time_ps: u64,
    pub max_time_ps: u64,
    pub scope_count: usize,
    pub signal_count: usize,
    pub index_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WaveScope {
    pub name: String,
    pub full_path: String,
    pub kind: String,
    pub children_count: usize,
    pub signal_count: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WaveSignalMeta {
    pub handle_id: u32,
    pub name: String,
    pub full_path: String,
    pub width: u32,
    pub var_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index_range: Option<(i64, i64)>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ViewportLodRequest {
    pub paths: Vec<String>,
    pub start_time_ps: u64,
    pub end_time_ps: u64,
    pub pixel_width: u32,
    #[serde(default)]
    pub scope_map: Option<ScopePrefixMap>,
    #[serde(default)]
    pub format: ValueFormat,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignalTrackTransitions {
    pub handle_id: u32,
    pub path: String,
    pub width: u32,
    pub initial_value: Option<String>,
    /// Chronological `(time_ps, formatted_value)` transitions strictly inside `(start_time_ps, end_time_ps]`.
    pub transitions: Vec<(u64, String)>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ExternalBackendSpec {
    pub id: String,
    pub extensions: Vec<String>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default = "default_host_clean")]
    pub env_mode: ExecEnvMode,
    #[serde(default)]
    pub extra_env: BTreeMap<String, String>,
}

fn default_host_clean() -> ExecEnvMode {
    ExecEnvMode::HostClean
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackendDescriptor {
    pub id: String,
    pub kind: String,
    pub extensions: Vec<String>,
    pub env_mode: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_prefix_mapping_avoids_partial_segment_collisions() {
        let map = ScopePrefixMap {
            rtl_prefix: "soc_top".to_string(),
            wave_prefix: "tb_top.dut".to_string(),
        };
        assert_eq!(map.rtl_to_wave("soc_top"), "tb_top.dut");
        assert_eq!(
            map.rtl_to_wave("soc_top.u_alu.y[7:0]"),
            "tb_top.dut.u_alu.y[7:0]"
        );
        assert_eq!(map.rtl_to_wave("soc_top_2.clk"), "soc_top_2.clk");
        assert_eq!(
            map.wave_to_rtl("tb_top.dut.u_alu.y[7:0]"),
            "soc_top.u_alu.y[7:0]"
        );
    }

    #[test]
    fn bit_slice_and_four_state_formatting_preserve_xz() {
        let (base, slice) = split_signal_bit_slice("top.u_alu.bus[7:4]");
        assert_eq!(base, "top.u_alu.bus");
        let s = slice.expect("slice parsed");
        assert_eq!((s.msb, s.lsb), (7, 4));
        assert_eq!(
            extract_bit_slice("1010xxxx", Some((7, 0)), s).as_deref(),
            Some("1010")
        );
        assert_eq!(format_logic_bits("1010xxxx", 8, ValueFormat::Hex), "0xAX");
        assert_eq!(format_logic_bits("zzzz0101", 8, ValueFormat::Hex), "0xZ5");
        assert_eq!(format_logic_bits("11111111", 8, ValueFormat::Signed), "-1");
        assert_eq!(
            format_logic_bits("11111111", 8, ValueFormat::Unsigned),
            "255"
        );
        assert_eq!(format_logic_bits("x", 1, ValueFormat::Auto), "X");
        assert!(value_contains_xz("0xAX"));
        assert!(!value_contains_xz("0xA5"));
    }
}
