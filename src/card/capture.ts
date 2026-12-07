/*
 * Card Capture Mode: panning bounding-box scanner in canonical top-down desk coordinates.
 *
 * - Expands an axis-aligned bounding rectangle in canonical top-down desk millimeters as the
 *   user pans (or rotates) a card while holding the Capture button.
 * - On release, crops all extracted ink layers falling inside the bounding rectangle into a
 *   tightly trimmed, 1:1 physical-scale transparent canvas assigned to the card's ID.
 */

import { type DeskPlaneView, markerCellToDeskMm } from "./desk.ts";
import { CARD_CAPTURE_WINDOW } from "./layout.ts";

export type DeskBBox = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
};

export type CaptureSession = {
  markerId: number;
  startedAtMs: number;
  lastHoveredMs: number;
  lastCardSeenMs: number;
  bbox: DeskBBox;
  /** The locked top-down desk view frozen for the duration of this capture. */
  lockedView: DeskPlaneView;
  /** Optional snapshot of existing live pen ink on the card before scanning (for additive scanning). */
  baseContent?: CapturedCardContent;
  baseScale?: number;
};

export type DeskInkDrawable = {
  canvas: HTMLCanvasElement;
  x: number;
  y: number;
  widthMm: number;
  heightMm: number;
  rotation: number;
  scale: number;
  pixelated?: boolean;
};

export type CapturedCardContent = {
  markerId: number;
  canvas: HTMLCanvasElement;
  /** Representative ink color hex of the captured pixels. */
  hex: string;
  /** Physical width & height of the captured ink on the desk plane (millimeters). */
  widthMm: number;
  heightMm: number;
  inkPixels: number;
  capturedAtMs: number;
  /** When true, render with nearest-neighbor scaling (preserves crisp pixel-art edges). */
  pixelated?: boolean;
  /** Origin of this card content (scanned vs AI-rendered). */
  kind?: "scanned" | "rendered";
};

/**
 * Project the 4 corners of CARD_CAPTURE_WINDOW (between top & bottom toolbars) into canonical
 * top-down desk millimeters and return their axis-aligned bounding box.
 */
export function cardWindowDeskBBox(view: DeskPlaneView, markerH: ArrayLike<number>): DeskBBox | null {
  const x0 = CARD_CAPTURE_WINDOW.x;
  const y0 = CARD_CAPTURE_WINDOW.y;
  const x1 = x0 + CARD_CAPTURE_WINDOW.w;
  const y1 = y0 + CARD_CAPTURE_WINDOW.h;

  const c0 = markerCellToDeskMm(view, markerH, x0, y0);
  const c1 = markerCellToDeskMm(view, markerH, x1, y0);
  const c2 = markerCellToDeskMm(view, markerH, x1, y1);
  const c3 = markerCellToDeskMm(view, markerH, x0, y1);
  if (!c0 || !c1 || !c2 || !c3) return null;

  return {
    minX: Math.min(c0[0], c1[0], c2[0], c3[0]),
    minY: Math.min(c0[1], c1[1], c2[1], c3[1]),
    maxX: Math.max(c0[0], c1[0], c2[0], c3[0]),
    maxY: Math.max(c0[1], c1[1], c2[1], c3[1]),
  };
}

/** Expand `target` in place to contain `other` (smallest canonical top-down bounding rectangle). */
export function unionBBox(target: DeskBBox, other: DeskBBox): DeskBBox {
  target.minX = Math.min(target.minX, other.minX);
  target.minY = Math.min(target.minY, other.minY);
  target.maxX = Math.max(target.maxX, other.maxX);
  target.maxY = Math.max(target.maxY, other.maxY);
  return target;
}

/**
 * Composite all extracted ink drawables inside `bbox` into a tightly trimmed transparent canvas,
 * preserving exact 1:1 physical proportions (mm) and original ink colors.
 */
