/*
 * Offline evaluation of the WASM tracker on dataset/ (expects ids 1..4 on every photo / most video frames).
 *   node scripts/cv-test.ts [--out dir] [--photos-only | --video-only] [--frames N]
 * Photos are processed independently (fresh tracks); the video is processed as a sequence (tracking on).
 */
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { MarkerTracker, type Marker } from "../src/cv/tracker.ts";
import { Canvas, decodeFrames, writePng } from "./cv-io.ts";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const outDir = opt("--out");
const maxVideoFrames = opt("--frames") ? +opt("--frames")! : Infinity;
if (outDir) mkdirSync(outDir, { recursive: true });
const EXPECTED = [1, 2, 3, 4];
const root = new URL("..", import.meta.url).pathname;

const wasm = readFileSync(join(root, "src/cv/wasm/tracker.wasm"));

/* ---------- table cross-check against the printer's encoder (test only; src/cv never imports it) ---------- */
{
  const { markerGrid, perimeterBits } = await import("../src/printer/marker.ts");
  const { instance } = await WebAssembly.instantiate(wasm, {});
  const x = instance.exports as any;
  x.init();
  const dv = new DataView(x.memory.buffer);
  let bad = 0;
  for (const id of [0, 1, 2, 3, 4, 127, 1024, 4095]) {
    const p = perimeterBits(id);
    let lo = 0, hi = 0;
    for (let j = 0; j < 32; j++) lo |= p[2 * j + 1] << j;
    for (let j = 32; j < 48; j++) hi |= p[2 * j + 1] << (j - 32);
    if ((dv.getUint32(x.OFF_IDLO.value + 4 * id, true) | 0) !== lo || (dv.getUint32(x.OFF_IDHI.value + 4 * id, true) | 0) !== hi) bad++;
    const n = x.build_junctions(id, 0x13000);
    const g = markerGrid(id);
    const got = new Map<string, number>();
    for (let i = 0; i < n; i++) got.set(`${dv.getFloat32(0x13000 + 20 * i, true)},${dv.getFloat32(0x13000 + 20 * i + 4, true)}`, dv.getInt32(0x13000 + 20 * i + 16, true));
    let ref = 0;
    for (let y = 1; y < 32; y++) for (let xx = 1; xx < 24; xx++) {
      if (!(xx === 1 || xx === 23 || y === 1 || y === 31)) continue;
      const a = g[y - 1][xx - 1], b = g[y - 1][xx], c = g[y][xx - 1], d = g[y][xx];
      if (a === d && b === c && a !== b) {
        ref++;
        if (got.get(`${xx},${y}`) !== (a === 1 ? -1 : 1)) bad++;
      }
    }
    if (ref !== n) bad++;
  }
  console.log(bad ? `TABLE CHECK FAILED (${bad})` : "tables OK (id codes + junction polarity match the printer)");
}
const tracker = await MarkerTracker.create(wasm, {
  debug: !!outDir,
  ...(opt("--ids") ? { idCount: +opt("--ids")! } : {}),
  ...(opt("--ridge") ? { hypRidge: +opt("--ridge")! } : {}),
  ...(opt("--known") ? { minKnownBits: +opt("--known")! } : {}),
  ...(opt("--thresh") ? { threshold: +opt("--thresh")! } : {}),
  ...(opt("--ring") ? { ringRadius: +opt("--ring")! } : {}),
  ...(opt("--asym") ? { maxAsym: +opt("--asym")! } : {}),
});

