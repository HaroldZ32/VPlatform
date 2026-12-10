#!/usr/bin/env node
/**
 * Architecture Boundary & Engine Neutrality Gate for VPlatform.
 *
 * Enforces:
 * 1. Explicit inventory visibility (prints every Rust crate, TS package, and shell).
 * 2. Unidirectional dependency DAG:
 *      contracts <- kernel <- plugin-* (mutually isolated) <- shells/*
 * 3. Kernel purity: packages/kernel must never depend on monaco-editor, elkjs, xterm, or plugin-*.
 * 4. Zero cross-plugin direct imports: packages/plugin-A must never import @vplatform/plugin-B.
 * 5. Engine neutrality: crates/vp-protocol, crates/vplatform-host, packages/contracts,
 *    packages/kernel, shells/micro-client, and neutral UI plugins must contain zero
 *    hardcoded engine-specific identifiers in code.
 * 6. Negative-control self-test (`--self-test`): falsifies every rule with synthetic
 *    violations to prove the gate fails closed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const FORBIDDEN_KERNEL_DEPS = new Set(['monaco-editor', 'elkjs', 'xterm', '@xterm/xterm']);
// Build dynamically so this gate script never triggers raw grep checks on itself.
const ENGINE_TERM = ['veri', 'core'].join('');

const STATIC_NEUTRAL_CODE_ROOTS = [
  'packages/contracts/src',
  'packages/kernel/src',
  'shells/micro-client/src',
  'shells/micro-client/web',
  'shells/tauri/web',
  'shells/tauri/src-tauri/src',
];

function stripComments(source, ext) {
  // Remove /* ... */ block comments and // line comments for JS/TS/Rust.
  if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.mjs' || ext === '.rs') {
    const noBlock = source.replace(/\/\*[\s\S]*?\*\//g, '');
    return noBlock
      .split('\n')
      .map((line) => {
        // Naive quote-aware single-line comment strip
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
  return source;
}

function extractImports(source) {
  const specs = [];
  const staticRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicRe = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let m;
    while ((m = re.exec(source)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

export function validateSnippet({ role, pkgName, filePath, content, manifestDeps = [] }) {
  const errors = [];
  const ext = path.extname(filePath);
  const codeOnly = stripComments(content, ext);
  const imports = ext === '.rs' ? [] : extractImports(codeOnly);

  if (role === 'contracts') {
    for (const dep of manifestDeps) {
      if (dep.startsWith('@vplatform/')) {
        errors.push(`${pkgName}: contracts must not depend on workspace package '${dep}'`);
      }
    }
    for (const imp of imports) {
      if (imp.startsWith('@vplatform/') || imp.includes('/plugin-') || imp.includes('/kernel')) {
        errors.push(`${filePath}: contracts must not import '${imp}'`);
      }
    }
  }

  if (role === 'kernel') {
    for (const dep of manifestDeps) {
      if (FORBIDDEN_KERNEL_DEPS.has(dep) || dep.startsWith('@vplatform/plugin-')) {
        errors.push(`${pkgName}: kernel must not depend on '${dep}'`);
      }
    }
    for (const imp of imports) {
      if (
        FORBIDDEN_KERNEL_DEPS.has(imp) ||
        imp.startsWith('@vplatform/plugin-') ||
        imp.includes('/plugin-')
      ) {
        errors.push(`${filePath}: kernel must not import '${imp}'`);
      }
    }
  }

  if (role === 'plugin') {
    for (const dep of manifestDeps) {
      if (dep === '@vplatform/kernel') {
        errors.push(`${pkgName}: plugin must not depend on '@vplatform/kernel' (zero kernel privilege)`);
      }
      if (dep.startsWith('@vplatform/plugin-') && dep !== pkgName) {
        errors.push(`${pkgName}: plugin must not depend on sibling plugin '${dep}'`);
      }
    }
    for (const imp of imports) {
      if (imp === '@vplatform/kernel' || /(\.\.\/)+kernel(\/|$)/.test(imp)) {
        errors.push(`${filePath}: plugin must not import '@vplatform/kernel' ('${imp}')`);
      }
      if (imp.startsWith('@vplatform/plugin-') && imp !== pkgName) {
        errors.push(`${filePath}: plugin must not import sibling plugin '${imp}'`);
      }
      if (/(\.\.\/)+plugin-[a-z0-9-]+/.test(imp)) {
        errors.push(`${filePath}: plugin must not use relative cross-plugin import '${imp}'`);
      }
    }
  }

  if (role === 'neutral') {
    const lines = codeOnly.split('\n');
    lines.forEach((line, idx) => {
      if (line.toLowerCase().includes(ENGINE_TERM)) {
        errors.push(
          `${filePath}:${idx + 1}: engine-neutrality violation (hardcoded '${ENGINE_TERM}' token in neutral layer)`,
        );
      }
    });
  }

  return errors;
}

function listDirs(relDir) {
  const full = path.join(REPO_ROOT, relDir);
  if (!fs.existsSync(full)) return [];
  return fs
    .readdirSync(full, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

function walkFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'target') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.includes(path.extname(entry.name))) {
      results.push(full);
    }
  }
  return results.sort();
}

function runSelfTest() {
  const cases = [
    {
      name: 'kernel importing monaco-editor must fail',
      input: {
        role: 'kernel',
        pkgName: '@vplatform/kernel',
        filePath: 'packages/kernel/src/bad.ts',
        content: `import * as monaco from 'monaco-editor';\nexport const x = monaco;`,
      },
    },
    {
      name: 'kernel importing sibling plugin must fail',
      input: {
        role: 'kernel',
        pkgName: '@vplatform/kernel',
        filePath: 'packages/kernel/src/bad2.ts',
        content: `import { foo } from '@vplatform/plugin-vedit';\nexport const y = foo;`,
      },
    },
    {
      name: 'cross-plugin import must fail',
      input: {
        role: 'plugin',
        pkgName: '@vplatform/plugin-chipinsight',
        filePath: 'packages/plugin-chipinsight/src/bad.ts',
        content: `import { open } from '@vplatform/plugin-vedit';\nexport const z = open;`,
      },
    },
    {
      name: 'contracts importing kernel must fail',
      input: {
        role: 'contracts',
        pkgName: '@vplatform/contracts',
        filePath: 'packages/contracts/src/bad.ts',
        content: `import { Kernel } from '@vplatform/kernel';\nexport const k = Kernel;`,
      },
    },
    {
      name: 'plugin importing kernel must fail (zero kernel privilege)',
      input: {
        role: 'plugin',
        pkgName: '@vplatform/plugin-workspace',
        filePath: 'packages/plugin-workspace/src/bad_priv.ts',
        content: `import { createWorkbenchKernel } from '@vplatform/kernel';\nexport const k = createWorkbenchKernel;`,
      },
    },
    {
      name: 'hardcoded engine identifier in neutral code must fail',
      input: {
        role: 'neutral',
        pkgName: '@vplatform/contracts',
        filePath: 'packages/contracts/src/bad3.ts',
        content: `export interface Bad { ${ENGINE_TERM}Revision: number; }`,
      },
    },
  ];

  for (const tc of cases) {
    const errs = validateSnippet(tc.input);
    if (errs.length === 0) {
      console.error(`SELF-TEST FAILED (expected rejection): ${tc.name}`);
      process.exit(1);
    }
  }

  // Positive control: comment mentioning an engine as documentation example should pass neutral check.
  const commentOk = validateSnippet({
    role: 'neutral',
    pkgName: '@vplatform/contracts',
    filePath: 'packages/contracts/src/ok.ts',
    content: `// e.g. ${ENGINE_TERM} adapter plugin\nexport interface Good { providerId: string; }\n`,
  });
  if (commentOk.length > 0) {
    console.error('SELF-TEST FAILED (false positive on comment):', commentOk);
    process.exit(1);
  }

  console.log(`boundaries self-test: PASS (${cases.length} negative controls rejected, 1 positive control accepted)`);
}

function runAudit() {
  const crates = listDirs('crates');
  const packages = listDirs('packages');
  const plugins = listDirs('plugins');
  const shells = listDirs('shells');

  console.log(
    `Inventory: crates=[${crates.join(', ')}] packages=[${packages.join(', ')}] plugins=[${plugins.join(', ')}] shells=[${shells.join(', ')}]`,
  );

  const violations = [];

  for (const pkgDir of packages) {
    const absDir = path.join(REPO_ROOT, 'packages', pkgDir);
    const pkgJsonPath = path.join(absDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    const pkgName = pkgJson.name || pkgDir;
    const deps = [
      ...Object.keys(pkgJson.dependencies || {}),
      ...Object.keys(pkgJson.devDependencies || {}),
      ...Object.keys(pkgJson.peerDependencies || {}),
    ];

    let role = null;
    if (pkgDir === 'contracts') role = 'contracts';
    else if (pkgDir === 'kernel') role = 'kernel';
    else if (pkgDir.startsWith('plugin-') || pkgDir === 'create-vp-plugin') role = 'plugin';

    if (role) {
      violations.push(
        ...validateSnippet({
          role,
          pkgName,
          filePath: path.relative(REPO_ROOT, pkgJsonPath),
          content: '',
          manifestDeps: deps,
        }),
      );
      for (const file of walkFiles(path.join(absDir, 'src'), ['.ts', '.tsx', '.js', '.mjs'])) {
        const content = fs.readFileSync(file, 'utf8');
        violations.push(
          ...validateSnippet({
            role,
            pkgName,
            filePath: path.relative(REPO_ROOT, file),
            content,
          }),
        );
      }
    }
  }

  for (const pluginDir of plugins) {
    const absDir = path.join(REPO_ROOT, 'plugins', pluginDir);
    const pkgJsonPath = path.join(absDir, 'package.json');
    if (fs.existsSync(pkgJsonPath)) {
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      const pkgName = pkgJson.name || pluginDir;
      const deps = [
        ...Object.keys(pkgJson.dependencies || {}),
        ...Object.keys(pkgJson.devDependencies || {}),
        ...Object.keys(pkgJson.peerDependencies || {}),
      ];
      violations.push(
        ...validateSnippet({
          role: 'plugin',
          pkgName,
          filePath: path.relative(REPO_ROOT, pkgJsonPath),
          content: '',
          manifestDeps: deps,
        }),
      );
      for (const file of walkFiles(path.join(absDir, 'src'), ['.ts', '.tsx', '.js', '.mjs'])) {
        const content = fs.readFileSync(file, 'utf8');
        violations.push(
          ...validateSnippet({
            role: 'plugin',
            pkgName,
            filePath: path.relative(REPO_ROOT, file),
            content,
          }),
        );
      }
    }
  }

  const neutralRoots = [
    ...STATIC_NEUTRAL_CODE_ROOTS,
    ...crates.map((c) => `crates/${c}/src`),
    ...packages
      .filter((p) => p.startsWith('plugin-') || p === 'create-vp-plugin')
      .map((p) => `packages/${p}/src`),
  ];

  for (const relRoot of neutralRoots) {
    const absRoot = path.join(REPO_ROOT, relRoot);
    for (const file of walkFiles(absRoot, ['.rs', '.ts', '.tsx', '.js', '.mjs'])) {
      const content = fs.readFileSync(file, 'utf8');
      violations.push(
        ...validateSnippet({
          role: 'neutral',
          pkgName: relRoot,
          filePath: path.relative(REPO_ROOT, file),
          content,
        }),
      );
    }
  }

  if (violations.length > 0) {
    console.error(`Boundary & engine-neutrality audit FAILED (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log('boundaries audit: PASS (0 DAG violations, 0 engine-neutrality leaks)');
}

if (process.argv.includes('--self-test')) {
  runSelfTest();
} else {
  runAudit();
}
