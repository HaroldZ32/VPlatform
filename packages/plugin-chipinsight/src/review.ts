import type { DiagnosticProvider, DiagSeverity, EvaluatedDiagnostic } from '@vplatform/contracts';
import type { DiagnosticFilterState } from './virtualTable.js';

type Counts = Record<DiagSeverity | 'All', number>;
interface Rule {
  providerId: string;
  id: string;
  name: string;
  counts: Counts;
}
export interface RuleSummary {
  counts: Counts;
  rules: Rule[];
}

const counts = (): Counts => ({ All: 0, Error: 0, Warning: 0, Info: 0, Hint: 0 });

// Stream one page at a time. Rule and severity are drill-downs within this scope.
export async function collectRules(
  providers: readonly DiagnosticProvider[],
  filter: DiagnosticFilterState,
  current: () => boolean,
): Promise<RuleSummary | undefined> {
  const summary: RuleSummary = { counts: counts(), rules: [] };
  for (const provider of providers) {
    if (filter.providerIds?.length && !filter.providerIds.includes(provider.id)) continue;
    const rules = new Map<string, Rule>();
    let offset = 0;
    let revision: number | undefined;
    while (current()) {
      const page = await provider.getDiagnostics({
        offset, limit: 1000, include_waived: filter.includeWaived,
        hier_prefix: filter.hierPrefix.trim() || undefined,
      });
      if (!current()) return;
      if (revision !== undefined && revision !== page.revision) {
        throw new Error('Results changed during review. Refresh to load the latest counts.');
      }
      revision = page.revision;
      for (const item of page.items) {
        if (filter.file && item.span.file !== filter.file) continue;
        const rule = rules.get(item.rule_id) ?? {
          providerId: provider.id, id: item.rule_id, name: item.rule_name, counts: counts(),
        };
        rules.set(rule.id, rule);
        rule.counts[item.severity]++;
        rule.counts.All++;
        summary.counts[item.severity]++;
        summary.counts.All++;
      }
      offset += page.items.length;
      if (offset >= page.total) break;
      if (!page.items.length) throw new Error(`Incomplete results from ${provider.displayName}`);
    }
    for (const rule of rules.values()) summary.rules.push(rule);
  }
  summary.rules.sort((a, b) => b.counts.Error - a.counts.Error ||
    b.counts.All - a.counts.All || a.id.localeCompare(b.id));
  return summary;
}

interface ReviewModel {
  target?: string;
  providers: readonly DiagnosticProvider[];
  filter: DiagnosticFilterState;
  summary?: RuleSummary;
  notice?: string;
  running?: string;
  selected?: EvaluatedDiagnostic;
  canWaive: boolean;
  canInspect: boolean;
}

