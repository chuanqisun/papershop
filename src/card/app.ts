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
import { HAND_LANDMARK, type HandDetection, type Handedness, type HandFrameResult, HandTracker } from "../cv/hand.ts";
import { type CameraIntrinsics, type Marker, type MarkerTracker, type ResolvedCamera, resolveCamera } from "../cv/tracker.ts";
import {
  type CameraIdentity,
  loadCameraCalibration,
  type StoredCameraCalibration,
} from "./calibrate.ts";
import { CalibrationController } from "./calibrate-ui.ts";
import { ManualCameraHud } from "./camera-control.ts";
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
import { DEFAULT_ONE_EURO_PARAMS, HandOneEuroFilter } from "./filter.ts";
import { ButtonHoverController, type ButtonHoverSample, type CardButtonEvent, type HoverState } from "./hover.ts";
import { type CardInkState, InkColorTracker, sampleInkFromCanvas } from "./ink.ts";
import {
  CARD_BUTTONS,
  CARD_CANVAS,
  CARD_CAPTURE_WINDOW,
  CARD_CELL_MM,
  CARD_GRID,
  CARD_HOLD_EXIT_RADIUS_CELLS,
  CARD_INK_SWATCH,
  type CardButtonId,
  hitTestCardButton,
  invert3x3,
  isCellWithinButtonHoldRadius,
  isProgrammableCardId,
  pixelToMarkerCell,
  PROGRAMMABLE_CLEAR_DWELL_MS,
  stripDistortion,
  undistortHandFrame,
} from "./layout.ts";
import {
  loadSavedGeminiKey,
  renderCardToPixelArt,
  type RenderSourceKind,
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
  loadSavedFalKey,
  saveFalKey,
  segmentCardWithSam31,
} from "./segment.ts";
import { CardSoundEngine } from "./sound.ts";
import {
  createTraceSession,
  getTraceDisplayAngle,
  hitTestTraceButton,
  TRACE_BUTTON_DWELL_MS,
  TRACE_IMAGE_OPACITY,
  type TraceActionId,
  traceCellToImageMatrix,
  type TraceLayout,
  TraceRenderer,
  traceScreenToCellMatrix,
  type TraceSession,
  updateTraceSession,
} from "./trace.ts";
import {
  buildVersionRingLayout,
  CardVersionStore,
  createVersionSession,
  updateVersionSession,
  VERSION_DWELL_MS,
  type VersionSession,
} from "./versions.ts";
import {
  loadSavedElevenLabsKey,
  MicPcmCapturer,
  saveElevenLabsKey,
  startVoiceCapture,
  type VoiceCaptureHandle,
} from "./voice.ts";
import { CardVinylPlayer, type VinylCardPose } from "./vinyl.ts";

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
    // Single-handed version selector HUD menu is handled in the CV loop when the event fires.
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
const idsIn = $<HTMLInputElement>("ids");
const dwellIn = $<HTMLInputElement>("dwell");
const showInkCb = $<HTMLInputElement>("showInk");
const showHandsCb = $<HTMLInputElement>("showHands");
const soundFxCb = $<HTMLInputElement>("soundFx");
const filterEnabledCb = $<HTMLInputElement>("filterEnabled");
const filterMinCutoffIn = $<HTMLInputElement>("filterMinCutoff");
const filterMinCutoffVal = $<HTMLInputElement>("filterMinCutoffVal");
const filterBetaIn = $<HTMLInputElement>("filterBeta");
const filterBetaVal = $<HTMLInputElement>("filterBetaVal");
const filterDCutoffIn = $<HTMLInputElement>("filterDCutoff");
const filterDCutoffVal = $<HTMLInputElement>("filterDCutoffVal");
const resetFilterBtn = $<HTMLButtonElement>("resetFilter");
const geminiKeyIn = $<HTMLInputElement>("geminiKey");
const elevenLabsKeyIn = $<HTMLInputElement>("elevenLabsKey");
const falKeyIn = $<HTMLInputElement>("falKey");
const saveApiKeysBtn = $<HTMLButtonElement>("saveApiKeys");
const apiKeyStatusEl = $("apiKeyStatus");
const toggleCameraAdjustBtn = $<HTMLButtonElement>("toggleCameraAdjust");
const cameraHudEl = $("cameraHud");
const resetPlaneBtn = $<HTMLButtonElement>("resetPlane");
const toggleBtn = $<HTMLButtonElement>("toggle");
const clearPrintsBtn = $<HTMLButtonElement>("clearPrints");
const clearLogBtn = $<HTMLButtonElement>("clearLog");
const errorEl = $("error");
const stageTitleEl = $("stageTitle");
const planeStatusEl = $("planeStatus");
const toggleMaximizeBtn = $<HTMLButtonElement>("toggleMaximize");
const printsEl = $("prints");
const cardsEl = $("cards");
const eventsEl = $("events");
const bgCanvas = $<HTMLCanvasElement>("bgView");
const traceCanvas = $<HTMLCanvasElement>("traceView");
const overlayCanvas = $<HTMLCanvasElement>("overlay");
const ctx = overlayCanvas.getContext("2d")!;
const video = $<HTMLVideoElement>("video");

// Offscreen scratch canvas for reading raw camera patches (swatch + ink extraction) without GPU readback.
const rawCanvas = document.createElement("canvas");
const rawCtx = rawCanvas.getContext("2d", { willReadFrequently: true })!;

// Optional downscale canvas for MediaPipe HandLandmarker (proportional resize of raw video only, zero warp/transform).
const HAND_DETECT_MAX_DIM = 960;
const handInputCanvas = document.createElement("canvas");
const handInputCtx = handInputCanvas.getContext("2d")!;

function detectHandsOnRawVideo(
  trackerInstance: HandTracker,
  vid: HTMLVideoElement,
  frameW: number,
  frameH: number,
  nowMs: number,
): HandFrameResult {
  const longest = Math.max(frameW, frameH);
  if (longest <= HAND_DETECT_MAX_DIM) {
    return trackerInstance.detectVideo(vid, nowMs, frameW, frameH);
  }
  const scale = HAND_DETECT_MAX_DIM / longest;
  const targetW = Math.max(1, Math.round(frameW * scale));
  const targetH = Math.max(1, Math.round(frameH * scale));
  if (handInputCanvas.width !== targetW || handInputCanvas.height !== targetH) {
    handInputCanvas.width = targetW;
    handInputCanvas.height = targetH;
  }
  handInputCtx.drawImage(vid, 0, 0, targetW, targetH);
  return trackerInstance.detectCanvas(handInputCanvas, nowMs, frameW, frameH);
}

const topDownRenderer = new TopDownVideoRenderer(bgCanvas);
const traceRenderer = new TraceRenderer(traceCanvas);
const deskPlane = new DeskPlaneEstimator(0.08);
const handFilter = new HandOneEuroFilter();

let tracker: MarkerTracker | undefined;
let handTracker: HandTracker | undefined;
let grabber: FrameGrabber | undefined;
let stream: MediaStream | undefined;
let running = false;
let lastDeskView: DeskPlaneView | undefined;
let lastResolvedCam: ResolvedCamera | undefined;

const cameraHud = new ManualCameraHud({
  hudEl: cameraHudEl,
  toggleBtn: toggleCameraAdjustBtn,
  video,
  getViewState: () => ({ view: lastDeskView, cam: lastResolvedCam }),
});
const vinylPlayer = new CardVinylPlayer($("vinylYtHost"));

const hover = new ButtonHoverController({ dwellMs: 1000, graceMs: 180 });
const inkTracker = new InkColorTracker(0.25);
const inkExtractor = new CardInkExtractor();
const sound = new CardSoundEngine();
sound.setEnabled(soundFxCb.checked);
soundFxCb.addEventListener("change", () => {
  sound.setEnabled(soundFxCb.checked);
  if (soundFxCb.checked) sound.unlock();
});

type CardInkLayer = {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imgData: ImageData;
  inkPixels: number;
};

type LockedSegmentPoint = {
  /** Normalized [0..1] coordinates inside srcCanvas. */
  u: number;
  v: number;
  /** Pixel coordinates inside srcCanvas. */
  px: number;
  py: number;
};

const SEGMENT_POINT_LOCK_MS = 450;
const SEGMENT_POINT_STABLE_MM = 6.5;
const SCAN_BTN = CARD_BUTTONS.find((b) => b.id === "scan")!;
const SCAN_BTN_CX = SCAN_BTN.x + SCAN_BTN.w * 0.5;
const SCAN_BTN_CY = SCAN_BTN.y + SCAN_BTN.h * 0.5;
const SCALE_BTN = CARD_BUTTONS.find((b) => b.id === "scale")!;
const SCALE_BTN_CX = SCALE_BTN.x + SCALE_BTN.w * 0.5;
const SCALE_BTN_CY = SCALE_BTN.y + SCALE_BTN.h * 0.5;
const RENDER_BTN = CARD_BUTTONS.find((b) => b.id === "render")!;
const RENDER_BTN_CX = RENDER_BTN.x + RENDER_BTN.w * 0.5;
const RENDER_BTN_CY = RENDER_BTN.y + RENDER_BTN.h * 0.5;
const RENDER_HOLD_EXIT_RADIUS_CELLS = CARD_HOLD_EXIT_RADIUS_CELLS;

type VoiceRenderSession = {
  markerId: number;
  hand: Handedness;
  /** Persistent tracker ID of the finger that triggered Render/Segmentation mode. */
  triggerTrackId: number | null;
  generation: number;
  startedAtMs: number;
  lastHoveredMs: number;
  lastCardSeenMs: number;
  /** Source sketch or captured content, or null for text-only generation on a blank card. */
  srcCanvas: HTMLCanvasElement | null;
  srcWidthMm: number;
  srcHeightMm: number;
  cardScale: number;
  pixelated: boolean;
  preserveColor: boolean;
  sourceKind?: RenderSourceKind;
  geminiKey: string;
  falKey: string;
  /** Voice capture handle (null only when ElevenLabs key is absent and user runs silent point segmentation). */
  handle: VoiceCaptureHandle | null;
  released: boolean;
  /** Second-finger pointing state for SAM 3.1 segmentation inside the card image frame. */
  pointCandidateMm: [number, number] | null;
  pointAnchorMm: [number, number] | null;
  pointStableSinceMs: number;
  pointLastSeenMs: number;
  pointLockProgress: number;
  lockedPoint: LockedSegmentPoint | null;
};

const cardInkLayers = new Map<number, CardInkLayer>();
const printBursts = new Map<number, InkBurstAccumulator>();
const lastMarkerHById = new Map<number, Float64Array>();
const cardVersions = new CardVersionStore();
const scaleByCard = new Map<number, number>();
const renderingCardIds = new Set<number>();
const segmentingCardIds = new Set<number>();
type CardProcessingFx = {
  kind: "render" | "segment";
  startedAtMs: number;
  prompt: string;
  pointUv?: [number, number];
};
const cardProcessingFx = new Map<number, CardProcessingFx>();
const cardCompletionFlash = new Map<number, { kind: "render" | "segment"; atMs: number }>();
const renderGeneration = new Map<number, number>();
const renderAbortControllers = new Map<number, AbortController>();
const printedInstances: InkInstance[] = [];
const micCapturer = new MicPcmCapturer();
let captureSession: CaptureSession | null = null;
let scaleSession: ScaleSession | null = null;
let voiceRenderSession: VoiceRenderSession | null = null;
let versionSession: VersionSession | null = null;
let lastVersionStopIdx = 0;
let traceSession: TraceSession | null = null;
let lastTraceLayout: TraceLayout | null = null;
let nextPrintId = 1;

// Live-preview z-order: the card most recently having a finger inside its marker frame renders on top.
const cardZOrder = new Map<number, number>();
const cardFingerEnteredSeq = new Map<number, number>();
const prevFingerInCard = new Set<number>();
let nextCardZOrder = 1;
let nextFingerEnterSeq = 1;

const SECONDARY_FINGERTIP_LANDMARKS = [
  HAND_LANDMARK.THUMB_TIP,
  HAND_LANDMARK.MIDDLE_FINGER_TIP,
  HAND_LANDMARK.RING_FINGER_TIP,
  HAND_LANDMARK.PINKY_TIP,
] as const;

function isCellInMarkerFrame(mx: number, my: number): boolean {
  return mx >= 0 && mx <= CARD_GRID.W && my >= 0 && my <= CARD_GRID.H;
}

function enterTraceMode(markerId: number, versionIndex: number, markerH: ArrayLike<number>, nowMs: number): void {
  const history = cardVersions.getHistory(markerId);
  const entry = history.versions[versionIndex];
  if (!entry?.content) return;

  captureSession = null;
  scaleSession = null;
  versionSession = null;
  if (traceSession) exitTraceMode("reject", performance.now());
  cancelVoiceRenderSession();
  hover.reset();
  sound.clearAllDwells();
  sound.playTrigger();

  const cardScale = getCardScale(markerId);
  traceSession = createTraceSession(
    markerId,
    entry.index,
    entry.label,
    entry.content,
    cardScale,
    CARD_CELL_MM,
    markerH,
    nowMs,
  );
  lastTraceLayout = null;
  traceRenderer.setReferenceCanvas(entry.content.canvas, Boolean(entry.content.pixelated));
  document.body.classList.add("trace-mode");
  appendEventLog(
    { markerId, button: "delete", hand: "Unknown", timestampMs: nowMs },
    `TRACE v${entry.index} ${entry.label}`,
  );
}

function exitTraceMode(action: TraceActionId, nowMs: number): void {
  if (!traceSession) return;
  const session = traceSession;

  if (action === "confirm") {
    // History keeps only 1 live physical SKETCH layer (index 0); confirming Trace switches the card
    // directly to its live sketch layer at 1.00× so the freshly traced ink appears immediately.
    cardVersions.selectVersion(session.markerId, 0);
    scaleByCard.set(session.markerId, 1);
    sound.playCommit();
    appendEventLog(
      { markerId: session.markerId, button: "delete", hand: "Unknown", timestampMs: nowMs },
      "TRACE → SKETCH",
    );
  } else {
    sound.playCancel();
    appendEventLog(
      { markerId: session.markerId, button: "delete", hand: "Unknown", timestampMs: nowMs },
      "TRACE CANCELLED",
    );
  }

  traceRenderer.clearPaper();
  traceSession = null;
  lastTraceLayout = null;
  document.body.classList.remove("trace-mode");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  hover.reset();
  sound.clearAllDwells();
  renderCardsPanel([]);
}

const stageStackEl = overlayCanvas.parentElement as HTMLElement;

function syncStageAspect(w: number, h: number): void {
  if (w > 0 && h > 0) {
    stageStackEl.style.setProperty("--stage-aspect", String(w / h));
  }
}

function setStageMaximized(maximized: boolean): void {
  document.body.classList.toggle("stage-maximized", maximized);
  toggleMaximizeBtn.setAttribute("aria-pressed", String(maximized));
  toggleMaximizeBtn.setAttribute("aria-label", maximized ? "Restore menus" : "Maximize view");
  toggleMaximizeBtn.title = maximized ? "Restore menus (Esc)" : "Maximize view (hide menus)";
  if (!running && lastDeskView) drawStaticOverlay(lastDeskView);
}

toggleMaximizeBtn.addEventListener("click", () => {
  setStageMaximized(!document.body.classList.contains("stage-maximized"));
});

window.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    document.body.classList.contains("stage-maximized") &&
    !traceSession &&
    !calibrationCtrl.isActive
  ) {
    setStageMaximized(false);
  }
});

