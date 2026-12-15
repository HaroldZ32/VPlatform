//! Dual-channel framing primitives:
//! 1. Control channel: JSON-RPC 2.0 with LSP-compatible `Content-Length` headers.
//! 2. Binary channel: 9-byte little-endian header `[stream_id: u32][flags: u8][payload_len: u32]`.

use serde_json::Value;
use std::io::{self, BufRead, Read, Write};

/// Fixed binary frame header size in bytes.
pub const BINARY_HEADER_BYTES: usize = 9;

/// Maximum permitted JSON-RPC message payload (64 MiB).
pub const MAX_JSONRPC_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// Maximum permitted binary stream frame payload (64 MiB).
pub const MAX_BINARY_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// Binary frame flag: marks final chunk of a stream.
pub const FLAG_END_OF_STREAM: u8 = 0x01;

/// Binary frame flag: marks an error payload on the stream.
pub const FLAG_ERROR: u8 = 0x02;

/// Binary frame flag: marks a zstd-compressed payload.
pub const FLAG_COMPRESSED_ZSTD: u8 = 0x04;

/// MIME Content-Type identifying a multiplexed binary frame on a single-stdio tunnel (`--stdio-mux`).
pub const CONTENT_TYPE_BINARY: &str = "application/vnd.vplatform.binary";

/// Multiplexed frame carried over single-channel stdio transports (e.g. `ssh -T ... serve --stdio-mux`).
#[derive(Clone, Debug, PartialEq)]
pub enum MuxFrame {
    Control(Value),
    Binary(BinaryFrame),
}

/// 9-byte little-endian header for zero-copy binary streaming channels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BinaryFrameHeader {
    pub stream_id: u32,
    pub flags: u8,
    pub payload_len: u32,
}

impl BinaryFrameHeader {
    /// Encodes this header into 9 little-endian wire bytes.
    #[must_use]
    pub fn to_bytes(self) -> [u8; BINARY_HEADER_BYTES] {
        let mut buf = [0u8; BINARY_HEADER_BYTES];
        buf[0..4].copy_from_slice(&self.stream_id.to_le_bytes());
        buf[4] = self.flags;
        buf[5..9].copy_from_slice(&self.payload_len.to_le_bytes());
        buf
    }

    /// Decodes a 9-byte little-endian wire header.
    #[must_use]
    pub fn from_bytes(buf: [u8; BINARY_HEADER_BYTES]) -> Self {
        let stream_id = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
        let flags = buf[4];
        let payload_len = u32::from_le_bytes([buf[5], buf[6], buf[7], buf[8]]);
        Self {
            stream_id,
            flags,
            payload_len,
        }
    }
}

/// Complete decoded binary frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BinaryFrame {
    pub header: BinaryFrameHeader,
    pub payload: Vec<u8>,
}

impl BinaryFrame {
    /// Constructs a [`BinaryFrame`], validating the payload length fits within `u32` and the frame cap.
    pub fn new(stream_id: u32, flags: u8, payload: Vec<u8>) -> io::Result<Self> {
        if payload.len() > MAX_BINARY_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "binary frame length {} exceeds max {}",
                    payload.len(),
                    MAX_BINARY_FRAME_BYTES
                ),
            ));
        }
        let payload_len = u32::try_from(payload.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "binary frame exceeds u32"))?;
        Ok(Self {
            header: BinaryFrameHeader {
                stream_id,
                flags,
                payload_len,
            },
            payload,
        })
    }
}

/// Reads a single `Content-Length`-framed JSON-RPC 2.0 message.
/// Returns `Ok(None)` on clean EOF before any header bytes are read.
pub fn read_jsonrpc_frame<R: BufRead>(reader: &mut R) -> io::Result<Option<Value>> {
    let mut content_length: Option<usize> = None;
    let mut saw_any_header = false;
    let mut line = String::new();

    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            if !saw_any_header {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "EOF while reading JSON-RPC headers",
            ));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            if saw_any_header {
                break;
            }
            continue;
        }
        saw_any_header = true;
        if let Some((name, value)) = trimmed.split_once(':')
            && name.trim().eq_ignore_ascii_case("Content-Length")
        {
            let parsed = value.trim().parse::<usize>().map_err(|e| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("invalid Content-Length '{}': {e}", value.trim()),
                )
            })?;
            content_length = Some(parsed);
        }
    }

    let len = content_length.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "missing Content-Length header in JSON-RPC frame",
        )
    })?;
    if len > MAX_JSONRPC_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("JSON-RPC frame length {len} exceeds max {MAX_JSONRPC_FRAME_BYTES}"),
        ));
    }

    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    let val: Value = serde_json::from_slice(&body).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid JSON-RPC payload: {e}"),
        )
    })?;
    Ok(Some(val))
}

