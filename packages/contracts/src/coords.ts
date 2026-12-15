/**
 * Engine-neutral dual coordinate system:
 * - SourceSpan1Based: 1-based line, 1-based UTF-8 byte column (`eda-1based-utf8`)
 * - LspRange0Based: 0-based line, 0-based UTF-16 code-unit column (`lsp-0based-utf16`)
 */

const utf8Encoder = new TextEncoder();

export interface SourceSpan1Based {
  readonly __coordBrand: 'eda-1based-utf8';
  readonly file: string;
  readonly start_line: number;
  readonly start_col: number;
  readonly end_line: number;
  readonly end_col: number;
}

export interface LspPosition0Based {
  readonly line: number;
  readonly character: number;
}

export interface LspRange0Based {
  readonly __coordBrand: 'lsp-0based-utf16';
  readonly uri: string;
  readonly start: LspPosition0Based;
  readonly end: LspPosition0Based;
}

export interface CoordinateConverter {
  toLspRange(
    span: SourceSpan1Based,
    uri: string,
    getLineText: (line1: number) => string | undefined,
  ): LspRange0Based;
  toOneBasedSpan(
    range: LspRange0Based,
    file: string,
    getLineText: (line0: number) => string | undefined,
  ): SourceSpan1Based;
}

export function createSourceSpan1Based(input: {
  file: string;
  start_line: number;
  start_col: number;
  end_line: number;
  end_col: number;
}): SourceSpan1Based {
  const sLine = Math.max(1, Math.floor(input.start_line));
  const sCol = Math.max(1, Math.floor(input.start_col));
  let eLine = Math.max(sLine, Math.floor(input.end_line));
  let eCol = Math.max(1, Math.floor(input.end_col));
  if (eLine === sLine && eCol < sCol) {
    eCol = sCol;
  }
  return {
    __coordBrand: 'eda-1based-utf8',
    file: input.file,
    start_line: sLine,
    start_col: sCol,
    end_line: eLine,
    end_col: eCol,
  };
}

export function createLspRange0Based(input: {
  uri: string;
  start: LspPosition0Based;
  end: LspPosition0Based;
}): LspRange0Based {
  return {
    __coordBrand: 'lsp-0based-utf16',
    uri: input.uri,
    start: {
      line: Math.max(0, Math.floor(input.start.line)),
      character: Math.max(0, Math.floor(input.start.character)),
    },
    end: {
      line: Math.max(0, Math.floor(input.end.line)),
      character: Math.max(0, Math.floor(input.end.character)),
    },
  };
}

/**
 * Converts a 1-based UTF-8 byte column within `lineText` to a 0-based UTF-16 code-unit offset.
 * Matches `vp_protocol::coords::utf8_col1_to_utf16_col0` bit-for-bit on ASCII, CJK, and emojis.
 */
export function utf8Col1ToUtf16Col0(lineText: string, col1Utf8: number): number {
  const targetByte = Math.max(0, Math.floor(col1Utf8) - 1);
  let byteOffset = 0;
  let utf16Offset = 0;

  for (const ch of lineText) {
    if (byteOffset >= targetByte) {
      break;
    }
    const chBytes = utf8Encoder.encode(ch).length;
    byteOffset += chBytes;
    utf16Offset += ch.length; // JS string `.length` is UTF-16 code units (1 for BMP/CJK, 2 for astral/emoji)
  }
  return utf16Offset;
}

/**
 * Converts a 0-based UTF-16 code-unit offset within `lineText` to a 1-based UTF-8 byte column.
 * Matches `vp_protocol::coords::utf16_col0_to_utf8_col1` bit-for-bit.
 */
export function utf16Col0ToUtf8Col1(lineText: string, col0Utf16: number): number {
  const targetUtf16 = Math.max(0, Math.floor(col0Utf16));
  let byteOffset = 0;
  let utf16Offset = 0;

  for (const ch of lineText) {
    if (utf16Offset >= targetUtf16) {
      return byteOffset + 1;
    }
    byteOffset += utf8Encoder.encode(ch).length;
    utf16Offset += ch.length;
  }
  return byteOffset + 1;
}

export function toLspRange(
  span: SourceSpan1Based,
  uri: string,
  getLineText: (line1: number) => string | undefined,
): LspRange0Based {
  const startLineText = getLineText(span.start_line);
  const endLineText = getLineText(span.end_line);
  const startChar =
    startLineText !== undefined
      ? utf8Col1ToUtf16Col0(startLineText, span.start_col)
      : Math.max(0, span.start_col - 1);
  const endChar =
    endLineText !== undefined
      ? utf8Col1ToUtf16Col0(endLineText, span.end_col)
      : Math.max(0, span.end_col - 1);
  return createLspRange0Based({
    uri,
    start: { line: Math.max(0, span.start_line - 1), character: startChar },
    end: { line: Math.max(0, span.end_line - 1), character: endChar },
  });
}

export function toOneBasedSpan(
  range: LspRange0Based,
  file: string,
  getLineText: (line0: number) => string | undefined,
): SourceSpan1Based {
  const startLineText = getLineText(range.start.line);
  const endLineText = getLineText(range.end.line);
  const startCol =
    startLineText !== undefined
      ? utf16Col0ToUtf8Col1(startLineText, range.start.character)
      : range.start.character + 1;
  const endCol =
    endLineText !== undefined
      ? utf16Col0ToUtf8Col1(endLineText, range.end.character)
      : range.end.character + 1;
  return createSourceSpan1Based({
    file,
    start_line: range.start.line + 1,
    start_col: startCol,
    end_line: range.end.line + 1,
    end_col: endCol,
  });
}

export const defaultCoordinateConverter: CoordinateConverter = {
  toLspRange,
  toOneBasedSpan,
};
