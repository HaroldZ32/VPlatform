import {
  createSourceSpan1Based, utf16Col0ToUtf8Col1, utf8Col1ToUtf16Col0,
  type ConeSubgraph, type DaemonHandle, type ModuleView, type SchematicNode,
} from '@vplatform/contracts';
import {
  PROVIDER_ID, canonicalizeSpanFilePath, type RawVeriCoreSpan, type SpanFileResolutionContext,
} from './adapter.js';
import {
  findInstances, isWire, MAX_TRACE_EDGES, MAX_TRACE_NODES, nodeDetail, readModuleTree, sourceReader,
  type GraphEdge, type OutlineSymbol, type ReadSource, type ResolvedSymbol,
} from './hierarchy.js';
import { planModuleView } from './moduleGroups.js';

interface ModuleSummary {
  ports?: { name: string; direction: string; width: number; span?: RawVeriCoreSpan }[];
  feedthroughs?: { in_port: string; out_port: string; in_msb: number; in_lsb: number }[];
  const_outputs?: { port_name: string; const_value: string; msb: number; lsb: number }[];
  clock_reset_roles?: { port_name: string; role: string }[];
}

type Pin = NonNullable<SchematicNode['ports']>[number];

// The cone API needs a signal anchor. A module view instead joins the module
// interface with dependencies in one elaborated scope, stopping at child pins.
export async function moduleGraph(
  daemon: DaemonHandle, moduleName: string, top: string | undefined, revision: number,
  paths: SpanFileResolutionContext | undefined, extensions: ReadonlySet<string>, readSource: ReadSource,
  instancePath?: string, request?: ModuleView,
): Promise<ConeSubgraph> {
  let tree = await readModuleTree(daemon, paths, top);
  if (top && !tree.some(n => n.module === moduleName)) tree = await readModuleTree(daemon, paths);
  const def = tree.find(n => n.module === moduleName);
  const file = def?.file;
  const location = (span?: RawVeriCoreSpan | null) => span?.file && !span.file.startsWith('<')
    ? createSourceSpan1Based({ ...span, file: canonicalizeSpanFilePath(span.file, paths) }) : undefined;
  const canResolve = extensions.has('vericore/hierarchy/resolveSymbol');
  const summaryMethod = 'vericore/hierarchy/getIlmSummary';
  const readSummary = (module: string) => daemon.request<{ module: string }, ModuleSummary>(
    summaryMethod, { module },
  ).catch(() => undefined);
  const summary = extensions.has(summaryMethod) ? await readSummary(moduleName) : undefined;
  const outline = file ? await daemon.request<unknown, OutlineSymbol[]>('textDocument/documentSymbol',
    { textDocument: { uri: 'file://' + file } }).catch(() => []) : [];
  const members: OutlineSymbol[] = [];
  let moduleStart: number | undefined;
  let inside = false;
  if (Array.isArray(outline)) {
    for (const sym of outline) {
      if (sym.kind === 2) {
        inside = sym.name === moduleName;
        if (inside) moduleStart = sym.selectionRange?.start.line;
      } else if (inside) members.push(sym);
    }
  }

  // A definition can have multiple instances. Prefer the active top's hierarchy
  // and show the actual scope used in the title instead of merging replicas.
  const candidates = !instancePath && canResolve && top !== moduleName
    ? await findInstances(daemon, tree, moduleName, 1).catch(() => undefined) : undefined;
  const scope = instancePath ?? candidates?.paths[0] ?? moduleName;
  const nodes = new Map<string, SchematicNode>();
  const edges: ConeSubgraph['edges'] = [];
  let partial = Boolean(file && !members.length && canResolve);
  const id = (name: string) => scope + '.' + name;
  const ports = new Map(summary?.ports?.map(p => [p.name, p]));
  const roles = new Map(summary?.clock_reset_roles?.map(p => [p.port_name, p.role]));
  const signals = new Map<string, number>();
  for (const p of ports.values()) signals.set(p.name, p.width);
  const children = new Map<string, OutlineSymbol>();
  for (const sym of members) {
    if (sym.kind === 19) children.set(sym.name, sym);
    if ((sym.kind === 8 || sym.kind === 13) && !signals.has(sym.name)) {
      signals.set(sym.name, Number(sym.detail?.match(/\((\d+)-bit\)$/)?.[1]) || 1);
    }
  }

  const sources = new Map<string, Promise<string>>();
  const read = (path: string) => {
    if (!sources.has(path)) sources.set(path, readSource(path).catch(() => ''));
    return sources.get(path)!;
  };
  const expression = sourceReader(read);
  const lines = file ? (await read(file)).split(/\r?\n/) : [];
  const { folded, parents, groups, probes, view } = planModuleView(
    scope, signals, children, ports, roles, lines, moduleStart, request,
  );
  for (const group of groups) nodes.set(group.id, group);
  const add = (node: SchematicNode) => {
    if (nodes.size < MAX_TRACE_NODES || nodes.has(node.id)) {
      nodes.set(node.id, { ...node, parentGroup: node.parentGroup ?? parents.get(node.id) });
    } else partial = true;
  };
  const projected = (path: string) => folded.get(path) ?? path;
  const bundles = new Map<string, number>();
  const connect = (source: string, target: string, signal: string, width: number) => {
    const from = projected(source);
    const to = projected(target);
    const role = roles.get(signal);
    const control = role === 'Clock' ? 'clk' : role?.includes('Reset') ? 'rst' : undefined;
    if (edges.length >= MAX_TRACE_EDGES) { partial = true; return; }
    if (source !== from || target !== to) {
      // Edges inside one folded group do not imply combinational feedback.
      if (from === to) return;
      const key = JSON.stringify([from, to, control]);
      const index = bundles.get(key);
      if (index !== undefined) {
        const old = edges[index]!;
        const count = (old.bundleSize ?? 1) + 1;
        edges[index] = { ...old, bundleSize: count, signal: control ? old.signal : count + ' links',
          width: Math.max(width, old.width) };
        return;
      }
      bundles.set(key, edges.length);
    }
    edges.push({ id: 'module-' + edges.length, from, to, signal, width, role: control });
  };
  const connectClock = (drivers: GraphEdge[], target: string) => {
    // Dependency edges describe data. Only attach a clock when an indexed
    // assignment is immediately controlled by this exact event expression.
    const first = drivers[0];
    if (first?.kind !== 'SeqAssign') return;
    const span = location(first.span);
    if (span && span.file === file && drivers.every(e => e.label === first.label)) {
      const line = lines[span.start_line - 1] ?? '';
      const prefix = (lines[span.start_line - 2] ?? '') + '\n' +
        line.slice(0, utf8Col1ToUtf16Col0(line, span.start_col));
      const clock = /\balways(?:_ff)?\s*@\s*\(\s*(?:pos|neg)edge\s+(\w+)\s*\)\s*(?:begin\s*)?$/.exec(prefix)?.[1];
      if (clock && roles.get(clock) === 'Clock' && signals.has(clock)) {
        if (!folded.has(target)) add({ ...nodes.get(target)!, clockDomain: clock });
        connect(id(clock), target, clock, 1);
      }
    }
  };
  const pins = new Map<string, Map<string, Pin>>();
  const instance = (name: string) => {
    const path = id(name);
    if (folded.has(path) || pins.has(path)) return;
    const sym = children.get(name);
    const type = sym?.detail?.replace(/\s+\(\d+-bit\)$/, '');
    const pos = sym?.selectionRange?.start;
    const col = pos && utf16Col0ToUtf8Col1(lines[pos.line] ?? '', pos.character);
    const span = file && pos && col ? createSourceSpan1Based({
      file, start_line: pos.line + 1, start_col: col, end_line: pos.line + 1, end_col: col + name.length,
    }) : undefined;
    add({ id: path, hier_path: path, moduleName: type, kind: 'module_box',
      label: type ? name + ' · ' + type : name, span });
    if (nodes.has(path)) pins.set(path, new Map());
  };
  const visible = [...signals.keys()].filter(n => !folded.has(id(n)));
  // Resolve every visible net first. Boundary samples reveal inter-group
  // connections without requesting thousands of symbols on each navigation.
  const names = [...new Set([...visible, ...probes])].slice(0, MAX_TRACE_NODES);
  const sampled = canResolve && names.length < signals.size;
  const resolve = async (paths: string[]) => {
    const result = new Map<string, ResolvedSymbol>();
    if (!canResolve) return result;
    for (let i = 0; i < paths.length; i += 8) {
      await Promise.all(paths.slice(i, i + 8).map(async name => {
        const symbol = await daemon.request<unknown, ResolvedSymbol>(
          'vericore/hierarchy/resolveSymbol', { hier_path: id(name) },
        ).catch(() => { partial = true; return undefined; });
        if (symbol) result.set(name, symbol);
      }));
    }
    return result;
  };
  const resolved = await resolve(names);
  const bindings: GraphEdge[] = [];
  // An exposed child can be connected exclusively to unsampled internal
  // signals. Read its pins from the child side, prioritising the search hit.
  if (sampled && children.size && extensions.has(summaryMethod)) {
    const exposed = [...children.values()].filter(s => !folded.has(id(s.name)))
      .sort((a, b) => Number(id(b.name) === view?.focus) - Number(id(a.name) === view?.focus));
    const summaries = new Map<string, ModuleSummary | undefined>();
    const queries: string[] = [];
    for (const child of exposed) {
      const type = child.detail?.replace(/\s+\(\d+-bit\)$/, '');
      if (!type) continue;
      if (!summaries.has(type)) summaries.set(type, await readSummary(type));
      for (const port of summaries.get(type)?.ports ?? []) {
        if (queries.length + names.length >= MAX_TRACE_NODES) { partial = true; break; }
        queries.push(child.name + '.' + port.name);
      }
    }
    for (const pin of (await resolve(queries)).values()) {
      for (const edge of pin.drivers ?? []) {
        if (edge.kind === 'PortBindIn' && edge.from_hier === scope && !resolved.has(edge.from_net)) bindings.push(edge);
      }
      for (const edge of pin.loads ?? []) {
        if (edge.kind === 'PortBindOut' && edge.to_hier === scope && !resolved.has(edge.to_net)) bindings.push(edge);
      }
    }
  }
  const logic = new Map<string, GraphEdge[]>();
  for (const name of names) {
    const path = id(name);
    const port = ports.get(name);
    const symbol = resolved.get(name);
    const width = signals.get(name)!;
    const role = roles.get(name);
    const label = width > 1 ? name + ' [' + width + ']' : name;
    const dir = port?.direction === 'Input' ? 'IN' : port?.direction === 'Output' ? 'OUT' : 'INOUT';
    if (!folded.has(path)) add({ id: path, hier_path: path, label, span: location(port?.span ?? symbol?.span),
      kind: port ? 'port_feedthrough' : 'net_tie', detail: port ? [dir, role].filter(Boolean).join(' · ') : undefined });
    if (folded.has(path)) connectClock(symbol?.drivers ?? [], path);
    for (const edge of symbol?.drivers ?? []) {
      if (edge.to_hier !== scope) continue;
      if (edge.from_hier === scope) {
        if (folded.has(path)) {
          if (signals.has(edge.from_net)) {
            connect(id(edge.from_net), path, edge.from_net, Math.abs(edge.from_msb - edge.from_lsb) + 1);
          }
          continue;
        }
        const group = logic.get(name) ?? [];
        group.push(edge);
        logic.set(name, group);
      } else if (edge.kind === 'PortBindOut' && edge.from_hier.startsWith(scope + '.')) bindings.push(edge);
    }
    for (const edge of symbol?.loads ?? []) {
      if (edge.kind === 'PortBindIn' && edge.to_hier.startsWith(scope + '.')) bindings.push(edge);
      // The other end may be folded and not among the sampled drivers.
      if (edge.to_hier === scope && folded.has(id(edge.to_net)) && !resolved.has(edge.to_net)) {
        connect(path, id(edge.to_net), name, Math.abs(edge.from_msb - edge.from_lsb) + 1);
      }
    }
  }

  for (const edge of bindings) {
    const child = edge.kind === 'PortBindIn' ? edge.to_hier : edge.from_hier;
    instance(child.slice(scope.length + 1));
  }
  for (const name of children.keys()) instance(name);

  for (const [name, drivers] of logic) {
    const first = drivers[0]!;
    const span = location(first.span);
    const source = await expression(span);
    const wire = drivers.length === 1 && isWire(first, source);
    const seq = first.kind === 'SeqAssign';
    const output = ports.get(name)?.direction === 'Output';
    const path = id(name);
    const dst = nodes.get(path)!;
    let target = path;
    if (!wire) {
      const separate = output && nodes.size < MAX_TRACE_NODES;
      if (separate) target += ':logic';
      const assignments = new Set(drivers.map(e => e.label));
      const detail = assignments.size > 1 ? (seq ? 'DFF' : 'Logic') + ' · ' + assignments.size + ' assignments'
        : nodeDetail(first, source);
      add({ ...dst, id: target, kind: seq ? 'seq_flop' : 'comb_op', detail, span: span ?? dst.span });
      if (separate) connect(target, path, name, signals.get(name)!);
    }
    connectClock(drivers, target);
    const inputs = new Set<string>();
    for (const edge of drivers) {
      const from = id(edge.from_net);
      if (!nodes.has(projected(from))) { partial = true; continue; }
      if (inputs.has(from)) continue;
      inputs.add(from);
      connect(from, target, edge.from_net, Math.abs(edge.from_msb - edge.from_lsb) + 1);
    }
  }

  const expressions = new Set<string>();
  for (const edge of bindings) {
    const input = edge.kind === 'PortBindIn';
    const child = input ? edge.to_hier : edge.from_hier;
    const pin = input ? edge.to_net : edge.from_net;
    const net = input ? edge.from_net : edge.to_net;
    const width = Math.abs(edge.from_msb - edge.from_lsb) + 1;
    const bank = pins.get(child);
    if (folded.has(child)) {
      if (input) connect(id(net), child, net, width);
      else connect(child, id(net), net, width);
      continue;
    }
    if (!bank || !nodes.has(projected(id(net)))) { partial = true; continue; }
    const pinWidth = input ? Math.abs(edge.to_msb - edge.to_lsb) + 1 : width;
    bank.set(pin, { id: pin, name: pin, dir: input ? 'in' : 'out', width: pinWidth });
    const endpoint = child + ':' + pin;
    if (!input) {
      connect(endpoint, id(net), net, width);
      continue;
    }
    const span = location(edge.span);
    const source = await expression(span);
    if (!folded.has(id(net)) && source && !isWire(edge, source) && (expressions.has(endpoint) || nodes.size < MAX_TRACE_NODES)) {
      const op = endpoint + ':logic';
      if (!expressions.has(endpoint)) {
        expressions.add(endpoint);
        add({ id: op, hier_path: child + '.' + pin, label: pin, detail: source, kind: 'comb_op', span });
        connect(op, endpoint, pin, pinWidth);
      }
      connect(id(net), op, net, width);
    } else connect(id(net), endpoint, net, width);
  }
  for (const [path, bank] of pins) {
    add({ ...nodes.get(path)!, ports: [...bank.values()] });
  }
  for (const item of summary?.const_outputs ?? []) {
    const out = id(item.port_name);
    const constant = out + ':constant';
    if (!nodes.has(out) || logic.has(item.port_name)) continue;
    add({ id: constant, hier_path: out, kind: 'net_tie', label: item.const_value, detail: 'Constant' });
    if (nodes.has(constant)) connect(constant, out, item.port_name, Math.abs(item.msb - item.lsb) + 1);
  }
  if (!canResolve || (!logic.size && !bindings.length && !edges.length)) {
    for (const link of summary?.feedthroughs ?? []) {
      const from = id(link.in_port);
      const to = id(link.out_port);
      if (nodes.has(projected(from)) && nodes.has(projected(to))) {
        connect(from, to, link.in_port, Math.abs(link.in_msb - link.in_lsb) + 1);
      }
    }
  }
  if (!nodes.size && def?.children.length) {
    // Older daemons may supply only a definition tree, without pin bindings.
    for (const child of def.children) {
      add({ id: child, hier_path: child, moduleName: child, kind: 'module_box', label: child });
    }
  }
  const title = ['Module', moduleName, scope !== moduleName ? scope : '', view ? 'Grouped' : '',
    sampled ? 'Sampled links' : '', partial ? '(partial)' : '',
    !nodes.size ? 'No indexed ports or instances' : !canResolve ? 'Interface' : '']
    .filter(Boolean).join(' · ');
  return { providerId: PROVIDER_ID, revision, moduleName, instancePath: scope, moduleView: view, title, nodes: [...nodes.values()], edges };
}
