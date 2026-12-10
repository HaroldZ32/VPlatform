/**
 * On-demand 0 FPS idle Canvas2D waveform renderer consuming decoded `VPW1` LOD frames.
 *
 * Strictly never schedules an idle `requestAnimationFrame` loop so VNC bandwidth stays 0 B/s
 * whenever the user is not actively zooming, panning, or dragging the cursor.
 */

import { LodBucketKind, type DecodedLodFrame } from './lodDecoder.js';

export interface WaveTrackDisplayMeta {
  readonly id: string;
  readonly label: string;
  readonly rtlPath: string;
  readonly color?: string;
  readonly cursorValue?: string;
}

export interface WaveCanvasOptions {
  readonly vncCrisp?: boolean;
  readonly scheduleFrame?: (cb: () => void) => () => void;
}

export function formatTimePs(timePs: bigint): string {
  if (timePs >= 1_000_000n) {
    const whole = timePs / 1_000_000n;
    const frac = (timePs % 1_000_000n) / 1_000n;
    return frac === 0n ? `${whole}us` : `${whole}.${frac.toString().padStart(3, '0')}us`;
  }
  if (timePs >= 1_000n) {
    const whole = timePs / 1_000n;
    const frac = timePs % 1_000n;
    return frac === 0n ? `${whole}ns` : `${whole}.${frac.toString().padStart(3, '0')}ns`;
  }
  return `${timePs}ps`;
}

const ROW_HEIGHT = 28;
const RULER_HEIGHT = 22;
const LABEL_COL_WIDTH = 170;

export class WaveCanvasController {
  private canvas: HTMLCanvasElement | undefined;
  private width = 800;
  private height = 320;
  private vncCrisp: boolean;
  private frame: DecodedLodFrame | undefined;
  private tracksMeta: ReadonlyArray<WaveTrackDisplayMeta> = [];
  private cursorTimePs = 0n;
  private paintPending = false;
  private cancelScheduled: (() => void) | undefined;
  private paintCount = 0;
  private readonly scheduleFrame: (cb: () => void) => () => void;

  constructor(opts: WaveCanvasOptions = {}) {
    this.vncCrisp = opts.vncCrisp ?? true;
    this.scheduleFrame =
      opts.scheduleFrame ??
      ((cb) => {
        if (typeof globalThis.requestAnimationFrame === 'function') {
          const id = globalThis.requestAnimationFrame(() => cb());
          return () => globalThis.cancelAnimationFrame(id);
        }
        const timer = setTimeout(cb, 0);
        return () => clearTimeout(timer);
      });
  }

  attach(canvas: HTMLCanvasElement): void {
    this.canvas = canvas;
    this.requestPaint();
  }

