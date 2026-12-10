//! Engine-neutral dual coordinate system:
//! - [`SourceSpan1Based`]: 1-based line, 1-based UTF-8 byte column (compiler/EDA backend convention).
//! - [`LspRange0Based`]: 0-based line, 0-based UTF-16 code-unit column (LSP 3.17 / Monaco convention).

use serde::{Deserialize, Serialize};
use std::fmt;

/// Error returned when constructing a [`SourceSpan1Based`] with inverted start/end ordering.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InvalidSourceSpan {
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
}

impl fmt::Display for InvalidSourceSpan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "invalid 1-based source span ({}:{}..{}:{})",
            self.start_line, self.start_col, self.end_line, self.end_col
        )
    }
}

impl std::error::Error for InvalidSourceSpan {}

/// 1-based line and 1-based UTF-8 byte column span (`eda-1based-utf8`).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SourceSpan1Based {
    pub file: String,
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
}

impl SourceSpan1Based {
    /// Creates a validated 1-based source span (`start >= 1`, `start <= end`).
    pub fn new(
        file: impl Into<String>,
        start_line: u32,
        start_col: u32,
        end_line: u32,
        end_col: u32,
    ) -> Result<Self, InvalidSourceSpan> {
        let span = Self {
            file: file.into(),
            start_line,
            start_col,
            end_line,
            end_col,
        };
        if span.is_valid() {
            Ok(span)
        } else {
            Err(InvalidSourceSpan {
                start_line,
                start_col,
                end_line,
                end_col,
            })
        }
    }

    /// Creates a clamped 1-based span ensuring `line >= 1`, `col >= 1`, and `start <= end`.
    #[must_use]
    pub fn clamped(
        file: impl Into<String>,
        start_line: u32,
        start_col: u32,
        end_line: u32,
        end_col: u32,
    ) -> Self {
        let s_line = start_line.max(1);
        let s_col = start_col.max(1);
        let mut e_line = end_line.max(s_line);
        let mut e_col = end_col.max(1);
        if e_line == s_line && e_col < s_col {
            e_col = s_col;
        } else if e_line < s_line {
            e_line = s_line;
            e_col = s_col;
        }
        Self {
            file: file.into(),
            start_line: s_line,
            start_col: s_col,
            end_line: e_line,
            end_col: e_col,
        }
    }

    /// Returns `true` when line/col are >= 1 and `start <= end`.
    #[must_use]
    pub fn is_valid(&self) -> bool {
        self.start_line >= 1
            && self.start_col >= 1
            && self.end_line >= 1
            && self.end_col >= 1
            && (self.start_line < self.end_line
                || (self.start_line == self.end_line && self.start_col <= self.end_col))
    }
}

/// 0-based LSP position (`line`, UTF-16 `character`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct LspPosition0Based {
    pub line: u32,
    pub character: u32,
}

/// 0-based LSP range (`lsp-0based-utf16`).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct LspRange0Based {
    pub uri: String,
    pub start: LspPosition0Based,
    pub end: LspPosition0Based,
}

/// Converts a 1-based UTF-8 byte column within `line_text` into a 0-based UTF-16 code-unit offset.
///
/// Out-of-bounds columns clamp to the end of the line; mid-character byte offsets snap to the
/// enclosing character boundary.
#[must_use]
pub fn utf8_col1_to_utf16_col0(line_text: &str, col1_utf8: u32) -> u32 {
    let target_byte = (col1_utf8.saturating_sub(1) as usize).min(line_text.len());
    let mut utf16_units = 0u32;
    for (byte_idx, ch) in line_text.char_indices() {
        if byte_idx >= target_byte {
            break;
        }
        utf16_units += ch.len_utf16() as u32;
    }
    utf16_units
}

/// Converts a 0-based UTF-16 code-unit offset within `line_text` into a 1-based UTF-8 byte column.
///
/// Out-of-bounds offsets clamp to `line_text.len() + 1`.
#[must_use]
pub fn utf16_col0_to_utf8_col1(line_text: &str, col0_utf16: u32) -> u32 {
    let mut seen_utf16 = 0u32;
    for (byte_idx, ch) in line_text.char_indices() {
        if seen_utf16 >= col0_utf16 {
            return (byte_idx as u32) + 1;
        }
        seen_utf16 += ch.len_utf16() as u32;
    }
    (line_text.len() as u32) + 1
}