function pointerToOverlayCanvas(e: PointerEvent): [number, number] {
  const rect = overlayCanvas.getBoundingClientRect();
  const logicalW = lastDeskView?.canvasW ?? overlayCanvas.width;
  const logicalH = lastDeskView?.canvasH ?? overlayCanvas.height;
  return [
    ((e.clientX - rect.left) / Math.max(1, rect.width)) * logicalW,
    ((e.clientY - rect.top) / Math.max(1, rect.height)) * logicalH,
  ];
}

stageStackEl.addEventListener("pointerdown", (e) => {
  if (traceSession || cameraHud.isOpen || calibrationCtrl.isActive || !e.isPrimary || e.button !== 0) return;
  const [sx, sy] = pointerToOverlayCanvas(e);
  if (vinylPlayer.hitTest(sx, sy)) {
    e.preventDefault();
    vinylPlayer.togglePlay();
  }
});

stageStackEl.addEventListener("pointermove", (e) => {
  if (traceSession || cameraHud.isOpen || calibrationCtrl.isActive) {
    stageStackEl.style.cursor = "";
    return;
  }
  const [sx, sy] = pointerToOverlayCanvas(e);
  stageStackEl.style.cursor = vinylPlayer.hitTest(sx, sy) ? "pointer" : "";
});

stageStackEl.addEventListener("pointerleave", () => {
  stageStackEl.style.cursor = "";
});

overlayCanvas.addEventListener("pointerdown", (e) => {
  if (!traceSession || !lastTraceLayout) return;
  const rect = overlayCanvas.getBoundingClientRect();
  const sx = e.clientX - rect.left;
  const sy = e.clientY - rect.top;
  const hit = hitTestTraceButton(lastTraceLayout, sx, sy, 6);
  if (hit) {
    e.preventDefault();
    exitTraceMode(hit, performance.now());
  }
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && traceSession) {
    exitTraceMode("reject", performance.now());
  }
});

function bumpCardZ(markerId: number): void {
  cardZOrder.set(markerId, nextCardZOrder++);
}

function updateCardZOrderFromHands(
  markers: readonly Marker[],
  hInvMap: ReadonlyMap<number, Float64Array>,
  hands: readonly HandDetection[],
  cam: ResolvedCamera,
): void {
  const modalMarkerId =
    versionSession?.markerId ??
    scaleSession?.markerId ??
    voiceRenderSession?.markerId ??
    captureSession?.markerId;
  if (modalMarkerId !== undefined) {
    bumpCardZ(modalMarkerId);
    return;
  }

  const touchedNow = new Set<number>();
  for (const hand of hands) {
    let indexHitAny = false;
    for (const marker of markers) {
      const Hinv = hInvMap.get(marker.id);
      if (!Hinv) continue;
      const cell = pixelToMarkerCell(cam, Hinv, hand.indexTip.x, hand.indexTip.y);
      if (cell && isCellInMarkerFrame(cell[0], cell[1])) {
        touchedNow.add(marker.id);
        indexHitAny = true;
      }
    }
    if (!indexHitAny) {
      for (const lmIdx of SECONDARY_FINGERTIP_LANDMARKS) {
        const pt = hand.pixels[lmIdx];
        if (!pt) continue;
        for (const marker of markers) {
          const Hinv = hInvMap.get(marker.id);
          if (!Hinv) continue;
          const cell = pixelToMarkerCell(cam, Hinv, pt.x, pt.y);
          if (cell && isCellInMarkerFrame(cell[0], cell[1])) {
            touchedNow.add(marker.id);
          }
        }
      }
    }
  }

  for (const id of touchedNow) {
    if (!prevFingerInCard.has(id)) {
      cardFingerEnteredSeq.set(id, nextFingerEnterSeq++);
    }
  }
  prevFingerInCard.clear();
  for (const id of touchedNow) prevFingerInCard.add(id);

  if (touchedNow.size > 0) {
    const ordered = [...touchedNow].sort(
      (a, b) => (cardFingerEnteredSeq.get(a) ?? 0) - (cardFingerEnteredSeq.get(b) ?? 0),
    );
    for (const id of ordered) {
      bumpCardZ(id);
    }
  }
}

function sortMarkersByZOrder(markers: readonly Marker[]): Marker[] {
  return [...markers].sort((a, b) => {
    const za = cardZOrder.get(a.id) ?? 0;
    const zb = cardZOrder.get(b.id) ?? 0;
    if (za !== zb) return za - zb;
    return a.id - b.id;
  });
}

function initFilterUi(): void {
  const parseNonNeg = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? Math.max(0, n) : null;
  };

  type FilterParamKey = "minCutoff" | "beta" | "dCutoff";
  const controls: ReadonlyArray<{
    key: FilterParamKey;
    range: HTMLInputElement;
    num: HTMLInputElement;
    decimals: number;
  }> = [
    { key: "minCutoff", range: filterMinCutoffIn, num: filterMinCutoffVal, decimals: 2 },
    { key: "beta", range: filterBetaIn, num: filterBetaVal, decimals: 3 },
    { key: "dCutoff", range: filterDCutoffIn, num: filterDCutoffVal, decimals: 2 },
  ];

  const values: Record<FilterParamKey, number> = {
    minCutoff: DEFAULT_ONE_EURO_PARAMS.minCutoff,
    beta: DEFAULT_ONE_EURO_PARAMS.beta,
    dCutoff: DEFAULT_ONE_EURO_PARAMS.dCutoff,
  };

  const formatNum = (v: number, decimals: number): string =>
    Number(v.toFixed(decimals)).toString();

  const syncSliderVisual = (range: HTMLInputElement, val: number) => {
    const max = Number(range.max);
    range.value = String(Number.isFinite(max) ? Math.min(max, val) : val);
  };

  const syncEnabled = () => {
    const enabled = filterEnabledCb.checked;
    handFilter.setParams({ enabled, ...values });
    for (const c of controls) {
      c.range.disabled = !enabled;
      c.num.disabled = !enabled;
    }
  };

  for (const c of controls) {
    const onRange = () => {
      const v = parseNonNeg(c.range.value);
      if (v === null) return;
      values[c.key] = v;
      c.num.value = formatNum(v, c.decimals);
      handFilter.setParams({ [c.key]: v });
    };
    c.range.addEventListener("input", onRange);
    c.range.addEventListener("change", onRange);

    c.num.addEventListener("input", () => {
      const v = parseNonNeg(c.num.value);
      if (v === null) return;
      values[c.key] = v;
      syncSliderVisual(c.range, v);
      handFilter.setParams({ [c.key]: v });
    });

    c.num.addEventListener("change", () => {
      const v = parseNonNeg(c.num.value);
      if (v === null) {
        c.num.value = String(values[c.key]);
        return;
      }
      values[c.key] = v;
      c.num.value = String(v);
      syncSliderVisual(c.range, v);
      handFilter.setParams({ [c.key]: v });
    });
  }

  filterEnabledCb.addEventListener("input", syncEnabled);
  filterEnabledCb.addEventListener("change", syncEnabled);

  resetFilterBtn.addEventListener("click", () => {
    filterEnabledCb.checked = DEFAULT_ONE_EURO_PARAMS.enabled;
    values.minCutoff = DEFAULT_ONE_EURO_PARAMS.minCutoff;
    values.beta = DEFAULT_ONE_EURO_PARAMS.beta;
    values.dCutoff = DEFAULT_ONE_EURO_PARAMS.dCutoff;
    for (const c of controls) {
      const v = values[c.key];
      syncSliderVisual(c.range, v);
      c.num.value = formatNum(v, c.decimals);
    }
    handFilter.reset();
    syncEnabled();
  });

  for (const c of controls) {
    const v = parseNonNeg(c.num.value) ?? parseNonNeg(c.range.value) ?? DEFAULT_ONE_EURO_PARAMS[c.key];
    values[c.key] = v;
    syncSliderVisual(c.range, v);
    c.num.value = formatNum(v, c.decimals);
  }
  syncEnabled();
}

