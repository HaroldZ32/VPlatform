import type { Context } from 'cordis';
import {
  createLspRange0Based,
  type LspPosition0Based,
  type LspRange0Based,
  type SourceSpan1Based,
} from '@vplatform/contracts';

interface TraceList {
  label: string;
  results: Array<{ label: string; span?: SourceSpan1Based | LspRange0Based }>;
}

interface Highlight {
  kind?: number;
  range: Pick<LspRange0Based, 'start' | 'end'>;
}

// A named port belongs to the child instance. Never query a same-named parent
// wire when the user clicks the port rather than its connection expression.
function signalAt(text: string, pos: LspPosition0Based, vhdl: boolean): string | undefined {
  const lines = text.split(/\r?\n/, pos.line + 1);
  const line = lines[pos.line];
  if (!line || pos.character > line.length) return;
  const prefix = lines.join('\n');
  const column = prefix.length - line.length + pos.character;
  const masked = prefix.replace(
    vhdl ? /--[^\n]*|"(?:[^"\n]|"")*"/g : /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\.|[^"\\])*(?:"|$)/g,
    token => ' '.repeat(token.length),
  );
  let start = column;
  while (start > 0 && /[\w$]/.test(masked[start - 1]!)) start--;
  let end = column;
  while (end < masked.length && /[\w$]/.test(masked[end]!)) end++;
  const word = masked.slice(start, end);
  if (!/^[A-Za-z_][\w$]*$/.test(word)) return;
  const before = masked.slice(0, start).trimEnd();
  if (before.endsWith('\x60') || before.endsWith('\\')) return;
  if (!before.endsWith('.')) return word;
  const dotted = /([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*)\.$/.exec(before);
  if (dotted) return `${dotted[1]}.${word}`;
  const statement = before.slice(before.lastIndexOf(';') + 1);
  const instance = [...statement.matchAll(/([A-Za-z_][\w$]*)\s*\(\s*\./g)].at(-1);
  return instance ? `${instance[1]}.${word}` : undefined;
}

export async function traceSignal(
  ctx: Context,
  doc: { uri: string; languageId: string; text: string },
  pos: LspPosition0Based,
  direction: 'drivers' | 'loads',
  moduleName?: string,
): Promise<TraceList> {
  const signal = signalAt(doc.text, pos, doc.languageId === 'vhdl');
  if (!signal) return { label: 'Place the cursor on a signal.', results: [] };
  const title = direction === 'drivers' ? 'Drivers' : 'Loads';
  const hierarchy = ctx.get('hierarchy');
  if (moduleName && hierarchy?.traceSignal) {
    const active = hierarchy.getActiveInstance();
    // A diagnostic can set activeHierPath to a complete signal path with
    // moduleName set to the root. Don't mistake that path for an instance.
    const instancePath = active?.moduleName === moduleName && active.activeHierPath.includes('.') &&
      !active.activeHierPath.startsWith(moduleName + '.')
      ? active.activeHierPath : undefined;
    const trace = await hierarchy.traceSignal({ moduleName, signal, direction, instancePath });
    if (trace) {
      const { edges, instancePaths, truncated } = trace;
      const scope = instancePaths.length === 1 ? instancePaths[0] : moduleName;
      const summary = !instancePaths.length ? 'Signal not resolved in the current hierarchy'
        : `${edges.length} direct edges · ${instancePaths.length} instance(s)`;
      return {
        label: `${title} · ${scope}.${signal} · ${summary}${truncated ? ' (partial)' : ''}`,
        results: edges.map(edge => ({
          label: `${edge.from} → ${edge.to} · ${edge.kind}`,
          span: edge.span,
        })),
      };
    }
  }

  // Standard LSP can distinguish local reads/writes, not cross-instance
  // connectivity. Never report arbitrary references as drivers or loads.
  const lsp = ctx.get('lsp');
  if (lsp?.getActiveServer(doc.languageId)) {
    const highlights = await lsp.request<unknown, Highlight[] | null>(
      doc.languageId, 'textDocument/documentHighlight',
      { textDocument: { uri: doc.uri }, position: pos },
    ).catch(() => undefined);
    const matches = highlights?.filter(item => item.kind === (direction === 'drivers' ? 3 : 2));
    if (matches?.length) {
      const kind = direction === 'drivers' ? 'writes' : 'reads';
      return {
        label: `${signal} · Local ${kind} (LSP only)`,
        results: matches.map(({ range }) => ({
          label: `${signal} · ${range.start.line + 1}:${range.start.character + 1}`,
          span: createLspRange0Based({ uri: doc.uri, start: range.start, end: range.end }),
        })),
      };
    }
  }
  return { label: `${title} · ${signal} · No signal analysis available at this position.`, results: [] };
}
