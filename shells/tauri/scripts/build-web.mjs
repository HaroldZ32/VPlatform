#!/usr/bin/env node
/**
 * Assembles the Tauri V2 `dist/web/` frontend bundle by reusing `shells/micro-client/dist/web/`
 * and injecting `tauri_entry.mjs` so `TauriChannelTransport` connects and populates
 * `window.vplatformBridge` before the shared Cordis workbench `bootstrap.mjs` executes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TAURI_ROOT = path.resolve(__dirname, '..');
const MICRO_WEB = path.resolve(TAURI_ROOT, '../micro-client/dist/web');
const OUT_WEB = path.join(TAURI_ROOT, 'dist', 'web');

if (!fs.existsSync(path.join(MICRO_WEB, 'index.html'))) {
  throw new Error(
    `Missing micro-client web bundle at ${MICRO_WEB}. Run 'pnpm --filter @vplatform/micro-client build' first.`,
  );
}

fs.rmSync(OUT_WEB, { recursive: true, force: true });
fs.cpSync(MICRO_WEB, OUT_WEB, { recursive: true });

fs.copyFileSync(path.join(TAURI_ROOT, 'web', 'tauri_bridge.mjs'), path.join(OUT_WEB, 'tauri_bridge.mjs'));
fs.copyFileSync(path.join(TAURI_ROOT, 'web', 'tauri_entry.mjs'), path.join(OUT_WEB, 'tauri_entry.mjs'));

const htmlPath = path.join(OUT_WEB, 'index.html');
const originalHtml = fs.readFileSync(htmlPath, 'utf8');
const entry = 'src="./bootstrap.mjs"';
const copiedCsp = /<meta\s+http-equiv="Content-Security-Policy"[^>]*>\s*/i;
if (!originalHtml.includes(entry) || !copiedCsp.test(originalHtml)) {
  throw new Error('Tauri bundle requires the shared bootstrap entry and Electron CSP');
}
// Tauri sets its own CSP, including the inline import map hash.
const updatedHtml = originalHtml.replace(copiedCsp, '').replace(entry, 'src="./tauri_entry.mjs"');
fs.writeFileSync(htmlPath, updatedHtml);

console.log(`tauri-shell web bundle built -> ${OUT_WEB}`);
