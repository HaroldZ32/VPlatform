import type { ModuleView, SchematicNode } from '@vplatform/contracts';
import type { OutlineSymbol } from './hierarchy.js';

// These hints only partition indexed names. Connectivity always comes from the
// elaborated graph, never from matching identifiers in source text.
function logicKinds(lines: string[], start?: number) {
  const kinds = new Map<string, string>();
  if (start === undefined) return kinds;
  const body: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!.split('//')[0]!;
    body.push(line);
    if (/\bendmodule\b/.test(line)) break;
  }
  const text = body.join('\n').replace(/\/\*[\s\S]*?\*\//g, ' ');
  for (const [, name, op, rhs] of text.matchAll(/\b(\w+)\s*(<=|=(?!=))\s*([^;]+);/g)) {
    if (op === '<=') kinds.set(name!, 'Registers');
    else if (rhs!.includes('?')) kinds.set(name!, 'MUX');
    else if (/[+*/-]/.test(rhs!)) kinds.set(name!, 'Arithmetic');
  }
  for (const [, name] of text.matchAll(/\bcase[zx]?\s*\(\s*(\w+)\s*\)/g)) kinds.set(name!, 'State / control');
  return kinds;
}

export function planModuleView(
  scope: string, signals: Map<string, number>, children: Map<string, OutlineSymbol>,
  ports: Map<string, { direction: string }>, roles: Map<string, string>,
  lines: string[], start: number | undefined, request?: ModuleView,
) {
  const folded = new Map<string, string>();
  const parents = new Map<string, string>();
  const groups: SchematicNode[] = [];
  const probes: string[] = [];
  const names = [...signals.keys(), ...children.keys()];
  const id = (name: string) => scope + '.' + name;
  const query = request?.focus?.trim();
  const focus = query && (names.find(n => n === query || id(n) === query) ??
    names.find(n => n.toLowerCase().includes(query.toLowerCase())));
  if (query && !focus) throw new Error('No signal or instance matching ' + query);
  if (names.length <= 36) return { folded, parents, groups, probes, view: undefined };

  const kinds = logicKinds(lines, start);
  const buckets = new Map<string, string[]>();
  for (const name of names) {
    const port = ports.get(name);
    const kind = children.has(name) ? 'Instances' : roles.has(name) ? 'Clock / reset'
      : port ? (port.direction === 'Input' ? 'Inputs' : 'Outputs') : kinds.get(name) ?? 'Logic';
    const bucket = buckets.get(kind) ?? [];
    bucket.push(name);
    buckets.set(kind, bucket);
  }

  // Each expansion exposes at most eight entries. Keep the most recently
  // requested branches and their ancestors when the local view gets crowded.
  const expanded = new Set<string>();
  const wanted = new Set<string>();
  for (const key of [...(request?.expanded ?? [])].reverse()) {
    const branch = key.split('/');
    if (wanted.size >= 7) break;
    while (branch.length) {
      wanted.add(branch.join('/'));
      branch.pop();
    }
  }
  const partition = (kind: string, items: string[], key: string, parent?: string): void => {
    if (items.length === 1) {
      if (parent) parents.set(id(items[0]!), parent);
      return;
    }
    if (wanted.has(key) || (focus && items.includes(focus))) {
      expanded.add(key);
      const width = Math.ceil(items.length / 8);
      for (let i = 0; i < items.length; i += width) {
        partition(kind, items.slice(i, i + width), key + '/' + i, key);
      }
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    for (const name of items) folded.set(id(name), key);
    if (signals.has(first)) probes.push(first, last);
    groups.push({
      id: key, hier_path: scope, kind: 'bus_bundle', groupSize: items.length, parentGroup: parent,
      label: '+ ' + kind + ' ×' + items.length, detail: first + ' … ' + last,
    });
  };
  for (const [kind, items] of buckets) {
    // Keep small interfaces and a few individual instances readable. Split
    // long homogeneous datapaths even at the root to expose their progression.
    const width = items.length <= 5 ? 1 : Math.ceil(items.length / Math.min(2, Math.ceil(items.length / 24)));
    for (let i = 0; i < items.length; i += width) {
      partition(kind, items.slice(i, i + width), '@' + kind.replace(/ /g, '').replace('/', '-') + ':' + i);
    }
  }
  const ordered = [...new Set([...(request?.expanded ?? []), ...expanded])].filter(k => expanded.has(k));
  const view: ModuleView = { expanded: ordered, focus: focus ? id(focus) : undefined };
  return { folded, parents, groups, probes, view };
}
