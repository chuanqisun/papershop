/*
 * Fullscreen Camera-Lucida Tracing Mode for Paper Cards.
 *
 * - Rectifies the target card at high resolution (paper-locked, rotating 1:1 with the sheet)
 *   using maximum viewport real estate.
 * - Composites the card's chosen reference layer at fixed 50% opacity and fixed physical size
 *   determined by the card's Scale multiplier before entering Tracing Mode.
 * - Keeps the UI minimal and aspect-ratio agnostic: only Confirm (✓) and Reject (✕) dwell
 *   buttons, automatically placed in the upper side margins on landscape screens or in a clean
 *   top dock strip on square/portrait screens so they never obscure the drawing canvas.
 * - Live extracted physical pen ink is drawn on the 2D overlay directly ABOVE the 50% reference.
 */

import type { HandDetection } from "../cv/hand.ts";
import type { ResolvedCamera } from "../cv/tracker.ts";
import type { CapturedCardContent } from "./capture.ts";
import { CARD_CANVAS, invert3x3, pixelToMarkerCell } from "./layout.ts";

/** Paper area shown in marker cells: the 24x32 marker plus its 1.5-cell quiet zone. */
export const TRACE_VIEW = { x: -1.5, y: -1.5, w: 27, h: 35 } as const;
/** Fixed reference image opacity (50%). */
export const TRACE_IMAGE_OPACITY = 0.5;
/** Dwell duration (ms) to Confirm or Reject Tracing Mode with a finger. */
export const TRACE_BUTTON_DWELL_MS = 1000;
const TRACE_HOVER_GRACE_MS = 180;
const PX_PER_CELL = 28;

export type TraceActionId = "confirm" | "reject";

export type TraceButtonRect = {
  id: TraceActionId;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type TraceLayout = {
  /** Backing viewport CSS pixel dimensions. */
  width: number;
  height: number;
  /** "sides" on landscape screens; "top" on square/portrait screens. */
  dockMode: "sides" | "top";
  /** Screen pixel center of TRACE_VIEW. */
  paperCenterX: number;
  paperCenterY: number;
  /** CSS pixels per marker cell. */
  scale: number;
  /** Upright paper outer bounds in CSS pixels. */
  paperLeft: number;
  paperTop: number;
  paperWidth: number;
  paperHeight: number;
  confirmBtn: TraceButtonRect;
  rejectBtn: TraceButtonRect;
};

export type TraceSession = {
  markerId: number;
  versionIndex: number;
  versionLabel: string;
  content: CapturedCardContent;
  /** Card scale multiplier locked when entering Tracing Mode. */
  cardScale: number;
  /** Cell size (mm) locked when entering Tracing Mode. */
  cellMm: number;
  startedAtMs: number;
  /** In-plane sheet rotation as seen by the camera (radians, clockwise). */
  sheetAngle: number;
  /** Display orientation offset (Math.PI matches index.html's 180-deg top-down view). */
  viewOffset: number;
  /** True when the tracked card was detected on the latest frame. */
  tracking: boolean;
  /** Last known valid homography (marker cells -> ideal pixels) so brief hand occlusion doesn't flash. */
  lastGoodH: Float64Array;
  lastGoodHinv: Float64Array | null;
  lastSeenMs: number;
  /** Active Confirm/Reject dwell tracking. */
  hoveredAction: TraceActionId | null;
  hoverStartedAtMs: number;
  hoverLastSeenMs: number;
  dwellProgress: number;
  /** Screen coordinates (CSS px) of visible index fingertips for cursor feedback. */
  fingerTipsScreen: Array<[number, number]>;
};

export type TraceStepOutcome = {
  action: TraceActionId | null;
  /** True during the second half (t = 500..1000 ms) of a Confirm dwell to capture a clean ink burst. */
  capturingConfirmBurst: boolean;
  layout: TraceLayout;
};

const wrapAngle = (a: number): number => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

/** Extract in-plane sheet rotation (clockwise radians) from homography H (cells -> ideal pixels). */
export function extractSheetAngle(H: ArrayLike<number>): number | null {
  const cx = TRACE_VIEW.x + TRACE_VIEW.w * 0.5;
  const cy = TRACE_VIEW.y + TRACE_VIEW.h * 0.5;
  const at = (x: number, y: number): [number, number] | null => {
    const z = H[6] * x + H[7] * y + H[8];
    if (!Number.isFinite(z) || Math.abs(z) < 1e-9) return null;
    return [(H[0] * x + H[1] * y + H[2]) / z, (H[3] * x + H[4] * y + H[5]) / z];
  };
  const p0 = at(cx - 1, cy);
  const p1 = at(cx + 1, cy);
  const p2 = at(cx, cy - 1);
  const p3 = at(cx, cy + 1);
  if (!p0 || !p1 || !p2 || !p3) return null;
  const ax = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1;
  const ay = Math.hypot(p3[0] - p2[0], p3[1] - p2[1]) || 1;
  const vx = (p1[0] - p0[0]) / ax + (p3[1] - p2[1]) / ay;
  const vy = (p1[1] - p0[1]) / ax - (p3[0] - p2[0]) / ay;
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) return null;
  return Math.atan2(vy, vx);
}

