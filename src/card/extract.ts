/*
 * Real-time ink extraction for paper cards using the card's top-left swatch ink color.
 *
 * Pipeline (runs in ~1-2 ms per card at 196x230 rectified resolution):
 *   1. Rectify the card's inner drawing canvas via a distortion-aware coarse control grid.
 *   2. Estimate the smooth local paper background P(x, y) via pre-smoothed separable
 *      morphological dilation (sliding max) + box blur so cast shadows cancel out.
 *   3. Compute illumination-invariant optical absorption a = 1 - C / P and project onto
 *      the swatch's reference absorption vector v = 1 - I / P_ref (matched filter + cosine gate).
 *   4. Remove isolated 1-pixel sensor speckles and write an RGBA overlay image in the
 *      card's matching ink color.
 */

import type { ResolvedCamera } from "../cv/tracker.ts";
import type { RgbColor } from "./ink.ts";
import { rgbToHex } from "./ink.ts";
import { CARD_CANVAS, CARD_CELL_MM, CARD_PAPER_REF, markerCellToPixel } from "./layout.ts";

export type InkExtractOptions = {
  /** Rectified canvas width in pixels (default 196, ~12 px/cell). */
  width?: number;
  /** Rectified canvas height in pixels (default 230, ~12 px/cell). */
  height?: number;
  /** Minimum absorption projection along the swatch ink direction to start extracting. */
  minStrength?: number;
  /** Absorption projection at which extracted ink reaches full opacity. */
  fullStrength?: number;
  /** Minimum cosine similarity between pixel absorption and swatch absorption. */
  minCosine?: number;
  /** Minimum swatch absorption magnitude to consider the circle filled (vs blank paper). */
  minSwatchStrength?: number;
  /** Physical width of one fiducial grid cell in mm (default 3.76 mm for 4-up card). */
  cellMm?: number;
  /** Additional inset from the left, top, and right borders of CARD_CANVAS, in mm (default 0 mm; flush L/R to quiet zones and 2 mm top gap are already baked into CARD_CANVAS). */
  edgeIgnoreMm?: number;
  /** Additional bottom inset of CARD_CANVAS, in mm (default 0 mm; 6 mm bottom gap is already baked into CARD_CANVAS). */
  bottomIgnoreMm?: number;
};

export type InkExtractResult = {
  width: number;
  height: number;
  /** RGBA overlay buffer (matching ink color with extracted alpha in [0..255]). */
  rgba: Uint8ClampedArray;
  /** Number of non-zero ink pixels extracted. */
  inkPixels: number;
  /** True if the swatch circle is filled enough to perform extraction. */
  filled: boolean;
  /** White-balanced display ink color used for the overlay. */
  displayColor: RgbColor;
  /** Extraction time in milliseconds. */
  processMs: number;
};

const DEFAULT_W = 176;
const DEFAULT_H = 190;
const CTRL_COLS = 14;
const CTRL_ROWS = 16;

/** Sample median RGB of the blank paper reference patch next to the swatch circle. */
export function samplePaperRefFromRgba(rgba: Uint8ClampedArray, width: number, height: number, cam: ResolvedCamera, H: ArrayLike<number>): RgbColor | null {
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const nx = 5;
  const ny = 4;
  for (let iy = 0; iy < ny; iy++) {
    const my = CARD_PAPER_REF.y + ((iy + 0.5) / ny) * CARD_PAPER_REF.h;
    for (let ix = 0; ix < nx; ix++) {
      const mx = CARD_PAPER_REF.x + ((ix + 0.5) / nx) * CARD_PAPER_REF.w;
      const p = markerCellToPixel(cam, H, mx, my);
      if (!p) continue;
      const x = Math.round(p[0]);
      const y = Math.round(p[1]);
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      const idx = (y * width + x) * 4;
      rs.push(rgba[idx]);
      gs.push(rgba[idx + 1]);
      bs.push(rgba[idx + 2]);
    }
  }
  if (rs.length < 4) return null;
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const mid = rs.length >>> 1;
  const r = rs[mid];
  const g = gs[mid];
  const b = bs[mid];
  return { r, g, b, hex: rgbToHex(r, g, b) };
}

/** Separable 1D box blur on a single-channel Float32Array (radius r). */
function boxBlur1D(src: Float32Array, tmp: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
  const inv = 1 / (2 * r + 1);
  // Horizontal
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = src[row] * (r + 1);
    for (let x = 1; x <= r; x++) sum += src[row + Math.min(x, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum * inv;
      const addX = Math.min(x + r + 1, w - 1);
      const remX = Math.max(x - r, 0);
      sum += src[row + addX] - src[row + remX];
    }
  }
  // Vertical
  for (let x = 0; x < w; x++) {
    let sum = tmp[x] * (r + 1);
    for (let y = 1; y <= r; y++) sum += tmp[Math.min(y, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum * inv;
      const addY = Math.min(y + r + 1, h - 1);
      const remY = Math.max(y - r, 0);
      sum += tmp[addY * w + x] - tmp[remY * w + x];
    }
  }
}

/** Separable 1D max dilation (radius r) to bridge over thin pen strokes and recover local paper. */
function dilateMax1D(src: Float32Array, tmp: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
  // Horizontal
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      let m = src[row + x0];
      for (let k = x0 + 1; k <= x1; k++) {
        const v = src[row + k];
        if (v > m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  // Vertical
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r);
      const y1 = Math.min(h - 1, y + r);
      let m = tmp[y0 * w + x];
      for (let k = y0 + 1; k <= y1; k++) {
        const v = tmp[k * w + x];
        if (v > m) m = v;
      }
      dst[y * w + x] = m;
    }
  }
}

