import fs from 'node:fs';
import path from 'node:path';
import { parseSemVer, parseVersionReq, satisfiesHostVersionReq } from './semver.js';
import { parseToml, type TomlObject, type TomlValue } from './toml.js';

export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1;
export const PLUGIN_ID_REGEX = /^[a-z0-9][a-z0-9-]{1,48}$/;

function readSdkVersion(): string {
  const metadata: unknown = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  if (!metadata || typeof metadata !== 'object' || !('version' in metadata) ||
      typeof metadata.version !== 'string' || !parseSemVer(metadata.version)) {
    throw new TypeError('The plugin SDK package.json must declare a SemVer version');
  }
  return metadata.version;
}

export const SDK_HOST_VERSION = readSdkVersion();

const VALID_KINDS = new Set(['builtin', 'bundled', 'external']);
const VALID_ENV_MODES = new Set(['platform-bundled', 'host-clean']);
const VALID_TRANSPORTS = new Set(['unix-socket', 'stdio']);
const VALID_FRAMINGS = new Set(['jsonrpc-content-length', 'ndjson', 'raw-binary']);

export interface ParsedPluginManifest {
  readonly schema_version: number;
  readonly plugin: {
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly license: string;
    readonly description?: string;
    readonly kind: 'builtin' | 'bundled' | 'external';
  };
  readonly engines: {
    readonly vplatform: string;
  };
  readonly activation?: {
    readonly events: string[];
  };
  readonly services?: {
    readonly provide: string[];
    readonly consume: string[];
  };
  readonly web?: {
    readonly entry: string;
    readonly export_name: string;
  };
  readonly daemons: ReadonlyArray<{
    readonly id: string;
    readonly command: string;
    readonly args: string[];
    readonly env_mode: 'platform-bundled' | 'host-clean';
    readonly transport: 'unix-socket' | 'stdio';
    readonly framing: 'jsonrpc-content-length' | 'ndjson' | 'raw-binary';
  }>;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly bundled_relpath?: string;
    readonly env_mode: 'platform-bundled' | 'host-clean';
  }>;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: string[];
  readonly warnings: string[];
  readonly manifest?: ParsedPluginManifest;
}

export interface ValidateOptions {
  readonly hostVersion?: string;
  readonly requireBuiltWeb?: boolean;
  readonly requireMatchingDirName?: boolean;
}

function isObject(v: TomlValue | undefined): v is TomlObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: TomlValue | undefined): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_REGEX.test(id);
}

export function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.includes('\0') || rel.includes('\\')) return false;
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) return false;
  const parts = rel.split('/');
  for (const part of parts) {
    if (part === '..') return false;
  }
  return true;
}

function isContained(canonicalRoot: string, canonicalTarget: string): boolean {
  if (canonicalTarget === canonicalRoot) return true;
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
  return canonicalTarget.startsWith(prefix);
}

function stripJsComments(source: string): string {
  const noBlock = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return noBlock
    .split('\n')
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      let inBacktick = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        const prev = i > 0 ? line[i - 1] : '';
        if (ch === "'" && !inDouble && !inBacktick && prev !== '\\') inSingle = !inSingle;
        else if (ch === '"' && !inSingle && !inBacktick && prev !== '\\') inDouble = !inDouble;
        else if (ch === '`' && !inSingle && !inDouble && prev !== '\\') inBacktick = !inBacktick;
        else if (!inSingle && !inDouble && !inBacktick && ch === '/' && line[i + 1] === '/') {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

function extractModuleSpecifiers(source: string): string[] {
  const codeOnly = stripJsComments(source);
  const specs: string[] = [];
  const staticRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicRe = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(codeOnly)) !== null) {
      if (m[1]) specs.push(m[1]);
    }
  }
  return specs;
}

