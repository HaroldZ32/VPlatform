import type {
  DiagSeverity,
  EvaluatedDiagnostic,
  WaiverEntry,
} from '@vplatform/contracts';

export interface Sarif210Log {
  readonly $schema: string;
  readonly version: '2.1.0';
  readonly runs: ReadonlyArray<Sarif210Run>;
}

export interface Sarif210Run {
  readonly tool: {
    readonly driver: {
      readonly name: string;
      readonly informationUri?: string;
      readonly rules: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly properties: { readonly tier: string };
      }>;
    };
  };
  readonly results: ReadonlyArray<Sarif210Result>;
}

export interface Sarif210Result {
  readonly ruleId: string;
  readonly level: 'error' | 'warning' | 'note';
  readonly message: { readonly text: string };
  readonly locations: ReadonlyArray<{
    readonly physicalLocation: {
      readonly artifactLocation: { readonly uri: string };
      readonly region: {
        readonly startLine: number;
        readonly startColumn: number;
        readonly endLine: number;
        readonly endColumn: number;
      };
    };
  }>;
  readonly partialFingerprints: Record<string, string>;
  readonly suppressions?: ReadonlyArray<{
    readonly kind: 'external';
    readonly status: 'accepted';
    readonly guid: string;
    readonly justification: string;
    readonly properties?: Record<string, string | undefined>;
  }>;
  readonly properties: {
    readonly diagnostic_id: string;
    readonly provider_id: string;
    readonly hier_path: string;
    readonly signal?: string;
    readonly tier: string;
    readonly cluster_id?: string;
    readonly ref_tags: string[];
  };
}

function mapSeverityToSarifLevel(sev: DiagSeverity): 'error' | 'warning' | 'note' {
  if (sev === 'Error') return 'error';
  if (sev === 'Warning') return 'warning';
  return 'note';
}

function toArtifactUri(filePath: string): string {
  if (filePath.startsWith('file://')) return filePath;
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.startsWith('/') ? `file://${normalized}` : normalized;
}

export interface BuildSarifInput {
  readonly diagnostics: ReadonlyArray<EvaluatedDiagnostic>;
  readonly waivers?: ReadonlyArray<WaiverEntry & { readonly providerId?: string }>;
  readonly providerNames?: ReadonlyMap<string, string>;
}

/**
 * Generates an engine-neutral SARIF 2.1.0 report preserving structural `partialFingerprints`
 * and object-level waiver `suppressions` across one or more diagnostic providers.
 */
export function buildSarif210Report(input: BuildSarifInput): Sarif210Log {
  const waiverById = new Map<string, WaiverEntry>();
  for (const w of input.waivers ?? []) {
    waiverById.set(w.providerId ? `${w.providerId}\0${w.id}` : w.id, w);
  }

  const byProvider = new Map<string, EvaluatedDiagnostic[]>();
  for (const d of input.diagnostics) {
    let list = byProvider.get(d.providerId);
    if (!list) {
      list = [];
      byProvider.set(d.providerId, list);
    }
    list.push(d);
  }

  const runs: Sarif210Run[] = [];
  for (const [providerId, items] of byProvider) {
    const ruleMap = new Map<string, { id: string; name: string; properties: { tier: string } }>();
    const results: Sarif210Result[] = [];

    for (const d of items) {
      if (!ruleMap.has(d.rule_id)) {
        ruleMap.set(d.rule_id, {
          id: d.rule_id,
          name: d.rule_name || d.rule_id,
          properties: { tier: d.tier },
        });
      }

      const matchedWaiver = d.waived_by
        ? waiverById.get(`${providerId}\0${d.waived_by}`) ?? waiverById.get(d.waived_by) : undefined;
      const suppressions = d.waived_by
        ? [
            {
              kind: 'external' as const,
              status: 'accepted' as const,
              guid: d.waived_by,
              justification:
                matchedWaiver?.reason ?? 'Waived via VPlatform object-level waiver',
              properties: matchedWaiver
                ? {
                    author: matchedWaiver.author,
                    hier_path: matchedWaiver.hier_path,
                    ticket: matchedWaiver.ticket,
                    expires: matchedWaiver.expires,
                  }
                : undefined,
            },
          ]
        : undefined;

      results.push({
        ruleId: d.rule_id,
        level: mapSeverityToSarifLevel(d.severity),
        message: { text: d.message },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: toArtifactUri(d.span.file) },
              region: {
                startLine: Math.max(1, d.span.start_line),
                startColumn: Math.max(1, d.span.start_col),
                endLine: Math.max(1, d.span.end_line),
                endColumn: Math.max(1, d.span.end_col),
              },
            },
          },
        ],
        partialFingerprints: {
          'vplatform/astFingerprint/v1': d.ast_fingerprint,
          'vplatform/hierPath/v1': d.hier_path,
        },
        ...(suppressions ? { suppressions } : {}),
        properties: {
          diagnostic_id: d.id,
          provider_id: d.providerId,
          hier_path: d.hier_path,
          ...(d.signal ? { signal: d.signal } : {}),
          tier: d.tier,
          ...(d.cluster_id ? { cluster_id: d.cluster_id } : {}),
          ref_tags: [...d.ref_tags],
        },
      });
    }

    runs.push({
      tool: {
        driver: {
          name: input.providerNames?.get(providerId) ?? providerId,
          rules: Array.from(ruleMap.values()),
        },
      },
      results,
    });
  }

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs,
  };
}