/// Writes a single `Content-Length`-framed JSON-RPC 2.0 message and flushes.
pub fn write_jsonrpc_frame<W: Write>(writer: &mut W, msg: &Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(msg).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("failed to serialize JSON-RPC message: {e}"),
        )
    })?;
    if bytes.len() > MAX_JSONRPC_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "JSON-RPC frame length {} exceeds max {}",
                bytes.len(),
                MAX_JSONRPC_FRAME_BYTES
            ),
        ));
    }
    write!(writer, "Content-Length: {}\r\n\r\n", bytes.len())?;
    writer.write_all(&bytes)?;
    writer.flush()
}

/// Reads a single 9-byte-headed binary frame. Returns `Ok(None)` on clean EOF at frame boundary.
pub fn read_binary_frame<R: Read>(reader: &mut R) -> io::Result<Option<BinaryFrame>> {
    let mut header_buf = [0u8; BINARY_HEADER_BYTES];
    let mut read_total = 0usize;
    while read_total < BINARY_HEADER_BYTES {
        let n = reader.read(&mut header_buf[read_total..])?;
        if n == 0 {
            if read_total == 0 {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "EOF mid-header on binary stream",
            ));
        }
        read_total += n;
    }

    let header = BinaryFrameHeader::from_bytes(header_buf);
    let len = header.payload_len as usize;
    if len > MAX_BINARY_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("binary frame payload {len} exceeds max {MAX_BINARY_FRAME_BYTES}"),
        ));
    }

    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(BinaryFrame { header, payload }))
}

/// Writes a single binary frame and flushes.
pub fn write_binary_frame<W: Write>(writer: &mut W, frame: &BinaryFrame) -> io::Result<()> {
    if frame.payload.len() != frame.header.payload_len as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "binary frame header payload_len mismatch",
        ));
    }
    writer.write_all(&frame.header.to_bytes())?;
    writer.write_all(&frame.payload)?;
    writer.flush()
}

/// Reads a single multiplexed frame (`MuxFrame::Control` JSON-RPC or `MuxFrame::Binary`)
/// framed by `Content-Length` + optional `Content-Type: application/vnd.vplatform.binary`.
pub fn read_mux_frame<R: BufRead>(reader: &mut R) -> io::Result<Option<MuxFrame>> {
    let mut content_length: Option<usize> = None;
    let mut is_binary = false;
    let mut saw_any_header = false;
    let mut line = String::new();

    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            if !saw_any_header {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "EOF while reading multiplexed stdio headers",
            ));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            if saw_any_header {
                break;
            }
            continue;
        }
        saw_any_header = true;
        if let Some((name, value)) = trimmed.split_once(':') {
            if name.trim().eq_ignore_ascii_case("Content-Length") {
                let parsed = value.trim().parse::<usize>().map_err(|e| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("invalid Content-Length '{}': {e}", value.trim()),
                    )
                })?;
                content_length = Some(parsed);
            } else if name.trim().eq_ignore_ascii_case("Content-Type") {
                let mime = value.split(';').next().unwrap_or("").trim();
                if mime.eq_ignore_ascii_case(CONTENT_TYPE_BINARY) {
                    is_binary = true;
                }
            }
        }
    }

    let len = content_length.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "missing Content-Length header in multiplexed stdio frame",
        )
    })?;

    if is_binary {
        let max_mux_bin = BINARY_HEADER_BYTES + MAX_BINARY_FRAME_BYTES;
        if len < BINARY_HEADER_BYTES || len > max_mux_bin {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("multiplexed binary frame length {len} out of valid bounds"),
            ));
        }
        let mut raw = vec![0u8; len];
        reader.read_exact(&mut raw)?;
        let hdr_bytes: [u8; BINARY_HEADER_BYTES] =
            raw[..BINARY_HEADER_BYTES].try_into().expect("9 bytes");
        let header = BinaryFrameHeader::from_bytes(hdr_bytes);
        if (header.payload_len as usize) + BINARY_HEADER_BYTES != len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "multiplexed binary Content-Length {len} mismatches header payload_len {}",
                    header.payload_len
                ),
            ));
        }
        return Ok(Some(MuxFrame::Binary(BinaryFrame {
            header,
            payload: raw[BINARY_HEADER_BYTES..].to_vec(),
        })));
    }

    if len > MAX_JSONRPC_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("JSON-RPC frame length {len} exceeds max {MAX_JSONRPC_FRAME_BYTES}"),
        ));
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    let val: Value = serde_json::from_slice(&body).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid JSON-RPC payload: {e}"),
        )
    })?;
    Ok(Some(MuxFrame::Control(val)))
}

