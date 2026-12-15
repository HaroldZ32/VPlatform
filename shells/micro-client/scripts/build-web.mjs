#!/usr/bin/env node
/**
 * Bundles the Micro-Client renderer workbench (`dist/web/`) and singleton vendor ESM
 * modules (`vendor/cordis.mjs`, `vendor/contracts.mjs`) mapped via `<script type="importmap">`,
 * so out-of-tree plugins loaded via `app://plugins/<id>/web/index.mjs` share the exact same
 * `cordis` Context & Service singleton instance.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SHELL_ROOT = path.resolve(__dirname, '..');
const OUT_WEB = path.join(SHELL_ROOT, 'dist', 'web');
const OUT_VENDOR = path.join(OUT_WEB, 'vendor');
const OUT_SHELL = path.join(SHELL_ROOT, 'dist', 'shell');

fs.rmSync(OUT_WEB, { recursive: true, force: true });
fs.rmSync(OUT_SHELL, { recursive: true, force: true });
fs.mkdirSync(OUT_VENDOR, { recursive: true });
fs.mkdirSync(OUT_SHELL, { recursive: true });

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
  loader: { '.ttf': 'file' },
  outfile: path.join(OUT_WEB, 'bootstrap.mjs'),
});

// VEdit assets are local to the workbench, including the editor worker and regex engine.
const vedit = path.resolve(SHELL_ROOT, '../../packages/plugin-vedit');
const modules = path.join(vedit, 'node_modules');
await esbuild.build({
  entryPoints: [path.join(modules, 'monaco-editor/esm/vs/editor/editor.worker.js')],
  bundle: true, format: 'iife', platform: 'browser', target: 'es2022',
  outfile: path.join(OUT_WEB, 'editor.worker.js'),
});
fs.cpSync(path.join(vedit, 'syntaxes'), path.join(OUT_WEB, 'syntaxes'), { recursive: true });
fs.copyFileSync(path.join(modules, 'vscode-oniguruma/release/onig.wasm'), path.join(OUT_WEB, 'onig.wasm'));
const notices = ['monaco-editor/LICENSE', 'monaco-editor/ThirdPartyNotices.txt',
  'vscode-textmate/LICENSE.md', 'vscode-oniguruma/LICENSE.txt', 'vscode-oniguruma/NOTICES.txt', 'diff/LICENSE'];
fs.writeFileSync(path.join(OUT_WEB, 'editor-notices.txt'), notices.map(file =>
  file + '\n' + fs.readFileSync(path.join(modules, file), 'utf8')).join('\n\n'));

// 3. Emit static HTML (with exact CSP SHA-256 hash for inline importmap), styles, and dockview CSS.
const rawHtml = fs.readFileSync(path.join(SHELL_ROOT, 'web', 'index.html'), 'utf8');
const importmapMatch = /<script\s+type="importmap">([\s\S]*?)<\/script>/i.exec(rawHtml);
if (!importmapMatch) {
  throw new Error('Could not find <script type="importmap"> in web/index.html');
}
const importmapHash = `sha256-${crypto.createHash('sha256').update(importmapMatch[1], 'utf8').digest('base64')}`;
fs.writeFileSync(
  path.join(OUT_WEB, 'index.html'),
  rawHtml.replace('__IMPORTMAP_SHA256__', importmapHash),
  'utf8',
);
fs.writeFileSync(path.join(OUT_WEB, 'styles.css'), ['styles.css', 'compareTwo.css', 'vedit.css']
  .map(file => fs.readFileSync(path.join(SHELL_ROOT, 'web', file), 'utf8')).join('\n'));

const dockviewCssCandidates = [
  path.resolve(SHELL_ROOT, 'node_modules/dockview-core/dist/styles/dockview.css'),
  path.resolve(SHELL_ROOT, '../../node_modules/dockview-core/dist/styles/dockview.css'),
];
const dockviewCss = dockviewCssCandidates.find((p) => fs.existsSync(p));
if (!dockviewCss) {
  throw new Error('Could not locate dockview-core/dist/styles/dockview.css');
}
fs.copyFileSync(dockviewCss, path.join(OUT_WEB, 'dockview.css'));

// 4. Build self-contained Electron shell main & CJS preload bundles (`dist/shell/`)
//    so standalone portable bundles have zero broken relative workspace imports.
await esbuild.build({
  entryPoints: [path.join(SHELL_ROOT, 'src', 'main.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: ['electron'],
  outfile: path.join(OUT_SHELL, 'main.mjs'),
});

await esbuild.build({
  entryPoints: [path.join(SHELL_ROOT, 'src', 'preload.mjs')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  external: ['electron'],
  outfile: path.join(OUT_SHELL, 'preload.cjs'),
});

fs.writeFileSync(
  path.join(OUT_SHELL, 'package.json'),
  `${JSON.stringify(
    {
      name: 'vplatform-micro-client-shell',
      private: true,
      type: 'module',
      main: './main.mjs',
    },
    null,
    2,
  )}\n`,
  'utf8',
);

console.log(`micro-client web & shell bundles built -> ${OUT_WEB}, ${OUT_SHELL}`);
