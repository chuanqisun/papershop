/*
 * In-browser camera intrinsics calibration using any printed 24x32 GRID card as the target.
 *
 * Includes:
 *   1. Exact card X-junction generator matching src/cv/wasm/spec.mjs + 00-header.wat ($build_junctions).
 *   2. 1-to-1 raw distorted saddle matcher requiring every expected junction for a given marker ID.
 *   3. Multi-frame stability gate + sub-pixel temporal averaging of stationary saddle positions.
 *   4. Zero-dependency Zhang closed-form initialization + block-sparse Levenberg-Marquardt bundle
 *      adjustment solving (fx, fy, cx, cy, k1, k2) across variable-ID multi-view observations.
 *   5. Per-webcam localStorage persistence keyed by camera deviceId / label and resolution.
 */

import type { CameraIntrinsics, Marker, ResolvedCamera } from "../cv/tracker.ts";
import { markerCellToPixel } from "./layout.ts";

export type Pt2 = [number, number];

/* ========================================================================== */
/* 1. Exact v2 marker X-junction lattice (mirrors src/cv/wasm/spec.mjs)       */
/* ========================================================================== */

const GRID_W = 24;
const GRID_H = 32;
const EDGES = { top: 20, right: 28, bottom: 20, left: 28 } as const;
const HALF_LEN = 48;
const INTERLEAVE = 19;

const SYNC_SEQ = Uint8Array.from("010101101011001100110100100101001001011001001101", (c) => (c === "1" ? 1 : 0));
const WHITEN_MASK = Uint8Array.from({ length: HALF_LEN }, (_, i) => (i & 1) ^ ((i >>> 2) & 1));
const GEN_ROWS = [
  0xc58a38d35cf7n,
  0x4a54e1e6b9een,
  0x5561538d73den,
  0xca82b74ae7bcn,
  0x548dee85cf78n,
  0xc9534d1b9ef8n,
  0xf3268a373df0n,
  0xc0514157541fn,
  0x416a12eea834n,
  0xc2dcb59d506an,
  0xc035a8774ecdn,
  0xc02340be9d92n,
] as const;

export type MarkerJunction = {
  /** Marker grid cell coordinate X in [1, 23]. */
  x: number;
  /** Marker grid cell coordinate Y in [1, 31]. */
  y: number;
  /** Centered world coordinate X (cells, origin at card center 12, 16). */
  wx: number;
  /** Centered world coordinate Y (cells, origin at card center 12, 16). */
  wy: number;
  /** Seam index 0=top, 1=right, 2=bottom, 3=left. */
  seam: number;
  /** Checkerboard polarity (+1 or -1). */
  polarity: 1 | -1;
};

const SEAM_LATTICE: readonly [number, number, number][] = (() => {
  const X0 = 1;
  const X1 = GRID_W - 1;
  const Y0 = 1;
  const Y1 = GRID_H - 1;
  const pts: [number, number, number][] = [];
  for (let x = X0; x <= X1; x++) pts.push([x, Y0, 0]);
  for (let y = Y0 + 1; y <= Y1; y++) pts.push([X1, y, 1]);
  for (let x = X1 - 1; x >= X0; x--) pts.push([x, Y1, 2]);
  for (let y = Y1 - 1; y > Y0; y--) pts.push([X0, y, 3]);
  return pts;
})();

const GRID_MAP: Uint16Array = (() => {
  const g = new Uint16Array(GRID_W * GRID_H);
  const set = (x: number, y: number, v: number) => {
    g[y * GRID_W + x] = v;
  };
  set(1, 0, 1);
  set(0, 1, 1);
  for (const [cx, cy] of [
    [GRID_W - 2, 0],
    [GRID_W - 2, GRID_H - 2],
    [0, GRID_H - 2],
  ]) {
    set(cx, cy, 1);
    set(cx + 1, cy + 1, 1);
  }
  let k = 0;
  const place = (ax: number, ay: number, bx: number, by: number) => {
    set(ax, ay, 2 + 2 * k);
    set(bx, by, 3 + 2 * k);
    k++;
  };
  for (let i = 0; i < EDGES.top; i++) place(2 + i, 0, 2 + i, 1);
  for (let i = 0; i < EDGES.right; i++) place(GRID_W - 1, 2 + i, GRID_W - 2, 2 + i);
  for (let i = 0; i < EDGES.bottom; i++) place(GRID_W - 3 - i, GRID_H - 1, GRID_W - 3 - i, GRID_H - 2);
  for (let i = 0; i < EDGES.left; i++) place(0, GRID_H - 3 - i, 1, GRID_H - 3 - i);
  return g;
})();

const junctionCache = new Map<number, readonly MarkerJunction[]>();

/** Return every exact border X-junction for a v2 marker ID (matches WASM $build_junctions). */
export function getMarkerJunctions(id: number): readonly MarkerJunction[] {
  const cached = junctionCache.get(id);
  if (cached) return cached;

  let cw = 0n;
  for (let i = 0; i < GEN_ROWS.length; i++) {
    if ((id >>> i) & 1) cw ^= GEN_ROWS[i];
  }
  const perim = new Uint8Array(HALF_LEN * 2);
  for (let k = 0; k < HALF_LEN; k++) {
    perim[2 * k] = SYNC_SEQ[k];
    const cwBit = Number((cw >> BigInt((INTERLEAVE * k) % HALF_LEN)) & 1n);
    perim[2 * k + 1] = cwBit ^ WHITEN_MASK[k];
  }

  const grid = new Uint8Array(GRID_W * GRID_H);
  for (let c = 0; c < GRID_W * GRID_H; c++) {
    const code = GRID_MAP[c];
    if (code < 2) {
      grid[c] = code;
    } else {
      const k = (code - 2) >>> 1;
      const bit = perim[k];
      grid[c] = code & 1 ? bit : bit ^ 1;
    }
  }

  const out: MarkerJunction[] = [];
  for (const [x, y, seam] of SEAM_LATTICE) {
    const g = (y - 1) * GRID_W + (x - 1);
    const a = grid[g];
    const b = grid[g + 1];
    const c = grid[g + GRID_W];
    const d = grid[g + GRID_W + 1];
    if (a === d && b === c && a !== b) {
      out.push({
        x,
        y,
        wx: x - GRID_W * 0.5,
        wy: y - GRID_H * 0.5,
        seam,
        polarity: a ? -1 : 1,
      });
    }
  }
  junctionCache.set(id, out);
  return out;
}

/* ========================================================================== */
/* 2. Raw distorted saddle matching & per-frame observation quality           */
/* ========================================================================== */

export type MatchedJunction = {
  junction: MarkerJunction;
  /** Predicted raw camera pixel from marker.H + distortion. */
  pred: Pt2;
  /** Matched raw sub-pixel saddle from tracker.debugSaddles(), or null if missing. */
  raw: Pt2 | null;
  /** Distance (px) between pred and raw when matched. */
  distPx: number;
};

