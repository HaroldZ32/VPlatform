import { lineChanges } from './merge.js';

export type Side = 'left' | 'right';
export interface RowSpan {
  start: number;
  end: number;
}
export interface Difference {
  left: RowSpan;
  right: RowSpan;
  visualRow: number;
  ignored: boolean;
}

export interface IgnoreOptions {
  spaces: boolean;
  blankLines: boolean;
  case: boolean;
}

/** Coordinates always refer to the untouched text. View zones never enter either model. */
export function alignedDifferences(left: string[], right: string[], ignore: IgnoreOptions): Difference[] {
  function key(line: string) {
    const normalized = ignore.spaces ? line.replace(/\s+/g, '') : line;
    return ignore.case ? normalized.toLowerCase() : normalized;
  }
  const changes = lineChanges(left.map(key), right.map(key));
  let paddedLeft = 0;
  let paddedRight = 0;
  return changes.map(({ start, end, lines }) => {
    const visualRow = start + paddedLeft;
    const offset = visualRow - paddedRight;
    const rightEnd = offset + lines.length;
    const missing = lines.length - (end - start);
    paddedLeft += Math.max(0, missing);
    paddedRight += Math.max(0, -missing);
    // Preserve alignment even when a blank-line-only difference is hidden.
    const ignored = ignore.blankLines && left.slice(start, end).every(s => !s.trim()) &&
      right.slice(offset, rightEnd).every(s => !s.trim());
    return { left: { start, end }, right: { start: offset, end: rightEnd }, visualRow, ignored };
  });
}

/** Translate a half-open line replacement to one undoable Monaco range edit.
 * At EOF the separator belongs to the preceding line, including when the
 * replacement is the empty line that represents a final newline. */
export function blockEdit(target: string[], span: RowSpan, source: string[], eol: string) {
  const { start, end } = span;
  const atEnd = end === target.length;
  const takePreviousSeparator = atEnd && start > 0;
  const separator = source.length ? eol : '';
  return {
    range: {
      startLineNumber: takePreviousSeparator ? start : start + 1,
      startColumn: takePreviousSeparator ? target[start - 1]!.length + 1 : 1,
      endLineNumber: atEnd ? end : end + 1,
      endColumn: atEnd ? target[end - 1]!.length + 1 : 1,
    },
    text: (takePreviousSeparator ? separator : '') + source.join(eol) + (atEnd ? '' : separator),
  };
}
