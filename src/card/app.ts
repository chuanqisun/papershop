/*
 * Paper Card CV UI: combines the WASM fiducial MarkerTracker with MediaPipe HandTracker.
 *
 * When a user's index fingertip (landmark 8) hovers over a card's Clear, Capture, or Print
 * button for > 1000 ms, a placeholder event is triggered and logged.
 */

import { FrameGrabber, type GrabResult, listCameras, loadTracker, openCamera } from "../cv/browser.ts";
import { drawHands, type HandDetection, type HandFrameResult, HandTracker } from "../cv/hand.ts";
import defaultIntrinsics from "../cv/intrinsics.json";
import { type CameraIntrinsics, type Marker, type MarkerTracker, type ResolvedCamera, resolveCamera } from "../cv/tracker.ts";
import { ButtonHoverController, type ButtonHoverSample, type CardButtonEvent, type HoverState } from "./hover.ts";
import { type BurstCaptureResult, CardInkExtractor, drawInkOverlayOnCard, InkBurstAccumulator } from "./extract.ts";
import { type CardInkState, InkColorTracker, sampleInkFromCanvas } from "./ink.ts";
import {
  CARD_BUTTONS,
  CARD_INK_SWATCH,
  type CardButtonId,
  hitTestCardButton,
  invert3x3,
  markerCellToPixel,
  pixelToMarkerCell,
} from "./layout.ts";

/* ---- Placeholder button event handlers (no-op for now) ---- */

type CardEventHandlers = Record<CardButtonId, (event: CardButtonEvent) => void>;

const cardEventHandlers: CardEventHandlers = {
  clear(_event) {
    // Placeholder: clear action not implemented yet.
  },
  capture(_event) {
    // Placeholder: capture action not implemented yet.
  },
  print(_event) {
    // Placeholder: print action not implemented yet.
  },
};

/* ---- DOM ---- */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const cameraSel = $<HTMLSelectElement>("camera");
const resSel = $<HTMLSelectElement>("resolution");
const cellSel = $<HTMLSelectElement>("cell");
const idsIn = $<HTMLInputElement>("ids");
const dwellIn = $<HTMLInputElement>("dwell");
const showInkCb = $<HTMLInputElement>("showInk");
const showHandsCb = $<HTMLInputElement>("showHands");
const toggleBtn = $<HTMLButtonElement>("toggle");
const clearPrintsBtn = $<HTMLButtonElement>("clearPrints");
const clearLogBtn = $<HTMLButtonElement>("clearLog");
const errorEl = $("error");
const statsEl = $("stats");
const printsEl = $("prints");
const cardsEl = $("cards");
const eventsEl = $("events");
const canvas = $<HTMLCanvasElement>("view");
const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
const inkCanvas = $<HTMLCanvasElement>("inkCanvas");
const inkCtx = inkCanvas.getContext("2d")!;
const video = $<HTMLVideoElement>("video");

let tracker: MarkerTracker | undefined;
let handTracker: HandTracker | undefined;
let grabber: FrameGrabber | undefined;
let stream: MediaStream | undefined;
let running = false;

const hover = new ButtonHoverController({ dwellMs: 1000, graceMs: 180 });
const inkTracker = new InkColorTracker(0.25);
const inkExtractor = new CardInkExtractor();

type CardInkLayer = {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imgData: ImageData;
  inkPixels: number;
};

type PrintedInkInstance = {
  id: number;
  markerId: number;
  canvas: HTMLCanvasElement;
  H: Float64Array;
  cam: ResolvedCamera;
  hex: string;
  frameCount: number;
};

const cardInkLayers = new Map<number, CardInkLayer>();
const printBursts = new Map<number, InkBurstAccumulator>();
const printedInstances: PrintedInkInstance[] = [];
let nextPrintId = 1;

function getPrintBurst(markerId: number): InkBurstAccumulator {
  let acc = printBursts.get(markerId);
  if (!acc) {
    acc = new InkBurstAccumulator(inkExtractor.width, inkExtractor.height);
    printBursts.set(markerId, acc);
  }
  return acc;
}