export type CardPoseSummary = {
  /** Normalized card center in [0, 1] x [0, 1] of the raw camera frame. */
  cxNorm: number;
  cyNorm: number;
  /** Approximate tilt around Y axis (left/right, degrees; negative = tilted left). */
  tiltXDeg: number;
  /** Approximate tilt around X axis (up/down, degrees; negative = tilted up). */
  tiltYDeg: number;
  /** Total angle between card normal and camera optical axis (degrees). */
  tiltMagDeg: number;
  /** Outer 4 card corners in raw camera pixels: TL, TR, BR, BL. */
  corners: [Pt2, Pt2, Pt2, Pt2];
  /** Apparent card area fraction of the frame. */
  areaFrac: number;
  /** Average pixel width of one marker cell. */
  cellPx: number;
};

export type CardJunctionMatchResult = {
  markerId: number;
  expectedCount: number;
  matchedCount: number;
  /** True iff EVERY expected X-junction for this marker ID is cleanly matched inside the frame. */
  complete: boolean;
  /** Mean distance between H-predicted pixel and raw saddle across matched points. */
  meanMatchDistPx: number;
  /** Per-junction status (for drawing green/red dots on the calibration overlay). */
  items: MatchedJunction[];
  /** Pose and screen-coverage summary for guidance & novelty checks. */
  pose: CardPoseSummary;
};

const EDGE_MARGIN_PX = 8;

function polygonArea(pts: readonly Pt2[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s) * 0.5;
}

/**
 * Match every expected X-junction of `marker.id` to a unique raw (distorted) saddle
 * from `debugSaddles` (which the WASM tracker snapshots before undistortion).
 */
export function matchCardRawJunctions(
  marker: Marker,
  rawSaddles: Float32Array,
  cam: ResolvedCamera,
  frameW: number,
  frameH: number,
): CardJunctionMatchResult | null {
  const junctions = getMarkerJunctions(marker.id);
  if (junctions.length === 0) return null;

  const cTL = markerCellToPixel(cam, marker.H, 0, 0);
  const cTR = markerCellToPixel(cam, marker.H, GRID_W, 0);
  const cBR = markerCellToPixel(cam, marker.H, GRID_W, GRID_H);
  const cBL = markerCellToPixel(cam, marker.H, 0, GRID_H);
  if (!cTL || !cTR || !cBR || !cBL) return null;

  const corners: [Pt2, Pt2, Pt2, Pt2] = [cTL, cTR, cBR, cBL];
  const topLen = Math.hypot(cTR[0] - cTL[0], cTR[1] - cTL[1]);
  const botLen = Math.hypot(cBR[0] - cBL[0], cBR[1] - cBL[1]);
  const leftLen = Math.hypot(cBL[0] - cTL[0], cBL[1] - cTL[1]);
  const rightLen = Math.hypot(cBR[0] - cTR[0], cBR[1] - cTR[1]);
  const cellPx = Math.max(2, ((topLen + botLen) / (2 * GRID_W) + (leftLen + rightLen) / (2 * GRID_H)) * 0.5);

  const center = markerCellToPixel(cam, marker.H, GRID_W * 0.5, GRID_H * 0.5) ?? [
    (cTL[0] + cTR[0] + cBR[0] + cBL[0]) * 0.25,
    (cTL[1] + cTR[1] + cBR[1] + cBL[1]) * 0.25,
  ];
  const areaFrac = polygonArea(corners) / Math.max(1, frameW * frameH);

  // Orient card normal toward +Z so tilt angles are consistent.
  let nx = marker.R[2];
  let ny = marker.R[5];
  let nz = marker.R[8];
  const nLen = Math.hypot(nx, ny, nz);
  if (nLen > 1e-6) {
    nx /= nLen;
    ny /= nLen;
    nz /= nLen;
    if (nz < 0) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
  } else {
    nx = 0;
    ny = 0;
    nz = 1;
  }
  const tiltXDeg = (Math.atan2(nx, nz) * 180) / Math.PI;
  const tiltYDeg = (Math.atan2(ny, nz) * 180) / Math.PI;
  const tiltMagDeg = (Math.acos(Math.max(-1, Math.min(1, nz))) * 180) / Math.PI;

  // Search radius around H-predicted raw pixel: wide enough to survive radial distortion
  // during initial uncalibrated pass, but strictly smaller than half a cell so neighbors never collide.
  const searchRadius = Math.max(3.5, Math.min(11, cellPx * 0.42));
  const searchR2 = searchRadius * searchRadius;
  const nSaddles = rawSaddles.length >>> 1;

  // Build candidate best-match per junction, then greedily assign closest pairs 1-to-1.
  type Candidate = { jIdx: number; sIdx: number; d2: number };
  const predicted: (Pt2 | null)[] = new Array(junctions.length).fill(null);
  const candidates: Candidate[] = [];

  for (let j = 0; j < junctions.length; j++) {
    const junc = junctions[j];
    const p = markerCellToPixel(cam, marker.H, junc.x, junc.y);
    if (!p) continue;
    predicted[j] = p;
    if (
      p[0] < EDGE_MARGIN_PX ||
      p[0] > frameW - EDGE_MARGIN_PX ||
      p[1] < EDGE_MARGIN_PX ||
      p[1] > frameH - EDGE_MARGIN_PX
    ) {
      continue;
    }
    let bestS = -1;
    let bestD2 = searchR2;
    for (let s = 0; s < nSaddles; s++) {
      const dx = rawSaddles[s * 2] - p[0];
      const dy = rawSaddles[s * 2 + 1] - p[1];
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestS = s;
      }
    }
    if (bestS >= 0) {
      candidates.push({ jIdx: j, sIdx: bestS, d2: bestD2 });
    }
  }

  candidates.sort((a, b) => a.d2 - b.d2);
  const usedSaddle = new Uint8Array(nSaddles);
  const assignedSaddle = new Int32Array(junctions.length).fill(-1);
  const assignedDist = new Float64Array(junctions.length).fill(Infinity);

  for (const c of candidates) {
    if (assignedSaddle[c.jIdx] !== -1 || usedSaddle[c.sIdx]) continue;
    assignedSaddle[c.jIdx] = c.sIdx;
    assignedDist[c.jIdx] = Math.sqrt(c.d2);
    usedSaddle[c.sIdx] = 1;
  }

  const items: MatchedJunction[] = [];
  let matchedCount = 0;
  let distSum = 0;
  for (let j = 0; j < junctions.length; j++) {
    const pred = predicted[j] ?? [0, 0];
    const sIdx = assignedSaddle[j];
    if (sIdx >= 0) {
      matchedCount++;
      distSum += assignedDist[j];
      items.push({
        junction: junctions[j],
        pred,
        raw: [rawSaddles[sIdx * 2], rawSaddles[sIdx * 2 + 1]],
        distPx: assignedDist[j],
      });
    } else {
      items.push({
        junction: junctions[j],
        pred,
        raw: null,
        distPx: Infinity,
      });
    }
  }

  return {
    markerId: marker.id,
    expectedCount: junctions.length,
    matchedCount,
    complete: matchedCount === junctions.length,
    meanMatchDistPx: matchedCount > 0 ? distSum / matchedCount : Infinity,
    items,
    pose: {
      cxNorm: Math.max(0, Math.min(1, center[0] / Math.max(1, frameW))),
      cyNorm: Math.max(0, Math.min(1, center[1] / Math.max(1, frameH))),
      tiltXDeg,
      tiltYDeg,
      tiltMagDeg,
      corners,
      areaFrac,
      cellPx,
    },
  };
}

