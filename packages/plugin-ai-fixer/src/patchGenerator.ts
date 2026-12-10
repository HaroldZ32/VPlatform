import type {
  ConeSubgraph,
  EvaluatedDiagnostic,
  RootCauseCluster,
  UpstreamSourceMapping,
} from '@vplatform/contracts';

export interface FixContextPacket {
  readonly finding: EvaluatedDiagnostic;
  readonly uri: string;
  readonly filePath: string;
  readonly languageId: string;
  readonly originalText: string;
  readonly snippet: string;
  readonly cluster?: RootCauseCluster;
  readonly cone?: ConeSubgraph;
  readonly upstreamMapping?: UpstreamSourceMapping;
}

export interface CandidatePatch {
  readonly id: string;
  readonly strategy: string;
  readonly title: string;
  readonly rationale: string;
  readonly proposedText: string;
  readonly diffPreview: string;
}

export interface CandidatePatchGenerator {
  readonly id: string;
  generate(packet: FixContextPacket): Promise<CandidatePatch[]>;
}

export function detectLanguageIdForPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.sv') || lower.endsWith('.svh')) return 'systemverilog';
  if (lower.endsWith('.v') || lower.endsWith('.vh')) return 'verilog';
  if (lower.endsWith('.vhd') || lower.endsWith('.vhdl')) return 'vhdl';
  if (lower.endsWith('.scala')) return 'scala';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.sgdc') || lower.endsWith('.sdc') || lower.endsWith('.tcl')) return 'tcl';
  return 'plaintext';
}

export function extractSnippetAroundLine(text: string, line1: number, radius = 6): string {
  const lines = text.split(/\r?\n/);
  const start = Math.max(0, line1 - 1 - radius);
  const end = Math.min(lines.length, line1 + radius);
  return lines
    .slice(start, end)
    .map((line, i) => `${start + i + 1}: ${line}`)
    .join('\n');
}

/**
 * Generates a compact unified-diff style preview between `originalText` and `proposedText`.
 */
