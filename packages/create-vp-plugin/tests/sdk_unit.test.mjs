import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  packVpext,
  parseSemVer,
  parseToml,
  parseVersionReq,
  satisfiesVersionReq,
  scaffoldPlugin,
  unpackVpext,
  validatePluginDir,
  validatePluginManifest,
} from '../dist/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PKG_ROOT, '../..');
const CLI_BIN = path.join(PKG_ROOT, 'bin', 'create-vp-plugin.mjs');

test('parseToml parses tables, [[daemons]], multiline arrays, inline tables, and preserves # in strings', () => {
  const sample = `
schema_version = 1 # top-level comment

[plugin]
id = "vp-ext-sample"
name = "Sample #1 Tool"
version = "0.1.0"
license = "MIT"
kind = "external"

[activation]
events = [
  "onLanguage:python", # inline comment
  "onWorkspaceContains:pytest.ini",
]

[[daemons]]
id = "worker"
command = "bin/worker"
args = ["--socket", "\${VP_SOCKET}"]
multiplexed = true

[contributes]
languages = [
  { id = "python", extensions = [".py", ".pyi"] },
]
`;
  const parsed = parseToml(sample);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.plugin.name, 'Sample #1 Tool');
  assert.deepEqual(parsed.activation.events, [
    'onLanguage:python',
    'onWorkspaceContains:pytest.ini',
  ]);
  assert.equal(parsed.daemons.length, 1);
  assert.equal(parsed.daemons[0].multiplexed, true);
  assert.deepEqual(parsed.contributes.languages[0], {
    id: 'python',
    extensions: ['.py', '.pyi'],
  });
});

test('Rust-compatible SemVer VersionReq matcher enforces comma-separated comparators', () => {
  const host = parseSemVer('0.1.0');
  assert.ok(host);

  const okReq = parseVersionReq('>=0.1.0, <1.0.0');
  assert.equal(okReq.ok, true);
  assert.equal(satisfiesVersionReq(host, okReq.comparators), true);

  const futureReq = parseVersionReq('>=0.2.0');
  assert.equal(futureReq.ok, true);
  assert.equal(satisfiesVersionReq(host, futureReq.comparators), false);

  const badSpaceReq = parseVersionReq('>=0.1.0 <1.0.0');
  assert.equal(badSpaceReq.ok, false);
  assert.match(badSpaceReq.error, /comma-separated/);
});

