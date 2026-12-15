import assert from 'node:assert/strict';
import test from 'node:test';
import { lineChanges, mergePlan } from '../dist/merge.js';

test('line changes keep additions, deletions, and blank final lines separate', () => {
  assert.deepEqual(lineChanges(['a', 'b', 'c', 'd'], ['A', 'A2', 'b', 'd', '']), [
    { start: 0, end: 1, lines: ['A', 'A2'] },
    { start: 2, end: 3, lines: [] },
    { start: 4, end: 4, lines: [''] },
  ]);
  assert.deepEqual(lineChanges([], []), []);
  assert.deepEqual(lineChanges([], ['']), [{ start: 0, end: 0, lines: [''] }]);
});

test('adjacent edits on different branches are independent and CRLF is normalized', () => {
  assert.deepEqual(mergePlan('a\r\nb\r\nc\r\n', 'A\nb\nc\n', 'a\nB\nc\n'), [
    { start: 0, end: 1, left: ['A'], right: ['a'], conflict: false },
    { start: 1, end: 2, left: ['b'], right: ['B'], conflict: false },
  ]);
  assert.deepEqual(mergePlan('a\nb', 'a\nx\nb', 'a\nB'), [
    { start: 1, end: 1, left: ['x'], right: [], conflict: false },
    { start: 1, end: 2, left: ['b'], right: ['B'], conflict: false },
  ]);
});

test('identical changes merge cleanly, different insertions and delete/edit compete', () => {
  assert.deepEqual(mergePlan('a\nb', 'a\nx\nb', 'a\nx\nb'), [
    { start: 1, end: 1, left: ['x'], right: ['x'], conflict: false },
  ]);
  assert.deepEqual(mergePlan('a\nb', 'a\nx\nb', 'a\ny\nb'), [
    { start: 1, end: 1, left: ['x'], right: ['y'], conflict: true },
  ]);
  assert.deepEqual(mergePlan('a\nb', 'a', 'a\nB'), [
    { start: 1, end: 2, left: [], right: ['B'], conflict: true },
  ]);
  assert.deepEqual(mergePlan('a\nb', 'a', 'a'), [
    { start: 1, end: 2, left: [], right: [], conflict: false },
  ]);
});

test('overlap chains preserve unchanged gaps on both sides, including insertions inside a delete', () => {
  assert.deepEqual(mergePlan('a\nb\nc\nd\ne', 'a\nB\nc\nD\ne', 'a\ne'), [
    { start: 1, end: 4, left: ['B', 'c', 'D'], right: [], conflict: true },
  ]);
  assert.deepEqual(mergePlan('a\nb\nc\nd', 'a\nb\nx\nc\nd', 'a\nd'), [
    { start: 1, end: 3, left: ['b', 'x', 'c'], right: [], conflict: true },
  ]);
});

test('both source texts are recoverable for every combination of short files', () => {
  const files = ['', 'a', 'b', 'a\n', 'a\nb', 'b\na', '\na', 'a\na\n', '中文\n\nb'];
  for (const base of files) for (const left of files) for (const right of files) {
    const plan = mergePlan(base, left, right);
    for (const side of ['left', 'right']) {
      const lines = base.split('\n');
      for (const block of plan.toReversed()) {
        lines.splice(block.start, block.end - block.start, ...block[side]);
      }
      assert.equal(lines.join('\n'), side === 'left' ? left : right);
    }
  }
});

test('large divergent files align shared anchors and preserve repeated context', () => {
  const before = Array(600).fill('lhs');
  const after = Array(620).fill('rhs');
  const common = ['begin', 'begin', 'module shared;', 'end', 'end'];
  const edits = lineChanges(before.concat(common, before), after.concat(common, after));
  assert.deepEqual(edits, [
    { start: 0, end: before.length, lines: after },
    { start: before.length + common.length, end: 2 * before.length + common.length, lines: after },
  ]);
});