export function buildUnifiedDiffPreview(
  originalText: string,
  proposedText: string,
  filePath: string,
): string {
  const origLines = originalText.split(/\r?\n/);
  const propLines = proposedText.split(/\r?\n/);

  let prefix = 0;
  while (
    prefix < origLines.length &&
    prefix < propLines.length &&
    origLines[prefix] === propLines[prefix]
  ) {
    prefix += 1;
  }

  let origEnd = origLines.length;
  let propEnd = propLines.length;
  while (
    origEnd > prefix &&
    propEnd > prefix &&
    origLines[origEnd - 1] === propLines[propEnd - 1]
  ) {
    origEnd -= 1;
    propEnd -= 1;
  }

  if (origEnd === prefix && propEnd === prefix) {
    return `--- ${filePath}\n+++ ${filePath}\n(no textual changes)`;
  }

  const ctxStart = Math.max(0, prefix - 2);
  const ctxOrigEnd = Math.min(origLines.length, origEnd + 2);
  const ctxPropEnd = Math.min(propLines.length, propEnd + 2);

  const out: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${ctxStart + 1},${ctxOrigEnd - ctxStart} +${ctxStart + 1},${ctxPropEnd - ctxStart} @@`,
  ];
  for (let i = ctxStart; i < prefix; i += 1) {
    out.push(` ${origLines[i]}`);
  }
  for (let i = prefix; i < origEnd; i += 1) {
    out.push(`-${origLines[i]}`);
  }
  for (let i = prefix; i < propEnd; i += 1) {
    out.push(`+${propLines[i]}`);
  }
  for (let i = origEnd; i < ctxOrigEnd; i += 1) {
    out.push(` ${origLines[i]}`);
  }
  return out.join('\n');
}

function detectLineEnding(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function stripCommentsFromLine(line: string): string {
  return line.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '');
}

function isBlankOrCommentOnly(text: string): boolean {
  return stripCommentsFromLine(text).trim().length === 0;
}

/**
 * Finds the closing line index of a single SystemVerilog procedural statement starting at
 * `(startLineIdx, initialText)` where `initialText` is the portion of `startLineIdx` belonging
 * to the statement. Returns `-1` if the layout cannot be bounded safely (e.g., trailing `else`
 * or unclosed block).
 */
function findProceduralStatementEnd(
  lines: ReadonlyArray<string>,
  startLineIdx: number,
  initialText: string,
): number {
  let blockDepth = 0;
  let sawBlock = false;
  const maxEnd = Math.min(lines.length - 1, startLineIdx + 30);

  for (let i = startLineIdx; i <= maxEnd; i += 1) {
    const raw = i === startLineIdx ? initialText : (lines[i] ?? '');
    const code = stripCommentsFromLine(raw);
    const tokens = code.match(/\b(?:begin|end|case|casex|casez|endcase|else)\b|;/g) ?? [];

    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t]!;
      if (tok === 'begin' || tok === 'case' || tok === 'casex' || tok === 'casez') {
        blockDepth += 1;
        sawBlock = true;
      } else if (tok === 'end' || tok === 'endcase') {
        blockDepth -= 1;
        if (blockDepth < 0) return -1;
        if (blockDepth === 0 && sawBlock) {
          // Decline if followed by an `else` branch on the same or next non-blank line.
          const remaining = tokens.slice(t + 1);
          if (remaining.includes('else')) return -1;
          for (let j = i + 1; j <= Math.min(maxEnd, i + 2); j += 1) {
            const nextCode = stripCommentsFromLine(lines[j] ?? '').trim();
            if (!nextCode) continue;
            if (/^else\b/.test(nextCode)) return -1;
            break;
          }
          return i;
        }
      } else if (tok === ';' && blockDepth === 0 && !sawBlock) {
        const remaining = tokens.slice(t + 1);
        if (remaining.includes('else')) return -1;
        for (let j = i + 1; j <= Math.min(maxEnd, i + 2); j += 1) {
          const nextCode = stripCommentsFromLine(lines[j] ?? '').trim();
          if (!nextCode) continue;
          if (/^else\b/.test(nextCode)) return -1;
          break;
        }
        return i;
      }
    }
  }
  return -1;
}

function tryFixInferredLatch(packet: FixContextPacket): CandidatePatch | undefined {
  const ruleUpper = packet.finding.rule_id.toUpperCase();
  const msgLower = packet.finding.message.toLowerCase();
  if (!ruleUpper.includes('LATCH') && !msgLower.includes('latch')) {
    return undefined;
  }

  const eol = detectLineEnding(packet.originalText);
  const lines = packet.originalText.split(/\r?\n/);
  const targetLineIdx = Math.max(
    0,
    Math.min(lines.length - 1, packet.finding.span.start_line - 1),
  );

  // Locate enclosing `always_comb` or `always @(*)` / `always @*` header above or on targetLineIdx.
  let alwaysIdx = -1;
  let alwaysPrefix = '';
  let alwaysTail = '';
  const alwaysHeaderRe = /^(\s*(?:always_comb\b|always\s*@\s*\(\s*\*\s*\)|always\s*@\s*\*))(.*)$/;
  for (let i = targetLineIdx; i >= Math.max(0, targetLineIdx - 40); i -= 1) {
    const m = alwaysHeaderRe.exec(lines[i] ?? '');
    if (m) {
      alwaysIdx = i;
      alwaysPrefix = m[1]!;
      alwaysTail = m[2] ?? '';
      break;
    }
  }
  if (alwaysIdx < 0) return undefined;

  const hdrIndent = /^(\s*)/.exec(alwaysPrefix)?.[1] ?? '';
  const innerIndent = `${hdrIndent}  `;

  // Determine whether the `always` header directly opens a `begin` block (never confusing an inner
  // `if (...) begin` on a following line for the `always` block's own `begin`).
  let beginIdx = -1;
  let beginHeaderPrefix = '';
  let afterBegin = '';
  const tailBeginRe = /^((?:\s|\/\*[\s\S]*?\*\/)*\bbegin(?:\s*:\s*[A-Za-z_][A-Za-z0-9_]*)?)\b(.*)$/;
  const tailBeginMatch = tailBeginRe.exec(alwaysTail);
  if (tailBeginMatch) {
    beginIdx = alwaysIdx;
    beginHeaderPrefix = `${alwaysPrefix}${tailBeginMatch[1]!}`;
    afterBegin = tailBeginMatch[2] ?? '';
  } else if (isBlankOrCommentOnly(alwaysTail)) {
    for (let i = alwaysIdx + 1; i <= Math.min(lines.length - 1, alwaysIdx + 4); i += 1) {
      const candidateLine = lines[i] ?? '';
      if (isBlankOrCommentOnly(candidateLine)) continue;
      const lineBeginMatch = tailBeginRe.exec(candidateLine);
      if (lineBeginMatch) {
        beginIdx = i;
        beginHeaderPrefix = lineBeginMatch[1]!;
        afterBegin = lineBeginMatch[2] ?? '';
      }
      break;
    }
  }

  // Determine signal name from `finding.signal` or first blocking LHS inside the block.
  let sig = packet.finding.signal?.trim();
  if (!sig) {
    for (let i = alwaysIdx; i <= Math.min(lines.length - 1, targetLineIdx + 6); i += 1) {
      const m = /(?:^|[;:])\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/.exec(
        stripCommentsFromLine(lines[i] ?? ''),
      );
      if (m) {
        sig = m[1];
        break;
      }
    }
  }
  if (!sig) return undefined;

  const updated = [...lines];
  if (beginIdx >= 0) {
    if (!isBlankOrCommentOnly(afterBegin)) {
      // `begin` shares a line with executable code (e.g. `always_comb begin if (en) y = a;`).
      // Split the inline statement onto its own line AFTER the default assignment so the default
      // executes first and never overwrites conditional assignments.
      const trimmedAfter = afterBegin.trim();
      if (trimmedAfter.startsWith(`${sig} = '0;`)) {
        return undefined;
      }
      const nextLineIndent = /^(\s*)/.exec(lines[beginIdx + 1] ?? '')?.[1] ?? '';
      const baseIndent = nextLineIndent.length > hdrIndent.length ? nextLineIndent : innerIndent;
      updated.splice(
        beginIdx,
        1,
        beginHeaderPrefix.trimEnd(),
        `${baseIndent}${sig} = '0;`,
        `${baseIndent}${trimmedAfter}`,
      );
    } else {
      const bodyLine = lines[beginIdx + 1] ?? '';
      const indentMatch = /^(\s*)/.exec(bodyLine);
      const baseIndent =
        indentMatch?.[1] && indentMatch[1].length > hdrIndent.length
          ? indentMatch[1]
          : innerIndent;
      const defaultStmt = `${baseIndent}${sig} = '0;`;
      if (bodyLine.trim() === `${sig} = '0;`) {
        return undefined;
      }
      updated.splice(beginIdx + 1, 0, defaultStmt);
    }
  } else if (!isBlankOrCommentOnly(alwaysTail)) {
    // Single-line or inline-statement `always_comb if (en) y = a;` — split header from inline
    // statement and wrap both the default assignment and original statement in `begin ... end`.
    const trimmedTail = alwaysTail.trim();
    const stmtEnd = findProceduralStatementEnd(lines, alwaysIdx, alwaysTail);
    if (stmtEnd < alwaysIdx) return undefined;

    if (stmtEnd === alwaysIdx) {
      updated.splice(
        alwaysIdx,
        1,
        `${alwaysPrefix} begin`,
        `${innerIndent}${sig} = '0;`,
        `${innerIndent}${trimmedTail}`,
        `${hdrIndent}end`,
      );
    } else {
      updated.splice(
        alwaysIdx,
        1,
        `${alwaysPrefix} begin`,
        `${innerIndent}${sig} = '0;`,
        `${innerIndent}${trimmedTail}`,
      );
      // Replacing 1 line with 3 lines shifts subsequent indices by +2.
      updated.splice(stmtEnd + 3, 0, `${hdrIndent}end`);
    }
  } else {
    // Header stands on its own line (`always_comb\n  if (en) y = a;`) with no enclosing `begin`.
    let firstBodyIdx = -1;
    for (let i = alwaysIdx + 1; i <= Math.min(lines.length - 1, alwaysIdx + 4); i += 1) {
      if (!isBlankOrCommentOnly(lines[i] ?? '')) {
        firstBodyIdx = i;
        break;
      }
    }
    if (firstBodyIdx < 0) return undefined;
    const stmtEnd = findProceduralStatementEnd(lines, firstBodyIdx, lines[firstBodyIdx] ?? '');
    if (stmtEnd < firstBodyIdx) return undefined;

    const bodyIndentMatch = /^(\s*)/.exec(lines[firstBodyIdx] ?? '');
    const baseIndent =
      bodyIndentMatch?.[1] && bodyIndentMatch[1].length > hdrIndent.length
        ? bodyIndentMatch[1]
        : innerIndent;
    const commentSuffix = alwaysTail.trim().length > 0 ? ` ${alwaysTail.trim()}` : '';
    updated[alwaysIdx] = `${alwaysPrefix} begin${commentSuffix}`;
    updated.splice(alwaysIdx + 1, 0, `${baseIndent}${sig} = '0;`);
    updated.splice(stmtEnd + 2, 0, `${hdrIndent}end`);
  }

  const proposedText = updated.join(eol);
  if (proposedText === packet.originalText) return undefined;

  return {
    id: `det-latch-${packet.finding.id}`,
    strategy: 'deterministic-latch-default',
    title: `Initialize '${sig}' with default assignment in always_comb`,
    rationale: `Assigning \`${sig} = '0;\` at the top of the combinational block ensures every control path drives \`${sig}\`, eliminating inferred latch behavior (${packet.finding.rule_id}).`,
    proposedText,
    diffPreview: buildUnifiedDiffPreview(packet.originalText, proposedText, packet.filePath),
  };
}

