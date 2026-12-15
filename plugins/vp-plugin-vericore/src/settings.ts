import { effective, limits, policyText, profiles, severities, type Override, type PolicyResponse, type Runtime } from './policy.js';

interface Options {
  path: string;
  original?: string;
  model: PolicyResponse;
  runtime: Runtime;
  save(text: string | undefined, preferences: Runtime): Promise<void>;
  reload(): Promise<void>;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}
function button(title: string, onClick: () => void) {
  const b = node('button', title);
  b.type = 'button';
  b.className = 'vp-btn';
  b.onclick = onClick;
  return b;
}
function select(label: string, values: readonly string[], initial: string, change: (value: string) => void) {
  const input = node('select');
  input.ariaLabel = label;
  for (const value of values) input.append(new Option(value || 'Inherit', value));
  input.value = initial;
  input.onchange = () => change(input.value);
  return input;
}

export function openPolicyDialog(options: Options) {
  const { policy, rules } = structuredClone(options.model);
  const prefs = { ...options.runtime };
  const initial = policyText(policy);
  const original = options.original;
  const dirty = () => policyText(policy) !== initial || options.original !== original;
  const dialog = node('dialog');
  dialog.className = 'vp-engine-policy';
  dialog.ariaLabel = 'CI-VeriCore settings';
  const css = node('style', `
    .vp-engine-policy { color:var(--vp-text); background:var(--vp-bg); border:1px solid var(--vp-border);
      border-radius:8px; width:min(860px,94vw); padding:16px; font:inherit; }
    .vp-engine-policy::backdrop { background:#0007; }
    .vp-engine-policy :is(header,nav,footer,section,label) { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
    .vp-engine-policy :is(header,footer) { justify-content:space-between; }
    .vp-engine-policy :is(nav,section) { margin:10px 0; }
    .vp-engine-policy nav button[aria-pressed=true] { color:var(--vp-accent); border-color:currentColor; }
    .vp-engine-policy :is(select,input,textarea) { font:inherit; padding:5px; color:inherit; background:var(--vp-surface);
      border:1px solid var(--vp-border); border-radius:4px; min-width:0; }
    .vp-engine-policy main { height:min(51vh,520px); overflow:auto; border-block:1px solid var(--vp-border); }
    .vp-engine-policy article { display:grid; grid-template-columns:minmax(145px,1fr) 85px 96px 96px; gap:6px;
      align-items:center; border-bottom:1px solid var(--vp-border); padding:7px 0; }
    @media (max-width: 540px) { .vp-engine-policy article { grid-template-columns:1fr 1fr; } }
    .vp-engine-policy small { display:block; color:var(--vp-text-muted); line-height:1.5; overflow-wrap:anywhere; }
    .vp-engine-policy label { padding:6px 0; }
    .vp-engine-policy input[type=number] { margin-left:auto; width:130px; }
    .vp-engine-policy footer { margin-top:12px; }
    .vp-engine-policy output { flex:1; overflow-wrap:anywhere; }
    .vp-engine-policy textarea { width:100%; font-family:var(--vp-font-mono); }
    .vp-engine-policy summary { cursor:pointer; margin:8px 0; }
    .vp-engine-policy pre { white-space:pre-wrap; user-select:text; }
  `);
  const header = node('header');
  const tabs = node('nav');
  const tools = node('section');
  const body = node('main');
  const footer = node('footer');
  const message = node('output');
  const save = button('Review & save', () => show('Preview'));
  const close = button('Close', () => dialog.close());
  const reload = button('Reload from disk', () => {
    if ((dirty() || JSON.stringify(prefs) !== JSON.stringify(options.runtime)) && !window.confirm('Discard unsaved policy edits and reload?')) return;
    void execute(options.reload);
  });
  footer.append(message, reload, close, save);
  dialog.append(css, header, node('small', options.path), tabs, tools, body, footer);
  let pending = false;
  async function execute(work: () => Promise<void>) {
    if (pending) return;
    pending = true;
    message.textContent = 'Applying settings…';
    for (const el of [header, tabs, body, tools, footer]) el.inert = true;
    try {
      await work();
      dialog.close();
    } catch (error) {
      message.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      pending = false;
      for (const el of [header, tabs, body, tools, footer]) el.inert = false;
    }
  }
  dialog.oncancel = e => { if (pending) e.preventDefault(); };
  dialog.onclose = () => dialog.remove();

  let tab = 'Rules';
  let query = '';
  let tier = '';
  const profile = select('Rule profile', profiles, policy.profile, value => {
    policy.profile = value as typeof policy.profile;
    show(tab);
  });
  header.append(node('strong', 'CI-VeriCore · Analysis settings'), profile);
  function toggle(label: string, value: boolean, update: (value: boolean) => void, host = body) {
    const row = node('label');
    const input = node('input');
    input.type = 'checkbox';
    input.checked = value;
    input.onchange = () => update(input.checked);
    row.append(input, label);
    host.append(row);
  }
  function number(label: string, value: number, update: (value: number) => void, min = 1, max = 1000000) {
    const row = node('label', label);
    const input = node('input');
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.step = '1';
    input.required = true;
    input.value = String(value);
    input.onchange = () => {
      if (!input.checkValidity()) {
        message.textContent = label + ' must be between ' + min + ' and ' + max;
        input.value = String(value);
        return;
      }
      value = input.valueAsNumber;
      update(value);
      message.textContent = '';
    };
    row.append(input);
    body.append(row);
  }
  function override(id: string, hint: string, values: Record<string, Override>, state: () => string) {
    const row = node('article');
    const title = node('div', id);
    title.append(node('small', hint));
    const result = node('span', state());
    const entry = values[id] ?? {};
    const update = () => {
      if (entry.enabled == null && !entry.severity) delete values[id];
      else values[id] = entry;
      result.textContent = state();
    };
    row.append(title, result,
      select(id + ' enabled', ['', 'On', 'Off'], entry.enabled == null ? '' : entry.enabled ? 'On' : 'Off',
        v => { entry.enabled = v ? v === 'On' : null; update(); }),
      select(id + ' severity', ['', ...severities], entry.severity ?? '',
        v => { entry.severity = v ? v as Override['severity'] : null; update(); }));
    body.append(row);
  }
  for (const [id, summary] of [['VC-L1-SYNTAX-ERR', 'Syntax errors'], ['VC-L1-SOURCE-SKIPPED', 'Skipped source files']] as const) {
    if (!rules.some(r => r.id === id)) rules.push({
      id, summary, name: id, tier: 'L1', category: 'Frontend', default_severity: id.endsWith('SKIPPED') ? 'Warning' : 'Error', severity: id.endsWith('SKIPPED') ? 'Warning' : 'Error', enabled: true,
    });
  }
  function list() {
    body.replaceChildren();
    const items = rules.filter(r => (!tier || tier === r.tier) &&
      [r.id, r.name, r.category, r.summary, ...(r.ref_tags ?? [])].join(' ').toLowerCase().includes(query.toLowerCase()));
    body.append(node('small', items.length + ' rules · Effective severity · Enabled override · Severity override'));
    for (const rule of items) {
      override(rule.id, [rule.tier, rule.category, rule.summary].join(' · '), policy.rules, () => effective(policy, rule));
    }
  }
  function show(next: string) {
    tab = next;
    tabs.replaceChildren();
    for (const label of ['Rules', 'Categories', 'Checks', 'Runtime', 'Preview']) {
      const b = button(label, () => show(label));
      b.ariaPressed = String(label === tab);
      tabs.append(b);
    }
    tools.replaceChildren();
    body.replaceChildren();
    body.scrollTop = 0;
    message.textContent = policy.profile === 'LINT_FUNCTIONAL_RTL' ? 'Run analysis uses Formal on the active module or Top.' : '';
    save.textContent = tab === 'Preview' ? 'Save & apply' : 'Review & save';
    save.onclick = () => {
      if (tab !== 'Preview') return show('Preview');
      void execute(() => options.save(dirty() ? policyText(policy) : undefined, prefs));
    };
    if (tab === 'Rules') {
      const search = node('input');
      search.placeholder = 'Filter by rule, category or tag…';
      search.value = query;
      search.style.flex = '1';
      search.oninput = () => { query = search.value; list(); };
      tools.append(search, select('Tier', ['All tiers', 'L1', 'L2', 'L3', 'L4'], tier || 'All tiers',
        v => { tier = v === 'All tiers' ? '' : v; list(); }));
      list();
    } else if (tab === 'Categories') {
      body.append(node('p', 'A rule override takes precedence over its category. Severity alone does not enable a rule.'));
      for (const category of new Set(rules.map(r => r.category))) {
        if (category === 'Frontend') continue;
        const members = rules.filter(r => r.category === category);
        override(category, members.length + ' rules', policy.categories,
          () => members.filter(r => effective(policy, r) !== 'off').length + ' on');
      }
    } else if (tab === 'Checks') {
      for (const key of ['enable_l1', 'enable_l2', 'enable_l3', 'enable_l4'] as const) {
        toggle(key.slice(-2).toUpperCase(), policy[key], v => { policy[key] = v; }, tools);
      }
      number('Maximum logic depth', policy.max_logic_depth, v => { policy.max_logic_depth = v; });
      number('Maximum line length', policy.style.max_line_length, v => { policy.style.max_line_length = v; });
      for (const key of ['forbid_tabs', 'forbid_trailing_whitespace', 'check_module_snake_case', 'check_param_upper_snake'] as const) {
        toggle(key.replaceAll('_', ' '), policy.style[key], v => { policy.style[key] = v; });
      }
      toggle('Allow unresolved black boxes', policy.allow_unresolved_blackbox, v => { policy.allow_unresolved_blackbox = v; });
      const names = node('textarea');
      names.ariaLabel = 'Black box module names';
      names.rows = 4;
      names.value = policy.blackboxes.join('\n');
      names.oninput = () => { policy.blackboxes = names.value.split(/[,\s]+/).filter(Boolean); };
      body.append(node('small', 'Black box module names, one per line'), names);
    } else if (tab === 'Runtime') {
      body.append(node('p', 'Full analysis runs to completion. A zero wait returns the job ID immediately.'));
      number('Initial RPC wait (ms, project policy)', policy.analysis.rpc_wait_ms ?? 0,
        v => { policy.analysis.rpc_wait_ms = v; }, 0, 3600000);
      if (policy.analysis.rpc_wait_ms != null) body.append(button('Use default wait', () => {
        policy.analysis.rpc_wait_ms = null;
        show('Runtime');
      }));
      body.append(node('p', 'Local preferences for this workspace'));
      for (const [key, label] of [
        ['jobs', 'Index workers (0 = automatic)'], ['pollMs', 'Progress polling (ms)'],
        ['timeoutSec', 'Formal tool timeout (seconds)'], ['maxDepth', 'Formal depth'], ['maxMemMb', 'Formal memory (MiB)'],
      ] as const) number(label, prefs[key], v => { prefs[key] = v; }, ...limits[key]);
    } else {
      const text = policyText(policy);
      if (dirty()) {
        body.append(node('p', options.original === undefined ? 'Create project policy using current settings.' :
          'Replace the current policy file. The generated TOML rewrites formatting and comments.'));
        if (options.original !== undefined) {
          const before = node('details');
          before.append(node('summary', 'Current file'), node('pre', options.original));
          body.append(before);
        }
        body.append(node('strong', 'New policy'), node('pre', text));
      } else body.append(node('p', 'The project policy file will stay unchanged.'));
      body.append(node('strong', 'Local preferences'), node('pre', JSON.stringify(prefs, null, 2)));
    }
  }
  document.body.append(dialog);
  show(tab);
  dialog.showModal();
  return dialog;
}
