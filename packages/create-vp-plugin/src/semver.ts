/**
 * Zero-dependency SemVer parser and Rust `semver::VersionReq`-compatible matcher.
 *
 * Mirrors `dtolnay/semver` 1.x semantics (used by `crates/vp-protocol`):
 * - Comma-separated comparators (`>=0.1.0, <1.0.0`, `>=0.1, <1`, `0.1.*`, `^0.1`, `~1.2`)
 * - Partial versions (`major`, `major.minor`, `major.minor.patch[-pre][+build]`)
 * - Wildcards (`*`, `1.*`, `0.1.*`, `x`/`X`)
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
  readonly minor?: number;
  readonly patch?: number;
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

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a[i];
    const bi = b[i];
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

export function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  return comparePrerelease(a.prerelease, b.prerelease);
}

const COMP_RE = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/;
const WILDCARD_1_RE = /^(0|[1-9]\d*)\.[*xX]$/;
const WILDCARD_2_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.[*xX]$/;
const PARTIAL_VER_RE =
  /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?)?)?$/;

export function parseVersionReq(
  raw: string,
): { ok: true; comparators: VersionComparator[] } | { ok: false; error: string } {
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
    if (token === '*' || token === 'x' || token === 'X') {
      comparators.push({ op: '*', major: 0, prerelease: [] });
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
    const explicitOp = m[1] as Exclude<VersionComparator['op'], '*'> | undefined;
    const body = m[2].trim();

    // Wildcard comparators (`1.*`, `0.1.*`) are only valid without an explicit operator in Rust semver.
    const w1 = WILDCARD_1_RE.exec(body);
    if (w1 && w1[1]) {
      if (explicitOp) {
        return { ok: false, error: `wildcard '${body}' cannot be combined with operator '${explicitOp}'` };
      }
      comparators.push({
        op: '=',
        major: Number.parseInt(w1[1], 10),
        prerelease: [],
      });
      continue;
    }
    const w2 = WILDCARD_2_RE.exec(body);
    if (w2 && w2[1] && w2[2]) {
      if (explicitOp) {
        return { ok: false, error: `wildcard '${body}' cannot be combined with operator '${explicitOp}'` };
      }
      comparators.push({
        op: '=',
        major: Number.parseInt(w2[1], 10),
        minor: Number.parseInt(w2[2], 10),
        prerelease: [],
      });
      continue;
    }

    const pm = PARTIAL_VER_RE.exec(body);
    if (!pm || !pm[1]) {
      return { ok: false, error: `invalid SemVer '${body}' in comparator '${token}'` };
    }
    const prerelease = pm[4] ? pm[4].split('.') : [];
    if (prerelease.some((id) => id.length === 0)) {
      return { ok: false, error: `invalid prerelease tag in '${token}'` };
    }
    comparators.push({
      op: explicitOp ?? '^',
      major: Number.parseInt(pm[1], 10),
      minor: pm[2] !== undefined ? Number.parseInt(pm[2], 10) : undefined,
      patch: pm[3] !== undefined ? Number.parseInt(pm[3], 10) : undefined,
      prerelease,
    });
  }

  return { ok: true, comparators };
}

function matchesExact(v: SemVer, c: VersionComparator): boolean {
  if (v.major !== c.major) return false;
  if (c.minor === undefined) return true;
  if (v.minor !== c.minor) return false;
  if (c.patch === undefined) return true;
  if (v.patch !== c.patch) return false;
  return comparePrerelease(v.prerelease, c.prerelease) === 0;
}

function matchesGreater(v: SemVer, c: VersionComparator): boolean {
  if (v.major !== c.major) return v.major > c.major;
  if (c.minor === undefined) return false;
  if (v.minor !== c.minor) return v.minor > c.minor;
  if (c.patch === undefined) return false;
  if (v.patch !== c.patch) return v.patch > c.patch;
  return comparePrerelease(v.prerelease, c.prerelease) > 0;
}

function matchesGreaterEq(v: SemVer, c: VersionComparator): boolean {
  if (v.major !== c.major) return v.major > c.major;
  if (c.minor === undefined) return true;
  if (v.minor !== c.minor) return v.minor > c.minor;
  if (c.patch === undefined) return true;
  if (v.patch !== c.patch) return v.patch > c.patch;
  return comparePrerelease(v.prerelease, c.prerelease) >= 0;
}

function matchesLess(v: SemVer, c: VersionComparator): boolean {
  if (v.major !== c.major) return v.major < c.major;
  if (c.minor === undefined) return false;
  if (v.minor !== c.minor) return v.minor < c.minor;
  if (c.patch === undefined) return false;
  if (v.patch !== c.patch) return v.patch < c.patch;
  return comparePrerelease(v.prerelease, c.prerelease) < 0;
}

function matchesLessEq(v: SemVer, c: VersionComparator): boolean {
  if (v.major !== c.major) return v.major < c.major;
  if (c.minor === undefined) return true;
  if (v.minor !== c.minor) return v.minor < c.minor;
  if (c.patch === undefined) return true;
  if (v.patch !== c.patch) return v.patch < c.patch;
  return comparePrerelease(v.prerelease, c.prerelease) <= 0;
}

function matchesTilde(v: SemVer, c: VersionComparator): boolean {
  if (v.major !== c.major) return false;
  if (c.minor === undefined) return true;
  if (v.minor !== c.minor) return false;
  if (c.patch === undefined) return true;
  if (v.patch !== c.patch) return v.patch > c.patch;
  return comparePrerelease(v.prerelease, c.prerelease) >= 0;
}

function matchesCaret(v: SemVer, c: VersionComparator): boolean {
  if (v.major !== c.major) return false;
  if (c.minor === undefined) return true;
  if (c.patch === undefined) {
    if (c.major > 0) return v.minor >= c.minor;
    return v.minor === c.minor;
  }
  if (c.major > 0) {
    if (v.minor !== c.minor) return v.minor > c.minor;
    if (v.patch !== c.patch) return v.patch > c.patch;
    return comparePrerelease(v.prerelease, c.prerelease) >= 0;
  }
  if (c.minor > 0) {
    if (v.minor !== c.minor) return false;
    if (v.patch !== c.patch) return v.patch > c.patch;
    return comparePrerelease(v.prerelease, c.prerelease) >= 0;
  }
  if (v.minor !== 0 || v.patch !== c.patch) return false;
  return comparePrerelease(v.prerelease, c.prerelease) >= 0;
}

function matchesComparator(v: SemVer, c: VersionComparator): boolean {
  switch (c.op) {
    case '*':
      return true;
    case '=':
      return matchesExact(v, c);
    case '>':
      return matchesGreater(v, c);
    case '>=':
      return matchesGreaterEq(v, c);
    case '<':
      return matchesLess(v, c);
    case '<=':
      return matchesLessEq(v, c);
    case '~':
      return matchesTilde(v, c);
    case '^':
      return matchesCaret(v, c);
  }
}

export function satisfiesVersionReq(
  version: SemVer,
  comparators: readonly VersionComparator[],
): boolean {
  if (!comparators.every((c) => matchesComparator(version, c))) {
    return false;
  }
  if (version.prerelease.length === 0) {
    return true;
  }
  // Rust semver: a prerelease version matches only if at least one comparator specifies
  // a prerelease tag on the exact same major.minor.patch tuple.
  return comparators.some(
    (c) =>
      c.prerelease.length > 0 &&
      c.major === version.major &&
      c.minor === version.minor &&
      c.patch === version.patch,
  );
}

export function satisfiesHostVersionReq(
  version: SemVer,
  comparators: readonly VersionComparator[],
): boolean {
  if (satisfiesVersionReq(version, comparators)) return true;

  const [tag, number] = version.prerelease;
  const isReleaseCandidate =
    version.prerelease.length === 2 && tag === 'rc' && number !== undefined && /^(0|[1-9]\d*)$/.test(number);
  return (
    isReleaseCandidate &&
    comparators.every((comparator) => comparator.prerelease.length === 0) &&
    satisfiesVersionReq({ ...version, prerelease: [] }, comparators)
  );
}
