import assert from 'node:assert/strict';
import test from 'node:test';
import { alignedDifferences, blockEdit } from '../dist/compareLines.js';

const exact = { spaces: false, blankLines: false, case: false };

test('aligned differences keep display gaps separate from source rows and ignore blank-only changes', () => {
  const left = ['a', 'one', 'two', 'b', 'c', 'd', 'e'];
  const right = ['A', 'B', '', 'c', '   D', 'long', 'tail', 'e'];
  const changes = alignedDifferences(left, right, { spaces: true, case: true, blankLines: true });
  assert.deepEqual(changes, [
    { left: { start: 1, end: 3 }, right: { start: 1, end: 1 }, visualRow: 1, ignored: false },
    { left: { start: 4, end: 4 }, right: { start: 2, end: 3 }, visualRow: 4, ignored: true },
    { left: { start: 6, end: 6 }, right: { start: 5, end: 7 }, visualRow: 7, ignored: false },
  ]);
});

test('each side can recover the other with adjacent and EOF differences, in LF and CRLF', () => {
  const texts = ['', 'x', 'x\n', 'x\n\n', 'a\nb', 'a\nx\nb', 'x\ny\nz\n', 'a\n中文😃\nb', '\n', '\na'];
  for (const eol of ['\r\n', '\n']) for (const a of texts) for (const b of texts) {
    const lines = { left: a.split('\n'), right: b.split('\n') };
    const differences = alignedDifferences(lines.left, lines.right, exact);
    for (const [to, from] of [['left', 'right'], ['right', 'left']]) {
      let output = lines[to].join(eol);
      for (const d of differences.toReversed()) {
        const { range, text } = blockEdit(lines[to], d[to], lines[from].slice(d[from].start, d[from].end), eol);
        const offset = (row, col) => lines[to].slice(0, row - 1)
          .reduce((sum, line) => sum + line.length + eol.length, col - 1);
        const start = offset(range.startLineNumber, range.startColumn);
        const end = offset(range.endLineNumber, range.endColumn);
        output = output.slice(0, start) + text + output.slice(end);
      }
      assert.equal(output, lines[from].join(eol));
    }
  }
});
