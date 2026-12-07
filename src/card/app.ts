/*
 * Paper Card CV UI — Unified Top-Down Canvas (180-deg rotated, perspective-corrected).
 *
 * - Estimates the physical desk plane from detected 3D card poses (R, t) and renders the
 *   live webcam video as a top-down, 180-deg rotated WebGL2 surface.
 * - Samples each card's ink swatch (inner 80% radius), runs real-time ink extraction,
 *   and renders extracted ink directly above the top-down video feed.
 * - On Print trigger (t > 1000 ms, burst-averaged over t = 500..1000 ms), stamps a new
 *   independent, transformable InkInstance (x, y, widthMm, heightMm, rotation, scale)
 *   locked to the card's physical desk pose.
 */

import { FrameGrabber, type GrabResult, listCameras, loadTracker, openCamera } from "../cv/browser.ts";
import { type HandDetection, type Handedness, type HandFrameResult, HandTracker } from "../cv/hand.ts";
import defaultIntrinsics from "../cv/intrinsics.json";
import { type CameraIntrinsics, type Marker, type MarkerTracker, type ResolvedCamera, resolveCamera } from "../cv/tracker.ts";
import {
  type CapturedCardContent,
  captureInkInBBox,
  type CaptureSession,
  cardWindowDeskBBox,
  compositeAdditiveContent,
  type DeskInkDrawable,
  unionBBox,
} from "./capture.ts";
import {
  DeskPlaneEstimator,
  type DeskPlaneView,
  deskMmToScreen,
  markerCellToDeskMm,
  rawPixelToDeskMm,
  TopDownVideoRenderer,
} from "./desk.ts";
import { type BurstCaptureResult, CardInkExtractor, InkBurstAccumulator } from "./extract.ts";
import { ButtonHoverController, type ButtonHoverSample, type CardButtonEvent, type HoverState } from "./hover.ts";
import { type CardInkState, InkColorTracker, sampleInkFromCanvas } from "./ink.ts";
import {
  CARD_BUTTONS,
  CARD_CANVAS,
  CARD_CAPTURE_WINDOW,
  CARD_INK_SWATCH,
  type CardButtonId,
  hitTestCardButton,
  invert3x3,
  pixelToMarkerCell,
} from "./layout.ts";
import {
  getDevGeminiKey,
  loadSavedGeminiKey,
  renderCardToPixelArt,
  saveGeminiKey,
} from "./render.ts";
import {
  createScaleSession,
  SCALE_MIN,
  SCALE_REF_DIST_MM,
  SCALE_RESET_MS,
  type ScaleSession,
  updateScaleSession,
} from "./scale.ts";
import {
  getDevElevenLabsKey,
  loadSavedElevenLabsKey,
  MicPcmCapturer,
  saveElevenLabsKey,
  startVoiceCapture,
  type VoiceCaptureHandle,
} from "./voice.ts";

/* ---- Card button event hooks ---- */

type CardEventHandlers = Record<CardButtonId, (event: CardButtonEvent) => void>;

const cardEventHandlers: CardEventHandlers = {
  scan(_event) {
    // Panning scan session start is handled in the CV loop when the event fires.
  },
  stamp(_event) {
    // Stamping live burst ink or assigned scanned content is handled in the CV loop when the event fires.
  },
  scale(_event) {
    // Two-finger distance scaling & 1000 ms solo-hold reset are handled in the CV loop.
  },
  render(_event) {
    // Voice-prompted Gemini 3.1 Flash Lite Image rendering is handled in the CV loop when the event fires.
  },
  delete(_event) {
    // Clearing assigned scanned content is handled in the CV loop when the event fires.
  },
};

/* ---- Transformable Ink Instance (ready for future move / rotate / resize) ---- */

export type InkInstance = {
  id: number;
  markerId: number;
  canvas: HTMLCanvasElement;
  hex: string;
  frameCount: number;
  /** Center position on the top-down desk plane (millimeters). */
  x: number;
  y: number;
  /** Base physical dimensions on the desk plane (millimeters). */
  widthMm: number;
  heightMm: number;
  /** In-plane rotation in radians. */
  rotation: number;
  /** Uniform scale multiplier (1.0 = physical 1:1 size). */
  scale: number;
  /** Render with nearest-neighbor scaling to preserve crisp pixel-art edges. */
  pixelated?: boolean;
  /** Origin label for sidebar display. */
  kind?: "ink" | "scanned" | "rendered";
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
const geminiKeyIn = $<HTMLInputElement>("geminiKey");
const elevenLabsKeyIn = $<HTMLInputElement>("elevenLabsKey");
const saveApiKeysBtn = $<HTMLButtonElement>("saveApiKeys");
const apiKeyStatusEl = $("apiKeyStatus");
const resetPlaneBtn = $<HTMLButtonElement>("resetPlane");
const toggleBtn = $<HTMLButtonElement>("toggle");
const clearPrintsBtn = $<HTMLButtonElement>("clearPrints");
const clearLogBtn = $<HTMLButtonElement>("clearLog");
const errorEl = $("error");
const statsEl = $("stats");
const planeStatusEl = $("planeStatus");
const printsEl = $("prints");
const cardsEl = $("cards");
const eventsEl = $("events");
const bgCanvas = $<HTMLCanvasElement>("bgView");
const overlayCanvas = $<HTMLCanvasElement>("overlay");
const ctx = overlayCanvas.getContext("2d")!;
const video = $<HTMLVideoElement>("video");

// Offscreen scratch canvas for reading raw camera patches (swatch + ink extraction) without GPU readback.
const rawCanvas = document.createElement("canvas");
const rawCtx = rawCanvas.getContext("2d", { willReadFrequently: true })!;

const topDownRenderer = new TopDownVideoRenderer(bgCanvas);
const deskPlane = new DeskPlaneEstimator(0.08);

let tracker: MarkerTracker | undefined;
let handTracker: HandTracker | undefined;
let grabber: FrameGrabber | undefined;
let stream: MediaStream | undefined;
let running = false;
let lastDeskView: DeskPlaneView | undefined;

const hover = new ButtonHoverController({ dwellMs: 1000, graceMs: 180 });
const inkTracker = new InkColorTracker(0.25);
const inkExtractor = new CardInkExtractor();

type CardInkLayer = {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imgData: ImageData;
  inkPixels: number;
};

type VoiceRenderSession = {
  markerId: number;
  hand: Handedness;
  generation: number;
  startedAtMs: number;
  lastHoveredMs: number;
  lastCardSeenMs: number;
  /** Source sketch or captured content, or null for text-only generation on a blank card. */
  srcCanvas: HTMLCanvasElement | null;
  srcWidthMm: number;
  srcHeightMm: number;
  preserveColor: boolean;
  geminiKey: string;
  handle: VoiceCaptureHandle;
  released: boolean;
};

const cardInkLayers = new Map<number, CardInkLayer>();
const printBursts = new Map<number, InkBurstAccumulator>();
const capturedByCard = new Map<number, CapturedCardContent>();
const scaleByCard = new Map<number, number>();
const renderingCardIds = new Set<number>();
const renderGeneration = new Map<number, number>();
const renderAbortControllers = new Map<number, AbortController>();
const printedInstances: InkInstance[] = [];
const micCapturer = new MicPcmCapturer();
let captureSession: CaptureSession | null = null;
let scaleSession: ScaleSession | null = null;
let voiceRenderSession: VoiceRenderSession | null = null;
let nextPrintId = 1;

function initApiKeyUi(): void {
  const savedGemini = loadSavedGeminiKey();
  const savedEleven = loadSavedElevenLabsKey();
  const devGemini = getDevGeminiKey();
  const devEleven = getDevElevenLabsKey();

  if (savedGemini) geminiKeyIn.value = savedGemini;
  else if (devGemini) geminiKeyIn.placeholder = "Gemini (.env ready)";

  if (savedEleven) elevenLabsKeyIn.value = savedEleven;
  else if (devEleven) elevenLabsKeyIn.placeholder = "11Labs (.env ready)";

  const hasGemini = Boolean(savedGemini || devGemini);
  const hasEleven = Boolean(savedEleven || devEleven);
  if (savedGemini && savedEleven) {
    apiKeyStatusEl.textContent = "saved";
  } else if (hasGemini && hasEleven) {
    apiKeyStatusEl.textContent = "ready (.env)";
  }

  // Keep readonly until user explicitly focuses/clicks to block password-manager autofill prompts.
  for (const input of [geminiKeyIn, elevenLabsKeyIn]) {
    const unlock = () => {
      if (input.readOnly) input.readOnly = false;
    };
    input.addEventListener("pointerdown", unlock);
    input.addEventListener("focus", unlock);
    input.addEventListener("input", () => {
      apiKeyStatusEl.textContent = "";
    });
  }

  const commitKeys = () => {
    const gVal = geminiKeyIn.value.trim();
    const eVal = elevenLabsKeyIn.value.trim();
    saveGeminiKey(gVal);
    saveElevenLabsKey(eVal);
    if (gVal || eVal) {
      apiKeyStatusEl.textContent = "saved";
    } else if (getDevGeminiKey() || getDevElevenLabsKey()) {
      apiKeyStatusEl.textContent = "using .env";
    } else {
      apiKeyStatusEl.textContent = "cleared";
    }
    if (getActiveGeminiKey() && getActiveElevenLabsKey() && errorEl.textContent.includes("API key")) {
      errorEl.textContent = "";
    }
  };
  saveApiKeysBtn.addEventListener("click", commitKeys);
  for (const input of [geminiKeyIn, elevenLabsKeyIn]) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commitKeys();
        input.blur();
      }
    });
  }
}