/* ---------- tiny overlay helpers ---------- */
const FONT: Record<string, string> = {
  "0": "111101101101111", "1": "010110010010111", "2": "111001111100111", "3": "111001111001111", "4": "101101111001001",
  "5": "111100111001111", "6": "111100111101111", "7": "111001001001001", "8": "111101111101111", "9": "111101111001111",
};
function text(c: Canvas, s: string, x: number, y: number, col: [number, number, number], sc = 3) {
  for (const ch of s) {
    const g = FONT[ch];
    for (let i = 0; i < 15; i++) if (g[i] === "1") for (let a = 0; a < sc; a++) for (let b = 0; b < sc; b++) c.px(x + (i % 3) * sc + a, y + Math.floor(i / 3) * sc + b, col);
    x += 4 * sc;
  }
}
const COL: [number, number, number][] = [[255, 0, 0], [0, 200, 0], [0, 120, 255], [255, 140, 0], [200, 0, 200]];
function overlay(rgba: Uint8Array, w: number, h: number, markers: Marker[], path: string) {
  const c = new Canvas(rgba, w, h);
  const sad = tracker.debugSaddles();
  for (let i = 0; i < sad.length; i += 2) c.dot(sad[i], sad[i + 1], 1, [255, 255, 0]);
  for (const f of tracker.debugFragments()) for (let i = 2; i < f.length; i += 2) c.line(f[i - 2], f[i - 1], f[i], f[i + 1], [0, 255, 255]);
  const { fx, cx, cy } = cam(w, h);
  for (const m of markers) {
    const col = COL[m.id % COL.length];
    for (let k = 0; k < 4; k++) {
      const a = (k + 1) % 4;
      for (let d = -1; d <= 1; d++) c.line(m.corners[2 * k] + d, m.corners[2 * k + 1], m.corners[2 * a] + d, m.corners[2 * a + 1], col);
    }
    const mx = (m.corners[0] + m.corners[4]) / 2, my = (m.corners[1] + m.corners[5]) / 2;
    text(c, String(m.id), mx - 6, my - 8, col, 4);
    // pose axes (60 mm) from the sheet centre
    const proj = (p: number[]) => {
      const X = m.R[0] * p[0] + m.R[1] * p[1] + m.R[2] * p[2] + m.t[0];
      const Y = m.R[3] * p[0] + m.R[4] * p[1] + m.R[5] * p[2] + m.t[1];
      const Z = m.R[6] * p[0] + m.R[7] * p[1] + m.R[8] * p[2] + m.t[2];
      return [cx + (fx * X) / Z, cy + (fx * Y) / Z];
    };
    const o = proj([0, 0, 0]);
    for (const [ax, ac] of [[[60, 0, 0], [255, 0, 0]], [[0, 60, 0], [0, 255, 0]], [[0, 0, -60], [60, 60, 255]]] as const) {
      const e = proj([...ax]);
      c.line(o[0], o[1], e[0], e[1], ac as [number, number, number]);
    }
  }
  writePng(path, c.data, w, h);
}
const cam = (w: number, h: number) => ({ fx: w / 2 / Math.tan((tracker.options.hfov * Math.PI) / 360), cx: w / 2, cy: h / 2 });

/** Pose self-consistency: R orthonormal, det +1, and K(R p + t) reproduces the homography-projected corners. */
function poseError(m: Marker, w: number, h: number) {
  const R = m.R;
  let ortho = 0;
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    let s = 0;
    for (let k = 0; k < 3; k++) s += R[k * 3 + i] * R[k * 3 + j];
    ortho = Math.max(ortho, Math.abs(s - (i === j ? 1 : 0)));
  }
  const det = R[0] * (R[4] * R[8] - R[5] * R[7]) - R[1] * (R[3] * R[8] - R[5] * R[6]) + R[2] * (R[3] * R[7] - R[4] * R[6]);
  const { fx, cx, cy } = cam(w, h);
  const c = tracker.options.cellMm;
  let rep = 0;
  [[0, 0], [24, 0], [24, 32], [0, 32]].forEach(([x, y], k) => {
    const p = [(x - 12) * c, (y - 16) * c, 0];
    const X = R[0] * p[0] + R[1] * p[1] + m.t[0], Y = R[3] * p[0] + R[4] * p[1] + m.t[1], Z = R[6] * p[0] + R[7] * p[1] + R[8] * 0 + m.t[2];
    rep = Math.max(rep, Math.hypot(cx + (fx * X) / Z - m.corners[2 * k], cy + (fx * Y) / Z - m.corners[2 * k + 1]));
  });
  return { ortho, det, rep };
}