export function captureInkInBBox(
  markerId: number,
  bbox: DeskBBox,
  sources: readonly DeskInkDrawable[],
  pxPerMm: number,
  nowMs: number,
): CapturedCardContent | null {
  const rawW = bbox.maxX - bbox.minX;
  const rawH = bbox.maxY - bbox.minY;
  if (!(rawW > 1 && rawH > 1) || sources.length === 0) return null;

  // Render at high resolution (~2.5-3.5 px/mm, capped at 2048 px on longest edge for speed).
  const targetScale = Math.max(2.5, pxPerMm);
  const maxDim = Math.max(rawW, rawH) * targetScale;
  const scale = maxDim > 2048 ? 2048 / Math.max(rawW, rawH) : targetScale;
  const wPx = Math.max(1, Math.round(rawW * scale));
  const hPx = Math.max(1, Math.round(rawH * scale));

  const full = document.createElement("canvas");
  full.width = wPx;
  full.height = hPx;
  const fctx = full.getContext("2d", { willReadFrequently: true })!;

  for (const src of sources) {
    const sw = src.widthMm * src.scale;
    const sh = src.heightMm * src.scale;
    // Quick conservative AABB reject using diagonal half-extent
    const halfDiag = Math.hypot(sw, sh) * 0.5;
    if (
      src.x + halfDiag < bbox.minX ||
      src.x - halfDiag > bbox.maxX ||
      src.y + halfDiag < bbox.minY ||
      src.y - halfDiag > bbox.maxY
    ) {
      continue;
    }

    const cxPx = (src.x - bbox.minX) * scale;
    const cyPx = (src.y - bbox.minY) * scale;
    const drawW = sw * scale;
    const drawH = sh * scale;

    fctx.save();
    fctx.imageSmoothingEnabled = !src.pixelated;
    fctx.translate(cxPx, cyPx);
    fctx.rotate(src.rotation);
    fctx.drawImage(src.canvas, -drawW * 0.5, -drawH * 0.5, drawW, drawH);
    fctx.restore();
  }

  // Tight-trim transparent margins so the captured ink centers cleanly on the card while keeping 1:1 physical scale.
  const img = fctx.getImageData(0, 0, wPx, hPx).data;
  let minX = wPx;
  let minY = hPx;
  let maxX = -1;
  let maxY = -1;
  let inkPixels = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumA = 0;

  for (let y = 0; y < hPx; y++) {
    const row = y * wPx;
    for (let x = 0; x < wPx; x++) {
      const idx = (row + x) * 4;
      const a = img[idx + 3];
      if (a > 16) {
        inkPixels++;
        sumR += img[idx] * a;
        sumG += img[idx + 1] * a;
        sumB += img[idx + 2] * a;
        sumA += a;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (inkPixels === 0 || maxX < minX || maxY < minY) return null;

  const avgR = Math.round(sumR / sumA);
  const avgG = Math.round(sumG / sumA);
  const avgB = Math.round(sumB / sumA);
  const hex = `#${avgR.toString(16).padStart(2, "0")}${avgG.toString(16).padStart(2, "0")}${avgB.toString(16).padStart(2, "0")}`;

  const pad = 2;
  const tx0 = Math.max(0, minX - pad);
  const ty0 = Math.max(0, minY - pad);
  const tx1 = Math.min(wPx - 1, maxX + pad);
  const ty1 = Math.min(hPx - 1, maxY + pad);
  const tw = tx1 - tx0 + 1;
  const th = ty1 - ty0 + 1;

  const trimmed = document.createElement("canvas");
  trimmed.width = tw;
  trimmed.height = th;
  const tctx = trimmed.getContext("2d")!;
  tctx.drawImage(full, tx0, ty0, tw, th, 0, 0, tw, th);

  return {
    markerId,
    canvas: trimmed,
    hex,
    widthMm: tw / scale,
    heightMm: th / scale,
    inkPixels,
    capturedAtMs: nowMs,
    pixelated: sources.some((s) => s.pixelated),
    kind: "scanned",
  };
}

/**
 * Additive scan compositor: draws `overlay` (newly scanned content at 1:1 apparent size)
 * centered ABOVE `base` (existing card content at its apparent size `base.widthMm * baseScale`).
 */
export function compositeAdditiveContent(
  markerId: number,
  base: CapturedCardContent,
  baseScale: number,
  overlay: CapturedCardContent,
  pxPerMm: number,
  nowMs: number,
): CapturedCardContent {
  const baseW = base.widthMm * baseScale;
  const baseH = base.heightMm * baseScale;
  const outW = Math.max(baseW, overlay.widthMm);
  const outH = Math.max(baseH, overlay.heightMm);

  const targetScale = Math.max(2.5, pxPerMm);
  const maxDim = Math.max(outW, outH) * targetScale;
  const scale = maxDim > 2048 ? 2048 / Math.max(outW, outH) : targetScale;
  const wPx = Math.max(1, Math.round(outW * scale));
  const hPx = Math.max(1, Math.round(outH * scale));

  const combined = document.createElement("canvas");
  combined.width = wPx;
  combined.height = hPx;
  const cctx = combined.getContext("2d")!;

  // 1. Existing card content (bottom layer)
  const bwPx = baseW * scale;
  const bhPx = baseH * scale;
  cctx.imageSmoothingEnabled = !base.pixelated;
  cctx.drawImage(base.canvas, (wPx - bwPx) * 0.5, (hPx - bhPx) * 0.5, bwPx, bhPx);

  // 2. Newly scanned content (top layer — appears above existing content)
  const owPx = overlay.widthMm * scale;
  const ohPx = overlay.heightMm * scale;
  cctx.imageSmoothingEnabled = !overlay.pixelated;
  cctx.drawImage(overlay.canvas, (wPx - owPx) * 0.5, (hPx - ohPx) * 0.5, owPx, ohPx);

  return {
    markerId,
    canvas: combined,
    hex: overlay.hex,
    widthMm: wPx / scale,
    heightMm: hPx / scale,
    inkPixels: base.inkPixels + overlay.inkPixels,
    capturedAtMs: nowMs,
    pixelated: Boolean(base.pixelated || overlay.pixelated),
    kind: "scanned",
  };
}
