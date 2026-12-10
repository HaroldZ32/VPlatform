import type { Context } from 'cordis';
import type {} from '@vplatform/contracts';
import type {
  ConeSubgraph,
  EvaluatedDiagnostic,
  PatchVerificationBadge,
  RootCauseCluster,
  UpstreamSourceMapping,
} from '@vplatform/contracts';
import {
  MCP_TOOL_DEFINITIONS,
  McpBridgeServer,
  type McpJsonRpcRequest,
  type McpJsonRpcResponse,
  type McpToolDefinition,
} from './mcpBridge.js';
import {
  buildUnifiedDiffPreview,
  detectLanguageIdForPath,
  deterministicRtlPatchGenerator,
  extractSnippetAroundLine,
  type CandidatePatch,
  type CandidatePatchGenerator,
  type FixContextPacket,
} from './patchGenerator.js';

export {
  MCP_TOOL_DEFINITIONS,
  McpBridgeServer,
  type McpJsonRpcRequest,
  type McpJsonRpcResponse,
  type McpToolDefinition,
} from './mcpBridge.js';
export {
  buildUnifiedDiffPreview,
  detectLanguageIdForPath,
  deterministicRtlPatchGenerator,
  extractSnippetAroundLine,
  type CandidatePatch,
  type CandidatePatchGenerator,
  type FixContextPacket,
} from './patchGenerator.js';

export const name = 'vp-plugin-ai-fixer';
export const inject = ['diagnostics', 'schematic', 'ai', 'layout', 'command'] as const;

export interface AiFixerPluginConfig {
  /** Open the Dockview AI Fixer panel immediately on mount (defaults to false). */
  readonly openPanelOnStart?: boolean;
  /** Optional custom candidate patch generators invoked before deterministic RTL fixers. */
  readonly generators?: ReadonlyArray<CandidatePatchGenerator>;
  /** Include offline deterministic structural RTL fixers as fallback (defaults to true). */
  readonly enableDeterministicFallback?: boolean;
}

export interface ProposeFixOptions {
  /** Explicit candidate text (e.g. from an external agent or MCP client) to sandbox-verify & preview. */
  readonly proposedText?: string;
  /** Optional explicit strategy label when `proposedText` is provided. */
  readonly strategy?: string;
  /** Require registered `PatchSandboxVerifier` to report `passed: true && newErrorCount === 0` before preview/apply (defaults to true). */
  readonly requirePassingVerification?: boolean;
  /** Automatically open `ctx.editor.previewPatchDiff` for human approval when verification passes (defaults to true). */
  readonly autoPreview?: boolean;
}

export interface EvaluatedCandidate {
  readonly candidate: CandidatePatch;
  readonly verificationBadge?: PatchVerificationBadge;
}

export type FixAttemptStatus =
  | 'applied'
  | 'rejected'
  | 'stale-source'
  | 'ready-for-review'
  | 'verification-failed'
  | 'unverified'
  | 'no-candidate';

export interface FixAttemptRecord {
  readonly attemptId: string;
  readonly findingId: string;
  readonly ruleId: string;
  readonly uri: string;
  readonly status: FixAttemptStatus;
  readonly decision?: 'accepted' | 'rejected';
  readonly candidate?: CandidatePatch;
  readonly verificationBadge?: PatchVerificationBadge;
  readonly evaluatedCandidates: ReadonlyArray<EvaluatedCandidate>;
  readonly cluster?: RootCauseCluster;
  readonly coneNodeCount: number;
  readonly coneEdgeCount: number;
  readonly upstreamMapping?: UpstreamSourceMapping;
  readonly message: string;
}

export interface AiFixerStateSnapshot {
  readonly mcpEnabled: boolean;
  readonly mcpToolCount: number;
  readonly history: ReadonlyArray<FixAttemptRecord>;
  readonly latestAttempt?: FixAttemptRecord;
}

function normalizeFileUri(fileOrUri: string): { uri: string; filePath: string } {
  if (fileOrUri.startsWith('file://')) {
    return { uri: fileOrUri, filePath: fileOrUri.slice('file://'.length) };
  }
  return { uri: `file://${fileOrUri}`, filePath: fileOrUri };
}

function scoreEvaluatedCandidate(ev: EvaluatedCandidate): number {
  const b = ev.verificationBadge;
  if (!b) return 0;
  if (b.passed && b.newErrorCount === 0) return 1000 + b.resolvedRuleIds.length * 10;
  if (b.newErrorCount === 0) return 500 + b.resolvedRuleIds.length * 10;
  return Math.max(1, 100 - b.newErrorCount * 20);
}