/**
 * Compute an aspect-ratio-agnostic Tracing Mode layout:
 * - On landscape screens with generous side margins, places Reject (upper-left) and Confirm
 *   (upper-right) right beside the card's upper corners so the card uses 94% of full height.
 * - On square, narrow, or portrait screens, reserves a compact top dock strip so Reject and
 *   Confirm stay comfortably reachable in the upper corners with zero overlap on the paper.
 */
export function computeTraceLayout(width: number, height: number): TraceLayout {
  const w = Math.max(240, width);
  const h = Math.max(240, height);
  const minDim = Math.min(w, h);
  const margin = Math.max(12, Math.round(minDim * 0.02));
  const btnW = Math.round(Math.max(108, Math.min(156, minDim * 0.22)));
  const btnH = Math.round(Math.max(52, Math.min(72, minDim * 0.1)));

  const fullH = h * 0.94;
  const fullW = fullH * (TRACE_VIEW.w / TRACE_VIEW.h);
  const sideGap = (w - fullW) * 0.5;
  const useSideDock = sideGap >= btnW + margin + 14;

  let paperCenterX: number;
  let paperCenterY: number;
  let scale: number;
  let rejectBtn: TraceButtonRect;
  let confirmBtn: TraceButtonRect;

  if (useSideDock) {
    const availW = Math.max(120, w - 2 * (btnW + margin + 16));
    const availH = Math.max(120, h - margin * 2);
    scale = Math.min((availW * 0.96) / TRACE_VIEW.w, (availH * 0.96) / TRACE_VIEW.h);
    paperCenterX = w * 0.5;
    paperCenterY = h * 0.5;

    const paperW = TRACE_VIEW.w * scale;
    const paperH = TRACE_VIEW.h * scale;
    const paperLeft = paperCenterX - paperW * 0.5;
    const paperRight = paperCenterX + paperW * 0.5;
    const paperTop = paperCenterY - paperH * 0.5;
    const btnY = Math.round(Math.max(margin, paperTop + 10));

    rejectBtn = {
      id: "reject",
      label: "✕ CANCEL",
      x: Math.round(Math.max(margin, paperLeft - btnW - 16)),
      y: btnY,
      w: btnW,
      h: btnH,
    };
    confirmBtn = {
      id: "confirm",
      label: "✓ CONFIRM",
      x: Math.round(Math.min(w - margin - btnW, paperRight + 16)),
      y: btnY,
      w: btnW,
      h: btnH,
    };
  } else {
    const topDockH = btnH + margin * 2;
    const availW = Math.max(120, w - margin * 2);
    const availH = Math.max(120, h - topDockH - margin);
    scale = Math.min((availW * 0.96) / TRACE_VIEW.w, (availH * 0.96) / TRACE_VIEW.h);
    paperCenterX = w * 0.5;
    paperCenterY = topDockH + availH * 0.5;

    const paperW = TRACE_VIEW.w * scale;
    const paperLeft = paperCenterX - paperW * 0.5;
    const paperRight = paperCenterX + paperW * 0.5;
    const maxBtnW = Math.max(92, Math.floor((w - margin * 3) * 0.5));
    const clampedBtnW = Math.min(btnW, maxBtnW);

    rejectBtn = {
      id: "reject",
      label: "✕ CANCEL",
      x: Math.round(Math.max(margin, Math.min(paperCenterX - clampedBtnW - 8, paperLeft))),
      y: margin,
      w: clampedBtnW,
      h: btnH,
    };
    confirmBtn = {
      id: "confirm",
      label: "✓ CONFIRM",
      x: Math.round(Math.min(w - margin - clampedBtnW, Math.max(paperCenterX + 8, paperRight - clampedBtnW))),
      y: margin,
      w: clampedBtnW,
      h: btnH,
    };
  }

  const paperWidth = TRACE_VIEW.w * scale;
  const paperHeight = TRACE_VIEW.h * scale;
  return {
    width: w,
    height: h,
    dockMode: useSideDock ? "sides" : "top",
    paperCenterX,
    paperCenterY,
    scale,
    paperLeft: paperCenterX - paperWidth * 0.5,
    paperTop: paperCenterY - paperHeight * 0.5,
    paperWidth,
    paperHeight,
    confirmBtn,
    rejectBtn,
  };
}