/** Create a new immutable printed ink instance locked to the card's current position. */
function addPrintedInstance(markerId: number, burst: BurstCaptureResult, cam: ResolvedCamera, H: ArrayLike<number>): void {
  const c = document.createElement("canvas");
  c.width = burst.width;
  c.height = burst.height;
  const cctx = c.getContext("2d")!;
  const img = cctx.createImageData(burst.width, burst.height);
  img.data.set(burst.rgba);
  cctx.putImageData(img, 0, 0);

  printedInstances.push({
    id: nextPrintId++,
    markerId,
    canvas: c,
    H: new Float64Array(H),
    cam: { ...cam },
    hex: burst.displayColor.hex,
    frameCount: burst.frameCount,
  });
  renderPrintsList();
}

function renderPrintsList(): void {
  if (printedInstances.length === 0) {
    printsEl.replaceChildren();
    return;
  }
  // Show newest at top so recent prints are immediately visible
  const items = [...printedInstances].reverse().map((inst) => {
    const li = document.createElement("li");
    li.innerHTML =
      `<span class="swatch-box" style="background:${inst.hex}"></span>` +
      `<span class="ev-card">#${inst.id}</span>` +
      `<span class="print-meta">card ${inst.markerId} · ${inst.frameCount}f</span>`;
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-del";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => {
      const idx = printedInstances.findIndex((p) => p.id === inst.id);
      if (idx !== -1) {
        printedInstances.splice(idx, 1);
        renderPrintsList();
        if (!running) drawInkComposition([], resolveCamera(cameraIntrinsics, inkCanvas.width, inkCanvas.height));
      }
    });
    li.appendChild(delBtn);
    return li;
  });
  printsEl.replaceChildren(...items);
}

clearPrintsBtn.addEventListener("click", () => {
  printedInstances.length = 0;
  renderPrintsList();
  if (!running) drawInkComposition([], resolveCamera(cameraIntrinsics, inkCanvas.width, inkCanvas.height));
});

/** Render all stamped printed ink instances + live moving card ink previews onto the full composition canvas. */
function drawInkComposition(markers: readonly Marker[], cam: ResolvedCamera): void {
  inkCtx.fillStyle = "#ffffff";
  inkCtx.fillRect(0, 0, inkCanvas.width, inkCanvas.height);

  // 1. All previously printed copies, locked to the card position where each was printed (no boxes/borders)
  for (const inst of printedInstances) {
    drawInkOverlayOnCard(inkCtx, inst.canvas, inst.cam, inst.H, 4);
  }

  // 2. Live preview of each currently visible card's extracted ink (moves in realtime with the card)
  inkCtx.save();
  inkCtx.globalAlpha = 0.72;
  for (const marker of markers) {
    const layer = cardInkLayers.get(marker.id);
    if (layer && layer.inkPixels > 0) {
      drawInkOverlayOnCard(inkCtx, layer.canvas, cam, marker.H, 4);
    }
  }
  inkCtx.restore();
}

function getCardInkLayer(markerId: number): CardInkLayer {
  let layer = cardInkLayers.get(markerId);
  if (!layer) {
    const c = document.createElement("canvas");
    c.width = inkExtractor.width;
    c.height = inkExtractor.height;
    const cctx = c.getContext("2d")!;
    const imgData = cctx.createImageData(c.width, c.height);
    layer = { canvas: c, ctx: cctx, imgData, inkPixels: 0 };
    cardInkLayers.set(markerId, layer);
  }
  return layer;
}
const cameraIntrinsics: CameraIntrinsics = {
  width: defaultIntrinsics.width,
  height: defaultIntrinsics.height,
  fx: defaultIntrinsics.fx,
  fy: defaultIntrinsics.fy,
  cx: defaultIntrinsics.cx,
  cy: defaultIntrinsics.cy,
  k1: defaultIntrinsics.k1,
  k2: defaultIntrinsics.k2,
  p1: defaultIntrinsics.p1,
  p2: defaultIntrinsics.p2,
};

const MAX_LOG_ITEMS = 40;
let eventCount = 0;

function appendEventLog(ev: CardButtonEvent): void {
  eventCount++;
  const time = new Date().toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const li = document.createElement("li");
  li.innerHTML = `<span class="ev-time">${time}</span> <span class="ev-card">CARD ${ev.markerId}</span> <span class="ev-btn">${ev.button.toUpperCase()}</span> <span class="ev-hand">${ev.hand}</span>`;
  eventsEl.prepend(li);
  while (eventsEl.children.length > MAX_LOG_ITEMS) {
    eventsEl.lastElementChild?.remove();
  }
}

clearLogBtn.addEventListener("click", () => {
  eventCount = 0;
  eventsEl.replaceChildren();
});

