/*
 * GRID paper card layout geometry (in 24x32 marker grid cell units) and
 * distortion-aware homography helpers for mapping between camera pixels and card buttons.
 *
 * Exact 1:1 coordinate match with docs/08-card-exp.html:
 *   SAFE area: x in [3.5, 20.5], y in [3.5, 28.5] (17 x 25 cells inside 1.5c inner quiet zone)
 *   Top-left ink swatch: tangent to SAFE_X & SAFE_Y (cx=4.34, cy=4.34, r=0.78)
 *   Bottom tray buttons (5x): equal gapless 3.75 x 3.75c (14.1 x 14.1 mm) square targets centered
 *     on the 5 icons (icons touch L/R/B quiet zones; 0.875c L/B/R button padding bleeds into quiet zones)
 *   Drawable canvas: flush to L/R quiet zones (3.5..20.5c), 2 mm gap below top circle, 6 mm gap above buttons
 */

import { HAND_LANDMARK, type HandDetection, type HandFrameResult } from "../cv/hand.ts";
import type { ResolvedCamera } from "../cv/tracker.ts";

/** Canonical 4-up US Letter card cell pitch (mm/cell), exact match with docs/08-card-exp.html. */
export const CARD_CELL_MM = 203.2 / 54; // 3.76296296 mm
const BTN_SW = 0.12;
const SWATCH_R = 0.78;
const ICON_VIS = 2.0;                         // 2.00 cells = 7.53 mm printed icon footprint
const BTN_SIZE = (17.0 - ICON_VIS) / 4;       // 3.75 cells = 14.11 mm (5 equal gapless squares, symmetric around x=12)
const BTN_PAD = (BTN_SIZE - ICON_VIS) * 0.5;  // 0.875c (3.29 mm) uniform icon padding (bleeds L/B/R into quiet zones)

export const CARD_GRID = {
  W: 24,
  H: 32,
  SAFE_X: 3.5,
  SAFE_Y: 3.5,
  SAFE_W: 17.0,
  SAFE_H: 25.0,
  BUTTON_W: BTN_SIZE,
  BUTTON_H: BTN_SIZE,
  BUTTON_SIZE: BTN_SIZE,
} as const;

/** Half-width ("radius") of a square card button in marker-cell units (1.875 cells). */
export const CARD_BUTTON_RADIUS_CELLS = CARD_GRID.BUTTON_SIZE * 0.5;
/** Expanded hold-retention radius (4x button radius = 7.50 cells) used to prevent accidental exits in hold modes. */
export const CARD_HOLD_EXIT_RADIUS_CELLS = CARD_BUTTON_RADIUS_CELLS * 4;

/** Marker ID range reserved for Programmable Global Menu cards (buttons A–E, see docs/08-card-exp.html). */
export const PROGRAMMABLE_CARD_MIN_ID = 32;
export const PROGRAMMABLE_CARD_MAX_ID = 36;
/** Hard-coded hold duration (ms) for Programmable E (Clear All) to prevent accidental triggers. */
export const PROGRAMMABLE_CLEAR_DWELL_MS = 3000;

export function isProgrammableCardId(markerId: number): boolean {
  return markerId >= PROGRAMMABLE_CARD_MIN_ID && markerId <= PROGRAMMABLE_CARD_MAX_ID;
}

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

const BS = CARD_GRID.BUTTON_SIZE; // 3.75c (14.11 mm)
const SX = CARD_GRID.SAFE_X;      // 3.50
const SY = CARD_GRID.SAFE_Y;      // 3.50
const SY2 = SY + CARD_GRID.SAFE_H; // 28.50
const TOP_BAR_BOT = SY + 2 * SWATCH_R + BTN_SW; // 5.18
const BTN_TRAY_X0 = SX - BTN_PAD;               // 2.625 (0.625c clear of left marker edge)
const BOT_TRAY_TOP = SY2 - ICON_VIS - BTN_PAD;  // 25.625 (bottom = 29.375, 0.625c clear of bottom marker)

// True drawable area gaps (matching docs/08-card-exp.html): flush L/R, 2 mm top gap, 6 mm bottom gap to top of buttons
const GAP_TOP_CELLS = 2.0 / CARD_CELL_MM;    // 0.5315c (2.0 mm)
const GAP_BOTTOM_CELLS = 6.0 / CARD_CELL_MM; // 1.5945c (6.0 mm)

/** Top-left pen-fill circle used to sample the card's ink color (outer stroke tangent to SAFE_X & SAFE_Y). */
export const CARD_INK_SWATCH: CardInkSwatchDef = {
  cx: SX + SWATCH_R + BTN_SW * 0.5, // 4.34
  cy: SY + SWATCH_R + BTN_SW * 0.5, // 4.34
  radius: SWATCH_R,
  sampleRatio: 0.8,
};

/** Blank paper reference region in the top bar next to the swatch (for shadow/white-balance normalization). */
export const CARD_PAPER_REF = {
  x: 6.2,
  y: 3.6,
  w: 2.6,
  h: 1.5,
} as const;