/** Display rotation of the paper on screen (clockwise radians). */
export function getTraceDisplayAngle(session: TraceSession): number {
  return wrapAngle(session.sheetAngle + session.viewOffset);
}

/** Map a marker-grid cell coordinate (mx, my) into Trace Mode CSS canvas pixels (sx, sy). */
export function traceCellToScreen(layout: TraceLayout, displayAngle: number, mx: number, my: number): [number, number] {
  const cx = TRACE_VIEW.x + TRACE_VIEW.w * 0.5;
  const cy = TRACE_VIEW.y + TRACE_VIEW.h * 0.5;
  const dx = mx - cx;
  const dy = my - cy;
  const c = Math.cos(displayAngle);
  const s = Math.sin(displayAngle);
  return [
    layout.paperCenterX + layout.scale * (c * dx - s * dy),
    layout.paperCenterY + layout.scale * (s * dx + c * dy),
  ];
}

/** Device pixel (x right, y down) -> marker cell, row-major 3x3 matrix for WebGL2 composite pass. */
export function traceScreenToCellMatrix(layout: TraceLayout, displayAngle: number, dpr: number): number[] {
  const cx = TRACE_VIEW.x + TRACE_VIEW.w * 0.5;
  const cy = TRACE_VIEW.y + TRACE_VIEW.h * 0.5;
  const m = 1 / (layout.scale * dpr);
  const c = Math.cos(displayAngle);
  const s = Math.sin(displayAngle);
  const X = layout.paperCenterX * dpr;
  const Y = layout.paperCenterY * dpr;
  return [
    m * c, m * s, cx - m * (c * X + s * Y),
    -m * s, m * c, cy - m * (-s * X + c * Y),
    0, 0, 1,
  ];
}

/**
 * Build marker cell -> reference image UV (0..1) 3x3 matrix using the card's exact physical size
 * and Scale multiplier from Desk Mode, centered on CARD_CANVAS.
 */
export function traceCellToImageMatrix(
  content: CapturedCardContent,
  cardScale: number,
  cellMm: number,
): number[] {
  const mmPerCell = Math.max(0.1, cellMm);
  const wCells = Math.max(0.25, (content.widthMm * cardScale) / mmPerCell);
  const hCells = Math.max(0.25, (content.heightMm * cardScale) / mmPerCell);
  const cx = CARD_CANVAS.x + CARD_CANVAS.w * 0.5;
  const cy = CARD_CANVAS.y + CARD_CANVAS.h * 0.5;
  return [
    1 / wCells, 0, 0.5 - cx / wCells,
    0, 1 / hCells, 0.5 - cy / hCells,
    0, 0, 1,
  ];
}

export function createTraceSession(
  markerId: number,
  versionIndex: number,
  versionLabel: string,
  content: CapturedCardContent,
  cardScale: number,
  cellMm: number,
  markerH: ArrayLike<number>,
  nowMs: number,
): TraceSession {
  const H = Float64Array.from(markerH);
  const angle = extractSheetAngle(H) ?? 0;
  return {
    markerId,
    versionIndex,
    versionLabel,
    content,
    cardScale,
    cellMm,
    startedAtMs: nowMs,
    sheetAngle: angle,
    viewOffset: Math.PI, // matches card.html's 180-deg top-down orientation
    tracking: true,
    lastGoodH: H,
    lastGoodHinv: invert3x3(H),
    lastSeenMs: nowMs,
    hoveredAction: null,
    hoverStartedAtMs: 0,
    hoverLastSeenMs: 0,
    dwellProgress: 0,
    fingerTipsScreen: [],
  };
}

export function hitTestTraceButton(layout: TraceLayout, sx: number, sy: number, pad = 4): TraceActionId | null {
  for (const btn of [layout.confirmBtn, layout.rejectBtn]) {
    if (sx >= btn.x - pad && sx <= btn.x + btn.w + pad && sy >= btn.y - pad && sy <= btn.y + btn.h + pad) {
      return btn.id;
    }
  }
  return null;
}

