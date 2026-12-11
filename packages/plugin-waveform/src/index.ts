import { Context } from 'cordis';
import type {} from '@vplatform/contracts';
import type {
  EditorDecorationSpec,
  InlayHintItem,
  LspRange0Based,
  ObjectAnchor,
  SourceSpan1Based,
  TraceJumpSpec,
  WaveformProvider,
} from '@vplatform/contracts';
import { createLspRange0Based } from '@vplatform/contracts';
import { decodeVpw1Frame, type DecodedLodFrame } from './lodDecoder.js';
import {
  leafSignalName,
  ScopePrefixMapper,
  stripBitSlice,
  type ScopePrefixConfig,
} from './scopeMapper.js';
import {
  formatTimePs,
  WaveCanvasController,
  type WaveTrackDisplayMeta,
} from './waveCanvas.js';
import {
  WcpProtocolBridge,
  type WcpCommandMessage,
  type WcpItemDescriptor,
  type WcpServerResponse,
} from './wcpBridge.js';

export {
  decodeVpw1Frame,
  LodBucketKind,
  VPW1_HEADER_BYTES,
  VPW1_MAX_FRAME_BYTES,
  type DecodedLodFrame,
  type DecodedLodLabel,
  type DecodedLodRun,
  type DecodedLodTrack,
} from './lodDecoder.js';
export {
  leafSignalName,
  ScopePrefixMapper,
  stripBitSlice,
  type ScopePrefixConfig,
} from './scopeMapper.js';
export {
  formatTimePs,
  WaveCanvasController,
  type WaveCanvasOptions,
  type WaveTrackDisplayMeta,
} from './waveCanvas.js';
export {
  WcpProtocolBridge,
  type WcpBridgeCallbacks,
  type WcpCommandMessage,
  type WcpItemDescriptor,
  type WcpServerResponse,
} from './wcpBridge.js';

export const name = 'vp-plugin-waveform';
export const inject = ['transport', 'waveform', 'schematic', 'layout', 'command'] as const;

const FLAG_END_OF_STREAM = 0x01;

export interface WaveformPluginConfig {
  /** Open the Dockview Waveform panel immediately on mount (defaults to false). */
  readonly openPanelOnStart?: boolean;
  /** Optional custom frame scheduler for deterministic headless unit tests. */
  readonly scheduleFrame?: (cb: () => void) => () => void;
}

export interface WaveSessionSummary {
  readonly session_id: string;
  readonly path: string;
  readonly format: string;
  readonly backend_id: string;
  readonly timescale: string;
  readonly timescale_fs: number;
  readonly timescale_ps: number;
  readonly min_time_ps: number;
  readonly max_time_ps: number;
  readonly scope_count: number;
  readonly signal_count: number;
  readonly index_ms: number;
}

export interface ActiveTraceJumpBanner {
  readonly source: TraceJumpSpec['source'];
  readonly wavePath: string;
  readonly focusTimePs: bigint;
  readonly diagnosticId?: string;
  readonly originSpan?: SourceSpan1Based;
}

export interface WaveformStateSnapshot {
  readonly sessionId?: string;
  readonly wavePath?: string;
  readonly format?: string;
  readonly backendId?: string;
  readonly timescale: string;
  readonly minTimePs: bigint;
  readonly maxTimePs: bigint;
  readonly viewportStartPs: bigint;
  readonly viewportEndPs: bigint;
  readonly cursorTimePs: bigint;
  readonly scopeMap?: ScopePrefixConfig;
  readonly items: ReadonlyArray<WcpItemDescriptor>;
  readonly cursorValues: Record<string, string>;
  readonly activeTraceJump?: ActiveTraceJumpBanner;
  readonly lastLodByteLen: number;
  readonly lastLodFrame?: DecodedLodFrame;
  readonly paintCount: number;
}

interface TrackedSignalEntry {
  id: string;
  rtlPath: string;
  wavePath: string;
  label: string;
  color?: string;
}

function toBigIntPs(raw: number | string | bigint | undefined): bigint {
  if (typeof raw === 'bigint') return raw < 0n ? 0n : raw;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return 0n;
    return BigInt(Math.trunc(raw));
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    return BigInt(raw.trim());
  }
  return 0n;
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function isXzValue(val: string): boolean {
  const s = val.replace(/^0[xXbB]/, '');
  return /[xXzZuUwW]/.test(s);
}

/**
 * Zero-privilege Waveform Control (WCP) & 3-Window Back-Annotation Plugin (`vp-plugin-waveform`).
 *
 * Strictly depends only on `cordis` + `@vplatform/contracts`:
 * - Talks to `vplatform-host` (`vp-wave`) over zero-port `host/wave.*` RPCs & OS `fd 4` binary LOD stream.
 * - Exposes standard Surfer WCP command/event bridge (`WcpProtocolBridge`).
 * - Back-annotates live signal values (including `X`/`Z`) into BOTH `ctx.schematic.annotateLiveValues`
 *   and `ctx.editor` (inlay hints + decorations) whenever the cursor moves or a new cone opens.
 * - Provides unified `openCounterexampleOrFailureTrace` for Formal counterexamples & `cocotb`/simulation failures.
 */
