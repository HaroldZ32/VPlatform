/**
 * Zero-dependency SemVer parser and Rust `semver::VersionReq`-compatible matcher.
 *
 * Ensures plugin manifests validated by `create-vp-plugin` accept the exact same
 * comma-separated version requirements enforced by `crates/vp-protocol`.
 */

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

export interface VersionComparator {
  readonly op: '=' | '>' | '>=' | '<' | '<=' | '^' | '~' | '*';
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemVer(raw: string): SemVer | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  const prerelease = m[4] ? m[4].split('.') : [];
  if (prerelease.some((id) => id.length === 0)) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    prerelease,
  };
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

const COMP_RE = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/;

export function parseVersionReq(raw: string): { ok: true; comparators: VersionComparator[] } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'version requirement cannot be empty' };
  }
  const parts = trimmed.split(',');
  const comparators: VersionComparator[] = [];

  for (const part of parts) {
    const token = part.trim();
    if (!token) {
      return { ok: false, error: `empty comparator in '${raw}'` };
    }
    if (token === '*') {
      comparators.push({ op: '*', major: 0, minor: 0, patch: 0, prerelease: [] });
      continue;
    }
    if (/\s+(>=|<=|>|<|=|\^|~|\d)/.test(token)) {
      return {
        ok: false,
        error: `multiple comparators in '${raw}' must be comma-separated for Rust semver compatibility (e.g. '>=0.1.0, <1.0.0')`,
      };
    }
    const m = COMP_RE.exec(token);
    if (!m || !m[2]) {
      return { ok: false, error: `invalid comparator '${token}'` };
    }
    const op = (m[1] ?? '^') as VersionComparator['op'];
    const ver = parseSemVer(m[2]);
    if (!ver) {
      return { ok: false, error: `invalid SemVer '${m[2]}' in comparator '${token}'` };
    }
    comparators.push({ op, ...ver });
  }

  return { ok: true, comparators };
}

function matchesComparator(v: SemVer, c: VersionComparator): boolean {
  if (c.op === '*') return true;
  const target: SemVer = {
    major: c.major,
    minor: c.minor,
    patch: c.patch,
    prerelease: c.prerelease,
  };
  const cmp = compareSemVer(v, target);
  switch (c.op) {
    case '=':
      return cmp === 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
    case '~': {
      if (cmp < 0) return false;
      return v.major === c.major && v.minor === c.minor;
    }
    case '^': {
      if (cmp < 0) return false;
      if (c.major > 0) return v.major === c.major;
      if (c.minor > 0) return v.major === 0 && v.minor === c.minor;
      return v.major === 0 && v.minor === 0 && v.patch === c.patch;
    }
  }
}

export function satisfiesVersionReq(version: SemVer, comparators: readonly VersionComparator[]): boolean {
  return comparators.every((c) => matchesComparator(version, c));
}
