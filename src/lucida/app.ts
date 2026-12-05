/*
 * Lucida: a camera-lucida for marker paper. Tracks one sheet and shows, perspective-corrected and bottom to top: the
 * uploaded reference image and the camera's view of the paper, each with its own opacity. The view turns with the sheet
 * (both layers together), and the reference image can be panned / resized / rotated on the paper with handles.
 */
import { FrameGrabber, listCameras, loadTracker, openCamera } from "../cv/browser.ts";
import defaultIntrinsics from "../cv/intrinsics.json";
import type { Marker, MarkerTracker } from "../cv/tracker.ts";
import { PaperRenderer } from "./renderer.ts";
import { cellToImage, fitPlacement, ImageHandles, PaperView } from "./view.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const cameraSel = $<HTMLSelectElement>("camera");
const resSel = $<HTMLSelectElement>("resolution");
const fileIn = $<HTMLInputElement>("image");
const clearBtn = $<HTMLButtonElement>("clear");
const resetBtn = $<HTMLButtonElement>("reset");
const paperOpacityIn = $<HTMLInputElement>("paperOpacity");
const imageOpacityIn = $<HTMLInputElement>("imageOpacity");
const uprightBtn = $<HTMLButtonElement>("upright");
const toggleBtn = $<HTMLButtonElement>("toggle");
const errorEl = $("error");
const statusEl = $("status");
const stage = $("stage");
const canvas = $<HTMLCanvasElement>("view");
const handlesSvg = document.getElementById("handles") as unknown as SVGSVGElement;
const video = $<HTMLVideoElement>("video");

const renderer = new PaperRenderer(canvas);
const view = new PaperView();
const OFFSET_KEY = "lucida.viewOffset";
if (localStorage.getItem(OFFSET_KEY) !== null) view.offset = +localStorage.getItem(OFFSET_KEY)!;
uprightBtn.addEventListener("click", () => {
  view.setUpright();
  localStorage.setItem(OFFSET_KEY, String(view.offset));
  composite();
});
const handles = new ImageHandles(handlesSvg, view, () => composite());
let imageSize: [number, number] | null = null;
let tracker: MarkerTracker | undefined;
let grabber: FrameGrabber | undefined;
let stream: MediaStream | undefined;
let running = false;

/* ---------- paper selection ---------- */

/** Id of the sheet being shown; kept while it stays visible so a second sheet in view doesn't steal focus. */
let currentId = -1;

function pickMarker(markers: Marker[]): Marker | undefined {
  return markers.find((m) => m.id === currentId) ?? markers.reduce<Marker | undefined>((a, m) => (!a || m.matches > a.matches ? m : a), undefined);
}

function composite() {
  const p = handles.placement;
  renderer.composite({
    imageOpacity: +imageOpacityIn.value,
    paperOpacity: +paperOpacityIn.value,
    screenToCell: view.screenToCell(),
    cellToImage: p ? cellToImage(p) : [1, 0, 0, 0, 1, 0, 0, 0, 1],
  });
  handles.update();
}

new ResizeObserver(() => {
  view.dpr = devicePixelRatio || 1;
  view.width = Math.max(1, stage.clientWidth);
  view.height = Math.max(1, stage.clientHeight);
  canvas.width = Math.round(view.width * view.dpr);
  canvas.height = Math.round(view.height * view.dpr);
  composite();
}).observe(stage);
for (const el of [paperOpacityIn, imageOpacityIn]) el.addEventListener("input", composite);

/* ---------- image ---------- */