/**
 * Built-in zero-privilege, engine-neutral AI Patch Harness & Zero-Port MCP Bridge (`vp-plugin-ai-fixer`).
 *
 * Strictly depends only on `cordis` + `@vplatform/contracts`:
 * - Packs neutral context (`ctx.diagnostics`, Graph-RCA clusters, local `ConeSubgraph`, `ctx.sourcemap`).
 * - Generates candidate patches (pluggable generators + air-gapped deterministic RTL structural fixers).
 * - Verifies every candidate in memory via registered `ctx.ai.verifyCandidatePatch` (0 disk writes).
 * - Presents verified patches with `PatchVerificationBadge` via `ctx.editor.previewPatchDiff` for human approval.
 * - Exposes a zero-port JSON-RPC 2.0 MCP tool introspection bridge (`McpBridgeServer`).
 */
export function apply(ctx: Context, config: AiFixerPluginConfig = {}): void {
  const generators: CandidatePatchGenerator[] = [
    ...(config.generators ?? []),
    ...((config.enableDeterministicFallback ?? true) ? [deterministicRtlPatchGenerator] : []),
  ];

  const history: FixAttemptRecord[] = [];
  let attemptSeq = 0;
  let panelContainer: HTMLElement | undefined;
  let disposed = false;

  ctx.effect(() => () => {
    disposed = true;
    panelContainer = undefined;
  });

  const renderPanel = (): void => {
    if (disposed || !panelContainer) return;
    panelContainer.innerHTML = '';

    const root = document.createElement('div');
    root.className = 'vp-ai-fixer-panel';

    const header = document.createElement('div');
    header.className = 'vp-ai-fixer-header';
    const title = document.createElement('strong');
    title.textContent = `AI Fixer & MCP Bridge (${MCP_TOOL_DEFINITIONS.length} tools, 0 TCP ports)`;
    header.append(title);
    root.append(header);

    const latest = history[history.length - 1];
    if (!latest) {
      const empty = document.createElement('p');
      empty.className = 'vp-ai-fixer-empty';
      empty.textContent =
        'No candidate patch attempts yet. Invoke aiFixer.proposeFix or MCP vplatform_propose_verified_fix.';
      root.append(empty);
      panelContainer.append(root);
      return;
    }

    const card = document.createElement('div');
    card.className = 'vp-ai-fixer-card';

    const meta = document.createElement('div');
    meta.className = 'vp-ai-fixer-meta';
    meta.textContent = `${latest.ruleId} (${latest.findingId}) — status: ${latest.status}`;
    card.append(meta);

    if (latest.verificationBadge) {
      const b = latest.verificationBadge;
      const isCleanPass = b.passed && b.newErrorCount === 0;
      const badgeEl = document.createElement('div');
      badgeEl.className = isCleanPass
        ? 'vp-ai-badge vp-ai-badge-pass'
        : 'vp-ai-badge vp-ai-badge-fail';
      badgeEl.textContent = isCleanPass
        ? `✓ VERIFIED by ${b.verifierName} (rev ${b.revision}, 0 new errors, resolved: ${b.resolvedRuleIds.join(', ') || 'none'})`
        : `✗ VERIFICATION FAILED by ${b.verifierName} (${b.newErrorCount} new error(s))`;
      card.append(badgeEl);
    }

    if (latest.upstreamMapping) {
      const up = latest.upstreamMapping;
      const upNote = document.createElement('div');
      upNote.className = 'vp-ai-upstream-note';
      upNote.textContent = `Generated RTL (${up.generator}) — upstream source: ${up.upstreamSpan.file}:${up.upstreamSpan.start_line}`;
      card.append(upNote);
    }

    const msgEl = document.createElement('p');
    msgEl.className = 'vp-ai-fixer-msg';
    msgEl.textContent = latest.message;
    card.append(msgEl);

    if (latest.candidate) {
      const pre = document.createElement('pre');
      pre.className = 'vp-ai-diff-preview';
      pre.textContent = latest.candidate.diffPreview;
      card.append(pre);
    }

    root.append(card);
    panelContainer.append(root);
  };

  const resolveFindingById = async (findingId: string): Promise<EvaluatedDiagnostic | undefined> => {
    const batchSize = 500;
    let offset = 0;
    while (true) {
      const page = await ctx.diagnostics.queryDiagnostics({
        include_waived: true,
        offset,
        limit: batchSize,
      });
      const hit = page.items.find((d) => d.id === findingId);
      if (hit) return hit;
      offset += page.items.length;
      if (page.items.length === 0 || offset >= page.total) return undefined;
    }
  };

  const readSourceText = async (uri: string, filePath: string): Promise<string> => {
    const editor = ctx.get('editor');
    const live = editor?.getDocumentText(uri) ?? editor?.getDocumentText(filePath);
    if (live !== undefined) return live;

    const transport = ctx.get('transport');
    if (transport) {
      const res = await transport.request<{ path: string }, { text: string }>(
        'host/fs.readText',
        { path: filePath },
      );
      return res.text;
    }
    throw new Error(`Unable to read source text for '${filePath}': neither editor nor transport available`);
  };

  const readLocalConeNonDisruptive = async (
    finding: EvaluatedDiagnostic,
  ): Promise<ConeSubgraph | undefined> => {
    const providers = ctx.schematic.listDataProviders();
    const provider =
      providers.find((p) => p.id === finding.providerId && p.getConeForDiagnostic) ??
      providers.find((p) => p.getConeForDiagnostic);
    if (!provider?.getConeForDiagnostic) return undefined;
    try {
      return await provider.getConeForDiagnostic(finding.id);
    } catch {
      return undefined;
    }
  };

  const buildContextPacket = async (finding: EvaluatedDiagnostic): Promise<FixContextPacket> => {
    const { uri, filePath } = normalizeFileUri(finding.span.file);
    const originalText = await readSourceText(uri, filePath);
    const languageId = detectLanguageIdForPath(filePath);

    const [clusters, cone, upstreamMapping] = await Promise.all([
      finding.cluster_id
        ? ctx.diagnostics.getRootCauseClusters().catch(() => [])
        : Promise.resolve([]),
      readLocalConeNonDisruptive(finding),
      ctx
        .get('sourcemap')
        ?.resolveUpstream(finding.span)
        .catch(() => undefined) ?? Promise.resolve(undefined),
    ]);

    const cluster = finding.cluster_id
      ? clusters.find((c) => c.cluster_id === finding.cluster_id)
      : undefined;

    return {
      finding,
      uri,
      filePath,
      languageId,
      originalText,
      snippet: extractSnippetAroundLine(originalText, finding.span.start_line),
      cluster,
      cone,
      upstreamMapping,
    };
  };

  const recordAttempt = (rec: FixAttemptRecord): FixAttemptRecord => {
    history.push(rec);
    if (history.length > 50) {
      history.shift();
    }
    renderPanel();
    return rec;
  };

  const proposeFix = async (
    findingOrId: EvaluatedDiagnostic | string,
    opts: ProposeFixOptions = {},
  ): Promise<FixAttemptRecord> => {
    const finding =
      typeof findingOrId === 'string' ? await resolveFindingById(findingOrId) : findingOrId;
    if (!finding) {
      throw new Error(`Diagnostic not found: '${String(findingOrId)}'`);
    }

    const attemptId = `fix-${++attemptSeq}`;
    const packet = await buildContextPacket(finding);
    const coneNodeCount = packet.cone?.nodes.length ?? 0;
    const coneEdgeCount = packet.cone?.edges.length ?? 0;

    // 1. Gather candidate patches (explicit caller proposal OR pluggable + deterministic generators).
    const candidates: CandidatePatch[] = [];
    if (opts.proposedText !== undefined) {
      candidates.push({
        id: `caller-${attemptId}`,
        strategy: opts.strategy ?? 'caller-supplied',
        title: `Candidate fix for ${finding.rule_id}`,
        rationale: 'Supplied directly by caller / MCP client for sandbox verification.',
        proposedText: opts.proposedText,
        diffPreview: buildUnifiedDiffPreview(packet.originalText, opts.proposedText, packet.filePath),
      });
    } else {
      for (const gen of generators) {
        try {
          const produced = await gen.generate(packet);
          candidates.push(...produced);
        } catch {
          // One failing generator never aborts remaining generators.
        }
      }
    }

    // Deduplicate candidates and discard no-op patches.
    const uniqueCandidates: CandidatePatch[] = [];
    const seenText = new Set<string>([packet.originalText]);
    for (const c of candidates) {
      if (!seenText.has(c.proposedText)) {
        seenText.add(c.proposedText);
        uniqueCandidates.push(c);
      }
    }

    if (uniqueCandidates.length === 0) {
      return recordAttempt({
        attemptId,
        findingId: finding.id,
        ruleId: finding.rule_id,
        uri: packet.uri,
        status: 'no-candidate',
        evaluatedCandidates: [],
        cluster: packet.cluster,
        coneNodeCount,
        coneEdgeCount,
        upstreamMapping: packet.upstreamMapping,
        message: `No candidate patch could be generated for ${finding.rule_id} at ${packet.filePath}:${finding.span.start_line}.`,
      });
    }

    // 2. Sandbox-verify every candidate in memory via registered neutral PatchSandboxVerifier.
    const evaluated: EvaluatedCandidate[] = [];
    for (const candidate of uniqueCandidates) {
      const badge = await ctx.ai.verifyCandidatePatch(
        packet.languageId,
        packet.uri,
        candidate.proposedText,
        [finding.rule_id],
      );
      evaluated.push({ candidate, verificationBadge: badge });
    }

    evaluated.sort((a, b) => scoreEvaluatedCandidate(b) - scoreEvaluatedCandidate(a));
    const best = evaluated[0]!;
    const badge = best.verificationBadge;
    const verifiedClean = Boolean(badge && badge.passed && badge.newErrorCount === 0);
    const requirePassing = opts.requirePassingVerification ?? true;

    if (requirePassing && !verifiedClean) {
      return recordAttempt({
        attemptId,
        findingId: finding.id,
        ruleId: finding.rule_id,
        uri: packet.uri,
        status: badge ? 'verification-failed' : 'unverified',
        candidate: best.candidate,
        verificationBadge: badge,
        evaluatedCandidates: evaluated,
        cluster: packet.cluster,
        coneNodeCount,
        coneEdgeCount,
        upstreamMapping: packet.upstreamMapping,
        message: badge
          ? `Sandbox verifier '${badge.verifierName}' rejected candidate (${badge.newErrorCount} new error(s), passed=${badge.passed}).`
          : `No PatchSandboxVerifier registered for language '${packet.languageId}'; refusing unverified apply.`,
      });
    }

    // 3. Human-in-the-loop Diff approval via ctx.editor.previewPatchDiff with PatchVerificationBadge.
    const autoPreview = opts.autoPreview ?? true;
    const editor = ctx.get('editor');
    if (!autoPreview || !editor) {
      return recordAttempt({
        attemptId,
        findingId: finding.id,
        ruleId: finding.rule_id,
        uri: packet.uri,
        status: 'ready-for-review',
        candidate: best.candidate,
        verificationBadge: badge,
        evaluatedCandidates: evaluated,
        cluster: packet.cluster,
        coneNodeCount,
        coneEdgeCount,
        upstreamMapping: packet.upstreamMapping,
        message: `Verified candidate '${best.candidate.title}' ready for human review.`,
      });
    }

    if (editor.getDocumentText(packet.uri) === undefined) {
      await editor.openFile(packet.filePath, { focus: true }).catch(() => {});
    }

    // Reject stale full-file replacements if the user edited the document while candidate
    // generation or sandbox verification was awaiting completion.
    const liveBeforePreview = editor.getDocumentText(packet.uri);
    if (liveBeforePreview !== undefined && liveBeforePreview !== packet.originalText) {
      return recordAttempt({
        attemptId,
        findingId: finding.id,
        ruleId: finding.rule_id,
        uri: packet.uri,
        status: 'stale-source',
        candidate: best.candidate,
        verificationBadge: badge,
        evaluatedCandidates: evaluated,
        cluster: packet.cluster,
        coneNodeCount,
        coneEdgeCount,
        upstreamMapping: packet.upstreamMapping,
        message: `Document '${packet.filePath}' changed while generating/verifying patch; refusing to preview stale full-file replacement.`,
      });
    }

    const decision = await editor.previewPatchDiff({
      title: `${best.candidate.title} (${finding.rule_id})`,
      uri: packet.uri,
      originalText: packet.originalText,
      proposedText: best.candidate.proposedText,
      verificationBadge: badge,
    });

    if (decision === 'accepted') {
      const liveAfterPreview = editor.getDocumentText(packet.uri);
      if (
        liveAfterPreview !== undefined &&
        liveAfterPreview !== packet.originalText &&
        liveAfterPreview !== best.candidate.proposedText
      ) {
        return recordAttempt({
          attemptId,
          findingId: finding.id,
          ruleId: finding.rule_id,
          uri: packet.uri,
          status: 'stale-source',
          decision: 'rejected',
          candidate: best.candidate,
          verificationBadge: badge,
          evaluatedCandidates: evaluated,
          cluster: packet.cluster,
          coneNodeCount,
          coneEdgeCount,
          upstreamMapping: packet.upstreamMapping,
          message: `Document '${packet.filePath}' changed while Diff approval was open; refusing to overwrite newer edits.`,
        });
      }
      if (liveAfterPreview !== best.candidate.proposedText) {
        editor.updateBuffer(packet.uri, best.candidate.proposedText);
      }
    }

    return recordAttempt({
      attemptId,
      findingId: finding.id,
      ruleId: finding.rule_id,
      uri: packet.uri,
      status: decision === 'accepted' ? 'applied' : 'rejected',
      decision,
      candidate: best.candidate,
      verificationBadge: badge,
      evaluatedCandidates: evaluated,
      cluster: packet.cluster,
      coneNodeCount,
      coneEdgeCount,
      upstreamMapping: packet.upstreamMapping,
      message:
        decision === 'accepted'
          ? `Patch '${best.candidate.title}' verified and accepted into editor buffer.`
          : `Verified patch '${best.candidate.title}' was rejected by user.`,
    });
  };

  const mcpBridge = new McpBridgeServer({ ctx, proposeFix });

  // Register Dockview panel component.
  ctx.layout.registerPanelComponent('ai-fixer-panel', (el) => {
    panelContainer = el;
    renderPanel();
    return () => {
      if (panelContainer === el) panelContainer = undefined;
    };
  });

  if (config.openPanelOnStart) {
    ctx.layout.openPanel({
      id: 'vp-ai-fixer-panel',
      title: 'AI Fixer',
      component: 'ai-fixer-panel',
      location: 'right',
    });
  }

  // Register neutral commands (LIFO auto-disposed on unmount).
  ctx.command.registerCommand({
    id: 'aiFixer.proposeFix',
    title: 'AI Fixer: Generate, Sandbox-Verify & Preview Fix',
    category: 'AI Fixer',
    handler: async (findingOrId: unknown, rawOpts?: unknown) => {
      if (typeof findingOrId !== 'string' && (!findingOrId || typeof findingOrId !== 'object')) {
        throw new Error('aiFixer.proposeFix requires a diagnostic ID or EvaluatedDiagnostic');
      }
      const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {}) as ProposeFixOptions;
      return proposeFix(findingOrId as EvaluatedDiagnostic | string, opts);
    },
  });

  ctx.command.registerCommand({
    id: 'aiFixer.verifyPatch',
    title: 'AI Fixer: Sandbox-Verify Candidate Patch',
    category: 'AI Fixer',
    handler: async (uri: unknown, proposedText: unknown, rawOpts?: unknown) => {
      if (typeof uri !== 'string' || typeof proposedText !== 'string') {
        throw new Error('aiFixer.verifyPatch requires (uri, proposedText)');
      }
      const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {}) as {
        languageId?: string;
        targetRuleIds?: string[];
      };
      const norm = normalizeFileUri(uri);
      const languageId = opts.languageId ?? detectLanguageIdForPath(norm.filePath);
      return ctx.ai.verifyCandidatePatch(languageId, norm.uri, proposedText, opts.targetRuleIds);
    },
  });

  ctx.command.registerCommand({
    id: 'aiFixer.mcpHandleRequest',
    title: 'AI Fixer: Dispatch Zero-Port MCP JSON-RPC Request',
    category: 'AI Fixer',
    handler: async (req: unknown): Promise<McpJsonRpcResponse | undefined> => {
      if (!req || typeof req !== 'object') {
        throw new Error('aiFixer.mcpHandleRequest requires a JSON-RPC request object');
      }
      return mcpBridge.handleRequest(req as McpJsonRpcRequest);
    },
  });

  ctx.command.registerCommand({
    id: 'aiFixer.mcpListTools',
    title: 'AI Fixer: List Zero-Port MCP Tools',
    category: 'AI Fixer',
    handler: (): ReadonlyArray<McpToolDefinition> => mcpBridge.listTools(),
  });

  ctx.command.registerCommand({
    id: 'aiFixer.getState',
    title: 'AI Fixer: Inspect Patch History & MCP Status',
    category: 'AI Fixer',
    handler: (): AiFixerStateSnapshot => ({
      mcpEnabled: true,
      mcpToolCount: MCP_TOOL_DEFINITIONS.length,
      history: [...history],
      latestAttempt: history[history.length - 1],
    }),
  });
}

const AiFixerPlugin = { name, inject, apply };
export default AiFixerPlugin;