async function refreshCameras(): Promise<void> {
  const prev = cameraSel.value;
  const cams = await listCameras();
  cameraSel.replaceChildren(
    ...cams.map((c, i) => {
      const o = document.createElement("option");
      o.value = c.deviceId;
      o.textContent = c.label || `Camera ${i + 1}`;
      return o;
    }),
  );
  if (cams.some((c) => c.deviceId === prev)) cameraSel.value = prev;
}

function applyOptions(): void {
  tracker?.setOptions({
    camera: cameraIntrinsics,
    cellMm: +cellSel.value,
    idCount: Math.max(4, Math.min(4096, +idsIn.value || 128)),
    minKnownBits: 14,
  });
  hover.dwellMs = Math.max(100, +dwellIn.value || 1000);
}

for (const el of [cellSel, idsIn, dwellIn]) el.addEventListener("change", applyOptions);

async function start(): Promise<void> {
  errorEl.textContent = "";
  toggleBtn.disabled = true;
  statsEl.textContent = "loading marker tracker & MediaPipe Hand Landmarker...";
  try {
    const [loadedTracker, loadedHands] = await Promise.all([
      tracker ?? loadTracker(),
      handTracker ?? HandTracker.create({ numHands: 2 }),
    ]);
    tracker = loadedTracker;
    handTracker = loadedHands;
    applyOptions();

    const [w, h] = resSel.value.split("x").map(Number);
    stream = await openCamera(cameraSel.value || undefined, w, h);
    await refreshCameras();
    const active = stream.getVideoTracks()[0]?.getSettings().deviceId;
    if (active) cameraSel.value = active;

    video.srcObject = stream;
    await video.play();

    grabber = new FrameGrabber(tracker, video);
    tracker.reset();
    hover.reset();
    inkTracker.reset();
    cardInkLayers.clear();
    for (const acc of printBursts.values()) acc.reset();
    renderCardsPanel([]);
    running = true;
    toggleBtn.textContent = "Stop";
    loop();
  } catch (e) {
    errorEl.textContent = String((e as Error).message ?? e);
    stop();
  } finally {
    toggleBtn.disabled = false;
  }
}

function stop(): void {
  running = false;
  stream?.getTracks().forEach((t) => t.stop());
  stream = undefined;
  video.srcObject = null;
  hover.reset();
  for (const acc of printBursts.values()) acc.reset();
  drawInkComposition([], resolveCamera(cameraIntrinsics, inkCanvas.width, inkCanvas.height));
  toggleBtn.textContent = "Start";
}

toggleBtn.addEventListener("click", () => {
  if (running) stop();
  else void start();
});

for (const el of [cameraSel, resSel]) {
  el.addEventListener("change", () => {
    if (!running) return;
    stop();
    void start();
  });
}

navigator.mediaDevices?.addEventListener("devicechange", () => void refreshCameras());
window.addEventListener("beforeunload", () => handTracker?.close());

/* ---- Main CV Loop ---- */

let busy = false;
const win = { frames: 0, since: performance.now(), markerMs: 0, handMs: 0, inkMs: 0, fps: 0, markerAvg: 0, handAvg: 0, inkAvg: 0 };
let lastStats = 0;

function schedule(): void {
  if ("requestVideoFrameCallback" in video) video.requestVideoFrameCallback(() => void loop());
  else requestAnimationFrame(() => void loop());
}

function isSwatchOccludedByHand(cam: ResolvedCamera, Hinv: ArrayLike<number>, hands: readonly HandDetection[]): boolean {
  const guardR = CARD_INK_SWATCH.radius * 1.35;
  const guardR2 = guardR * guardR;
  for (const hand of hands) {
    for (const p of hand.pixels) {
      const cell = pixelToMarkerCell(cam, Hinv, p.x, p.y);
      if (!cell) continue;
      const dx = cell[0] - CARD_INK_SWATCH.cx;
      const dy = cell[1] - CARD_INK_SWATCH.cy;
      if (dx * dx + dy * dy <= guardR2) return true;
    }
  }
  return false;
}

function renderCardsPanel(visibleIds: readonly number[]): void {
  const all = inkTracker.all();
  if (all.length === 0) {
    cardsEl.replaceChildren();
    return;
  }
  const visible = new Set(visibleIds);
  const items = all.map((st) => {
    const li = document.createElement("li");
    if (!visible.has(st.markerId)) li.className = "card-stale";
    const { r, g, b, hex } = st.color;
    li.innerHTML =
      `<span class="swatch-box" style="background:${hex}"></span>` +
      `<span class="ev-card">CARD ${st.markerId}</span>` +
      `<span class="ink-hex">${hex.toUpperCase()}</span>` +
      `<span class="ink-rgb">${r},${g},${b}</span>`;
    return li;
  });
  cardsEl.replaceChildren(...items);
}