/** Separable 1D min erosion (radius r), paired with dilateMax1D for shadow-preserving morphological closing. */
function erodeMin1D(src: Float32Array, tmp: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = x > r ? x - r : 0;
      const x1 = x + r < w ? x + r : w - 1;
      let m = src[row + x0];
      for (let k = x0 + 1; k <= x1; k++) {
        const v = src[row + k];
        if (v < m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const y0 = y > r ? y - r : 0;
      const y1 = y + r < h ? y + r : h - 1;
      let m = tmp[y0 * w + x];
      for (let k = y0 + 1; k <= y1; k++) {
        const v = tmp[k * w + x];
        if (v < m) m = v;
      }
      dst[y * w + x] = m;
    }
  }
}

/**
 * Reusable real-time ink extractor (preallocates all scratch buffers for zero per-frame GC).
 */
export class CardInkExtractor {
  readonly width: number;
  readonly height: number;
  minStrength: number;
  fullStrength: number;
  minCosine: number;
  minSwatchStrength: number;
  cellMm: number;
  edgeIgnoreMm: number;
  bottomIgnoreMm: number;

  private ctrlU = new Float32Array((CTRL_COLS + 1) * (CTRL_ROWS + 1));
  private ctrlV = new Float32Array((CTRL_COLS + 1) * (CTRL_ROWS + 1));
  private srcR: Float32Array;
  private srcG: Float32Array;
  private srcB: Float32Array;
  private bgW: number;
  private bgH: number;
  private bgR: Float32Array;
  private bgG: Float32Array;
  private bgB: Float32Array;
  private bgTmp1: Float32Array;
  private bgTmp2: Float32Array;
  private alphaBuf: Uint8Array;
  private occlBuf: Uint8Array;
  private occlTmp: Uint8Array;
  /** Last sampled paper reference RGB from the most recent extract() call. */
  lastPaperRef: RgbColor = { r: 210, g: 210, b: 210, hex: "#d2d2d2" };

  constructor(options: InkExtractOptions = {}) {
    this.width = options.width ?? DEFAULT_W;
    this.height = options.height ?? DEFAULT_H;
    this.minStrength = options.minStrength ?? 0.075;
    this.fullStrength = options.fullStrength ?? 0.26;
    this.minCosine = options.minCosine ?? 0.78;
    this.minSwatchStrength = options.minSwatchStrength ?? 0.2;
    this.cellMm = options.cellMm ?? CARD_CELL_MM;
    this.edgeIgnoreMm = options.edgeIgnoreMm ?? 0;
    this.bottomIgnoreMm = options.bottomIgnoreMm ?? 0;

    const n = this.width * this.height;
    this.srcR = new Float32Array(n);
    this.srcG = new Float32Array(n);
    this.srcB = new Float32Array(n);
    this.bgW = (this.width + 1) >> 1;
    this.bgH = (this.height + 1) >> 1;
    const bn = this.bgW * this.bgH;
    this.bgR = new Float32Array(bn);
    this.bgG = new Float32Array(bn);
    this.bgB = new Float32Array(bn);
    this.bgTmp1 = new Float32Array(bn);
    this.bgTmp2 = new Float32Array(bn);
    this.alphaBuf = new Uint8Array(n);
    this.occlBuf = new Uint8Array(bn);
    this.occlTmp = new Uint8Array(bn);
  }