const label = (m: Marker) => `${m.id}(${m.matches},e${m.bitErrors}/${m.knownBits})`;
let poseWorst = { ortho: 0, detErr: 0, rep: 0 };
let poseInvalid = 0, poseTotal = 0;
const trackPose = (m: Marker, w: number, h: number) => {
  poseTotal++;
  if (m.R[0] === 0 && m.R[4] === 0 && m.R[8] === 0) {
    poseInvalid++;
    return;
  }
  const e = poseError(m, w, h);
  poseWorst = { ortho: Math.max(poseWorst.ortho, e.ortho), detErr: Math.max(poseWorst.detErr, Math.abs(e.det - 1)), rep: Math.max(poseWorst.rep, e.rep) };
};

/* ---------- photos ---------- */
if (!flag("--video-only")) {
  const dir = join(root, opt("--dir") ?? "dataset/v2/photos");
  let found = 0, total = 0, unexpected = 0, ms = 0, n = 0;
  for (const f of readdirSync(dir).filter((x) => /\.jpe?g$/i.test(x)).sort()) {
    const { w, h, frames } = decodeFrames(join(dir, f), 1);
    tracker.reset();
    tracker.rgbaView(w, h).set(frames[0]);
    const REPS = 3;
    let markers: Marker[] = [];
    let t = 0;
    for (let r = 0; r < REPS; r++) {
      tracker.reset();
      const t0 = performance.now();
      markers = tracker.processRgba(w, h);
      t += performance.now() - t0;
    }
    t /= REPS;
    const ids = markers.map((m) => m.id);
    const hit = EXPECTED.filter((id) => ids.includes(id)).length;
    const bad = ids.filter((id) => !EXPECTED.includes(id));
    found += hit; total += EXPECTED.length; unexpected += bad.length; ms += t; n++;
    for (const m of markers) trackPose(m, w, h);
    const st = tracker.stats();
    console.log(`${f.slice(4, 27)} ${w}x${h} found [${markers.map(label).join(" ")}]${bad.length ? " UNEXPECTED " + bad : ""} sad ${st.saddles} frag ${st.fragments} hyp ${st.hypotheses} | ${t.toFixed(2)} ms`);
    if (outDir) overlay(frames[0], w, h, markers, join(outDir, f.replace(/\.jpe?g$/i, ".png")));
  }
  console.log(`PHOTOS: found ${found}/${total} expected markers, ${unexpected} unexpected ids, avg ${(ms / n).toFixed(2)} ms/frame`);
}

/* ---------- video ---------- */
if (!flag("--photos-only")) {
  const dir = join(root, "dataset/videos");
  for (const f of readdirSync(dir).filter((x) => /\.(webm|mp4|mov)$/i.test(x)).sort()) {
    const { w, h, frames } = decodeFrames(join(dir, f), maxVideoFrames);
    tracker.reset();
    const cover = new Map<number, number>();
    let unexpected = 0, detects = 0;
    const times: number[] = [];
    for (let i = 0; i < frames.length; i++) {
      tracker.rgbaView(w, h).set(frames[i]);
      const t0 = performance.now();
      const markers = tracker.processRgba(w, h);
      times.push(performance.now() - t0);
      for (const m of markers) {
        cover.set(m.id, (cover.get(m.id) ?? 0) + 1);
        if (!EXPECTED.includes(m.id)) unexpected++;
        if (m.source === "detect") detects++;
        trackPose(m, w, h);
      }
      if (outDir && i % 200 === 100) overlay(frames[i], w, h, markers, join(outDir, `${basename(f, ".webm")}-${i}.png`));
    }
    times.sort((a, b) => a - b);
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    const pct = EXPECTED.map((id) => `${id}:${(((cover.get(id) ?? 0) * 100) / frames.length).toFixed(0)}%`).join(" ");
    console.log(`VIDEO ${f}: ${frames.length} frames ${w}x${h}; coverage ${pct}; unexpected detections ${unexpected}; (re)acquisitions ${detects}; avg ${avg.toFixed(2)} ms/frame, p95 ${times[Math.floor(times.length * 0.95)].toFixed(2)}, max ${times[times.length - 1].toFixed(2)}`);
  }
}
console.log(`POSE: ${poseInvalid}/${poseTotal} markers without a valid pose; worst |R^T R - I| ${poseWorst.ortho.toExponential(1)}, worst |det R - 1| ${poseWorst.detErr.toExponential(1)}, worst corner reprojection ${poseWorst.rep.toFixed(2)} px`);
