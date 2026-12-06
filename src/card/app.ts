/*
 * Paper Card CV UI: combines the WASM fiducial MarkerTracker with MediaPipe HandTracker.
 *
 * When a user's index fingertip (landmark 8) hovers over a card's Clear, Capture, or Print
 * button for > 1000 ms, a placeholder event is triggered and logged.
 */

import { FrameGrabber, type GrabResult, listCameras, loadTracker, openCamera } from "../cv/browser.ts";
import { drawHands, type HandFrameResult, HandTracker } from "../cv/hand.ts";
import defaultIntrinsics from "../cv/intrinsics.json";
import { type CameraIntrinsics, type Marker, type MarkerTracker, type ResolvedCamera, resolveCamera } from "../cv/tracker.ts";
import { ButtonHoverController, type ButtonHoverSample, type CardButtonEvent, type HoverState } from "./hover.ts";
import { CARD_BUTTONS, type CardButtonId, hitTestCardButton, invert3x3, markerCellToPixel, pixelToMarkerCell } from "./layout.ts";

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
const showHandsCb = $<HTMLInputElement>("showHands");
const toggleBtn = $<HTMLButtonElement>("toggle");
const clearLogBtn = $<HTMLButtonElement>("clearLog");
const errorEl = $("error");
const statsEl = $("stats");
const eventsEl = $("events");
const canvas = $<HTMLCanvasElement>("view");
const ctx = canvas.getContext("2d")!;
const video = $<HTMLVideoElement>("video");

let tracker: MarkerTracker | undefined;
let handTracker: HandTracker | undefined;
let grabber: FrameGrabber | undefined;
let stream: MediaStream | undefined;
let running = false;

const hover = new ButtonHoverController({ dwellMs: 1000, graceMs: 180 });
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
const win = { frames: 0, since: performance.now(), markerMs: 0, handMs: 0, fps: 0, markerAvg: 0, handAvg: 0 };
let lastStats = 0;

function schedule(): void {
  if ("requestVideoFrameCallback" in video) video.requestVideoFrameCallback(() => void loop());
  else requestAnimationFrame(() => void loop());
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

        // Hit-test every detected hand's index fingertip against every detected card's buttons.
        const samples: ButtonHoverSample[] = [];
        for (const marker of grab.markers) {
          const Hinv = invert3x3(marker.H);
          if (!Hinv) continue;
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
        for (const ev of events) {
          cardEventHandlers[ev.button](ev);
          appendEventLog(ev);
        }

        drawFrame(grab, handRes, cam, active, now);

        win.frames++;
        win.markerMs += grab.processMs;
        win.handMs += handRes.processMs;
        if (now - win.since >= 1000) {
          win.fps = (win.frames * 1000) / (now - win.since);
          win.markerAvg = win.markerMs / win.frames;
          win.handAvg = win.handMs / win.frames;
          win.frames = 0;
          win.markerMs = 0;
          win.handMs = 0;
          win.since = now;
        }
        if (now - lastStats > 200) {
          lastStats = now;
          statsEl.textContent =
            `${grab.width}×${grab.height} (${grab.mode}) | ${win.fps.toFixed(1)} fps | ` +
            `marker ${win.markerAvg.toFixed(1)} ms | hand ${win.handAvg.toFixed(1)} ms (${handTracker.delegate}) | ` +
            `cards ${grab.markers.length} | hands ${handRes.hands.length} | events ${eventCount}`;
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

function drawCardOverlay(marker: Marker, cam: ResolvedCamera, hoverMap: Map<string, HoverState>, now: number): void {
  // Marker outer perimeter
  ctx.strokeStyle = "rgba(0, 220, 120, 0.85)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(marker.corners[0], marker.corners[1]);
  for (let i = 1; i < 4; i++) ctx.lineTo(marker.corners[i * 2], marker.corners[i * 2 + 1]);
  ctx.closePath();
  ctx.stroke();

  // Compact card ID tag at top-left corner
  ctx.font = "bold 12px ui-monospace, monospace";
  ctx.fillStyle = "rgba(0, 0, 0, 0.72)";
  ctx.fillRect(marker.corners[0], marker.corners[1] - 18, 56, 16);
  ctx.fillStyle = "#fff";
  ctx.fillText(`#${marker.id}`, marker.corners[0] + 5, marker.corners[1] - 6);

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
        // Radial dwell progress ring (0 -> 100% over dwellMs)
        const r = 18;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(0, 0, 0, 0.45)";
        ctx.lineWidth = 4;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * st.progress);
        ctx.strokeStyle = st.triggered ? "#00e676" : "#00e5ff";
        ctx.lineWidth = 4;
        ctx.stroke();

        const label = st.triggered ? `${btn.label.toUpperCase()} ✓` : `${btn.label.toUpperCase()} ${Math.round(st.progress * 100)}%`;
        ctx.font = "bold 11px ui-monospace, monospace";
        const tw = ctx.measureText(label).width;
        ctx.fillStyle = "rgba(0, 0, 0, 0.78)";
        ctx.fillRect(cx - tw / 2 - 4, cy - r - 18, tw + 8, 15);
        ctx.fillStyle = st.triggered ? "#00e676" : "#fff";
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

function drawFrame(
  grab: GrabResult,
  handRes: HandFrameResult,
  cam: ResolvedCamera,
  active: readonly HoverState[],
  now: number,
): void {
  if (canvas.width !== grab.width || canvas.height !== grab.height) {
    canvas.width = grab.width;
    canvas.height = grab.height;
  }
  ctx.drawImage(video, 0, 0, grab.width, grab.height);

  const hoverMap = new Map<string, HoverState>();
  for (const h of active) hoverMap.set(`${h.markerId}:${h.button}`, h);

  for (const marker of grab.markers) {
    drawCardOverlay(marker, cam, hoverMap, now);
  }

  drawHands(ctx, handRes.hands, {
    showSkeleton: showHandsCb.checked,
    showIndexTip: true,
  });
}

void refreshCameras();
