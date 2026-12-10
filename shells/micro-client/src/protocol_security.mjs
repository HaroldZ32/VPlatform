/**
 * Zero-port custom `app://` protocol resolver with strict canonical path containment.
 *
 * Supported authorities:
 * - `app://workbench/<relpath>` -> read-only files under `workbenchRoot`
 * - `app://plugins/<plugin-id>/<relpath>` -> read-only files under the discovered root of `<plugin-id>`
 *
 * Rejects:
 * - Any `..`, `%2e%2e`, null bytes, or absolute path injection
 * - Unknown plugin IDs
 * - Symlinks escaping outside their canonical root directory
 */

import fs from 'node:fs';
import path from 'node:path';

const MIME_BY_EXT = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.wasm', 'application/wasm'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.map', 'application/json; charset=utf-8'],
]);

export function guessMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT.get(ext) ?? 'application/octet-stream';
}

function isContained(canonicalRoot, canonicalTarget) {
  if (canonicalTarget === canonicalRoot) return true;
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
  return canonicalTarget.startsWith(prefix);
}

/**
 * Resolves an `app://` request URL to a verified canonical file path and MIME type,
 * or throws an Error with `.statusCode` (400 / 403 / 404).
 */
export function resolveAppProtocolPath(rawUrl, { workbenchRoot, pluginRoots }) {
  // Reject dot-segment traversal BEFORE WHATWG URL normalization collapses `/a/../b` across plugin boundaries.
  const preQuery = String(rawUrl).split(/[?#]/, 1)[0];
  if (/(^|[\\/])\.\.([\\/]|$)/i.test(preQuery) || /%2e%2e/i.test(preQuery)) {
    throw Object.assign(new Error('Path traversal sequence forbidden in app:// URL'), {
      statusCode: 403,
    });
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw Object.assign(new Error(`Malformed app:// URL: ${rawUrl}`), { statusCode: 400 });
  }
  if (parsed.protocol !== 'app:') {
    throw Object.assign(new Error(`Unsupported protocol: ${parsed.protocol}`), { statusCode: 400 });
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw Object.assign(new Error('Invalid percent-encoding in URL path'), { statusCode: 400 });
  }
  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    throw Object.assign(new Error('Forbidden control character in URL path'), { statusCode: 403 });
  }

  const rawSegments = decodedPath.split('/').filter((s) => s.length > 0);
  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..') {
      throw Object.assign(new Error(`Path traversal segment '${seg}' forbidden`), {
        statusCode: 403,
      });
    }
  }

  let rootDir;
  let relSegments;

  if (parsed.hostname === 'workbench') {
    rootDir = workbenchRoot;
    relSegments = rawSegments.length === 0 ? ['index.html'] : rawSegments;
  } else if (parsed.hostname === 'plugins') {
    const [pluginId, ...rest] = rawSegments;
    if (!pluginId || rest.length === 0) {
      throw Object.assign(new Error('Plugin URL must be app://plugins/<plugin-id>/<path>'), {
        statusCode: 400,
      });
    }
    const foundRoot = pluginRoots.get(pluginId);
    if (!foundRoot) {
      throw Object.assign(new Error(`Unknown plugin id '${pluginId}'`), { statusCode: 404 });
    }
    rootDir = foundRoot;
    relSegments = rest;
  } else {
    throw Object.assign(new Error(`Unknown app:// host '${parsed.hostname}'`), { statusCode: 404 });
  }

  const canonicalRoot = fs.realpathSync(rootDir);
  const candidate = path.resolve(canonicalRoot, ...relSegments);
  if (!isContained(canonicalRoot, candidate)) {
    throw Object.assign(new Error('Resolved path escapes root boundary'), { statusCode: 403 });
  }

  if (!fs.existsSync(candidate)) {
    throw Object.assign(new Error(`Asset not found: ${rawUrl}`), { statusCode: 404 });
  }
  const canonicalTarget = fs.realpathSync(candidate);
  if (!isContained(canonicalRoot, canonicalTarget)) {
    throw Object.assign(new Error('Symlink target escapes root boundary'), { statusCode: 403 });
  }

  const stat = fs.statSync(canonicalTarget);
  if (!stat.isFile()) {
    throw Object.assign(new Error('Requested app:// resource is not a file'), { statusCode: 403 });
  }

  return {
    filePath: canonicalTarget,
    mimeType: guessMimeType(canonicalTarget),
  };
}