async function loadImage(file: File | undefined) {
  if (!file) return;
  errorEl.textContent = "";
  try {
    const bmp = await createImageBitmap(file, { premultiplyAlpha: "none", imageOrientation: "from-image" });
    renderer.setImage(bmp);
    imageSize = [bmp.width, bmp.height];
    handles.placement = fitPlacement(bmp.width, bmp.height);
    clearBtn.disabled = resetBtn.disabled = false;
  } catch (e) {
    errorEl.textContent = `Could not load image: ${(e as Error).message ?? e}`;
  }
  composite();
}
fileIn.addEventListener("change", () => void loadImage(fileIn.files?.[0]));
clearBtn.addEventListener("click", () => {
  renderer.setImage(null);
  imageSize = null;
  handles.placement = null;
  fileIn.value = "";
  clearBtn.disabled = resetBtn.disabled = true;
  composite();
});
resetBtn.addEventListener("click", () => {
  if (imageSize) handles.placement = fitPlacement(...imageSize);
  composite();
});
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  const f = [...(e.dataTransfer?.files ?? [])].find((f) => f.type.startsWith("image/"));
  void loadImage(f);
});

/* ---------- focus ---------- */

const focusCtl = $("focusCtl");
const focusModeSel = $<HTMLSelectElement>("focusMode");
const focusIn = $<HTMLInputElement>("focusDistance");

/* Image Capture extensions of MediaTrackCapabilities / MediaTrackSettings (not in TS's DOM lib). */
type FocusCaps = { focusMode?: string[]; focusDistance?: { min: number; max: number; step: number } };
type FocusSettings = { focusMode?: string; focusDistance?: number };
let autoFocusMode = "continuous";

/** Enable the focus controls for what the active camera supports (focusMode / focusDistance constraints, Chromium-based browsers). */
function setupFocus(track: MediaStreamTrack | undefined) {
  const caps = (track?.getCapabilities?.() ?? {}) as FocusCaps;
  const settings = (track?.getSettings() ?? {}) as FocusSettings;
  const modes = caps.focusMode ?? [];
  const dist = caps.focusDistance;
  const supported = !!track && modes.includes("manual") && !!dist && dist.max > dist.min;
  autoFocusMode = ["continuous", "single-shot"].find((m) => modes.includes(m)) ?? "continuous";
  focusModeSel.disabled = !supported;
  focusCtl.title = !track
    ? "Start the camera to see whether it supports focus control"
    : supported
      ? ""
      : "This camera / browser does not support manual focus";
  if (supported) {
    focusIn.min = String(dist.min);
    focusIn.max = String(dist.max);
    focusIn.step = String(dist.step || (dist.max - dist.min) / 100);
    if (settings.focusDistance !== undefined) focusIn.value = String(settings.focusDistance);
    focusModeSel.value = settings.focusMode === "manual" ? "manual" : "auto";
  } else {
    focusModeSel.value = "auto";
  }
  focusIn.disabled = !supported || focusModeSel.value !== "manual";
}

async function applyFocus() {
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  const manual = focusModeSel.value === "manual";
  focusIn.disabled = !manual;
  const c: FocusSettings = manual ? { focusMode: "manual", focusDistance: +focusIn.value } : { focusMode: autoFocusMode };
  try {
    await track.applyConstraints({ advanced: [c as MediaTrackConstraintSet] });
    errorEl.textContent = "";
  } catch (e) {
    errorEl.textContent = `Focus: ${(e as Error).message ?? e}`;
  }
}
focusModeSel.addEventListener("change", () => void applyFocus());
focusIn.addEventListener("input", () => void applyFocus());

/* ---------- camera ---------- */

async function refreshCameras() {
  const prev = cameraSel.value;
  const cams = await listCameras();
  cameraSel.replaceChildren(...cams.map((c, i) => new Option(c.label || `Camera ${i + 1}`, c.deviceId)));
  if (cams.some((c) => c.deviceId === prev)) cameraSel.value = prev;
}

/* ---------- recording ---------- */

/** Raw camera footage of the current session (Start -> Stop), downloaded when the session ends. */
let recorder: MediaRecorder | undefined;
const RECORD_TYPES = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"];