  /**
   * Extract ink matching `swatchInk` from `frameRgba` inside the card's drawing canvas.
   * Optionally reuses a caller-provided `outRgba` buffer (length = width * height * 4).
   */
  extract(
    frameRgba: Uint8ClampedArray,
    frameW: number,
    frameH: number,
    cam: ResolvedCamera,
    H: ArrayLike<number>,
    swatchInk: RgbColor,
    outRgba?: Uint8ClampedArray,
  ): InkExtractResult {
    const t0 = performance.now();
    const w = this.width;
    const h = this.height;
    const n = w * h;
    const rgba = outRgba && outRgba.length === n * 4 ? outRgba : new Uint8ClampedArray(n * 4);

    // 1. Sample local paper reference near the swatch to normalize illumination/shadow.
    const paperRef = samplePaperRefFromRgba(frameRgba, frameW, frameH, cam, H) ?? { r: 210, g: 210, b: 210, hex: "#d2d2d2" };
    this.lastPaperRef = paperRef;
    const pr = Math.max(40, paperRef.r);
    const pg = Math.max(40, paperRef.g);
    const pb = Math.max(40, paperRef.b);

    // 2. Build distortion-aware coarse control grid for fast rectification of CARD_CANVAS.
    const stride = CTRL_COLS + 1;
    for (let gy = 0; gy <= CTRL_ROWS; gy++) {
      const my = CARD_CANVAS.y + (gy / CTRL_ROWS) * CARD_CANVAS.h;
      for (let gx = 0; gx <= CTRL_COLS; gx++) {
        const mx = CARD_CANVAS.x + (gx / CTRL_COLS) * CARD_CANVAS.w;
        const p = markerCellToPixel(cam, H, mx, my);
        const idx = gy * stride + gx;
        this.ctrlU[idx] = p ? p[0] : -1;
        this.ctrlV[idx] = p ? p[1] : -1;
      }
    }

    // 3. Rectify canvas via bilinear interpolation of the control grid + bilinear pixel sampling.
    const srcR = this.srcR;
    const srcG = this.srcG;
    const srcB = this.srcB;
    const maxFx = frameW - 2;
    const maxFy = frameH - 2;

    for (let y = 0; y < h; y++) {
      const fy = (y / (h - 1)) * CTRL_ROWS;
      const gy = Math.min(CTRL_ROWS - 1, fy | 0);
      const ty = fy - gy;
      const row0 = gy * stride;
      const row1 = row0 + stride;
      const outRow = y * w;

      for (let x = 0; x < w; x++) {
        const fx = (x / (w - 1)) * CTRL_COLS;
        const gx = Math.min(CTRL_COLS - 1, fx | 0);
        const tx = fx - gx;

        const i00 = row0 + gx;
        const i10 = i00 + 1;
        const i01 = row1 + gx;
        const i11 = i01 + 1;

        const u0 = this.ctrlU[i00] + (this.ctrlU[i10] - this.ctrlU[i00]) * tx;
        const u1 = this.ctrlU[i01] + (this.ctrlU[i11] - this.ctrlU[i01]) * tx;
        const u = u0 + (u1 - u0) * ty;

        const v0 = this.ctrlV[i00] + (this.ctrlV[i10] - this.ctrlV[i00]) * tx;
        const v1 = this.ctrlV[i01] + (this.ctrlV[i11] - this.ctrlV[i01]) * tx;
        const v = v0 + (v1 - v0) * ty;

        const o = outRow + x;
        if (u < 0 || v < 0 || u > maxFx || v > maxFy) {
          srcR[o] = pr;
          srcG[o] = pg;
          srcB[o] = pb;
          continue;
        }

        const x0 = u | 0;
        const y0 = v | 0;
        const wx = u - x0;
        const wy = v - y0;
        const p00 = (y0 * frameW + x0) * 4;
        const p10 = p00 + 4;
        const p01 = p00 + frameW * 4;
        const p11 = p01 + 4;

        const w00 = (1 - wx) * (1 - wy);
        const w10 = wx * (1 - wy);
        const w01 = (1 - wx) * wy;
        const w11 = wx * wy;

        srcR[o] = frameRgba[p00] * w00 + frameRgba[p10] * w10 + frameRgba[p01] * w01 + frameRgba[p11] * w11;
        srcG[o] = frameRgba[p00 + 1] * w00 + frameRgba[p10 + 1] * w10 + frameRgba[p01 + 1] * w01 + frameRgba[p11 + 1] * w11;
        srcB[o] = frameRgba[p00 + 2] * w00 + frameRgba[p10 + 2] * w10 + frameRgba[p01 + 2] * w01 + frameRgba[p11 + 2] * w11;
      }
    }

    const res = this.extractFromRectified(srcR, srcG, srcB, paperRef, swatchInk, rgba);
    res.processMs = performance.now() - t0;
    return res;
  }

  /**
   * Read-only view of the rectified RGB buffers & half-res occluder mask populated by the last extract().
   * Used by InkBurstAccumulator to average frames over a capture window with zero extra rectification cost.
   */
  lastRectified(): {
    srcR: Float32Array;
    srcG: Float32Array;
    srcB: Float32Array;
    occl: Uint8Array;
    bgW: number;
    bgH: number;
    paperRef: RgbColor;
  } {
    return {
      srcR: this.srcR,
      srcG: this.srcG,
      srcB: this.srcB,
      occl: this.occlBuf,
      bgW: this.bgW,
      bgH: this.bgH,
      paperRef: this.lastPaperRef,
    };
  }