/* ========================================================================== */
/* 3. Calibration views, guided targets & stability accumulator               */
/* ========================================================================== */

export type CalibrationView = {
  id: number;
  markerId: number;
  targetSlotId: string | null;
  /** Centered card world points (cells). */
  world: Pt2[];
  /** Sub-pixel raw distorted image points (pixels). */
  image: Pt2[];
  pose: CardPoseSummary;
  /** Averaged frame count used for this sample. */
  averagedFrames: number;
};

export type CalibrationTargetSlot = {
  id: string;
  label: string;
  instruction: string;
  /** 3x3 coverage grid cell (col 0..2, row 0..2). */
  gridCol: number;
  gridRow: number;
  /** Suggested normalized screen center. */
  targetX: number;
  targetY: number;
  /** Suggested tilt for ghost wireframe preview (degrees). */
  previewTiltX: number;
  previewTiltY: number;
  /** Predicate checking if a card pose fulfills this calibration target. */
  matches: (pose: CardPoseSummary) => boolean;
};

function inZone(pose: CardPoseSummary, col: number, row: number): boolean {
  const c = pose.cxNorm < 0.36 ? 0 : pose.cxNorm > 0.64 ? 2 : 1;
  const r = pose.cyNorm < 0.36 ? 0 : pose.cyNorm > 0.64 ? 2 : 1;
  return c === col && r === row;
}

export const CALIBRATION_TARGETS: readonly CalibrationTargetSlot[] = [
  {
    id: "center-flat",
    label: "Center · Flat",
    instruction: "Hold the card flat near the center until all dots turn green",
    gridCol: 1,
    gridRow: 1,
    targetX: 0.5,
    targetY: 0.5,
    previewTiltX: 0,
    previewTiltY: 0,
    matches: (p) => inZone(p, 1, 1) && p.tiltMagDeg < 22,
  },
  {
    id: "center-tilt-left",
    label: "Center · Tilt Left",
    instruction: "Tilt the card ~30° to the left near the center",
    gridCol: 1,
    gridRow: 1,
    targetX: 0.5,
    targetY: 0.5,
    previewTiltX: -32,
    previewTiltY: 0,
    matches: (p) => inZone(p, 1, 1) && p.tiltXDeg <= -16,
  },
  {
    id: "center-tilt-right",
    label: "Center · Tilt Right",
    instruction: "Tilt the card ~30° to the right near the center",
    gridCol: 1,
    gridRow: 1,
    targetX: 0.5,
    targetY: 0.5,
    previewTiltX: 32,
    previewTiltY: 0,
    matches: (p) => inZone(p, 1, 1) && p.tiltXDeg >= 16,
  },
  {
    id: "center-tilt-up",
    label: "Center · Tilt Up",
    instruction: "Tilt the top of the card ~30° away/up near the center",
    gridCol: 1,
    gridRow: 1,
    targetX: 0.5,
    targetY: 0.5,
    previewTiltX: 0,
    previewTiltY: -32,
    matches: (p) => inZone(p, 1, 1) && p.tiltYDeg <= -16,
  },
  {
    id: "center-tilt-down",
    label: "Center · Tilt Down",
    instruction: "Tilt the top of the card ~30° toward you/down near the center",
    gridCol: 1,
    gridRow: 1,
    targetX: 0.5,
    targetY: 0.5,
    previewTiltX: 0,
    previewTiltY: 32,
    matches: (p) => inZone(p, 1, 1) && p.tiltYDeg >= 16,
  },
  {
    id: "corner-tl",
    label: "Top-Left Corner",
    instruction: "Move card into the Top-Left corner with a slight tilt (~20–30°)",
    gridCol: 0,
    gridRow: 0,
    targetX: 0.22,
    targetY: 0.24,
    previewTiltX: 22,
    previewTiltY: 18,
    matches: (p) => inZone(p, 0, 0),
  },
  {
    id: "corner-tr",
    label: "Top-Right Corner",
    instruction: "Move card into the Top-Right corner with a slight tilt (~20–30°)",
    gridCol: 2,
    gridRow: 0,
    targetX: 0.78,
    targetY: 0.24,
    previewTiltX: -22,
    previewTiltY: 18,
    matches: (p) => inZone(p, 2, 0),
  },
  {
    id: "corner-br",
    label: "Bottom-Right Corner",
    instruction: "Move card into the Bottom-Right corner with a slight tilt (~20–30°)",
    gridCol: 2,
    gridRow: 2,
    targetX: 0.78,
    targetY: 0.76,
    previewTiltX: -22,
    previewTiltY: -18,
    matches: (p) => inZone(p, 2, 2),
  },
  {
    id: "corner-bl",
    label: "Bottom-Left Corner",
    instruction: "Move card into the Bottom-Left corner with a slight tilt (~20–30°)",
    gridCol: 0,
    gridRow: 2,
    targetX: 0.22,
    targetY: 0.76,
    previewTiltX: 22,
    previewTiltY: -18,
    matches: (p) => inZone(p, 0, 2),
  },
  {
    id: "edge-top",
    label: "Top Edge · Tilted",
    instruction: "Move tilted card to the Top edge of the frame",
    gridCol: 1,
    gridRow: 0,
    targetX: 0.5,
    targetY: 0.22,
    previewTiltX: 0,
    previewTiltY: 26,
    matches: (p) => inZone(p, 1, 0),
  },
  {
    id: "edge-bottom",
    label: "Bottom Edge · Tilted",
    instruction: "Move tilted card to the Bottom edge of the frame",
    gridCol: 1,
    gridRow: 2,
    targetX: 0.5,
    targetY: 0.78,
    previewTiltX: 0,
    previewTiltY: -26,
    matches: (p) => inZone(p, 1, 2),
  },
  {
    id: "edge-side",
    label: "Side Edge · Tilted",
    instruction: "Move tilted card to the Left or Right edge of the frame",
    gridCol: 0,
    gridRow: 1,
    targetX: 0.2,
    targetY: 0.5,
    previewTiltX: 26,
    previewTiltY: 0,
    matches: (p) => inZone(p, 0, 1) || inZone(p, 2, 1),
  },
];

