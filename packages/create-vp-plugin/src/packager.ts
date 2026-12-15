import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isValidPluginId, validatePluginDir, type ParsedPluginManifest } from './validator.js';

export type ArchiveFormat = 'tar.zst' | 'tar.gz';

export interface PackOptions {
  readonly outFile?: string;
  readonly format?: ArchiveFormat;
  readonly hostVersion?: string;
  readonly sourceDateEpoch?: number;
}

export interface PackResult {
  readonly archivePath: string;
  readonly sha256Path: string;
  readonly sha256: string;
  readonly format: ArchiveFormat;
  readonly pluginId: string;
  readonly version: string;
  readonly sizeBytes: number;
}

export interface UnpackOptions {
  readonly destDir: string;
  readonly overwrite?: boolean;
  readonly hostVersion?: string;
}

export interface UnpackResult {
  readonly installedDir: string;
  readonly pluginId: string;
  readonly manifest: ParsedPluginManifest;
  readonly format: ArchiveFormat;
}

const DISTRIBUTABLE_FILES = ['plugin.toml', 'LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.md'];
const DISTRIBUTABLE_DIRS = ['web', 'bin', 'lib', 'runtime-pack'];

function hasBinary(cmd: string): boolean {
  const res = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
  return res.status === 0;
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function detectArchiveFormat(archivePath: string): ArchiveFormat {
  const fd = fs.openSync(archivePath, 'r');
  try {
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead >= 4 && header[0] === 0x28 && header[1] === 0xb5 && header[2] === 0x2f && header[3] === 0xfd) {
      return 'tar.zst';
    }
    if (bytesRead >= 2 && header[0] === 0x1f && header[1] === 0x8b) {
      return 'tar.gz';
    }
    throw new Error(`Unsupported .vpext archive format (expected zstd or gzip magic bytes): ${archivePath}`);
  } finally {
    fs.closeSync(fd);
  }
}

function copyTreeNoSymlinks(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    const lstat = fs.lstatSync(src);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing to package symlink inside .vpext archive: ${src}`);
    }
    if (lstat.isDirectory()) {
      copyTreeNoSymlinks(src, dst);
    } else if (lstat.isFile()) {
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, lstat.mode & 0o777);
    }
  }
}

function decompressArchiveToTarBuffer(archivePath: string, format: ArchiveFormat): Buffer {
  const cmd = format === 'tar.zst' ? 'zstd' : 'gzip';
  const args = format === 'tar.zst' ? ['-d', '-c', archivePath] : ['-d', '-c', archivePath];
  const res = spawnSync(cmd, args, { maxBuffer: 256 * 1024 * 1024 });
  if (res.error) {
    throw new Error(`Failed to invoke '${cmd}' while reading ${archivePath}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`'${cmd} -d -c' failed (exit=${res.status}): ${res.stderr.toString('utf8').trim()}`);
  }
  return res.stdout;
}