export function validatePluginManifest(
  rawToml: string,
  options: { hostVersion?: string } = {},
): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const hostVerStr = options.hostVersion ?? SDK_HOST_VERSION;
  const hostVer = parseSemVer(hostVerStr);
  if (!hostVer) {
    return {
      ok: false,
      errors: [`invalid hostVersion option '${hostVerStr}'`],
      warnings,
    };
  }

  let doc: TomlObject;
  try {
    doc = parseToml(rawToml);
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
      warnings,
    };
  }

  const schemaVersion = doc.schema_version;
  if (schemaVersion !== PLUGIN_MANIFEST_SCHEMA_VERSION) {
    errors.push(
      `unsupported schema_version '${String(schemaVersion)}' (expected ${PLUGIN_MANIFEST_SCHEMA_VERSION})`,
    );
  }

  const pluginTbl = doc.plugin;
  if (!isObject(pluginTbl)) {
    errors.push('missing required [plugin] table');
    return { ok: false, errors, warnings };
  }

  const id = typeof pluginTbl.id === 'string' ? pluginTbl.id : '';
  const name = typeof pluginTbl.name === 'string' ? pluginTbl.name : '';
  const version = typeof pluginTbl.version === 'string' ? pluginTbl.version : '';
  const license = typeof pluginTbl.license === 'string' ? pluginTbl.license : '';
  const description = typeof pluginTbl.description === 'string' ? pluginTbl.description : undefined;
  const kindRaw = pluginTbl.kind === undefined ? 'external' : pluginTbl.kind;

  if (!isValidPluginId(id)) {
    errors.push(`invalid plugin.id '${id}': must match ^[a-z0-9][a-z0-9-]{1,48}$`);
  }
  if (!name.trim()) {
    errors.push('missing or empty plugin.name');
  }
  if (!parseSemVer(version)) {
    errors.push(`invalid plugin.version '${version}': expected SemVer MAJOR.MINOR.PATCH`);
  }
  if (!license.trim()) {
    errors.push('missing or empty plugin.license');
  }
  if (typeof kindRaw !== 'string' || !VALID_KINDS.has(kindRaw)) {
    errors.push(`invalid plugin.kind '${String(kindRaw)}' (expected builtin|bundled|external)`);
  }

  const enginesTbl = doc.engines;
  let vplatformReq = '';
  if (!isObject(enginesTbl) || typeof enginesTbl.vplatform !== 'string') {
    errors.push('missing required [engines].vplatform SemVer requirement');
  } else {
    vplatformReq = enginesTbl.vplatform;
    const reqParsed = parseVersionReq(vplatformReq);
    if (!reqParsed.ok) {
      errors.push(`invalid engines.vplatform: ${reqParsed.error}`);
    } else if (!satisfiesHostVersionReq(hostVer, reqParsed.comparators)) {
      errors.push(
        `plugin '${id}' requires vplatform '${vplatformReq}', incompatible with host '${hostVerStr}'`,
      );
    }
  }

  let activation: { events: string[] } | undefined;
  if (doc.activation !== undefined) {
    if (!isObject(doc.activation)) {
      errors.push('[activation] must be a table');
    } else if (doc.activation.events !== undefined) {
      if (!isStringArray(doc.activation.events)) {
        errors.push('[activation].events must be an array of strings');
      } else {
        activation = { events: doc.activation.events };
      }
    }
  }

  let services: { provide: string[]; consume: string[] } | undefined;
  if (doc.services !== undefined) {
    if (!isObject(doc.services)) {
      errors.push('[services] must be a table');
    } else {
      const provide = doc.services.provide ?? [];
      const consume = doc.services.consume ?? [];
      if (!isStringArray(provide)) errors.push('[services].provide must be an array of strings');
      if (!isStringArray(consume)) errors.push('[services].consume must be an array of strings');
      if (isStringArray(provide) && isStringArray(consume)) {
        services = { provide, consume };
      }
    }
  }

  let web: { entry: string; export_name: string } | undefined;
  if (doc.web !== undefined) {
    if (!isObject(doc.web) || typeof doc.web.entry !== 'string') {
      errors.push('[web] must specify string entry');
    } else {
      const exportName = doc.web.export_name === undefined ? 'default' : doc.web.export_name;
      if (typeof exportName !== 'string' || !exportName.trim()) {
        errors.push('[web].export_name must be a non-empty string');
      }
      if (!isSafeRelativePath(doc.web.entry)) {
        errors.push(`unsafe relative path in web.entry: '${doc.web.entry}'`);
      }
      web = {
        entry: doc.web.entry,
        export_name: typeof exportName === 'string' ? exportName : 'default',
      };
    }
  }

  const daemons: Array<{
    id: string;
    command: string;
    args: string[];
    env_mode: 'platform-bundled' | 'host-clean';
    transport: 'unix-socket' | 'stdio';
    framing: 'jsonrpc-content-length' | 'ndjson' | 'raw-binary';
  }> = [];
  if (doc.daemons !== undefined) {
    if (!Array.isArray(doc.daemons)) {
      errors.push('[[daemons]] must be an array of tables');
    } else {
      const seenDaemonIds = new Set<string>();
      for (let i = 0; i < doc.daemons.length; i += 1) {
        const entry = doc.daemons[i];
        if (!isObject(entry)) {
          errors.push(`daemons[${i}] must be a table`);
          continue;
        }
        const did = typeof entry.id === 'string' ? entry.id : '';
        const command = typeof entry.command === 'string' ? entry.command : '';
        const args = entry.args === undefined ? [] : entry.args;
        const envMode = entry.env_mode === undefined ? 'platform-bundled' : entry.env_mode;
        const transport = entry.transport === undefined ? 'unix-socket' : entry.transport;
        const framing = entry.framing === undefined ? 'jsonrpc-content-length' : entry.framing;

        if (!isValidPluginId(did)) {
          errors.push(`daemons[${i}].id '${did}' must match ^[a-z0-9][a-z0-9-]{1,48}$`);
        } else if (seenDaemonIds.has(did)) {
          errors.push(`duplicate daemon id '${did}' in plugin manifest`);
        } else {
          seenDaemonIds.add(did);
        }

        if (!command.trim()) {
          errors.push(`daemons[${i}].command must be non-empty`);
        } else if (!command.startsWith('PATH:') && !isSafeRelativePath(command)) {
          errors.push(`unsafe relative path in daemons[${i}].command: '${command}'`);
        }

        if (!isStringArray(args)) {
          errors.push(`daemons[${i}].args must be an array of strings`);
        }
        if (typeof envMode !== 'string' || !VALID_ENV_MODES.has(envMode)) {
          errors.push(`daemons[${i}].env_mode '${String(envMode)}' must be platform-bundled|host-clean`);
        }
        if (typeof transport !== 'string' || !VALID_TRANSPORTS.has(transport)) {
          errors.push(`daemons[${i}].transport '${String(transport)}' must be unix-socket|stdio`);
        }
        if (typeof framing !== 'string' || !VALID_FRAMINGS.has(framing)) {
          errors.push(
            `daemons[${i}].framing '${String(framing)}' must be jsonrpc-content-length|ndjson|raw-binary`,
          );
        }

        daemons.push({
          id: did,
          command,
          args: isStringArray(args) ? args : [],
          env_mode: envMode === 'host-clean' ? 'host-clean' : 'platform-bundled',
          transport: transport === 'stdio' ? 'stdio' : 'unix-socket',
          framing:
            framing === 'ndjson' || framing === 'raw-binary'
              ? framing
              : 'jsonrpc-content-length',
        });
      }
    }
  }

  const tools: Array<{
    name: string;
    bundled_relpath?: string;
    env_mode: 'platform-bundled' | 'host-clean';
  }> = [];
  if (doc.tools !== undefined) {
    if (!Array.isArray(doc.tools)) {
      errors.push('[[tools]] must be an array of tables');
    } else {
      for (let i = 0; i < doc.tools.length; i += 1) {
        const entry = doc.tools[i];
        if (!isObject(entry)) {
          errors.push(`tools[${i}] must be a table`);
          continue;
        }
        const tname = typeof entry.name === 'string' ? entry.name : '';
        const rel = entry.bundled_relpath;
        const envMode = entry.env_mode === undefined ? 'platform-bundled' : entry.env_mode;
        if (!tname.trim()) {
          errors.push(`tools[${i}].name must be non-empty`);
        }
        if (rel !== undefined && (typeof rel !== 'string' || !isSafeRelativePath(rel))) {
          errors.push(`unsafe relative path in tools[${i}].bundled_relpath: '${String(rel)}'`);
        }
        if (typeof envMode !== 'string' || !VALID_ENV_MODES.has(envMode)) {
          errors.push(`tools[${i}].env_mode '${String(envMode)}' must be platform-bundled|host-clean`);
        }
        tools.push({
          name: tname,
          bundled_relpath: typeof rel === 'string' ? rel : undefined,
          env_mode: envMode === 'host-clean' ? 'host-clean' : 'platform-bundled',
        });
      }
    }
  }

  const manifest: ParsedPluginManifest = {
    schema_version: typeof schemaVersion === 'number' ? schemaVersion : -1,
    plugin: {
      id,
      name,
      version,
      license,
      description,
      kind: (VALID_KINDS.has(String(kindRaw)) ? kindRaw : 'external') as
        | 'builtin'
        | 'bundled'
        | 'external',
    },
    engines: { vplatform: vplatformReq },
    activation,
    services,
    web,
    daemons,
    tools,
  };

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    manifest,
  };
}