export function createReview(host: HTMLElement, actions: {
  filter(patch: Partial<DiagnosticFilterState>): void;
  run(providerId: string): void;
  settings(provider: DiagnosticProvider): void;
  jump(item: EvaluatedDiagnostic): void;
  waive(item: EvaluatedDiagnostic): void;
  inspect(item: EvaluatedDiagnostic): void;
}) {
  function el(tag: string, cls: string, text = '') {
    const node = document.createElement(tag);
    node.className = 'vp-ci-' + cls;
    node.textContent = text;
    return node;
  }
  function button(cls: string, label: string, click: () => void) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vp-ci-' + cls;
    btn.textContent = label;
    btn.addEventListener('click', click);
    return btn;
  }

  const root = el('section', 'review');
  const target = el('strong', 'target');
  const source = document.createElement('select');
  source.ariaLabel = 'Analysis provider';
  source.addEventListener('change', () => actions.filter({
    providerIds: source.value ? [source.value] : undefined, ruleId: '', clusterId: '',
  }));
  const run = button('run', 'Run analysis', () => actions.run(source.value));
  const tools = el('div', 'run-tools');
  let configurable: DiagnosticProvider | undefined;
  const settings = button('settings', 'Settings…', () => { if (configurable) actions.settings(configurable); });
  tools.append(source, run, settings);
  const status = el('div', 'notice');
  status.ariaLive = 'polite';
  const totals = el('div', 'totals');
  const search = document.createElement('input');
  search.placeholder = 'Find rule…';
  search.ariaLabel = 'Find rule';
  const rules = el('div', 'rules');
  const detail = el('div', 'detail');
  root.append(target, tools, status, totals, search, rules, detail);
  host.append(root);

  function drawRules({ filter, summary, providers }: ReviewModel) {
    const top = rules.scrollTop;
    rules.innerHTML = '';
    if (!summary) return;
    const query = search.value.trim().toLowerCase();
    const all = button('rule-choice', 'All rules', () => actions.filter({ ruleId: '', clusterId: '' }));
    all.ariaPressed = String(!filter.ruleId);
    all.append(el('b', 'count', String(summary.counts[filter.severity])));
    rules.append(all);
    for (const rule of summary.rules) {
      const count = rule.counts[filter.severity];
      if (!count || ![rule.id, rule.name].join(' ').toLowerCase().includes(query)) continue;
      const row = button('rule-choice', '', () => actions.filter({
        ruleId: rule.id, providerIds: [rule.providerId], clusterId: '',
      }));
      row.ariaPressed = String(filter.ruleId === rule.id &&
        (!filter.providerIds?.length || filter.providerIds.includes(rule.providerId)));
      const label = el('span', 'rule-label', rule.id);
      if (providers.length > 1 && !filter.providerIds?.length) {
        label.append(el('small', 'rule-provider', rule.providerId));
      }
      row.title = rule.name;
      row.append(label, el('b', 'count', String(count)));
      rules.append(row);
    }
    rules.scrollTop = top;
  }

  return (model: ReviewModel) => {
    const { target: title, providers, filter, summary, selected, running } = model;
    target.textContent = title ?? 'No active target';
    target.title = target.textContent;
    source.innerHTML = '';
    source.append(new Option('All providers', ''));
    for (const provider of providers) source.append(new Option(provider.displayName, provider.id));
    source.value = filter.providerIds?.[0] ?? '';
    const available = providers.filter(p => p.runAnalysis &&
      (!filter.providerIds?.length || filter.providerIds.includes(p.id)));
    const options = providers.filter(p => p.openSettings && (!source.value || p.id === source.value));
    configurable = options.length === 1 ? options[0] : undefined;
    settings.hidden = !options.length;
    settings.disabled = !configurable || !title || Boolean(running);
    settings.title = configurable ? 'Configure ' + configurable.displayName : 'Select an analysis provider';
    const hint = !providers.length ? 'No diagnostic provider registered.'
      : !title ? 'Open a workspace to run analysis.'
      : !available.length ? 'Report only. Use Refresh to reload results.'
      : available.length > 1 ? 'Select a provider to run analysis.' : '';
    run.disabled = Boolean(running || hint);
    run.textContent = running ? 'Running…' : 'Run analysis';
    run.title = hint || `Run ${available[0]?.displayName} on the entire target`;
    status.textContent = model.notice || hint || (!summary ? 'Counting findings…' : '');
    totals.innerHTML = '';
    for (const severity of ['All', 'Error', 'Warning', 'Info', 'Hint'] as const) {
      const chip = button('total', severity, () => actions.filter({ severity, ruleId: '', clusterId: '' }));
      chip.ariaPressed = String(filter.severity === severity);
      chip.append(el('b', 'count-' + severity, String(summary?.counts[severity] ?? '–')));
      totals.append(chip);
    }
    search.oninput = () => drawRules(model);
    drawRules(model);
    detail.innerHTML = '';
    detail.append(el('strong', 'section-label', 'Finding details'));
    if (!selected) {
      detail.append(el('p', 'detail-hint', 'Select a row in Findings to inspect the object and open its source.'));
      return;
    }
    const d = selected;
    detail.append(el('strong', 'detail-title', `${d.rule_id} · ${d.rule_name}`),
      el('p', 'detail-message', d.message));
    const fields = el('dl', 'fields');
    for (const [key, value] of [
      ['Status', `${d.severity} · ${d.tier} · ${d.waived_by ? 'Waived by ' + d.waived_by : 'Active'}`],
      ['Object', d.hier_path], ['Signal', d.signal],
      ['Source', `${d.span.file}:${d.span.start_line}:${d.span.start_col}`],
      ['Provider', d.providerId], ['Cluster', d.cluster_id], ['References', d.ref_tags.join(', ')],
    ] as const) {
      if (value) fields.append(el('dt', 'key', key), el('dd', 'value', value));
    }
    const buttons = el('div', 'detail-actions');
    buttons.append(button('open', 'Open source', () => actions.jump(d)));
    if (model.canInspect) buttons.append(button('cone', 'Logic cone', () => actions.inspect(d)));
    if (model.canWaive && !d.waived_by) buttons.append(button('waive', 'Waive…', () => actions.waive(d)));
    detail.append(fields, buttons);
    detail.scrollTop = 0;
  };
}