export type TiltDiversity = {
  left: boolean;
  right: boolean;
  up: boolean;
  down: boolean;
  tiltedCount: number;
};

export function computeTiltDiversity(views: readonly CalibrationView[]): TiltDiversity {
  let left = false;
  let right = false;
  let up = false;
  let down = false;
  let tiltedCount = 0;
  for (const v of views) {
    if (v.pose.tiltXDeg <= -14) left = true;
    if (v.pose.tiltXDeg >= 14) right = true;
    if (v.pose.tiltYDeg <= -14) up = true;
    if (v.pose.tiltYDeg >= 14) down = true;
    if (v.pose.tiltMagDeg >= 14) tiltedCount++;
  }
  return { left, right, up, down, tiltedCount };
}

export function isPoseNovel(pose: CardPoseSummary, existing: readonly CalibrationView[]): boolean {
  for (const v of existing) {
    const dc = Math.hypot(pose.cxNorm - v.pose.cxNorm, pose.cyNorm - v.pose.cyNorm);
    const dt = Math.hypot(pose.tiltXDeg - v.pose.tiltXDeg, pose.tiltYDeg - v.pose.tiltYDeg);
    const ds = Math.abs(Math.sqrt(pose.areaFrac) - Math.sqrt(v.pose.areaFrac));
    if (dc < 0.11 && dt < 11 && ds < 0.08) {
      return false;
    }
  }
  return true;
}

export function pickMatchingTargetSlot(
  pose: CardPoseSummary,
  completedSlotIds: ReadonlySet<string>,
  preferredSlot: CalibrationTargetSlot | null,
): CalibrationTargetSlot | null {
  if (preferredSlot && !completedSlotIds.has(preferredSlot.id) && preferredSlot.matches(pose)) {
    return preferredSlot;
  }
  for (const slot of CALIBRATION_TARGETS) {
    if (!completedSlotIds.has(slot.id) && slot.matches(pose)) {
      return slot;
    }
  }
  return null;
}

/** Tracks frame-to-frame card stillness and averages raw saddle positions once stable. */
export class CardStabilityGate {
  readonly holdDurationMs: number;
  readonly minFrames: number;
  readonly maxDriftPx: number;
  readonly maxStepPx: number;

  private markerId: number | null = null;
  private startMs = 0;
  private anchorCorners: [Pt2, Pt2, Pt2, Pt2] | null = null;
  private prevCorners: [Pt2, Pt2, Pt2, Pt2] | null = null;
  private frames: { world: Pt2[]; image: Pt2[]; pose: CardPoseSummary }[] = [];
  private lastJitterPx = 0;

  constructor(opts: { holdDurationMs?: number; minFrames?: number; maxDriftPx?: number; maxStepPx?: number } = {}) {
    this.holdDurationMs = opts.holdDurationMs ?? 480;
    this.minFrames = opts.minFrames ?? 6;
    this.maxDriftPx = opts.maxDriftPx ?? 2.6;
    this.maxStepPx = opts.maxStepPx ?? 1.6;
  }

  reset(): void {
    this.markerId = null;
    this.startMs = 0;
    this.anchorCorners = null;
    this.prevCorners = null;
    this.frames = [];
    this.lastJitterPx = 0;
  }

  get jitterPx(): number {
    return this.lastJitterPx;
  }

  /**
   * Feed one complete card observation. Returns progress in [0, 1] and an averaged
   * observation once the card has stayed still for `holdDurationMs` & `minFrames`.
   */
  update(
    match: CardJunctionMatchResult,
    nowMs: number,
  ): { progress: number; jitterPx: number; ready: { world: Pt2[]; image: Pt2[]; pose: CardPoseSummary; averagedFrames: number } | null } {
    const corners = match.pose.corners;
    const world: Pt2[] = [];
    const image: Pt2[] = [];
    for (const item of match.items) {
      if (!item.raw) {
        this.reset();
        return { progress: 0, jitterPx: Infinity, ready: null };
      }
      world.push([item.junction.wx, item.junction.wy]);
      image.push([item.raw[0], item.raw[1]]);
    }

    const maxCornerDist = (a: [Pt2, Pt2, Pt2, Pt2], b: [Pt2, Pt2, Pt2, Pt2]) => {
      let m = 0;
      for (let i = 0; i < 4; i++) {
        const d = Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]);
        if (d > m) m = d;
      }
      return m;
    };

    if (this.markerId !== match.markerId || !this.anchorCorners || !this.prevCorners) {
      this.markerId = match.markerId;
      this.startMs = nowMs;
      this.anchorCorners = corners;
      this.prevCorners = corners;
      this.frames = [{ world, image, pose: match.pose }];
      this.lastJitterPx = 0;
      return { progress: 0, jitterPx: 0, ready: null };
    }

    const stepPx = maxCornerDist(corners, this.prevCorners);
    const driftPx = maxCornerDist(corners, this.anchorCorners);
    this.lastJitterPx = Math.max(stepPx, driftPx);

    if (stepPx > this.maxStepPx || driftPx > this.maxDriftPx) {
      // Restart stillness window from current position.
      this.startMs = nowMs;
      this.anchorCorners = corners;
      this.prevCorners = corners;
      this.frames = [{ world, image, pose: match.pose }];
      return { progress: 0, jitterPx: this.lastJitterPx, ready: null };
    }

    this.prevCorners = corners;
    this.frames.push({ world, image, pose: match.pose });
    if (this.frames.length > 24) this.frames.shift();

    const elapsed = nowMs - this.startMs;
    const progress = Math.max(0, Math.min(1, Math.min(elapsed / this.holdDurationMs, this.frames.length / this.minFrames)));

    if (elapsed >= this.holdDurationMs && this.frames.length >= this.minFrames) {
      // Average the last up to 6 stationary frames for sub-pixel noise reduction.
      const tail = this.frames.slice(-Math.min(6, this.frames.length));
      const nPts = tail[0].image.length;
      const avgImg: Pt2[] = new Array(nPts);
      for (let j = 0; j < nPts; j++) {
        let sx = 0;
        let sy = 0;
        for (const f of tail) {
          sx += f.image[j][0];
          sy += f.image[j][1];
        }
        avgImg[j] = [sx / tail.length, sy / tail.length];
      }
      const latest = tail[tail.length - 1];
      const ready = {
        world: latest.world,
        image: avgImg,
        pose: latest.pose,
        averagedFrames: tail.length,
      };
      this.reset();
      return { progress: 1, jitterPx: this.lastJitterPx, ready };
    }

    return { progress, jitterPx: this.lastJitterPx, ready: null };
  }
}

/* ========================================================================== */
/* 4. Zhang + Block-Sparse Levenberg-Marquardt Intrinsics Solver              */
/* ========================================================================== */