/// Writes a control JSON-RPC message on a multiplexed stdio stream.
pub fn write_mux_control<W: Write>(writer: &mut W, msg: &Value) -> io::Result<()> {
    write_jsonrpc_frame(writer, msg)
}

/// Writes a binary frame on a multiplexed stdio stream using `Content-Type: application/vnd.vplatform.binary`.
pub fn write_mux_binary<W: Write>(writer: &mut W, frame: &BinaryFrame) -> io::Result<()> {
    if frame.payload.len() != frame.header.payload_len as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "binary frame header payload_len mismatch",
        ));
    }
    if frame.payload.len() > MAX_BINARY_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "binary frame exceeds MAX_BINARY_FRAME_BYTES",
        ));
    }
    let total_len = BINARY_HEADER_BYTES + frame.payload.len();
    write!(
        writer,
        "Content-Length: {total_len}\r\nContent-Type: {CONTENT_TYPE_BINARY}\r\n\r\n"
    )?;
    writer.write_all(&frame.header.to_bytes())?;
    writer.write_all(&frame.payload)?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Cursor;

    #[test]
    fn jsonrpc_roundtrip_multiple_frames_and_eof() {
        let mut wire = Vec::new();
        let m1 = json!({"jsonrpc": "2.0", "id": 1, "method": "host/ping", "params": {}});
        let m2 = json!({"jsonrpc": "2.0", "method": "analysis/revisionChanged", "params": {"revision": 7}});
        write_jsonrpc_frame(&mut wire, &m1).expect("write m1");
        write_jsonrpc_frame(&mut wire, &m2).expect("write m2");

        let mut cursor = Cursor::new(wire);
        assert_eq!(read_jsonrpc_frame(&mut cursor).expect("read m1"), Some(m1));
        assert_eq!(read_jsonrpc_frame(&mut cursor).expect("read m2"), Some(m2));
        assert_eq!(read_jsonrpc_frame(&mut cursor).expect("eof"), None);
    }

    #[test]
    fn binary_frame_roundtrip_and_eof() {
        let mut wire = Vec::new();
        let f1 = BinaryFrame::new(42, 0, vec![0xDE, 0xAD, 0xBE, 0xEF]).expect("f1");
        let f2 = BinaryFrame::new(42, FLAG_END_OF_STREAM, Vec::new()).expect("f2");
        write_binary_frame(&mut wire, &f1).expect("write f1");
        write_binary_frame(&mut wire, &f2).expect("write f2");

        assert_eq!(wire.len(), BINARY_HEADER_BYTES * 2 + 4);
        assert_eq!(&wire[0..4], &42u32.to_le_bytes());
        assert_eq!(wire[4], 0);
        assert_eq!(&wire[5..9], &4u32.to_le_bytes());

        let mut cursor = Cursor::new(wire);
        assert_eq!(read_binary_frame(&mut cursor).expect("read f1"), Some(f1));
        assert_eq!(read_binary_frame(&mut cursor).expect("read f2"), Some(f2));
        assert_eq!(read_binary_frame(&mut cursor).expect("eof"), None);
    }

    #[test]
    fn binary_frame_rejects_oversized_header() {
        let bad = BinaryFrameHeader {
            stream_id: 1,
            flags: 0,
            payload_len: (MAX_BINARY_FRAME_BYTES as u32) + 1,
        }
        .to_bytes();
        let mut cursor = Cursor::new(bad.to_vec());
        let err = read_binary_frame(&mut cursor).expect_err("must reject oversized frame");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn mux_stream_interleaves_control_and_binary_frames_losslessly() {
        let mut wire = Vec::new();
        let ctrl1 = json!({"jsonrpc": "2.0", "id": 1, "method": "host/ping", "params": {}});
        let bin1 = BinaryFrame::new(20_001, FLAG_END_OF_STREAM, b"VPW1_PAYLOAD".to_vec()).unwrap();
        let ctrl2 = json!({"jsonrpc": "2.0", "id": 1, "result": {"ok": true, "tcp_listeners": 0}});

        write_mux_control(&mut wire, &ctrl1).unwrap();
        write_mux_binary(&mut wire, &bin1).unwrap();
        write_mux_control(&mut wire, &ctrl2).unwrap();

        let mut cursor = Cursor::new(wire);
        assert_eq!(
            read_mux_frame(&mut cursor).unwrap(),
            Some(MuxFrame::Control(ctrl1))
        );
        assert_eq!(
            read_mux_frame(&mut cursor).unwrap(),
            Some(MuxFrame::Binary(bin1))
        );
        assert_eq!(
            read_mux_frame(&mut cursor).unwrap(),
            Some(MuxFrame::Control(ctrl2))
        );
        assert_eq!(read_mux_frame(&mut cursor).unwrap(), None);
    }
}