export function apply(ctx: Context, config: WaveformPluginConfig = {}): void {
  const mapper = new ScopePrefixMapper();
  const canvasCtrl = new WaveCanvasController({
    vncCrisp: ctx.layout.isVncCrispMode(),
    scheduleFrame: config.scheduleFrame,
  });

  let disposed = false;
  let sessionId: string | undefined;
  let wavePath: string | undefined;
  let waveFormat: string | undefined;
  let backendId: string | undefined;
  let timescale = '1ps';
  let minTimePs = 0n;
  let maxTimePs = 0n;
  let viewportStartPs = 0n;
  let viewportEndPs = 0n;
  let cursorTimePs = 0n;
  let activeTraceJump: ActiveTraceJumpBanner | undefined;

  let tracked: TrackedSignalEntry[] = [];
  let itemSeq = 0;
  let nextStreamId = 21_000;
  let loadGen = 0;
  let cursorGen = 0;
  let lodGen = 0;

  let latestCursorValues = new Map<string, string>();
  let unambiguousValuesByLeaf = new Map<string, string>();
  let lastLodByteLen = 0;
  let lastLodFrame: DecodedLodFrame | undefined;

  let panelContainer: HTMLElement | undefined;
  let statusEl: HTMLElement | undefined;
  let bannerEl: HTMLElement | undefined;
  let canvasEl: HTMLCanvasElement | undefined;
  let activeDecoDispose: (() => void) | undefined;

  const ensurePanelOpen = (): void => {
    if (disposed) return;
    if (ctx.layout.listPanels().some((p) => p.id === 'vp-waveform-panel')) {
      return;
    }
    ctx.layout.openPanel({
      id: 'vp-waveform-panel',
      title: 'Waveform',
      component: 'waveform-panel',
      location: 'bottom',
    });
  };

  const toDisplayMeta = (): WaveTrackDisplayMeta[] =>
    tracked.map((t) => ({
      id: t.id,
      label: t.label,
      rtlPath: t.rtlPath,
      color: t.color,
      cursorValue: latestCursorValues.get(t.rtlPath) ?? latestCursorValues.get(t.wavePath),
    }));

  const updatePanelStatus = (): void => {
    if (disposed) return;
    if (bannerEl) {
      if (activeTraceJump) {
        bannerEl.textContent = `[${activeTraceJump.source.toUpperCase()}] Focus @ ${formatTimePs(activeTraceJump.focusTimePs)}${
          activeTraceJump.diagnosticId ? ` (${activeTraceJump.diagnosticId})` : ''
        }`;
        bannerEl.style.display = 'block';
      } else {
        bannerEl.textContent = '';
        bannerEl.style.display = 'none';
      }
    }
    if (statusEl) {
      statusEl.textContent = sessionId
        ? `${waveFormat ?? 'wave'} (${backendId ?? 'builtin'}) | ${tracked.length} sigs | Cursor: ${formatTimePs(cursorTimePs)} | Window: ${formatTimePs(viewportStartPs)}..${formatTimePs(viewportEndPs)} | LOD: ${lastLodByteLen}B`
        : 'No waveform loaded. Invoke waveform.open or waveform.openTrace.';
    }
  };

  const clearEditorDecorations = (): void => {
    if (activeDecoDispose) {
      activeDecoDispose();
      activeDecoDispose = undefined;
    }
  };

  const isDocumentEligibleForLiveValues = (
    docPath: string,
    docText: string,
  ): boolean => {
    const activeInst = ctx.get('hierarchy')?.getActiveInstance();
    if (activeInst?.moduleName) {
      const escaped = activeInst.moduleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const hasMatchingModule = new RegExp(`\\bmodule\\s+${escaped}\\b`).test(docText);
      const isOriginFile = activeTraceJump?.originSpan?.file === docPath;
      return hasMatchingModule || isOriginFile;
    }
    if (activeTraceJump?.originSpan?.file) {
      return docPath === activeTraceJump.originSpan.file;
    }
    return true;
  };

  const lookupLiveValueForIdent = (ident: string): string | undefined => {
    const activeHier = ctx.get('hierarchy')?.getActiveInstance()?.activeHierPath?.trim();
    if (activeHier) {
      // Strictly scope to the active instance; never fall back to another instance's leaf value!
      return latestCursorValues.get(`${activeHier}.${ident}`);
    }
    return unambiguousValuesByLeaf.get(ident);
  };

  const refreshEditorDecorations = (): void => {
    clearEditorDecorations();
    if (disposed || (latestCursorValues.size === 0 && unambiguousValuesByLeaf.size === 0)) return;
    const editor = ctx.get('editor');
    if (!editor) return;

    const specs: EditorDecorationSpec[] = [];
    for (const doc of editor.getOpenDocuments()) {
      const text = editor.getDocumentText(doc.uri);
      if (!text || !isDocumentEligibleForLiveValues(doc.path, text)) continue;
      const lines = text.split(/\r?\n/);
      for (let lineIdx = 0; lineIdx < lines.length && specs.length < 200; lineIdx += 1) {
        const line = lines[lineIdx]!;
        const identRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
        let m: RegExpExecArray | null;
        while ((m = identRe.exec(line)) !== null) {
          const val = lookupLiveValueForIdent(m[1]!);
          if (val === undefined) continue;
          const col = m.index;
          specs.push({
            range: createLspRange0Based({
              uri: doc.uri,
              start: { line: lineIdx, character: col },
              end: { line: lineIdx, character: col + m[1]!.length },
            }),
            className: isXzValue(val) ? 'vp-wave-live-xz' : 'vp-wave-live-val',
            hoverMessage: `@ ${formatTimePs(cursorTimePs)}: ${m[1]} = ${val}`,
          });
          break; // At most one live decoration per source line to keep VEdit crisp.
        }
      }
    }
    if (specs.length > 0) {
      activeDecoDispose = editor.registerDecorationLayer('vp-plugin-waveform-cursor', specs);
    }
  };

  // Register VEdit live-value Inlay Hint provider via nested Cordis injection so it works
  // regardless of whether VEdit mounts before or after WaveformPlugin.
  ctx.use({
    name: 'vp-plugin-waveform:editor-inlay',
    inject: ['editor'],
    apply(subCtx) {
      subCtx.editor.registerInlayProvider(
        'vp-plugin-waveform-values',
        async (uri: string, range: LspRange0Based): Promise<InlayHintItem[]> => {
          if (
            disposed ||
            !sessionId ||
            (latestCursorValues.size === 0 && unambiguousValuesByLeaf.size === 0)
          ) {
            return [];
          }
          const text = subCtx.editor.getDocumentText(uri);
          const docPath = uri.startsWith('file://') ? uri.slice('file://'.length) : uri;
          if (!text || !isDocumentEligibleForLiveValues(docPath, text)) return [];
          const lines = text.split(/\r?\n/);
          const startLine = Math.max(0, range.start.line);
          const endLine = Math.min(lines.length - 1, range.end.line);
          const hints: InlayHintItem[] = [];
          for (let lineIdx = startLine; lineIdx <= endLine; lineIdx += 1) {
            const line = lines[lineIdx]!;
            const seenOnLine = new Set<string>();
            const identRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
            let m: RegExpExecArray | null;
            while ((m = identRe.exec(line)) !== null) {
              const ident = m[1]!;
              if (seenOnLine.has(ident)) continue;
              const val = lookupLiveValueForIdent(ident);
              if (val === undefined) continue;
              seenOnLine.add(ident);
              hints.push({
                line: lineIdx,
                character: m.index + ident.length,
                label: ` = ${val}`,
              });
            }
          }
          return hints;
        },
      );
    },
  });

  const closeCurrentSession = async (): Promise<void> => {
    const prev = sessionId;
    sessionId = undefined;
    wavePath = undefined;
    waveFormat = undefined;
    backendId = undefined;
    lastLodFrame = undefined;
    lastLodByteLen = 0;
    latestCursorValues.clear();
    unambiguousValuesByLeaf.clear();
    clearEditorDecorations();
    if (prev) {
      try {
        await ctx.transport.request('host/wave.close', { session_id: prev });
      } catch {
        // Best-effort close on teardown/switch.
      }
    }
  };

  const fetchViewportLod = async (): Promise<DecodedLodFrame | undefined> => {
    if (disposed || !sessionId || tracked.length === 0) {
      lastLodFrame = undefined;
      lastLodByteLen = 0;
      canvasCtrl.setFrame(undefined, toDisplayMeta(), cursorTimePs);
      updatePanelStatus();
      return undefined;
    }

    const myGen = ++lodGen;
    const activeSid = sessionId;
    const streamId = nextStreamId++;
    const pixelWidth = Math.max(64, Math.min(4096, canvasCtrl.getPlotWidth()));
    const chunks: Uint8Array[] = [];
    let eosSeen = false;
    let resolveEos: (() => void) | undefined;
    const eosPromise = new Promise<void>((resolve) => {
      resolveEos = resolve;
    });

    // Subscribe to binary stream BEFORE firing the RPC so OS fd 4 frames can never race ahead.
    const binStream = ctx.transport.openBinaryStream(streamId, (chunk, flags) => {
      chunks.push(chunk);
      if ((flags & FLAG_END_OF_STREAM) !== 0) {
        eosSeen = true;
        resolveEos?.();
      }
    });

    try {
      const meta = await ctx.transport.request<
        Record<string, unknown>,
        {
          delivered_via_binary_pipe: boolean;
          byte_len: number;
          payload_bytes?: number[];
        }
      >('host/wave.queryViewportLod', {
        session_id: activeSid,
        paths: tracked.map((t) => t.rtlPath),
        start_time_ps: viewportStartPs.toString(),
        end_time_ps: viewportEndPs.toString(),
        pixel_width: pixelWidth,
        scope_map: mapper.toHostPayload(),
        stream_id: streamId,
        include_inline_bytes: ctx.transport.mode === 'mock',
      });

      if (disposed || myGen !== lodGen || sessionId !== activeSid) {
        return undefined;
      }

      let rawBytes: Uint8Array | undefined;
      if (meta.delivered_via_binary_pipe) {
        if (!eosSeen) {
          await Promise.race([
            eosPromise,
            new Promise<void>((resolve) => setTimeout(resolve, 1500)),
          ]);
        }
        if (chunks.length > 0) {
          rawBytes = concatUint8Arrays(chunks);
        }
      }
      if (!rawBytes && Array.isArray(meta.payload_bytes)) {
        rawBytes = Uint8Array.from(meta.payload_bytes);
      }
      if (!rawBytes || rawBytes.byteLength === 0) {
        return undefined;
      }

      if (disposed || myGen !== lodGen || sessionId !== activeSid) {
        return undefined;
      }

      const decoded = decodeVpw1Frame(rawBytes);
      lastLodByteLen = rawBytes.byteLength;
      lastLodFrame = decoded;
      canvasCtrl.setFrame(decoded, toDisplayMeta(), cursorTimePs);
      updatePanelStatus();
      return decoded;
    } finally {
      binStream.close();
    }
  };

  const queryValuesAtTime = async (
    hierPaths: string[],
    timePs: bigint,
  ): Promise<Record<string, string>> => {
    if (disposed || !sessionId || hierPaths.length === 0) return {};
    const res = await ctx.transport.request<
      Record<string, unknown>,
      { values?: Record<string, string> }
    >('host/wave.queryValuesAtTime', {
      session_id: sessionId,
      paths: hierPaths,
      time_ps: timePs.toString(),
      scope_map: mapper.toHostPayload(),
      format: 'auto',
    });
    return res.values ?? {};
  };

  const syncBackAnnotation = async (timePs: bigint, activeGen: number): Promise<void> => {
    if (disposed || !sessionId) return;
    const activeSid = sessionId;

    // Collect union of tracked waveform signals + active Schematic logic-cone paths!
    const querySet = new Set<string>();
    for (const item of tracked) {
      querySet.add(item.rtlPath);
    }
    const activeGraph = ctx.schematic.getActiveGraph();
    if (activeGraph) {
      for (const node of activeGraph.nodes) {
        if (node.hier_path) querySet.add(node.hier_path);
      }
      for (const edge of activeGraph.edges) {
        if (edge.signal) querySet.add(edge.signal);
      }
    }

    const paths = Array.from(querySet);
    const values = paths.length > 0 ? await queryValuesAtTime(paths, timePs) : {};
    if (disposed || activeGen !== cursorGen || sessionId !== activeSid) {
      return;
    }

    const nextByPath = new Map<string, string>();
    const leafOwners = new Map<string, Set<string>>();
    const leafValueCandidate = new Map<string, string>();
    for (const [k, v] of Object.entries(values)) {
      nextByPath.set(k, v);
      const base = stripBitSlice(k);
      if (!nextByPath.has(base)) {
        nextByPath.set(base, v);
      }
      const rtlMapped = mapper.waveToRtl(k);
      if (!nextByPath.has(rtlMapped)) {
        nextByPath.set(rtlMapped, v);
      }
      const leaf = leafSignalName(rtlMapped);
      const canonicalBase = stripBitSlice(rtlMapped);
      if (leaf) {
        let owners = leafOwners.get(leaf);
        if (!owners) {
          owners = new Set();
          leafOwners.set(leaf, owners);
        }
        owners.add(canonicalBase);
        leafValueCandidate.set(leaf, v);
      }
    }
    const nextUnambiguousLeaf = new Map<string, string>();
    for (const [leaf, owners] of leafOwners) {
      if (owners.size === 1) {
        const val = leafValueCandidate.get(leaf);
        if (val !== undefined) nextUnambiguousLeaf.set(leaf, val);
      }
    }

    latestCursorValues = nextByPath;
    unambiguousValuesByLeaf = nextUnambiguousLeaf;

    // 1. Back-annotate Schematic live values (including X/Z highlights).
    ctx.schematic.annotateLiveValues(timePs, nextByPath);

    // 2. Back-annotate open VEdit buffers with non-intrusive decorations (inlay hints read latestValuesByLeaf).
    refreshEditorDecorations();

    // 3. Repaint waveform canvas cursor + signal value column.
    canvasCtrl.setCursor(timePs, toDisplayMeta());
    updatePanelStatus();
  };

  const loadWaveform = async (
    filePath: string,
    scopeMap?: ScopePrefixConfig,
  ): Promise<void> => {
    const myLoadGen = ++loadGen;
    const prevWavePath = wavePath;
    mapper.setConfig(scopeMap);
    await closeCurrentSession();
    if (disposed || myLoadGen !== loadGen) return;
    if (prevWavePath !== undefined && prevWavePath !== filePath) {
      tracked = [];
    }

    const summary = await ctx.transport.request<Record<string, unknown>, WaveSessionSummary>(
      'host/wave.open',
      { path: filePath },
    );
    if (disposed || myLoadGen !== loadGen) {
      await ctx.transport.request('host/wave.close', { session_id: summary.session_id }).catch(() => {});
      return;
    }

    sessionId = summary.session_id;
    wavePath = summary.path;
    waveFormat = summary.format;
    backendId = summary.backend_id;
    timescale = summary.timescale || '1ps';
    minTimePs = toBigIntPs(summary.min_time_ps);
    maxTimePs = toBigIntPs(summary.max_time_ps);
    viewportStartPs = minTimePs;
    viewportEndPs = maxTimePs > minTimePs ? maxTimePs : minTimePs + 1000n;
    cursorTimePs = minTimePs;
    activeTraceJump = undefined;

    ensurePanelOpen();
    await fetchViewportLod();
    if (disposed || myLoadGen !== loadGen) return;
    if (tracked.length > 0) {
      const myCursorGen = ++cursorGen;
      await syncBackAnnotation(cursorTimePs, myCursorGen);
    } else {
      updatePanelStatus();
    }
  };

  const addSignalPaths = async (rawPaths: string[]): Promise<string[]> => {
    const addedIds: string[] = [];
    for (const raw of rawPaths) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const rtlPath = mapper.waveToRtl(trimmed);
      const wavePathMapped = mapper.rtlToWave(rtlPath);
      const existing = tracked.find(
        (t) => t.rtlPath === rtlPath || t.wavePath === wavePathMapped,
      );
      if (existing) {
        addedIds.push(existing.id);
        continue;
      }
      const id = `witem-${++itemSeq}`;
      tracked.push({
        id,
        rtlPath,
        wavePath: wavePathMapped,
        label: leafSignalName(rtlPath),
      });
      addedIds.push(id);
    }
    if (sessionId) {
      await fetchViewportLod();
      const myCursorGen = ++cursorGen;
      await syncBackAnnotation(cursorTimePs, myCursorGen);
    } else {
      updatePanelStatus();
    }
    return addedIds;
  };

  const addSignals = async (anchors: ObjectAnchor[]): Promise<void> => {
    await addSignalPaths(anchors.map((a) => a.hier_path));
  };

  const setCursor = async (timePs: bigint): Promise<void> => {
    if (disposed) return;
    const clamped = timePs < 0n ? 0n : timePs;
    cursorTimePs = clamped;
    const myCursorGen = ++cursorGen;

    ctx[Context.root].emit('waveform/cursorChanged', {
      timePs: clamped,
      timescale,
    });
    wcpBridge.recordEvent({
      type: 'event',
      event: 'cursor_set',
      timestamp: clamped.toString(),
    });

    await syncBackAnnotation(clamped, myCursorGen);
  };

  const setViewportRange = async (startPs: bigint, endPs: bigint): Promise<void> => {
    if (endPs < startPs) {
      throw new Error('Viewport endTimePs must be >= startTimePs');
    }
    viewportStartPs = startPs;
    viewportEndPs = endPs;
    await fetchViewportLod();
  };

  const zoomToFit = async (): Promise<void> => {
    viewportStartPs = minTimePs;
    viewportEndPs = maxTimePs > minTimePs ? maxTimePs : minTimePs + 1000n;
    await fetchViewportLod();
  };

  const setViewportCenter = async (centerPs: bigint): Promise<void> => {
    const curSpan = viewportEndPs > viewportStartPs ? viewportEndPs - viewportStartPs : 1000n;
    const half = curSpan / 2n;
    const start = centerPs > half ? centerPs - half : 0n;
    const end = start + curSpan;
    await setViewportRange(start, end);
  };

  const openCounterexampleOrFailureTrace = async (spec: TraceJumpSpec): Promise<void> => {
    if (disposed) return;

    // 1. Load waveform (or reuse session if already open on the exact same file & scopeMap).
    const sameScope =
      mapper.getConfig()?.rtlPrefix === spec.scopeMap?.rtlPrefix &&
      mapper.getConfig()?.wavePrefix === spec.scopeMap?.wavePrefix;
    if (!sessionId || wavePath !== spec.wavePath || !sameScope) {
      await loadWaveform(spec.wavePath, spec.scopeMap);
    }

    activeTraceJump = {
      source: spec.source,
      wavePath: spec.wavePath,
      focusTimePs: spec.focusTimePs,
      diagnosticId: spec.diagnosticId,
      originSpan: spec.originSpan,
    };

    ensurePanelOpen();

    // 2. Add all key signals from counterexample / simulation assertion without redundant intermediate LOD fetch.
    if (spec.keySignals.length > 0) {
      for (const anchor of spec.keySignals) {
        const trimmed = anchor.hier_path.trim();
        if (!trimmed) continue;
        const rtlPath = mapper.waveToRtl(trimmed);
        const wavePathMapped = mapper.rtlToWave(rtlPath);
        if (!tracked.some((t) => t.rtlPath === rtlPath || t.wavePath === wavePathMapped)) {
          tracked.push({
            id: `witem-${++itemSeq}`,
            rtlPath,
            wavePath: wavePathMapped,
            label: leafSignalName(rtlPath),
          });
        }
      }
    }

    // 3. Center viewport tightly around `focusTimePs` so the failing cycle is immediately visible.
    const totalSpan = maxTimePs > minTimePs ? maxTimePs - minTimePs : 1000n;
    const focusWindow = totalSpan > 20n ? totalSpan / 4n : totalSpan;
    const half = focusWindow / 2n;
    const clampedStart =
      spec.focusTimePs > minTimePs + half ? spec.focusTimePs - half : minTimePs;
    const clampedEnd =
      clampedStart + focusWindow <= maxTimePs && maxTimePs > clampedStart
        ? clampedStart + focusWindow
        : maxTimePs > clampedStart
          ? maxTimePs
          : clampedStart + 1000n;
    viewportStartPs = clampedStart;
    viewportEndPs = clampedEnd;
    await fetchViewportLod();

    // 4. Jump editor to Formal property / cocotb test failure line BEFORE cursor back-annotation
    //    so newly opened documents immediately receive live cursor decorations & inlay hints.
    if (spec.originSpan) {
      const editor = ctx.get('editor');
      if (editor) {
        const upstream = await ctx
          .get('sourcemap')
          ?.resolveUpstream(spec.originSpan)
          .catch(() => undefined);
        await editor
          .openSpan(upstream?.upstreamSpan ?? spec.originSpan, { focus: true, highlight: true })
          .catch(() => {});
      }
    }

    // 5. Lock cursor on failing cycle -> triggers Schematic + VEdit 3-window back-annotation!
    await setCursor(spec.focusTimePs);

    updatePanelStatus();
  };

  // Standard Surfer WCP Bridge bound directly to plugin state.
  const wcpBridge = new WcpProtocolBridge({
    getItems: () =>
      tracked.map((t) => ({
        id: t.id,
        name: t.label,
        wavePath: t.wavePath,
        rtlPath: t.rtlPath,
        color: t.color,
      })),
    addVariables: (variables) => addSignalPaths(variables),
    addScope: async (scope, recursive) => {
      if (!sessionId) return [];
      const activeSid = sessionId;
      const queue: string[] = [scope];
      const visited = new Set<string>();
      const collectedPaths: string[] = [];
      const pageSize = 256;

      while (queue.length > 0) {
        const curScope = queue.shift()!;
        if (visited.has(curScope)) continue;
        visited.add(curScope);

        let offset = 0;
        while (true) {
          const res = await ctx.transport.request<
            Record<string, unknown>,
            { total?: number; signals?: Array<{ full_path: string }> }
          >('host/wave.listSignals', {
            session_id: activeSid,
            scope_path: curScope,
            offset,
            limit: pageSize,
          });
          const batch = res.signals ?? [];
          for (const sig of batch) {
            collectedPaths.push(sig.full_path);
          }
          offset += batch.length;
          const total = res.total ?? offset;
          if (batch.length === 0 || offset >= total) {
            break;
          }
        }

        if (recursive) {
          const childRes = await ctx.transport.request<
            Record<string, unknown>,
            { scopes?: Array<{ full_path: string }> }
          >('host/wave.listScopes', {
            session_id: activeSid,
            parent_path: curScope,
          });
          for (const child of childRes.scopes ?? []) {
            if (!visited.has(child.full_path)) {
              queue.push(child.full_path);
            }
          }
        }
      }

      return addSignalPaths(collectedPaths);
    },
    removeItems: async (ids) => {
      const drop = new Set(ids);
      tracked = tracked.filter((t) => !drop.has(t.id));
      await fetchViewportLod();
    },
    setItemColor: (id, color) => {
      const hit = tracked.find((t) => t.id === id);
      if (hit) {
        hit.color = color;
        canvasCtrl.setFrame(lastLodFrame, toDisplayMeta(), cursorTimePs);
      }
    },
    focusItem: (id) => {
      const hit = tracked.find((t) => t.id === id);
      if (hit && statusEl) {
        statusEl.textContent = `Focused signal: ${hit.rtlPath}`;
      }
    },
    clear: async () => {
      tracked = [];
      activeTraceJump = undefined;
      await closeCurrentSession();
      canvasCtrl.setFrame(undefined, [], 0n);
      updatePanelStatus();
    },
    load: (source) => loadWaveform(source, mapper.getConfig()),
    zoomToFit,
    setViewportCenter,
    setViewportRange,
    setCursor,
  });

  // Register as the neutral WaveformProvider on ctx.waveform.
  const provider: WaveformProvider = {
    id: name,
    loadWaveform,
    addSignals,
    setCursor,
    queryValuesAtTime,
    openCounterexampleOrFailureTrace,
  };
  ctx.waveform.registerProvider(provider);

  // Automatically back-annotate newly opened Schematic cones when a waveform session is active!
  ctx.on('schematic/graphChanged', () => {
    if (disposed || !sessionId) return;
    const myCursorGen = ++cursorGen;
    void syncBackAnnotation(cursorTimePs, myCursorGen);
  });

  // Clean LIFO unmount cleanup.
  ctx.effect(() => () => {
    disposed = true;
    loadGen += 1;
    cursorGen += 1;
    lodGen += 1;
    canvasCtrl.detach();
    clearEditorDecorations();
    panelContainer = undefined;
    statusEl = undefined;
    bannerEl = undefined;
    canvasEl = undefined;
    if (sessionId) {
      const sid = sessionId;
      sessionId = undefined;
      void ctx.transport.request('host/wave.close', { session_id: sid }).catch(() => {});
    }
  });

  // Dockview panel UI component.
  ctx.layout.registerPanelComponent('waveform-panel', (el) => {
    panelContainer = el;
    el.innerHTML = '';

    const root = document.createElement('div');
    root.className = 'vp-waveform-panel';

    const toolbar = document.createElement('div');
    toolbar.className = 'vp-waveform-toolbar';
    const title = document.createElement('strong');
    title.textContent = 'Waveform (WCP + VPW1 LOD, 0 TCP ports)';
    const fitBtn = document.createElement('button');
    fitBtn.type = 'button';
    fitBtn.textContent = 'Zoom Fit';
    fitBtn.addEventListener('click', () => {
      void zoomToFit();
    });
    toolbar.append(title, fitBtn);

    const banner = document.createElement('div');
    banner.className = 'vp-waveform-banner';
    banner.style.display = 'none';
    bannerEl = banner;

    const stage = document.createElement('div');
    stage.className = 'vp-waveform-stage';
    const canvas = document.createElement('canvas');
    canvas.className = 'vp-waveform-canvas';
    canvas.addEventListener('click', (ev) => {
      const rect = canvas.getBoundingClientRect();
      const logicalX =
        rect.width > 0
          ? ((ev.clientX - rect.left) * canvasCtrl.getWidth()) / rect.width
          : ev.clientX - rect.left;
      const clickedPs = canvasCtrl.pixelToTimePs(logicalX);
      if (clickedPs !== undefined) {
        void setCursor(clickedPs);
      }
    });
    canvas.addEventListener('contextmenu', (ev) => {
      const menu = ctx.get('contextMenu');
      if (!menu) return;
      ev.preventDefault();
      ev.stopPropagation();
      menu.show({ x: ev.clientX, y: ev.clientY }, [
        {
          label: 'Zoom Fit',
          disabled: !sessionId,
          action: () => void zoomToFit(),
        },
        {
          label: 'Copy Cursor Time',
          disabled: !sessionId,
          action: () => {
            if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
              void navigator.clipboard.writeText(formatTimePs(cursorTimePs)).catch(() => {});
            }
          },
        },
      ]);
    });
    canvasEl = canvas;
    stage.append(canvas);

    let resizeObserver: ResizeObserver | undefined;
    const syncStageSize = () => {
      const w = stage.clientWidth;
      const h = stage.clientHeight;
      if (w > 0 && h > 0) {
        const prevPlotW = canvasCtrl.getPlotWidth();
        canvasCtrl.resize(w, h);
        if (sessionId && tracked.length > 0 && Math.abs(canvasCtrl.getPlotWidth() - prevPlotW) >= 32) {
          void fetchViewportLod();
        }
      }
    };
    if (typeof globalThis.ResizeObserver === 'function') {
      resizeObserver = new globalThis.ResizeObserver(() => syncStageSize());
      resizeObserver.observe(stage);
    }

    const status = document.createElement('div');
    status.className = 'vp-waveform-status';
    statusEl = status;

    root.append(toolbar, banner, stage, status);
    el.append(root);

    canvasCtrl.setVncCrispMode(ctx.layout.isVncCrispMode());
    syncStageSize();
    canvasCtrl.attach(canvas);
    updatePanelStatus();

    return () => {
      resizeObserver?.disconnect();
      if (panelContainer === el) {
        canvasCtrl.detach();
        panelContainer = undefined;
        statusEl = undefined;
        bannerEl = undefined;
        canvasEl = undefined;
      }
    };
  });

  if (config.openPanelOnStart) {
    ctx.layout.openPanel({
      id: 'vp-waveform-panel',
      title: 'Waveform',
      component: 'waveform-panel',
      location: 'bottom',
    });
  }

  // Register neutral commands (auto-disposed on unmount).
  ctx.command.registerCommand({
    id: 'waveform.open',
    title: 'Waveform: Open Trace File',
    category: 'Waveform',
    handler: async (filePath: unknown, rawScopeMap?: unknown) => {
      if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error('waveform.open requires a file path');
      }
      const scopeMap =
        rawScopeMap && typeof rawScopeMap === 'object'
          ? (rawScopeMap as ScopePrefixConfig)
          : undefined;
      await loadWaveform(filePath, scopeMap);
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'waveform.addSignals',
    title: 'Waveform: Add Signals to Trace View',
    category: 'Waveform',
    handler: async (rawSignals: unknown) => {
      if (!Array.isArray(rawSignals)) {
        throw new Error('waveform.addSignals requires an array of paths or ObjectAnchors');
      }
      const paths = rawSignals
        .map((s) =>
          typeof s === 'string'
            ? s
            : s && typeof s === 'object' && typeof (s as { hier_path?: unknown }).hier_path === 'string'
              ? (s as { hier_path: string }).hier_path
              : '',
        )
        .filter(Boolean);
      const ids = await addSignalPaths(paths);
      return { ids, state: getStateSnapshot() };
    },
  });

  ctx.command.registerCommand({
    id: 'waveform.setCursor',
    title: 'Waveform: Move Cursor & Back-Annotate',
    category: 'Waveform',
    handler: async (rawTimePs: unknown) => {
      const ts = toBigIntPs(rawTimePs as number | string | bigint);
      await setCursor(ts);
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'waveform.zoomRange',
    title: 'Waveform: Set Viewport Range',
    category: 'Waveform',
    handler: async (rawStartPs: unknown, rawEndPs: unknown) => {
      await setViewportRange(
        toBigIntPs(rawStartPs as number | string | bigint),
        toBigIntPs(rawEndPs as number | string | bigint),
      );
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'waveform.openTrace',
    title: 'Waveform: Open Counterexample or Simulation Failure Trace',
    category: 'Waveform',
    handler: async (rawSpec: unknown) => {
      if (!rawSpec || typeof rawSpec !== 'object') {
        throw new Error('waveform.openTrace requires a TraceJumpSpec');
      }
      await openCounterexampleOrFailureTrace(rawSpec as TraceJumpSpec);
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'waveform.wcpDispatch',
    title: 'Waveform: Dispatch Zero-Port WCP Control Message',
    category: 'Waveform',
    handler: async (rawMsg: unknown): Promise<WcpServerResponse> => {
      if (!rawMsg || typeof rawMsg !== 'object') {
        return { type: 'error', message: 'Invalid WCP message' };
      }
      return wcpBridge.dispatch(rawMsg as WcpCommandMessage);
    },
  });

  const getStateSnapshot = (): WaveformStateSnapshot => ({
    sessionId,
    wavePath,
    format: waveFormat,
    backendId,
    timescale,
    minTimePs,
    maxTimePs,
    viewportStartPs,
    viewportEndPs,
    cursorTimePs,
    scopeMap: mapper.getConfig(),
    items: tracked.map((t) => ({
      id: t.id,
      name: t.label,
      wavePath: t.wavePath,
      rtlPath: t.rtlPath,
      color: t.color,
    })),
    cursorValues: Object.fromEntries(latestCursorValues.entries()),
    activeTraceJump,
    lastLodByteLen,
    lastLodFrame,
    paintCount: canvasCtrl.getPaintCount(),
  });

  ctx.command.registerCommand({
    id: 'waveform.getState',
    title: 'Waveform: Inspect Active Session & Cursor State',
    category: 'Waveform',
    handler: (): WaveformStateSnapshot => getStateSnapshot(),
  });
}

const WaveformPlugin = { name, inject, apply };
export default WaveformPlugin;
