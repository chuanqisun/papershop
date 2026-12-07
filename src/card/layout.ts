/*
 * GRID paper card layout geometry (in 24x32 marker grid cell units) and
 * distortion-aware homography helpers for mapping between camera pixels and card buttons.
 *
 * Exact 1:1 coordinate match with docs/08-card-exp.html:
 *   SAFE area: x in [3.5, 20.5], y in [3.5, 28.5] (17 x 25 cells inside 1.5c inner quiet zone)
 *   Square buttons: 2.60 x 2.60 cells (9.8 x 9.8 mm on 4-up US Letter)
 */

import type { ResolvedCamera } from "../cv/tracker.ts";

export const CARD_GRID = {
  W: 24,
  H: 32,
  SAFE_X: 3.5,
  SAFE_Y: 3.5,
  SAFE_W: 17.0,
  SAFE_H: 25.0,
  BUTTON_SIZE: 2.6,
} as const;

/** Half-width ("radius") of a square card button in marker-cell units (1.30 cells). */
export const CARD_BUTTON_RADIUS_CELLS = CARD_GRID.BUTTON_SIZE * 0.5;
/** Expanded hold-retention radius (4x button radius = 5.20 cells) used to prevent accidental exits in hold modes. */
export const CARD_HOLD_EXIT_RADIUS_CELLS = CARD_BUTTON_RADIUS_CELLS * 4;

export type CardButtonId = "scan" | "stamp" | "scale" | "render" | "delete";

export type CardButtonDef = {
  id: CardButtonId;
  label: string;
  /** Top-left corner and size in marker cell coordinates. */
  x: number;
  y: number;
  w: number;
  h: number;
};

export type CardInkSwatchDef = {
  /** Circle center in marker cell coordinates. */
  cx: number;
  cy: number;
  /** Printed outer circle radius in marker cell coordinates. */
  radius: number;
  /** Fraction of radius used for ink color sampling (0.8 = inner 80%). */
  sampleRatio: number;
};

const S = CARD_GRID.BUTTON_SIZE;
const SX = CARD_GRID.SAFE_X;
const SY = CARD_GRID.SAFE_Y;
const SX2 = SX + CARD_GRID.SAFE_W; // 20.5
const SY2 = SY + CARD_GRID.SAFE_H; // 28.5

/** Top-left pen-fill circle used to sample the card's ink color. */
export const CARD_INK_SWATCH: CardInkSwatchDef = {
  cx: SX + S / 2, // 4.80
  cy: SY + S / 2, // 4.80
  radius: 0.78,
  sampleRatio: 0.8,
};

/** Blank paper reference region in the top bar next to the swatch (for shadow/white-balance normalization). */
export const CARD_PAPER_REF = {
  x: SX + S + 0.6, // 6.70
  y: SY + 0.55,    // 4.05
  w: 2.2,
  h: 1.5,
} as const;

/** Capture window between the top and bottom toolbars in marker cell units. */
export const CARD_CAPTURE_WINDOW = {
  x: SX,                          // 3.50
  y: SY + S,                      // 6.10
  w: CARD_GRID.SAFE_W,            // 17.00
  h: CARD_GRID.SAFE_H - 2 * S,    // 19.80
} as const;

/** Inner drawing canvas bounds in marker cell units (inset 0.42c from printed box walls). */
export const CARD_CANVAS = {
  x: SX + 0.42,                        // 3.92
  y: SY + S + 0.42,                    // 6.52
  w: CARD_GRID.SAFE_W - 0.84,          // 16.16
  h: CARD_GRID.SAFE_H - 2 * S - 0.84,  // 18.96
} as const;

/** The 5 interactive square buttons on the GRID paper card (bottom tray). */
export const CARD_BUTTONS: readonly CardButtonDef[] = [
  { id: "scan", label: "Scan", x: SX, y: SY2 - S, w: S, h: S },
  { id: "stamp", label: "Stamp", x: SX + S, y: SY2 - S, w: S, h: S },
  { id: "scale", label: "Scale", x: SX + 2 * S, y: SY2 - S, w: S, h: S },
  { id: "render", label: "Render", x: SX + 3 * S, y: SY2 - S, w: S, h: S },
  { id: "delete", label: "Layers", x: SX2 - S, y: SY2 - S, w: S, h: S },
];

