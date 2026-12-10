/**
 * Streaming 9-byte little-endian binary framing matching `crates/vp-protocol/src/framing.rs`:
 * Wire layout: [stream_id: u32][flags: u8][payload_len: u32][payload: Uint8Array]
 */

export const BINARY_HEADER_BYTES = 9;
export const MAX_BINARY_FRAME_BYTES = 64 * 1024 * 1024;
export const FLAG_END_OF_STREAM = 0x01;
export const FLAG_ERROR = 0x02;
export const FLAG_COMPRESSED_ZSTD = 0x04;

export interface BinaryFrameHeader {
  readonly streamId: number;
  readonly flags: number;
  readonly payloadLen: number;
}

export function decodeBinaryFrameHeader(bytes: Uint8Array): BinaryFrameHeader {
  if (bytes.byteLength < BINARY_HEADER_BYTES) {
    throw new RangeError(
      `Binary frame header requires ${BINARY_HEADER_BYTES} bytes, got ${bytes.byteLength}`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, BINARY_HEADER_BYTES);
  const streamId = view.getUint32(0, true);
  const flags = view.getUint8(4);
  const payloadLen = view.getUint32(5, true);
  if (payloadLen > MAX_BINARY_FRAME_BYTES) {
    throw new RangeError(
      `Binary frame length ${payloadLen} exceeds max ${MAX_BINARY_FRAME_BYTES}`,
    );
  }
  return { streamId, flags, payloadLen };
}

export interface BinaryFrame {
  readonly streamId: number;
  readonly flags: number;
  readonly payload: Uint8Array;
}

export function encodeBinaryFrame(
  streamId: number,
  flags: number,
  payload: Uint8Array,
): Uint8Array {
  if (payload.byteLength > MAX_BINARY_FRAME_BYTES) {
    throw new RangeError(
      `Binary frame length ${payload.byteLength} exceeds max ${MAX_BINARY_FRAME_BYTES}`,
    );
  }
  const out = new Uint8Array(BINARY_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, streamId >>> 0, true);
  view.setUint8(4, flags & 0xff);
  view.setUint32(5, payload.byteLength >>> 0, true);
  out.set(payload, BINARY_HEADER_BYTES);
  return out;
}

/**
 * Incremental decoder for arbitrary chunk boundaries arriving over OS pipes or MessagePorts.
 */
export class BinaryFrameStreamDecoder {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): BinaryFrame[] {
    if (chunk.byteLength === 0) return [];
    const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.byteLength);
    this.buffer = merged;

    const frames: BinaryFrame[] = [];
    let offset = 0;

    while (this.buffer.byteLength - offset >= BINARY_HEADER_BYTES) {
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        BINARY_HEADER_BYTES,
      );
      const streamId = view.getUint32(0, true);
      const flags = view.getUint8(4);
      const payloadLen = view.getUint32(5, true);
      if (payloadLen > MAX_BINARY_FRAME_BYTES) {
        throw new RangeError(
          `Incoming binary frame length ${payloadLen} exceeds max ${MAX_BINARY_FRAME_BYTES}`,
        );
      }
      const total = BINARY_HEADER_BYTES + payloadLen;
      if (this.buffer.byteLength - offset < total) {
        break;
      }
      const payload = this.buffer.slice(offset + BINARY_HEADER_BYTES, offset + total);
      frames.push({ streamId, flags, payload });
      offset += total;
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    return frames;
  }
}