function solveLinear(A_in: number[][], b_in: number[]): number[] {
  const n = b_in.length;
  const A = A_in.map((r) => r.slice());
  const b = b_in.slice();
  for (let i = 0; i < n; i++) {
    let m = i;
    for (let r = i + 1; r < n; r++) {
      if (Math.abs(A[r][i]) > Math.abs(A[m][i])) m = r;
    }
    [A[i], A[m]] = [A[m], A[i]];
    [b[i], b[m]] = [b[m], b[i]];
    const p = A[i][i];
    if (!Number.isFinite(p) || Math.abs(p) < 1e-30) throw new Error("singular linear system");
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / p;
      if (f === 0) continue;
      for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
      b[r] -= f * b[i];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c];
    x[i] = s / A[i][i];
  }
  return x;
}

function mul3(a: readonly number[], b: readonly number[]): number[] {
  const o = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return o;
}

/** Normalized DLT homography (world -> image). */
function fitHomography(world: readonly Pt2[], img: readonly Pt2[]): number[] {
  const norm = (pts: readonly Pt2[]) => {
    let mx = 0;
    let my = 0;
    for (const [x, y] of pts) {
      mx += x;
      my += y;
    }
    mx /= pts.length;
    my /= pts.length;
    let d = 0;
    for (const [x, y] of pts) d += Math.hypot(x - mx, y - my);
    const s = (Math.SQRT2 * pts.length) / Math.max(1e-9, d);
    return { p: pts.map(([x, y]): Pt2 => [(x - mx) * s, (y - my) * s]), s, mx, my };
  };
  const nw = norm(world);
  const ni = norm(img);
  const A = Array.from({ length: 8 }, () => new Array<number>(8).fill(0));
  const b = new Array<number>(8).fill(0);
  for (let k = 0; k < world.length; k++) {
    const [X, Y] = nw.p[k];
    const [u, v] = ni.p[k];
    const r1 = [X, Y, 1, 0, 0, 0, -u * X, -u * Y];
    const r2 = [0, 0, 0, X, Y, 1, -v * X, -v * Y];
    for (let i = 0; i < 8; i++) {
      b[i] += r1[i] * u + r2[i] * v;
      for (let j = 0; j < 8; j++) A[i][j] += r1[i] * r1[j] + r2[i] * r2[j];
    }
  }
  const h = solveLinear(A, b);
  const Hn = [...h, 1];
  const Tw = [nw.s, 0, -nw.s * nw.mx, 0, nw.s, -nw.s * nw.my, 0, 0, 1];
  const TiInv = [1 / ni.s, 0, ni.mx, 0, 1 / ni.s, ni.my, 0, 0, 1];
  const H = mul3(TiInv, mul3(Hn, Tw));
  const scale = Math.abs(H[8]) > 1e-12 ? H[8] : 1;
  return H.map((v) => v / scale);
}

/** Eigenvector corresponding to the smallest eigenvalue of a symmetric matrix (Jacobi). */
function smallestEigenvector(S: number[][]): number[] {
  const n = S.length;
  const A = S.map((r) => r.slice());
  const V: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j): number => (i === j ? 1 : 0)));
  for (let it = 0; it < 120; it++) {
    let p = 0;
    let q = 1;
    let mo = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (Math.abs(A[i][j]) > mo) {
          mo = Math.abs(A[i][j]);
          p = i;
          q = j;
        }
      }
    }
    if (mo < 1e-14) break;
    const tau = (A[q][q] - A[p][p]) / (2 * A[p][q]);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;
    for (let k = 0; k < n; k++) {
      const akp = A[k][p];
      const akq = A[k][q];
      A[k][p] = c * akp - s * akq;
      A[k][q] = s * akp + c * akq;
    }
    for (let k = 0; k < n; k++) {
      const apk = A[p][k];
      const aqk = A[q][k];
      A[p][k] = c * apk - s * aqk;
      A[q][k] = s * apk + c * aqk;
    }
    for (let k = 0; k < n; k++) {
      const vkp = V[k][p];
      const vkq = V[k][q];
      V[k][p] = c * vkp - s * vkq;
      V[k][q] = s * vkp + c * vkq;
    }
  }
  let m = 0;
  for (let i = 1; i < n; i++) if (A[i][i] < A[m][m]) m = i;
  return V.map((r) => r[m]);
}

function rodrigues(rx: number, ry: number, rz: number): number[] {
  const th = Math.hypot(rx, ry, rz);
  if (th < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const x = rx / th;
  const y = ry / th;
  const z = rz / th;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const C = 1 - c;
  return [
    c + x * x * C,
    x * y * C - z * s,
    x * z * C + y * s,
    y * x * C + z * s,
    c + y * y * C,
    y * z * C - x * s,
    z * x * C - y * s,
    z * y * C + x * s,
    c + z * z * C,
  ];
}

function rotToRvec(R: readonly number[]): [number, number, number] {
  const tr = R[0] + R[4] + R[8];
  const th = Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2)));
  if (th < 1e-9) return [0, 0, 0];
  const k = th / (2 * Math.sin(th));
  return [(R[7] - R[5]) * k, (R[2] - R[6]) * k, (R[3] - R[1]) * k];
}

/** Conditioned Zhang closed-form intrinsics initialization from per-view homographies. */
function zhangInitK(Hs: readonly number[][], w: number, h: number): { fx: number; fy: number; cx: number; cy: number } {
  const s = 1 / Math.max(w, h);
  const T = [s, 0, -w * 0.5 * s, 0, s, -h * 0.5 * s, 0, 0, 1];
  const v = (H: readonly number[], i: number, j: number) => {
    const hi = [H[i], H[3 + i], H[6 + i]];
    const hj = [H[j], H[3 + j], H[6 + j]];
    return [
      hi[0] * hj[0],
      hi[0] * hj[1] + hi[1] * hj[0],
      hi[1] * hj[1],
      hi[2] * hj[0] + hi[0] * hj[2],
      hi[2] * hj[1] + hi[1] * hj[2],
      hi[2] * hj[2],
    ];
  };
  const S = Array.from({ length: 6 }, () => new Array<number>(6).fill(0));
  const add = (row: readonly number[]) => {
    for (let a = 0; a < 6; a++) {
      for (let b = 0; b < 6; b++) S[a][b] += row[a] * row[b];
    }
  };
  for (const H of Hs) {
    const Hn = mul3(T, H);
    add(v(Hn, 0, 1));
    const a = v(Hn, 0, 0);
    const b = v(Hn, 1, 1);
    add(a.map((x, i) => x - b[i]));
  }
  const b = smallestEigenvector(S);
  const [B11, B12, B22, B13, B23, B33] = b;
  const den = B11 * B22 - B12 * B12;
  const fallback = { fx: w * 0.85, fy: w * 0.85, cx: w * 0.5, cy: h * 0.5 };
  if (!Number.isFinite(den) || Math.abs(den) < 1e-18 || Math.abs(B11) < 1e-18) return fallback;

  const cyN = (B12 * B13 - B11 * B23) / den;
  const lam = B33 - (B13 * B13 + cyN * (B12 * B13 - B11 * B23)) / B11;
  const fxN = Math.sqrt(Math.abs(lam / B11));
  const fyN = Math.sqrt(Math.abs((lam * B11) / den));
  const cxN = (-B13 * fxN * fxN) / lam;

  const fx = fxN / s;
  const fy = fyN / s;
  const cx = cxN / s + w * 0.5;
  const cy = cyN / s + h * 0.5;

  if (
    ![fx, fy, cx, cy].every(Number.isFinite) ||
    fx < w * 0.3 ||
    fx > w * 4 ||
    fy < w * 0.3 ||
    fy > w * 4 ||
    fx / fy < 0.7 ||
    fx / fy > 1.4 ||
    cx < w * 0.2 ||
    cx > w * 0.8 ||
    cy < h * 0.2 ||
    cy > h * 0.8
  ) {
    return fallback;
  }
  return { fx, fy, cx, cy };
}

