import fs from 'node:fs';
import path from 'node:path';
import { parseSemVer } from './semver.js';
import { isValidPluginId, SDK_HOST_VERSION } from './validator.js';

const OFFLINE_NODE_MINIMUM = '22.13.0';

export interface ScaffoldOptions {
  readonly id: string;
  readonly outDir: string;
  readonly name?: string;
  readonly description?: string;
  readonly license?: string;
  readonly kind?: 'external' | 'bundled';
  readonly hostRange?: string;
  readonly sdkPath?: string;
  readonly withDaemon?: boolean;
  readonly withLsp?: boolean;
  readonly withSourceMap?: boolean;
  readonly withWaveform?: boolean;
  readonly withTask?: boolean;
  readonly activationEvents?: string[];
  readonly overwrite?: boolean;
}

export interface ScaffoldResult {
  readonly pluginDir: string;
  readonly pluginId: string;
  readonly files: string[];
}

function toDisplayName(id: string): string {
  return id
    .replace(/^vp-(ext|plugin)-/, '')
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function toCommandPrefix(id: string): string {
  return id
    .replace(/^vp-(ext|plugin)-/, '')
    .replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function quoteToml(value: string): string {
  return JSON.stringify(value);
}

function quoteJs(value: string): string {
  return JSON.stringify(value);
}

function buildMitLicense(year: number, holder: string): string {
  return `MIT License

Copyright (c) ${year} ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
}

export function scaffoldPlugin(options: ScaffoldOptions): ScaffoldResult {
  if (!isValidPluginId(options.id)) {
    throw new Error(
      `Invalid plugin id '${options.id}': must match ^[a-z0-9][a-z0-9-]{1,48}$ (e.g. vp-ext-mytool)`,
    );
  }

  const pluginId = options.id;
  const displayName = options.name?.trim() || `${toDisplayName(pluginId)} Plugin`;
  const description =
    options.description?.trim() || `Out-of-tree VPlatform extension plugin (${pluginId})`;
  const license = options.license?.trim() || 'MIT';
  const kind = options.kind ?? 'external';
  const hostRange = options.hostRange?.trim() || '>=0.1.0, <1.0.0';
  const cmdPrefix = toCommandPrefix(pluginId);

  const pluginDir = path.resolve(options.outDir);
  if (fs.existsSync(pluginDir) && !options.overwrite) {
    const existing = fs.readdirSync(pluginDir);
    if (existing.length > 0) {
      throw new Error(`Target directory is not empty: ${pluginDir} (pass overwrite: true to replace)`);
    }
  }

  const consumeServices = ['workspace', 'command', 'layout'];
  if (options.withDaemon) consumeServices.push('daemon');
  if (options.withLsp) consumeServices.push('lsp');
  if (options.withSourceMap) consumeServices.push('sourcemap');
  if (options.withWaveform) consumeServices.push('waveform');
  if (options.withTask) consumeServices.push('task');

  const activationEvents =
    options.activationEvents && options.activationEvents.length > 0
      ? options.activationEvents
      : ['onProfile:rtl-dev', `onCommand:${cmdPrefix}.status`];

  const daemonBlock = options.withDaemon
    ? `
[[daemons]]
id = "worker"
command = "bin/${pluginId}-worker"
args = ["--socket", "\${VP_SOCKET}"]
env_mode = "platform-bundled"
transport = "unix-socket"
framing = "jsonrpc-content-length"
multiplexed = true
lazy_start = true
restart_policy = "on-crash"
`
    : '';

  const pluginToml = `schema_version = 1

[plugin]
id = ${quoteToml(pluginId)}
name = ${quoteToml(displayName)}
version = "0.1.0"
license = ${quoteToml(license)}
description = ${quoteToml(description)}
kind = ${quoteToml(kind)}

[engines]
vplatform = ${quoteToml(hostRange)}

[activation]
events = [
${activationEvents.map((ev) => `  ${quoteToml(ev)},`).join('\n')}
]

[services]
provide = []
consume = [${consumeServices.map((s) => quoteToml(s)).join(', ')}]

[web]
entry = "web/index.mjs"
export_name = "default"
${daemonBlock}
[contributes]
commands = [
  { id = ${quoteToml(`${cmdPrefix}.status`)}, title = ${quoteToml(`${displayName}: Show Status`)}, category = ${quoteToml(displayName)} },
]
`;

  const devDependencies: Record<string, string> = {};
  if (options.sdkPath) {
    const relSdk = path.relative(pluginDir, path.resolve(options.sdkPath)).replace(/\\/g, '/');
    devDependencies['@vplatform/contracts'] = `file:${relSdk || '.'}`;
  }

  const stableContractsRange = '>=0.1.0 <1.0.0';
  const contractsRange = parseSemVer(SDK_HOST_VERSION)?.prerelease.length
    ? `${stableContractsRange} || =${SDK_HOST_VERSION}`
    : stableContractsRange;
  const pkgJson = {
    name: pluginId,
    version: '0.1.0',
    license,
    private: true,
    type: 'module',
    engines: { node: `>=${OFFLINE_NODE_MINIMUM}` },
    scripts: {
      build: 'node scripts/build.mjs',
      test: 'node --test tests/*.test.mjs',
    },
    peerDependencies: {
      cordis: '>=4.0.0-rc.15 <5.0.0',
      '@vplatform/contracts': contractsRange,
    },
    ...(Object.keys(devDependencies).length > 0 ? { devDependencies } : {}),
  };

  const tsconfigPaths: Record<string, string[]> = {};
  if (options.sdkPath) {
    const relDist = path
      .relative(pluginDir, path.join(path.resolve(options.sdkPath), 'dist', 'index.d.ts'))
      .replace(/\\/g, '/');
    tsconfigPaths['@vplatform/contracts'] = [relDist];
  }

  const tsconfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      ...(Object.keys(tsconfigPaths).length > 0 ? { paths: tsconfigPaths } : {}),
    },
    include: ['src/**/*.ts'],
  };

  const extraHooks: string[] = [];
  if (options.withSourceMap) {
    extraHooks.push(`
  // Register an upstream SourceMap provider (e.g. HDL generator -> source mapping).
  ctx.effect(() =>
    ctx.sourcemap.registerProvider({
      id: ${quoteJs(`${pluginId}-sourcemap`)},
      async resolveUpstream() {
        return null;
      },
      async resolveDownstream() {
        return [];
      },
    }),
  );`);
  }
  if (options.withTask) {
    extraHooks.push(`
  // Example HostCleanEnv task command (keeps host EDA/simulator ABI isolated from bundled glibc).
  ctx.effect(() =>
    ctx.command.registerCommand({
      id: ${quoteJs(`${cmdPrefix}.runTask`)},
      title: ${quoteJs(`${displayName}: Run Host-Clean Task`)},
      category: ${quoteJs(displayName)},
      async handler() {
        const snap = ctx.workspace.getActiveSnapshot();
        const cwd = snap?.rootDir ?? '.';
        const run = await ctx.task.spawnTask({
          label: ${quoteJs(`${displayName} Task`)},
          ownerPluginId: ${quoteJs(pluginId)},
          command: '/usr/bin/env',
          args: [],
          cwd,
          envMode: 'host-clean',
          killProcessGroup: true,
        });
        return run.done;
      },
    }),
  );`);
  }
  if (options.withWaveform) {
    extraHooks.push(`
  // Waveform hook: jump to counterexample / simulation failure traces on demand.
  ctx.effect(() =>
    ctx.command.registerCommand({
      id: ${quoteJs(`${cmdPrefix}.openTrace`)},
      title: ${quoteJs(`${displayName}: Open Failure Trace`)},
      category: ${quoteJs(displayName)},
      async handler(traceSpec: unknown) {
        if (traceSpec && typeof traceSpec === 'object') {
          await ctx.waveform.openCounterexampleOrFailureTrace(traceSpec as never);
        }
      },
    }),
  );`);
  }

  const indexTs = `import type { Context } from 'cordis';
import type { TargetSnapshot } from '@vplatform/contracts';

export const name = ${quoteJs(pluginId)};
export const inject = [${consumeServices.map((s) => quoteJs(s)).join(', ')}] as const;

export interface PluginStatusSummary {
  readonly pluginId: string;
  readonly activeTarget: string | null;
  readonly sourceCount: number;
  readonly topModule: string | null;
}

export default function apply(ctx: Context): void {
  let latestSnapshot: TargetSnapshot | undefined = ctx.workspace.getActiveSnapshot();

  ctx.effect(() =>
    ctx.on('workspace/snapshotChanged', (snapshot: TargetSnapshot) => {
      latestSnapshot = snapshot;
    }),
  );

  ctx.effect(() =>
    ctx.command.registerCommand({
      id: ${quoteJs(`${cmdPrefix}.status`)},
      title: ${quoteJs(`${displayName}: Show Status`)},
      category: ${quoteJs(displayName)},
      handler(): PluginStatusSummary {
        const snap = latestSnapshot ?? ctx.workspace.getActiveSnapshot();
        return {
          pluginId: ${quoteJs(pluginId)},
          activeTarget: snap?.targetName ?? null,
          sourceCount: snap?.sourceFiles.length ?? 0,
          topModule: snap?.topModule ?? null,
        };
      },
    }),
  );

  ctx.effect(() =>
    ctx.layout.registerPanelComponent(${quoteJs(`${pluginId}-panel`)}, (container: HTMLElement) => {
      const snap = latestSnapshot ?? ctx.workspace.getActiveSnapshot();
      container.innerHTML = '';
      const heading = container.ownerDocument.createElement('h4');
      heading.textContent = ${quoteJs(displayName)};
      const detail = container.ownerDocument.createElement('p');
      detail.textContent = snap
        ? \`Active target: \${snap.targetName} (\${snap.sourceFiles.length} source files)\`
        : 'No workspace opened yet.';
      container.append(heading, detail);
    }),
  );
${extraHooks.join('\n')}
}
`;

  const buildMjs = `#!/usr/bin/env node
/**
 * Builds \`src/index.ts\` into a host-importmap-compatible ESM bundle at \`web/index.mjs\`.
 *
 * Uses \`esbuild\` when available (multi-file bundling with external 'cordis' and
 * '@vplatform/contracts'), and automatically falls back to Node >=22 built-in
 * \`stripTypeScriptTypes\` for zero-dependency air-gapped offline builds.
 */

import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(ROOT, 'src', 'index.ts');
const OUT_DIR = path.join(ROOT, 'web');
const OUT_FILE = path.join(OUT_DIR, 'index.mjs');

fs.mkdirSync(OUT_DIR, { recursive: true });

let usedEsbuild = false;
try {
  const esbuild = await import('esbuild');
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    external: ['cordis', '@vplatform/contracts'],
    outfile: OUT_FILE,
  });
  usedEsbuild = true;
} catch {
  // Offline fallback when esbuild is not installed in node_modules.
}

if (!usedEsbuild) {
  if (typeof module.stripTypeScriptTypes !== 'function') {
    throw new Error(
      'Building offline requires Node.js ${OFFLINE_NODE_MINIMUM} or later. Upgrade Node or install esbuild.',
    );
  }
  const source = fs.readFileSync(ENTRY, 'utf8');
  if (/^\\s*(?:import|export)\\s+[^'"]*from\\s+['"]\\./m.test(source)) {
    throw new Error(
      'Offline single-file fallback does not bundle local relative imports; install esbuild for multi-file TypeScript plugins.',
    );
  }
  const stripped = module.stripTypeScriptTypes(source, { mode: 'transform' });
  fs.writeFileSync(OUT_FILE, stripped, 'utf8');
}

console.log(\`Built \${path.relative(ROOT, OUT_FILE)} (\${usedEsbuild ? 'esbuild' : 'node-offline-strip'})\`);
`;

  const pluginTestMjs = `import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

test('built web/index.mjs activates and cleanly disposes all effects', async () => {
  const entry = path.join(ROOT, 'web', 'index.mjs');
  assert.ok(fs.existsSync(entry), 'Run \`node scripts/build.mjs\` before running tests');

  const mod = await import(pathToFileURL(entry).href);
  assert.equal(typeof mod.default, 'function');
  assert.equal(mod.name, ${quoteJs(pluginId)});

  const commands = new Map();
  const panels = new Map();
  const disposers = [];

  const mockCtx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => {};
    },
    on() {
      return () => {};
    },
    workspace: {
      getActiveSnapshot: () => ({
        targetName: 'rtl_top',
        rootDir: '/tmp/proj',
        topModule: 'top',
        sourceFiles: ['top.sv'],
      }),
    },
    command: {
      registerCommand(cmd) {
        commands.set(cmd.id, cmd);
        return () => commands.delete(cmd.id);
      },
    },
    layout: {
      registerPanelComponent(name, factory) {
        panels.set(name, factory);
        return () => panels.delete(name);
      },
    },
    sourcemap: {
      registerProvider() {
        return () => {};
      },
    },
    task: {
      async spawnTask() {
        return { taskId: 't1', pid: 1, streamId: 1, done: Promise.resolve({ state: 'exited', exitCode: 0 }) };
      },
    },
    waveform: {
      async openCounterexampleOrFailureTrace() {},
    },
  };

  mod.default(mockCtx);
  assert.ok(commands.has(${quoteJs(`${cmdPrefix}.status`)}));
  assert.ok(panels.has(${quoteJs(`${pluginId}-panel`)}));

  const status = commands.get(${quoteJs(`${cmdPrefix}.status`)}).handler();
  assert.equal(status.pluginId, ${quoteJs(pluginId)});
  assert.equal(status.activeTarget, 'rtl_top');
  assert.equal(status.sourceCount, 1);

  for (const dispose of disposers.reverse()) dispose();
  assert.equal(commands.size, 0);
  assert.equal(panels.size, 0);
});
`;

  const readmeMd = `# ${displayName} (\`${pluginId}\`)

Standalone out-of-tree extension plugin for **VPlatform** (zero kernel privilege, zero TCP ports).

## Build & Package Offline

Use Node.js ${OFFLINE_NODE_MINIMUM} or later for the dependency-free build.

\`\`\`bash
# 1. Build host-importmap-compatible ESM bundle -> web/index.mjs
node scripts/build.mjs

# 2. Run unit test
node --test tests/plugin.test.mjs

# 3. Validate manifest & zero-privilege boundaries, then pack reproducible .vpext
<vplatform-sdk>/bin/vp-plugin validate .
<vplatform-sdk>/bin/vp-plugin pack . --out dist/${pluginId}-0.1.0.vpext
\`\`\`

## Deploy to Shared NFS or Local User Directory

\`\`\`bash
<vplatform-sdk>/bin/vp-plugin unpack dist/${pluginId}-0.1.0.vpext --dest /shared/vplatform/plugins
export VPLATFORM_PLUGIN_PATH=/shared/vplatform/plugins
\`\`\`
`;

  const created: string[] = [];
  const writeRel = (rel: string, content: string, mode?: number) => {
    const abs = path.join(pluginDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    if (mode !== undefined) {
      fs.chmodSync(abs, mode);
    }
    created.push(rel);
  };

  writeRel('plugin.toml', pluginToml);
  writeRel('LICENSE', buildMitLicense(new Date().getUTCFullYear(), `${displayName} Authors`));
  writeRel('package.json', `${JSON.stringify(pkgJson, null, 2)}\n`);
  writeRel('tsconfig.json', `${JSON.stringify(tsconfig, null, 2)}\n`);
  writeRel('src/index.ts', indexTs);
  writeRel('scripts/build.mjs', buildMjs, 0o755);
  writeRel('tests/plugin.test.mjs', pluginTestMjs);
  writeRel('README.md', readmeMd);

  return {
    pluginDir,
    pluginId,
    files: created,
  };
}
