#!/usr/bin/env node
/**
 * Bundles the Micro-Client renderer workbench (`dist/web/`) and singleton vendor ESM
 * modules (`vendor/cordis.mjs`, `vendor/contracts.mjs`) mapped via `<script type="importmap">`,
 * so out-of-tree plugins loaded via `app://plugins/<id>/web/index.mjs` share the exact same
 * `cordis` Context & Service singleton instance.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SHELL_ROOT = path.resolve(__dirname, '..');
const OUT_WEB = path.join(SHELL_ROOT, 'dist', 'web');
const OUT_VENDOR = path.join(OUT_WEB, 'vendor');

fs.rmSync(OUT_WEB, { recursive: true, force: true });
fs.mkdirSync(OUT_VENDOR, { recursive: true });

// 1. Build singleton vendor ESM modules referenced by importmap.
await esbuild.build({
  entryPoints: ['cordis'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: path.join(OUT_VENDOR, 'cordis.mjs'),
});

await esbuild.build({
  entryPoints: [path.resolve(SHELL_ROOT, '../../packages/contracts/dist/index.js')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  external: ['cordis'],
  outfile: path.join(OUT_VENDOR, 'contracts.mjs'),
});

// 2. Build workbench bootstrap referencing singleton 'cordis' and '@vplatform/contracts'.
await esbuild.build({
  entryPoints: [path.join(SHELL_ROOT, 'web', 'bootstrap.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  external: ['cordis', '@vplatform/contracts'],
  outfile: path.join(OUT_WEB, 'bootstrap.mjs'),
});

// 3. Copy static HTML, styles, and dockview CSS.
fs.copyFileSync(path.join(SHELL_ROOT, 'web', 'index.html'), path.join(OUT_WEB, 'index.html'));
fs.copyFileSync(path.join(SHELL_ROOT, 'web', 'styles.css'), path.join(OUT_WEB, 'styles.css'));

const dockviewCssCandidates = [
  path.resolve(SHELL_ROOT, 'node_modules/dockview-core/dist/styles/dockview.css'),
  path.resolve(SHELL_ROOT, '../../node_modules/dockview-core/dist/styles/dockview.css'),
];
const dockviewCss = dockviewCssCandidates.find((p) => fs.existsSync(p));
if (!dockviewCss) {
  throw new Error('Could not locate dockview-core/dist/styles/dockview.css');
}
fs.copyFileSync(dockviewCss, path.join(OUT_WEB, 'dockview.css'));

console.log(`micro-client web bundle built -> ${OUT_WEB}`);