function decomposeExtrinsics(
  H: readonly number[],
  K: { fx: number; fy: number; cx: number; cy: number },
): { rvec: [number, number, number]; t: [number, number, number] } {
  const col = (c: number) => [(H[c] - K.cx * H[6 + c]) / K.fx, (H[3 + c] - K.cy * H[6 + c]) / K.fy, H[6 + c]];
  const a = col(0);
  const b = col(1);
  const t = col(2);
  const s = 2 / Math.max(1e-12, Math.hypot(a[0], a[1], a[2]) + Math.hypot(b[0], b[1], b[2]));
  let r1 = a.map((x) => x * s);
  let r2 = b.map((x) => x * s);
  let tt: [number, number, number] = [t[0] * s, t[1] * s, t[2] * s];
  if (tt[2] < 0) {
    r1 = r1.map((x) => -x);
    r2 = r2.map((x) => -x);
    tt = [-tt[0], -tt[1], -tt[2]];
  }
  const n1 = Math.hypot(r1[0], r1[1], r1[2]);
  r1 = r1.map((x) => x / n1);
  const dot = r1[0] * r2[0] + r1[1] * r2[1] + r1[2] * r2[2];
  r2 = r2.map((x, i) => x - dot * r1[i]);
  const n2 = Math.hypot(r2[0], r2[1], r2[2]);
  r2 = r2.map((x) => x / n2);
  const r3 = [r1[1] * r2[2] - r1[2] * r2[1], r1[2] * r2[0] - r1[0] * r2[2], r1[0] * r2[1] - r1[1] * r2[0]];
  const R = [r1[0], r2[0], r3[0], r1[1], r2[1], r3[1], r1[2], r2[2], r3[2]];
  return { rvec: rotToRvec(R), t: tt };
}

const NI = 6; // [fx, fy, cx, cy, k1, k2]

export type CalibrationSolveOptions = {
  fitK2?: boolean;
  /** Lock fy = fx (useful when tilt is mostly single-axis or views are few). */
  lockAspect?: boolean;
  maxIterations?: number;
};

export type CalibrationSolveResult = {
  intrinsics: CameraIntrinsics;
  rmsError: number;
  perViewRms: number[];
  hfovDeg: number;
  sampleCount: number;
  totalPoints: number;
};

type ViewData = { world: readonly Pt2[]; image: readonly Pt2[] };

function viewResiduals(
  fx: number,
  fy: number,
  cx: number,
  cy: number,
  k1: number,
  k2: number,
  rx: number,
  ry: number,
  rz: number,
  tx: number,
  ty: number,
  tz: number,
  view: ViewData,
  out: Float64Array,
  offset: number,
): void {
  const R = rodrigues(rx, ry, rz);
  const n = view.world.length;
  for (let j = 0; j < n; j++) {
    const X = view.world[j][0];
    const Y = view.world[j][1];
    const zc = R[6] * X + R[7] * Y + tz;
    const invZ = 1 / (Math.abs(zc) < 1e-6 ? (zc >= 0 ? 1e-6 : -1e-6) : zc);
    const x = (R[0] * X + R[1] * Y + tx) * invZ;
    const y = (R[3] * X + R[4] * Y + ty) * invZ;
    const r2 = x * x + y * y;
    const rad = 1 + r2 * (k1 + k2 * r2);
    out[offset + j * 2] = fx * x * rad + cx - view.image[j][0];
    out[offset + j * 2 + 1] = fy * y * rad + cy - view.image[j][1];
  }
}

function evalAllResiduals(theta: readonly number[], views: readonly ViewData[], viewOffsets: readonly number[], totalRes: number, lockAspect: boolean): Float64Array {
  const out = new Float64Array(totalRes);
  const fx = theta[0];
  const fy = lockAspect ? theta[0] : theta[1];
  const cx = theta[2];
  const cy = theta[3];
  const k1 = theta[4];
  const k2 = theta[5];
  for (let v = 0; v < views.length; v++) {
    const o = NI + 6 * v;
    viewResiduals(fx, fy, cx, cy, k1, k2, theta[o], theta[o + 1], theta[o + 2], theta[o + 3], theta[o + 4], theta[o + 5], views[v], out, viewOffsets[v]);
  }
  return out;
}

