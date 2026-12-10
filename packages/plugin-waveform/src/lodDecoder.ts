/**
 * Zero-dependency binary decoder for VPlatform `VPW1` pixel-bucket LOD waveform frames
 * emitted by `crates/vp-wave` over OS `fd 4`.
 */

export const VPW1_HEADER_BYTES = 32;
export const VPW1_MAX_FRAME_BYTES = 32 * 1024;

export enum LodBucketKind {
  NoData = 0,
  Stable0 = 1,
  Stable1 = 2,
  StableX = 3,
  StableZ = 4,
  StableBus = 5,
  MultiToggle = 6,
  MultiToggleWithXZ = 7,
}

export interface DecodedLodRun {
  readonly kind: LodBucketKind;
  readonly len: number;
}

export interface DecodedLodLabel {
  readonly bucket: number;
  readonly text: string;
}

export interface DecodedLodTrack {
  readonly handleId: number;
  readonly bitWidth: number;
  readonly runs: ReadonlyArray<DecodedLodRun>;
  readonly labels: ReadonlyArray<DecodedLodLabel>;
}

export interface DecodedLodFrame {
  readonly version: number;
  readonly bucketCount: number;
  readonly startTimePs: bigint;
  readonly endTimePs: bigint;
  readonly flags: number;
  readonly tracks: ReadonlyArray<DecodedLodTrack>;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Decodes a little-endian `VPW1` LOD payload with strict bounds validation.
 * Safely respects `bytes.byteOffset` and `bytes.byteLength` for subarray slices.
 */
export function decodeVpw1Frame(bytes: Uint8Array): DecodedLodFrame {
  if (bytes.byteLength < VPW1_HEADER_BYTES) {
    throw new Error(`Truncated VPW1 header: ${bytes.byteLength} bytes`);
  }
  if (
    bytes[0] !== 0x56 || // 'V'
    bytes[1] !== 0x50 || // 'P'
    bytes[2] !== 0x57 || // 'W'
    bytes[3] !== 0x31 // '1'
  ) {
    throw new Error('Invalid VPW1 magic header');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== 1) {
    throw new Error(`Unsupported VPW1 version: ${version}`);
  }
  const signalCount = view.getUint16(6, true);
  const bucketCount = view.getUint32(8, true);
  const startTimePs = view.getBigUint64(12, true);
  const endTimePs = view.getBigUint64(20, true);
  const flags = view.getUint32(28, true);

  let pos = VPW1_HEADER_BYTES;
  const tracks: DecodedLodTrack[] = [];

  for (let t = 0; t < signalCount; t += 1) {
    if (pos + 12 > bytes.byteLength) {
      throw new Error(`Truncated VPW1 track header at index ${t}`);
    }
    const handleId = view.getUint32(pos, true);
    const bitWidth = view.getUint32(pos + 4, true);
    const runCount = view.getUint16(pos + 8, true);
    const labelCount = view.getUint16(pos + 10, true);
    pos += 12;

    const runsBytes = runCount * 3;
    if (pos + runsBytes > bytes.byteLength) {
      throw new Error(`Truncated VPW1 runs at track ${t}`);
    }
    const runs: DecodedLodRun[] = [];
    for (let r = 0; r < runCount; r += 1) {
      const kind = bytes[pos]!;
      if (kind > LodBucketKind.MultiToggleWithXZ) {
        throw new Error(`Unknown VPW1 bucket kind: ${kind}`);
      }
      const len = view.getUint16(pos + 1, true);
      pos += 3;
      runs.push({ kind: kind as LodBucketKind, len });
    }

    const labels: DecodedLodLabel[] = [];
    for (let l = 0; l < labelCount; l += 1) {
      if (pos + 3 > bytes.byteLength) {
        throw new Error(`Truncated VPW1 label header at track ${t}`);
      }
      const bucket = view.getUint16(pos, true);
      const textLen = bytes[pos + 2]!;
      pos += 3;
      if (pos + textLen > bytes.byteLength) {
        throw new Error(`Truncated VPW1 label payload at track ${t}`);
      }
      const text = utf8Decoder.decode(bytes.subarray(pos, pos + textLen));
      pos += textLen;
      labels.push({ bucket, text });
    }

    tracks.push({ handleId, bitWidth, runs, labels });
  }

  if (pos !== bytes.byteLength) {
    throw new Error(`Unexpected ${bytes.byteLength - pos} trailing bytes in VPW1 frame`);
  }

  return {
    version,
    bucketCount,
    startTimePs,
    endTimePs,
    flags,
    tracks,
  };
}
