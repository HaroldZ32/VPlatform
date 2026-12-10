#!/usr/bin/env node
/**
 * Builds `plugins/vp-plugin-vericore/web/index.mjs` as a standalone ESM plugin module
 * externalizing singleton `'cordis'` and `'@vplatform/contracts'` (resolved via Micro-Client importmap).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(PLUGIN_ROOT, 'web');

fs.mkdirSync(OUT_DIR, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(PLUGIN_ROOT, 'src', 'index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: 'es2022',
  external: ['cordis', '@vplatform/contracts'],
  outfile: path.join(OUT_DIR, 'index.mjs'),
});

console.log(`vp-plugin-vericore web bundle built -> ${path.join(OUT_DIR, 'index.mjs')}`);
