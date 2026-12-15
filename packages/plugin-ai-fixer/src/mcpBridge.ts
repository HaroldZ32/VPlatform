import type { Context } from 'cordis';
import type {} from '@vplatform/contracts';
import type { EvaluatedDiagnostic } from '@vplatform/contracts';
import { detectLanguageIdForPath } from './patchGenerator.js';

export interface McpJsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpBridgeDeps {
  readonly ctx: Context;
  readonly proposeFix: (
    findingOrId: EvaluatedDiagnostic | string,
    opts?: {
      readonly proposedText?: string;
      readonly requirePassingVerification?: boolean;
      readonly autoPreview?: boolean;
    },
  ) => Promise<unknown>;
}

const MCP_PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOL_DEFINITIONS: ReadonlyArray<McpToolDefinition> = [
  {
    name: 'vplatform_list_diagnostics',
    description:
      'Query engine-neutral RTL/EDA diagnostics across all registered DiagnosticProviders with optional pagination and filters.',
    inputSchema: {
      type: 'object',
      properties: {
        include_waived: { type: 'boolean' },
        rule_id: { type: 'string' },
        hier_prefix: { type: 'string' },
        cluster_id: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'vplatform_list_rca_clusters',
    description: 'Return Graph-RCA root-cause clusters grouping derived alerts under their root finding.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vplatform_get_logic_cone',
    description:
      'Fetch an on-demand local logic cone (10-150 nodes) for a diagnostic ID or module block graph via neutral SchematicDataProviders.',
    inputSchema: {
      type: 'object',
      properties: {
        provider_id: { type: 'string' },
        diagnostic_id: { type: 'string' },
        module_name: { type: 'string' },
      },
    },
  },
  {
    name: 'vplatform_verify_candidate_patch',
    description:
      'Verify a candidate patch in memory using the registered PatchSandboxVerifier (zero disk writes) and return a PatchVerificationBadge.',
    inputSchema: {
      type: 'object',
      required: ['uri', 'proposed_text'],
      properties: {
        language_id: { type: 'string' },
        uri: { type: 'string' },
        proposed_text: { type: 'string' },
        target_rule_ids: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'vplatform_propose_verified_fix',
    description:
      'Generate (or accept) a candidate RTL fix for a diagnostic, verify it via PatchSandboxVerifier, and open human Diff approval with PatchVerificationBadge.',
    inputSchema: {
      type: 'object',
      required: ['diagnostic_id'],
      properties: {
        diagnostic_id: { type: 'string' },
        proposed_text: { type: 'string' },
        require_passing_verification: { type: 'boolean' },
        auto_preview: { type: 'boolean' },
      },
    },
  },
  {
    name: 'vplatform_workspace_snapshot',
    description:
      'Inspect the active neutral TargetSnapshot (top module, filelists, defines, include dirs, libdbs, constraints, generators, verification).',
    inputSchema: { type: 'object', properties: {} },
  },
];

function toolSuccess(payload: unknown): {
  content: Array<{ type: 'text'; text: string }>;
  isError: false;
} {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError: false,
  };
}

function toolFailure(message: string): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
    isError: true,
  };
}

/**
 * Zero-port JSON-RPC 2.0 Model Context Protocol (MCP) introspection bridge.
 *
 * Operates strictly in-process / over zero-port stdio framing — never opens any TCP listening port.
 */
export class McpBridgeServer {
  private readonly deps: McpBridgeDeps;

  constructor(deps: McpBridgeDeps) {
    this.deps = deps;
  }

  listTools(): ReadonlyArray<McpToolDefinition> {
    return MCP_TOOL_DEFINITIONS;
  }

  async handleRequest(req: McpJsonRpcRequest): Promise<McpJsonRpcResponse | undefined> {
    const id = req.id ?? null;
    const method = req.method;
    if (typeof method !== 'string' || !method) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'invalid JSON-RPC request: missing method' },
      };
    }

    // Notifications without id do not produce a response frame.
    if (
      method === 'notifications/initialized' ||
      (req.id === undefined && method.startsWith('notifications/'))
    ) {
      return undefined;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: {
            name: 'vplatform-mcp',
            version: '0.1.0',
          },
          capabilities: {
            tools: { listChanged: false },
          },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOL_DEFINITIONS,
        },
      };
    }

    if (method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = typeof params['name'] === 'string' ? params['name'] : '';
      const args =
        params['arguments'] && typeof params['arguments'] === 'object'
          ? (params['arguments'] as Record<string, unknown>)
          : {};
      const callResult = await this.dispatchTool(toolName, args);
      return {
        jsonrpc: '2.0',
        id,
        result: callResult,
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `MCP method not found: ${method}` },
    };
  }

  private async dispatchTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError: boolean }> {
    const { ctx } = this.deps;
    try {
      switch (name) {
        case 'vplatform_list_diagnostics': {
          const offset = typeof args['offset'] === 'number' ? Math.max(0, args['offset']) : 0;
          const limit =
            typeof args['limit'] === 'number'
              ? Math.max(1, Math.min(500, args['limit']))
              : 100;
          const res = await ctx.diagnostics.queryDiagnostics({
            include_waived: Boolean(args['include_waived']),
            rule_id: typeof args['rule_id'] === 'string' ? args['rule_id'] : undefined,
            hier_prefix: typeof args['hier_prefix'] === 'string' ? args['hier_prefix'] : undefined,
            cluster_id: typeof args['cluster_id'] === 'string' ? args['cluster_id'] : undefined,
            offset,
            limit,
          });
          return toolSuccess(res);
        }

        case 'vplatform_list_rca_clusters': {
          const clusters = await ctx.diagnostics.getRootCauseClusters();
          return toolSuccess({ clusters });
        }

        case 'vplatform_get_logic_cone': {
          const providerId = typeof args['provider_id'] === 'string' ? args['provider_id'] : '';
          const diagId = typeof args['diagnostic_id'] === 'string' ? args['diagnostic_id'] : '';
          const modName = typeof args['module_name'] === 'string' ? args['module_name'] : '';
          const providers = ctx.schematic.listDataProviders();
          const chosen = providerId
            ? providers.find((p) => p.id === providerId)
            : providers[0];
          if (!chosen) {
            return toolFailure('no schematic data provider registered');
          }
          if (diagId && chosen.getConeForDiagnostic) {
            const cone = await chosen.getConeForDiagnostic(diagId);
            return toolSuccess(cone);
          }
          if (modName && chosen.getModuleBlockGraph) {
            const block = await chosen.getModuleBlockGraph(modName);
            return toolSuccess(block);
          }
          return toolFailure('provide either diagnostic_id or module_name supported by provider');
        }

        case 'vplatform_verify_candidate_patch': {
          const uri = typeof args['uri'] === 'string' ? args['uri'] : '';
          const proposedText =
            typeof args['proposed_text'] === 'string' ? args['proposed_text'] : undefined;
          if (!uri || proposedText === undefined) {
            return toolFailure('uri and proposed_text are required');
          }
          const filePath = uri.startsWith('file://') ? uri.slice('file://'.length) : uri;
          const lang =
            typeof args['language_id'] === 'string' && args['language_id'].trim()
              ? args['language_id'].trim()
              : detectLanguageIdForPath(filePath);
          const targetRules = Array.isArray(args['target_rule_ids'])
            ? args['target_rule_ids'].filter((r): r is string => typeof r === 'string')
            : undefined;
          const badge = await ctx.ai.verifyCandidatePatch(lang, uri, proposedText, targetRules);
          if (!badge) {
            return toolFailure(`no PatchSandboxVerifier registered for language '${lang}'`);
          }
          return toolSuccess({ verificationBadge: badge });
        }

        case 'vplatform_propose_verified_fix': {
          const diagId = typeof args['diagnostic_id'] === 'string' ? args['diagnostic_id'] : '';
          if (!diagId) {
            return toolFailure('diagnostic_id is required');
          }
          const outcome = await this.deps.proposeFix(diagId, {
            proposedText:
              typeof args['proposed_text'] === 'string' ? args['proposed_text'] : undefined,
            requirePassingVerification:
              typeof args['require_passing_verification'] === 'boolean'
                ? args['require_passing_verification']
                : true,
            autoPreview:
              typeof args['auto_preview'] === 'boolean' ? args['auto_preview'] : true,
          });
          return toolSuccess(outcome);
        }

        case 'vplatform_workspace_snapshot': {
          const snap = ctx.get('workspace')?.getActiveSnapshot();
          if (!snap) {
            return toolSuccess({ active: false, snapshot: null });
          }
          return toolSuccess({ active: true, snapshot: snap });
        }

        default:
          return toolFailure(`unknown MCP tool: ${name}`);
      }
    } catch (err) {
      return toolFailure(err instanceof Error ? err.message : String(err));
    }
  }
}
