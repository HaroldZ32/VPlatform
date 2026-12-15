import type { LspDiagnosticItem, LspRange0Based, SourceSpan1Based } from '@vplatform/contracts';

export interface ModuleRange { name: string; first: number; last: number }

// Keep line numbers while excluding tokens in strings, comments and macro definitions.
export function modules(text: string): ModuleRange[] {
  const clean = text.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\.|[^"\\])*"|\x60define[^\n]*/g,
    value => value.replace(/[^\n]/g, ' '));
  const result: ModuleRange[] = [];
  let current: ModuleRange | undefined;
  let line = 0;
  for (const token of clean.matchAll(/\n|\b(?:module|macromodule)\s+(?:(?:automatic|static)\s+)?(\\\S+|[\w$]+)|\bendmodule\b/g)) {
    if (token[1]) current = { name: token[1], first: line, last: line };
    else if (token[0] === 'endmodule' && current) {
      result.push({ ...current, last: line });
      current = undefined;
    }
    line += token[0].split('\n').length - 1;
  }
  return result;
}

export type Jump = LspRange0Based | SourceSpan1Based;
export interface Problem {
  uri: string;
  severity: number;
  rule: string;
  message: string;
  source?: string;
  span: Jump;
}

export function mergeDiagnostics(...sources: ReadonlyArray<readonly LspDiagnosticItem[]>): LspDiagnosticItem[] {
  const unique = new Map<string, LspDiagnosticItem>();
  for (const item of sources.flat()) {
    const { start, end } = item.range;
    unique.set(JSON.stringify([start.line, start.character, end.line, end.character, item.severity,
      String(item.code ?? ''), item.message]), item);
  }
  return [...unique.values()];
}

export const problemPanel = { id: 'vp-vedit-problems', component: 'vedit-problems',
  title: 'Problems', location: 'bottom' } as const;

export function problemsView(host: HTMLElement, jump: (span: Jump) => void) {
  const bar = document.createElement('div');
  bar.className = 'vp-problem-tools';
  const scope = document.createElement('select');
  scope.setAttribute('aria-label', 'Problems scope');
  for (const key of ['Module', 'File', 'Workspace']) scope.add(new Option(key, key));
  const filter = document.createElement('input');
  filter.placeholder = 'Filter problems…';
  const lock = document.createElement('button');
  lock.className = 'vp-btn vp-btn-sm';
  lock.textContent = 'Pin';
  const status = document.createElement('span');
  const tree = document.createElement('div');
  tree.className = 'vp-problem-tree';
  bar.append(scope, lock, filter, status);
  host.replaceChildren(bar, tree);
  type Target = {uri?: string; mod?: ModuleRange};
  let pinned: Target | undefined;
  let current: Target = {};
  let items: Problem[] = [];
  const collapsed = new Set<string>();
  function draw() {
    const { uri, mod } = pinned ?? current;
    const module = scope.value === 'Module' ? mod : undefined;
    const workspace = scope.value === 'Workspace';
    const query = filter.value.toLowerCase();
    const groups = new Map<string, Problem[]>();
    const counts = [0, 0, 0, 0];
    for (const item of items) {
      if (!workspace && uri !== item.uri) continue;
      const line = 'start' in item.span ? item.span.start.line : item.span.start_line - 1;
      if (module && (line < module.first || line > module.last)) continue;
      if (query && ![item.rule, item.message, item.source, item.uri].join(' ').toLowerCase().includes(query)) continue;
      const sev = Math.min(3, item.severity);
      const key = sev + '/' + item.rule;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(item);
      counts[sev]!++;
    }
    lock.disabled = workspace || !uri;
    status.textContent = workspace ? 'Workspace' : [uri?.split('/').pop() ?? 'No file',
      module?.name ?? (scope.value === 'Module' ? 'File scope' : '')].filter(Boolean).join(' · ');
    tree.replaceChildren();
    function group(parent: HTMLElement, key: string, label: string, sev: number) {
      const node = document.createElement('details');
      const title = document.createElement('summary');
      title.textContent = label;
      title.className = 'vp-problem-level-' + sev;
      node.open = !collapsed.has(key);
      node.ontoggle = () => { if (node.open) collapsed.delete(key); else collapsed.add(key); };
      node.append(title);
      parent.append(node);
      return node;
    }
    for (const [i, name] of ['Error', 'Warning', 'Info'].entries()) {
      const sev = i + 1;
      const section = group(tree, name, name + ' (' + counts[sev] + ')', sev);
      for (const [key, rows] of groups) {
        if (!key.startsWith(sev + '/')) continue;
        const rule = group(section, key, key.slice(2) + ' (' + rows.length + ')', sev);
        for (const row of rows) {
          const span = row.span;
          const line = 'start' in span ? span.start.line + 1 : span.start_line;
          const btn = document.createElement('button');
          btn.textContent = (workspace ? row.uri.split('/').pop() + ' ' : '') + 'L' + line + '   ' + row.message;
          btn.title = [row.uri, row.source, row.message].filter(Boolean).join('\n');
          btn.onclick = () => jump(row.span);
          rule.append(btn);
        }
      }
    }
  }
  filter.oninput = draw;
  scope.onchange = () => { pinned = undefined; lock.textContent = 'Pin'; draw(); };
  lock.onclick = () => {
    pinned = pinned ? undefined : current;
    lock.textContent = pinned ? 'Unpin' : 'Pin';
    draw();
  };
  return (target: Target, problems: Problem[]) => {
    current = target;
    items = problems;
    draw();
  };
}