function auditNoEscapingSymlinks(canonicalRoot: string, dirPath: string, errors: string[]): void {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) {
      try {
        const real = fs.realpathSync(full);
        if (!isContained(canonicalRoot, real)) {
          errors.push(`symlink escapes plugin root: ${path.relative(canonicalRoot, full)} -> ${real}`);
        }
      } catch {
        errors.push(`broken symlink inside plugin package: ${path.relative(canonicalRoot, full)}`);
      }
    } else if (lstat.isDirectory()) {
      auditNoEscapingSymlinks(canonicalRoot, full, errors);
    }
  }
}

export function validatePluginDir(
  pluginDir: string,
  options: ValidateOptions = {},
): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!fs.existsSync(pluginDir) || !fs.statSync(pluginDir).isDirectory()) {
    return {
      ok: false,
      errors: [`plugin directory does not exist: ${pluginDir}`],
      warnings,
    };
  }

  const canonicalRoot = fs.realpathSync(pluginDir);
  const manifestPath = path.join(canonicalRoot, 'plugin.toml');
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      errors: [`missing required plugin.toml in ${pluginDir}`],
      warnings,
    };
  }
  const canonicalManifest = fs.realpathSync(manifestPath);
  if (!isContained(canonicalRoot, canonicalManifest)) {
    return {
      ok: false,
      errors: ['plugin.toml symlink escapes plugin directory'],
      warnings,
    };
  }

  const manifestRes = validatePluginManifest(fs.readFileSync(canonicalManifest, 'utf8'), {
    hostVersion: options.hostVersion,
  });
  errors.push(...manifestRes.errors);
  warnings.push(...manifestRes.warnings);

  const manifest = manifestRes.manifest;
  const dirBase = path.basename(canonicalRoot);
  if (manifest && manifest.plugin.id && dirBase !== manifest.plugin.id) {
    const msg = `plugin directory name '${dirBase}' differs from plugin.id '${manifest.plugin.id}'`;
    if (options.requireMatchingDirName) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  }

  // LICENSE file check (required by Plugin Extension Spec §2)
  const licensePath = path.join(canonicalRoot, 'LICENSE');
  if (!fs.existsSync(licensePath)) {
    errors.push('missing required LICENSE file in plugin directory');
  } else {
    const realLicense = fs.realpathSync(licensePath);
    if (!isContained(canonicalRoot, realLicense)) {
      errors.push('LICENSE symlink escapes plugin directory');
    } else if (fs.statSync(realLicense).size === 0) {
      errors.push('LICENSE file must not be empty');
    }
  }

  // Audit distributable subtrees for symlink escapes.
  for (const sub of ['web', 'bin', 'lib', 'runtime-pack']) {
    auditNoEscapingSymlinks(canonicalRoot, path.join(canonicalRoot, sub), errors);
  }

  // Built web entrypoint & zero-privilege boundary scan.
  const requireBuiltWeb = options.requireBuiltWeb ?? true;
  if (manifest?.web && isSafeRelativePath(manifest.web.entry)) {
    const entryFull = path.resolve(canonicalRoot, manifest.web.entry);
    if (!isContained(canonicalRoot, entryFull)) {
      errors.push(`web.entry '${manifest.web.entry}' escapes plugin directory`);
    } else if (!fs.existsSync(entryFull)) {
      if (requireBuiltWeb) {
        errors.push(`missing built web.entry file '${manifest.web.entry}' (run build first)`);
      } else {
        warnings.push(`web.entry '${manifest.web.entry}' not yet built`);
      }
    } else {
      const realEntry = fs.realpathSync(entryFull);
      if (!isContained(canonicalRoot, realEntry)) {
        errors.push(`web.entry symlink escapes plugin directory: '${manifest.web.entry}'`);
      } else {
        const entryDir = path.dirname(realEntry);
        const content = fs.readFileSync(realEntry, 'utf8');
        const specs = extractModuleSpecifiers(content);
        for (const spec of specs) {
          if (spec === '@vplatform/kernel' || /(\.\.\/)+kernel(\/|$)/.test(spec)) {
            errors.push(
              `${manifest.web.entry}: forbidden privileged import '${spec}' (plugins must only import 'cordis' and '@vplatform/contracts')`,
            );
          }
          if (spec.startsWith('@vplatform/plugin-') || /(\.\.\/)+plugin-[a-z0-9-]+/.test(spec)) {
            errors.push(
              `${manifest.web.entry}: forbidden cross-plugin import '${spec}' (communicate exclusively via @vplatform/contracts services/events)`,
            );
          }
          if (spec.startsWith('.')) {
            const resolvedRel = path.resolve(entryDir, spec);
            if (!isContained(canonicalRoot, resolvedRel)) {
              errors.push(`${manifest.web.entry}: relative import '${spec}' escapes plugin root`);
            }
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    manifest,
  };
}
