/*
 * Dev utility: live marker tracking from a webcam. Shows FPS / latency, the detected quads, ids and 3D pose.
 * Frames go camera -> WASM memory -> tracker (see FrameGrabber); only the overlay drawing happens in JS.
 */
import { FrameGrabber, type GrabResult, listCameras, loadTracker, openCamera } from "./browser.ts";
import defaultIntrinsics from "./intrinsics.json";
import { type CameraIntrinsics, type Marker, type MarkerTracker, projectPoint } from "./tracker.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const cameraSel = $<HTMLSelectElement>("camera");
const resSel = $<HTMLSelectElement>("resolution");
const cellSel = $<HTMLSelectElement>("cell");
const idsIn = $<HTMLInputElement>("ids");
const debugCb = $<HTMLInputElement>("debug");
const intrinsicsIn = $<HTMLTextAreaElement>("intrinsics");
const toggleBtn = $<HTMLButtonElement>("toggle");
const errorEl = $("error");
const statsEl = $("stats");
const tableEl = $("markers");
const canvas = $<HTMLCanvasElement>("view");
const ctx = canvas.getContext("2d")!;
const video = $<HTMLVideoElement>("video");

let tracker: MarkerTracker | undefined;
let grabber: FrameGrabber | undefined;
let stream: MediaStream | undefined;
let running = false;

const COLORS = ["#f33", "#2c2", "#38f", "#f90", "#c3c", "#0cc"];

async function refreshCameras() {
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

function applyOptions() {
  let camera: CameraIntrinsics | undefined;
  try {
    const txt = intrinsicsIn.value.trim();
    camera = txt ? (JSON.parse(txt) as CameraIntrinsics) : undefined;
    if (camera && !(camera.fx > 0 && camera.cx > 0 && camera.cy > 0)) camera = undefined;
    intrinsicsIn.style.outline = "";
  } catch {
    intrinsicsIn.style.outline = "2px solid #b00";
  }
  tracker?.setOptions({
    camera,
    cellMm: +cellSel.value,
    idCount: Math.max(4, Math.min(4096, +idsIn.value || 128)),
    debug: debugCb.checked,
    minKnownBits: 14,
  });
}
for (const el of [cellSel, idsIn, debugCb, intrinsicsIn]) el.addEventListener("change", applyOptions);
// Default intrinsics come from src/cv/intrinsics.json (edit the file, or the box, to change them; clear the box for a rough uncalibrated pinhole).
{
  const { width, height, fx, fy, cx, cy, k1, k2, p1, p2 } = defaultIntrinsics;
  intrinsicsIn.value = JSON.stringify({ width, height, fx, fy, cx, cy, k1, k2, p1, p2 });
}

async function start() {
  errorEl.textContent = "";
  try {
    tracker ??= await loadTracker();
    applyOptions();
    const [w, h] = resSel.value.split("x").map(Number);
    stream = await openCamera(cameraSel.value || undefined, w, h);
    await refreshCameras(); // labels are available now
    const active = stream.getVideoTracks()[0].getSettings().deviceId;
    if (active) cameraSel.value = active;
    video.srcObject = stream;
    await video.play();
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
  stream?.getTracks().forEach((t) => t.stop());
  stream = undefined;
  video.srcObject = null;
  toggleBtn.textContent = "Start";
}
toggleBtn.addEventListener("click", () => (running ? stop() : start()));
// A different camera or resolution takes effect immediately while running.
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
const win = { frames: 0, since: performance.now(), proc: 0, cap: 0, fps: 0, procAvg: 0, capAvg: 0, last: 0, lastCap: 0 };
let lastTable = 0;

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
      if (r) {
        win.frames++;
        win.proc += r.processMs;
        win.cap += r.captureMs;
        win.last = r.processMs;
        win.lastCap = r.captureMs;
        const now = performance.now();
        if (now - win.since >= 1000) {
          win.fps = (win.frames * 1000) / (now - win.since);
          win.procAvg = win.proc / win.frames;
          win.capAvg = win.cap / win.frames;
          win.frames = 0;
          win.proc = 0;
          win.cap = 0;
          win.since = now;
        }
        draw(r);
        if (now - lastTable > 250) {
          lastTable = now;
          renderTable(r.markers);
          renderStats(r);
        }
      }
    } finally {
      busy = false;
    }
  }
  schedule();
}

