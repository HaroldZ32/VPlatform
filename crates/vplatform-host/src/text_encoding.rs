//! Source files are transported as Unicode. Never substitute malformed bytes or
//! unrepresentable characters, since a later save would silently corrupt RTL.
use encoding_rs::{GB18030, GBK, UTF_8, UTF_16BE, UTF_16LE};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TextEncoding {
    #[default]
    #[serde(rename = "utf-8")]
    Utf8,
    #[serde(rename = "utf-8-bom")]
    Utf8Bom,
    #[serde(rename = "utf-16le")]
    Utf16Le,
    #[serde(rename = "utf-16be")]
    Utf16Be,
    Gbk,
    Gb18030,
}

impl TextEncoding {
    pub(crate) fn requested(params: &Value) -> Result<Option<Self>, (i32, String)> {
        params
            .get("encoding")
            .map(|v| {
                serde_json::from_value(v.clone())
                    .map_err(|_| (-32602, "Unsupported text encoding".into()))
            })
            .transpose()
    }

    fn signature(self) -> &'static [u8] {
        match self {
            Self::Utf8Bom => b"\xef\xbb\xbf",
            Self::Utf16Le => b"\xff\xfe",
            Self::Utf16Be => b"\xfe\xff",
            _ => &[],
        }
    }

    pub(crate) fn decode(
        bytes: &[u8],
        requested: Option<Self>,
    ) -> Result<(Self, bool, Cow<'_, str>), &'static str> {
        let mut encoding = requested.unwrap_or_else(|| {
            if bytes.starts_with(Self::Utf16Le.signature()) {
                Self::Utf16Le
            } else if bytes.starts_with(Self::Utf16Be.signature()) {
                Self::Utf16Be
            } else if bytes.starts_with(Self::Utf8Bom.signature())
                || std::str::from_utf8(bytes).is_ok()
            {
                Self::Utf8
            } else {
                Self::Gb18030
            }
        });
        if matches!(encoding, Self::Utf8 | Self::Utf8Bom) {
            encoding = if bytes.starts_with(Self::Utf8Bom.signature()) {
                Self::Utf8Bom
            } else {
                Self::Utf8
            };
        }
        let signature = encoding.signature();
        let has_bom = !signature.is_empty() && bytes.starts_with(signature);
        let body = &bytes[if has_bom { signature.len() } else { 0 }..];
        let decoder = match encoding {
            Self::Utf8 | Self::Utf8Bom => UTF_8,
            Self::Utf16Le => UTF_16LE,
            Self::Utf16Be => UTF_16BE,
            Self::Gbk | Self::Gb18030 => GB18030,
        };
        let text = decoder
            .decode_without_bom_handling_and_without_replacement(body)
            .ok_or("Invalid byte sequence. Reopen with another encoding.")?;
        // The WHATWG decoder accepts GB18030 four-byte sequences for GBK too.
        // Only auto-select GBK for files that round-trip exactly in that encoding.
        if matches!(encoding, Self::Gbk | Self::Gb18030) {
            if requested != Some(Self::Gb18030)
                && Self::Gbk.encode(&text, None).is_ok_and(|b| b == body)
            {
                encoding = Self::Gbk;
            } else if encoding == Self::Gbk
                || !Self::Gb18030.encode(&text, None).is_ok_and(|b| b == body)
            {
                return Err("Text cannot be decoded losslessly. Reopen with another encoding.");
            }
        }
        Ok((encoding, has_bom, text))
    }

    pub(crate) fn encode(
        self,
        text: &str,
        bom: Option<bool>,
    ) -> Result<Cow<'_, [u8]>, &'static str> {
        let bytes = match self {
            Self::Utf8 => return Ok(Cow::Borrowed(text.as_bytes())),
            Self::Utf8Bom => [self.signature(), text.as_bytes()].concat(),
            Self::Utf16Le | Self::Utf16Be => {
                let mut bytes = Vec::with_capacity(text.len() + 2);
                if bom.unwrap_or(true) {
                    bytes.extend_from_slice(self.signature());
                }
                for unit in text.encode_utf16() {
                    let pair = if self == Self::Utf16Le {
                        unit.to_le_bytes()
                    } else {
                        unit.to_be_bytes()
                    };
                    bytes.extend_from_slice(&pair);
                }
                bytes
            }
            Self::Gbk | Self::Gb18030 => {
                let encoder = if self == Self::Gbk { GBK } else { GB18030 };
                let (bytes, _, errors) = encoder.encode(text);
                if errors
                    || encoder
                        .decode_without_bom_handling_and_without_replacement(&bytes)
                        .as_deref()
                        != Some(text)
                {
                    return Err(
                        "Some characters cannot be saved in this encoding. Choose UTF-8 or GB18030.",
                    );
                }
                return Ok(bytes);
            }
        };
        Ok(Cow::Owned(bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::TextEncoding::*;

    #[test]
    fn no_substitution_or_surrogate_loss() {
        for format in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gb18030] {
            let text = "// 测试🧪\r\n";
            let bytes = format.encode(text, None).unwrap();
            let (actual, bom, decoded) = super::TextEncoding::decode(&bytes, None).unwrap();
            assert_eq!(actual, format);
            assert_eq!(decoded, text);
            assert_eq!(bom, !format.signature().is_empty());
        }
        for format in [Utf16Le, Utf16Be] {
            let bytes = format.encode("中文", Some(false)).unwrap();
            let (_, bom, text) = super::TextEncoding::decode(&bytes, Some(format)).unwrap();
            assert!(!bom);
            assert_eq!(text, "中文");
        }
        assert!(super::TextEncoding::decode(&[0xff, 0xfe, 1], None).is_err());
        assert!(super::TextEncoding::decode(&[0xff], Some(Utf8)).is_err());
        assert!(Gbk.encode("🧪", None).is_err());
    }
}
