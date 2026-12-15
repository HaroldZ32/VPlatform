export const profiles = ['LINT_RTL', 'LINT_RTL_ENHANCED', 'LINT_FUNCTIONAL_RTL'] as const;
export const severities = ['error', 'warning', 'info', 'hint'] as const;

export interface Override {
  enabled?: boolean | null;
  severity?: typeof severities[number] | null;
}

export interface Rule {
  id: string;
  name: string;
  tier: string;
  category: string;
  summary: string;
  enabled: boolean;
  severity: string;
  default_severity: string;
  ref_tags?: string[];
}

export interface Policy {
  profile: typeof profiles[number];
  enable_l1: boolean;
  enable_l2: boolean;
  enable_l3: boolean;
  enable_l4: boolean;
  allow_unresolved_blackbox: boolean;
  blackboxes: string[];
  max_logic_depth: number;
  analysis: { rpc_wait_ms: number | null };
  style: {
    max_line_length: number;
    forbid_tabs: boolean;
    forbid_trailing_whitespace: boolean;
    check_module_snake_case: boolean;
    check_param_upper_snake: boolean;
  };
  categories: Record<string, Override>;
  rules: Record<string, Override>;
}
export interface PolicyResponse { policy: Policy; rules: Rule[] }

export const defaults = {
  jobs: 0, pollMs: 750, timeoutSec: 300, maxMemMb: 1024, maxDepth: 16,
};
export type Runtime = typeof defaults;
export const limits: Record<keyof Runtime, [number, number]> = {
  jobs: [0, 1024], pollMs: [100, 10000], timeoutSec: [1, 604800], maxMemMb: [1, 16777216], maxDepth: [1, 1000000],
};

const local = new Map<string, Runtime>();
export function runtime(root: string, save?: Runtime): Runtime {
  const key = 'vp.analysis.settings.' + root;
  if (save) {
    local.set(key, { ...save });
    try { localStorage.setItem(key, JSON.stringify(save)); } catch { /* session only */ }
  }
  const settings = { ...defaults };
  try {
    const stored = local.get(key) ?? JSON.parse(localStorage.getItem(key) ?? '{}');
    for (const name of Object.keys(limits) as (keyof Runtime)[]) {
      const value = stored[name];
      const [min, max] = limits[name];
      if (Number.isSafeInteger(value) && value >= min && value <= max) settings[name] = value;
    }
  } catch { /* no local storage */ }
  return settings;
}

// Preserve every policy field supplied by the engine. Never flatten effective values
// into explicit rule overrides, which would defeat later profile or category changes.
export function policyText(policy: Policy): string {
  const lines: string[] = [];
  const key = (name: string) => /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
  const visit = (value: object, path: string[]) => {
    const fields: string[] = [];
    const children: [string, object][] = [];
    for (const [name, v] of Object.entries(value)) {
      if (v == null) continue;
      if (typeof v === 'object' && !Array.isArray(v)) children.push([name, v]);
      else {
        if (!(typeof v === 'boolean' || typeof v === 'string' || Number.isSafeInteger(v)
          || (Array.isArray(v) && v.every(x => typeof x === 'string')))) throw new Error('Unsupported value for ' + name);
        fields.push(key(name) + ' = ' + JSON.stringify(v));
      }
    }
    if (fields.length && path.length) lines.push('', '[' + path.map(key).join('.') + ']');
    lines.push(...fields);
    for (const [name, entry] of children) visit(entry, [...path, name]);
  };
  visit(policy, []);
  return lines.join('\n') + '\n';
}

export function effective(policy: Policy, rule: Rule) {
  const override = policy.rules[rule.id];
  const group = policy.categories[rule.category];
  const functional = policy.profile === 'LINT_FUNCTIONAL_RTL';
  const included = policy.profile !== 'LINT_RTL' || rule.tier === 'L1' || rule.tier === 'L2';
  const tier = [policy.enable_l1, policy.enable_l2, policy.enable_l3, policy.enable_l4][Number(rule.tier.slice(1)) - 1];
  const enabled = rule.category === 'Frontend' ? override?.enabled ?? rule.enabled :
    (functional === (rule.tier === 'L4')) && (override?.enabled ?? group?.enabled ?? (included && tier));
  const severity = override?.severity ?? group?.severity ?? rule.default_severity.toLowerCase();
  return enabled ? severity : 'off';
}
