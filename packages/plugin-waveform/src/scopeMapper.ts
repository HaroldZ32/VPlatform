/**
 * Segment-safe bidirectional RTL <-> Waveform hierarchy prefix mapper (`ScopePrefixMapper`).
 *
 * Mirrors `crates/vp-wave/src/types.rs` (`ScopePrefixMap`) so RTL canonical paths
 * (e.g. `soc_top.u_alu.y[7:0]`) and testbench waveform paths (e.g. `tb_top.dut.u_alu.y[7:0]`)
 * translate cleanly without colliding on partial prefix names like `soc_top_2`.
 */

export interface ScopePrefixConfig {
  readonly rtlPrefix: string;
  readonly wavePrefix: string;
}

function trimDots(s: string): string {
  return s.replace(/^\.+|\.+$/g, '');
}

function remapPrefix(path: string, fromPrefix: string, toPrefix: string): string {
  const from = trimDots(fromPrefix);
  const to = trimDots(toPrefix);
  if (!from) {
    return to ? `${to}.${path}` : path;
  }
  if (path === from) {
    return to;
  }
  if (path.startsWith(from)) {
    const rest = path.slice(from.length);
    if (rest.startsWith('.') || rest.startsWith('[')) {
      if (!to) {
        return rest.replace(/^\.+/, '');
      }
      return `${to}${rest}`;
    }
  }
  return path;
}

export function stripBitSlice(hierPath: string): string {
  const trimmed = hierPath.trim();
  const idx = trimmed.lastIndexOf('[');
  if (idx > 0 && trimmed.endsWith(']')) {
    return trimmed.slice(0, idx);
  }
  return trimmed;
}

export function leafSignalName(hierPath: string): string {
  const base = stripBitSlice(hierPath);
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1) : base;
}

export class ScopePrefixMapper {
  private config: ScopePrefixConfig | undefined;

  constructor(config?: ScopePrefixConfig) {
    this.config = config;
  }

  setConfig(config?: ScopePrefixConfig): void {
    this.config = config;
  }

  getConfig(): ScopePrefixConfig | undefined {
    return this.config;
  }

  rtlToWave(rtlPath: string): string {
    if (!this.config) return rtlPath;
    return remapPrefix(rtlPath, this.config.rtlPrefix, this.config.wavePrefix);
  }

  waveToRtl(wavePath: string): string {
    if (!this.config) return wavePath;
    return remapPrefix(wavePath, this.config.wavePrefix, this.config.rtlPrefix);
  }

  toHostPayload(): { rtl_prefix: string; wave_prefix: string } | undefined {
    if (!this.config) return undefined;
    return {
      rtl_prefix: this.config.rtlPrefix,
      wave_prefix: this.config.wavePrefix,
    };
  }
}