async function loop(): Promise<void> {
  if (!running || !grabber || !handTracker) return;
  if (!busy) {
    busy = true;
    try {
      const grab = await grabber.grab();
      if (grab) {
        const now = performance.now();
        const handRes = handTracker.detectVideo(video, now);
        const cam = resolveCamera(cameraIntrinsics, grab.width, grab.height);

        // Draw raw video first so ink sampling reads clean pixels before AR overlays are painted.
        if (canvas.width !== grab.width || canvas.height !== grab.height) {
          canvas.width = grab.width;
          canvas.height = grab.height;
        }
        if (inkCanvas.width !== grab.width || inkCanvas.height !== grab.height) {
          inkCanvas.width = grab.width;
          inkCanvas.height = grab.height;
        }
        ctx.drawImage(video, 0, 0, grab.width, grab.height);

        // 1. Hit-test fingertips against card buttons and advance dwell hover state.
        const samples: ButtonHoverSample[] = [];
        const hInvMap = new Map<number, Float64Array>();
        for (const marker of grab.markers) {
          const Hinv = invert3x3(marker.H);
          if (!Hinv) continue;
          hInvMap.set(marker.id, Hinv);
          for (const hand of handRes.hands) {
            const cell = pixelToMarkerCell(cam, Hinv, hand.indexTip.x, hand.indexTip.y);
            if (!cell) continue;
            const hit = hitTestCardButton(cell[0], cell[1]);
            if (hit) {
              samples.push({ markerId: marker.id, button: hit.id, hand: hand.handedness });
            }
          }
        }

        const { events, active } = hover.update(samples, now);

        // Identify cards currently in the Print burst capture window (t = 500..1000 ms, or just fired at t = 1000 ms).
        const burstStartMs = hover.dwellMs * 0.5;
        const capturingPrintIds = new Set<number>();
        for (const st of active) {
          if (st.button === "print" && !st.triggered && st.elapsedMs >= burstStartMs) {
            capturingPrintIds.add(st.markerId);
          }
        }
        for (const ev of events) {
          if (ev.button === "print") capturingPrintIds.add(ev.markerId);
        }
        // Discard any aborted Print burst if the user moved off Print before t = 1000 ms.
        for (const [id, acc] of printBursts) {
          if (!capturingPrintIds.has(id) && acc.frameCount > 0) acc.reset();
        }

        // 2. Sample ink swatch, run live ink extraction, and accumulate frames during Print burst window.
        let frameInkMs = 0;
        const markerById = new Map<number, Marker>();
        for (const marker of grab.markers) {
          markerById.set(marker.id, marker);
          const Hinv = hInvMap.get(marker.id);
          if (!Hinv || !isSwatchOccludedByHand(cam, Hinv, handRes.hands)) {
            const rawInk = sampleInkFromCanvas(ctx, grab.width, grab.height, cam, marker.H, CARD_INK_SWATCH);
            if (rawInk) inkTracker.update(marker.id, rawInk, now);
          }

          const inkState = inkTracker.get(marker.id);
          const isCapturing = capturingPrintIds.has(marker.id);
          if (inkState) {
            const layer = getCardInkLayer(marker.id);
            const res = inkExtractor.extractFromCanvas(
              ctx,
              grab.width,
              grab.height,
              cam,
              marker.H,
              inkState.color,
              layer.imgData.data,
            );
            layer.ctx.putImageData(layer.imgData, 0, 0);
            layer.inkPixels = res.inkPixels;
            if (isCapturing) {
              const rect = inkExtractor.lastRectified();
              getPrintBurst(marker.id).addFrame(
                rect.srcR,
                rect.srcG,
                rect.srcB,
                rect.occl,
                rect.bgW,
                rect.paperRef,
                inkState.color,
              );
            }
            frameInkMs += res.processMs;
          }
        }

        // 3. Fire triggered events (each Print stamps a new independent copy at the card's current position).
        for (const ev of events) {
          if (ev.button === "print") {
            const acc = printBursts.get(ev.markerId);
            const marker = markerById.get(ev.markerId);
            const burst = acc?.finalize(inkExtractor);
            if (burst && marker) {
              addPrintedInstance(ev.markerId, burst, cam, marker.H);
            }
            acc?.reset();
          }
          cardEventHandlers[ev.button](ev);
          appendEventLog(ev);
        }

        drawOverlays(grab, handRes, cam, active, now);
        drawInkComposition(grab.markers, cam);

        win.frames++;
        win.markerMs += grab.processMs;
        win.handMs += handRes.processMs;
        win.inkMs += frameInkMs;
        if (now - win.since >= 1000) {
          win.fps = (win.frames * 1000) / (now - win.since);
          win.markerAvg = win.markerMs / win.frames;
          win.handAvg = win.handMs / win.frames;
          win.inkAvg = win.inkMs / win.frames;
          win.frames = 0;
          win.markerMs = 0;
          win.handMs = 0;
          win.inkMs = 0;
          win.since = now;
        }
        if (now - lastStats > 200) {
          lastStats = now;
          renderCardsPanel(grab.markers.map((m) => m.id));
          statsEl.textContent =
            `${grab.width}×${grab.height} (${grab.mode}) | ${win.fps.toFixed(1)} fps | ` +
            `marker ${win.markerAvg.toFixed(1)} ms | hand ${win.handAvg.toFixed(1)} ms (${handTracker.delegate}) | ` +
            `ink ${win.inkAvg.toFixed(1)} ms | cards ${grab.markers.length} | hands ${handRes.hands.length} | events ${eventCount}`;
        }
      }
    } finally {
      busy = false;
    }
  }
  schedule();
}