function startRecording(s: MediaStream) {
  if (typeof MediaRecorder === "undefined") {
    errorEl.textContent = "Recording is not supported in this browser";
    return;
  }
  const mimeType = RECORD_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
  const chunks: Blob[] = [];
  const started = new Date();
  const rec = new MediaRecorder(s, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 12_000_000 });
  rec.addEventListener("dataavailable", (e) => e.data.size && chunks.push(e.data));
  rec.addEventListener("stop", () => {
    if (!chunks.length) return;
    const type = rec.mimeType || chunks[0].type || "video/webm";
    const url = URL.createObjectURL(new Blob(chunks, { type }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `lucida-${started.toISOString().replace(/[:.]/g, "-")}.${type.includes("mp4") ? "mp4" : "webm"}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  });
  rec.start(1000); // 1 s chunks, so little is lost if the tab dies
  recorder = rec;
}

/** Ends the recording; its "stop" handler downloads the file. Must run before the camera tracks are stopped. */
function stopRecording() {
  if (recorder?.state !== "inactive") recorder?.stop();
  recorder = undefined;
}

async function start() {
  errorEl.textContent = "";
  try {
    tracker ??= await loadTracker();
    const { width, height, fx, fy, cx, cy, k1, k2, p1, p2 } = defaultIntrinsics;
    tracker.setOptions({ camera: { width, height, fx, fy, cx, cy, k1, k2, p1, p2 }, minKnownBits: 14 });
    const [w, h] = resSel.value.split("x").map(Number);
    stream = await openCamera(cameraSel.value || undefined, w, h);
    await refreshCameras(); // labels are available now
    const active = stream.getVideoTracks()[0].getSettings().deviceId;
    if (active) cameraSel.value = active;
    const keep = focusModeSel.value === "manual" ? { distance: focusIn.value } : null; // survive a camera / resolution switch
    setupFocus(stream.getVideoTracks()[0]);
    if (keep && !focusModeSel.disabled) {
      focusModeSel.value = "manual";
      focusIn.value = keep.distance;
      await applyFocus();
    }
    video.srcObject = stream;
    await video.play();
    startRecording(stream);
    grabber = new FrameGrabber(tracker, video);
    tracker.reset();
    running = true;
    toggleBtn.textContent = "Stop";
    loop();
  } catch (e) {
    errorEl.textContent = String((e as Error).message ?? e);
    stop();
  }
}

function stop() {
  running = false;
  stopRecording();
  stream?.getTracks().forEach((t) => t.stop());
  stream = undefined;
  video.srcObject = null;
  focusModeSel.disabled = focusIn.disabled = true;
  toggleBtn.textContent = "Start";
  statusEl.textContent = "stopped";
  view.tracking = false;
  renderer.clearPaper();
  composite();
}
toggleBtn.addEventListener("click", () => (running ? stop() : start()));
for (const el of [cameraSel, resSel]) {
  el.addEventListener("change", () => {
    if (!running) return;
    stop();
    void start();
  });
}
navigator.mediaDevices?.addEventListener("devicechange", () => void refreshCameras());

/* ---------- loop ---------- */

let busy = false;

function schedule() {
  if ("requestVideoFrameCallback" in video) video.requestVideoFrameCallback(() => loop());
  else requestAnimationFrame(() => loop());
}

async function loop() {
  if (!running || !grabber) return;
  if (!busy) {
    busy = true;
    try {
      const r = await grabber.grab();
      if (r && tracker) {
        const m = pickMarker(r.markers);
        if (m) {
          currentId = m.id;
          renderer.warp({ video, frameW: r.width, frameH: r.height, H: m.H, cam: tracker.resolvedCamera(r.width, r.height) });
          view.follow(m.H);
          view.tracking = true;
          composite();
        } else if (view.tracking) {
          view.tracking = false;
          renderer.clearPaper();
          composite();
        }
        const others = r.markers.length > 1 ? ` (${r.markers.length - 1} other sheet(s) ignored)` : "";
        const rec = recorder ? "● REC | " : "";
        statusEl.textContent = rec + (m ? `sheet ${m.id}${others} | tracker ${r.processMs.toFixed(1)} ms` : "looking for a sheet…");
      }
    } catch (e) {
      errorEl.textContent = String((e as Error).message ?? e);
    } finally {
      busy = false;
    }
  }
  schedule();
}

composite();
void refreshCameras();
