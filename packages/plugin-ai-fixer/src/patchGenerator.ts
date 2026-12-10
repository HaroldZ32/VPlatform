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
  for (let i = targetLineIdx; i >= Math.max(0, targetLineIdx - 40); i -= 1) {
    if (/\balways_comb\b|\balways\s*@\s*\(\s*\*\s*\)|\balways\s*@\s*\*/.test(lines[i] ?? '')) {
      alwaysIdx = i;
      break;
    }
  }
  if (alwaysIdx < 0) return undefined;

  // Locate the opening `begin` of the combinational block.
  let beginIdx = -1;
  for (let i = alwaysIdx; i <= Math.min(lines.length - 1, alwaysIdx + 3); i += 1) {
    if (/\bbegin\b/.test(lines[i] ?? '')) {
      beginIdx = i;
      break;
    }
  }

  // Determine signal name from `finding.signal` or first blocking LHS inside the block.
  let sig = packet.finding.signal?.trim();
  if (!sig) {
    for (let i = alwaysIdx; i <= Math.min(lines.length - 1, targetLineIdx + 6); i += 1) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/.exec(lines[i] ?? '');
      if (m) {
        sig = m[1];
        break;
      }
    }
  }
  if (!sig) return undefined;

  const updated = [...lines];
  if (beginIdx >= 0) {
    const bodyLine = lines[beginIdx + 1] ?? '';
    const indentMatch = /^(\s*)/.exec(bodyLine);
    const baseIndent = indentMatch?.[1] && indentMatch[1].length > 0 ? indentMatch[1] : '    ';
    const defaultStmt = `${baseIndent}${sig} = '0;`;
    // Avoid duplicating an identical default assignment if already present.
    if ((lines[beginIdx + 1] ?? '').trim() === `${sig} = '0;`) {
      return undefined;
    }
    updated.splice(beginIdx + 1, 0, defaultStmt);
  } else {
    // Wrap single-statement `always_comb if (...) sig = ...;` in `begin ... end` with default init.
    const hdr = lines[alwaysIdx]!;
    const hdrIndent = /^(\s*)/.exec(hdr)?.[1] ?? '';
    const innerIndent = `${hdrIndent}  `;
    let stmtEnd = targetLineIdx;
    for (let i = targetLineIdx; i < Math.min(lines.length, targetLineIdx + 8); i += 1) {
      if ((lines[i] ?? '').includes(';')) {
        stmtEnd = i;
        break;
      }
    }
    updated[alwaysIdx] = `${hdr.trimEnd()} begin`;
    updated.splice(alwaysIdx + 1, 0, `${innerIndent}${sig} = '0;`);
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