function initApiKeyUi(): void {
  const savedGemini = loadSavedGeminiKey();
  const savedEleven = loadSavedElevenLabsKey();
  const savedFal = loadSavedFalKey();

  if (savedGemini) geminiKeyIn.value = savedGemini;
  if (savedEleven) elevenLabsKeyIn.value = savedEleven;
  if (savedFal) falKeyIn.value = savedFal;

  if (savedGemini || savedEleven || savedFal) {
    apiKeyStatusEl.textContent = "saved";
  }

  // Keep readonly until user explicitly focuses/clicks to block password-manager autofill prompts.
  for (const input of [geminiKeyIn, elevenLabsKeyIn, falKeyIn]) {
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
    const fVal = falKeyIn.value.trim();
    saveGeminiKey(gVal);
    saveElevenLabsKey(eVal);
    saveFalKey(fVal);
    apiKeyStatusEl.textContent = gVal || eVal || fVal ? "saved" : "cleared";
    if ((getActiveGeminiKey() || getActiveFalKey()) && errorEl.textContent.includes("API key")) {
      errorEl.textContent = "";
    }
  };
  saveApiKeysBtn.addEventListener("click", commitKeys);
  for (const input of [geminiKeyIn, elevenLabsKeyIn, falKeyIn]) {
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
  return geminiKeyIn.value.trim() || loadSavedGeminiKey();
}

function getActiveElevenLabsKey(): string {
  return elevenLabsKeyIn.value.trim() || loadSavedElevenLabsKey();
}

function getActiveFalKey(): string {
  return falKeyIn.value.trim() || loadSavedFalKey();
}

function cancelVoiceRenderSession(markerId?: number): void {
  if (!voiceRenderSession) return;
  if (markerId !== undefined && voiceRenderSession.markerId !== markerId) return;
  const session = voiceRenderSession;
  voiceRenderSession = null;
  session.handle?.abort();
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

/** Return the content to render on a card right now (live-previewing the radial Layers selection when active). */
function getDisplayedCardContent(markerId: number): CapturedCardContent | null {
  if (versionSession?.markerId === markerId) {
    const history = cardVersions.getHistory(markerId);
    return history.versions[versionSession.previewIndex]?.content ?? null;
  }
  return cardVersions.getActiveContent(markerId);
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

function clearAllPrints(): void {
  printedInstances.length = 0;
  renderPrintsList();
  if (!running && lastDeskView) drawStaticOverlay(lastDeskView);
}

clearPrintsBtn.addEventListener("click", clearAllPrints);

resetPlaneBtn.addEventListener("click", () => {
  deskPlane.reset();
  planeStatusEl.textContent = "plane reset — waiting for card pose...";
});

const DEFAULT_STAGE_TITLE = "Top-Down Desk View (180° · Perspective Corrected)";

let activeSavedCalibration: StoredCameraCalibration | null = null;
let activeCameraIntrinsics: CameraIntrinsics | undefined;
let wasCalibrating = false;

function getSelectedResolution(): [number, number] {
  const [w, h] = resSel.value.split("x").map(Number);
  return [w || 1280, h || 720];
}

function getActiveCameraIdentity(): CameraIdentity {
  const track = stream?.getVideoTracks()[0];
  const settings = track?.getSettings();
  const [selW, selH] = getSelectedResolution();
  const selectedOpt = cameraSel.selectedOptions[0];
  const deviceId = settings?.deviceId || cameraSel.value || "";
  const label = track?.label || selectedOpt?.textContent || "";
  return {
    deviceId,
    label,
    width: video.videoWidth || settings?.width || selW,
    height: video.videoHeight || settings?.height || selH,
  };
}

const calibrationCtrl = new CalibrationController({
  ensureRunning: async () => {
    if (!running) await start();
    return running;
  },
  onCalibrationStateChange: (active, _bootstrapCamera) => {
    const modeChanged = active !== wasCalibrating;
    wasCalibrating = active;
    if (active) {
      if (cameraHud.isOpen) cameraHud.setOpen(false);
      if (traceSession) exitTraceMode("reject", performance.now());
      stageTitleEl.textContent = "Raw Camera View (Mirrored) · Card Calibration";
      planeStatusEl.textContent = "calibrating active webcam...";
    } else {
      stageTitleEl.textContent = DEFAULT_STAGE_TITLE;
      if (modeChanged) {
        deskPlane.reset();
        planeStatusEl.textContent = "waiting for card pose...";
      }
    }
    applyOptions();
    if (modeChanged) tracker?.reset();
  },
  onIntrinsicsApplied: (stored) => {
    activeSavedCalibration = stored;
    activeCameraIntrinsics = stored?.intrinsics;
    deskPlane.reset();
    applyOptions();
  },
  getCameraIdentity: () => getActiveCameraIdentity(),
});

toggleCameraAdjustBtn.addEventListener("click", () => {
  if (calibrationCtrl.isActive) calibrationCtrl.exit(false);
});

function loadIntrinsicsForActiveCamera(): void {
  const saved = loadCameraCalibration(getActiveCameraIdentity());
  activeSavedCalibration = saved;
  activeCameraIntrinsics = saved?.intrinsics;
  calibrationCtrl.setSavedStatus(saved);
  applyOptions();
}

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
  if (isProgrammableCardId(ev.markerId)) {
    const progIdx = CARD_BUTTONS.findIndex((b) => b.id === ev.button);
    btnSpan.textContent = progIdx >= 0 ? String.fromCharCode(65 + progIdx) : ev.button.toUpperCase();
  } else {
    const btnDef = CARD_BUTTONS.find((b) => b.id === ev.button);
    btnSpan.textContent = (btnDef?.label ?? ev.button).toUpperCase();
  }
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
  if (!calibrationCtrl.isActive) loadIntrinsicsForActiveCamera();
}

function applyOptions(): void {
  const calibrating = calibrationCtrl.isActive;
  tracker?.setOptions({
    camera: calibrating ? calibrationCtrl.currentBootstrapCamera : activeCameraIntrinsics,
    debug: calibrating,
    cellMm: CARD_CELL_MM,
    idCount: Math.max(4, Math.min(4096, +idsIn.value || 128)),
    minKnownBits: 14,
  });
  inkExtractor.cellMm = CARD_CELL_MM;
  hover.dwellMs = Math.max(100, +dwellIn.value || 1000);
}

for (const el of [idsIn, dwellIn]) el.addEventListener("change", applyOptions);

async function start(): Promise<void> {
  errorEl.textContent = "";
  toggleBtn.disabled = true;
  planeStatusEl.textContent = "loading marker tracker & MediaPipe Hand Landmarker...";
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
    const track = stream.getVideoTracks()[0];
    const active = track?.getSettings().deviceId;
    if (active) cameraSel.value = active;

    video.srcObject = stream;
    await video.play();
    cameraHud.attachTrack(track);
    loadIntrinsicsForActiveCamera();
    deskPlane.reset();

    // Pre-warm microphone & vinyl YouTube player inside the Start click user gesture.
    void micCapturer.warmup().catch(() => {});
    vinylPlayer.prime();

    grabber = new FrameGrabber(tracker, video);
    tracker.reset();
    hover.reset();
    handFilter.reset();
    inkTracker.reset();
    cardInkLayers.clear();
    lastMarkerHById.clear();
    cardZOrder.clear();
    cardFingerEnteredSeq.clear();
    prevFingerInCard.clear();
    captureSession = null;
    scaleSession = null;
    versionSession = null;
    if (traceSession) exitTraceMode("reject", performance.now());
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
  calibrationCtrl.abort();
  cameraHud.detachTrack();
  vinylPlayer.pause();
  stream?.getTracks().forEach((t) => t.stop());
  stream = undefined;
  video.srcObject = null;
  hover.reset();
  handFilter.reset();
  captureSession = null;
  scaleSession = null;
  versionSession = null;
  if (traceSession) exitTraceMode("reject", performance.now());
  cancelVoiceRenderSession();
  micCapturer.dispose();
  for (const ctrl of renderAbortControllers.values()) ctrl.abort();
  renderAbortControllers.clear();
  for (const acc of printBursts.values()) acc.reset();
  if (lastDeskView) drawStaticOverlay(lastDeskView);
  planeStatusEl.textContent = "idle";
  toggleBtn.textContent = "Start";
}

toggleBtn.addEventListener("click", () => {
  sound.unlock();
  if (running) stop();
  else void start();
});

for (const el of [cameraSel, resSel]) {
  el.addEventListener("change", () => {
    if (!running) {
      loadIntrinsicsForActiveCamera();
      return;
    }
    stop();
    void start();
  });
}

navigator.mediaDevices?.addEventListener("devicechange", () => void refreshCameras());
window.addEventListener("beforeunload", () => {
  cameraHud.dispose();
  vinylPlayer.dispose();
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
  for (const id of cardVersions.markerIds()) seenIds.add(id);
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
      const history = cardVersions.peekHistory(id);
      const activeEntry = cardVersions.getActiveEntry(id);
      const cap = activeEntry.content;
      const versionTag = history && history.versions.length > 1 ? `v${activeEntry.index}/${history.versions.length - 1} ` : "";
      const sc = getCardScale(id);
      const li = document.createElement("li");
      if (!visible.has(id)) li.className = "card-stale";
      const hex = st ? st.color.hex : "#ffffff";
      const isListening = voiceRenderSession?.markerId === id;
      const isRendering = renderingCardIds.has(id);
      const isSegmenting = segmentingCardIds.has(id);
      const isBrowsingVersions = versionSession?.markerId === id;
      const badge = isListening
        ? voiceRenderSession!.lockedPoint
          ? `<span class="cap-badge" style="background:#0284c7">${voiceRenderSession!.released ? "SEG…" : "◎ SEG"}</span>`
          : `<span class="cap-badge" style="background:#dc2626">${voiceRenderSession!.released ? "STT…" : "● REC"}</span>`
        : isSegmenting
          ? `<span class="cap-badge" style="background:#0284c7">SEGMENT…</span>`
          : isRendering
            ? `<span class="cap-badge" style="background:#d97706">RENDER…</span>`
          : isBrowsingVersions
            ? `<span class="cap-badge" style="background:#0d9488">${versionTag}${activeEntry.label}</span>`
            : cap
              ? `<span class="cap-badge">${versionTag}${cap.kind === "rendered" ? "PIXEL" : "SCAN"}</span>`
              : versionTag
                ? `<span class="cap-badge" style="background:#475569">${versionTag}SKETCH</span>`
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
        syncStageAspect(grab.width, grab.height);
        if (calibrationCtrl.isActive) {
          if (bgCanvas.width !== grab.width || bgCanvas.height !== grab.height) {
            bgCanvas.width = grab.width;
            bgCanvas.height = grab.height;
          }
          const calibCam = resolveCamera(calibrationCtrl.currentBootstrapCamera, grab.width, grab.height);
          lastResolvedCam = calibCam;
          const rawSaddles = tracker!.debugSaddles();
          calibrationCtrl.processAndRender(
            video,
            overlayCanvas,
            ctx,
            grab.markers,
            rawSaddles,
            calibCam,
            grab.width,
            grab.height,
            now,
          );
          win.frames++;
          win.markerMs += grab.processMs;
          const dt = now - win.since;
          if (dt >= 500) {
            win.fps = (win.frames * 1000) / dt;
            win.markerAvg = win.markerMs / win.frames;
            win.frames = 0;
            win.markerMs = 0;
            win.handMs = 0;
            win.inkMs = 0;
            win.since = now;
          }
          if (now - lastStats >= 100) {
            lastStats = now;
            planeStatusEl.textContent =
              `${grab.width}×${grab.height} (${grab.mode}) · ${win.fps.toFixed(1)} fps · ` +
              `marker ${win.markerAvg.toFixed(1)} ms · saddles ${rawSaddles.length >>> 1}`;
          }
        } else {
        const cam = resolveCamera(activeCameraIntrinsics, grab.width, grab.height);
        lastResolvedCam = cam;
        // Exact finger-tracking pipeline:
        //   raw video (proportionally downscaled if >960px, untransformed) -> MediaPipe -> 1€ filter -> landmark undistortion -> perspective projection
        const rawHandRes = detectHandsOnRawVideo(handTracker, video, grab.width, grab.height, now);
        const smoothedHandRes = handFilter.filter(rawHandRes, now);
        const handRes = undistortHandFrame(smoothedHandRes, cam);
        // Landmarks are now in ideal (undistorted) pixel coordinates, so perspective projection skips distortion.
        const handCam = stripDistortion(cam);

        for (const marker of grab.markers) {
          lastMarkerHById.set(marker.id, Float64Array.from(marker.H));
        }

        // Dedicated Fullscreen Camera-Lucida Tracing Mode loop (fixed 50% opacity, card-scaled size, ink above image).
        if (traceSession) {
          const targetId = traceSession.markerId;
          const targetMarker = grab.markers.find((m) => m.id === targetId);
          const stageW = Math.max(240, traceCanvas.clientWidth || window.innerWidth);
          const stageH = Math.max(240, traceCanvas.clientHeight || window.innerHeight);
          const dpr = window.devicePixelRatio || 1;
          const canvasW = Math.round(stageW * dpr);
          const canvasH = Math.round(stageH * dpr);

          const outcome = updateTraceSession(
            traceSession,
            stageW,
            stageH,
            now,
            handCam,
            targetMarker?.H,
            handRes.hands,
            TRACE_BUTTON_DWELL_MS,
          );
          lastTraceLayout = outcome.layout;

          // Trace Confirm/Reject timed dwell feedback (1E grain + 4A abort)
          const traceDwellKeys = new Set<string>();
          if (traceSession.hoveredAction && traceSession.dwellProgress > 0 && !outcome.action) {
            const k = `trace:${traceSession.hoveredAction}`;
            traceDwellKeys.add(k);
            sound.updateDwell(k, traceSession.dwellProgress, now);
          }
          if (outcome.action) {
            sound.completeDwell(`trace:${outcome.action}`);
          }
          sound.pruneDwells(traceDwellKeys, now);

          // Warp raw video into paper space and composite reference at fixed 50% opacity + card's prior Scale.
          traceRenderer.warp(video, grab.width, grab.height, traceSession.lastGoodH, cam);
          const displayAngle = getTraceDisplayAngle(traceSession);
          const screenToCell = traceScreenToCellMatrix(outcome.layout, displayAngle, dpr);
          const cellToImage = traceCellToImageMatrix(
            traceSession.content,
            traceSession.cardScale,
            traceSession.cellMm,
          );
          traceRenderer.composite(canvasW, canvasH, screenToCell, cellToImage, TRACE_IMAGE_OPACITY);

          drawTraceOverlay(traceSession, outcome.layout, dpr);

          if (outcome.action) {
            exitTraceMode(outcome.action, now);
          }
        } else {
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
        //    Strict modality: while Scan, Scale, Layers/Version, or Voice Render/Segment is active,
        //    only track finger actions belonging to that mode and suppress all other triggers.
        const inModalMode = Boolean(captureSession || scaleSession || versionSession || voiceRenderSession);
        const samples: ButtonHoverSample[] = [];
        const hInvMap = new Map<number, Float64Array>();
        const markerById = new Map<number, Marker>();
        for (const marker of grab.markers) {
          markerById.set(marker.id, marker);
          const Hinv = invert3x3(marker.H);
          if (!Hinv) continue;
          hInvMap.set(marker.id, Hinv);
          if (inModalMode) continue;
          for (const hand of handRes.hands) {
            const cell = pixelToMarkerCell(handCam, Hinv, hand.indexTip.x, hand.indexTip.y);
            if (!cell) continue;
            const hit = hitTestCardButton(cell[0], cell[1]);
            if (!hit) continue;
            if (isProgrammableCardId(marker.id)) {
              // Programmable Global Menu Card (IDs 32–36):
              //   A (slot 0 = "scan"): Play/Pause Lofi Girl vinyl (standard dwell)
              //   E (slot 4 = "delete"): Clear all stamped ink on canvas (hard-coded 3000 ms hold)
              if (hit.id === "scan") {
                samples.push({ markerId: marker.id, button: hit.id, hand: hand.handedness });
              } else if (hit.id === "delete") {
                samples.push({
                  markerId: marker.id,
                  button: hit.id,
                  hand: hand.handedness,
                  dwellMs: PROGRAMMABLE_CLEAR_DWELL_MS,
                });
              }
            } else {
              samples.push({ markerId: marker.id, button: hit.id, hand: hand.handedness });
            }
          }
        }

        const { events, active } = hover.update(samples, now);

        // Collect all active timed-dwell keys for 1E micro telemetry grain feedback this frame.
        const activeDwellKeys = new Set<string>();
        for (const st of active) {
          if (!st.triggered && st.progress > 0) {
            const key = `hover:${st.markerId}:${st.button}`;
            activeDwellKeys.add(key);
            sound.updateDwell(key, st.progress, now);
          }
        }
        for (const ev of events) {
          sound.completeDwell(`hover:${ev.markerId}:${ev.button}`);
        }

        // Bump live-preview z-order for cards that most recently had a finger inside their marker frame
        // (frozen during active modal modes so panning/scaling doesn't reorder cards unexpectedly).
        if (!inModalMode) {
          updateCardZOrderFromHands(grab.markers, hInvMap, handRes.hands, handCam);
        }

        // Burst-capture physical pen ink during Stamp or Render hold (only for cards in "empty" state).
        const burstStartMs = hover.dwellMs * 0.5;
        const capturingPrintIds = new Set<number>();
        for (const st of active) {
          if (
            !isProgrammableCardId(st.markerId) &&
            (st.button === "stamp" || st.button === "render") &&
            !st.triggered &&
            st.elapsedMs >= burstStartMs &&
            !cardVersions.getActiveContent(st.markerId)
          ) {
            capturingPrintIds.add(st.markerId);
          }
        }
        for (const ev of events) {
          if (
            !isProgrammableCardId(ev.markerId) &&
            (ev.button === "stamp" || ev.button === "render") &&
            !cardVersions.getActiveContent(ev.markerId)
          ) {
            capturingPrintIds.add(ev.markerId);
          }
        }
        for (const [id, acc] of printBursts) {
          if (!capturingPrintIds.has(id) && acc.frameCount > 0) acc.reset();
        }

        // 2. Sample ink swatch, extract live ink, and accumulate frames during Print burst window.
        let frameInkMs = 0;
        for (const marker of grab.markers) {
          if (isProgrammableCardId(marker.id)) continue;
          const Hinv = hInvMap.get(marker.id);
          if (!Hinv || !isSwatchOccludedByHand(handCam, Hinv, handRes.hands)) {
            const rawInk = sampleInkFromCanvas(rawCtx, grab.width, grab.height, cam, marker.H, CARD_INK_SWATCH);
            if (rawInk) inkTracker.update(marker.id, rawInk, now);
          }

          const inkState = inkTracker.get(marker.id);
          const isCapturingPrint = capturingPrintIds.has(marker.id);
          const hasCaptured = Boolean(getDisplayedCardContent(marker.id));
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

        // 3. Fire triggered events (Programmable Card A/E, plus normal Scan, Stamp, Scale, Render, Versions/Delete).
        for (const ev of events) {
          if (isProgrammableCardId(ev.markerId)) {
            if (ev.button === "scan") {
              const nowPlaying = vinylPlayer.togglePlay();
              sound.playTrigger();
              appendEventLog(ev, nowPlaying ? "LOFI PLAY" : "LOFI PAUSE");
            } else if (ev.button === "delete") {
              const clearedCount = printedInstances.length;
              clearAllPrints();
              sound.playCancel();
              appendEventLog(ev, clearedCount > 0 ? `CLEAR ALL (${clearedCount})` : "CLEAR ALL");
            }
            continue;
          }
          if (ev.button === "scan") {
            const marker = markerById.get(ev.markerId);
            if (marker && !captureSession && !scaleSession && !voiceRenderSession && !versionSession) {
              const initBox = cardWindowDeskBBox(view, marker.H);
              if (initBox) {
                // Snapshot existing live hand-drawn ink if no assigned content exists yet (for additive scanning).
                let baseContent: CapturedCardContent | undefined;
                let baseScale: number | undefined;
                if (!cardVersions.getActiveContent(ev.markerId)) {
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
                hover.reset();
                sound.clearAllDwells();
                sound.playTrigger();
                appendEventLog(ev, "SCAN START");
              }
            }
            cardEventHandlers.scan(ev);
          } else if (ev.button === "stamp") {
            const marker = markerById.get(ev.markerId);
            const captured = cardVersions.getActiveContent(ev.markerId);
            if (captured && marker) {
              addPrintedCapturedInstance(ev.markerId, captured, view, marker.H);
              sound.playCommit();
              appendEventLog(ev, captured.kind === "rendered" ? "PIXEL ART" : "SCANNED");
            } else {
              const acc = printBursts.get(ev.markerId);
              const burst = acc?.finalize(inkExtractor);
              if (burst && marker) {
                addPrintedInstance(ev.markerId, burst, view, marker.H);
                sound.playCommit();
              } else {
                sound.playCancel();
              }
              acc?.reset();
              appendEventLog(ev);
            }
            cardEventHandlers.stamp(ev);
          } else if (ev.button === "scale") {
            const marker = markerById.get(ev.markerId);
            if (marker && !scaleSession && !captureSession && !voiceRenderSession && !versionSession) {
              const initScale = getCardScale(ev.markerId);
              scaleSession = createScaleSession(ev.markerId, initScale, now, view, marker.H);
              hover.reset();
              sound.clearAllDwells();
              sound.resetScaleTracker(initScale);
              sound.playTrigger();
              appendEventLog(ev, "SCALE START");
            }
            cardEventHandlers.scale(ev);
          } else if (ev.button === "render") {
            const marker = markerById.get(ev.markerId);
            const geminiKey = getActiveGeminiKey();
            const elevenLabsKey = getActiveElevenLabsKey();
            const falKey = getActiveFalKey();
            if (!geminiKey && !falKey) {
              errorEl.textContent = "Enter and save your Gemini or Fal.ai API key in the toolbar before rendering/segmenting.";
              sound.playCancel();
              appendEventLog(ev, "NO API KEY");
            } else if (
              marker &&
              !captureSession &&
              !scaleSession &&
              !voiceRenderSession &&
              !versionSession &&
              !renderingCardIds.has(ev.markerId) &&
              !segmentingCardIds.has(ev.markerId)
            ) {
              let srcCanvas: HTMLCanvasElement | null = null;
              let srcW = 0;
              let srcH = 0;
              let preserveColor = false;
              let pixelated = false;
              let sourceKind: RenderSourceKind | undefined;
              const existing = cardVersions.getActiveContent(ev.markerId);
              if (existing) {
                srcCanvas = existing.canvas;
                srcW = existing.widthMm;
                srcH = existing.heightMm;
                // Preserve full RGB for rendered artwork or scanned/composited pixel art;
                // keep contour black-on-white conversion for scanned raw pen ink.
                preserveColor = existing.kind === "rendered" || Boolean(existing.pixelated);
                pixelated = Boolean(existing.pixelated);
                sourceKind = existing.kind === "rendered" ? "rendered" : "scanned";
              } else {
                const pose = cardCanvasDeskTransform(view, marker.H);
                srcW = pose?.widthMm ?? CARD_CANVAS.w * CARD_CELL_MM;
                srcH = pose?.heightMm ?? CARD_CANVAS.h * CARD_CELL_MM;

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
                  sourceKind = "sketch";
                } else {
                  const layer = cardInkLayers.get(ev.markerId);
                  if (layer && layer.inkPixels > 0) {
                    const c = document.createElement("canvas");
                    c.width = layer.canvas.width;
                    c.height = layer.canvas.height;
                    c.getContext("2d")!.drawImage(layer.canvas, 0, 0);
                    srcCanvas = c;
                    sourceKind = "sketch";
                  }
                }
              }

              if (srcW > 1 && srcH > 1) {
                const targetId = ev.markerId;
                const gen = bumpRenderGeneration(targetId);
                // Capture the exact triggering finger on the Render button so its 4x safety zone
                // stays locked to Finger 1 and never collides with Finger 2 pointing during segmentation.
                const targetHinv = hInvMap.get(targetId);
                let triggerHandDet: HandDetection | null = null;
                let bestTrigScore = Number.POSITIVE_INFINITY;
                if (targetHinv) {
                  for (const h of handRes.hands) {
                    const cell = pixelToMarkerCell(handCam, targetHinv, h.indexTip.x, h.indexTip.y);
                    if (!cell) continue;
                    const d = Math.hypot(cell[0] - RENDER_BTN_CX, cell[1] - RENDER_BTN_CY);
                    const handPen =
                      ev.hand !== "Unknown" && h.handedness !== "Unknown" && h.handedness !== ev.hand ? 100 : 0;
                    const score = handPen + d;
                    if (score < bestTrigScore) {
                      bestTrigScore = score;
                      triggerHandDet = h;
                    }
                  }
                }
                const resolvedHand: Handedness =
                  ev.hand !== "Unknown" ? ev.hand : (triggerHandDet?.handedness ?? "Unknown");
                // Start recording & buffering PCM16 immediately at t=1000ms if ElevenLabs key is available.
                const handle = elevenLabsKey ? startVoiceCapture(micCapturer, elevenLabsKey) : null;
                const session: VoiceRenderSession = {
                  markerId: targetId,
                  hand: resolvedHand,
                  triggerTrackId: triggerHandDet?.trackId ?? null,
                  generation: gen,
                  startedAtMs: now,
                  lastHoveredMs: now,
                  lastCardSeenMs: now,
                  srcCanvas,
                  srcWidthMm: srcW,
                  srcHeightMm: srcH,
                  cardScale: getCardScale(targetId),
                  pixelated,
                  preserveColor,
                  sourceKind,
                  geminiKey,
                  falKey,
                  handle,
                  released: false,
                  pointCandidateMm: null,
                  pointAnchorMm: null,
                  pointStableSinceMs: now,
                  pointLastSeenMs: 0,
                  pointLockProgress: 0,
                  lockedPoint: null,
                };
                voiceRenderSession = session;
                hover.reset();
                sound.clearAllDwells();
                sound.playMicOpen();
                errorEl.textContent = "";
                appendEventLog(ev, srcCanvas ? "● LISTENING…" : "● LISTENING (NEW)…");
                renderCardsPanel(grab.markers.map((m) => m.id));

                const executeAfterTranscript = (rawTranscript: string) => {
                  if (voiceRenderSession === session) voiceRenderSession = null;
                  if (renderGeneration.get(targetId) !== gen) return;

                  const prompt = rawTranscript.trim();

                  // Branch A: User pointed steadily at a target inside the frame -> SAM 3.1 Segmentation via Fal.ai!
                  if (session.lockedPoint) {
                    if (!session.srcCanvas) {
                      errorEl.textContent = "Cannot segment a blank card.";
                      sound.playCancel();
                      appendEventLog(
                        { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                        "BLANK CARD",
                      );
                      return;
                    }
                    if (!session.falKey) {
                      errorEl.textContent = "Enter and save your Fal.ai API key in the toolbar before segmenting.";
                      sound.playCancel();
                      appendEventLog(
                        { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                        "NO FAL KEY",
                      );
                      return;
                    }
                    const preview = prompt.length > 32 ? `${prompt.slice(0, 31)}…` : prompt;
                    appendEventLog(
                      { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                      prompt ? `SEG "${preview}"` : `SEG (${session.lockedPoint.px},${session.lockedPoint.py})`,
                    );

                    const abortCtrl = new AbortController();
                    renderAbortControllers.set(targetId, abortCtrl);
                    segmentingCardIds.add(targetId);
                    cardProcessingFx.set(targetId, {
                      kind: "segment",
                      startedAtMs: performance.now(),
                      prompt,
                      pointUv: [session.lockedPoint.u, session.lockedPoint.v],
                    });
                    renderCardsPanel([]);

                    return segmentCardWithSam31({
                      markerId: targetId,
                      sourceCanvas: session.srcCanvas,
                      sourceWidthMm: session.srcWidthMm,
                      sourceHeightMm: session.srcHeightMm,
                      point: { x: session.lockedPoint.px, y: session.lockedPoint.py },
                      userPrompt: prompt,
                      apiKey: session.falKey,
                      nowMs: performance.now(),
                      pixelated: session.pixelated,
                      sourceKind: session.sourceKind === "rendered" ? "rendered" : "scanned",
                      signal: abortCtrl.signal,
                    })
                      .then(({ content: segmented, maskCount }) => {
                        if (renderGeneration.get(targetId) !== gen) return;
                        const isBrowsingThisCard = versionSession?.markerId === targetId;
                        const entry = cardVersions.pushVersion(targetId, segmented, "SEGMENT", {
                          prompt,
                          autoSelect: !isBrowsingThisCard,
                        });
                        cardCompletionFlash.set(targetId, { kind: "segment", atMs: performance.now() });
                        sound.playAiReady();
                        const maskTag = maskCount > 1 ? ` (${maskCount} masks)` : "";
                        appendEventLog(
                          { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                          `v${entry.index} SEG${maskTag} ${Math.round(segmented.widthMm)}×${Math.round(segmented.heightMm)}mm`,
                        );
                      })
                      .catch((err) => {
                        if (renderGeneration.get(targetId) !== gen) return;
                        if ((err as DOMException)?.name === "AbortError") return;
                        const msg = String((err as Error)?.message ?? err);
                        errorEl.textContent = msg;
                        sound.playCancel();
                        appendEventLog(
                          { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                          "SEG ERROR",
                        );
                      })
                      .finally(() => {
                        if (renderAbortControllers.get(targetId) === abortCtrl) {
                          renderAbortControllers.delete(targetId);
                        }
                        segmentingCardIds.delete(targetId);
                        if (cardProcessingFx.get(targetId)?.kind === "segment") {
                          cardProcessingFx.delete(targetId);
                        }
                      });
                  }

                  // Branch B: Standard Voice Render via Gemini 3.1 Flash Lite Image
                  if (!session.geminiKey) {
                    errorEl.textContent = "Enter and save your Gemini API key in the toolbar before voice rendering.";
                    sound.playCancel();
                    appendEventLog(
                      { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                      "NO GEMINI KEY",
                    );
                    return;
                  }
                  if (!session.srcCanvas && !prompt) {
                    errorEl.textContent = "Blank card: speak a prompt while holding Render to generate an image.";
                    sound.playCancel();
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
                  cardProcessingFx.set(targetId, {
                    kind: "render",
                    startedAtMs: performance.now(),
                    prompt,
                  });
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
                    sourceKind: session.sourceKind,
                    signal: abortCtrl.signal,
                  })
                    .then((rendered) => {
                      if (renderGeneration.get(targetId) !== gen) return;
                      const isBrowsingThisCard = versionSession?.markerId === targetId;
                      const entry = cardVersions.pushVersion(targetId, rendered, "PIXEL", {
                        prompt,
                        autoSelect: !isBrowsingThisCard,
                      });
                      cardCompletionFlash.set(targetId, { kind: "render", atMs: performance.now() });
                      sound.playAiReady();
                      appendEventLog(
                        { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                        `v${entry.index} PIXEL ${Math.round(rendered.widthMm)}×${Math.round(rendered.heightMm)}mm`,
                      );
                    })
                    .catch((err) => {
                      if (renderGeneration.get(targetId) !== gen) return;
                      if ((err as DOMException)?.name === "AbortError") return;
                      const msg = String((err as Error)?.message ?? err);
                      errorEl.textContent = msg;
                      sound.playCancel();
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
                      if (cardProcessingFx.get(targetId)?.kind === "render") {
                        cardProcessingFx.delete(targetId);
                      }
                    });
                };

                if (handle) {
                  void handle.result
                    .then(executeAfterTranscript)
                    .catch((err) => {
                      if (voiceRenderSession === session) voiceRenderSession = null;
                      if (renderGeneration.get(targetId) !== gen) return;
                      if ((err as DOMException)?.name === "AbortError") return;
                      // If the user locked a segmentation point and STT errored, fall back to point-only SAM 3.1!
                      if (session.lockedPoint && session.falKey) {
                        void executeAfterTranscript("");
                        return;
                      }
                      const msg = String((err as Error)?.message ?? err);
                      errorEl.textContent = msg;
                      appendEventLog(
                        { markerId: targetId, button: "render", hand: session.hand, timestampMs: performance.now() },
                        "STT ERROR",
                      );
                    });
                } else {
                  // Silent mode (no ElevenLabs key): wait for Finger 1 release via a small deferred trigger on session.
                  (session as VoiceRenderSession & { _silentCommit?: () => void })._silentCommit = () => {
                    void executeAfterTranscript("");
                  };
                }
              }
            }
            cardEventHandlers.render(ev);
          } else if (ev.button === "delete") {
            const marker = markerById.get(ev.markerId);
            if (marker && !captureSession && !scaleSession && !voiceRenderSession && !versionSession) {
              const history = cardVersions.getHistory(ev.markerId);
              const traceable = cardVersions.getTraceableEntry(ev.markerId);
              versionSession = createVersionSession(
                ev.markerId,
                history.activeIndex,
                history.versions.length,
                traceable ? traceable.index : null,
                ev.hand,
                now,
                view,
                handCam,
                marker.H,
                hInvMap.get(ev.markerId),
                handRes.hands,
              );
              bumpCardZ(ev.markerId);
              hover.reset();
              sound.clearAllDwells();
              sound.playTrigger();
              lastVersionStopIdx = 0;
              renderCardsPanel(grab.markers.map((m) => m.id));
              appendEventLog(ev, `OPEN (${history.versions.length}v)`);
            }
            cardEventHandlers.delete(ev);
          }
        }

        // 4. Advance active Scan session: expand canonical top-down bbox as card pans,
        //    finalize when holding finger departs beyond 4x button radius (5.2 cells).
        if (captureSession) {
          const capId = captureSession.markerId;
          const capMarker = markerById.get(capId);
          const capHinv = hInvMap.get(capId);
          if (capMarker) {
            captureSession.lastCardSeenMs = now;
            const prevW = captureSession.bbox.maxX - captureSession.bbox.minX;
            const prevH = captureSession.bbox.maxY - captureSession.bbox.minY;
            const curBox = cardWindowDeskBBox(captureSession.lockedView, capMarker.H);
            if (curBox) {
              unionBBox(captureSession.bbox, curBox);
              const nextW = captureSession.bbox.maxX - captureSession.bbox.minX;
              const nextH = captureSession.bbox.maxY - captureSession.bbox.minY;
              if (nextW - prevW > 2.0 || nextH - prevH > 2.0) {
                sound.playPulse(now, 420, 0.065);
              }
            }
          }
          let stillOnScan = false;
          if (capHinv) {
            for (const hand of handRes.hands) {
              const cell = pixelToMarkerCell(handCam, capHinv, hand.indexTip.x, hand.indexTip.y);
              if (cell && isCellWithinButtonHoldRadius(cell[0], cell[1], SCAN_BTN, CARD_HOLD_EXIT_RADIUS_CELLS)) {
                stillOnScan = true;
                break;
              }
            }
          }
          if (stillOnScan) {
            captureSession.lastHoveredMs = now;
          }

          // Finalize when finger departs beyond 4x button radius (>180 ms while card is visible) or card lost (>450 ms).
          const released =
            (capMarker !== undefined && now - captureSession.lastHoveredMs > 180) ||
            now - captureSession.lastCardSeenMs > 450;

          if (released) {
            // Collect all extracted ink drawables in the extract layer (stamped instances + other visible cards in z-order).
            const sources: DeskInkDrawable[] = [...printedInstances];
            for (const other of sortMarkersByZOrder(grab.markers)) {
              if (other.id === capId) continue;
              const otherCap = cardVersions.getActiveContent(other.id);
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
              // Additive scanning: stack newly scanned object ABOVE existing content on the card and append as a new version.
              const existingAssigned = cardVersions.getActiveContent(capId);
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
                const entry = cardVersions.pushVersion(capId, combined, "ADD SCAN");
                scaleByCard.set(capId, 1);
                appendEventLog(
                  { markerId: capId, button: "scan", hand: "Unknown", timestampMs: now },
                  `v${entry.index} ADD ${Math.round(result.widthMm)}×${Math.round(result.heightMm)}mm`,
                );
              } else {
                const entry = cardVersions.pushVersion(capId, result, "SCAN");
                // Keep scanned content at its exact 1:1 apparent size on the desk (do not inherit any prior scale-up).
                scaleByCard.set(capId, 1);
                appendEventLog(
                  { markerId: capId, button: "scan", hand: "Unknown", timestampMs: now },
                  `v${entry.index} ${Math.round(result.widthMm)}×${Math.round(result.heightMm)}mm`,
                );
              }
              sound.playCommit();
            } else {
              sound.playCancel();
              appendEventLog(
                { markerId: capId, button: "scan", hand: "Unknown", timestampMs: now },
                "EMPTY",
              );
            }
            captureSession = null;
            hover.reset();
            sound.clearAllDwells();
            renderCardsPanel(grab.markers.map((m) => m.id));
          }
        }

        // 5. Advance active Scale session: second finger distance sets scale, or 1000 ms solo-hold resets to 1.00x.
        //    Holding finger uses the expanded 4x button radius hold boundary internally in updateScaleSession.
        if (scaleSession) {
          const sid = scaleSession.markerId;
          const sMarker = markerById.get(sid);
          const outcome = updateScaleSession(
            scaleSession,
            now,
            view,
            handCam,
            sMarker?.H,
            hInvMap.get(sid),
            handRes.hands,
            SCALE_RESET_MS,
            SCALE_REF_DIST_MM,
          );
          scaleByCard.set(sid, outcome.scale);
          if (scaleSession.hadOtherFinger && !scaleSession.resetTriggered) {
            sound.updateScaleDistance(outcome.scale);
          } else if (!scaleSession.hadOtherFinger && !scaleSession.resetTriggered && scaleSession.resetProgress > 0) {
            const k = `scale-reset:${sid}`;
            activeDwellKeys.add(k);
            sound.updateDwell(k, scaleSession.resetProgress, now);
          }
          if (outcome.justReset) {
            sound.completeDwell(`scale-reset:${sid}`);
            sound.playCancel();
            appendEventLog(
              { markerId: sid, button: "scale", hand: "Unknown", timestampMs: now },
              "RESET 1.00×",
            );
            renderCardsPanel(grab.markers.map((m) => m.id));
          }
          if (outcome.released) {
            if (!scaleSession.resetTriggered) {
              sound.playCommit();
              appendEventLog(
                { markerId: sid, button: "scale", hand: "Unknown", timestampMs: now },
                `${outcome.scale.toFixed(2)}×`,
              );
            }
            scaleSession = null;
            hover.reset();
            sound.clearAllDwells();
            sound.resetScaleTracker();
            renderCardsPanel(grab.markers.map((m) => m.id));
          }
        }

        // 6. Advance active Voice Render / Point-to-Segment session:
        //    - Finger 1 holds Render inside the expanded 4x button-radius safety zone (locked to the
        //      triggering hand so accidental drifts don't exit Render or Segmentation mode prematurely).
        //    - If a second finger points steadily (>=450 ms within 6.5 mm) inside the card image, lock target for SAM 3.1.
        //    - Commit STT & dispatch (SAM 3.1 segmentation if target locked, else Gemini render) when Finger 1 departs >4x radius.
        if (voiceRenderSession && !voiceRenderSession.released) {
          const vid = voiceRenderSession.markerId;
          const vMarker = markerById.get(vid);
          const vHinv = hInvMap.get(vid);
          if (vMarker) {
            voiceRenderSession.lastCardSeenMs = now;
          }
          let holdingIdx = -1;
          let bestHoldDist = RENDER_HOLD_EXIT_RADIUS_CELLS;
          if (vHinv) {
            // Pass 1: exact persistent trackId match inside the 4x trigger safety zone.
            if (voiceRenderSession.triggerTrackId !== null) {
              for (let i = 0; i < handRes.hands.length; i++) {
                const h = handRes.hands[i];
                if (h.trackId !== voiceRenderSession.triggerTrackId) continue;
                const cell = pixelToMarkerCell(handCam, vHinv, h.indexTip.x, h.indexTip.y);
                if (!cell) continue;
                if (isCellWithinButtonHoldRadius(cell[0], cell[1], RENDER_BTN, RENDER_HOLD_EXIT_RADIUS_CELLS)) {
                  holdingIdx = i;
                  break;
                }
              }
            }
            // Pass 2: match triggering handedness (or nearest finger if Unknown) inside the 4x safety zone.
            if (holdingIdx === -1) {
              for (let i = 0; i < handRes.hands.length; i++) {
                const h = handRes.hands[i];
                if (
                  voiceRenderSession.hand !== "Unknown" &&
                  h.handedness !== "Unknown" &&
                  h.handedness !== voiceRenderSession.hand
                ) {
                  continue;
                }
                const cell = pixelToMarkerCell(handCam, vHinv, h.indexTip.x, h.indexTip.y);
                if (!cell) continue;
                const d = Math.hypot(cell[0] - RENDER_BTN_CX, cell[1] - RENDER_BTN_CY);
                if (d <= bestHoldDist) {
                  bestHoldDist = d;
                  holdingIdx = i;
                }
              }
            }
          }
          const stillOnRender = holdingIdx !== -1;
          if (stillOnRender) {
            voiceRenderSession.lastHoveredMs = now;
            const heldHand = handRes.hands[holdingIdx];
            if (heldHand.trackId !== undefined) {
              voiceRenderSession.triggerTrackId = heldHand.trackId;
            }
            if (voiceRenderSession.hand === "Unknown" && heldHand.handedness !== "Unknown") {
              voiceRenderSession.hand = heldHand.handedness;
            }
          }

          // Track second-finger steady pointing inside the displayed image bounds for SAM 3.1 segmentation.
          // Because `holdingIdx` is locked strictly to the triggering hand, Finger 2 can freely point
          // anywhere in the card frame (even near the bottom edge inside the 4x safety zone).
          if (vMarker && voiceRenderSession.srcCanvas && stillOnRender) {
            const pose = cardCanvasDeskTransform(view, vMarker.H);
            let pointedMm: [number, number] | null = null;
            let pointedUv: [number, number] | null = null;
            if (pose && handRes.hands.length >= 2) {
              const dispW = Math.max(1, voiceRenderSession.srcWidthMm * voiceRenderSession.cardScale);
              const dispH = Math.max(1, voiceRenderSession.srcHeightMm * voiceRenderSession.cardScale);
              const cos = Math.cos(-pose.rotation);
              const sin = Math.sin(-pose.rotation);
              for (let i = 0; i < handRes.hands.length; i++) {
                if (i === holdingIdx) continue;
                const mm = rawPixelToDeskMm(view, handCam, handRes.hands[i].indexTip.x, handRes.hands[i].indexTip.y);
                if (!mm) continue;
                const dx = mm[0] - pose.x;
                const dy = mm[1] - pose.y;
                const lx = dx * cos - dy * sin;
                const ly = dx * sin + dy * cos;
                const u = lx / dispW + 0.5;
                const v = ly / dispH + 0.5;
                if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
                  pointedMm = mm;
                  pointedUv = [u, v];
                  break;
                }
              }
            }

            if (pointedMm && pointedUv) {
              voiceRenderSession.pointCandidateMm = pointedMm;
              voiceRenderSession.pointLastSeenMs = now;
              if (
                !voiceRenderSession.pointAnchorMm ||
                Math.hypot(
                  pointedMm[0] - voiceRenderSession.pointAnchorMm[0],
                  pointedMm[1] - voiceRenderSession.pointAnchorMm[1],
                ) > SEGMENT_POINT_STABLE_MM
              ) {
                voiceRenderSession.pointAnchorMm = pointedMm;
                voiceRenderSession.pointStableSinceMs = now;
                voiceRenderSession.pointLockProgress = 0;
              } else {
                const elapsed = Math.max(0, now - voiceRenderSession.pointStableSinceMs);
                voiceRenderSession.pointLockProgress = Math.min(1, elapsed / SEGMENT_POINT_LOCK_MS);
                if (!voiceRenderSession.lockedPoint && voiceRenderSession.pointLockProgress > 0 && elapsed < SEGMENT_POINT_LOCK_MS) {
                  const k = `seg-lock:${vid}`;
                  activeDwellKeys.add(k);
                  sound.updateDwell(k, voiceRenderSession.pointLockProgress, now);
                }
                if (elapsed >= SEGMENT_POINT_LOCK_MS) {
                  const [u, v] = pointedUv;
                  const px = Math.max(0, Math.min(voiceRenderSession.srcCanvas.width - 1, Math.round(u * (voiceRenderSession.srcCanvas.width - 1))));
                  const py = Math.max(0, Math.min(voiceRenderSession.srcCanvas.height - 1, Math.round(v * (voiceRenderSession.srcCanvas.height - 1))));
                  const wasUnlocked = !voiceRenderSession.lockedPoint;
                  voiceRenderSession.lockedPoint = { u, v, px, py };
                  if (wasUnlocked) {
                    sound.completeDwell(`seg-lock:${vid}`);
                    sound.playTrigger();
                    appendEventLog(
                      { markerId: vid, button: "render", hand: voiceRenderSession.hand, timestampMs: now },
                      `TARGET (${px},${py})`,
                    );
                    renderCardsPanel(grab.markers.map((m) => m.id));
                  }
                }
              }
            } else if (now - voiceRenderSession.pointLastSeenMs > 180) {
              voiceRenderSession.pointCandidateMm = null;
              voiceRenderSession.pointAnchorMm = null;
              voiceRenderSession.pointLockProgress = 0;
            }
          }

          const released =
            (vMarker !== undefined && now - voiceRenderSession.lastHoveredMs > 180) ||
            now - voiceRenderSession.lastCardSeenMs > 450;
          if (released) {
            voiceRenderSession.released = true;
            hover.reset();
            sound.clearAllDwells();
            sound.playTrigger();
            if (voiceRenderSession.handle) {
              voiceRenderSession.handle.finish();
              appendEventLog(
                { markerId: vid, button: "render", hand: voiceRenderSession.hand, timestampMs: now },
                voiceRenderSession.lockedPoint ? "SEGMENTING…" : "TRANSCRIBING…",
              );
            } else {
              const silent = (voiceRenderSession as VoiceRenderSession & { _silentCommit?: () => void })._silentCommit;
              silent?.();
            }
            renderCardsPanel(grab.markers.map((m) => m.id));
          }
        }

        // 7. Advance stabilized radial Layers selector:
        //    Stop 0 = No-op / Close (when returning after leaving), Stop 1 = Trace (if traceable),
        //    nearest layer = v0 SKETCH, then captured/generated layers (newest -> v1), outermost = CLEAR ALL.
        if (versionSession) {
          const vid = versionSession.markerId;
          const vMarker = markerById.get(vid);
          const history = cardVersions.getHistory(vid);
          const outcome = updateVersionSession(
            versionSession,
            history.versions,
            now,
            view,
            handCam,
            vMarker?.H,
            handRes.hands,
            VERSION_DWELL_MS,
          );
          if (versionSession.currentStopIdx !== lastVersionStopIdx) {
            lastVersionStopIdx = versionSession.currentStopIdx;
            const stop = outcome.layout.stops[versionSession.currentStopIdx];
            if (stop) {
              const depth =
                stop.kind === "version"
                  ? stop.versionIndex === 0
                    ? 0
                    : Math.max(1, history.versions.length - stop.versionIndex)
                  : 0;
              sound.playRingStop(stop.kind, depth);
            }
          }
          if (!outcome.committed && versionSession.isStable && versionSession.dwellProgress > 0) {
            const k = `layer-stop:${vid}:${versionSession.currentStopIdx}`;
            activeDwellKeys.add(k);
            sound.updateDwell(k, versionSession.dwellProgress, now);
          }
          if (outcome.committed) {
            sound.clearAllDwells();
            if (outcome.action === "close") {
              sound.playCancel();
              appendEventLog(
                { markerId: vid, button: "delete", hand: "Unknown", timestampMs: now },
                "CLOSED (NO CHANGE)",
              );
              versionSession = null;
              hover.reset();
              renderCardsPanel(grab.markers.map((m) => m.id));
            } else if (outcome.action === "trace") {
              const targetH = vMarker?.H ?? lastMarkerHById.get(vid);
              if (targetH) {
                enterTraceMode(vid, outcome.selectedIndex, targetH, now);
              } else {
                versionSession = null;
                hover.reset();
              }
            } else if (outcome.action === "clear") {
              bumpRenderGeneration(vid);
              renderingCardIds.delete(vid);
              segmentingCardIds.delete(vid);
              cardProcessingFx.delete(vid);
              cardCompletionFlash.delete(vid);
              const removed = cardVersions.clearVersions(vid);
              scaleByCard.delete(vid);
              printBursts.get(vid)?.reset();
              sound.playCancel();
              appendEventLog(
                { markerId: vid, button: "delete", hand: "Unknown", timestampMs: now },
                removed > 0 ? `CLEAR ALL (-${removed})` : "CLEAR ALL (RESET)",
              );
              versionSession = null;
              hover.reset();
              renderCardsPanel(grab.markers.map((m) => m.id));
            } else if (outcome.action === "select") {
              sound.playCommit();
              const selected = cardVersions.selectVersion(vid, outcome.selectedIndex);
              appendEventLog(
                { markerId: vid, button: "delete", hand: "Unknown", timestampMs: now },
                `v${selected.index}/${history.versions.length - 1} ${selected.label}`,
              );
              versionSession = null;
              hover.reset();
              renderCardsPanel(grab.markers.map((m) => m.id));
            }
          }
        }

        // Gentle telemetry sub-pulse while Gemini rendering or SAM 3.1 segmentation is in flight (7A)
        if (renderingCardIds.size > 0 || segmentingCardIds.size > 0) {
          sound.playPulse(now, 1600, 0.045);
        }
        sound.pruneDwells(activeDwellKeys, now, !inModalMode);

        if (!traceSession) {
          drawTopDownOverlay(grab, handRes, handCam, view, active, now);
        }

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
          const activeVersionSummary = versionSession
            ? (() => {
                const h = cardVersions.getHistory(versionSession.markerId);
                const layout = buildVersionRingLayout(h.versions.length, versionSession.traceTargetIndex !== null);
                const stop = layout.stops[versionSession.currentStopIdx] ?? layout.stops[0];
                const stateTxt = !versionSession.isStable
                  ? "hold still"
                  : `${Math.round(versionSession.dwellProgress * 100)}%`;
                if (stop.kind === "noop") {
                  return versionSession.hasLeftNoOp
                    ? `LAYERS (card #${versionSession.markerId}) · ✕ CLOSE (${stateTxt})`
                    : `LAYERS (card #${versionSession.markerId}) · slide outward for SKETCH, layers, or CLEAR ALL`;
                }
                if (stop.kind === "trace") {
                  return `LAYERS (card #${versionSession.markerId}) · ◎ TRACE v${versionSession.traceTargetIndex} (${stateTxt})`;
                }
                if (stop.kind === "clear") {
                  return `LAYERS (card #${versionSession.markerId}) · ✕ CLEAR ALL (${stateTxt})`;
                }
                const entry = h.versions[stop.versionIndex] ?? h.versions[0];
                return `LAYERS (card #${versionSession.markerId}) · v${entry.index}/${h.versions.length - 1} ${entry.label} (${stateTxt})`;
              })()
            : null;
          const activeActionStatus = captureSession
            ? `SCAN ACTIVE (card #${captureSession.markerId}) · perspective locked`
            : scaleSession
              ? `SCALE ACTIVE (card #${scaleSession.markerId}) · ${scaleSession.currentScale.toFixed(2)}×${scaleSession.hadOtherFinger ? "" : " · hold alone 1s to reset"}`
              : activeVersionSummary
                ? activeVersionSummary
                : voiceRenderSession
                  ? voiceRenderSession.released
                    ? `${voiceRenderSession.lockedPoint ? "PREPARING SAM 3.1 SEGMENTATION" : "TRANSCRIBING VOICE PROMPT"} (card #${voiceRenderSession.markerId})…`
                    : voiceRenderSession.lockedPoint
                      ? `◎ SEGMENT TARGET LOCKED (card #${voiceRenderSession.markerId}) · speak target (optional) & lift finger`
                      : `● VOICE RECORDING (card #${voiceRenderSession.markerId}) · ${voiceRenderSession.handle ? (voiceRenderSession.handle.state === "streaming" ? "live STT" : "buffering audio") : "point to segment"} · lift finger to run`
                  : segmentingCardIds.size > 0
                    ? `SEGMENTING (card #${[...segmentingCardIds].join(", #")}) via Fal.ai SAM 3.1…`
                    : renderingCardIds.size > 0
                      ? `RENDERING PIXEL ART (card #${[...renderingCardIds].join(", #")}) via Gemini 3.1 Flash Lite Image…`
                      : null;
          const calibTag = activeSavedCalibration
            ? `calib ${activeSavedCalibration.rmsError.toFixed(2)}px (${activeSavedCalibration.hfovDeg.toFixed(0)}°)`
            : "uncalibrated";
          const planeTag = view.locked
            ? `z=${Math.round(view.distanceMm)} mm · ${view.pxPerMm.toFixed(2)} px/mm`
            : "waiting for card pose";
          planeStatusEl.textContent = activeActionStatus
            ? `${activeActionStatus} · ${win.fps.toFixed(1)} fps`
            : `${planeTag} · ${grab.width}×${grab.height} · ${win.fps.toFixed(1)} fps · ` +
              `m ${win.markerAvg.toFixed(1)}ms / h ${win.handAvg.toFixed(1)}ms (${handTracker.delegate}) · ${calibTag}`;
        }
        }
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

/**
 * Size `overlayCanvas` to native physical display pixels (CSS size * DPR, capped at 3x) while
 * applying a uniform transform to logical `(logicalW, logicalH)` coordinates so all HUD text,
 * rings, crosshairs, radial menus, and pixel art render razor-sharp without bilinear upscaling.
 */
function prepareHiDpiOverlay(logicalW: number, logicalH: number): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const cssW = overlayCanvas.clientWidth || logicalW;
  const cssH = overlayCanvas.clientHeight || logicalH;
  const backingW = Math.max(logicalW, Math.round(cssW * dpr));
  const backingH = Math.max(logicalH, Math.round(cssH * dpr));
  if (overlayCanvas.width !== backingW || overlayCanvas.height !== backingH) {
    overlayCanvas.width = backingW;
    overlayCanvas.height = backingH;
  }
  ctx.setTransform(backingW / logicalW, 0, 0, backingH / logicalH, 0, 0);
  ctx.clearRect(0, 0, logicalW, logicalH);
}

function drawStaticOverlay(view: DeskPlaneView): void {
  prepareHiDpiOverlay(view.canvasW, view.canvasH);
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

function drawProgrammableCardUiTopDown(
  marker: Marker,
  view: DeskPlaneView,
  hoverMap: Map<string, HoverState>,
  now: number,
): void {
  const c0 = cellToScreen(view, marker.H, 0, 0);
  const c1 = cellToScreen(view, marker.H, 24, 0);
  const c2 = cellToScreen(view, marker.H, 24, 32);
  const c3 = cellToScreen(view, marker.H, 0, 32);
  if (c0 && c1 && c2 && c3) {
    drawTopDownQuad([c0, c1, c2, c3]);
    ctx.strokeStyle = vinylPlayer.playing ? "rgba(74, 222, 128, 0.8)" : "rgba(148, 163, 184, 0.72)";
    ctx.lineWidth = 1.8;
    ctx.stroke();

    const tx = Math.min(c0[0], c1[0], c2[0], c3[0]);
    const ty = Math.min(c0[1], c1[1], c2[1], c3[1]) - 18;
    const statusTag = vinylPlayer.playing ? "♪ LOFI" : "MENU";
    const text = `#${marker.id} ${statusTag}`;
    ctx.font = "bold 12px ui-monospace, monospace";
    const tw = Math.ceil(ctx.measureText(text).width) + 12;
    ctx.fillStyle = vinylPlayer.playing ? "rgba(16, 128, 96, 0.92)" : "rgba(15, 23, 42, 0.84)";
    ctx.fillRect(tx, ty, tw, 16);
    ctx.fillStyle = "#fff";
    ctx.fillText(text, tx + 6, ty + 12);
  }

  for (const btn of CARD_BUTTONS) {
    const p0 = cellToScreen(view, marker.H, btn.x, btn.y);
    const p1 = cellToScreen(view, marker.H, btn.x + btn.w, btn.y);
    const p2 = cellToScreen(view, marker.H, btn.x + btn.w, btn.y + btn.h);
    const p3 = cellToScreen(view, marker.H, btn.x, btn.y + btn.h);
    if (!p0 || !p1 || !p2 || !p3) continue;

    const isBtnA = btn.id === "scan";
    const isBtnE = btn.id === "delete";
    const st = hoverMap.get(`${marker.id}:${btn.id}`);
    const center = cellToScreen(view, marker.H, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);

    drawTopDownQuad([p0, p1, p2, p3]);
    if (st) {
      const justFired = st.triggered && now - st.triggeredAtMs < 450;
      const activeCol = isBtnE ? "#ef4444" : "#4ade80";
      ctx.fillStyle = st.triggered
        ? justFired
          ? isBtnE
            ? "rgba(239, 68, 68, 0.52)"
            : "rgba(74, 222, 128, 0.50)"
          : isBtnE
            ? "rgba(239, 68, 68, 0.28)"
            : "rgba(74, 222, 128, 0.26)"
        : isBtnE
          ? "rgba(239, 68, 68, 0.26)"
          : "rgba(0, 190, 255, 0.24)";
      ctx.fill();
      ctx.strokeStyle = st.triggered ? activeCol : isBtnE ? "#f87171" : "#00e5ff";
      ctx.lineWidth = 2.4;
      ctx.stroke();
    } else if (isBtnA) {
      ctx.fillStyle = vinylPlayer.playing ? "rgba(74, 222, 128, 0.14)" : "rgba(0, 180, 255, 0.08)";
      ctx.fill();
      ctx.strokeStyle = vinylPlayer.playing ? "rgba(74, 222, 128, 0.72)" : "rgba(0, 180, 255, 0.65)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    } else if (isBtnE) {
      ctx.fillStyle = "rgba(239, 68, 68, 0.07)";
      ctx.fill();
      ctx.strokeStyle = "rgba(239, 68, 68, 0.55)";
      ctx.lineWidth = 1.4;
      ctx.stroke();
    } else {
      ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    if (center && st && (isBtnA || isBtnE)) {
      const [cx, cy] = center;
      const ringColor = isBtnE ? (st.triggered ? "#ef4444" : "#f87171") : st.triggered ? "#4ade80" : "#00e5ff";
      const r = 18;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(0, 0, 0, 0.5)";
      ctx.lineWidth = 4;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * st.progress);
      ctx.strokeStyle = ringColor;
      ctx.lineWidth = 4;
      ctx.stroke();

      let label: string;
      if (isBtnE) {
        if (st.triggered) {
          label = "CLEARED ✓";
        } else {
          const remSec = Math.max(0, (st.dwellMs - st.elapsedMs) / 1000).toFixed(1);
          label = `CLEAR ALL ${remSec}s`;
        }
      } else {
        label = st.triggered
          ? vinylPlayer.playing
            ? "LOFI PLAY ✓"
            : "LOFI PAUSE ✓"
          : `${vinylPlayer.playing ? "PAUSE" : "PLAY"} ${Math.round(st.progress * 100)}%`;
      }

      ctx.font = "bold 11px ui-monospace, monospace";
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = "rgba(0, 0, 0, 0.82)";
      ctx.fillRect(cx - tw / 2 - 5, cy - r - 18, tw + 10, 15);
      ctx.fillStyle = ringColor;
      ctx.fillText(label, cx - tw / 2, cy - r - 7);
    }
  }
}

function drawCardUiTopDown(
  marker: Marker,
  view: DeskPlaneView,
  hoverMap: Map<string, HoverState>,
  ink: CardInkState | undefined,
  now: number,
): void {
  if (isProgrammableCardId(marker.id)) {
    drawProgrammableCardUiTopDown(marker, view, hoverMap, now);
    return;
  }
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

    // Compact card ID + live ink color pill (or SCANNED / PIXEL ART / RENDERING / VERSIONS indicator) + version & scale badges
    const tx = Math.min(c0[0], c1[0], c2[0], c3[0]);
    const ty = Math.min(c0[1], c1[1], c2[1], c3[1]) - 18;
    const history = cardVersions.peekHistory(marker.id);
    const activeEntry =
      versionSession?.markerId === marker.id && history
        ? (history.versions[versionSession.previewIndex] ?? history.versions[0])
        : cardVersions.getActiveEntry(marker.id);
    const cap = activeEntry.content;
    const isVoiceActive = voiceRenderSession?.markerId === marker.id;
    const isSegmenting = segmentingCardIds.has(marker.id);
    const isRendering = renderingCardIds.has(marker.id);
    const isVersionActive = versionSession?.markerId === marker.id;
    const hasMultiVersions = Boolean(history && history.versions.length > 1);
    const versionBadgeText = hasMultiVersions ? `v${activeEntry.index}/${history!.versions.length - 1}` : "";
    const cardScale = getCardScale(marker.id);
    const showScaleBadge = Math.abs(cardScale - 1) >= 0.015;
    ctx.font = "bold 12px ui-monospace, monospace";
    const idText = `#${marker.id}`;
    const baseW = isVoiceActive || isSegmenting || isRendering || isVersionActive || cap || ink ? 114 : 52;
    const verW = hasMultiVersions ? Math.ceil(ctx.measureText(versionBadgeText).width) + 10 : 0;
    const scaleW = showScaleBadge ? 48 : 0;
    ctx.fillStyle = isVoiceActive
      ? voiceRenderSession!.lockedPoint
        ? "rgba(2, 132, 199, 0.94)"
        : "rgba(220, 38, 38, 0.94)"
      : isSegmenting
        ? "rgba(2, 132, 199, 0.92)"
        : isRendering
          ? "rgba(217, 119, 6, 0.92)"
          : isVersionActive
            ? "rgba(13, 148, 136, 0.94)"
            : cap
              ? cap.kind === "rendered"
                ? "rgba(16, 128, 96, 0.90)"
                : "rgba(0, 100, 185, 0.88)"
              : "rgba(0, 0, 0, 0.78)";
    ctx.fillRect(tx, ty, baseW, 16);
    ctx.fillStyle = "#fff";
    ctx.fillText(idText, tx + 5, ty + 12);
    if (isVoiceActive) {
      ctx.fillText(
        voiceRenderSession!.lockedPoint
          ? voiceRenderSession!.released
            ? "SEG…"
            : "◎ SEG"
          : voiceRenderSession!.released
            ? "STT…"
            : "● REC",
        tx + 42,
        ty + 12,
      );
    } else if (isSegmenting) {
      ctx.fillText("SEGMENT…", tx + 42, ty + 12);
    } else if (isRendering) {
      ctx.fillText("RENDER…", tx + 42, ty + 12);
    } else if (isVersionActive) {
      ctx.fillText("LAYERS", tx + 42, ty + 12);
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
    let nextX = tx + baseW + 2;
    if (hasMultiVersions) {
      ctx.fillStyle = isVersionActive ? "rgba(45, 212, 191, 0.95)" : "rgba(30, 41, 59, 0.92)";
      ctx.fillRect(nextX, ty, verW, 16);
      ctx.fillStyle = isVersionActive ? "#042f2e" : "#5eead4";
      ctx.fillText(versionBadgeText, nextX + 5, ty + 12);
      nextX += verW + 2;
    }
    if (showScaleBadge) {
      ctx.fillStyle = "rgba(124, 58, 237, 0.92)";
      ctx.fillRect(nextX, ty, scaleW, 16);
      ctx.fillStyle = "#fff";
      ctx.fillText(`${cardScale.toFixed(2)}×`, nextX + 5, ty + 12);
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
    const isVersionSelecting = versionSession?.markerId === marker.id && btn.id === "delete";
    const isScanningCap = captureSession?.markerId === marker.id && btn.id === "scan";
    const isScaling = scaleSession?.markerId === marker.id && btn.id === "scale";
    const isScaleSoloResetting = isScaling && !scaleSession!.hadOtherFinger && !scaleSession!.resetTriggered;

    drawTopDownQuad([p0, p1, p2, p3]);
    if (isVoiceRec) {
      const segLocked = Boolean(voiceRenderSession!.lockedPoint);
      ctx.fillStyle = segLocked ? "rgba(56, 189, 248, 0.34)" : "rgba(239, 68, 68, 0.34)";
      ctx.fill();
      ctx.strokeStyle = segLocked ? "#38bdf8" : "#ef4444";
      ctx.lineWidth = 2.6;
      ctx.stroke();
    } else if (isVersionSelecting) {
      ctx.fillStyle = "rgba(45, 212, 191, 0.32)";
      ctx.fill();
      ctx.strokeStyle = "#2dd4bf";
      ctx.lineWidth = 2.6;
      ctx.stroke();
    } else if (isScanningCap) {
      ctx.fillStyle = "rgba(0, 229, 255, 0.34)";
      ctx.fill();
      ctx.strokeStyle = "#00e5ff";
      ctx.lineWidth = 2.6;
      ctx.stroke();
    } else if (isScaling) {
      const scaleColor = scaleSession!.resetTriggered
        ? "#00e676"
        : isScaleSoloResetting
          ? "#ffab00"
          : "#c084fc";
      ctx.fillStyle = scaleSession!.resetTriggered
        ? "rgba(0, 230, 118, 0.34)"
        : isScaleSoloResetting
          ? "rgba(255, 171, 0, 0.32)"
          : "rgba(192, 132, 252, 0.34)";
      ctx.fill();
      ctx.strokeStyle = scaleColor;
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

    if (center && (st || isScanningCap || isScaling || isVoiceRec)) {
      const [cx, cy] = center;
      const isBursting =
        Boolean(st) &&
        (btn.id === "stamp" || btn.id === "render") &&
        !st!.triggered &&
        !cardVersions.getActiveContent(marker.id) &&
        st!.elapsedMs >= hover.dwellMs * 0.5;
      const burstFrames = isBursting ? (printBursts.get(marker.id)?.frameCount ?? 0) : 0;
      const ringColor = isVoiceRec
        ? voiceRenderSession!.lockedPoint
          ? "#38bdf8"
          : "#ef4444"
        : isVersionSelecting
          ? "#2dd4bf"
          : isScanningCap
            ? "#00e5ff"
            : isScaling
              ? scaleSession!.resetTriggered
                ? "#00e676"
                : isScaleSoloResetting
                  ? "#ffab00"
                  : "#c084fc"
              : st?.triggered
                ? "#00e676"
                : isBursting
                  ? "#ffab00"
                  : "#00e5ff";

      const ringProgress = isScaleSoloResetting ? scaleSession!.resetProgress : st ? st.progress : 1;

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
        ? voiceRenderSession!.lockedPoint
          ? "◎ SEGMENT"
          : voiceRenderSession!.handle?.state === "streaming"
            ? "● SPEAK"
            : "● REC"
        : isVersionSelecting
          ? st?.triggered
            ? "MENU OPEN"
            : `CLOSE ${Math.round((st?.progress ?? 0) * 100)}%`
          : isScanningCap
            ? "PAN TO SCAN"
            : isScaling
              ? scaleSession!.resetTriggered
                ? "RESET 1.00× ✓"
                : isScaleSoloResetting
                  ? `RESET ${Math.round(scaleSession!.resetProgress * 100)}%`
                  : `SCALE ${scaleSession!.currentScale.toFixed(2)}×`
              : st?.triggered
                ? `${btn.label.toUpperCase()} ✓`
                : isBursting
                  ? `SAMPLING ${burstFrames}f`
                  : `${btn.label.toUpperCase()} ${Math.round((st?.progress ?? 0) * 100)}%`;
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
  // and the 4x button-radius hold-exit boundary around the Scan button.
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
    if (drawTopDownCircle(view, capMarker.H, SCAN_BTN_CX, SCAN_BTN_CY, CARD_HOLD_EXIT_RADIUS_CELLS, 36)) {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = "rgba(0, 229, 255, 0.55)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  ctx.restore();
}

function drawScaleHudOverlay(session: ScaleSession, scaleMarker: Marker | undefined, view: DeskPlaneView): void {
  const centerMm = session.buttonCenterMm;
  if (!centerMm) return;
  const [cx, cy] = deskMmToScreen(view, centerMm[0], centerMm[1]);
  const refR = SCALE_REF_DIST_MM * view.pxPerMm;

  ctx.save();

  // 0. 4x button-radius hold-exit boundary around the Scale button
  if (scaleMarker && drawTopDownCircle(view, scaleMarker.H, SCALE_BTN_CX, SCALE_BTN_CY, CARD_HOLD_EXIT_RADIUS_CELLS, 36)) {
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(192, 132, 252, 0.5)";
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.setLineDash([]);
  }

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

function drawVoiceHudOverlay(
  session: VoiceRenderSession,
  marker: Marker | undefined,
  view: DeskPlaneView,
  now: number,
): void {
  const hudW = Math.min(500, view.canvasW - 28);
  const hudH = 58;
  const hudX = Math.round((view.canvasW - hudW) * 0.5);
  const hudY = 14;
  const elapsedSec = ((now - session.startedAtMs) / 1000).toFixed(1);
  const st = session.handle?.state ?? "idle";
  const isCommitting = session.released || st === "committing";
  const isSegmentMode = Boolean(session.lockedPoint);
  const accent = isCommitting ? "#ffab00" : isSegmentMode ? "#38bdf8" : "#ef4444";

  ctx.save();

  // 0. Expanded 4x button-radius trigger safety zone around the Render button (applies to Render & Segmentation modes)
  if (
    marker &&
    !session.released &&
    drawTopDownCircle(view, marker.H, RENDER_BTN_CX, RENDER_BTN_CY, RENDER_HOLD_EXIT_RADIUS_CELLS, 36)
  ) {
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = isSegmentMode ? "rgba(56, 189, 248, 0.55)" : "rgba(239, 68, 68, 0.55)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 1. On-card pointing reticle (locking progress while stabilizing + solid crosshair once locked)
  if (session.pointCandidateMm && session.pointLockProgress > 0 && session.pointLockProgress < 1) {
    const [px, py] = deskMmToScreen(view, session.pointCandidateMm[0], session.pointCandidateMm[1]);
    ctx.beginPath();
    ctx.arc(px, py, 16, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(0, 0, 0, 0.45)";
    ctx.lineWidth = 3.5;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(px, py, 16, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * session.pointLockProgress);
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 3.5;
    ctx.stroke();
  }

  if (session.lockedPoint && marker) {
    const pose = cardCanvasDeskTransform(view, marker.H);
    if (pose) {
      const dispW = session.srcWidthMm * session.cardScale;
      const dispH = session.srcHeightMm * session.cardScale;
      const lx = (session.lockedPoint.u - 0.5) * dispW;
      const ly = (session.lockedPoint.v - 0.5) * dispH;
      const cos = Math.cos(pose.rotation);
      const sin = Math.sin(pose.rotation);
      const txMm = pose.x + lx * cos - ly * sin;
      const tyMm = pose.y + lx * sin + ly * cos;
      const [sx, sy] = deskMmToScreen(view, txMm, tyMm);

      // Crisp SAM 3.1 target lock crosshair directly on the pointed object
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(sx, sy, 13, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(sx - 19, sy);
      ctx.lineTo(sx - 7, sy);
      ctx.moveTo(sx + 7, sy);
      ctx.lineTo(sx + 19, sy);
      ctx.moveTo(sx, sy - 19);
      ctx.lineTo(sx, sy - 7);
      ctx.moveTo(sx, sy + 7);
      ctx.lineTo(sx, sy + 19);
      ctx.stroke();

      ctx.fillStyle = "#e0f2fe";
      ctx.beginPath();
      ctx.arc(sx, sy, 3.2, 0, Math.PI * 2);
      ctx.fill();

      const tag = "◎ TARGET";
      ctx.font = "bold 10px ui-monospace, monospace";
      const tw = ctx.measureText(tag).width;
      ctx.fillStyle = "rgba(12, 14, 18, 0.88)";
      ctx.fillRect(sx - tw * 0.5 - 4, sy - 31, tw + 8, 14);
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 1.1;
      ctx.strokeRect(sx - tw * 0.5 - 4, sy - 31, tw + 8, 14);
      ctx.fillStyle = "#bae6fd";
      ctx.fillText(tag, sx - tw * 0.5, sy - 21);
    }
  }

  // 2. Top-center HUD readout bar
  ctx.fillStyle = "rgba(12, 14, 18, 0.90)";
  ctx.fillRect(hudX, hudY, hudW, hudH);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.8;
  ctx.strokeRect(hudX, hudY, hudW, hudH);

  // Header line: card ID, Render vs Segment mode, elapsed & connection state
  const connLabel = isCommitting
    ? isSegmentMode
      ? "COMMITTING SEGMENT…"
      : "COMMITTING STT…"
    : isSegmentMode
      ? `SAM 3.1 SEGMENT · TARGET LOCKED · ${elapsedSec}s`
      : session.handle
        ? st === "streaming"
          ? `LIVE · ${elapsedSec}s`
          : `BUFFERING ${(session.handle.bufferedBytes / 1024).toFixed(0)} KB · ${elapsedSec}s`
        : `POINT TO SEGMENT · ${elapsedSec}s`;
  ctx.font = "bold 12px ui-monospace, monospace";
  ctx.fillStyle = accent;
  ctx.fillText(`${isSegmentMode ? "◎" : "●"} CARD #${session.markerId} · ${connLabel}`, hudX + 10, hudY + 18);

  // Mic audio level bar (top right)
  const barW = 72;
  const barH = 6;
  const barX = hudX + hudW - barW - 10;
  const barY = hudY + 11;
  ctx.fillStyle = "rgba(255, 255, 255, 0.16)";
  ctx.fillRect(barX, barY, barW, barH);
  ctx.fillStyle = accent;
  ctx.fillRect(barX, barY, barW * (isCommitting ? 1 : (session.handle?.audioLevel ?? 0)), barH);

  // Live partial transcript line
  const rawText = session.handle?.partialTranscript.trim() ?? "";
  const display = rawText
    ? `"${rawText}"`
    : isCommitting
      ? "Finalizing speech transcript…"
      : isSegmentMode
        ? "Speak target (e.g. \"The Castle\") or lift finger to segment…"
        : session.srcCanvas
          ? "Speak prompt to render, or point steadily in frame to segment…"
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

function drawTraceOverlay(session: TraceSession, layout: TraceLayout, dpr: number): void {
  const backingW = Math.round(layout.width * dpr);
  const backingH = Math.round(layout.height * dpr);
  if (overlayCanvas.width !== backingW || overlayCanvas.height !== backingH) {
    overlayCanvas.width = backingW;
    overlayCanvas.height = backingH;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, layout.width, layout.height);

  // 1. Minimal, aspect-ratio-agnostic Confirm (✓) & Reject (✕) buttons — no other options.
  //    (Live ink and pen are already composited directly above the 50% reference image on the GPU with zero latency.)
  const buttons = [
    { btn: layout.rejectBtn, accent: "#f87171", fillIdle: "rgba(38, 16, 18, 0.90)", fillHover: "rgba(185, 28, 28, 0.42)" },
    { btn: layout.confirmBtn, accent: "#34d399", fillIdle: "rgba(10, 36, 28, 0.90)", fillHover: "rgba(5, 150, 105, 0.42)" },
  ];

  ctx.save();
  for (const { btn, accent, fillIdle, fillHover } of buttons) {
    const isHov = session.hoveredAction === btn.id;
    const p = isHov ? session.dwellProgress : 0;

    ctx.fillStyle = isHov ? fillHover : fillIdle;
    ctx.fillRect(btn.x, btn.y, btn.w, btn.h);
    ctx.strokeStyle = accent;
    ctx.lineWidth = isHov ? 2.6 : 1.8;
    ctx.strokeRect(btn.x, btn.y, btn.w, btn.h);

    // Bottom dwell progress bar
    if (isHov) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.16)";
      ctx.fillRect(btn.x + 2, btn.y + btn.h - 5, btn.w - 4, 3);
      ctx.fillStyle = accent;
      ctx.fillRect(btn.x + 2, btn.y + btn.h - 5, (btn.w - 4) * p, 3);
    }

    // Button label + subtitle
    ctx.font = "bold 13px ui-monospace, monospace";
    const lw = ctx.measureText(btn.label).width;
    ctx.fillStyle = "#ffffff";
    ctx.fillText(btn.label, btn.x + (btn.w - lw) * 0.5, btn.y + btn.h * 0.48);

    const sub = isHov ? `${Math.round(p * 100)}%` : "dwell 1s";
    ctx.font = "10.5px ui-monospace, monospace";
    const sw = ctx.measureText(sub).width;
    ctx.fillStyle = isHov ? accent : "rgba(255, 255, 255, 0.65)";
    ctx.fillText(sub, btn.x + (btn.w - sw) * 0.5, btn.y + btn.h * 0.76);

    // Compact radial dwell ring in upper-right corner of hovered button
    if (isHov) {
      const rx = btn.x + btn.w - 16;
      const ry = btn.y + 16;
      ctx.beginPath();
      ctx.arc(rx, ry, 10, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
      ctx.lineWidth = 3;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(rx, ry, 10, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * p);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 3;
      ctx.stroke();
    }
  }

  // Subtle non-interactive tracking badge (tucked unobtrusively at bottom-center)
  const badgeText = session.tracking
    ? `TRACE · CARD #${session.markerId} v${session.versionIndex} ${session.versionLabel}`
    : `TRACE · CARD #${session.markerId} · POSE HELD`;
  ctx.font = "bold 11px ui-monospace, monospace";
  const btw = ctx.measureText(badgeText).width;
  const bx = Math.round((layout.width - (btw + 16)) * 0.5);
  const by = layout.height - 26;
  ctx.fillStyle = session.tracking ? "rgba(12, 14, 18, 0.76)" : "rgba(180, 83, 9, 0.9)";
  ctx.fillRect(bx, by, btw + 16, 18);
  ctx.fillStyle = session.tracking ? "rgba(255, 255, 255, 0.8)" : "#fff";
  ctx.fillText(badgeText, bx + 8, by + 13);

  // 3. Fingertip cursors (always visible near Confirm/Reject or when Index Tip overlay is enabled)
  for (const [fx, fy] of session.fingerTipsScreen) {
    const onBtn = hitTestTraceButton(layout, fx, fy, 18) !== null;
    if (!showHandsCb.checked && !onBtn) continue;
    const col = session.hoveredAction === "confirm" ? "#34d399" : session.hoveredAction === "reject" ? "#f87171" : "#00e5ff";
    ctx.strokeStyle = col;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(fx, fy, 10, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(fx, fy, 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawVersionRadialOverlay(session: VersionSession, view: DeskPlaneView): void {
  const centerMm = session.buttonCenterMm;
  if (!centerMm) return;
  const history = cardVersions.getHistory(session.markerId);
  const versions = history.versions;
  const layout = buildVersionRingLayout(versions.length, session.traceTargetIndex !== null);
  const [bx, by] = deskMmToScreen(view, centerMm[0], centerMm[1]);
  const curStop = layout.stops[session.currentStopIdx] ?? layout.stops[0];

  const stopColor = (kind: "noop" | "trace" | "version" | "clear"): string =>
    kind === "noop"
      ? session.hasLeftNoOp
        ? "#f87171"
        : "#94a3b8"
      : kind === "trace"
        ? "#38bdf8"
        : kind === "clear"
          ? "#ef4444"
          : "#2dd4bf";

  ctx.save();

  // 1. Highlight the currently hovered concentric band (No-op, Trace, SKETCH -> layers, CLEAR ALL)
  const activeColor = stopColor(curStop.kind);
  const innerR = curStop.innerMm * view.pxPerMm;
  const outerR = (Number.isFinite(curStop.outerMm) ? curStop.outerMm : layout.outermostVisualMm) * view.pxPerMm;
  ctx.beginPath();
  ctx.arc(bx, by, outerR, 0, Math.PI * 2, false);
  if (innerR > 0) ctx.arc(bx, by, innerR, 0, Math.PI * 2, true);
  ctx.fillStyle =
    curStop.kind === "noop"
      ? session.hasLeftNoOp
        ? "rgba(248, 113, 113, 0.16)"
        : "rgba(148, 163, 184, 0.12)"
      : curStop.kind === "trace"
        ? "rgba(56, 189, 248, 0.18)"
        : curStop.kind === "clear"
          ? "rgba(239, 68, 68, 0.20)"
          : "rgba(45, 212, 191, 0.15)";
  ctx.fill();

  // 2. Concentric boundary circles
  for (let i = 0; i < layout.boundariesMm.length; i++) {
    const rPx = layout.boundariesMm[i] * view.pxPerMm;
    const isEdgeOfActive = i === session.currentStopIdx || i === session.currentStopIdx - 1;
    ctx.beginPath();
    ctx.arc(bx, by, rPx, 0, Math.PI * 2);
    ctx.setLineDash(isEdgeOfActive ? [] : [4, 4]);
    ctx.strokeStyle = isEdgeOfActive ? activeColor : "rgba(255, 255, 255, 0.28)";
    ctx.lineWidth = isEdgeOfActive ? 1.8 : 1.1;
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // 3. Compact radial stop labels along the right side of the rings (no floating modal box)
  ctx.font = "bold 10px ui-monospace, monospace";
  for (let i = 0; i < layout.stops.length; i++) {
    const st = layout.stops[i];
    const isSel = i === session.currentStopIdx;
    const col = stopColor(st.kind);
    const outerVis = Number.isFinite(st.outerMm) ? st.outerMm : layout.outermostVisualMm;
    const rMidMm = st.kind === "noop" ? 0 : (st.innerMm + outerVis) * 0.5;
    const lx = bx + rMidMm * view.pxPerMm;
    const ly = st.kind === "noop" ? by + 18 : by + 3;
    const tag =
      st.kind === "noop"
        ? session.hasLeftNoOp
          ? "✕"
          : "·"
        : st.kind === "trace"
          ? "TRACE"
          : st.kind === "clear"
            ? "CLEAR ALL"
            : st.versionIndex === 0
              ? "SKETCH"
              : `v${st.versionIndex}`;
    const tw = ctx.measureText(tag).width;
    ctx.fillStyle = isSel ? "rgba(12, 14, 18, 0.92)" : "rgba(12, 14, 18, 0.72)";
    ctx.fillRect(lx - tw * 0.5 - 3, ly - 9, tw + 6, 13);
    if (isSel) {
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.1;
      ctx.strokeRect(lx - tw * 0.5 - 3, ly - 9, tw + 6, 13);
    }
    ctx.fillStyle = isSel ? col : st.kind === "clear" ? "rgba(248, 113, 113, 0.88)" : "rgba(255, 255, 255, 0.72)";
    ctx.fillText(tag, lx - tw * 0.5, ly + 1);
  }

  // 4. Radial tether from Layers button center to fingertip + stabilization / 1000 ms dwell ring
  if (session.fingerMm) {
    const [fx, fy] = deskMmToScreen(view, session.fingerMm[0], session.fingerMm[1]);

    ctx.beginPath();
    ctx.moveTo(bx, by);
    ctx.lineTo(fx, fy);
    ctx.strokeStyle = activeColor;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    ctx.fillStyle = activeColor;
    ctx.beginPath();
    ctx.arc(bx, by, 3.5, 0, Math.PI * 2);
    ctx.fill();

    // Fingertip stabilization / dwell progress ring
    const r = 18;
    ctx.beginPath();
    ctx.arc(fx, fy, r, 0, Math.PI * 2);
    if (!session.isStable) {
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.55)";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      ctx.strokeStyle = "rgba(0, 0, 0, 0.52)";
      ctx.lineWidth = 4;
      ctx.stroke();

      if (session.dwellProgress > 0) {
        ctx.beginPath();
        ctx.arc(fx, fy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * session.dwellProgress);
        ctx.strokeStyle = activeColor;
        ctx.lineWidth = 4;
        ctx.stroke();
      }
    }

    // Compact live tag directly above fingertip
    let tipLabel: string;
    if (curStop.kind === "noop") {
      tipLabel = !session.hasLeftNoOp
        ? "NO-OP · SLIDE OUT"
        : session.isStable
          ? `✕ CLOSE ${Math.round(session.dwellProgress * 100)}%`
          : "✕ CLOSE · HOLD STILL";
    } else if (curStop.kind === "trace") {
      const tv = session.traceTargetIndex ?? 0;
      tipLabel = session.isStable
        ? `◎ TRACE v${tv} ${Math.round(session.dwellProgress * 100)}%`
        : `◎ TRACE v${tv} · HOLD STILL`;
    } else if (curStop.kind === "clear") {
      tipLabel = session.isStable
        ? `✕ CLEAR ALL ${Math.round(session.dwellProgress * 100)}%`
        : "✕ CLEAR ALL · HOLD STILL";
    } else {
      const entry = versions[curStop.versionIndex] ?? versions[0];
      tipLabel = session.isStable
        ? `v${entry.index} ${entry.label} ${Math.round(session.dwellProgress * 100)}%`
        : `v${entry.index} ${entry.label} · HOLD STILL`;
    }

    ctx.font = "bold 11px ui-monospace, monospace";
    const lw = ctx.measureText(tipLabel).width;
    ctx.fillStyle = "rgba(12, 14, 18, 0.90)";
    ctx.fillRect(fx - lw * 0.5 - 5, fy - r - 20, lw + 10, 16);
    ctx.strokeStyle = activeColor;
    ctx.lineWidth = 1.2;
    ctx.strokeRect(fx - lw * 0.5 - 5, fy - r - 20, lw + 10, 16);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(tipLabel, fx - lw * 0.5, fy - r - 8);
  }

  ctx.restore();
}

/**
 * Render cohesive technical HUD feedback directly onto a card's drawable area while
 * Gemini Pixel Art rendering (amber synthesis scanline + pixel-grid wake) or
 * Fal.ai SAM 3.1 segmentation (cyan radar lock rings + target hairlines) is running.
 */
function drawCardProcessingOverlay(
  marker: Marker,
  fx: CardProcessingFx,
  view: DeskPlaneView,
  now: number,
): void {
  const pose = cardCanvasDeskTransform(view, marker.H);
  if (!pose) return;
  const [cx, cy] = deskMmToScreen(view, pose.x, pose.y);
  const wPx = pose.widthMm * view.pxPerMm;
  const hPx = pose.heightMm * view.pxPerMm;
  const halfW = wPx * 0.5;
  const halfH = hPx * 0.5;
  const isSeg = fx.kind === "segment";
  const accent = isSeg ? "#38bdf8" : "#f59e0b";
  const accentBright = isSeg ? "#bae6fd" : "#fde68a";
  const elapsedSec = ((now - fx.startedAtMs) / 1000).toFixed(1);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(pose.rotation);

  // 1. Clipped interior animation strictly inside CARD_CANVAS
  ctx.save();
  ctx.beginPath();
  ctx.rect(-halfW, -halfH, wPx, hPx);
  ctx.clip();

  // Subtle translucent dark plate scrim
  ctx.fillStyle = isSeg ? "rgba(8, 16, 26, 0.30)" : "rgba(18, 14, 8, 0.28)";
  ctx.fillRect(-halfW, -halfH, wPx, hPx);

  if (isSeg) {
    // SAM 3.1 Segmentation FX: expanding concentric radar rings + dashed targeting hairlines at locked UV
    const tx = ((fx.pointUv?.[0] ?? 0.5) - 0.5) * wPx;
    const ty = ((fx.pointUv?.[1] ?? 0.5) - 0.5) * hPx;
    const maxR = Math.hypot(wPx, hPx) * 0.65;

    // Dashed targeting hairlines intersecting at target point
    ctx.strokeStyle = "rgba(56, 189, 248, 0.34)";
    ctx.lineWidth = 1.1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(-halfW, ty);
    ctx.lineTo(halfW, ty);
    ctx.moveTo(tx, -halfH);
    ctx.lineTo(tx, halfH);
    ctx.stroke();
    ctx.setLineDash([]);

    // 2 staggered expanding sonar/radar rings radiating from the target point
    for (let k = 0; k < 2; k++) {
      const phase = ((now - fx.startedAtMs) / 1400 + k * 0.5) % 1;
      const r = 8 + phase * maxR;
      const alpha = (1 - phase) * 0.72;
      ctx.beginPath();
      ctx.arc(tx, ty, r, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(56, 189, 248, ${alpha.toFixed(3)})`;
      ctx.lineWidth = 2.0 * (1 - phase * 0.45);
      ctx.stroke();
    }

    // Crisp pulsing reticle crosshair on the locked target point
    const pulseR = 11 + Math.sin(now * 0.008) * 1.8;
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 1.9;
    ctx.beginPath();
    ctx.arc(tx, ty, pulseR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "#e0f2fe";
    ctx.beginPath();
    ctx.arc(tx, ty, 2.8, 0, Math.PI * 2);
    ctx.fill();
  } else {
    // Gemini Render FX: oscillating horizontal synthesis scanline + subtle pixel-grid shimmer wake
    const phase = (1 - Math.cos(((now - fx.startedAtMs) / 2100) * Math.PI * 2)) * 0.5;
    const scanY = -halfH + phase * hPx;
    const bandH = Math.max(22, hPx * 0.24);

    // Subtle pixel-grid lattice inside the scanline's wake
    const step = Math.max(9, Math.round(Math.min(wPx, hPx) / 12));
    for (let gy = -halfH + step * 0.5; gy < halfH; gy += step) {
      const dist = Math.abs(gy - scanY);
      if (dist > bandH) continue;
      const falloff = 1 - dist / bandH;
      for (let gx = -halfW + step * 0.5; gx < halfW; gx += step) {
        const twinkle = 0.5 + 0.5 * Math.sin(now * 0.011 + gx * 0.17 + gy * 0.23);
        const a = falloff * (0.14 + twinkle * 0.34);
        ctx.fillStyle = `rgba(251, 191, 36, ${a.toFixed(3)})`;
        ctx.fillRect(gx - 1.5, gy - 1.5, 3, 3);
      }
    }

    // Soft amber scan glow band
    const grad = ctx.createLinearGradient(0, scanY - bandH * 0.65, 0, scanY + bandH * 0.65);
    grad.addColorStop(0, "rgba(245, 158, 11, 0)");
    grad.addColorStop(0.5, "rgba(245, 158, 11, 0.24)");
    grad.addColorStop(1, "rgba(245, 158, 11, 0)");
    ctx.fillStyle = grad;
    ctx.fillRect(-halfW, scanY - bandH * 0.65, wPx, bandH * 1.3);

    // Crisp leading synthesis beam line
    ctx.strokeStyle = "#fde68a";
    ctx.lineWidth = 2.0;
    ctx.beginPath();
    ctx.moveTo(-halfW, scanY);
    ctx.lineTo(halfW, scanY);
    ctx.stroke();
  }
  ctx.restore();

  // 2. Animated dashed frame + crisp corner brackets around CARD_CANVAS (matching Scan HUD language)
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.8;
  ctx.setLineDash([7, 5]);
  ctx.lineDashOffset = -((now * 0.038) % 12);
  ctx.strokeRect(-halfW, -halfH, wPx, hPx);
  ctx.setLineDash([]);

  const arm = Math.min(13, wPx * 0.22, hPx * 0.22);
  ctx.lineWidth = 2.8;
  ctx.strokeStyle = accentBright;
  ctx.beginPath();
  ctx.moveTo(-halfW, -halfH + arm); ctx.lineTo(-halfW, -halfH); ctx.lineTo(-halfW + arm, -halfH);
  ctx.moveTo(halfW - arm, -halfH); ctx.lineTo(halfW, -halfH); ctx.lineTo(halfW, -halfH + arm);
  ctx.moveTo(halfW, halfH - arm); ctx.lineTo(halfW, halfH); ctx.lineTo(halfW - arm, halfH);
  ctx.moveTo(-halfW + arm, halfH); ctx.lineTo(-halfW, halfH); ctx.lineTo(-halfW, halfH - arm);
  ctx.stroke();
  ctx.restore();

  // 3. Upright dark monospace status badge centered on the card (always screen-upright for crisp legibility)
  ctx.save();
  const title = `${isSeg ? "SEGMENTING" : "RENDERING"} · ${elapsedSec}s`;
  const rawPrompt = fx.prompt.trim();
  const sub = rawPrompt ? `"${rawPrompt.length > 22 ? `${rawPrompt.slice(0, 21)}…` : rawPrompt}"` : "";

  ctx.font = "bold 11px ui-monospace, monospace";
  const titleW = ctx.measureText(title).width;
  ctx.font = "500 10px ui-monospace, monospace";
  const subW = sub ? ctx.measureText(sub).width : 0;

  const spinR = 5.5;
  const padX = 10;
  const boxW = Math.max(titleW + spinR * 2 + 10, subW) + padX * 2;
  const boxH = sub ? 34 : 22;
  const bx = cx - boxW * 0.5;
  const by = cy - boxH * 0.5;

  ctx.fillStyle = "rgba(12, 14, 18, 0.90)";
  ctx.fillRect(bx, by, boxW, boxH);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.4;
  ctx.strokeRect(bx, by, boxW, boxH);

  // Minimal spinning arc next to label
  const spinX = bx + padX + spinR;
  const spinY = by + (sub ? 11.5 : boxH * 0.5);
  const spinA = (now * 0.0055) % (Math.PI * 2);
  ctx.beginPath();
  ctx.arc(spinX, spinY, spinR, 0, Math.PI * 2);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(spinX, spinY, spinR, spinA, spinA + Math.PI * 1.25);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.8;
  ctx.stroke();

  ctx.font = "bold 11px ui-monospace, monospace";
  ctx.fillStyle = accentBright;
  ctx.fillText(title, spinX + spinR + 7, spinY + 3.5);

  if (sub) {
    ctx.font = "500 10px ui-monospace, monospace";
    ctx.fillStyle = "rgba(255, 255, 255, 0.84)";
    ctx.fillText(sub, cx - subW * 0.5, by + 27);
  }
  ctx.restore();
}

/** Brief 600 ms arrival border pulse when a Gemini Render or SAM 3.1 Segmentation completes. */
function drawCardCompletionFlash(
  marker: Marker,
  flash: { kind: "render" | "segment"; atMs: number },
  view: DeskPlaneView,
  now: number,
): boolean {
  const dur = 600;
  const t = (now - flash.atMs) / dur;
  if (t >= 1) return false;
  if (t < 0) return true;

  const pose = cardCanvasDeskTransform(view, marker.H);
  if (!pose) return true;
  const [cx, cy] = deskMmToScreen(view, pose.x, pose.y);
  const expand = t * 10;
  const wPx = pose.widthMm * view.pxPerMm + expand * 2;
  const hPx = pose.heightMm * view.pxPerMm + expand * 2;
  const alpha = Math.pow(1 - t, 1.5);
  const rgb = flash.kind === "segment" ? "56, 189, 248" : "52, 211, 153";

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(pose.rotation);
  ctx.fillStyle = `rgba(${rgb}, ${(alpha * 0.22).toFixed(3)})`;
  ctx.fillRect(-wPx * 0.5, -hPx * 0.5, wPx, hPx);
  ctx.strokeStyle = `rgba(${rgb}, ${(alpha * 0.95).toFixed(3)})`;
  ctx.lineWidth = 2.6;
  ctx.strokeRect(-wPx * 0.5, -hPx * 0.5, wPx, hPx);
  ctx.restore();
  return true;
}

function drawTopDownOverlay(
  grab: GrabResult,
  handRes: HandFrameResult,
  cam: ResolvedCamera,
  view: DeskPlaneView,
  active: readonly HoverState[],
  now: number,
): void {
  prepareHiDpiOverlay(view.canvasW, view.canvasH);

  // Sort detected cards in ascending z-order so the card most recently touched inside its marker frame draws on top.
  const sortedMarkers = sortMarkersByZOrder(grab.markers);

  // 1. Stamped printed ink instances (borderless, individual transformable instances above video feed)
  for (const inst of printedInstances) {
    drawInkInstance(view, inst);
  }

  // 2. Live ink or active/previewed layer content moving in realtime with each detected card (respecting z-order & card scale)
  for (const marker of sortedMarkers) {
    if (isProgrammableCardId(marker.id)) continue;
    if (captureSession?.markerId === marker.id) continue;
    const cardScale = getCardScale(marker.id);
    const captured = getDisplayedCardContent(marker.id);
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

  // 3. Card UI overlays (buttons, dwell rings, swatch ring) in matching z-order
  const hoverMap = new Map<string, HoverState>();
  for (const h of active) hoverMap.set(`${h.markerId}:${h.button}`, h);

  for (const marker of sortedMarkers) {
    drawCardUiTopDown(marker, view, hoverMap, inkTracker.get(marker.id), now);
    const fx = cardProcessingFx.get(marker.id);
    if (fx) {
      drawCardProcessingOverlay(marker, fx, view, now);
    }
    const flash = cardCompletionFlash.get(marker.id);
    if (flash && !drawCardCompletionFlash(marker, flash, view, now)) {
      cardCompletionFlash.delete(marker.id);
    }
  }

  // 4. Active HUD overlays (Scan bbox, Scale HUD, Voice Render HUD, Version Selector HUD) & projected hands
  if (captureSession) {
    const capMarker = grab.markers.find((m) => m.id === captureSession!.markerId);
    drawCaptureScanOverlay(captureSession, capMarker, now);
  }
  if (scaleSession) {
    const scaleMarker = grab.markers.find((m) => m.id === scaleSession!.markerId);
    drawScaleHudOverlay(scaleSession, scaleMarker, view);
  }
  if (voiceRenderSession) {
    const vrMarker = grab.markers.find((m) => m.id === voiceRenderSession!.markerId);
    drawVoiceHudOverlay(voiceRenderSession, vrMarker, view, now);
  }
  if (versionSession) {
    drawVersionRadialOverlay(versionSession, view);
  }

  // 5. Programmable Card (IDs 32–36) 20 RPM vinyl player: renders in the card's drawable area when present,
  //    or smoothly animates to the top-right corner dock while playing when the card leaves the screen.
  let vinylPose: VinylCardPose | null = null;
  for (let i = sortedMarkers.length - 1; i >= 0; i--) {
    const m = sortedMarkers[i];
    if (!isProgrammableCardId(m.id)) continue;
    const pose = cardCanvasDeskTransform(view, m.H);
    if (!pose) continue;
    const [sx, sy] = deskMmToScreen(view, pose.x, pose.y);
    const radius = Math.min(pose.widthMm, pose.heightMm) * view.pxPerMm * 0.44;
    vinylPose = { x: sx, y: sy, radius, rotation: pose.rotation };
    break;
  }
  vinylPlayer.updateAndDraw(ctx, view.canvasW, view.canvasH, vinylPose, now);

  drawHandsTopDown(handRes.hands, cam, view);
}

initFilterUi();
initApiKeyUi();
void refreshCameras();