/** Invert a row-major 3x3 matrix. Returns null if singular. */
export function invert3x3(m: ArrayLike<number>): Float64Array | null {
  const a00 = m[0], a01 = m[1], a02 = m[2];
  const a10 = m[3], a11 = m[4], a12 = m[5];
  const a20 = m[6], a21 = m[7], a22 = m[8];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;

  const inv = 1 / det;
  const out = new Float64Array(9);
  out[0] = c00 * inv;
  out[1] = -(a01 * a22 - a02 * a21) * inv;
  out[2] = (a01 * a12 - a02 * a11) * inv;
  out[3] = c01 * inv;
  out[4] = (a00 * a22 - a02 * a20) * inv;
  out[5] = -(a00 * a12 - a02 * a10) * inv;
  out[6] = c02 * inv;
  out[7] = -(a00 * a21 - a01 * a20) * inv;
  out[8] = (a00 * a11 - a01 * a10) * inv;
  return out;
}

function hasDistortion(cam: ResolvedCamera): boolean {
  return cam.k1 !== 0 || cam.k2 !== 0 || cam.p1 !== 0 || cam.p2 !== 0;
}

/** Return an ideal (zero-distortion) copy of `cam` for points already measured in an undistorted frame. */
export function stripDistortion(cam: ResolvedCamera): ResolvedCamera {
  return {
    fx: cam.fx,
    fy: cam.fy,
    cx: cam.cx,
    cy: cam.cy,
    k1: 0,
    k2: 0,
    p1: 0,
    p2: 0,
  };
}

/** Apply Brown-Conrady lens distortion to an undistorted pixel coordinate. */
export function distortPixel(cam: ResolvedCamera, u: number, v: number): [number, number] {
  if (!hasDistortion(cam)) return [u, v];
  const x = (u - cam.cx) / cam.fx;
  const y = (v - cam.cy) / cam.fy;
  const r2 = x * x + y * y;
  const rad = 1 + cam.k1 * r2 + cam.k2 * r2 * r2;
  const xd = x * rad + 2 * cam.p1 * x * y + cam.p2 * (r2 + 2 * x * x);
  const yd = y * rad + cam.p1 * (r2 + 2 * y * y) + 2 * cam.p2 * x * y;
  return [cam.cx + cam.fx * xd, cam.cy + cam.fy * yd];
}

/** Remove Brown-Conrady lens distortion from a raw camera pixel coordinate. */
export function undistortPixel(cam: ResolvedCamera, u: number, v: number): [number, number] {
  if (!hasDistortion(cam)) return [u, v];
  const xd = (u - cam.cx) / cam.fx;
  const yd = (v - cam.cy) / cam.fy;
  let x = xd;
  let y = yd;
  for (let i = 0; i < 6; i++) {
    const r2 = x * x + y * y;
    const rad = 1 + cam.k1 * r2 + cam.k2 * r2 * r2;
    const dx = 2 * cam.p1 * x * y + cam.p2 * (r2 + 2 * x * x);
    const dy = cam.p1 * (r2 + 2 * y * y) + 2 * cam.p2 * x * y;
    x = (xd - dx) / rad;
    y = (yd - dy) / rad;
  }
  return [cam.cx + cam.fx * x, cam.cy + cam.fy * y];
}

/** Project a marker-grid cell coordinate (mx, my) to a raw camera pixel (u, v). */
export function markerCellToPixel(cam: ResolvedCamera, H: ArrayLike<number>, mx: number, my: number): [number, number] | null {
  const w = H[6] * mx + H[7] * my + H[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return null;
  const u = (H[0] * mx + H[1] * my + H[2]) / w;
  const v = (H[3] * mx + H[4] * my + H[5]) / w;
  return distortPixel(cam, u, v);
}

/** Map a raw camera pixel (u, v) back into marker-grid cell coordinates (mx, my). */
export function pixelToMarkerCell(cam: ResolvedCamera, Hinv: ArrayLike<number>, u: number, v: number): [number, number] | null {
  const [uu, vv] = undistortPixel(cam, u, v);
  const w = Hinv[6] * uu + Hinv[7] * vv + Hinv[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return null;
  const mx = (Hinv[0] * uu + Hinv[1] * vv + Hinv[2]) / w;
  const my = (Hinv[3] * uu + Hinv[4] * vv + Hinv[5]) / w;
  return [mx, my];
}

/** Return the card button containing marker-cell coordinate (mx, my), or null. */
export function hitTestCardButton(mx: number, my: number): CardButtonDef | null {
  for (const btn of CARD_BUTTONS) {
    if (mx >= btn.x && mx <= btn.x + btn.w && my >= btn.y && my <= btn.y + btn.h) {
      return btn;
    }
  }
  return null;
}

/** Check whether marker-cell coordinate (mx, my) lies within `radiusCells` of `btn`'s center. */
export function isCellWithinButtonHoldRadius(
  mx: number,
  my: number,
  btn: CardButtonDef,
  radiusCells = CARD_HOLD_EXIT_RADIUS_CELLS,
): boolean {
  const cx = btn.x + btn.w * 0.5;
  const cy = btn.y + btn.h * 0.5;
  return Math.hypot(mx - cx, my - cy) <= radiusCells;
}