function getActiveGeminiKey(): string {
  return geminiKeyIn.value.trim() || loadSavedGeminiKey() || getDevGeminiKey();
}

function getActiveElevenLabsKey(): string {
  return elevenLabsKeyIn.value.trim() || loadSavedElevenLabsKey() || getDevElevenLabsKey();
}

function cancelVoiceRenderSession(markerId?: number): void {
  if (!voiceRenderSession) return;
  if (markerId !== undefined && voiceRenderSession.markerId !== markerId) return;
  const session = voiceRenderSession;
  voiceRenderSession = null;
  session.handle.abort();
}

function bumpRenderGeneration(markerId: number): number {
  const prevCtrl = renderAbortControllers.get(markerId);
  if (prevCtrl) {
    prevCtrl.abort();
    renderAbortControllers.delete(markerId);
  }
  const next = (renderGeneration.get(markerId) ?? 0) + 1;
  renderGeneration.set(markerId, next);
  return next;
}

function getCardScale(markerId: number): number {
  return scaleByCard.get(markerId) ?? 1;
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

function getPrintBurst(markerId: number): InkBurstAccumulator {
  let acc = printBursts.get(markerId);
  if (!acc) {
    acc = new InkBurstAccumulator(inkExtractor.width, inkExtractor.height);
    printBursts.set(markerId, acc);
  }
  return acc;
}

/** Compute a card drawing canvas's metric 2D pose (x, y, widthMm, heightMm, rotation) on the top-down desk plane. */
function cardCanvasDeskTransform(
  view: DeskPlaneView,
  markerH: ArrayLike<number>,
): { x: number; y: number; widthMm: number; heightMm: number; rotation: number } | null {
  const cxCell = CARD_CANVAS.x + CARD_CANVAS.w * 0.5;
  const cyCell = CARD_CANVAS.y + CARD_CANVAS.h * 0.5;
  const c = markerCellToDeskMm(view, markerH, cxCell, cyCell);
  const r = markerCellToDeskMm(view, markerH, CARD_CANVAS.x + CARD_CANVAS.w, cyCell);
  const b = markerCellToDeskMm(view, markerH, cxCell, CARD_CANVAS.y + CARD_CANVAS.h);
  if (!c || !r || !b) return null;

  const dxR = r[0] - c[0];
  const dyR = r[1] - c[1];
  const dxB = b[0] - c[0];
  const dyB = b[1] - c[1];
  const widthMm = Math.hypot(dxR, dyR) * 2;
  const heightMm = Math.hypot(dxB, dyB) * 2;
  const rotation = Math.atan2(dyR, dxR);
  return { x: c[0], y: c[1], widthMm, heightMm, rotation };
}

/** Stamp a new independent InkInstance cloned from a card's captured content at the card's current desk pose. */
function addPrintedCapturedInstance(
  markerId: number,
  captured: CapturedCardContent,
  view: DeskPlaneView,
  markerH: ArrayLike<number>,
): void {
  const pose = cardCanvasDeskTransform(view, markerH);
  if (!pose) return;

  const c = document.createElement("canvas");
  c.width = captured.canvas.width;
  c.height = captured.canvas.height;
  c.getContext("2d")!.drawImage(captured.canvas, 0, 0);

  printedInstances.push({
    id: nextPrintId++,
    markerId,
    canvas: c,
    hex: captured.hex,
    frameCount: 0,
    x: pose.x,
    y: pose.y,
    widthMm: captured.widthMm,
    heightMm: captured.heightMm,
    rotation: pose.rotation,
    scale: getCardScale(markerId),
    pixelated: captured.pixelated,
    kind: captured.kind ?? "scanned",
  });
  renderPrintsList();
}

/** Create a new independent transformable InkInstance locked to the card's current desk pose. */
function addPrintedInstance(markerId: number, burst: BurstCaptureResult, view: DeskPlaneView, markerH: ArrayLike<number>): void {
  const pose = cardCanvasDeskTransform(view, markerH);
  if (!pose) return;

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
    hex: burst.displayColor.hex,
    frameCount: burst.frameCount,
    x: pose.x,
    y: pose.y,
    widthMm: pose.widthMm,
    heightMm: pose.heightMm,
    rotation: pose.rotation,
    scale: getCardScale(markerId),
  });
  renderPrintsList();
}

