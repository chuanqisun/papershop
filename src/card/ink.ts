/*
 * Ink color sampler & per-card temporal tracker for the top-left pen-fill circle.
 *
 * Samples strictly inside `sampleRatio` (80%) of the printed circle radius in marker-grid space
 * so imperfectly filled edges and the black printed outline never contaminate the color estimate.
 */

import type { ResolvedCamera } from "../cv/tracker.ts";
import { CARD_INK_SWATCH, type CardInkSwatchDef, markerCellToPixel } from "./layout.ts";

export type RgbColor = {
  r: number;
  g: number;
  b: number;
  hex: string;
};

export type CardInkState = {
  markerId: number;
  color: RgbColor;
  samples: number;
  lastUpdatedMs: number;
};

/** Precomputed evenly distributed sample offsets inside the unit disk (dx^2 + dy^2 <= 1). */
const UNIT_DISK_OFFSETS: readonly (readonly [number, number])[] = (() => {
  const pts: [number, number][] = [];
  const steps = 6; // 7x7 grid -> 29 points inside the unit circle
  for (let iy = 0; iy <= steps; iy++) {
    const dy = (iy / steps) * 2 - 1;
    for (let ix = 0; ix <= steps; ix++) {
      const dx = (ix / steps) * 2 - 1;
      if (dx * dx + dy * dy <= 1.0001) pts.push([dx, dy]);
    }
  }
  return pts;
})();

export function rgbToHex(r: number, g: number, b: number): string {
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = values.length >>> 1;
  return values.length % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) * 0.5;
}

/** Project the 80%-radius sample disk points into raw image pixel coordinates. */
function projectSamplePixels(
  cam: ResolvedCamera,
  H: ArrayLike<number>,
  width: number,
  height: number,
  swatch: CardInkSwatchDef,
): [number, number][] {
  const sampleR = swatch.radius * swatch.sampleRatio;
  const pts: [number, number][] = [];
  for (const [dx, dy] of UNIT_DISK_OFFSETS) {
    const p = markerCellToPixel(cam, H, swatch.cx + dx * sampleR, swatch.cy + dy * sampleR);
    if (!p) continue;
    const x = Math.round(p[0]);
    const y = Math.round(p[1]);
    if (x >= 0 && x < width && y >= 0 && y < height) {
      pts.push([x, y]);
    }
  }
  return pts;
}

/**
 * Sample robust median RGB inside the inner 80% of the ink circle from a full RGBA buffer.
 * Pure, DOM-free (suitable for workers and unit tests).
 */
export function sampleInkFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cam: ResolvedCamera,
  H: ArrayLike<number>,
  swatch: CardInkSwatchDef = CARD_INK_SWATCH,
): { color: RgbColor; samples: number } | null {
  const pts = projectSamplePixels(cam, H, width, height, swatch);
  if (pts.length < 5) return null;

  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (const [x, y] of pts) {
    const idx = (y * width + x) * 4;
    rs.push(rgba[idx]);
    gs.push(rgba[idx + 1]);
    bs.push(rgba[idx + 2]);
  }

  const r = Math.round(median(rs));
  const g = Math.round(median(gs));
  const b = Math.round(median(bs));
  return { color: { r, g, b, hex: rgbToHex(r, g, b) }, samples: pts.length };
}

/**
 * Fast Canvas2D sampler: reads only the tight pixel patch around the projected 80% circle
 * (typically ~20x20 px) from the drawn video frame before AR overlays are painted.
 */
export function sampleInkFromCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  cam: ResolvedCamera,
  H: ArrayLike<number>,
  swatch: CardInkSwatchDef = CARD_INK_SWATCH,
): { color: RgbColor; samples: number } | null {
  const pts = projectSamplePixels(cam, H, width, height, swatch);
  if (pts.length < 5) return null;

  let minX = width;
  let minY = height;
  let maxX = 0;
  let maxY = 0;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const patch = ctx.getImageData(minX, minY, bw, bh).data;

  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (const [x, y] of pts) {
    const idx = ((y - minY) * bw + (x - minX)) * 4;
    rs.push(patch[idx]);
    gs.push(patch[idx + 1]);
    bs.push(patch[idx + 2]);
  }

  const r = Math.round(median(rs));
  const g = Math.round(median(gs));
  const b = Math.round(median(bs));
  return { color: { r, g, b, hex: rgbToHex(r, g, b) }, samples: pts.length };
}

/** Tracks per-card ink colors with light temporal EMA smoothing across frames. */
export class InkColorTracker {
  alpha: number;
  private cards = new Map<number, { r: number; g: number; b: number; samples: number; lastUpdatedMs: number }>();

  constructor(alpha = 0.25) {
    this.alpha = alpha;
  }

  reset(): void {
    this.cards.clear();
  }

  update(markerId: number, raw: { color: RgbColor; samples: number }, nowMs: number): CardInkState {
    let entry = this.cards.get(markerId);
    if (!entry) {
      entry = { r: raw.color.r, g: raw.color.g, b: raw.color.b, samples: raw.samples, lastUpdatedMs: nowMs };
      this.cards.set(markerId, entry);
    } else {
      const a = this.alpha;
      entry.r = entry.r * (1 - a) + raw.color.r * a;
      entry.g = entry.g * (1 - a) + raw.color.g * a;
      entry.b = entry.b * (1 - a) + raw.color.b * a;
      entry.samples = raw.samples;
      entry.lastUpdatedMs = nowMs;
    }
    return this.toState(markerId, entry);
  }

  get(markerId: number): CardInkState | undefined {
    const entry = this.cards.get(markerId);
    return entry ? this.toState(markerId, entry) : undefined;
  }

  all(): CardInkState[] {
    const out: CardInkState[] = [];
    for (const [id, entry] of this.cards) out.push(this.toState(id, entry));
    out.sort((a, b) => a.markerId - b.markerId);
    return out;
  }

  private toState(
    markerId: number,
    entry: { r: number; g: number; b: number; samples: number; lastUpdatedMs: number },
  ): CardInkState {
    const r = Math.round(entry.r);
    const g = Math.round(entry.g);
    const b = Math.round(entry.b);
    return {
      markerId,
      color: { r, g, b, hex: rgbToHex(r, g, b) },
      samples: entry.samples,
      lastUpdatedMs: entry.lastUpdatedMs,
    };
  }
}