test('validatePluginDir accepts real bundled plugin and rejects negative controls', () => {
  const realPluginDir = path.join(REPO_ROOT, 'plugins', 'vp-plugin-vericore');
  if (fs.existsSync(path.join(realPluginDir, 'plugin.toml'))) {
    const manifestOnly = validatePluginManifest(
      fs.readFileSync(path.join(realPluginDir, 'plugin.toml'), 'utf8'),
      { hostVersion: '0.1.0' },
    );
    assert.equal(manifestOnly.ok, true, `real manifest errors: ${manifestOnly.errors.join('; ')}`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-sdk-neg-'));
  try {
    // 1. Forbidden @vplatform/kernel import & sibling plugin import in web/index.mjs
    const privDir = path.join(tmp, 'vp-ext-badpriv');
    fs.mkdirSync(path.join(privDir, 'web'), { recursive: true });
    fs.writeFileSync(
      path.join(privDir, 'plugin.toml'),
      `schema_version = 1
[plugin]
id = "vp-ext-badpriv"
name = "Bad Priv"
version = "0.1.0"
license = "MIT"
[engines]
vplatform = ">=0.1.0, <1.0.0"
[web]
entry = "web/index.mjs"
`,
    );
    fs.writeFileSync(path.join(privDir, 'LICENSE'), 'MIT\n');
    fs.writeFileSync(
      path.join(privDir, 'web', 'index.mjs'),
      `import { x } from '@vplatform/kernel';\nimport y from '@vplatform/plugin-vedit';\nexport default () => [x, y];\n`,
    );
    const privRes = validatePluginDir(privDir);
    assert.equal(privRes.ok, false);
    assert.ok(privRes.errors.some((e) => e.includes('@vplatform/kernel')));
    assert.ok(privRes.errors.some((e) => e.includes('@vplatform/plugin-vedit')));

    // 2. Traversal in web.entry & duplicate daemon IDs & missing LICENSE
    const badManifest = validatePluginManifest(`
schema_version = 1
[plugin]
id = "Bad_ID"
name = "Bad"
version = "not-semver"
license = "MIT"
[engines]
vplatform = ">=5.0.0"
[web]
entry = "../escape.mjs"
[[daemons]]
id = "dup"
command = "/abs/forbidden"
[[daemons]]
id = "dup"
command = "bin/ok"
`);
    assert.equal(badManifest.ok, false);
    assert.ok(badManifest.errors.some((e) => e.includes('invalid plugin.id')));
    assert.ok(badManifest.errors.some((e) => e.includes('invalid plugin.version')));
    assert.ok(badManifest.errors.some((e) => e.includes('incompatible with host')));
    assert.ok(badManifest.errors.some((e) => e.includes('unsafe relative path in web.entry')));
    assert.ok(badManifest.errors.some((e) => e.includes("duplicate daemon id 'dup'")));
    assert.ok(badManifest.errors.some((e) => e.includes('daemons[0].command')));

    // 3. Symlink escape inside web/
    const symDir = path.join(tmp, 'vp-ext-sym');
    const secretFile = path.join(tmp, 'outside-secret.txt');
    fs.writeFileSync(secretFile, 'SECRET');
    fs.mkdirSync(path.join(symDir, 'web'), { recursive: true });
    fs.writeFileSync(
      path.join(symDir, 'plugin.toml'),
      `schema_version = 1
[plugin]
id = "vp-ext-sym"
name = "Symlink Escape"
version = "0.1.0"
license = "MIT"
[engines]
vplatform = ">=0.1.0, <1.0.0"
[web]
entry = "web/index.mjs"
`,
    );
    fs.writeFileSync(path.join(symDir, 'LICENSE'), 'MIT\n');
    fs.symlinkSync(secretFile, path.join(symDir, 'web', 'index.mjs'));
    const symRes = validatePluginDir(symDir);
    assert.equal(symRes.ok, false);
    assert.ok(symRes.errors.some((e) => e.includes('symlink escapes plugin root')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Out-of-tree scaffold -> offline build -> validate -> deterministic pack -> unpack lifecycle', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-sdk-e2e-'));
  try {
    const pluginDir = path.join(tmp, 'vp-ext-synth-check');
    const scaffolded = scaffoldPlugin({
      id: 'vp-ext-synth-check',
      outDir: pluginDir,
      name: 'Synth Check',
      withSourceMap: true,
      withTask: true,
      withWaveform: true,
    });
    assert.equal(scaffolded.pluginId, 'vp-ext-synth-check');
    assert.ok(fs.existsSync(path.join(pluginDir, 'plugin.toml')));
    assert.ok(fs.existsSync(path.join(pluginDir, 'LICENSE')));
    assert.ok(fs.existsSync(path.join(pluginDir, 'src', 'index.ts')));

    // Build completely offline in /tmp (no node_modules in pluginDir or parents!)
    const buildOut = execFileSync(process.execPath, ['scripts/build.mjs'], {
      cwd: pluginDir,
      encoding: 'utf8',
    });
    assert.match(buildOut, /Built web\/index\.mjs/);
    assert.ok(fs.existsSync(path.join(pluginDir, 'web', 'index.mjs')));

    // Execute the scaffolded plugin's own unit test suite (clear NODE_TEST_CONTEXT so child node --test runs!).
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;
    const childTestOut = execFileSync(process.execPath, ['--test', 'tests/plugin.test.mjs'], {
      cwd: pluginDir,
      encoding: 'utf8',
      env: cleanEnv,
    });
    assert.match(childTestOut, /pass 1/);

    const val = validatePluginDir(pluginDir, { requireMatchingDirName: true });
    assert.equal(val.ok, true, `validation failed: ${val.errors.join('; ')}`);

    // Deterministic packing across two invocations produces identical SHA-256.
    const out1 = path.join(tmp, 'dist', 'p1.vpext');
    const out2 = path.join(tmp, 'dist', 'p2.vpext');
    const pack1 = packVpext(pluginDir, { outFile: out1, sourceDateEpoch: 1735689600 });
    const pack2 = packVpext(pluginDir, { outFile: out2, sourceDateEpoch: 1735689600 });
    assert.equal(pack1.sha256, pack2.sha256);
    assert.ok(fs.existsSync(pack1.sha256Path));

    // Also test tar.gz format compatibility.
    const outGz = path.join(tmp, 'dist', 'p-gz.vpext');
    const packGz = packVpext(pluginDir, {
      outFile: outGz,
      format: 'tar.gz',
      sourceDateEpoch: 1735689600,
    });
    assert.equal(packGz.format, 'tar.gz');

    // Unpack into a clean shared plugin directory.
    const sharedPluginsDir = path.join(tmp, 'shared-plugins');
    const unpacked = unpackVpext(out1, { destDir: sharedPluginsDir });
    assert.equal(unpacked.pluginId, 'vp-ext-synth-check');
    assert.ok(fs.existsSync(path.join(unpacked.installedDir, 'plugin.toml')));
    assert.ok(fs.existsSync(path.join(unpacked.installedDir, 'web', 'index.mjs')));
    // Source/test files must NOT be leaked into distributable .vpext package.
    assert.equal(fs.existsSync(path.join(unpacked.installedDir, 'src')), false);
    assert.equal(fs.existsSync(path.join(unpacked.installedDir, 'tests')), false);

    // Overwrite guard must fail closed when overwrite=false, succeed when overwrite=true.
    assert.throws(() => unpackVpext(outGz, { destDir: sharedPluginsDir }), /already exists/);
    const unpackedGz = unpackVpext(outGz, { destDir: sharedPluginsDir, overwrite: true });
    assert.equal(unpackedGz.format, 'tar.gz');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unpackVpext rejects crafted traversal and symlink archives BEFORE extraction', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-sdk-sec-'));
  try {
    const destDir = path.join(tmp, 'dest');

    // Malicious symlink archive
    const symStage = path.join(tmp, 'sym-stage');
    fs.mkdirSync(path.join(symStage, 'vp-ext-evil', 'web'), { recursive: true });
    fs.writeFileSync(path.join(symStage, 'vp-ext-evil', 'plugin.toml'), 'schema_version = 1\n');
    fs.symlinkSync('/etc/passwd', path.join(symStage, 'vp-ext-evil', 'web', 'leak.mjs'));
    const symArchive = path.join(tmp, 'evil-symlink.vpext');
    const tarOut = spawnSync('tar', ['-czf', symArchive, '-C', symStage, 'vp-ext-evil']);
    assert.equal(tarOut.status, 0);

    assert.throws(
      () => unpackVpext(symArchive, { destDir }),
      /forbidden entry type 'l'/,
    );
    assert.equal(fs.existsSync(path.join(destDir, 'vp-ext-evil')), false);

    // Malicious traversal archive with literal '../escape.txt' preserved via GNU tar -P
    const travStage = path.join(tmp, 'trav-stage');
    fs.mkdirSync(path.join(travStage, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(travStage, 'escape.txt'), 'boom');
    const travArchive = path.join(tmp, 'evil-trav.vpext');
    const tarTrav = spawnSync('tar', [
      '-Pczf',
      travArchive,
      '-C',
      path.join(travStage, 'inner'),
      '../escape.txt',
    ]);
    assert.equal(tarTrav.status, 0);

    const travDest = path.join(tmp, 'isolated', 'dest');
    assert.throws(
      () => unpackVpext(travArchive, { destDir: travDest }),
      /traversal segment|unsafe member path/,
    );
    assert.equal(fs.existsSync(path.join(tmp, 'isolated', 'escape.txt')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('create-vp-plugin CLI executes init, validate (boolean flag before dir), pack, and unpack', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-sdk-cli-'));
  try {
    const plugDir = path.join(tmp, 'vp-ext-cli-demo');
    execFileSync(
      process.execPath,
      [CLI_BIN, 'init', 'vp-ext-cli-demo', '--dir', plugDir, '--with-task'],
      { encoding: 'utf8' },
    );

    // Verify boolean flag --allow-unbuilt does NOT swallow positional directory argument!
    const valUnbuilt = execFileSync(
      process.execPath,
      [CLI_BIN, 'validate', '--allow-unbuilt', plugDir],
      { encoding: 'utf8' },
    );
    assert.match(valUnbuilt, /Validation PASSED: vp-ext-cli-demo@0\.1\.0/);

    execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: plugDir, encoding: 'utf8' });

    const vpextFile = path.join(tmp, 'vp-ext-cli-demo.vpext');
    const packOut = execFileSync(
      process.execPath,
      [CLI_BIN, 'pack', plugDir, '--out', vpextFile],
      { encoding: 'utf8' },
    );
    assert.match(packOut, /Packed vp-ext-cli-demo@0\.1\.0/);

    const installRoot = path.join(tmp, 'installed');
    const unpackOut = execFileSync(
      process.execPath,
      [CLI_BIN, 'unpack', vpextFile, '--dest', installRoot],
      { encoding: 'utf8' },
    );
    assert.match(unpackOut, /Unpacked vp-ext-cli-demo@0\.1\.0/);
    assert.ok(fs.existsSync(path.join(installRoot, 'vp-ext-cli-demo', 'web', 'index.mjs')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