function renderPrintsList(): void {
  if (printedInstances.length === 0) {
    printsEl.replaceChildren();
    return;
  }
  const items = [...printedInstances].reverse().map((inst) => {
    const li = document.createElement("li");
    const scaleSuffix = Math.abs(inst.scale - 1) >= 0.015 ? ` · ${inst.scale.toFixed(2)}×` : "";
    const kindLabel =
      inst.kind === "rendered" ? "pixel art" : inst.frameCount > 0 ? `${inst.frameCount}f` : "scanned";
    li.innerHTML =
      `<span class="swatch-box" style="background:${inst.hex}"></span>` +
      `<span class="ev-card">#${inst.id}</span>` +
      `<span class="print-meta">card ${inst.markerId} · ${kindLabel}${scaleSuffix}</span>`;
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-del";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => {
      const idx = printedInstances.findIndex((p) => p.id === inst.id);
      if (idx !== -1) {
        printedInstances.splice(idx, 1);
        renderPrintsList();
        if (!running && lastDeskView) drawStaticOverlay(lastDeskView);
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
  if (!running && lastDeskView) drawStaticOverlay(lastDeskView);
});

resetPlaneBtn.addEventListener("click", () => {
  deskPlane.reset();
  planeStatusEl.textContent = "plane reset — waiting for card pose...";
});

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

function appendEventLog(ev: CardButtonEvent, detail?: string): void {
  eventCount++;
  const time = new Date().toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const li = document.createElement("li");
  const timeSpan = document.createElement("span");
  timeSpan.className = "ev-time";
  timeSpan.textContent = time;
  const cardSpan = document.createElement("span");
  cardSpan.className = "ev-card";
  cardSpan.textContent = `CARD ${ev.markerId}`;
  const btnSpan = document.createElement("span");
  btnSpan.className = "ev-btn";
  btnSpan.textContent = ev.button.toUpperCase();
  const tailSpan = document.createElement("span");
  tailSpan.className = "ev-hand";
  tailSpan.textContent = detail ?? ev.hand;
  li.append(timeSpan, cardSpan, btnSpan, tailSpan);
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
  const cellMm = +cellSel.value;
  tracker?.setOptions({
    camera: cameraIntrinsics,
    cellMm,
    idCount: Math.max(4, Math.min(4096, +idsIn.value || 128)),
    minKnownBits: 14,
  });
  inkExtractor.cellMm = cellMm;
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

    // Pre-warm microphone inside the Start click user gesture so recording at t=1000ms has zero startup lag.
    void micCapturer.warmup().catch(() => {});

    grabber = new FrameGrabber(tracker, video);
    tracker.reset();
    hover.reset();
    inkTracker.reset();
    cardInkLayers.clear();
    captureSession = null;
    scaleSession = null;
    cancelVoiceRenderSession();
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
  captureSession = null;
  scaleSession = null;
  cancelVoiceRenderSession();
  micCapturer.dispose();
  for (const ctrl of renderAbortControllers.values()) ctrl.abort();
  renderAbortControllers.clear();
  for (const acc of printBursts.values()) acc.reset();
  if (lastDeskView) drawStaticOverlay(lastDeskView);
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
window.addEventListener("beforeunload", () => {
  cancelVoiceRenderSession();
  micCapturer.dispose();
  handTracker?.close();
});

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
  const seenIds = new Set(all.map((s) => s.markerId));
  for (const id of capturedByCard.keys()) seenIds.add(id);
  if (seenIds.size === 0) {
    cardsEl.replaceChildren();
    return;
  }
  const byId = new Map(all.map((s) => [s.markerId, s]));
  const visible = new Set(visibleIds);
  const items = [...seenIds]
    .sort((a, b) => a - b)
    .map((id) => {
      const st = byId.get(id);
      const cap = capturedByCard.get(id);
      const sc = getCardScale(id);
      const li = document.createElement("li");
      if (!visible.has(id)) li.className = "card-stale";
      const hex = st ? st.color.hex : "#ffffff";
      const isListening = voiceRenderSession?.markerId === id;
      const isRendering = renderingCardIds.has(id);
      const badge = isListening
        ? `<span class="cap-badge" style="background:#dc2626">${voiceRenderSession!.released ? "STT…" : "● REC"}</span>`
        : isRendering
          ? `<span class="cap-badge" style="background:#d97706">RENDER…</span>`
          : cap
            ? `<span class="cap-badge">${cap.kind === "rendered" ? "PIXEL" : "SCAN"}</span>`
            : "";
      const scaleBadge = Math.abs(sc - 1) >= 0.015 ? `<span class="scale-badge">${sc.toFixed(2)}×</span>` : "";
      const right = st ? `<span class="ink-rgb">${st.color.r},${st.color.g},${st.color.b}</span>` : "";
      li.innerHTML =
        `<span class="swatch-box" style="background:${hex}"></span>` +
        `<span class="ev-card">CARD ${id}</span>` +
        badge +
        scaleBadge +
        (st ? `<span class="ink-hex">${hex.toUpperCase()}</span>` : "") +
        right;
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

        // Lock perspective correction while a Capture scan is active; otherwise track desk plane normally.
        let view: DeskPlaneView;
        if (captureSession) {
          view = captureSession.lockedView;
        } else {
          deskPlane.update(grab.markers);
          view = deskPlane.buildView(cam, grab.width, grab.width, grab.height);
        }
        lastDeskView = view;

        // Render perspective-corrected, 180-deg rotated video feed on GPU.
        topDownRenderer.render(video, grab.width, grab.height, cam, view);

        // Draw raw video to offscreen scratch canvas only when cards are present for fast patch readback.
        if (grab.markers.length > 0) {
          if (rawCanvas.width !== grab.width || rawCanvas.height !== grab.height) {
            rawCanvas.width = grab.width;
            rawCanvas.height = grab.height;
          }
          rawCtx.drawImage(video, 0, 0, grab.width, grab.height);
        }

        // 1. Hit-test fingertips against card buttons and advance dwell hover state.
        const samples: ButtonHoverSample[] = [];
        const hInvMap = new Map<number, Float64Array>();
        const markerById = new Map<number, Marker>();
        for (const marker of grab.markers) {
          markerById.set(marker.id, marker);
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

        // Burst-capture physical pen ink during Stamp or Render hold (only for cards without assigned content).
        const burstStartMs = hover.dwellMs * 0.5;
        const capturingPrintIds = new Set<number>();
        for (const st of active) {
          if (
            (st.button === "stamp" || st.button === "render") &&
            !st.triggered &&
            st.elapsedMs >= burstStartMs &&
            !capturedByCard.has(st.markerId)
          ) {
            capturingPrintIds.add(st.markerId);
          }
        }
        for (const ev of events) {
          if ((ev.button === "stamp" || ev.button === "render") && !capturedByCard.has(ev.markerId)) {
            capturingPrintIds.add(ev.markerId);
          }
        }
        for (const [id, acc] of printBursts) {
          if (!capturingPrintIds.has(id) && acc.frameCount > 0) acc.reset();
        }

        // 2. Sample ink swatch, extract live ink, and accumulate frames during Print burst window.
        let frameInkMs = 0;
        for (const marker of grab.markers) {
          const Hinv = hInvMap.get(marker.id);
          if (!Hinv || !isSwatchOccludedByHand(cam, Hinv, handRes.hands)) {
            const rawInk = sampleInkFromCanvas(rawCtx, grab.width, grab.height, cam, marker.H, CARD_INK_SWATCH);
            if (rawInk) inkTracker.update(marker.id, rawInk, now);
          }

          const inkState = inkTracker.get(marker.id);
          const isCapturingPrint = capturingPrintIds.has(marker.id);
          const hasCaptured = capturedByCard.has(marker.id);
          if (inkState && !hasCaptured && (showInkCb.checked || isCapturingPrint)) {
            const layer = getCardInkLayer(marker.id);
            const res = inkExtractor.extractFromCanvas(
              rawCtx,
              grab.width,
              grab.height,
              cam,
              marker.H,
              inkState.color,
              layer.imgData.data,
            );
            layer.ctx.putImageData(layer.imgData, 0, 0);
            layer.inkPixels = res.inkPixels;
            if (isCapturingPrint) {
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

        // 3. Fire triggered events (Scan, Stamp, Scale, Render, Delete).
        for (const ev of events) {
          if (ev.button === "scan") {
            const marker = markerById.get(ev.markerId);
            if (marker && !captureSession) {
              const initBox = cardWindowDeskBBox(view, marker.H);
              if (initBox) {
                // Snapshot existing live hand-drawn ink if no assigned content exists yet (for additive scanning).
                let baseContent: CapturedCardContent | undefined;
                let baseScale: number | undefined;
                if (!capturedByCard.has(ev.markerId)) {
                  const layer = cardInkLayers.get(ev.markerId);
                  const pose = cardCanvasDeskTransform(view, marker.H);
                  if (layer && layer.inkPixels > 0 && pose) {
                    const snap = document.createElement("canvas");
                    snap.width = layer.canvas.width;
                    snap.height = layer.canvas.height;
                    snap.getContext("2d")!.drawImage(layer.canvas, 0, 0);
                    baseContent = {
                      markerId: ev.markerId,
                      canvas: snap,
                      hex: inkTracker.get(ev.markerId)?.color.hex ?? "#111111",
                      widthMm: pose.widthMm,
                      heightMm: pose.heightMm,
                      inkPixels: layer.inkPixels,
                      capturedAtMs: now,
                      kind: "scanned",
                    };
                    baseScale = getCardScale(ev.markerId);
                  }
                }
                captureSession = {
                  markerId: ev.markerId,
                  startedAtMs: now,
                  lastHoveredMs: now,
                  lastCardSeenMs: now,
                  bbox: initBox,
                  lockedView: view,
                  baseContent,
                  baseScale,
                };
                appendEventLog(ev, "SCAN START");
              }
            }
            cardEventHandlers.scan(ev);
          } else if (ev.button === "stamp") {
            const marker = markerById.get(ev.markerId);
            const captured = capturedByCard.get(ev.markerId);
            if (captured && marker) {
              addPrintedCapturedInstance(ev.markerId, captured, view, marker.H);
              appendEventLog(ev, captured.kind === "rendered" ? "PIXEL ART" : "SCANNED");
            } else {
              const acc = printBursts.get(ev.markerId);
              const burst = acc?.finalize(inkExtractor);
              if (burst && marker) {
                addPrintedInstance(ev.markerId, burst, view, marker.H);
              }
              acc?.reset();
              appendEventLog(ev);
            }
            cardEventHandlers.stamp(ev);
          } else if (ev.button === "scale") {
            const marker = markerById.get(ev.markerId);
            if (marker && !scaleSession && !captureSession) {
              scaleSession = createScaleSession(ev.markerId, getCardScale(ev.markerId), now, view, marker.H);
              appendEventLog(ev, "SCALE START");
            }
            cardEventHandlers.scale(ev);
          } else if (ev.button === "render") {
            const marker = markerById.get(ev.markerId);
            const geminiKey = getActiveGeminiKey();
            const elevenLabsKey = getActiveElevenLabsKey();
            if (!geminiKey || !elevenLabsKey) {
              const missing = [!geminiKey ? "Gemini" : "", !elevenLabsKey ? "ElevenLabs" : ""].filter(Boolean).join(" & ");
              errorEl.textContent = `Enter and save your ${missing} API key in the toolbar before voice rendering.`;
              appendEventLog(ev, "NO API KEY");
            } else if (
              marker &&
              !captureSession &&
              !scaleSession &&
              !voiceRenderSession &&
              !renderingCardIds.has(ev.markerId)
            ) {
              let srcCanvas: HTMLCanvasElement | null = null;
              let srcW = 0;
              let srcH = 0;
              let preserveColor = false;
              const existing = capturedByCard.get(ev.markerId);
              if (existing) {
                srcCanvas = existing.canvas;
                srcW = existing.widthMm;
                srcH = existing.heightMm;
                // Preserve full RGB for rendered artwork or scanned/composited pixel art;
                // keep contour black-on-white conversion for scanned raw pen ink.
                preserveColor = existing.kind === "rendered" || Boolean(existing.pixelated);
              } else {
                const pose = cardCanvasDeskTransform(view, marker.H);
                const cellMm = +cellSel.value || 3.76;
                srcW = pose?.widthMm ?? CARD_CANVAS.w * cellMm;
                srcH = pose?.heightMm ?? CARD_CANVAS.h * cellMm;

                const acc = printBursts.get(ev.markerId);
                const burst = acc?.finalize(inkExtractor);
                acc?.reset();
                if (burst && burst.inkPixels > 0) {
                  const c = document.createElement("canvas");
                  c.width = burst.width;
                  c.height = burst.height;
                  const cctx = c.getContext("2d")!;
                  const img = cctx.createImageData(burst.width, burst.height);
                  img.data.set(burst.rgba);
                  cctx.putImageData(img, 0, 0);
                  srcCanvas = c;
                } else {
                  const layer = cardInkLayers.get(ev.markerId);
                  if (layer && layer.inkPixels > 0) {
                    const c = document.createElement("canvas");
                    c.width = layer.canvas.width;
                    c.height = layer.canvas.height;
                    c.getContext("2d")!.drawImage(layer.canvas, 0, 0);
                    srcCanvas = c;
                  }
                }
              }

              if (srcW > 1 && srcH > 1) {
                const targetId = ev.markerId;
                const gen = bumpRenderGeneration(targetId);
                // Start recording & buffering PCM16 immediately at t=1000ms while ElevenLabs connects concurrently.
                const handle = startVoiceCapture(micCapturer, elevenLabsKey);
                const session: VoiceRenderSession = {
                  markerId: targetId,
                  hand: ev.hand,
                  generation: gen,
                  startedAtMs: now,
                  lastHoveredMs: now,
                  lastCardSeenMs: now,
                  srcCanvas,
                  srcWidthMm: srcW,
                  srcHeightMm: srcH,
                  preserveColor,
                  geminiKey,
                  handle,
                  released: false,
                };
                voiceRenderSession = session;
                errorEl.textContent = "";
                appendEventLog(ev, srcCanvas ? "● LISTENING…" : "● LISTENING (NEW)…");
                renderCardsPanel(grab.markers.map((m) => m.id));

                void handle.result
                  .then((rawTranscript) => {
                    if (voiceRenderSession === session) voiceRenderSession = null;
                    if (renderGeneration.get(targetId) !== gen) return;

                    const prompt = rawTranscript.trim();
                    if (!session.srcCanvas && !prompt) {
                      errorEl.textContent = "Blank card: speak a prompt while holding Render to generate an image.";
                      appendEventLog(
                        { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                        "NO SPEECH",
                      );
                      return;
                    }
                    const preview = prompt.length > 36 ? `${prompt.slice(0, 35)}…` : prompt;
                    appendEventLog(
                      { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                      prompt ? `"${preview}"` : "DEFAULT STYLE",
                    );

                    const abortCtrl = new AbortController();
                    renderAbortControllers.set(targetId, abortCtrl);
                    renderingCardIds.add(targetId);
                    renderCardsPanel([]);

                    return renderCardToPixelArt({
                      markerId: targetId,
                      sourceCanvas: session.srcCanvas,
                      sourceWidthMm: session.srcWidthMm,
                      sourceHeightMm: session.srcHeightMm,
                      apiKey: session.geminiKey,
                      userPrompt: prompt,
                      nowMs: performance.now(),
                      preserveColor: session.preserveColor,
                      signal: abortCtrl.signal,
                    })
                      .then((rendered) => {
                        if (renderGeneration.get(targetId) !== gen) return;
                        capturedByCard.set(targetId, rendered);
                        appendEventLog(
                          { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                          `PIXEL ${Math.round(rendered.widthMm)}×${Math.round(rendered.heightMm)}mm`,
                        );
                      })
                      .catch((err) => {
                        if (renderGeneration.get(targetId) !== gen) return;
                        if ((err as DOMException)?.name === "AbortError") return;
                        const msg = String((err as Error)?.message ?? err);
                        errorEl.textContent = msg;
                        appendEventLog(
                          { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                          "RENDER ERROR",
                        );
                      })
                      .finally(() => {
                        if (renderAbortControllers.get(targetId) === abortCtrl) {
                          renderAbortControllers.delete(targetId);
                        }
                        renderingCardIds.delete(targetId);
                      });
                  })
                  .catch((err) => {
                    if (voiceRenderSession === session) voiceRenderSession = null;
                    if (renderGeneration.get(targetId) !== gen) return;
                    if ((err as DOMException)?.name === "AbortError") return;
                    const msg = String((err as Error)?.message ?? err);
                    errorEl.textContent = msg;
                    appendEventLog(
                      { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                      "STT ERROR",
                    );
                  });
              }
            }
            cardEventHandlers.render(ev);
          } else if (ev.button === "delete") {
            cancelVoiceRenderSession(ev.markerId);
            bumpRenderGeneration(ev.markerId);
            renderingCardIds.delete(ev.markerId);
            const hadCap = capturedByCard.delete(ev.markerId);
            renderCardsPanel(grab.markers.map((m) => m.id));
            appendEventLog(ev, hadCap ? "CLEARED" : ev.hand);
            cardEventHandlers.delete(ev);
          }
        }

        // 4. Advance active Scan session: expand canonical top-down bbox as card pans, finalize on button release.
        if (captureSession) {
          const capId = captureSession.markerId;
          const capMarker = markerById.get(capId);
          if (capMarker) {
            captureSession.lastCardSeenMs = now;
            const curBox = cardWindowDeskBBox(captureSession.lockedView, capMarker.H);
            if (curBox) unionBBox(captureSession.bbox, curBox);
          }
          const stillOnScan = samples.some((s) => s.markerId === capId && s.button === "scan");
          if (stillOnScan) {
            captureSession.lastHoveredMs = now;
          }

          // Finalize when finger is released (>180 ms off button while card is visible) or card lost (>450 ms).
          const released =
            (capMarker !== undefined && now - captureSession.lastHoveredMs > 180) ||
            now - captureSession.lastCardSeenMs > 450;

          if (released) {
            // Collect all extracted ink drawables in the extract layer (stamped instances + other visible cards).
            const sources: DeskInkDrawable[] = [...printedInstances];
            for (const other of grab.markers) {
              if (other.id === capId) continue;
              const otherCap = capturedByCard.get(other.id);
              const otherPose = cardCanvasDeskTransform(captureSession.lockedView, other.H);
              if (!otherPose) continue;
              if (otherCap) {
                sources.push({
                  canvas: otherCap.canvas,
                  x: otherPose.x,
                  y: otherPose.y,
                  widthMm: otherCap.widthMm,
                  heightMm: otherCap.heightMm,
                  rotation: otherPose.rotation,
                  scale: getCardScale(other.id),
                  pixelated: otherCap.pixelated,
                });
              } else {
                const otherLayer = cardInkLayers.get(other.id);
                if (otherLayer && otherLayer.inkPixels > 0) {
                  sources.push({
                    canvas: otherLayer.canvas,
                    x: otherPose.x,
                    y: otherPose.y,
                    widthMm: otherPose.widthMm,
                    heightMm: otherPose.heightMm,
                    rotation: otherPose.rotation,
                    scale: getCardScale(other.id),
                  });
                }
              }
            }

            const result = captureInkInBBox(capId, captureSession.bbox, sources, captureSession.lockedView.pxPerMm, now);
            if (result) {
              // Additive scanning: stack newly scanned object ABOVE existing content on the card.
              const existingAssigned = capturedByCard.get(capId);
              const base = existingAssigned ?? captureSession.baseContent;
              const baseScale = existingAssigned ? getCardScale(capId) : (captureSession.baseScale ?? 1);
              if (base) {
                const combined = compositeAdditiveContent(
                  capId,
                  base,
                  baseScale,
                  result,
                  captureSession.lockedView.pxPerMm,
                  now,
                );
                capturedByCard.set(capId, combined);
                scaleByCard.set(capId, 1);
                appendEventLog(
                  { markerId: capId, button: "scan", hand: "Unknown", timestampMs: now },
                  `ADD ${Math.round(result.widthMm)}×${Math.round(result.heightMm)}mm`,
                );
              } else {
                capturedByCard.set(capId, result);
                // Keep scanned content at its exact 1:1 apparent size on the desk (do not inherit any prior scale-up).
                scaleByCard.set(capId, 1);
                appendEventLog(
                  { markerId: capId, button: "scan", hand: "Unknown", timestampMs: now },
                  `${Math.round(result.widthMm)}×${Math.round(result.heightMm)}mm`,
                );
              }
            } else {
              appendEventLog(
                { markerId: capId, button: "scan", hand: "Unknown", timestampMs: now },
                "EMPTY",
              );
            }
            captureSession = null;
            renderCardsPanel(grab.markers.map((m) => m.id));
          }
        }

        // 5. Advance active Scale session: second finger distance sets scale, or 1000 ms solo-hold resets to 1.00x.
        if (scaleSession) {
          const sid = scaleSession.markerId;
          const sMarker = markerById.get(sid);
          const stillOnScale = samples.some((s) => s.markerId === sid && s.button === "scale");
          const outcome = updateScaleSession(
            scaleSession,
            now,
            view,
            cam,
            sMarker?.H,
            hInvMap.get(sid),
            handRes.hands,
            stillOnScale,
            SCALE_RESET_MS,
            SCALE_REF_DIST_MM,
          );
          scaleByCard.set(sid, outcome.scale);
          if (outcome.justReset) {
            appendEventLog(
              { markerId: sid, button: "scale", hand: "Unknown", timestampMs: now },
              "RESET 1.00×",
            );
            renderCardsPanel(grab.markers.map((m) => m.id));
          }
          if (outcome.released) {
            if (!scaleSession.resetTriggered) {
              appendEventLog(
                { markerId: sid, button: "scale", hand: "Unknown", timestampMs: now },
                `${outcome.scale.toFixed(2)}×`,
              );
            }
            scaleSession = null;
            renderCardsPanel(grab.markers.map((m) => m.id));
          }
        }

        // 6. Advance active Voice Render session: record while finger holds Render, commit STT on hand removal.
        if (voiceRenderSession && !voiceRenderSession.released) {
          const vid = voiceRenderSession.markerId;
          const vMarker = markerById.get(vid);
          if (vMarker) {
            voiceRenderSession.lastCardSeenMs = now;
          }
          const stillOnRender = samples.some((s) => s.markerId === vid && s.button === "render");
          if (stillOnRender) {
            voiceRenderSession.lastHoveredMs = now;
          }
          const released =
            (vMarker !== undefined && now - voiceRenderSession.lastHoveredMs > 180) ||
            now - voiceRenderSession.lastCardSeenMs > 450;
          if (released) {
            voiceRenderSession.released = true;
            voiceRenderSession.handle.finish();
            appendEventLog(
              { markerId: vid, button: "render", hand: voiceRenderSession.hand, timestampMs: now },
              "TRANSCRIBING…",
            );
            renderCardsPanel(grab.markers.map((m) => m.id));
          }
        }

        drawTopDownOverlay(grab, handRes, cam, view, active, now);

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
          planeStatusEl.textContent = captureSession
            ? `SCAN ACTIVE (card #${captureSession.markerId}) · perspective locked`
            : scaleSession
              ? `SCALE ACTIVE (card #${scaleSession.markerId}) · ${scaleSession.currentScale.toFixed(2)}×${scaleSession.hadOtherFinger ? "" : " · hold alone 1s to reset"}`
              : voiceRenderSession
                ? voiceRenderSession.released
                  ? `TRANSCRIBING VOICE PROMPT (card #${voiceRenderSession.markerId}) via ElevenLabs…`
                  : `● VOICE RECORDING (card #${voiceRenderSession.markerId}) · ${voiceRenderSession.handle.state === "streaming" ? "live STT" : "buffering audio"} · lift finger to render`
                : renderingCardIds.size > 0
                  ? `RENDERING PIXEL ART (card #${[...renderingCardIds].join(", #")}) via Gemini 3.1 Flash Lite Image…`
                  : view.locked
                    ? `plane locked · z=${Math.round(view.distanceMm)} mm · ${view.pxPerMm.toFixed(2)} px/mm`
                    : "waiting for card pose (180° flat fallback)...";
          statsEl.textContent =
            `${grab.width}×${grab.height} (${grab.mode}) | ${win.fps.toFixed(1)} fps | ` +
            `marker ${win.markerAvg.toFixed(1)} ms | hand ${win.handAvg.toFixed(1)} ms (${handTracker.delegate}) | ` +
            `ink ${win.inkAvg.toFixed(1)} ms | cards ${grab.markers.length} | prints ${printedInstances.length} | hands ${handRes.hands.length}`;
        }
      }
    } finally {
      busy = false;
    }
  }
  schedule();
}

/* ---- Unified Top-Down Overlay Rendering (drawn above the rectified video feed) ---- */

function drawInkInstance(
  view: DeskPlaneView,
  inst: Pick<InkInstance, "canvas" | "x" | "y" | "widthMm" | "heightMm" | "rotation" | "scale" | "pixelated">,
): void {
  const [sx, sy] = deskMmToScreen(view, inst.x, inst.y);
  const wPx = inst.widthMm * view.pxPerMm * inst.scale;
  const hPx = inst.heightMm * view.pxPerMm * inst.scale;
  ctx.save();
  ctx.imageSmoothingEnabled = !inst.pixelated;
  ctx.translate(sx, sy);
  ctx.rotate(inst.rotation);
  ctx.drawImage(inst.canvas, -wPx * 0.5, -hPx * 0.5, wPx, hPx);
  ctx.restore();
}

function drawStaticOverlay(view: DeskPlaneView): void {
  if (overlayCanvas.width !== view.canvasW || overlayCanvas.height !== view.canvasH) {
    overlayCanvas.width = view.canvasW;
    overlayCanvas.height = view.canvasH;
  }
  ctx.clearRect(0, 0, view.canvasW, view.canvasH);
  for (const inst of printedInstances) {
    drawInkInstance(view, inst);
  }
}

function cellToScreen(view: DeskPlaneView, markerH: ArrayLike<number>, mx: number, my: number): [number, number] | null {
  const mm = markerCellToDeskMm(view, markerH, mx, my);
  return mm ? deskMmToScreen(view, mm[0], mm[1]) : null;
}

function drawTopDownQuad(pts: readonly [number, number][]): void {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
}

function drawTopDownCircle(view: DeskPlaneView, markerH: ArrayLike<number>, cx: number, cy: number, r: number, segs = 24): boolean {
  let started = false;
  ctx.beginPath();
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const p = cellToScreen(view, markerH, cx + Math.cos(a) * r, cy + Math.sin(a) * r);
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

function drawCardUiTopDown(
  marker: Marker,
  view: DeskPlaneView,
  hoverMap: Map<string, HoverState>,
  ink: CardInkState | undefined,
  now: number,
): void {
  // Subtle marker outer perimeter in top-down space
  const c0 = cellToScreen(view, marker.H, 0, 0);
  const c1 = cellToScreen(view, marker.H, 24, 0);
  const c2 = cellToScreen(view, marker.H, 24, 32);
  const c3 = cellToScreen(view, marker.H, 0, 32);
  if (c0 && c1 && c2 && c3) {
    drawTopDownQuad([c0, c1, c2, c3]);
    ctx.strokeStyle = "rgba(0, 220, 120, 0.7)";
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // Compact card ID + live ink color pill (or SCANNED / PIXEL ART / RENDERING indicator) + active scale badge
    const tx = Math.min(c0[0], c1[0], c2[0], c3[0]);
    const ty = Math.min(c0[1], c1[1], c2[1], c3[1]) - 18;
    const cap = capturedByCard.get(marker.id);
    const isVoiceActive = voiceRenderSession?.markerId === marker.id;
    const isRendering = renderingCardIds.has(marker.id);
    const cardScale = getCardScale(marker.id);
    const showScaleBadge = Math.abs(cardScale - 1) >= 0.015;
    ctx.font = "bold 12px ui-monospace, monospace";
    const idText = `#${marker.id}`;
    const baseW = isVoiceActive || isRendering || cap || ink ? 114 : 52;
    const scaleW = showScaleBadge ? 48 : 0;
    ctx.fillStyle = isVoiceActive
      ? "rgba(220, 38, 38, 0.94)"
      : isRendering
        ? "rgba(217, 119, 6, 0.92)"
        : cap
          ? cap.kind === "rendered"
            ? "rgba(16, 128, 96, 0.90)"
            : "rgba(0, 100, 185, 0.88)"
          : "rgba(0, 0, 0, 0.78)";
    ctx.fillRect(tx, ty, baseW, 16);
    ctx.fillStyle = "#fff";
    ctx.fillText(idText, tx + 5, ty + 12);
    if (isVoiceActive) {
      ctx.fillText(voiceRenderSession!.released ? "STT…" : "● REC", tx + 42, ty + 12);
    } else if (isRendering) {
      ctx.fillText("RENDER…", tx + 42, ty + 12);
    } else if (cap) {
      ctx.fillText(cap.kind === "rendered" ? "PIXEL ART" : "SCANNED", tx + 42, ty + 12);
    } else if (ink) {
      ctx.fillStyle = ink.color.hex;
      ctx.fillRect(tx + 40, ty + 3, 10, 10);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.8)";
      ctx.lineWidth = 1;
      ctx.strokeRect(tx + 40, ty + 3, 10, 10);
      ctx.fillStyle = "#fff";
      ctx.fillText(ink.color.hex.toUpperCase(), tx + 55, ty + 12);
    }
    if (showScaleBadge) {
      ctx.fillStyle = "rgba(124, 58, 237, 0.92)";
      ctx.fillRect(tx + baseW + 2, ty, scaleW, 16);
      ctx.fillStyle = "#fff";
      ctx.fillText(`${cardScale.toFixed(2)}×`, tx + baseW + 7, ty + 12);
    }
  }

  // Swatch outer circle + inner 80% sample ring
  if (drawTopDownCircle(view, marker.H, CARD_INK_SWATCH.cx, CARD_INK_SWATCH.cy, CARD_INK_SWATCH.radius)) {
    ctx.strokeStyle = "rgba(255, 255, 255, 0.7)";
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  if (drawTopDownCircle(view, marker.H, CARD_INK_SWATCH.cx, CARD_INK_SWATCH.cy, CARD_INK_SWATCH.radius * CARD_INK_SWATCH.sampleRatio)) {
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = "#00e5ff";
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.restore();
  }

  // Projected square buttons + live dwell rings
  for (const btn of CARD_BUTTONS) {
    const p0 = cellToScreen(view, marker.H, btn.x, btn.y);
    const p1 = cellToScreen(view, marker.H, btn.x + btn.w, btn.y);
    const p2 = cellToScreen(view, marker.H, btn.x + btn.w, btn.y + btn.h);
    const p3 = cellToScreen(view, marker.H, btn.x, btn.y + btn.h);
    if (!p0 || !p1 || !p2 || !p3) continue;

    const st = hoverMap.get(`${marker.id}:${btn.id}`);
    const center = cellToScreen(view, marker.H, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);
    const isVoiceRec = voiceRenderSession?.markerId === marker.id && btn.id === "render";

    drawTopDownQuad([p0, p1, p2, p3]);
    if (isVoiceRec) {
      ctx.fillStyle = "rgba(239, 68, 68, 0.34)";
      ctx.fill();
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 2.6;
      ctx.stroke();
    } else if (st) {
      const justFired = st.triggered && now - st.triggeredAtMs < 450;
      ctx.fillStyle = st.triggered
        ? justFired
          ? "rgba(0, 230, 118, 0.5)"
          : "rgba(0, 230, 118, 0.26)"
        : "rgba(0, 190, 255, 0.24)";
      ctx.fill();
      ctx.strokeStyle = st.triggered ? "#00e676" : "#00e5ff";
      ctx.lineWidth = 2.4;
      ctx.stroke();
    } else {
      ctx.fillStyle = "rgba(0, 180, 255, 0.08)";
      ctx.fill();
      ctx.strokeStyle = "rgba(0, 180, 255, 0.65)";
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }

    if (center && st) {
      const [cx, cy] = center;
      const isScanningCap = captureSession?.markerId === marker.id && btn.id === "scan";
      const isScaling = scaleSession?.markerId === marker.id && btn.id === "scale";
      const isScaleSoloResetting = isScaling && !scaleSession!.hadOtherFinger && !scaleSession!.resetTriggered;
      const isBursting =
        (btn.id === "stamp" || btn.id === "render") &&
        !st.triggered &&
        !capturedByCard.has(marker.id) &&
        st.elapsedMs >= hover.dwellMs * 0.5;
      const burstFrames = isBursting ? (printBursts.get(marker.id)?.frameCount ?? 0) : 0;
      const ringColor = isVoiceRec
        ? "#ef4444"
        : isScanningCap
          ? "#00e5ff"
          : isScaling
            ? scaleSession!.resetTriggered
              ? "#00e676"
              : isScaleSoloResetting
                ? "#ffab00"
                : "#c084fc"
            : st.triggered
              ? "#00e676"
              : isBursting
                ? "#ffab00"
                : "#00e5ff";

      const ringProgress = isScaleSoloResetting ? scaleSession!.resetProgress : st.progress;

      const r = isVoiceRec ? 18 + Math.sin(now * 0.012) * 2.5 : 18;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(0, 0, 0, 0.45)";
      ctx.lineWidth = 4;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ringProgress);
      ctx.strokeStyle = ringColor;
      ctx.lineWidth = 4;
      ctx.stroke();

      const label = isVoiceRec
        ? voiceRenderSession!.handle.state === "streaming"
          ? "● SPEAK"
          : "● REC"
        : isScanningCap
          ? "PAN TO SCAN"
          : isScaling
            ? scaleSession!.resetTriggered
              ? "RESET 1.00× ✓"
              : isScaleSoloResetting
                ? `RESET ${Math.round(scaleSession!.resetProgress * 100)}%`
                : `SCALE ${scaleSession!.currentScale.toFixed(2)}×`
            : st.triggered
              ? `${btn.label.toUpperCase()} ✓`
              : isBursting
                ? `SAMPLING ${burstFrames}f`
                : `${btn.label.toUpperCase()} ${Math.round(st.progress * 100)}%`;
      ctx.font = "bold 11px ui-monospace, monospace";
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = "rgba(0, 0, 0, 0.78)";
      ctx.fillRect(cx - tw / 2 - 4, cy - r - 18, tw + 8, 15);
      ctx.fillStyle = ringColor;
      ctx.fillText(label, cx - tw / 2, cy - r - 7);
    }
  }
}

function drawHandsTopDown(hands: readonly HandDetection[], cam: ResolvedCamera, view: DeskPlaneView): void {
  if (!showHandsCb.checked) return;
  ctx.save();
  for (const hand of hands) {
    const mm = rawPixelToDeskMm(view, cam, hand.indexTip.x, hand.indexTip.y);
    if (!mm) continue;
    const tip = deskMmToScreen(view, mm[0], mm[1]);
    ctx.strokeStyle = "#00e5ff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(tip[0], tip[1], 9, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "#00e5ff";
    ctx.beginPath();
    ctx.arc(tip[0], tip[1], 2.8, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawCaptureScanOverlay(session: CaptureSession, capMarker: Marker | undefined, now: number): void {
  const view = session.lockedView;
  const { minX, minY, maxX, maxY } = session.bbox;
  const [x0, y0] = deskMmToScreen(view, minX, minY);
  const [x1, y1] = deskMmToScreen(view, maxX, maxY);
  const w = x1 - x0;
  const h = y1 - y0;

  ctx.save();
  // Translucent canonical bounding rectangle fill
  ctx.fillStyle = "rgba(0, 229, 255, 0.11)";
  ctx.fillRect(x0, y0, w, h);

  // Animated dashed canonical bounding rectangle outline
  ctx.strokeStyle = "#00e5ff";
  ctx.lineWidth = 2.5;
  ctx.setLineDash([8, 6]);
  ctx.lineDashOffset = -((now * 0.04) % 14);
  ctx.strokeRect(x0, y0, w, h);
  ctx.setLineDash([]);

  // Crisp corner brackets
  const arm = Math.min(14, w * 0.25, h * 0.25);
  ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.moveTo(x0, y0 + arm); ctx.lineTo(x0, y0); ctx.lineTo(x0 + arm, y0);
  ctx.moveTo(x1 - arm, y0); ctx.lineTo(x1, y0); ctx.lineTo(x1, y0 + arm);
  ctx.moveTo(x1, y1 - arm); ctx.lineTo(x1, y1); ctx.lineTo(x1 - arm, y1);
  ctx.moveTo(x0 + arm, y1); ctx.lineTo(x0, y1); ctx.lineTo(x0, y1 - arm);
  ctx.stroke();

  // Live physical dimensions pill
  const label = `CAPTURE #${session.markerId} · ${Math.round(maxX - minX)} × ${Math.round(maxY - minY)} mm (release to assign)`;
  ctx.font = "bold 12px ui-monospace, monospace";
  const tw = ctx.measureText(label).width;
  const lx = x0;
  const ly = Math.max(20, y0 - 6);
  ctx.fillStyle = "rgba(0, 0, 0, 0.84)";
  ctx.fillRect(lx, ly - 16, tw + 10, 18);
  ctx.fillStyle = "#00e5ff";
  ctx.fillText(label, lx + 5, ly - 3);

  // Highlight the card's active scanning window (between top & bottom toolbars)
  if (capMarker) {
    const wx0 = CARD_CAPTURE_WINDOW.x;
    const wy0 = CARD_CAPTURE_WINDOW.y;
    const wx1 = wx0 + CARD_CAPTURE_WINDOW.w;
    const wy1 = wy0 + CARD_CAPTURE_WINDOW.h;
    const p0 = cellToScreen(view, capMarker.H, wx0, wy0);
    const p1 = cellToScreen(view, capMarker.H, wx1, wy0);
    const p2 = cellToScreen(view, capMarker.H, wx1, wy1);
    const p3 = cellToScreen(view, capMarker.H, wx0, wy1);
    if (p0 && p1 && p2 && p3) {
      drawTopDownQuad([p0, p1, p2, p3]);
      ctx.strokeStyle = "#ffab00";
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawScaleHudOverlay(session: ScaleSession, view: DeskPlaneView): void {
  const centerMm = session.buttonCenterMm;
  if (!centerMm) return;
  const [cx, cy] = deskMmToScreen(view, centerMm[0], centerMm[1]);
  const refR = SCALE_REF_DIST_MM * view.pxPerMm;

  ctx.save();

  // 1. Reference 1.0x radius guide centered on the Scale button
  ctx.beginPath();
  ctx.arc(cx, cy, refR, 0, Math.PI * 2);
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.42)";
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.font = "bold 10px ui-monospace, monospace";
  ctx.fillStyle = "rgba(255, 255, 255, 0.72)";
  ctx.fillText("1.0×", cx - 12, cy - refR - 4);

  // 2. Live radial distance vector when a second finger is visible
  if (session.otherTipMm && session.distanceMm !== null) {
    const [ox, oy] = deskMmToScreen(view, session.otherTipMm[0], session.otherTipMm[1]);
    const liveR = session.distanceMm * view.pxPerMm;

    ctx.beginPath();
    ctx.arc(cx, cy, liveR, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(192, 132, 252, 0.75)";
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(ox, oy);
    ctx.strokeStyle = "#c084fc";
    ctx.lineWidth = 2.4;
    ctx.stroke();

    // Anchor center dot & second fingertip highlight
    ctx.fillStyle = "#c084fc";
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = "#e9d5ff";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(ox, oy, 11, 0, Math.PI * 2);
    ctx.stroke();

    // Distance pill at midpoint of radial tether
    const mx = (cx + ox) * 0.5;
    const my = (cy + oy) * 0.5;
    const distLabel = `${Math.round(session.distanceMm)} mm`;
    ctx.font = "bold 11px ui-monospace, monospace";
    const dtw = ctx.measureText(distLabel).width;
    ctx.fillStyle = "rgba(0, 0, 0, 0.82)";
    ctx.fillRect(mx - dtw / 2 - 4, my - 10, dtw + 8, 16);
    ctx.fillStyle = "#e9d5ff";
    ctx.fillText(distLabel, mx - dtw / 2, my + 2);
  }

  // 3. Top-center HUD readout bar showing live scale multiplier & reset countdown
  const hudW = 310;
  const hudH = 44;
  const hudX = Math.round((view.canvasW - hudW) * 0.5);
  const hudY = 14;
  const pct = Math.round(session.currentScale * 100);

  ctx.fillStyle = "rgba(12, 14, 18, 0.88)";
  ctx.fillRect(hudX, hudY, hudW, hudH);
  ctx.strokeStyle = session.resetTriggered ? "#00e676" : session.hadOtherFinger ? "#c084fc" : "#ffab00";
  ctx.lineWidth = 1.8;
  ctx.strokeRect(hudX, hudY, hudW, hudH);

  ctx.font = "bold 13px ui-monospace, monospace";
  const headline = session.resetTriggered
    ? `CARD #${session.markerId} · SCALE RESET TO 1.00×`
    : session.hadOtherFinger
      ? `CARD #${session.markerId} · SCALE ${session.currentScale.toFixed(2)}× (${pct}%)`
      : `CARD #${session.markerId} · SCALE ${session.currentScale.toFixed(2)}× · RESET ${Math.round(session.resetProgress * 100)}%`;
  ctx.fillStyle = session.resetTriggered ? "#00e676" : session.hadOtherFinger ? "#e9d5ff" : "#ffab00";
  ctx.fillText(headline, hudX + 10, hudY + 19);

  // Progress / scale meter bar inside HUD
  const barX = hudX + 10;
  const barY = hudY + 28;
  const barW = hudW - 20;
  const barH = 7;
  ctx.fillStyle = "rgba(255, 255, 255, 0.16)";
  ctx.fillRect(barX, barY, barW, barH);

  if (!session.hadOtherFinger && !session.resetTriggered) {
    ctx.fillStyle = "#ffab00";
    ctx.fillRect(barX, barY, barW * session.resetProgress, barH);
  } else {
    const barMax = Math.max(4, Math.ceil(session.currentScale * 1.25));
    const t = Math.max(0, Math.min(1, (session.currentScale - SCALE_MIN) / (barMax - SCALE_MIN)));
    const tOne = (1 - SCALE_MIN) / (barMax - SCALE_MIN);
    ctx.fillStyle = session.resetTriggered ? "#00e676" : "#c084fc";
    ctx.fillRect(barX, barY, barW * t, barH);
    // 1.0x tick marker on scale meter
    ctx.fillStyle = "#fff";
    ctx.fillRect(barX + barW * tOne - 1, barY - 2, 2, barH + 4);
  }

  ctx.restore();
}

function drawVoiceHudOverlay(session: VoiceRenderSession, view: DeskPlaneView, now: number): void {
  const hudW = Math.min(480, view.canvasW - 28);
  const hudH = 58;
  const hudX = Math.round((view.canvasW - hudW) * 0.5);
  const hudY = 14;
  const elapsedSec = ((now - session.startedAtMs) / 1000).toFixed(1);
  const st = session.handle.state;
  const isCommitting = session.released || st === "committing";
  const accent = isCommitting ? "#ffab00" : "#ef4444";

  ctx.save();
  ctx.fillStyle = "rgba(12, 14, 18, 0.90)";
  ctx.fillRect(hudX, hudY, hudW, hudH);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.8;
  ctx.strokeRect(hudX, hudY, hudW, hudH);

  // Header line: card ID, recording/transcribing status, elapsed & connection state
  const connLabel = isCommitting
    ? "COMMITTING STT…"
    : st === "streaming"
      ? `LIVE · ${elapsedSec}s`
      : `BUFFERING ${(session.handle.bufferedBytes / 1024).toFixed(0)} KB · ${elapsedSec}s`;
  ctx.font = "bold 12px ui-monospace, monospace";
  ctx.fillStyle = accent;
  ctx.fillText(`● CARD #${session.markerId} · ${connLabel}`, hudX + 10, hudY + 18);

  // Mic audio level bar (top right)
  const barW = 72;
  const barH = 6;
  const barX = hudX + hudW - barW - 10;
  const barY = hudY + 11;
  ctx.fillStyle = "rgba(255, 255, 255, 0.16)";
  ctx.fillRect(barX, barY, barW, barH);
  ctx.fillStyle = accent;
  ctx.fillRect(barX, barY, barW * (isCommitting ? 1 : session.handle.audioLevel), barH);

  // Live partial transcript line
  const rawText = session.handle.partialTranscript.trim();
  const display = rawText
    ? `"${rawText}"`
    : isCommitting
      ? "Finalizing speech transcript…"
      : "Speak prompt now — lift finger to render…";
  ctx.font = "12px ui-monospace, monospace";
  ctx.fillStyle = rawText ? "#ffffff" : "rgba(255, 255, 255, 0.65)";
  const maxTextW = hudW - 20;
  let clipped = display;
  while (clipped.length > 8 && ctx.measureText(clipped).width > maxTextW) {
    clipped = `…${clipped.slice(2)}`;
  }
  ctx.fillText(clipped, hudX + 10, hudY + 42);
  ctx.restore();
}

function drawTopDownOverlay(
  grab: GrabResult,
  handRes: HandFrameResult,
  cam: ResolvedCamera,
  view: DeskPlaneView,
  active: readonly HoverState[],
  now: number,
): void {
  if (overlayCanvas.width !== view.canvasW || overlayCanvas.height !== view.canvasH) {
    overlayCanvas.width = view.canvasW;
    overlayCanvas.height = view.canvasH;
  }
  ctx.clearRect(0, 0, view.canvasW, view.canvasH);

  // 1. Stamped printed ink instances (borderless, individual transformable instances above video feed)
  for (const inst of printedInstances) {
    drawInkInstance(view, inst);
  }

  // 2. Live ink or captured content moving in realtime with each detected card (respecting card scale)
  for (const marker of grab.markers) {
    if (captureSession?.markerId === marker.id) continue;
    const cardScale = getCardScale(marker.id);
    const captured = capturedByCard.get(marker.id);
    if (captured) {
      const pose = cardCanvasDeskTransform(view, marker.H);
      if (!pose) continue;
      drawInkInstance(view, {
        canvas: captured.canvas,
        x: pose.x,
        y: pose.y,
        widthMm: captured.widthMm,
        heightMm: captured.heightMm,
        rotation: pose.rotation,
        scale: cardScale,
        pixelated: captured.pixelated,
      });
    } else if (showInkCb.checked) {
      const layer = cardInkLayers.get(marker.id);
      if (!layer || layer.inkPixels === 0) continue;
      const pose = cardCanvasDeskTransform(view, marker.H);
      if (!pose) continue;
      drawInkInstance(view, {
        canvas: layer.canvas,
        x: pose.x,
        y: pose.y,
        widthMm: pose.widthMm,
        heightMm: pose.heightMm,
        rotation: pose.rotation,
        scale: cardScale,
      });
    }
  }

  // 3. Active Scan bounding rectangle, Scale HUD & Voice Render HUD overlays
  if (captureSession) {
    const capMarker = grab.markers.find((m) => m.id === captureSession!.markerId);
    drawCaptureScanOverlay(captureSession, capMarker, now);
  }
  if (scaleSession) {
    drawScaleHudOverlay(scaleSession, view);
  }
  if (voiceRenderSession) {
    drawVoiceHudOverlay(voiceRenderSession, view, now);
  }

  // 4. Card UI overlays (buttons, dwell rings, swatch ring) & projected hands
  const hoverMap = new Map<string, HoverState>();
  for (const h of active) hoverMap.set(`${h.markerId}:${h.button}`, h);

  for (const marker of grab.markers) {
    drawCardUiTopDown(marker, view, hoverMap, inkTracker.get(marker.id), now);
  }

  drawHandsTopDown(handRes.hands, cam, view);
}

initApiKeyUi();
void refreshCameras();