  /**
   * Run background closing, occluder masking, and ink matched filtering on an already-rectified RGB buffer
   * (e.g. a single frame or a temporally averaged multi-frame burst).
   */
  extractFromRectified(
    srcR: Float32Array,
    srcG: Float32Array,
    srcB: Float32Array,
    paperRef: RgbColor,
    swatchInk: RgbColor,
    outRgba?: Uint8ClampedArray,
  ): InkExtractResult {
    const t0 = performance.now();
    const w = this.width;
    const h = this.height;
    const n = w * h;
    const rgba = outRgba && outRgba.length === n * 4 ? outRgba : new Uint8ClampedArray(n * 4);

    const pr = Math.max(40, paperRef.r);
    const pg = Math.max(40, paperRef.g);
    const pb = Math.max(40, paperRef.b);

    // Swatch absorption vector v = 1 - I / P_ref
    const vr = Math.max(0, Math.min(1, 1 - swatchInk.r / pr));
    const vg = Math.max(0, Math.min(1, 1 - swatchInk.g / pg));
    const vb = Math.max(0, Math.min(1, 1 - swatchInk.b / pb));
    const vNorm = Math.hypot(vr, vg, vb);

    // White-balanced display ink color (so deep-shadow cards still overlay vividly)
    const dr = Math.round(Math.max(0, Math.min(255, (swatchInk.r / pr) * 235)));
    const dg = Math.round(Math.max(0, Math.min(255, (swatchInk.g / pg) * 235)));
    const db = Math.round(Math.max(0, Math.min(255, (swatchInk.b / pb) * 235)));
    const displayColor: RgbColor = { r: dr, g: dg, b: db, hex: rgbToHex(dr, dg, db) };

    if (vNorm < this.minSwatchStrength) {
      rgba.fill(0);
      return { width: w, height: h, rgba, inkPixels: 0, filled: false, displayColor, processMs: performance.now() - t0 };
    }

    const vhr = vr / vNorm;
    const vhg = vg / vNorm;
    const vhb = vb / vNorm;

    const vMean = (vr + vg + vb) / 3;
    const vcr = vr - vMean;
    const vcg = vg - vMean;
    const vcb = vb - vMean;
    const vcNorm = Math.hypot(vcr, vcg, vcb);
    const vchr = vcNorm > 1e-5 ? vcr / vcNorm : 0;
    const vchg = vcNorm > 1e-5 ? vcg / vcNorm : 0;
    const vchb = vcNorm > 1e-5 ? vcb / vcNorm : 0;
    const swatchChromaRatio = vcNorm / vNorm;
    const isChromaticInk = swatchChromaRatio > 0.04;

    // 4. Estimate smooth local paper background P(x, y) at half-res via morphological closing
    //    (downsample 2x max -> dilate r=2 -> erode r=2 -> blur r=1). Removes thin pen strokes
    //    while preserving sharp cast shadow edges and thick foreign objects (fingers / pen bodies).
    const bw = this.bgW;
    const bh = this.bgH;
    const bgR = this.bgR;
    const bgG = this.bgG;
    const bgB = this.bgB;
    for (let by = 0; by < bh; by++) {
      const sy0 = by << 1;
      const sy1 = Math.min(h - 1, sy0 + 1);
      const r0 = sy0 * w;
      const r1 = sy1 * w;
      const bRow = by * bw;
      for (let bx = 0; bx < bw; bx++) {
        const sx0 = bx << 1;
        const sx1 = Math.min(w - 1, sx0 + 1);
        const bi = bRow + bx;
        bgR[bi] = Math.max(srcR[r0 + sx0], srcR[r0 + sx1], srcR[r1 + sx0], srcR[r1 + sx1]);
        bgG[bi] = Math.max(srcG[r0 + sx0], srcG[r0 + sx1], srcG[r1 + sx0], srcG[r1 + sx1]);
        bgB[bi] = Math.max(srcB[r0 + sx0], srcB[r0 + sx1], srcB[r1 + sx0], srcB[r1 + sx1]);
      }
    }
    for (const bg of [bgR, bgG, bgB]) {
      dilateMax1D(bg, this.bgTmp1, this.bgTmp2, bw, bh, 2);
      erodeMin1D(this.bgTmp2, this.bgTmp1, bg, bw, bh, 2);
      boxBlur1D(bg, this.bgTmp1, bg, bw, bh, 1);
    }

    // 4b. Detect thick foreign occluders (fingers, hands, dark pen bodies) on the half-res grid.
    //     - Skin/hand: detected on closed `bg` (thin strokes already removed).
    //     - Dark pen barrel/cone: detected from 2x2 average dark pixels followed by 3x3 erosion
    //       (requires >= 6x6 px solid dark core so 1-3 px pen strokes never trigger it).
    //     Both are merged and dilated by 4 half-res cells (~8 px) to cover silhouette rims & contact shadows.
    const occl = this.occlBuf;
    const occlTmp = this.occlTmp;
    const paperLum = 0.299 * pr + 0.587 * pg + 0.114 * pb;
    const paperTintRB = pr - pb;
    const paperTintRG = pr - pg;
    const paperTintGB = pg - pb;
    const darkThresh = Math.min(72, paperLum * 0.46);

    // First build raw dark-pixel mask on half-res 2x2 average into occlTmp
    for (let by = 0; by < bh; by++) {
      const sy0 = by << 1;
      const sy1 = Math.min(h - 1, sy0 + 1);
      const r0 = sy0 * w;
      const r1 = sy1 * w;
      const bRow = by * bw;
      for (let bx = 0; bx < bw; bx++) {
        const sx0 = bx << 1;
        const sx1 = Math.min(w - 1, sx0 + 1);
        const avgR = 0.25 * (srcR[r0 + sx0] + srcR[r0 + sx1] + srcR[r1 + sx0] + srcR[r1 + sx1]);
        const avgG = 0.25 * (srcG[r0 + sx0] + srcG[r0 + sx1] + srcG[r1 + sx0] + srcG[r1 + sx1]);
        const avgB = 0.25 * (srcB[r0 + sx0] + srcB[r0 + sx1] + srcB[r1 + sx0] + srcB[r1 + sx1]);
        const avgLum = 0.299 * avgR + 0.587 * avgG + 0.114 * avgB;
        occlTmp[bRow + bx] = avgLum < darkThresh ? 1 : 0;
      }
    }

    // Erode dark mask (3x3 half-res = 6x6 full-res core) and OR with skin mask from closed `bg`.
    for (let by = 0; by < bh; by++) {
      const bRow = by * bw;
      for (let bx = 0; bx < bw; bx++) {
        const i = bRow + bx;
        // 3x3 erosion of dark mask (requires solid dark core, rejects thin pen lines)
        let darkCore = 1;
        if (!occlTmp[i]) {
          darkCore = 0;
        } else {
          for (let dy = -1; dy <= 1 && darkCore; dy++) {
            const ny = by + dy;
            if (ny < 0 || ny >= bh) continue;
            const nr = ny * bw;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = bx + dx;
              if (nx < 0 || nx >= bw) continue;
              if (!occlTmp[nr + nx]) {
                darkCore = 0;
                break;
              }
            }
          }
        }

        const r = bgR[i];
        const g = bgG[i];
        const b = bgB[i];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const lumScale = lum / Math.max(30, paperLum);
        const relRB = r - b - paperTintRB * lumScale;
        const relRG = r - g - paperTintRG * lumScale;
        const relGB = g - b - paperTintGB * lumScale;
        // Skin is warm orange/peach (R > G > B with strong G > B), whereas red ink has G ≈ B.
        const isSkin = relRB > 22 && relRG > 6 && relGB > 7 && r > g && g > b;
        occl[i] = isSkin || darkCore ? 1 : 0;
      }
    }