/// Converts a 1-based UTF-8 byte span into a 0-based UTF-16 LSP range using `get_line` (1-based line lookup).
#[must_use]
pub fn span_to_lsp_range<'a, F>(
    span: &SourceSpan1Based,
    uri: impl Into<String>,
    mut get_line: F,
) -> LspRange0Based
where
    F: FnMut(u32) -> Option<&'a str>,
{
    let start_char = match get_line(span.start_line) {
        Some(line) => utf8_col1_to_utf16_col0(line, span.start_col),
        None => span.start_col.saturating_sub(1),
    };
    let end_char = match get_line(span.end_line) {
        Some(line) => utf8_col1_to_utf16_col0(line, span.end_col),
        None => span.end_col.saturating_sub(1),
    };
    LspRange0Based {
        uri: uri.into(),
        start: LspPosition0Based {
            line: span.start_line.saturating_sub(1),
            character: start_char,
        },
        end: LspPosition0Based {
            line: span.end_line.saturating_sub(1),
            character: end_char,
        },
    }
}

/// Converts a 0-based UTF-16 LSP range into a 1-based UTF-8 byte span using `get_line` (0-based line lookup).
#[must_use]
pub fn lsp_range_to_span<'a, F>(
    range: &LspRange0Based,
    file: impl Into<String>,
    mut get_line: F,
) -> SourceSpan1Based
where
    F: FnMut(u32) -> Option<&'a str>,
{
    let start_col = match get_line(range.start.line) {
        Some(line) => utf16_col0_to_utf8_col1(line, range.start.character),
        None => range.start.character + 1,
    };
    let end_col = match get_line(range.end.line) {
        Some(line) => utf16_col0_to_utf8_col1(line, range.end.character),
        None => range.end.character + 1,
    };
    SourceSpan1Based::clamped(
        file,
        range.start.line + 1,
        start_col,
        range.end.line + 1,
        end_col,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_and_tab_roundtrip() {
        let line = "\tassign res_o = a_i + b_i;";
        // 'r' in res_o is at byte index 8 (1-based col 9) and UTF-16 offset 8.
        assert_eq!(utf8_col1_to_utf16_col0(line, 9), 8);
        assert_eq!(utf16_col0_to_utf8_col1(line, 8), 9);
    }

    #[test]
    fn cjk_comment_before_signal_preserves_exact_column() {
        // Each CJK char is 3 UTF-8 bytes and 1 UTF-16 code unit.
        let line = "/* 中文注释 */ wire [7:0] data_bus;";
        let byte_idx = line.find("data_bus").expect("data_bus exists");
        let col1_utf8 = (byte_idx as u32) + 1;
        // "/* " (3) + 4 CJK chars (4 UTF-16, 12 UTF-8) + " */ wire [7:0] " (15) = 22 UTF-16
        assert_eq!(col1_utf8, 31);
        let col0_utf16 = utf8_col1_to_utf16_col0(line, col1_utf8);
        assert_eq!(col0_utf16, 22);
        assert_eq!(utf16_col0_to_utf8_col1(line, col0_utf16), col1_utf8);
    }

    #[test]
    fn four_byte_emoji_surrogate_pair_roundtrip() {
        // '🚀' is 4 UTF-8 bytes and 2 UTF-16 code units.
        let line = "// 🚀 clk_i";
        let byte_idx = line.find("clk_i").expect("clk_i exists");
        let col1_utf8 = (byte_idx as u32) + 1; // 3 + 4 + 1 = 8 -> 1-based 9
        assert_eq!(col1_utf8, 9);
        let col0_utf16 = utf8_col1_to_utf16_col0(line, col1_utf8); // 3 + 2 + 1 = 6
        assert_eq!(col0_utf16, 6);
        assert_eq!(utf16_col0_to_utf8_col1(line, col0_utf16), col1_utf8);
    }

    #[test]
    fn multiline_span_conversion_roundtrip() {
        let lines = [
            "module alu; // 算术单元",
            "  /* 信号 */ logic [31:0] acc_q;",
        ];
        let start_b = lines[1].find("acc_q").expect("acc_q");
        let end_b = start_b + "acc_q".len();
        let span = SourceSpan1Based::new(
            "/rtl/alu.sv",
            2,
            (start_b as u32) + 1,
            2,
            (end_b as u32) + 1,
        )
        .expect("valid span");

        let range = span_to_lsp_range(&span, "file:///rtl/alu.sv", |l1| {
            lines.get((l1 - 1) as usize).copied()
        });
        assert_eq!(range.start.line, 1);
        assert_eq!(range.end.line, 1);
        assert_eq!(range.end.character - range.start.character, 5);

        let back = lsp_range_to_span(&range, "/rtl/alu.sv", |l0| lines.get(l0 as usize).copied());
        assert_eq!(back, span);
    }
}
