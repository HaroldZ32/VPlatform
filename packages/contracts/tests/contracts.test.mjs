import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BINARY_HEADER_BYTES,
  BinaryFrameStreamDecoder,
  FLAG_END_OF_STREAM,
  createSourceSpan1Based,
  encodeBinaryFrame,
  toLspRange,
  toOneBasedSpan,
  utf16Col0ToUtf8Col1,
  utf8Col1ToUtf16Col0,
} from '../dist/index.js';

test('CJK UTF-8 byte column <-> UTF-16 code unit column matches Rust vp-protocol', () => {
  const line = '/* 中文注释 */ wire [7:0] data_bus;';
  const utf8ByteIdx = Buffer.byteLength(line.slice(0, line.indexOf('data_bus')), 'utf8');
  const col1Utf8 = utf8ByteIdx + 1;
  assert.equal(col1Utf8, 31);
  const col0Utf16 = utf8Col1ToUtf16Col0(line, col1Utf8);
  assert.equal(col0Utf16, 22);
  assert.equal(utf16Col0ToUtf8Col1(line, col0Utf16), col1Utf8);
});

test('4-byte emoji surrogate pair roundtrip', () => {
  const line = '// 🚀 clk_i';
  const col1Utf8 = Buffer.byteLength(line.slice(0, line.indexOf('clk_i')), 'utf8') + 1;
  assert.equal(col1Utf8, 9);
  assert.equal(utf8Col1ToUtf16Col0(line, col1Utf8), 6);
  assert.equal(utf16Col0ToUtf8Col1(line, 6), col1Utf8);
});

test('toLspRange / toOneBasedSpan multiline roundtrip', () => {
  const lines = ['module alu; // 算术单元', '  /* 信号 */ logic [31:0] acc_q;'];
  const startByte = Buffer.byteLength(lines[1].slice(0, lines[1].indexOf('acc_q')), 'utf8');
  const endByte = startByte + 5;
  const span = createSourceSpan1Based({
    file: '/rtl/alu.sv',
    start_line: 2,
    start_col: startByte + 1,
    end_line: 2,
    end_col: endByte + 1,
  });
  const range = toLspRange(span, 'file:///rtl/alu.sv', (l1) => lines[l1 - 1]);
  assert.equal(range.start.line, 1);
  assert.equal(range.end.character - range.start.character, 5);
  const back = toOneBasedSpan(range, '/rtl/alu.sv', (l0) => lines[l0]);
  assert.deepEqual(back, span);
});

test('BinaryFrameStreamDecoder handles split and concatenated chunks', () => {
  const f1 = encodeBinaryFrame(7, 0, new Uint8Array([1, 2, 3, 4]));
  const f2 = encodeBinaryFrame(7, FLAG_END_OF_STREAM, new Uint8Array([]));
  assert.equal(f1.byteLength, BINARY_HEADER_BYTES + 4);

  const combined = new Uint8Array(f1.byteLength + f2.byteLength);
  combined.set(f1, 0);
  combined.set(f2, f1.byteLength);

  const dec = new BinaryFrameStreamDecoder();
  const out = [];
  // Feed 3 bytes at a time to exercise cross-chunk header & payload assembly.
  for (let i = 0; i < combined.byteLength; i += 3) {
    out.push(...dec.push(combined.subarray(i, Math.min(i + 3, combined.byteLength))));
  }
  assert.equal(out.length, 2);
  assert.equal(out[0].streamId, 7);
  assert.deepEqual(Array.from(out[0].payload), [1, 2, 3, 4]);
  assert.equal(out[1].flags, FLAG_END_OF_STREAM);
  assert.equal(out[1].payload.byteLength, 0);
});