    // Separable binary dilation (radius 3 half-res cells = 6 full-res px) to cover occluder rims without eroding nearby ink.
    const occR = 3;
    for (let by = 0; by < bh; by++) {
      const row = by * bw;
      for (let bx = 0; bx < bw; bx++) {
        const x0 = bx > occR ? bx - occR : 0;
        const x1 = bx + occR < bw ? bx + occR : bw - 1;
        let hit = 0;
        for (let k = x0; k <= x1; k++) {
          if (occl[row + k]) {
            hit = 1;
            break;
          }
        }
        occlTmp[row + bx] = hit;
      }
    }
    for (let bx = 0; bx < bw; bx++) {
      for (let by = 0; by < bh; by++) {
        const y0 = by > occR ? by - occR : 0;
        const y1 = by + occR < bh ? by + occR : bh - 1;
        let hit = 0;
        for (let k = y0; k <= y1; k++) {
          if (occlTmp[k * bw + bx]) {
            hit = 1;
            break;
          }
        }
        occl[by * bw + bx] = hit;
      }
    }

    // 5. Illumination-invariant absorption matched filter (prioritizes continuous thin-stroke preservation
    //    under 4:2:0 chroma subsampling while still rejecting opposite-hue occluders).
    //    Optionally ignores `edgeIgnoreMm` (default 0 mm) from the left/top/right borders and
    //    `bottomIgnoreMm` (default 0 mm) from the bottom border (2 mm top / 6 mm bottom gaps are in CARD_CANVAS).
    const alphaBuf = this.alphaBuf;
    const sMin = this.minStrength;
    const sSpan = Math.max(0.05, this.fullStrength - sMin);
    const cosGate = swatchChromaRatio > 0.15 ? this.minCosine : Math.min(this.minCosine, 0.74);
    const minChromaRatio = -0.05;
    const cellMm = Math.max(0.1, this.cellMm);
    const canvasWidthMm = CARD_CANVAS.w * cellMm;
    const canvasHeightMm = CARD_CANVAS.h * cellMm;
    const padX = Math.max(0, Math.min(w >> 1, Math.round((this.edgeIgnoreMm / canvasWidthMm) * w)));
    const padTop = Math.max(0, Math.min(h, Math.round((this.edgeIgnoreMm / canvasHeightMm) * h)));
    const padBottom = Math.max(0, Math.min(h - padTop, Math.round((this.bottomIgnoreMm / canvasHeightMm) * h)));
    const xStart = padX;
    const xEnd = Math.max(xStart, w - padX);
    const yStart = padTop;
    const yEnd = Math.max(yStart, h - padBottom);

    alphaBuf.fill(0);

