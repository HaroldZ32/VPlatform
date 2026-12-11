#!/usr/bin/env node
/**
 * VPlatform Standalone External Plugin SDK CLI (`create-vp-plugin` / `vp-plugin`).
 *
 * Subcommands:
 *   init <plugin-id> [--dir <outDir>] [--name <displayName>] [--sdk-path <path>]
 *                    [--with-daemon] [--with-lsp] [--with-sourcemap] [--with-waveform] [--with-task]
 *   validate <plugin-dir> [--host-version <ver>] [--allow-unbuilt]
 *   pack <plugin-dir> [--out <file.vpext>] [--format tar.zst|tar.gz] [--host-version <ver>]
 *   unpack <archive.vpext> --dest <plugins-dir> [--overwrite] [--host-version <ver>]
 */

import path from 'node:path';
import {
  packVpext,
  scaffoldPlugin,
  SDK_HOST_VERSION,
  unpackVpext,
  validatePluginDir,
} from '../dist/index.js';

function printHelp() {
  console.log(`VPlatform External Plugin SDK CLI (create-vp-plugin)

Usage:
  create-vp-plugin --version
  create-vp-plugin init <plugin-id> [options]
  create-vp-plugin validate <plugin-dir> [--host-version <ver>] [--allow-unbuilt]
  create-vp-plugin pack <plugin-dir> [--out <file.vpext>] [--format tar.zst|tar.gz] [--host-version <ver>]
  create-vp-plugin unpack <archive.vpext> --dest <plugins-dir> [--overwrite] [--host-version <ver>]

The host version defaults to the SDK version (${SDK_HOST_VERSION}).

Init Options:
  --dir <path>         Target directory (default: ./<plugin-id>)
  --name <title>       Human-readable plugin display name
  --description <text> Plugin description
  --sdk-path <path>    Local path to extracted vplatform-sdk-<ver> for offline TS types
  --with-daemon        Include [[daemons]] template (PlatformBundledEnv Unix socket)
  --with-lsp           Include lsp service injection
  --with-sourcemap     Include ctx.sourcemap upstream provider boilerplate
  --with-waveform      Include ctx.waveform failure-trace command boilerplate
  --with-task          Include HostCleanEnv ctx.task command boilerplate
  --overwrite          Allow scaffolding into a non-empty directory
`);
}

const BOOLEAN_FLAGS = new Set([
  'with-daemon',
  'with-lsp',
  'with-sourcemap',
  'with-waveform',
  'with-task',
  'overwrite',
  'allow-unbuilt',
]);

function parseFlags(args) {
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok.startsWith('--')) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx !== -1) {
        flags.set(tok.slice(2, eqIdx), tok.slice(eqIdx + 1));
        continue;
      }
      const key = tok.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags.set(key, true);
        continue;
      }
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`flag '--${key}' requires a value`);
      }
      flags.set(key, next);
      i += 1;
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--version') {
    console.log(SDK_HOST_VERSION);
    return;
  }
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }

  const [cmd, ...rest] = argv;

  try {
    const { positional, flags } = parseFlags(rest);
    if (cmd === 'init') {
      const id = positional[0];
      if (!id) {
        console.error('error: init requires <plugin-id>');
        process.exit(2);
      }
      const outDir = typeof flags.get('dir') === 'string' ? flags.get('dir') : path.resolve(id);
      const res = scaffoldPlugin({
        id,
        outDir,
        name: typeof flags.get('name') === 'string' ? flags.get('name') : undefined,
        description:
          typeof flags.get('description') === 'string' ? flags.get('description') : undefined,
        sdkPath: typeof flags.get('sdk-path') === 'string' ? flags.get('sdk-path') : undefined,
        withDaemon: Boolean(flags.get('with-daemon')),
        withLsp: Boolean(flags.get('with-lsp')),
        withSourceMap: Boolean(flags.get('with-sourcemap')),
        withWaveform: Boolean(flags.get('with-waveform')),
        withTask: Boolean(flags.get('with-task')),
        overwrite: Boolean(flags.get('overwrite')),
      });
      console.log(`Scaffolded external plugin '${res.pluginId}' at ${res.pluginDir} (${res.files.length} files)`);
      return;
    }

    if (cmd === 'validate') {
      const dir = positional[0] ?? '.';
      const hostVersion =
        typeof flags.get('host-version') === 'string' ? flags.get('host-version') : undefined;
      const res = validatePluginDir(path.resolve(dir), {
        hostVersion,
        requireBuiltWeb: !Boolean(flags.get('allow-unbuilt')),
      });
      for (const w of res.warnings) {
        console.warn(`warning: ${w}`);
      }
      if (!res.ok) {
        console.error(`Validation FAILED (${res.errors.length} error(s)):`);
        for (const e of res.errors) {
          console.error(`  - ${e}`);
        }
        process.exit(1);
      }
      console.log(
        `Validation PASSED: ${res.manifest?.plugin.id}@${res.manifest?.plugin.version} (vplatform ${res.manifest?.engines.vplatform})`,
      );
      return;
    }

    if (cmd === 'pack') {
      const dir = positional[0] ?? '.';
      const formatFlag = flags.get('format');
      const format =
        formatFlag === 'tar.zst' || formatFlag === 'tar.gz' ? formatFlag : undefined;
      const res = packVpext(path.resolve(dir), {
        outFile: typeof flags.get('out') === 'string' ? flags.get('out') : undefined,
        format,
        hostVersion:
          typeof flags.get('host-version') === 'string' ? flags.get('host-version') : undefined,
      });
      console.log(`Packed ${res.pluginId}@${res.version} (${res.format}, ${res.sizeBytes} bytes)`);
      console.log(`  archive: ${res.archivePath}`);
      console.log(`  sha256:  ${res.sha256}`);
      return;
    }

    if (cmd === 'unpack') {
      const archive = positional[0];
      const dest = flags.get('dest');
      if (!archive || typeof dest !== 'string') {
        console.error('error: unpack requires <archive.vpext> --dest <plugins-dir>');
        process.exit(2);
      }
      const res = unpackVpext(path.resolve(archive), {
        destDir: path.resolve(dest),
        overwrite: Boolean(flags.get('overwrite')),
        hostVersion:
          typeof flags.get('host-version') === 'string' ? flags.get('host-version') : undefined,
      });
      console.log(
        `Unpacked ${res.pluginId}@${res.manifest.plugin.version} (${res.format}) -> ${res.installedDir}`,
      );
      return;
    }

    console.error(`error: unknown subcommand '${cmd}'`);
    printHelp();
    process.exit(2);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

main();