  detach(): void {
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = undefined;
    }
    this.paintPending = false;
    this.canvas = undefined;
  }

  resize(width: number, height: number): void {
    const nextW = Math.max(240, Math.floor(width));
    const nextH = Math.max(120, Math.floor(height));
    if (nextW === this.width && nextH === this.height) return;
    this.width = nextW;
    this.height = nextH;
    this.requestPaint();
  }

  setVncCrispMode(enabled: boolean): void {
    if (this.vncCrisp === enabled) return;
    this.vncCrisp = enabled;
    this.requestPaint();
  }

  setFrame(
    frame: DecodedLodFrame | undefined,
    tracksMeta: ReadonlyArray<WaveTrackDisplayMeta>,
    cursorTimePs: bigint,
  ): void {
    this.frame = frame;
    this.tracksMeta = tracksMeta;
    this.cursorTimePs = cursorTimePs;
    this.requestPaint();
  }

  setCursor(cursorTimePs: bigint, tracksMeta?: ReadonlyArray<WaveTrackDisplayMeta>): void {
    this.cursorTimePs = cursorTimePs;
    if (tracksMeta) {
      this.tracksMeta = tracksMeta;
    }
    this.requestPaint();
  }

  getPaintCount(): number {
    return this.paintCount;
  }

  getWidth(): number {
    return this.width;
  }

  getPlotWidth(): number {
    return Math.max(64, this.width - LABEL_COL_WIDTH - 12);
  }

  pixelToTimePs(canvasX: number): bigint | undefined {
    if (!this.frame) return undefined;
    const plotW = this.getPlotWidth();
    const relX = Math.max(0, Math.min(plotW, canvasX - LABEL_COL_WIDTH));
    const span = this.frame.endTimePs - this.frame.startTimePs;
    if (span <= 0n) return this.frame.startTimePs;
    return this.frame.startTimePs + (span * BigInt(Math.round(relX))) / BigInt(plotW);
  }

  timePsToPixel(timePs: bigint): number {
    if (!this.frame) return LABEL_COL_WIDTH;
    const plotW = this.getPlotWidth();
    const span = this.frame.endTimePs - this.frame.startTimePs;
    if (span <= 0n) return LABEL_COL_WIDTH;
    const clamped =
      timePs < this.frame.startTimePs
        ? this.frame.startTimePs
        : timePs > this.frame.endTimePs
          ? this.frame.endTimePs
          : timePs;
    const ratio = Number(((clamped - this.frame.startTimePs) * 10_000n) / span) / 10_000;
    return LABEL_COL_WIDTH + Math.round(ratio * plotW);
  }

  requestPaint(): void {
    if (this.paintPending) return;
    this.paintPending = true;
    this.cancelScheduled = this.scheduleFrame(() => {
      this.paintPending = false;
      this.cancelScheduled = undefined;
      this.paintNow();
    });
  }

  paintNow(): void {
    this.paintCount += 1;
    if (!this.canvas) return;
    const ctx = this.canvas.getContext?.('2d');
    if (!ctx) return;

    const dpr = this.vncCrisp
      ? 1
      : Math.min(2, typeof globalThis.devicePixelRatio === 'number' ? globalThis.devicePixelRatio : 1);
    const targetW = Math.floor(this.width * dpr);
    const targetH = Math.floor(this.height * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#0f141c';
    ctx.fillRect(0, 0, this.width, this.height);

    // Ruler header
    ctx.fillStyle = '#18202c';
    ctx.fillRect(0, 0, this.width, RULER_HEIGHT);
    ctx.strokeStyle = '#2b3547';
    ctx.beginPath();
    ctx.moveTo(0, RULER_HEIGHT);
    ctx.lineTo(this.width, RULER_HEIGHT);
    ctx.moveTo(LABEL_COL_WIDTH, 0);
    ctx.lineTo(LABEL_COL_WIDTH, this.height);
    ctx.stroke();

    const plotW = this.getPlotWidth();
    ctx.font = '11px monospace';
    ctx.fillStyle = '#9db0c7';
    ctx.fillText(`Cursor: ${formatTimePs(this.cursorTimePs)}`, 8, 15);

    if (this.frame) {
      const ticks = 4;
      const span = this.frame.endTimePs - this.frame.startTimePs;
      for (let i = 0; i <= ticks; i += 1) {
        const tx = LABEL_COL_WIDTH + Math.round((plotW * i) / ticks);
        const tVal = this.frame.startTimePs + (span * BigInt(i)) / BigInt(ticks);
        ctx.fillStyle = '#8b9eb5';
        ctx.fillText(formatTimePs(tVal), tx + 2, 15);
      }

      const buckets = Math.max(1, this.frame.bucketCount);
      const pxPerBucket = plotW / buckets;

      for (let row = 0; row < this.frame.tracks.length; row += 1) {
        const track = this.frame.tracks[row]!;
        const meta = this.tracksMeta[row];
        const yTop = RULER_HEIGHT + row * ROW_HEIGHT;
        const yMid = yTop + Math.floor(ROW_HEIGHT / 2);
        const yHigh = yTop + 6;
        const yLow = yTop + ROW_HEIGHT - 6;

        // Track background + label column
        ctx.fillStyle = row % 2 === 0 ? '#111722' : '#141b27';
        ctx.fillRect(0, yTop, this.width, ROW_HEIGHT);
        ctx.fillStyle = '#d7e2f0';
        const sigName = meta?.label ?? `sig#${track.handleId}`;
        const valText = meta?.cursorValue ? ` = ${meta.cursorValue}` : '';
        ctx.fillText(`${sigName}${valText}`.slice(0, 24), 6, yMid + 4);

        const baseColor = meta?.color ?? '#3fb950';
        let bCursor = 0;
        for (const run of track.runs) {
          const x0 = LABEL_COL_WIDTH + bCursor * pxPerBucket;
          const x1 = LABEL_COL_WIDTH + (bCursor + run.len) * pxPerBucket;
          bCursor += run.len;

          if (run.kind === LodBucketKind.NoData) continue;

          if (run.kind === LodBucketKind.StableX) {
            ctx.fillStyle = 'rgba(248, 81, 73, 0.35)';
            ctx.fillRect(x0, yHigh, Math.max(1, x1 - x0), yLow - yHigh);
            ctx.strokeStyle = '#f85149';
            ctx.strokeRect(x0, yHigh, Math.max(1, x1 - x0), yLow - yHigh);
          } else if (run.kind === LodBucketKind.StableZ) {
            ctx.strokeStyle = '#58a6ff';
            ctx.beginPath();
            ctx.moveTo(x0, yMid);
            ctx.lineTo(x1, yMid);
            ctx.stroke();
          } else if (run.kind === LodBucketKind.MultiToggle) {
            ctx.fillStyle = 'rgba(63, 185, 80, 0.25)';
            ctx.fillRect(x0, yHigh, Math.max(1, x1 - x0), yLow - yHigh);
            ctx.strokeStyle = baseColor;
            ctx.strokeRect(x0, yHigh, Math.max(1, x1 - x0), yLow - yHigh);
          } else if (run.kind === LodBucketKind.MultiToggleWithXZ) {
            ctx.fillStyle = 'rgba(248, 81, 73, 0.55)';
            ctx.fillRect(x0, yHigh, Math.max(1, x1 - x0), yLow - yHigh);
            ctx.strokeStyle = '#ff7b72';
            ctx.strokeRect(x0, yHigh, Math.max(1, x1 - x0), yLow - yHigh);
          } else if (track.bitWidth <= 1) {
            const y = run.kind === LodBucketKind.Stable1 ? yHigh : yLow;
            ctx.strokeStyle = baseColor;
            ctx.beginPath();
            ctx.moveTo(x0, y);
            ctx.lineTo(x1, y);
            ctx.stroke();
          } else {
            ctx.fillStyle = 'rgba(56, 139, 253, 0.16)';
            ctx.fillRect(x0, yHigh, Math.max(1, x1 - x0), yLow - yHigh);
            ctx.strokeStyle = baseColor;
            ctx.strokeRect(x0, yHigh, Math.max(1, x1 - x0), yLow - yHigh);
          }
        }

        // Draw zoomed-in bus value labels
        ctx.fillStyle = '#e6edf3';
        for (const lbl of track.labels) {
          const lx = LABEL_COL_WIDTH + lbl.bucket * pxPerBucket + 4;
          ctx.fillText(lbl.text, lx, yMid + 4);
        }
      }

      // Draw active vertical cursor
      const cx = this.timePsToPixel(this.cursorTimePs);
      ctx.strokeStyle = '#f2cc60';
      ctx.beginPath();
      ctx.moveTo(cx, RULER_HEIGHT);
      ctx.lineTo(cx, this.height);
      ctx.stroke();
    }

    ctx.restore();
  }
}