    for (let y = yStart; y < yEnd; y++) {
      const fy = y * 0.5;
      const by0 = Math.min(bh - 1, fy | 0);
      const by1 = Math.min(bh - 1, by0 + 1);
      const wy = fy - by0;
      const br0 = by0 * bw;
      const br1 = by1 * bw;
      const row = y * w;

      for (let x = xStart; x < xEnd; x++) {
        const fx = x * 0.5;
        const bx0 = Math.min(bw - 1, fx | 0);
        const bx1 = Math.min(bw - 1, bx0 + 1);
        const i = row + x;

        // Skip pixels covered by a thick foreign occluder (finger / hand / pen barrel)
        if (occl[br0 + bx0]) {
          alphaBuf[i] = 0;
          continue;
        }

        const wx = fx - bx0;
        const w00 = (1 - wx) * (1 - wy);
        const w10 = wx * (1 - wy);
        const w01 = (1 - wx) * wy;
        const w11 = wx * wy;

        const p00 = br0 + bx0;
        const p10 = br0 + bx1;
        const p01 = br1 + bx0;
        const p11 = br1 + bx1;

        const bR = Math.max(24, bgR[p00] * w00 + bgR[p10] * w10 + bgR[p01] * w01 + bgR[p11] * w11);
        const bG = Math.max(24, bgG[p00] * w00 + bgG[p10] * w10 + bgG[p01] * w01 + bgG[p11] * w11);
        const bB = Math.max(24, bgB[p00] * w00 + bgB[p10] * w10 + bgB[p01] * w01 + bgB[p11] * w11);

        const ar = Math.max(0, 1 - srcR[i] / bR);
        const ag = Math.max(0, 1 - srcG[i] / bG);
        const ab = Math.max(0, 1 - srcB[i] / bB);

        const s = ar * vhr + ag * vhg + ab * vhb;
        if (s <= sMin) {
          alphaBuf[i] = 0;
          continue;
        }

        const mag = Math.hypot(ar, ag, ab);
        const cos = s / (mag + 1e-6);
        if (cos < cosGate) {
          alphaBuf[i] = 0;
          continue;
        }

        // Gentle chroma-direction gate: rejects opposite-hue edges and neutral black smudges against vivid inks.
        if (isChromaticInk) {
          const aMean = (ar + ag + ab) / 3;
          const cProj = (ar - aMean) * vchr + (ag - aMean) * vchg + (ab - aMean) * vchb;
          const cRatio = cProj / (mag + 1e-6);
          if (cRatio < minChromaRatio) {
            alphaBuf[i] = 0;
            continue;
          }
        }

        const tStrength = Math.min(1, (s - sMin) / sSpan);
        const tCos = Math.min(1, (cos - cosGate) / Math.max(0.04, 0.97 - cosGate));
        alphaBuf[i] = Math.round(255 * tStrength * (0.5 + 0.5 * tCos));
      }
    }

    // 6. Despeckle isolated 1-pixel noise (keep any pixel with >= 1 active 8-neighbor) and write RGBA.
    let inkPixels = 0;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const hasUp = y > 0;
      const hasDn = y < h - 1;
      for (let x = 0; x < w; x++) {
        const i = row + x;
        const a = alphaBuf[i];
        const o = i * 4;
        if (a === 0) {
          rgba[o + 3] = 0;
          continue;
        }
        let hasNeighbor = false;
        const x0 = x > 0 ? x - 1 : x;
        const x1 = x < w - 1 ? x + 1 : x;
        const y0 = hasUp ? y - 1 : y;
        const y1 = hasDn ? y + 1 : y;
        for (let ny = y0; ny <= y1 && !hasNeighbor; ny++) {
          const nr = ny * w;
          for (let nx = x0; nx <= x1; nx++) {
            const ni = nr + nx;
            if (ni !== i && alphaBuf[ni] > 28) {
              hasNeighbor = true;
              break;
            }
          }
        }
        if (!hasNeighbor && a < 180) {
          rgba[o + 3] = 0;
        } else {
          rgba[o] = dr;
          rgba[o + 1] = dg;
          rgba[o + 2] = db;
          rgba[o + 3] = a;
          inkPixels++;
        }
      }
    }

    return { width: w, height: h, rgba, inkPixels, filled: true, displayColor, processMs: performance.now() - t0 };
  }

  /**
   * Convenience wrapper for live Canvas2D video loops: reads only the tight bounding box
   * covering the card's canvas + paper reference patch (avoiding full-frame getImageData readback).
   */
  extractFromCanvas(
    ctx: CanvasRenderingContext2D,
    frameW: number,
    frameH: number,
    cam: ResolvedCamera,
    H: ArrayLike<number>,
    swatchInk: RgbColor,
    outRgba?: Uint8ClampedArray,
  ): InkExtractResult {
    // Compute tight pixel bounding box covering both CARD_CANVAS and CARD_PAPER_REF.
    const corners: [number, number][] = [
      [CARD_CANVAS.x, CARD_CANVAS.y],
      [CARD_CANVAS.x + CARD_CANVAS.w, CARD_CANVAS.y],
      [CARD_CANVAS.x + CARD_CANVAS.w, CARD_CANVAS.y + CARD_CANVAS.h],
      [CARD_CANVAS.x, CARD_CANVAS.y + CARD_CANVAS.h],
      [CARD_PAPER_REF.x, CARD_PAPER_REF.y],
      [CARD_PAPER_REF.x + CARD_PAPER_REF.w, CARD_PAPER_REF.y],
      [CARD_PAPER_REF.x + CARD_PAPER_REF.w, CARD_PAPER_REF.y + CARD_PAPER_REF.h],
      [CARD_PAPER_REF.x, CARD_PAPER_REF.y + CARD_PAPER_REF.h],
    ];

    let minX = frameW;
    let minY = frameH;
    let maxX = 0;
    let maxY = 0;
    for (const [mx, my] of corners) {
      const p = markerCellToPixel(cam, H, mx, my);
      if (!p) continue;
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }

    const x0 = Math.max(0, Math.floor(minX) - 2);
    const y0 = Math.max(0, Math.floor(minY) - 2);
    const x1 = Math.min(frameW - 1, Math.ceil(maxX) + 2);
    const y1 = Math.min(frameH - 1, Math.ceil(maxY) + 2);
    const pw = x1 - x0 + 1;
    const ph = y1 - y0 + 1;

    if (pw < 8 || ph < 8) {
      const n = this.width * this.height;
      const rgba = outRgba && outRgba.length === n * 4 ? outRgba : new Uint8ClampedArray(n * 4);
      rgba.fill(0);
      return { width: this.width, height: this.height, rgba, inkPixels: 0, filled: false, displayColor: swatchInk, processMs: 0 };
    }

    const patch = ctx.getImageData(x0, y0, pw, ph).data;
    // Shift camera principal point by (-x0, -y0) so markerCellToPixel maps straight into patch coordinates.
    const patchCam: ResolvedCamera = {
      fx: cam.fx,
      fy: cam.fy,
      cx: cam.cx - x0,
      cy: cam.cy - y0,
      k1: cam.k1,
      k2: cam.k2,
      p1: cam.p1,
      p2: cam.p2,
    };
    // Shift H output pixel coordinates by (-x0, -y0): H' = T(-x0, -y0) * H
    const Hp = new Float64Array(9);
    Hp[0] = H[0] - x0 * H[6];
    Hp[1] = H[1] - x0 * H[7];
    Hp[2] = H[2] - x0 * H[8];
    Hp[3] = H[3] - y0 * H[6];
    Hp[4] = H[4] - y0 * H[7];
    Hp[5] = H[5] - y0 * H[8];
    Hp[6] = H[6];
    Hp[7] = H[7];
    Hp[8] = H[8];

    return this.extract(patch, pw, ph, patchCam, Hp, swatchInk, outRgba);
  }
}