function refineLM(
  theta0: readonly number[],
  views: readonly ViewData[],
  freeMask: readonly boolean[],
  lockAspect: boolean,
  maxIterations: number,
): number[] {
  const V = views.length;
  const n = theta0.length;
  const viewOffsets: number[] = [];
  let totalRes = 0;
  for (let v = 0; v < V; v++) {
    viewOffsets.push(totalRes);
    totalRes += views[v].world.length * 2;
  }

  let theta = theta0.slice();
  if (lockAspect) theta[1] = theta[0];
  let r = evalAllResiduals(theta, views, viewOffsets, totalRes, lockAspect);
  let cost = 0;
  for (let i = 0; i < totalRes; i++) cost += r[i] * r[i];
  let lambda = 1e-3;

  // Reusable per-view Jacobian scratch buffers (exploiting block-diagonal extrinsic structure).
  const Ji: Float64Array[] = Array.from({ length: NI }, () => new Float64Array(totalRes));
  const maxViewRes = Math.max(...views.map((v) => v.world.length * 2));
  const Jv: Float64Array[] = Array.from({ length: 6 }, () => new Float64Array(maxViewRes));
  const rpBuf = new Float64Array(maxViewRes);
  const rmBuf = new Float64Array(maxViewRes);

  for (let it = 0; it < maxIterations; it++) {
    const A = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    const g = new Array<number>(n).fill(0);

    // 1. Intrinsics columns (0..5) via central difference.
    for (let i = 0; i < NI; i++) {
      const col = Ji[i];
      if (!freeMask[i]) {
        col.fill(0);
        continue;
      }
      const e = 1e-6 * Math.max(1, Math.abs(theta[i]));
      const tp = theta.slice();
      const tm = theta.slice();
      tp[i] += e;
      tm[i] -= e;
      if (lockAspect && i === 0) {
        tp[1] = tp[0];
        tm[1] = tm[0];
      }
      const rp = evalAllResiduals(tp, views, viewOffsets, totalRes, lockAspect);
      const rm = evalAllResiduals(tm, views, viewOffsets, totalRes, lockAspect);
      const inv2e = 0.5 / e;
      for (let k = 0; k < totalRes; k++) col[k] = (rp[k] - rm[k]) * inv2e;
    }

    // Intrinsics-intrinsics normal block + gradient.
    for (let a = 0; a < NI; a++) {
      if (!freeMask[a]) continue;
      let ga = 0;
      const ja = Ji[a];
      for (let k = 0; k < totalRes; k++) ga += ja[k] * r[k];
      g[a] = ga;
      for (let b = a; b < NI; b++) {
        if (!freeMask[b]) continue;
        let s = 0;
        const jb = Ji[b];
        for (let k = 0; k < totalRes; k++) s += ja[k] * jb[k];
        A[a][b] = A[b][a] = s;
      }
    }

    // 2. Per-view extrinsics blocks (only touch view v's residuals!).
    const fx = theta[0];
    const fy = lockAspect ? theta[0] : theta[1];
    const cx = theta[2];
    const cy = theta[3];
    const k1 = theta[4];
    const k2 = theta[5];

    for (let v = 0; v < V; v++) {
      const o = NI + 6 * v;
      const off = viewOffsets[v];
      const len = views[v].world.length * 2;
      const ext = [theta[o], theta[o + 1], theta[o + 2], theta[o + 3], theta[o + 4], theta[o + 5]];

      for (let p = 0; p < 6; p++) {
        const e = 1e-6 * Math.max(1, Math.abs(ext[p]));
        const ep = ext.slice();
        const em = ext.slice();
        ep[p] += e;
        em[p] -= e;
        viewResiduals(fx, fy, cx, cy, k1, k2, ep[0], ep[1], ep[2], ep[3], ep[4], ep[5], views[v], rpBuf, 0);
        viewResiduals(fx, fy, cx, cy, k1, k2, em[0], em[1], em[2], em[3], em[4], em[5], views[v], rmBuf, 0);
        const inv2e = 0.5 / e;
        const col = Jv[p];
        for (let k = 0; k < len; k++) col[k] = (rpBuf[k] - rmBuf[k]) * inv2e;
      }

      // View gradient + view-view block + intrinsics-view cross block.
      for (let p = 0; p < 6; p++) {
        const jp = Jv[p];
        let gp = 0;
        for (let k = 0; k < len; k++) gp += jp[k] * r[off + k];
        g[o + p] = gp;

        for (let q = p; q < 6; q++) {
          const jq = Jv[q];
          let s = 0;
          for (let k = 0; k < len; k++) s += jp[k] * jq[k];
          A[o + p][o + q] = A[o + q][o + p] = s;
        }
        for (let a = 0; a < NI; a++) {
          if (!freeMask[a]) continue;
          const ja = Ji[a];
          let s = 0;
          for (let k = 0; k < len; k++) s += ja[off + k] * jp[k];
          A[a][o + p] = A[o + p][a] = s;
        }
      }
    }

    let improved = false;
    for (let tries = 0; tries < 12; tries++) {
      const M = A.map((row, i) =>
        row.map((x, j) => (i === j ? (freeMask[i] ? x * (1 + lambda) + 1e-9 * lambda : 1) : x)),
      );
      let delta: number[];
      try {
        delta = solveLinear(M, g.map((x) => -x));
      } catch {
        lambda *= 10;
        continue;
      }
      const cand = theta.map((x, i) => x + (freeMask[i] ? delta[i] : 0));
      if (lockAspect) cand[1] = cand[0];
      const rc = evalAllResiduals(cand, views, viewOffsets, totalRes, lockAspect);
      let cc = 0;
      for (let i = 0; i < totalRes; i++) cc += rc[i] * rc[i];
      if (Number.isFinite(cc) && cc < cost) {
        const gain = cost - cc;
        theta = cand;
        r = rc;
        cost = cc;
        lambda = Math.max(lambda / 5, 1e-12);
        improved = true;
        if (gain < 1e-11 * Math.max(1, cost)) return theta;
        break;
      }
      lambda *= 5;
    }
    if (!improved) break;
  }

  return theta;
}

function computeRms(r: Float64Array, start = 0, len = r.length): number {
  let s = 0;
  for (let i = start; i < start + len; i++) s += r[i] * r[i];
  return Math.sqrt(s / Math.max(1, len / 2));
}

function isSaneIntrinsics(theta: readonly number[], width: number, height: number): boolean {
  const [fx, fy, cx, cy, k1, k2] = theta;
  if (![fx, fy, cx, cy, k1, k2].every(Number.isFinite)) return false;
  if (fx < width * 0.25 || fx > width * 4.5) return false;
  if (fy < width * 0.25 || fy > width * 4.5) return false;
  if (fx / fy < 0.8 || fx / fy > 1.25) return false;
  if (cx < width * 0.15 || cx > width * 0.85) return false;
  if (cy < height * 0.15 || cy > height * 0.85) return false;
  if (Math.abs(k1) > 1.5 || Math.abs(k2) > 3.0) return false;
  return true;
}

/**
 * Solve camera intrinsics (fx, fy, cx, cy, k1, k2) from multi-view card observations.
 * Uses staged Levenberg-Marquardt (first k1, then k1+k2) with automatic square-pixel fallback
 * if free fx/fy becomes ill-conditioned from low tilt variety along one axis.
 */