function draw(r: GrabResult) {
  if (canvas.width !== r.width || canvas.height !== r.height) {
    canvas.width = r.width;
    canvas.height = r.height;
  }
  ctx.drawImage(video, 0, 0, r.width, r.height);
  const t = tracker!;
  if (t.options.debug) {
    ctx.fillStyle = "#ff0";
    const s = t.debugSaddles();
    for (let i = 0; i < s.length; i += 2) ctx.fillRect(s[i] - 1, s[i + 1] - 1, 3, 3);
    ctx.strokeStyle = "#0ff";
    ctx.lineWidth = 1;
    for (const f of t.debugFragments()) {
      ctx.beginPath();
      ctx.moveTo(f[0], f[1]);
      for (let i = 2; i < f.length; i += 2) ctx.lineTo(f[i], f[i + 1]);
      ctx.stroke();
    }
  }
  const cam = t.resolvedCamera(r.width, r.height);
  ctx.font = `bold ${Math.max(14, r.height / 30)}px system-ui`;
  for (const m of r.markers) {
    const col = COLORS[m.id % COLORS.length];
    ctx.strokeStyle = col;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let k = 0; k < 4; k++) (k ? ctx.lineTo : ctx.moveTo).call(ctx, m.corners[2 * k], m.corners[2 * k + 1]);
    ctx.closePath();
    ctx.stroke();
    ctx.fillStyle = col;
    ctx.fillText(String(m.id), (m.corners[0] + m.corners[4]) / 2 - 6, (m.corners[1] + m.corners[5]) / 2 + 6);
    if (m.R[8] === 0 && m.R[0] === 0) continue; // no valid pose
    const proj = (p: [number, number, number]) => projectPoint(cam, m.R, m.t, p);
    const o = proj([0, 0, 0]);
    for (const [axis, c] of [[[60, 0, 0], "#f22"], [[0, 60, 0], "#2d2"], [[0, 0, -60], "#36f"]] as const) {
      const e = proj([...axis] as [number, number, number]);
      ctx.strokeStyle = c;
      ctx.beginPath();
      ctx.moveTo(o[0], o[1]);
      ctx.lineTo(e[0], e[1]);
      ctx.stroke();
    }
  }
}

function renderStats(r: GrabResult) {
  const s = tracker!.stats();
  statsEl.textContent =
    `${win.fps.toFixed(1)} fps | tracker ${win.procAvg.toFixed(2)} ms avg (${win.last.toFixed(2)} last) | capture ${win.capAvg.toFixed(2)} ms (${r.mode}) | ` +
    `${r.width}x${r.height} | ${s.saddles} junctions, ${s.fragments} fragments, ${s.markers} markers`;
}

function renderTable(markers: Marker[]) {
  const head = "<tr><th>id</th><th>matches</th><th>rms px</th><th>bits err/known</th><th>x mm</th><th>y mm</th><th>z mm</th><th>age</th><th>src</th></tr>";
  const rows = markers
    .map((m) => {
      const ok = m.R[0] !== 0 || m.R[8] !== 0;
      const p = ok ? [m.t[0], m.t[1], m.t[2]].map((v) => v.toFixed(0)) : ["-", "-", "-"];
      return `<tr><td>${m.id}</td><td>${m.matches}</td><td>${m.rms.toFixed(2)}</td><td>${m.bitErrors}/${m.knownBits}</td><td>${p[0]}</td><td>${p[1]}</td><td>${p[2]}</td><td>${m.age}</td><td>${m.source}</td></tr>`;
    })
    .join("");
  tableEl.innerHTML = head + rows;
}

void refreshCameras();