export type BurstCaptureResult = InkExtractResult & {
  /** Number of frames averaged during the capture window. */
  frameCount: number;
};

/**
 * High-performance multi-frame temporal burst accumulator for Print capture (e.g. t=500..1000 ms).
 *
 * Averages rectified RGB pixels across all frames in the capture window (skipping pixels flagged
 * as transient foreign occluders whenever clean samples exist), reducing camera sensor noise and
 * JPEG/YUV variance by ~1/sqrt(N) before running final ink extraction.
 */
export class InkBurstAccumulator {
  readonly width: number;
  readonly height: number;
  frameCount = 0;

  private sumR: Float32Array;
  private sumG: Float32Array;
  private sumB: Float32Array;
  private counts: Uint16Array;
  private allR: Float32Array;
  private allG: Float32Array;
  private allB: Float32Array;
  private avgR: Float32Array;
  private avgG: Float32Array;
  private avgB: Float32Array;
  private paperR = 0;
  private paperG = 0;
  private paperB = 0;
  private swatchR = 0;
  private swatchG = 0;
  private swatchB = 0;

  constructor(width = DEFAULT_W, height = DEFAULT_H) {
    this.width = width;
    this.height = height;
    const n = width * height;
    this.sumR = new Float32Array(n);
    this.sumG = new Float32Array(n);
    this.sumB = new Float32Array(n);
    this.counts = new Uint16Array(n);
    this.allR = new Float32Array(n);
    this.allG = new Float32Array(n);
    this.allB = new Float32Array(n);
    this.avgR = new Float32Array(n);
    this.avgG = new Float32Array(n);
    this.avgB = new Float32Array(n);
  }

  reset(): void {
    if (this.frameCount === 0) return;
    this.frameCount = 0;
    this.sumR.fill(0);
    this.sumG.fill(0);
    this.sumB.fill(0);
    this.counts.fill(0);
    this.allR.fill(0);
    this.allG.fill(0);
    this.allB.fill(0);
    this.paperR = 0;
    this.paperG = 0;
    this.paperB = 0;
    this.swatchR = 0;
    this.swatchG = 0;
    this.swatchB = 0;
  }

  /** Accumulate one rectified frame from `extractor.lastRectified()` (~0.15 ms). */
  addFrame(
    srcR: Float32Array,
    srcG: Float32Array,
    srcB: Float32Array,
    occl: Uint8Array,
    bgW: number,
    paperRef: RgbColor,
    swatchInk: RgbColor,
  ): void {
    const w = this.width;
    const h = this.height;
    const sumR = this.sumR;
    const sumG = this.sumG;
    const sumB = this.sumB;
    const counts = this.counts;
    const allR = this.allR;
    const allG = this.allG;
    const allB = this.allB;

    for (let y = 0; y < h; y++) {
      const bRow = (y >> 1) * bgW;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const i = row + x;
        const r = srcR[i];
        const g = srcG[i];
        const b = srcB[i];
        allR[i] += r;
        allG[i] += g;
        allB[i] += b;
        if (!occl[bRow + (x >> 1)]) {
          sumR[i] += r;
          sumG[i] += g;
          sumB[i] += b;
          counts[i]++;
        }
      }
    }