/* ---- Overlay Rendering ---- */

function quadPoints(
  cam: ResolvedCamera,
  H: ArrayLike<number>,
  x: number,
  y: number,
  w: number,
  h: number,
): [number, number][] | null {
  const p0 = markerCellToPixel(cam, H, x, y);
  const p1 = markerCellToPixel(cam, H, x + w, y);
  const p2 = markerCellToPixel(cam, H, x + w, y + h);
  const p3 = markerCellToPixel(cam, H, x, y + h);
  if (!p0 || !p1 || !p2 || !p3) return null;
  return [p0, p1, p2, p3];
}

function drawQuad(pts: readonly [number, number][]): void {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
}

function drawProjectedCircle(
  cam: ResolvedCamera,
  H: ArrayLike<number>,
  cx: number,
  cy: number,
  r: number,
  segments = 24,
): boolean {
  let started = false;
  ctx.beginPath();
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const p = markerCellToPixel(cam, H, cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    if (!p) continue;
    if (!started) {
      ctx.moveTo(p[0], p[1]);
      started = true;
    } else {
      ctx.lineTo(p[0], p[1]);
    }
  }
  if (started) ctx.closePath();
  return started;
}

function drawCardOverlay(
  marker: Marker,
  cam: ResolvedCamera,
  hoverMap: Map<string, HoverState>,
  ink: CardInkState | undefined,
  now: number,
): void {
  // Extracted ink overlay rendered directly on top of the card in the matching ink color
  if (showInkCb.checked) {
    const layer = cardInkLayers.get(marker.id);
    if (layer && layer.inkPixels > 0) {
      drawInkOverlayOnCard(ctx, layer.canvas, cam, marker.H, 4);
    }
  }

  // Marker outer perimeter
  ctx.strokeStyle = "rgba(0, 220, 120, 0.85)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(marker.corners[0], marker.corners[1]);
  for (let i = 1; i < 4; i++) ctx.lineTo(marker.corners[i * 2], marker.corners[i * 2 + 1]);
  ctx.closePath();
  ctx.stroke();

  // Compact card ID + live ink color pill at top-left corner
  const tx = marker.corners[0];
  const ty = marker.corners[1] - 18;
  ctx.font = "bold 12px ui-monospace, monospace";
  const idText = `#${marker.id}`;
  const hexText = ink ? ink.color.hex.toUpperCase() : "";
  const pillW = ink ? 114 : 52;
  ctx.fillStyle = "rgba(0, 0, 0, 0.78)";
  ctx.fillRect(tx, ty, pillW, 16);
  ctx.fillStyle = "#fff";
  ctx.fillText(idText, tx + 5, ty + 12);
  if (ink) {
    ctx.fillStyle = ink.color.hex;
    ctx.fillRect(tx + 40, ty + 3, 10, 10);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.8)";
    ctx.lineWidth = 1;
    ctx.strokeRect(tx + 40, ty + 3, 10, 10);
    ctx.fillStyle = "#fff";
    ctx.fillText(hexText, tx + 55, ty + 12);
  }

  // Projected ink swatch outer circle + inner 80% sampling ring
  if (drawProjectedCircle(cam, marker.H, CARD_INK_SWATCH.cx, CARD_INK_SWATCH.cy, CARD_INK_SWATCH.radius)) {
    ctx.strokeStyle = "rgba(255, 255, 255, 0.75)";
    ctx.lineWidth = 1.25;
    ctx.stroke();
  }
  const sampleR = CARD_INK_SWATCH.radius * CARD_INK_SWATCH.sampleRatio;
  if (drawProjectedCircle(cam, marker.H, CARD_INK_SWATCH.cx, CARD_INK_SWATCH.cy, sampleR)) {
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = "#00e5ff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();
  }

  // Projected square buttons + live dwell progress feedback
  for (const btn of CARD_BUTTONS) {
    const pts = quadPoints(cam, marker.H, btn.x, btn.y, btn.w, btn.h);
    if (!pts) continue;

    const st = hoverMap.get(`${marker.id}:${btn.id}`);
    const center = markerCellToPixel(cam, marker.H, btn.x + btn.w / 2, btn.y + btn.h / 2);

    drawQuad(pts);
    if (st) {
      const justFired = st.triggered && now - st.triggeredAtMs < 450;
      ctx.fillStyle = st.triggered
        ? justFired
          ? "rgba(0, 230, 118, 0.52)"
          : "rgba(0, 230, 118, 0.28)"
        : "rgba(0, 190, 255, 0.25)";
      ctx.fill();
      ctx.strokeStyle = st.triggered ? "#00e676" : "#00e5ff";
      ctx.lineWidth = 2.5;
      ctx.stroke();
    } else {
      ctx.fillStyle = "rgba(0, 180, 255, 0.08)";
      ctx.fill();
      ctx.strokeStyle = "rgba(0, 180, 255, 0.7)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    if (center) {
      const [cx, cy] = center;
      if (st) {
        const isBursting = btn.id === "print" && !st.triggered && st.elapsedMs >= hover.dwellMs * 0.5;
        const burstFrames = isBursting ? (printBursts.get(marker.id)?.frameCount ?? 0) : 0;
        const ringColor = st.triggered ? "#00e676" : isBursting ? "#ffab00" : "#00e5ff";

        // Radial dwell progress ring (0 -> 100% over dwellMs; turns amber during 500..1000ms Print burst capture)
        const r = 18;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(0, 0, 0, 0.45)";
        ctx.lineWidth = 4;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * st.progress);
        ctx.strokeStyle = ringColor;
        ctx.lineWidth = 4;
        ctx.stroke();

        const label = st.triggered
          ? `${btn.label.toUpperCase()} ✓`
          : isBursting
            ? `SAMPLING ${burstFrames}f`
            : `${btn.label.toUpperCase()} ${Math.round(st.progress * 100)}%`;
        ctx.font = "bold 11px ui-monospace, monospace";
        const tw = ctx.measureText(label).width;
        ctx.fillStyle = "rgba(0, 0, 0, 0.78)";
        ctx.fillRect(cx - tw / 2 - 4, cy - r - 18, tw + 8, 15);
        ctx.fillStyle = st.triggered ? "#00e676" : isBursting ? "#ffab00" : "#fff";
        ctx.fillText(label, cx - tw / 2, cy - r - 7);
      } else {
        ctx.font = "10px ui-monospace, monospace";
        const tw = ctx.measureText(btn.label).width;
        ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
        ctx.fillRect(cx - tw / 2 - 3, cy - 6, tw + 6, 12);
        ctx.fillStyle = "#fff";
        ctx.fillText(btn.label, cx - tw / 2, cy + 3);
      }
    }
  }
}

function drawOverlays(
  grab: GrabResult,
  handRes: HandFrameResult,
  cam: ResolvedCamera,
  active: readonly HoverState[],
  now: number,
): void {
  const hoverMap = new Map<string, HoverState>();
  for (const h of active) hoverMap.set(`${h.markerId}:${h.button}`, h);

  for (const marker of grab.markers) {
    drawCardOverlay(marker, cam, hoverMap, inkTracker.get(marker.id), now);
  }

  drawHands(ctx, handRes.hands, {
    showSkeleton: showHandsCb.checked,
    showIndexTip: true,
  });
}

void refreshCameras();
