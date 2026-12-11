use serde_json::Value;
use std::io::{self, BufRead, Read, Write};
use vp_protocol::{MAX_JSONRPC_FRAME_BYTES, read_jsonrpc_frame, write_jsonrpc_frame};

#[derive(Clone, Copy)]
pub(crate) enum Framing {
    ContentLength,
    Ndjson,
}

impl Framing {
    pub(crate) fn read(self, input: &mut impl BufRead) -> io::Result<Option<Value>> {
        match self {
            Self::ContentLength => read_jsonrpc_frame(input),
            Self::Ndjson => {
                let mut line = Vec::new();
                let mut bounded = input.take((MAX_JSONRPC_FRAME_BYTES + 1) as u64);
                if bounded.read_until(b'\n', &mut line)? == 0 {
                    return Ok(None);
                }
                if line.last() != Some(&b'\n') {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "incomplete or oversized NDJSON frame",
                    ));
                }
                serde_json::from_slice(&line)
                    .map(Some)
                    .map_err(io::Error::other)
            }
        }
    }

    pub(crate) fn write(self, output: &mut impl Write, payload: &Value) -> io::Result<()> {
        match self {
            Self::ContentLength => write_jsonrpc_frame(output, payload),
            Self::Ndjson => {
                let bytes = serde_json::to_vec(payload).map_err(io::Error::other)?;
                if bytes.len() > MAX_JSONRPC_FRAME_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "oversized NDJSON frame",
                    ));
                }
                output.write_all(&bytes)?;
                output.write_all(b"\n")?;
                output.flush()
            }
        }
    }
}