export function solveCameraCalibration(
  views: readonly Pick<CalibrationView, "world" | "image">[],
  width: number,
  height: number,
  options: CalibrationSolveOptions = {},
): CalibrationSolveResult {
  if (views.length < 3) {
    throw new Error(`Need at least 3 views to calibrate (have ${views.length})`);
  }
  const fitK2 = options.fitK2 ?? views.length >= 6;
  const maxIter = options.maxIterations ?? 80;

  const Hs = views.map((v) => fitHomography(v.world, v.image));
  const K0 = zhangInitK(Hs, width, height);

  const buildInitialTheta = (K: { fx: number; fy: number; cx: number; cy: number }) => {
    const theta = [K.fx, K.fy, K.cx, K.cy, 0, 0];
    for (const Hm of Hs) {
      const e = decomposeExtrinsics(Hm, K);
      theta.push(...e.rvec, ...e.t);
    }
    return theta;
  };

  const runStages = (lockAspect: boolean) => {
    const kStart = lockAspect ? { ...K0, fx: (K0.fx + K0.fy) * 0.5, fy: (K0.fx + K0.fy) * 0.5 } : K0;
    const t0 = buildInitialTheta(kStart);
    const n = t0.length;

    // Stage 1: refine (fx, fy?, cx, cy, k1) with k2 = 0.
    const free1 = Array.from({ length: n }, (_, i) => {
      if (i === 1 && lockAspect) return false;
      if (i === 5) return false;
      return true;
    });
    let best = refineLM(t0, views, free1, lockAspect, maxIter);

    // Stage 2: also refine k2 if requested and it stays physically sane.
    if (fitK2) {
      const free2 = Array.from({ length: n }, (_, i) => !(i === 1 && lockAspect));
      const cand = refineLM(best, views, free2, lockAspect, maxIter);
      if (isSaneIntrinsics(cand, width, height)) {
        best = cand;
      }
    }
    return best;
  };

  let theta = runStages(Boolean(options.lockAspect));
  if (!options.lockAspect && !isSaneIntrinsics(theta, width, height)) {
    theta = runStages(true);
  }
  if (!isSaneIntrinsics(theta, width, height)) {
    throw new Error("Calibration did not converge cleanly — try adding more tilted views across the frame.");
  }

  const viewOffsets: number[] = [];
  let totalRes = 0;
  let totalPoints = 0;
  for (const v of views) {
    viewOffsets.push(totalRes);
    totalRes += v.world.length * 2;
    totalPoints += v.world.length;
  }
  const finalRes = evalAllResiduals(theta, views, viewOffsets, totalRes, false);
  const rmsError = computeRms(finalRes);
  const perViewRms = views.map((v, i) => computeRms(finalRes, viewOffsets[i], v.world.length * 2));
  const [fx, fy, cx, cy, k1, k2] = theta;
  const hfovDeg = (2 * Math.atan(width / (2 * fx)) * 180) / Math.PI;

  return {
    intrinsics: {
      width,
      height,
      fx,
      fy,
      cx,
      cy,
      k1,
      k2,
      p1: 0,
      p2: 0,
    },
    rmsError,
    perViewRms,
    hfovDeg,
    sampleCount: views.length,
    totalPoints,
  };
}

/* ========================================================================== */
/* 5. Per-webcam localStorage persistence                                     */
/* ========================================================================== */

const STORAGE_KEY = "schema.card.cameraIntrinsicsByDevice.v1";

export type CameraIdentity = {
  deviceId?: string;
  label?: string;
  width: number;
  height: number;
};

export type StoredCameraCalibration = {
  deviceId: string;
  label: string;
  intrinsics: CameraIntrinsics & { width: number; height: number };
  rmsError: number;
  hfovDeg: number;
  sampleCount: number;
  updatedAt: string;
};

type StoredCalibrationMap = Record<string, StoredCameraCalibration>;

function normalizeLabel(label: string | undefined): string {
  return (label ?? "").trim().toLowerCase();
}

function storageRecordKey(deviceId: string, label: string, width: number, height: number): string {
  const idPart = deviceId.trim() ? `id:${deviceId.trim()}` : `lbl:${normalizeLabel(label) || "default"}`;
  return `${idPart}@${width}x${height}`;
}

function readAllStored(): StoredCalibrationMap {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as StoredCalibrationMap;
  } catch {
    return {};
  }
}

function writeAllStored(map: StoredCalibrationMap): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota / private-browsing storage errors.
  }
}

/** Save calibrated intrinsics for a specific webcam + resolution. */
export function saveCameraCalibration(
  camera: CameraIdentity,
  result: CalibrationSolveResult,
): StoredCameraCalibration {
  const deviceId = (camera.deviceId ?? "").trim();
  const label = (camera.label ?? "").trim();
  const width = result.intrinsics.width ?? camera.width;
  const height = result.intrinsics.height ?? camera.height;
  const record: StoredCameraCalibration = {
    deviceId,
    label,
    intrinsics: {
      ...result.intrinsics,
      width,
      height,
    },
    rmsError: result.rmsError,
    hfovDeg: result.hfovDeg,
    sampleCount: result.sampleCount,
    updatedAt: new Date().toISOString(),
  };
  const map = readAllStored();
  map[storageRecordKey(deviceId, label, width, height)] = record;
  writeAllStored(map);
  return record;
}

/**
 * Look up saved intrinsics for a specific webcam.
 * Priority:
 *   1. Exact deviceId + exact resolution
 *   2. Exact deviceId + matching aspect ratio (within 2%)
 *   3. Exact non-empty camera label + exact resolution
 *   4. Exact non-empty camera label + matching aspect ratio
 *   5. Exact deviceId (any resolution, scaled by resolveCamera)
 */
export function loadCameraCalibration(camera: CameraIdentity): StoredCameraCalibration | null {
  const map = readAllStored();
  const entries = Object.values(map);
  if (entries.length === 0) return null;

  const devId = (camera.deviceId ?? "").trim();
  const normLbl = normalizeLabel(camera.label);
  const aspect = camera.width / Math.max(1, camera.height);
  const sameAspect = (r: StoredCameraCalibration) => {
    const ra = r.intrinsics.width / Math.max(1, r.intrinsics.height);
    return Math.abs(ra - aspect) / Math.max(0.1, aspect) < 0.025;
  };
  const newestFirst = (a: StoredCameraCalibration, b: StoredCameraCalibration) => b.updatedAt.localeCompare(a.updatedAt);

  if (devId) {
    const byId = entries.filter((e) => e.deviceId === devId).sort(newestFirst);
    const exact = byId.find((e) => e.intrinsics.width === camera.width && e.intrinsics.height === camera.height);
    if (exact) return exact;
    const aspectMatch = byId.find(sameAspect);
    if (aspectMatch) return aspectMatch;
    if (byId.length > 0) return byId[0];
  }

  if (normLbl) {
    const byLbl = entries.filter((e) => normalizeLabel(e.label) === normLbl).sort(newestFirst);
    const exact = byLbl.find((e) => e.intrinsics.width === camera.width && e.intrinsics.height === camera.height);
    if (exact) return exact;
    const aspectMatch = byLbl.find(sameAspect);
    if (aspectMatch) return aspectMatch;
  }

  return null;
}

/** Delete all saved calibrations belonging to the specified webcam. */
export function clearCameraCalibration(camera: CameraIdentity): boolean {
  const map = readAllStored();
  const devId = (camera.deviceId ?? "").trim();
  const normLbl = normalizeLabel(camera.label);
  let removed = false;
  for (const [k, rec] of Object.entries(map)) {
    const matchDev = Boolean(devId && rec.deviceId === devId);
    const matchLbl = Boolean(!devId && normLbl && normalizeLabel(rec.label) === normLbl);
    if (matchDev || matchLbl) {
      delete map[k];
      removed = true;
    }
  }
  if (removed) writeAllStored(map);
  return removed;
}

/** List all saved camera calibration records (most recent first). */
export function listSavedCameraCalibrations(): StoredCameraCalibration[] {
  return Object.values(readAllStored()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