/**
 * Advance Tracing Mode by one frame: update paper-lock pose (freezing cleanly during brief hand
 * occlusion) and hit-test index fingertips against Confirm / Reject buttons for 1000 ms dwell.
 */
export function updateTraceSession(
  session: TraceSession,
  width: number,
  height: number,
  nowMs: number,
  cam: ResolvedCamera,
  markerH: ArrayLike<number> | undefined,
  hands: readonly HandDetection[],
  dwellMs = TRACE_BUTTON_DWELL_MS,
): TraceStepOutcome {
  if (markerH) {
    session.lastGoodH = Float64Array.from(markerH);
    session.lastGoodHinv = invert3x3(session.lastGoodH);
    session.lastSeenMs = nowMs;
    session.tracking = true;
    const angle = extractSheetAngle(session.lastGoodH);
    if (angle !== null) session.sheetAngle = angle;
  } else {
    session.tracking = false;
  }

  const layout = computeTraceLayout(width, height);
  const displayAngle = getTraceDisplayAngle(session);
  const tips: Array<[number, number]> = [];
  let hitAction: TraceActionId | null = null;

  if (session.lastGoodHinv) {
    for (const hand of hands) {
      const cell = pixelToMarkerCell(cam, session.lastGoodHinv, hand.indexTip.x, hand.indexTip.y);
      if (!cell) continue;
      const screen = traceCellToScreen(layout, displayAngle, cell[0], cell[1]);
      tips.push(screen);
      if (!hitAction) {
        hitAction = hitTestTraceButton(layout, screen[0], screen[1], 4);
      }
    }
  }
  session.fingerTipsScreen = tips;

  if (hitAction) {
    if (session.hoveredAction !== hitAction) {
      session.hoveredAction = hitAction;
      session.hoverStartedAtMs = nowMs;
      session.hoverLastSeenMs = nowMs;
      session.dwellProgress = 0;
    } else {
      session.hoverLastSeenMs = nowMs;
      const elapsed = Math.max(0, nowMs - session.hoverStartedAtMs);
      session.dwellProgress = dwellMs > 0 ? Math.min(1, elapsed / dwellMs) : 1;
      if (elapsed >= dwellMs) {
        return {
          action: hitAction,
          capturingConfirmBurst: hitAction === "confirm",
          layout,
        };
      }
    }
  } else if (session.hoveredAction && nowMs - session.hoverLastSeenMs > TRACE_HOVER_GRACE_MS) {
    session.hoveredAction = null;
    session.dwellProgress = 0;
  }

  const capturingConfirmBurst =
    session.hoveredAction === "confirm" &&
    session.dwellProgress >= 0.5;

  return {
    action: null,
    capturingConfirmBurst,
    layout,
  };
}

/* ---- WebGL2 Camera-Lucida Paper-Locked Renderer ---- */

const VS = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

