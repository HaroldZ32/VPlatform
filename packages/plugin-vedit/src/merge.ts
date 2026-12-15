import { diffArrays } from 'diff';

export interface LineChange {
  /** Half-open, zero-based line range in the original document. */
  start: number;
  end: number;
  lines: string[];
}

export interface MergeBlock {
  start: number;
  end: number;
  left: string[];
  right: string[];
  conflict: boolean;
}

/** Linear fallback for unrelated generated files. Keep common prefix/suffix
 * and align unique matching lines inside, leaving uncertain spans together. */
function anchoredChanges(before: string[], after: string[]): LineChange[] {
  const length = Math.min(before.length, after.length);
  let start = 0;
  while (start < length && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < length - start && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  const changes: LineChange[] = [];
  const indexes = new Map<string, number>();
  for (let j = start; j < after.length - tail; j++) {
    const line = after[j]!;
    indexes.set(line, indexes.has(line) ? -1 : j);
  }
  let from = start;
  function align(i: number, j: number) {
    while (start < i && from < j && before[start] === after[from]) { start++; from++; }
    let trim = 0;
    while (start < i - trim && from < j - trim && before[i - trim - 1] === after[j - trim - 1]) trim++;
    if (start < i - trim || from < j - trim) {
      changes.push({ start, end: i - trim, lines: after.slice(from, j - trim) });
    }
    start = i + 1;
    from = j + 1;
  }
  for (let i = start; i < before.length - tail; i++) {
    const j = indexes.get(before[i]!);
    if (j !== undefined && j >= from) align(i, j);
  }
  align(before.length - tail, after.length - tail);
  return changes;
}

/** Adjacent removes/adds form one replacement. Keep empty lines, including the EOF sentinel. */
export function lineChanges(before: string[], after: string[]): LineChange[] {
  const parts = diffArrays(before, after, { maxEditLength: 1024 });
  if (!parts) return anchoredChanges(before, after);
  const changes: LineChange[] = [];
  let cursor = 0;
  let current: LineChange | undefined;
  for (const part of parts) {
    if (!part.added && !part.removed) {
      cursor += part.count;
      current = undefined;
      continue;
    }
    if (!current) {
      current = { start: cursor, end: cursor, lines: [] };
      changes.push(current);
    }
    if (part.removed) {
      cursor += part.count;
      current.end = cursor;
    } else {
      current.lines = current.lines.concat(part.value);
    }
  }
  return changes;
}

/**
 * Group intersecting edits in the immutable base coordinate space. Inserting
 * at a range's boundary is independent of replacing its contents. Insertions
 * at the same point compete with each other, as do edits inside a deletion.
 */
export function mergePlan(base: string, left: string, right: string): MergeBlock[] {
  const original = base.split(/\r?\n/);
  const changes = [
    ...lineChanges(original, left.split(/\r?\n/)).map(change => ({ ...change, side: 'left' as const })),
    ...lineChanges(original, right.split(/\r?\n/)).map(change => ({ ...change, side: 'right' as const })),
  ].sort((a, b) => a.start - b.start || a.end - b.end);

  const blocks: MergeBlock[] = [];
  for (let i = 0; i < changes.length;) {
    const { start } = changes[i]!;
    let end = start;
    const edits: Record<'left' | 'right', LineChange[]> = { left: [], right: [] };
    do {
      const change = changes[i++]!;
      edits[change.side].push(change);
      end = Math.max(end, change.end);
    } while (i < changes.length && (changes[i]!.start < end ||
      (end === start && changes[i]!.start === start && changes[i]!.end === start)));

    const apply = (side: LineChange[]) => {
      const lines: string[] = [];
      let cursor = start;
      for (const change of side) {
        while (cursor < change.start) lines.push(original[cursor++]!);
        for (const line of change.lines) lines.push(line);
        cursor = change.end;
      }
      while (cursor < end) lines.push(original[cursor++]!);
      return lines;
    };
    const a = apply(edits.left);
    const b = apply(edits.right);
    const conflict = edits.left.length > 0 && edits.right.length > 0 &&
      (a.length !== b.length || a.some((line, idx) => line !== b[idx]));
    blocks.push({ start, end, left: a, right: b, conflict });
  }
  return blocks;
}
