//! Compact pixel-bucket Level-of-Detail (LOD) binary encoder & decoder (`VPW1`).
//!
//! Guarantees every viewport frame payload is strictly bounded at `<= 32,768` bytes (`< 32KB` AC)
//! regardless of simulation length or signal toggle density, while preserving 1-cycle `X`/`Z`
//! glitch visibility via `LodBucketKind::MultiToggleWithXZ`.

use crate::types::{SignalTrackTransitions, WaveError, value_contains_xz};

pub const LOD_MAGIC: &[u8; 4] = b"VPW1";
pub const LOD_VERSION: u16 = 1;
pub const LOD_HEADER_BYTES: usize = 32;
pub const MAX_LOD_FRAME_BYTES: usize = 32 * 1024;
pub const FLAG_RLE: u32 = 1 << 0;

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LodBucketKind {
    NoData = 0,
    Stable0 = 1,
    Stable1 = 2,
    StableX = 3,
    StableZ = 4,
    StableBus = 5,
    MultiToggle = 6,
    MultiToggleWithXZ = 7,
}

impl LodBucketKind {
    pub fn from_u8(v: u8) -> Result<Self, WaveError> {
        match v {
            0 => Ok(Self::NoData),
            1 => Ok(Self::Stable0),
            2 => Ok(Self::Stable1),
            3 => Ok(Self::StableX),
            4 => Ok(Self::StableZ),
            5 => Ok(Self::StableBus),
            6 => Ok(Self::MultiToggle),
            7 => Ok(Self::MultiToggleWithXZ),
            other => Err(WaveError::LodCodec(format!(
                "unknown LOD bucket kind {other}"
            ))),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LodRun {
    pub kind: LodBucketKind,
    pub len: u16,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LodLabel {
    pub bucket: u16,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LodTrack {
    pub handle_id: u32,
    pub bit_width: u32,
    pub runs: Vec<LodRun>,
    pub labels: Vec<LodLabel>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LodFrame {
    pub bucket_count: u32,
    pub start_time_ps: u64,
    pub end_time_ps: u64,
    pub tracks: Vec<LodTrack>,
}

fn truncate_utf8_label(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let prefix: String = s.chars().take(max_chars.saturating_sub(2)).collect();
    format!("{prefix}..")
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn classify_stable_value(val: &str, width: u32) -> LodBucketKind {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return LodBucketKind::NoData;
    }
    if width <= 1 {
        return match trimmed.as_bytes()[0].to_ascii_uppercase() {
            b'0' => LodBucketKind::Stable0,
            b'1' => LodBucketKind::Stable1,
            b'Z' => LodBucketKind::StableZ,
            _ => LodBucketKind::StableX,
        };
    }
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0b"))
        .unwrap_or(trimmed);
    if body.bytes().all(|b| b == b'z' || b == b'Z') {
        return LodBucketKind::StableZ;
    }
    if value_contains_xz(trimmed) {
        return LodBucketKind::StableX;
    }
    if body.bytes().all(|b| b == b'0') {
        return LodBucketKind::Stable0;
    }
    LodBucketKind::StableBus
}

pub(crate) struct LodBucket<T> {
    toggles: u32,
    has_xz: bool,
    last: Option<T>,
}

impl<T> Default for LodBucket<T> {
    fn default() -> Self {
        Self {
            toggles: 0,
            has_xz: false,
            last: None,
        }
    }
}

impl<T> LodBucket<T> {
    pub(crate) fn push(&mut self, value: T, has_xz: bool) {
        self.toggles = self.toggles.saturating_add(1);
        self.has_xz |= has_xz;
        self.last = Some(value);
    }

    pub(crate) fn map<U>(self, map: impl FnOnce(T) -> Option<U>) -> LodBucket<U> {
        LodBucket {
            toggles: self.toggles,
            has_xz: self.has_xz,
            last: self.last.and_then(map),
        }
    }
}

pub(crate) fn bucket_index(time_ps: u64, start_time_ps: u64, span: u64, buckets: usize) -> usize {
    if span == 0 {
        return 0;
    }
    let rel = u128::from(time_ps.saturating_sub(start_time_ps));
    let idx = (rel.saturating_mul(buckets as u128)) / u128::from(span);
    (idx as usize).min(buckets - 1)
}

/// Computes an RLE-compressed pixel-bucket LOD track for one signal across `[start_time_ps, end_time_ps]`.
#[must_use]
pub fn build_lod_track(
    input: &SignalTrackTransitions,
    start_time_ps: u64,
    end_time_ps: u64,
    bucket_count: u32,
    include_labels: bool,
) -> LodTrack {
    let buckets = bucket_count.clamp(1, 4096) as usize;
    let span = end_time_ps.saturating_sub(start_time_ps);

    // Track transitions strictly inside `(start_time_ps, end_time_ps]` (or at `start_time_ps` when
    // `span == 0`). A transition exactly at `start_time_ps` updates the initial boundary state
    // without falsely double-counting bucket 0 as a multi-toggle.
    let mut summaries: Vec<_> = (0..buckets).map(|_| LodBucket::default()).collect();
    let mut initial = input.initial_value.as_deref();

    for (t_ps, val) in &input.transitions {
        if *t_ps < start_time_ps || *t_ps > end_time_ps {
            continue;
        }
        if *t_ps == start_time_ps && span > 0 {
            initial = Some(val.as_str());
            continue;
        }
        let index = bucket_index(*t_ps, start_time_ps, span, buckets);
        summaries[index].push(val.as_str(), value_contains_xz(val));
    }
    finish_lod_track(
        input.handle_id,
        input.width,
        initial,
        &summaries,
        include_labels,
    )
}

pub(crate) fn finish_lod_track<'a, T: AsRef<str>>(
    handle_id: u32,
    width: u32,
    mut current_val: Option<&'a str>,
    summaries: &'a [LodBucket<T>],
    include_labels: bool,
) -> LodTrack {
    let buckets = summaries.len();
    let mut kinds: Vec<LodBucketKind> = Vec::with_capacity(buckets);
    let mut stable_vals: Vec<Option<&str>> = Vec::with_capacity(buckets);

    for summary in summaries {
        if summary.toggles == 0 {
            let kind = match current_val {
                Some(v) => classify_stable_value(v, width),
                None => LodBucketKind::NoData,
            };
            kinds.push(kind);
            stable_vals.push(current_val);
        } else if summary.toggles == 1 {
            // Single transition inside this bucket: if entering with an X/Z state and recovering
            // to a known value mid-bucket, keep the bucket visibly marked as MultiToggleWithXZ
            // so brief initial X/Z pulses are never erased.
            let prev_xz = current_val.map(value_contains_xz).unwrap_or(false);
            current_val = summary.last.as_ref().map(AsRef::as_ref);
            let next_xz = current_val.map(value_contains_xz).unwrap_or(false);
            if prev_xz && !next_xz {
                kinds.push(LodBucketKind::MultiToggleWithXZ);
                stable_vals.push(None);
            } else {
                let kind = match current_val {
                    Some(v) => classify_stable_value(v, width),
                    None => LodBucketKind::NoData,
                };
                kinds.push(kind);
                stable_vals.push(current_val);
            }
        } else {
            let had_prev_xz = current_val.map(value_contains_xz).unwrap_or(false);
            current_val = summary.last.as_ref().map(AsRef::as_ref);
            let kind = if summary.has_xz || had_prev_xz {
                LodBucketKind::MultiToggleWithXZ
            } else {
                LodBucketKind::MultiToggle
            };
            kinds.push(kind);
            stable_vals.push(None);
        }
    }

    // RLE compress consecutive identical bucket kinds.
    let mut runs: Vec<LodRun> = Vec::new();
    for kind in &kinds {
        if let Some(last) = runs.last_mut()
            && last.kind == *kind
            && last.len < u16::MAX
        {
            last.len += 1;
            continue;
        }
        runs.push(LodRun {
            kind: *kind,
            len: 1,
        });
    }

    // Emit bus value labels only for zoomed-in stable spans >= 6 buckets wide (or single wide span).
    let mut labels: Vec<LodLabel> = Vec::new();
    if include_labels && width > 1 {
        let mut idx = 0usize;
        while idx < buckets {
            if let Some(val) = stable_vals[idx] {
                let start_idx = idx;
                while idx < buckets && stable_vals[idx] == Some(val) {
                    idx += 1;
                }
                let span_len = idx - start_idx;
                if span_len >= 6 || buckets <= 16 {
                    let truncated = truncate_utf8_label(val, 24);
                    labels.push(LodLabel {
                        bucket: start_idx as u16,
                        text: truncated,
                    });
                }
            } else {
                idx += 1;
            }
        }
    }

    LodTrack {
        handle_id,
        bit_width: width,
        runs,
        labels,
    }
}

/// Builds and encodes a `LodFrame` strictly within `MAX_LOD_FRAME_BYTES` (32,768 bytes).
///
/// Strategy:
/// 1. Try requested `pixel_width` (clamped `1..=4096`) with bus labels.
/// 2. If over 32KB, retry at full resolution without inline bus labels.
/// 3. If still over 32KB (extreme signal count + alternating buckets), progressively halve
///    `bucket_count` until payload fits cleanly under 32KB.
pub fn build_and_encode_bounded_lod_frame(
    inputs: &[SignalTrackTransitions],
    start_time_ps: u64,
    end_time_ps: u64,
    requested_pixels: u32,
) -> Result<(LodFrame, Vec<u8>), WaveError> {
    encode_bounded_lod_frame(
        inputs.len(),
        start_time_ps,
        end_time_ps,
        requested_pixels,
        |buckets, include_labels| {
            inputs
                .iter()
                .map(|s| build_lod_track(s, start_time_ps, end_time_ps, buckets, include_labels))
                .collect()
        },
    )
}

pub(crate) fn encode_bounded_lod_frame(
    track_count: usize,
    start_time_ps: u64,
    end_time_ps: u64,
    requested_pixels: u32,
    mut build_tracks: impl FnMut(u32, bool) -> Vec<LodTrack>,
) -> Result<(LodFrame, Vec<u8>), WaveError> {
    if track_count > u16::MAX as usize {
        return Err(WaveError::LodCodec(format!(
            "too many signals in single LOD frame: {track_count}"
        )));
    }
    let mut buckets = requested_pixels.clamp(1, 4096);
    let mut frame = LodFrame {
        bucket_count: buckets,
        start_time_ps,
        end_time_ps,
        tracks: build_tracks(buckets, true),
    };
    let bytes = encode_lod_frame(&frame)?;
    if bytes.len() <= MAX_LOD_FRAME_BYTES {
        return Ok((frame, bytes));
    }

    for track in &mut frame.tracks {
        track.labels.clear();
    }
    loop {
        let encoded = encode_lod_frame(&frame)?;
        if encoded.len() <= MAX_LOD_FRAME_BYTES {
            return Ok((frame, encoded));
        }
        if buckets <= 1 {
            return Err(WaveError::LodCodec(format!(
                "cannot fit {track_count} tracks into {MAX_LOD_FRAME_BYTES} bytes even at 1 bucket"
            )));
        }
        buckets /= 2;
        frame.bucket_count = buckets;
        frame.tracks = build_tracks(buckets, false);
    }
}

/// Encodes a `LodFrame` into the compact little-endian `VPW1` wire format.
pub fn encode_lod_frame(frame: &LodFrame) -> Result<Vec<u8>, WaveError> {
    let signal_count = u16::try_from(frame.tracks.len())
        .map_err(|_| WaveError::LodCodec("track count exceeds u16::MAX".to_string()))?;

    let mut out = Vec::with_capacity(1024);
    out.extend_from_slice(LOD_MAGIC);
    out.extend_from_slice(&LOD_VERSION.to_le_bytes());
    out.extend_from_slice(&signal_count.to_le_bytes());
    out.extend_from_slice(&frame.bucket_count.to_le_bytes());
    out.extend_from_slice(&frame.start_time_ps.to_le_bytes());
    out.extend_from_slice(&frame.end_time_ps.to_le_bytes());
    out.extend_from_slice(&FLAG_RLE.to_le_bytes());
    debug_assert_eq!(out.len(), LOD_HEADER_BYTES);

    for track in &frame.tracks {
        let run_count = u16::try_from(track.runs.len())
            .map_err(|_| WaveError::LodCodec("run count exceeds u16::MAX".to_string()))?;
        let label_count = u16::try_from(track.labels.len())
            .map_err(|_| WaveError::LodCodec("label count exceeds u16::MAX".to_string()))?;

        out.extend_from_slice(&track.handle_id.to_le_bytes());
        out.extend_from_slice(&track.bit_width.to_le_bytes());
        out.extend_from_slice(&run_count.to_le_bytes());
        out.extend_from_slice(&label_count.to_le_bytes());

        for run in &track.runs {
            out.push(run.kind as u8);
            out.extend_from_slice(&run.len.to_le_bytes());
        }

        for label in &track.labels {
            let safe_text = truncate_utf8_bytes(&label.text, u8::MAX as usize);
            let text_bytes = safe_text.as_bytes();
            let len = text_bytes.len() as u8;
            out.extend_from_slice(&label.bucket.to_le_bytes());
            out.push(len);
            out.extend_from_slice(text_bytes);
        }
    }

    Ok(out)
}

/// Decodes a `VPW1` binary LOD frame with strict bounds validation.
pub fn decode_lod_frame(bytes: &[u8]) -> Result<LodFrame, WaveError> {
    if bytes.len() < LOD_HEADER_BYTES {
        return Err(WaveError::LodCodec(format!(
            "truncated VPW1 header: {} bytes",
            bytes.len()
        )));
    }
    if &bytes[0..4] != LOD_MAGIC {
        return Err(WaveError::LodCodec("invalid VPW1 magic".to_string()));
    }
    let version = u16::from_le_bytes([bytes[4], bytes[5]]);
    if version != LOD_VERSION {
        return Err(WaveError::LodCodec(format!(
            "unsupported VPW1 version {version}"
        )));
    }
    let signal_count = u16::from_le_bytes([bytes[6], bytes[7]]) as usize;
    let bucket_count = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let start_time_ps = u64::from_le_bytes(bytes[12..20].try_into().expect("8 bytes"));
    let end_time_ps = u64::from_le_bytes(bytes[20..28].try_into().expect("8 bytes"));
    let _flags = u32::from_le_bytes(bytes[28..32].try_into().expect("4 bytes"));

    let mut pos = LOD_HEADER_BYTES;
    let mut tracks = Vec::with_capacity(signal_count);
    for _ in 0..signal_count {
        if pos + 12 > bytes.len() {
            return Err(WaveError::LodCodec("truncated track header".to_string()));
        }
        let handle_id = u32::from_le_bytes(bytes[pos..pos + 4].try_into().expect("4 bytes"));
        let bit_width = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().expect("4 bytes"));
        let run_count = u16::from_le_bytes([bytes[pos + 8], bytes[pos + 9]]) as usize;
        let label_count = u16::from_le_bytes([bytes[pos + 10], bytes[pos + 11]]) as usize;
        pos += 12;

        let runs_bytes = run_count.saturating_mul(3);
        if pos + runs_bytes > bytes.len() {
            return Err(WaveError::LodCodec("truncated track runs".to_string()));
        }
        let mut runs = Vec::with_capacity(run_count);
        for _ in 0..run_count {
            let kind = LodBucketKind::from_u8(bytes[pos])?;
            let len = u16::from_le_bytes([bytes[pos + 1], bytes[pos + 2]]);
            pos += 3;
            runs.push(LodRun { kind, len });
        }

        let mut labels = Vec::with_capacity(label_count);
        for _ in 0..label_count {
            if pos + 3 > bytes.len() {
                return Err(WaveError::LodCodec("truncated label header".to_string()));
            }
            let bucket = u16::from_le_bytes([bytes[pos], bytes[pos + 1]]);
            let text_len = bytes[pos + 2] as usize;
            pos += 3;
            if pos + text_len > bytes.len() {
                return Err(WaveError::LodCodec("truncated label payload".to_string()));
            }
            let text = std::str::from_utf8(&bytes[pos..pos + text_len])
                .map_err(|e| WaveError::LodCodec(format!("invalid UTF-8 label: {e}")))?
                .to_string();
            pos += text_len;
            labels.push(LodLabel { bucket, text });
        }

        tracks.push(LodTrack {
            handle_id,
            bit_width,
            runs,
            labels,
        });
    }

    if pos != bytes.len() {
        return Err(WaveError::LodCodec(format!(
            "trailing bytes in VPW1 frame: {} unexpected bytes",
            bytes.len() - pos
        )));
    }

    Ok(LodFrame {
        bucket_count,
        start_time_ps,
        end_time_ps,
        tracks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lod_preserves_xz_glitches_in_dense_buckets_and_roundtrips() {
        let track = SignalTrackTransitions {
            handle_id: 7,
            path: "tb.dut.bus".to_string(),
            width: 8,
            initial_value: Some("0x00".to_string()),
            transitions: vec![
                (100, "0x11".to_string()),
                (101, "0xXX".to_string()),
                (102, "0x22".to_string()),
                (800, "0xAA".to_string()),
            ],
        };
        let (frame, bytes) = build_and_encode_bounded_lod_frame(&[track], 0, 1000, 100).unwrap();
        assert!(bytes.len() < MAX_LOD_FRAME_BYTES);
        let decoded = decode_lod_frame(&bytes).unwrap();
        assert_eq!(decoded, frame);
        // Bucket 10 covers [100..110) with 3 transitions including 0xXX -> MUST be MultiToggleWithXZ!
        assert!(
            decoded.tracks[0]
                .runs
                .iter()
                .any(|r| r.kind == LodBucketKind::MultiToggleWithXZ),
            "1-cycle X glitch inside dense toggle bucket must never be hidden"
        );
    }

    #[test]
    fn lod_frame_strictly_enforces_32kb_ceiling_under_extreme_stress() {
        // 64 dense alternating signals across 2,048 pixels would exceed 32KB uncompressed.
        let mut inputs = Vec::new();
        for sig_idx in 0..64u32 {
            let mut transitions = Vec::with_capacity(2048);
            for t in 0..2048u64 {
                let val = format!("0x{:04X}", (t as u32).wrapping_add(sig_idx));
                transitions.push((t * 10, val));
            }
            inputs.push(SignalTrackTransitions {
                handle_id: sig_idx,
                path: format!("tb.dut.sig_{sig_idx}"),
                width: 16,
                initial_value: Some("0x0000".to_string()),
                transitions,
            });
        }
        let (frame, bytes) = build_and_encode_bounded_lod_frame(&inputs, 0, 20_480, 2048).unwrap();
        assert!(
            bytes.len() <= MAX_LOD_FRAME_BYTES,
            "LOD payload {} exceeded 32KB ceiling",
            bytes.len()
        );
        let decoded = decode_lod_frame(&bytes).unwrap();
        assert_eq!(decoded.tracks.len(), 64);
        assert_eq!(decoded, frame);
    }

    #[test]
    fn lod_retains_incoming_xz_state_when_recovery_happens_in_single_transition_bucket() {
        let track = SignalTrackTransitions {
            handle_id: 1,
            path: "tb.dut.sig".to_string(),
            width: 1,
            initial_value: Some("X".to_string()),
            transitions: vec![(1, "0".to_string())],
        };
        let (frame, bytes) = build_and_encode_bounded_lod_frame(&[track], 0, 100, 10).unwrap();
        assert!(bytes.len() <= MAX_LOD_FRAME_BYTES);
        let decoded = decode_lod_frame(&bytes).unwrap();
        assert_eq!(decoded, frame);
        assert_eq!(
            decoded.tracks[0].runs[0].kind,
            LodBucketKind::MultiToggleWithXZ,
            "first bucket recovering from incoming X at t=1 must preserve X visibility"
        );
        assert_eq!(decoded.tracks[0].runs[0].len, 1);
        assert_eq!(decoded.tracks[0].runs[1].kind, LodBucketKind::Stable0);
        assert_eq!(decoded.tracks[0].runs[1].len, 9);
    }
}