function auditTarEntriesBeforeExtract(tarBytes: Buffer): { pluginId: string } {
  const listRes = spawnSync('tar', ['-tvf', '-'], {
    input: tarBytes,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (listRes.error || listRes.status !== 0) {
    throw new Error(
      `Failed to inspect tar archive entries: ${listRes.error?.message ?? listRes.stderr.toString('utf8').trim()}`,
    );
  }

  const lines = listRes.stdout
    .toString('utf8')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    throw new Error('Refusing to unpack empty .vpext archive');
  }

  let rootPluginId: string | null = null;
  let sawManifest = false;

  for (const line of lines) {
    const fileType = line[0];
    if (fileType !== '-' && fileType !== 'd') {
      throw new Error(
        `Security violation in .vpext archive: forbidden entry type '${fileType}' (symlinks, hardlinks, and special files are disallowed): ${line}`,
      );
    }
    // GNU tar -tv output: mode[acl] owner/group size YYYY-MM-DD HH:MM[:SS] path
    const m =
      /^[-d][rwxstST-]{9}[.+]?\s+\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/.exec(
        line,
      );
    if (!m) {
      throw new Error(`Unable to parse tar listing entry safely: ${line}`);
    }
    const rawPath = m[1] ?? '';
    if (!rawPath || rawPath.includes('\0') || rawPath.startsWith('/') || rawPath.startsWith('-')) {
      throw new Error(`Security violation in .vpext archive: unsafe member path '${rawPath}'`);
    }
    const normalized = rawPath.replace(/^\.\//, '');
    const parts = normalized.split('/').filter((seg) => seg.length > 0);
    const topDir = parts[0];
    if (!topDir) {
      throw new Error(`Security violation in .vpext archive: empty member path '${rawPath}'`);
    }
    for (const part of parts) {
      if (part === '..' || part === '.') {
        throw new Error(`Security violation in .vpext archive: traversal segment in '${rawPath}'`);
      }
    }
    if (!isValidPluginId(topDir)) {
      throw new Error(
        `Invalid .vpext archive root directory '${topDir}': must match plugin ID ^[a-z0-9][a-z0-9-]{1,48}$`,
      );
    }
    if (rootPluginId === null) {
      rootPluginId = topDir;
    } else if (rootPluginId !== topDir) {
      throw new Error(
        `Security violation in .vpext archive: multiple root directories ('${rootPluginId}' and '${topDir}')`,
      );
    }
    if (parts.length === 2 && parts[1] === 'plugin.toml') {
      sawManifest = true;
    }
  }

  if (!rootPluginId || !sawManifest) {
    throw new Error('Invalid .vpext archive: missing <plugin-id>/plugin.toml');
  }
  return { pluginId: rootPluginId };
}

export function packVpext(pluginDir: string, options: PackOptions = {}): PackResult {
  const validation = validatePluginDir(pluginDir, {
    hostVersion: options.hostVersion,
    requireBuiltWeb: true,
    requireMatchingDirName: false,
  });
  if (!validation.ok || !validation.manifest) {
    throw new Error(
      `Cannot pack invalid plugin '${pluginDir}':\n  - ${validation.errors.join('\n  - ')}`,
    );
  }

  const manifest = validation.manifest;
  const pluginId = manifest.plugin.id;
  const version = manifest.plugin.version;
  const format: ArchiveFormat =
    options.format ?? (hasBinary('zstd') ? 'tar.zst' : 'tar.gz');

  const outFile = path.resolve(
    options.outFile ?? path.join(path.dirname(path.resolve(pluginDir)), `${pluginId}-${version}.vpext`),
  );
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  const epoch =
    options.sourceDateEpoch ??
    (process.env.SOURCE_DATE_EPOCH ? Number.parseInt(process.env.SOURCE_DATE_EPOCH, 10) : 1700000000);

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-pack-stage-'));
  try {
    const stagePlugin = path.join(stageRoot, pluginId);
    fs.mkdirSync(stagePlugin, { recursive: true });

    const canonicalSrc = fs.realpathSync(pluginDir);
    for (const file of DISTRIBUTABLE_FILES) {
      const src = path.join(canonicalSrc, file);
      if (fs.existsSync(src) && fs.lstatSync(src).isFile()) {
        fs.copyFileSync(src, path.join(stagePlugin, file));
      }
    }
    for (const dir of DISTRIBUTABLE_DIRS) {
      const src = path.join(canonicalSrc, dir);
      if (fs.existsSync(src) && fs.lstatSync(src).isDirectory()) {
        copyTreeNoSymlinks(src, path.join(stagePlugin, dir));
      }
    }

    const tarRes = spawnSync(
      'tar',
      [
        '--sort=name',
        `--mtime=@${epoch}`,
        '--owner=0',
        '--group=0',
        '--numeric-owner',
        '-cf',
        '-',
        '-C',
        stageRoot,
        pluginId,
      ],
      { maxBuffer: 256 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } },
    );
    if (tarRes.error || tarRes.status !== 0) {
      throw new Error(
        `tar failed while packing ${pluginId}: ${tarRes.error?.message ?? tarRes.stderr.toString('utf8').trim()}`,
      );
    }

    const compCmd = format === 'tar.zst' ? 'zstd' : 'gzip';
    const compArgs = format === 'tar.zst' ? ['-19', '-q', '-c'] : ['-n', '-9', '-c'];
    const compRes = spawnSync(compCmd, compArgs, {
      input: tarRes.stdout,
      maxBuffer: 256 * 1024 * 1024,
    });
    if (compRes.error || compRes.status !== 0) {
      throw new Error(
        `${compCmd} failed while packing ${pluginId}: ${compRes.error?.message ?? compRes.stderr.toString('utf8').trim()}`,
      );
    }

    fs.writeFileSync(outFile, compRes.stdout);
    const digest = sha256File(outFile);
    const sha256Path = `${outFile}.sha256`;
    fs.writeFileSync(sha256Path, `${digest}  ${path.basename(outFile)}\n`, 'utf8');

    return {
      archivePath: outFile,
      sha256Path,
      sha256: digest,
      format,
      pluginId,
      version,
      sizeBytes: fs.statSync(outFile).size,
    };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

export function unpackVpext(archivePath: string, options: UnpackOptions): UnpackResult {
  const absArchive = path.resolve(archivePath);
  if (!fs.existsSync(absArchive) || !fs.statSync(absArchive).isFile()) {
    throw new Error(`Archive not found: ${absArchive}`);
  }

  const format = detectArchiveFormat(absArchive);
  const tarBytes = decompressArchiveToTarBuffer(absArchive, format);
  const { pluginId } = auditTarEntriesBeforeExtract(tarBytes);

  const destDir = path.resolve(options.destDir);
  fs.mkdirSync(destDir, { recursive: true });
  const targetDir = path.join(destDir, pluginId);
  if (fs.existsSync(targetDir) && !options.overwrite) {
    throw new Error(`Destination plugin directory already exists: ${targetDir} (pass --overwrite to replace)`);
  }

  const stageDir = fs.mkdtempSync(path.join(destDir, '.vp-unpack-'));
  try {
    const extractRes = spawnSync('tar', ['-xf', '-', '-C', stageDir, '--no-same-owner'], {
      input: tarBytes,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (extractRes.error || extractRes.status !== 0) {
      throw new Error(
        `tar extraction failed: ${extractRes.error?.message ?? extractRes.stderr.toString('utf8').trim()}`,
      );
    }

    const extractedPluginDir = path.join(stageDir, pluginId);
    const validation = validatePluginDir(extractedPluginDir, {
      hostVersion: options.hostVersion,
      requireBuiltWeb: true,
      requireMatchingDirName: true,
    });
    if (!validation.ok || !validation.manifest) {
      throw new Error(
        `Unpacked plugin '${pluginId}' failed validation:\n  - ${validation.errors.join('\n  - ')}`,
      );
    }

    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    fs.renameSync(extractedPluginDir, targetDir);

    return {
      installedDir: targetDir,
      pluginId,
      manifest: validation.manifest,
      format,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