/** Inner drawing canvas bounds in marker cell units (flush L/R to quiet zones, 2 mm top gap, 6 mm bottom gap). */
export const CARD_CANVAS = {
  x: SX,                                                              // 3.5000 (flush left quiet zone)
  y: TOP_BAR_BOT + GAP_TOP_CELLS,                                     // 5.7115 (2.0 mm below swatch)
  w: CARD_GRID.SAFE_W,                                                // 17.0000 (63.97 mm)
  h: BOT_TRAY_TOP - TOP_BAR_BOT - GAP_TOP_CELLS - GAP_BOTTOM_CELLS,   // 18.3190 (68.93 mm)
} as const;

/** Capture viewfinder window in marker cell units (aligned with the true drawable area). */
export const CARD_CAPTURE_WINDOW = {
  x: CARD_CANVAS.x,
  y: CARD_CANVAS.y,
  w: CARD_CANVAS.w,
  h: CARD_CANVAS.h,
} as const;

/**
 * The 5 interactive buttons on the GRID paper card:
 * 5 equal gapless 3.75 x 3.75c (14.1 x 14.1 mm) squares centered on each icon,
 * with invisible L/B/R padding (0.875c) bleeding cleanly into the inner quiet zones.
 */
export const CARD_BUTTONS: readonly CardButtonDef[] = [
  { id: "scan", label: "Scan", x: BTN_TRAY_X0 + 0 * BS, y: BOT_TRAY_TOP, w: BS, h: BS },
  { id: "stamp", label: "Stamp", x: BTN_TRAY_X0 + 1 * BS, y: BOT_TRAY_TOP, w: BS, h: BS },
  { id: "scale", label: "Scale", x: BTN_TRAY_X0 + 2 * BS, y: BOT_TRAY_TOP, w: BS, h: BS },
  { id: "render", label: "Render", x: BTN_TRAY_X0 + 3 * BS, y: BOT_TRAY_TOP, w: BS, h: BS },
  { id: "delete", label: "Layers", x: BTN_TRAY_X0 + 4 * BS, y: BOT_TRAY_TOP, w: BS, h: BS },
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

/** Remove Brown-Conrady lens distortion from a raw camera pixel coordinate via Newton-Raphson. */
export function undistortPixel(cam: ResolvedCamera, u: number, v: number): [number, number] {
  if (!hasDistortion(cam)) return [u, v];
  const xd = (u - cam.cx) / cam.fx;
  const yd = (v - cam.cy) / cam.fy;
  const { k1, k2, p1, p2 } = cam;
  let x = xd;
  let y = yd;
  for (let i = 0; i < 8; i++) {
    const r2 = x * x + y * y;
    const rad = 1 + k1 * r2 + k2 * r2 * r2;
    const errX = x * rad + 2 * p1 * x * y + p2 * (r2 + 2 * x * x) - xd;
    const errY = y * rad + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y - yd;
    if (errX * errX + errY * errY < 1e-16) break;

    const dr = k1 + 2 * k2 * r2;
    const j00 = rad + 2 * x * x * dr + 2 * p1 * y + 6 * p2 * x;
    const j01 = 2 * x * y * dr + 2 * p1 * x + 2 * p2 * y;
    const j11 = rad + 2 * y * y * dr + 6 * p1 * y + 2 * p2 * x;
    const det = j00 * j11 - j01 * j01;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) break;

    const dx = (j11 * errX - j01 * errY) / det;
    const dy = (-j01 * errX + j00 * errY) / det;
    x -= dx;
    y -= dy;
    if (dx * dx + dy * dy < 1e-16) break;
  }
  return [cam.cx + cam.fx * x, cam.cy + cam.fy * y];
}

/**
 * Apply Brown-Conrady lens undistortion to all detected hand landmarks AFTER MediaPipe inference
 * and temporal smoothing, mapping raw camera pixel coordinates into ideal (undistorted) pixel space.
 */
export function undistortHandFrame(frame: HandFrameResult, cam: ResolvedCamera): HandFrameResult {
  if (!hasDistortion(cam) || frame.hands.length === 0) return frame;
  const invW = frame.width > 0 ? 1 / frame.width : 0;
  const invH = frame.height > 0 ? 1 / frame.height : 0;

  const hands: HandDetection[] = frame.hands.map((hand) => {
    const pixels = hand.pixels.map((pt) => {
      const [ux, uy] = undistortPixel(cam, pt.x, pt.y);
      return { x: ux, y: uy, z: pt.z };
    });
    const normalized = hand.normalized.map((lm, i) => ({
      ...lm,
      x: pixels[i].x * invW,
      y: pixels[i].y * invH,
    }));
    return {
      handedness: hand.handedness,
      score: hand.score,
      trackId: hand.trackId,
      normalized,
      pixels,
      indexTip: pixels[HAND_LANDMARK.INDEX_FINGER_TIP],
    };
  });

  return {
    hands,
    width: frame.width,
    height: frame.height,
    processMs: frame.processMs,
  };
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

/**
 * Return the card button containing marker-cell coordinate (mx, my), or null.
 * The 5 equal gapless 3.75 x 3.75c (14.1 x 14.1 mm) squares already include symmetric
 * quiet-zone bleed padding (0.875c) on the left, right, and bottom edges.
 */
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