const WARP_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uVideo;
uniform mat3 uH;
uniform vec4 uK;
uniform vec4 uD;
uniform vec2 uFrame;
uniform vec4 uView;
void main() {
  vec2 cell = uView.xy + vUv * uView.zw;
  vec3 p = uH * vec3(cell, 1.0);
  vec2 n = (p.xy / p.z - uK.zw) / uK.xy;
  float r2 = dot(n, n);
  float rad = 1.0 + r2 * (uD.x + uD.y * r2);
  vec2 d = n * rad + vec2(
    2.0 * uD.z * n.x * n.y + uD.w * (r2 + 2.0 * n.x * n.x),
    uD.z * (r2 + 2.0 * n.y * n.y) + 2.0 * uD.w * n.x * n.y
  );
  vec2 uv = (uK.zw + uK.xy * d) / uFrame;
  if (p.z <= 0.0 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) outColor = vec4(0.0);
  else outColor = vec4(texture(uVideo, uv).rgb, 1.0);
}`;

const COMPOSITE_FS = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uPaper;
uniform sampler2D uImage;
uniform bool uHasImage;
uniform bool uHasPaper;
uniform float uCanvasH;
uniform mat3 uScreenToCell;
uniform mat3 uCellToImage;
uniform vec4 uView;
uniform vec2 uPaperSize;
uniform float uImageOpacity;

vec3 samplePaperRef() {
  // 5 guaranteed blank-paper quiet-zone / reference-patch anchors in marker cell coordinates.
  vec2 pts[5];
  pts[0] = vec2(7.8, 4.8);
  pts[1] = vec2(12.0, 2.75);
  pts[2] = vec2(2.75, 16.0);
  pts[3] = vec2(21.25, 16.0);
  pts[4] = vec2(12.0, 29.25);

  vec3 best = vec3(0.0);
  float bestLum = 0.0;
  for (int i = 0; i < 5; i++) {
    vec2 puv = (pts[i] - uView.xy) / uView.zw;
    vec4 s = texture(uPaper, puv);
    if (s.a > 0.5) {
      float l = dot(s.rgb, vec3(0.299, 0.587, 0.114));
      if (l > bestLum) {
        bestLum = l;
        best = s.rgb;
      }
    }
  }
  return max(best, vec3(0.35));
}

void main() {
  vec2 cell = (uScreenToCell * vec3(gl_FragCoord.x, uCanvasH - gl_FragCoord.y, 1.0)).xy;
  vec2 uv = (cell - uView.xy) / uView.zw;
  bool inView = all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0)));

  vec3 col = vec3(0.08, 0.085, 0.095);
  if (inView) {
    vec4 P = uHasPaper ? texture(uPaper, uv) : vec4(1.0);
    vec3 paperCol = mix(vec3(1.0), P.rgb, P.a);
    col = paperCol;

    vec2 iuv = (uCellToImage * vec3(cell, 1.0)).xy;
    if (uHasImage && all(greaterThanEqual(iuv, vec2(0.0))) && all(lessThanEqual(iuv, vec2(1.0)))) {
      vec4 img = texture(uImage, iuv);
      if (uHasPaper && P.a > 0.5) {
        // 1. Local multi-ring max background: recovers local paper right beside thin ink strokes
        //    (works for any ink/pencil color, even inside cast hand shadows).
        vec2 px = 1.0 / uPaperSize;
        vec3 bgLocal = P.rgb;
        vec2 r1 = px * 5.0;
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2( r1.x,  0.0)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2(-r1.x,  0.0)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2( 0.0,  r1.y)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2( 0.0, -r1.y)).rgb);

        vec2 r2 = px * 13.0;
        vec2 d2 = r2 * 0.7071;
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2( r2.x,  0.0)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2(-r2.x,  0.0)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2( 0.0,  r2.y)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2( 0.0, -r2.y)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2( d2.x,  d2.y)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2(-d2.x,  d2.y)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2( d2.x, -d2.y)).rgb);
        bgLocal = max(bgLocal, texture(uPaper, uv + vec2(-d2.x, -d2.y)).rgb);

        vec3 absLocal = max(vec3(0.0), 1.0 - P.rgb / max(bgLocal, vec3(0.10)));
        float maxAbsLocal = max(absLocal.r, max(absLocal.g, absLocal.b));
        float localMask = smoothstep(0.055, 0.16, maxAbsLocal);

        // 2. Global blank-paper comparison: catches thick foreground objects (pen barrel, nib cone,
        //    fingers/hand, and solid filled ink regions) with zero center dropout.
        vec3 paperRef = samplePaperRef();
        float refLum = dot(paperRef, vec3(0.299, 0.587, 0.114));
        float pLum = dot(P.rgb, vec3(0.299, 0.587, 0.114));
        float relDark = 1.0 - pLum / max(refLum, 0.2);
        float darkMask = smoothstep(0.34, 0.54, relDark);

        vec3 pNorm = P.rgb / max(pLum, 0.08);
        vec3 refNorm = paperRef / max(refLum, 0.08);
        float chromaDiff = length(pNorm - refNorm);
        float chromaMask = smoothstep(0.13, 0.26, chromaDiff);

        // Combined zero-latency foreground mask: ink + pen + hand punch cleanly ABOVE the 50% image.
        float fg = max(localMask, max(darkMask, chromaMask));

        // Gently boost thin ink stroke crispness without altering skin/pen natural colors.
        vec3 crispInk = clamp(bgLocal - (bgLocal - P.rgb) * 1.35, 0.0, 1.0);
        vec3 fgCol = mix(paperCol, crispInk, localMask * (1.0 - chromaMask * 0.7));

        float effImgAlpha = uImageOpacity * img.a * (1.0 - fg * 0.96);
        col = mix(fgCol, img.rgb, effImgAlpha);
      } else {
        col = mix(paperCol, img.rgb, uImageOpacity * img.a);
      }
    }
  }
  outColor = vec4(col, 1.0);
}`;

type Target = { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number };