function tryFixBlockingNonBlocking(packet: FixContextPacket): CandidatePatch | undefined {
  const ruleUpper = packet.finding.rule_id.toUpperCase();
  const msgLower = packet.finding.message.toLowerCase();
  const mentionsBlocking =
    ruleUpper.includes('BLOCKING') ||
    ruleUpper.includes('NBA') ||
    msgLower.includes('blocking') ||
    msgLower.includes('non-blocking') ||
    msgLower.includes('nonblocking');
  if (!mentionsBlocking) return undefined;

  const eol = detectLineEnding(packet.originalText);
  const lines = packet.originalText.split(/\r?\n/);
  const idx = Math.max(0, Math.min(lines.length - 1, packet.finding.span.start_line - 1));
  const line = lines[idx] ?? '';

  // Infer enclosing block flavor (sequential vs combinational).
  let isSequential = false;
  let isComb = false;
  for (let i = idx; i >= Math.max(0, idx - 40); i -= 1) {
    const l = lines[i] ?? '';
    if (/\balways_ff\b|\balways\s*@\s*\(\s*(?:posedge|negedge)\b/.test(l)) {
      isSequential = true;
      break;
    }
    if (/\balways_comb\b|\balways\s*@\s*\(\s*\*\s*\)|\balways\s*@\s*\*/.test(l)) {
      isComb = true;
      break;
    }
  }

  let nextLine = line;
  let rationale = '';
  let convertedToBlocking = false;
  if (isSequential) {
    // Convert single `=` assignment (not `<=`, `>=`, `==`, `!=`) into `<=`.
    nextLine = line.replace(/(?<![<>=!])=(?!=)/, '<=');
    rationale = `Replaced blocking assignment \`=\` with non-blocking \`<=\` inside sequential block (${packet.finding.rule_id}).`;
  } else if (isComb) {
    nextLine = line.replace(/<=/, '=');
    rationale = `Replaced non-blocking assignment \`<=\` with blocking \`=\` inside combinational block (${packet.finding.rule_id}).`;
    convertedToBlocking = true;
  } else if (msgLower.includes('non-blocking') || msgLower.includes('nonblocking')) {
    nextLine = line.replace(/<=/, '=');
    rationale = `Replaced non-blocking assignment \`<=\` with blocking \`=\` (${packet.finding.rule_id}).`;
    convertedToBlocking = true;
  } else {
    nextLine = line.replace(/(?<![<>=!])=(?!=)/, '<=');
    rationale = `Replaced blocking assignment \`=\` with non-blocking \`<=\` (${packet.finding.rule_id}).`;
  }

  if (nextLine === line) return undefined;
  const updated = [...lines];
  updated[idx] = nextLine;
  const proposedText = updated.join(eol);
  return {
    id: `det-assign-${packet.finding.id}`,
    strategy: 'deterministic-assignment-kind',
    title: convertedToBlocking
      ? 'Convert non-blocking assignment to blocking in combinational block'
      : 'Convert blocking assignment to non-blocking in sequential block',
    rationale,
    proposedText,
    diffPreview: buildUnifiedDiffPreview(packet.originalText, proposedText, packet.filePath),
  };
}

function tryFixIncompleteCase(packet: FixContextPacket): CandidatePatch | undefined {
  const ruleUpper = packet.finding.rule_id.toUpperCase();
  const msgLower = packet.finding.message.toLowerCase();
  if (!ruleUpper.includes('CASE') && !msgLower.includes('case')) {
    return undefined;
  }

  const eol = detectLineEnding(packet.originalText);
  const lines = packet.originalText.split(/\r?\n/);
  const startIdx = Math.max(0, Math.min(lines.length - 1, packet.finding.span.start_line - 1));

  let endCaseIdx = -1;
  let hasDefault = false;
  let inferredSig = packet.finding.signal?.trim();
  for (let i = startIdx; i < Math.min(lines.length, startIdx + 60); i += 1) {
    const l = lines[i] ?? '';
    if (/\bdefault\s*:/.test(l)) hasDefault = true;
    if (!inferredSig) {
      const m = /:\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:<=|=)(?!=)/.exec(l);
      if (m) inferredSig = m[1];
    }
    if (/\bendcase\b/.test(l)) {
      endCaseIdx = i;
      break;
    }
  }
  if (endCaseIdx < 0 || hasDefault || !inferredSig) return undefined;

  const endIndent = /^(\s*)/.exec(lines[endCaseIdx] ?? '')?.[1] ?? '';
  const updated = [...lines];
  updated.splice(endCaseIdx, 0, `${endIndent}  default: ${inferredSig} = '0;`);
  const proposedText = updated.join(eol);
  return {
    id: `det-case-${packet.finding.id}`,
    strategy: 'deterministic-case-default',
    title: `Add explicit 'default:' branch driving '${inferredSig}'`,
    rationale: `Added \`default: ${inferredSig} = '0;\` before \`endcase\` to make the case statement full (${packet.finding.rule_id}).`,
    proposedText,
    diffPreview: buildUnifiedDiffPreview(packet.originalText, proposedText, packet.filePath),
  };
}

/**
 * Offline, zero-network deterministic RTL structural fixers used either standalone (air-gapped
 * intranet workstations) or as fast zero-latency baseline candidates alongside an LLM generator.
 */
export const deterministicRtlPatchGenerator: CandidatePatchGenerator = {
  id: 'deterministic-rtl-rules',
  async generate(packet: FixContextPacket): Promise<CandidatePatch[]> {
    const out: CandidatePatch[] = [];
    for (const fn of [tryFixInferredLatch, tryFixBlockingNonBlocking, tryFixIncompleteCase]) {
      const cand = fn(packet);
      if (cand) out.push(cand);
    }
    return out;
  },
};