    this.paperR += paperRef.r;
    this.paperG += paperRef.g;
    this.paperB += paperRef.b;
    this.swatchR += swatchInk.r;
    this.swatchG += swatchInk.g;
    this.swatchB += swatchInk.b;
    this.frameCount++;
  }

  /** Compute the temporal average and extract crisp ink from the averaged canvas. */
  finalize(extractor: CardInkExtractor, outRgba?: Uint8ClampedArray): BurstCaptureResult | null {
    const fc = this.frameCount;
    if (fc === 0) return null;

    const n = this.width * this.height;
    const invAll = 1 / fc;
    const avgR = this.avgR;
    const avgG = this.avgG;
    const avgB = this.avgB;
    const counts = this.counts;

    for (let i = 0; i < n; i++) {
      const c = counts[i];
      if (c > 0) {
        const inv = 1 / c;
        avgR[i] = this.sumR[i] * inv;
        avgG[i] = this.sumG[i] * inv;
        avgB[i] = this.sumB[i] * inv;
      } else {
        avgR[i] = this.allR[i] * invAll;
        avgG[i] = this.allG[i] * invAll;
        avgB[i] = this.allB[i] * invAll;
      }
    }

    const pr = Math.round(this.paperR * invAll);
    const pg = Math.round(this.paperG * invAll);
    const pb = Math.round(this.paperB * invAll);
    const sr = Math.round(this.swatchR * invAll);
    const sg = Math.round(this.swatchG * invAll);
    const sb = Math.round(this.swatchB * invAll);

    const avgPaper: RgbColor = { r: pr, g: pg, b: pb, hex: rgbToHex(pr, pg, pb) };
    const avgSwatch: RgbColor = { r: sr, g: sg, b: sb, hex: rgbToHex(sr, sg, sb) };

    const res = extractor.extractFromRectified(avgR, avgG, avgB, avgPaper, avgSwatch, outRgba);
    return { ...res, frameCount: fc };
  }
}

/**
 * Warp a rectified ink canvas back onto the perspective-tilted card in a 2D overlay canvas
 * using a subdivided distortion-aware triangle mesh (default 4x4 quads = 32 triangles).
 */
export function drawInkOverlayOnCard(
  ctx: CanvasRenderingContext2D,
  inkCanvas: HTMLCanvasElement,
  cam: ResolvedCamera,
  H: ArrayLike<number>,
  subdivs = 4,
): void {
  const sw = inkCanvas.width;
  const sh = inkCanvas.height;
  const stride = subdivs + 1;
  const pts: ([number, number] | null)[] = new Array(stride * stride);

  for (let gy = 0; gy <= subdivs; gy++) {
    const my = CARD_CANVAS.y + (gy / subdivs) * CARD_CANVAS.h;
    for (let gx = 0; gx <= subdivs; gx++) {
      const mx = CARD_CANVAS.x + (gx / subdivs) * CARD_CANVAS.w;
      pts[gy * stride + gx] = markerCellToPixel(cam, H, mx, my);
    }
  }

  const drawTri = (
    sx0: number,
    sy0: number,
    sx1: number,
    sy1: number,
    sx2: number,
    sy2: number,
    dx0: number,
    dy0: number,
    dx1: number,
    dy1: number,
    dx2: number,
    dy2: number,
  ) => {
    const denom = (sx1 - sx0) * (sy2 - sy0) - (sx2 - sx0) * (sy1 - sy0);
    if (Math.abs(denom) < 1e-6) return;
    const inv = 1 / denom;
    const a = ((dx1 - dx0) * (sy2 - sy0) - (dx2 - dx0) * (sy1 - sy0)) * inv;
    const b = ((dy1 - dy0) * (sy2 - sy0) - (dy2 - dy0) * (sy1 - sy0)) * inv;
    const c = ((sx1 - sx0) * (dx2 - dx0) - (sx2 - sx0) * (dx1 - dx0)) * inv;
    const d = ((sx1 - sx0) * (dy2 - dy0) - (sx2 - sx0) * (dy1 - dy0)) * inv;
    const e = dx0 - a * sx0 - c * sy0;
    const f = dy0 - b * sx0 - d * sy0;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(dx0, dy0);
    ctx.lineTo(dx1, dy1);
    ctx.lineTo(dx2, dy2);
    ctx.closePath();
    ctx.clip();
    ctx.setTransform(a, b, c, d, e, f);
    ctx.drawImage(inkCanvas, 0, 0);
    ctx.restore();
  };

  for (let gy = 0; gy < subdivs; gy++) {
    const sy0 = (gy / subdivs) * sh;
    const sy1 = ((gy + 1) / subdivs) * sh;
    for (let gx = 0; gx < subdivs; gx++) {
      const p00 = pts[gy * stride + gx];
      const p10 = pts[gy * stride + gx + 1];
      const p01 = pts[(gy + 1) * stride + gx];
      const p11 = pts[(gy + 1) * stride + gx + 1];
      if (!p00 || !p10 || !p01 || !p11) continue;
      const sx0 = (gx / subdivs) * sw;
      const sx1 = ((gx + 1) / subdivs) * sw;
      drawTri(sx0, sy0, sx1, sy0, sx1, sy1, p00[0], p00[1], p10[0], p10[1], p11[0], p11[1]);
      drawTri(sx0, sy0, sx1, sy1, sx0, sy1, p00[0], p00[1], p11[0], p11[1], p01[0], p01[1]);
    }
  }
}