export class TraceRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly warpProg: WebGLProgram;
  private readonly compositeProg: WebGLProgram;
  private readonly videoTex: WebGLTexture;
  private readonly imageTex: WebGLTexture;
  private readonly paper: Target;
  private hasImage = false;
  private hasPaper = false;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false });
    if (!gl) throw new Error("WebGL2 is required for Tracing Mode");
    this.gl = gl;

    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.warpProg = this.compileProgram(WARP_FS);
    this.compositeProg = this.compileProgram(COMPOSITE_FS);
    this.videoTex = this.createTexture(gl.LINEAR);
    this.imageTex = this.createTexture(gl.LINEAR);
    this.paper = this.createTarget(TRACE_VIEW.w * PX_PER_CELL, TRACE_VIEW.h * PX_PER_CELL);
  }

  private compileProgram(fs: string): WebGLProgram {
    const gl = this.gl;
    const p = gl.createProgram()!;
    for (const [type, src] of [
      [gl.VERTEX_SHADER, VS],
      [gl.FRAGMENT_SHADER, fs],
    ] as const) {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(sh) ?? "Trace shader compile error");
      }
      gl.attachShader(p, sh);
    }
    gl.bindAttribLocation(p, 0, "aPos");
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(p) ?? "Trace program link error");
    }
    return p;
  }

  private createTexture(filter: number): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  private createTarget(w: number, h: number): Target {
    const gl = this.gl;
    const tex = this.createTexture(gl.LINEAR);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, w, h };
  }

  private use(prog: WebGLProgram, dst: Target | null, textures: Record<string, WebGLTexture>) {
    const gl = this.gl;
    gl.useProgram(prog);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.fbo : null);
    gl.viewport(0, 0, dst ? dst.w : gl.drawingBufferWidth, dst ? dst.h : gl.drawingBufferHeight);
    let unit = 0;
    for (const [name, tex] of Object.entries(textures)) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(prog, name), unit++);
    }
    return (name: string) => gl.getUniformLocation(prog, name);
  }

  setReferenceCanvas(source: HTMLCanvasElement | null, pixelated = false): void {
    const gl = this.gl;
    this.hasImage = Boolean(source);
    if (!source) return;
    gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, pixelated ? gl.NEAREST : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, pixelated ? gl.NEAREST : gl.LINEAR);
  }

  clearPaper(): void {
    this.hasPaper = false;
  }

  warp(video: TexImageSource, frameW: number, frameH: number, H: ArrayLike<number>, cam: ResolvedCamera): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    const u = this.use(this.warpProg, this.paper, { uVideo: this.videoTex });
    gl.uniformMatrix3fv(u("uH"), true, Float32Array.from(H));
    gl.uniform4f(u("uK"), cam.fx, cam.fy, cam.cx, cam.cy);
    gl.uniform4f(u("uD"), cam.k1, cam.k2, cam.p1, cam.p2);
    gl.uniform2f(u("uFrame"), frameW, frameH);
    gl.uniform4f(u("uView"), TRACE_VIEW.x, TRACE_VIEW.y, TRACE_VIEW.w, TRACE_VIEW.h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.hasPaper = true;
  }

  composite(
    canvasW: number,
    canvasH: number,
    screenToCell: ArrayLike<number>,
    cellToImage: ArrayLike<number>,
    imageOpacity = TRACE_IMAGE_OPACITY,
  ): void {
    const gl = this.gl;
    if (gl.canvas.width !== canvasW || gl.canvas.height !== canvasH) {
      gl.canvas.width = canvasW;
      gl.canvas.height = canvasH;
    }
    const u = this.use(this.compositeProg, null, { uPaper: this.paper.tex, uImage: this.imageTex });
    gl.uniform1i(u("uHasImage"), this.hasImage ? 1 : 0);
    gl.uniform1i(u("uHasPaper"), this.hasPaper ? 1 : 0);
    gl.uniform1f(u("uCanvasH"), gl.drawingBufferHeight);
    gl.uniformMatrix3fv(u("uScreenToCell"), true, Float32Array.from(screenToCell));
    gl.uniformMatrix3fv(u("uCellToImage"), true, Float32Array.from(cellToImage));
    gl.uniform4f(u("uView"), TRACE_VIEW.x, TRACE_VIEW.y, TRACE_VIEW.w, TRACE_VIEW.h);
    gl.uniform2f(u("uPaperSize"), this.paper.w, this.paper.h);
    gl.uniform1f(u("uImageOpacity"), imageOpacity);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
