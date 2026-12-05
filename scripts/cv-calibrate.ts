/*
 * Camera intrinsics calibration from chessboard photos (Zhang + joint Levenberg-Marquardt bundle adjustment).
 *   node scripts/cv-calibrate.ts [--dir dataset/intrinsics] [--out src/cv/intrinsics.json]
 *                                [--cols 6 --rows 4 --square-mm 12] [--no-k2] [--overlays dir]
 * Estimates fx, fy, cx, cy, k1 and k2 (--no-k2 to fix k2 = 0) (OpenCV / Brown-Conrady, p1 = p2 = 0) and writes the json the tracker consumes.
 * Zero dependencies (ffmpeg is used by cv-io.ts for decoding only).
 */
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Canvas, decodeFrames, writePng } from "./cv-io.ts";

const args = process.argv.slice(2);
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const root = new URL("..", import.meta.url).pathname;
const dir = join(root, opt("--dir") ?? "dataset/intrinsics");
const outPath = opt("--out") ? resolve(process.cwd(), opt("--out")!) : join(root, "src/cv/intrinsics.json");
const COLS = +(opt("--cols") ?? 6);
const ROWS = +(opt("--rows") ?? 4);
const SQ = +(opt("--square-mm") ?? 12);
const FIT_K2 = !args.includes("--no-k2"); // with only a few small-board views k2 correlates with k1; pass --no-k2 then
const overlayDir = opt("--overlays");
if (overlayDir) mkdirSync(overlayDir, { recursive: true });

type Pt = [number, number];

/* ------------------------------------------------------------------ small linear algebra */
function solveLinear(A_in: number[][], b_in: number[]): number[] {
  const n = b_in.length;
  const A = A_in.map((r) => r.slice());
  const b = b_in.slice();
  for (let i = 0; i < n; i++) {
    let m = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[m][i])) m = r;
    [A[i], A[m]] = [A[m], A[i]];
    [b[i], b[m]] = [b[m], b[i]];
    const p = A[i][i];
    if (Math.abs(p) < 1e-300) throw new Error("singular system");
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

const mul3 = (a: number[], b: number[]) => {
  const o = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return o;
};

/** Normalized DLT homography (h8 = 1 least squares), world -> image. */
function homography(world: Pt[], img: Pt[]): number[] {
  const norm = (pts: Pt[]) => {
    let mx = 0, my = 0;
    for (const [x, y] of pts) { mx += x; my += y; }
    mx /= pts.length; my /= pts.length;
    let d = 0;
    for (const [x, y] of pts) d += Math.hypot(x - mx, y - my);
    const s = (Math.SQRT2 * pts.length) / Math.max(1e-9, d);
    return { p: pts.map(([x, y]): Pt => [(x - mx) * s, (y - my) * s]), s, mx, my };
  };
  const nw = norm(world), ni = norm(img);
  const A = Array.from({ length: 8 }, () => new Array<number>(8).fill(0));
  const b = new Array<number>(8).fill(0);
  for (let k = 0; k < world.length; k++) {
    const [X, Y] = nw.p[k], [u, v] = ni.p[k];
    const r1 = [X, Y, 1, 0, 0, 0, -u * X, -u * Y], r2 = [0, 0, 0, X, Y, 1, -v * X, -v * Y];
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
  return H.map((v) => v / H[8]);
}
const project = (H: number[], x: number, y: number): Pt => {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
};

/** Eigenvector of the smallest eigenvalue of a symmetric matrix (Jacobi). */
function smallestEigenvector(S: number[][]): number[] {
  const n = S.length;
  const A = S.map((r) => r.slice());
  const V: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j): number => (i === j ? 1 : 0)));
  for (let it = 0; it < 100; it++) {
    let p = 0, q = 1, mo = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (Math.abs(A[i][j]) > mo) { mo = Math.abs(A[i][j]); p = i; q = j; }
    if (mo < 1e-14) break;
    const tau = (A[q][q] - A[p][p]) / (2 * A[p][q]);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t), s = t * c;
    for (let k = 0; k < n; k++) {
      const akp = A[k][p], akq = A[k][q];
      A[k][p] = c * akp - s * akq;
      A[k][q] = s * akp + c * akq;
    }
    for (let k = 0; k < n; k++) {
      const apk = A[p][k], aqk = A[q][k];
      A[p][k] = c * apk - s * aqk;
      A[q][k] = s * apk + c * aqk;
    }
    for (let k = 0; k < n; k++) {
      const vkp = V[k][p], vkq = V[k][q];
      V[k][p] = c * vkp - s * vkq;
      V[k][q] = s * vkp + c * vkq;
    }
  }
  let m = 0;
  for (let i = 1; i < n; i++) if (A[i][i] < A[m][m]) m = i;
  return V.map((r) => r[m]);
}

/* ------------------------------------------------------------------ chessboard detector */
function detectChessboard(rgba: Uint8Array, w: number, h: number): Pt[] | null {
  const n = w * h;
  const expected = COLS * ROWS;
  let g = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) g[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  const tmp = new Float32Array(n);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      tmp[row] = g[row];
      tmp[row + w - 1] = g[row + w - 1];
      for (let x = 1; x < w - 1; x++) tmp[row + x] = 0.25 * g[row + x - 1] + 0.5 * g[row + x] + 0.25 * g[row + x + 1];
    }
    const out = new Float32Array(n);
    for (let x = 0; x < w; x++) { out[x] = tmp[x]; out[(h - 1) * w + x] = tmp[(h - 1) * w + x]; }
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) out[row + x] = 0.25 * tmp[row - w + x] + 0.5 * tmp[row + x] + 0.25 * tmp[row + w + x];
    }
    g = out;
  }
  // saddle response (ring of radius r, opposite samples agree, 90-degree pairs contrast)
  const r = Math.max(3, Math.round(Math.min(w, h) / 90));
  const d = Math.round(r * 0.7071);
  const o = [r, d * w + d, r * w, r * w - d, -r, -d * w - d, -r * w, -r * w + d];
  const resp = new Float32Array(n);
  let maxResp = 0;
  for (let y = r + 1; y < h - r - 1; y++) {
    for (let x = r + 1; x < w - r - 1; x++) {
      const i = y * w + x;
      const s0 = g[i + o[0]], s1 = g[i + o[1]], s2 = g[i + o[2]], s3 = g[i + o[3]];
      const s4 = g[i + o[4]], s5 = g[i + o[5]], s6 = g[i + o[6]], s7 = g[i + o[7]];
      const v0 = Math.abs(s0 + s4 - s2 - s6) * 0.5 - Math.abs(s0 - s4) - Math.abs(s2 - s6);
      const v1 = Math.abs(s1 + s5 - s3 - s7) * 0.5 - Math.abs(s1 - s5) - Math.abs(s3 - s7);
      const v = v0 > v1 ? v0 : v1;
      if (v > 0) { resp[i] = v; if (v > maxResp) maxResp = v; }
    }
  }
  if (maxResp < 20) return null;
  const thr = maxResp * 0.1;
  const nms = 2 * r;
  let cands: { x: number; y: number; s: number }[] = [];
  for (let y = nms; y < h - nms; y++) {
    for (let x = nms; x < w - nms; x++) {
      const v = resp[y * w + x];
      if (v < thr) continue;
      let isMax = true;
      for (let dy = -nms; dy <= nms && isMax; dy++) {
        const row = (y + dy) * w;
        for (let dx = -nms; dx <= nms; dx++) {
          const u = resp[row + x + dx];
          if (u > v || (u === v && (dy < 0 || (dy === 0 && dx < 0)))) { isMax = false; break; }
        }
      }
      if (isMax) cands.push({ x, y, s: v });
    }
  }
  if (cands.length < expected) return null;
  cands.sort((a, b) => b.s - a.s);
  cands = cands.slice(0, expected * 6);
  // gradient-based sub-pixel refinement (minimise sum w (grad . (p - q))^2)
  const win = Math.round(r * 1.5);
  const sigma2 = 2 * (win * 0.6) ** 2;
  const refined: { x: number; y: number; s: number }[] = [];
  for (const c of cands) {
    let qx = c.x, qy = c.y, ok = true;
    for (let it = 0; it < 12; it++) {
      const cx = Math.round(qx), cy = Math.round(qy);
      if (cx - win - 1 < 0 || cy - win - 1 < 0 || cx + win + 1 >= w || cy + win + 1 >= h) { ok = false; break; }
      let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0;
      for (let dy = -win; dy <= win; dy++) {
        for (let dx = -win; dx <= win; dx++) {
          const px = cx + dx, py = cy + dy, i = py * w + px;
          const gx = (g[i + 1] - g[i - 1]) * 0.5, gy = (g[i + w] - g[i - w]) * 0.5;
          const wt = Math.exp(-(dx * dx + dy * dy) / sigma2);
          const gxx = wt * gx * gx, gxy = wt * gx * gy, gyy = wt * gy * gy;
          a11 += gxx; a12 += gxy; a22 += gyy;
          b1 += gxx * px + gxy * py;
          b2 += gxy * px + gyy * py;
        }
      }
      const det = a11 * a22 - a12 * a12;
      if (det < 1e-6) { ok = false; break; }
      const nx = (a22 * b1 - a12 * b2) / det, ny = (a11 * b2 - a12 * b1) / det;
      const step = Math.hypot(nx - qx, ny - qy);
      qx = nx; qy = ny;
      if (step < 0.005) break;
    }
    if (ok && Math.hypot(qx - c.x, qy - c.y) <= r) refined.push({ x: qx, y: qy, s: c.s });
  }
  const pts: { x: number; y: number; s: number }[] = [];
  for (const c of refined) if (!pts.some((p) => Math.hypot(p.x - c.x, p.y - c.y) < r)) pts.push(c);
  if (pts.length < expected) return null;

  const nearest = (x: number, y: number, maxD: number, used: Set<number>) => {
    let best = -1, bd = maxD;
    for (let k = 0; k < pts.length; k++) {
      if (used.has(k)) continue;
      const dd = Math.hypot(pts[k].x - x, pts[k].y - y);
      if (dd < bd) { bd = dd; best = k; }
    }
    return best;
  };
  const tryGrow = (seed: number): Map<string, number> | null => {
    const S = pts[seed];
    const byDist = pts.map((p, k) => ({ k, d: Math.hypot(p.x - S.x, p.y - S.y) })).filter((e) => e.k !== seed).sort((a, b) => a.d - b.d);
    if (byDist.length < 2) return null;
    const n1 = pts[byDist[0].k];
    const e1 = [n1.x - S.x, n1.y - S.y];
    const l1 = Math.hypot(e1[0], e1[1]);
    let e2: number[] | null = null;
    for (const e of byDist.slice(1, 8)) {
      const v = [pts[e.k].x - S.x, pts[e.k].y - S.y];
      const cos = Math.abs(v[0] * e1[0] + v[1] * e1[1]) / (l1 * Math.hypot(v[0], v[1]));
      if (cos < 0.5 && e.d < l1 * 2) { e2 = v; break; }
    }
    if (!e2) return null;
    const grid = new Map<string, number>([["0,0", seed]]);
    const used = new Set<number>([seed]);
    const at = (i: number, j: number) => { const k = grid.get(`${i},${j}`); return k === undefined ? null : pts[k]; };
    const queue: [number, number][] = [[0, 0]];
    while (queue.length) {
      const [i, j] = queue.shift()!;
      const P = at(i, j)!;
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        if (grid.has(`${i + di},${j + dj}`)) continue;
        let step: number[] | null = null;
        const opp = at(i - di, j - dj);
        if (opp) step = [P.x - opp.x, P.y - opp.y];
        else {
          for (const [si, sj] of di !== 0 ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]]) {
            const a = at(i + si, j + sj), b = at(i + si + di, j + sj + dj);
            if (a && b) { step = [b.x - a.x, b.y - a.y]; break; }
          }
        }
        step ??= di !== 0 ? [e1[0] * di, e1[1] * di] : [e2[0] * dj, e2[1] * dj];
        const len = Math.hypot(step[0], step[1]);
        const k = nearest(P.x + step[0], P.y + step[1], len * 0.3, used);
        if (k < 0) continue;
        grid.set(`${i + di},${j + dj}`, k);
        used.add(k);
        queue.push([i + di, j + dj]);
        if (grid.size > expected) return null;
      }
    }
    return grid.size === expected ? grid : null;
  };
  const order = pts.map((_, k) => k).slice(0, 80);
  for (const sd of order) {
    const grid = tryGrow(sd);
    if (!grid) continue;
    const res = orderGrid(grid, pts);
    if (res) return res;
  }
  return null;
}

function orderGrid(grid: Map<string, number>, pts: { x: number; y: number }[]): Pt[] | null {
  const expected = COLS * ROWS;
  let imin = Infinity, imax = -Infinity, jmin = Infinity, jmax = -Infinity;
  for (const key of grid.keys()) {
    const [i, j] = key.split(",").map(Number);
    imin = Math.min(imin, i); imax = Math.max(imax, i); jmin = Math.min(jmin, j); jmax = Math.max(jmax, j);
  }
  const ni = imax - imin + 1, nj = jmax - jmin + 1;
  let swap: boolean;
  if (ni === COLS && nj === ROWS) swap = false;
  else if (ni === ROWS && nj === COLS) swap = true;
  else return null;
  let cell = new Array<Pt>(expected);
  for (const [key, k] of grid) {
    const [i, j] = key.split(",").map(Number);
    const c = swap ? j - jmin : i - imin;
    const rr = swap ? i - imin : j - jmin;
    cell[rr * COLS + c] = [pts[k].x, pts[k].y];
  }
  const P = (c: number, rr: number) => cell[rr * COLS + c];
  const u = [P(COLS - 1, 0)[0] - P(0, 0)[0], P(COLS - 1, 0)[1] - P(0, 0)[1]];
  const v = [P(0, ROWS - 1)[0] - P(0, 0)[0], P(0, ROWS - 1)[1] - P(0, 0)[1]];
  if (u[0] * v[1] - u[1] * v[0] < 0) {
    const flipped = new Array<Pt>(expected);
    for (let rr = 0; rr < ROWS; rr++) for (let c = 0; c < COLS; c++) flipped[rr * COLS + c] = cell[(ROWS - 1 - rr) * COLS + c];
    cell = flipped;
  }
  // the board pattern is symmetric under 180 degrees, so pick the orientation whose first corner is nearer the image top-left
  if (cell[0][0] + cell[0][1] > cell[expected - 1][0] + cell[expected - 1][1]) cell = cell.slice().reverse();
  // single-homography validation
  const world = boardPoints();
  const H = homography(world, cell);
  const pitch = Math.hypot(cell[1][0] - cell[0][0], cell[1][1] - cell[0][1]);
  for (let k = 0; k < expected; k++) {
    const [px, py] = project(H, world[k][0], world[k][1]);
    if (Math.hypot(px - cell[k][0], py - cell[k][1]) > pitch * 0.15) return null;
  }
  return cell;
}

function boardPoints(): Pt[] {
  const p: Pt[] = [];
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) p.push([c * SQ, r * SQ]);
  return p;
}

/* ------------------------------------------------------------------ calibration */
function rodrigues(r: number[]): number[] {
  const th = Math.hypot(r[0], r[1], r[2]);
  if (th < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const x = r[0] / th, y = r[1] / th, z = r[2] / th;
  const c = Math.cos(th), s = Math.sin(th), C = 1 - c;
  return [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C];
}
function rotToRvec(R: number[]): number[] {
  const tr = R[0] + R[4] + R[8];
  const th = Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2)));
  if (th < 1e-9) return [0, 0, 0];
  const k = th / (2 * Math.sin(th));
  return [(R[7] - R[5]) * k, (R[2] - R[6]) * k, (R[3] - R[1]) * k];
}

/** Zhang closed form: initial fx, fy, cx, cy from the per-view homographies. */
function zhangK(Hs: number[][], w: number, h: number) {
  const v = (H: number[], i: number, j: number) => {
    const hi = [H[i], H[3 + i], H[6 + i]], hj = [H[j], H[3 + j], H[6 + j]];
    return [hi[0] * hj[0], hi[0] * hj[1] + hi[1] * hj[0], hi[1] * hj[1], hi[2] * hj[0] + hi[0] * hj[2], hi[2] * hj[1] + hi[1] * hj[2], hi[2] * hj[2]];
  };
  const S = Array.from({ length: 6 }, () => new Array<number>(6).fill(0));
  const add = (row: number[]) => { for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) S[a][b] += row[a] * row[b]; };
  for (const H of Hs) {
    add(v(H, 0, 1));
    const a = v(H, 0, 0), b = v(H, 1, 1);
    add(a.map((x, i) => x - b[i]));
  }
  const b = smallestEigenvector(S);
  const [B11, B12, B22, B13, B23, B33] = b;
  const den = B11 * B22 - B12 * B12;
  const cy = (B12 * B13 - B11 * B23) / den;
  const lam = B33 - (B13 * B13 + cy * (B12 * B13 - B11 * B23)) / B11;
  const fx = Math.sqrt(Math.abs(lam / B11));
  const fy = Math.sqrt(Math.abs((lam * B11) / den));
  const cx = (-B13 * fx * fx) / lam; // skew assumed 0
  if (![fx, fy, cx, cy].every(Number.isFinite) || fx < w * 0.3 || fx > w * 4) return { fx: w * 0.9, fy: w * 0.9, cx: w / 2, cy: h / 2 };
  return { fx, fy, cx, cy };
}

function extrinsics(H: number[], K: { fx: number; fy: number; cx: number; cy: number }) {
  const col = (c: number) => [(H[c] - K.cx * H[6 + c]) / K.fx, (H[3 + c] - K.cy * H[6 + c]) / K.fy, H[6 + c]];
  const a = col(0), b = col(1), t = col(2);
  const s = 2 / (Math.hypot(...a) + Math.hypot(...b));
  let r1 = a.map((x) => x * s), r2 = b.map((x) => x * s);
  let tt = t.map((x) => x * s);
  if (tt[2] < 0) { r1 = r1.map((x) => -x); r2 = r2.map((x) => -x); tt = tt.map((x) => -x); }
  const n1 = Math.hypot(...r1);
  r1 = r1.map((x) => x / n1);
  const dot = r1[0] * r2[0] + r1[1] * r2[1] + r1[2] * r2[2];
  r2 = r2.map((x, i) => x - dot * r1[i]);
  const n2 = Math.hypot(...r2);
  r2 = r2.map((x) => x / n2);
  const r3 = [r1[1] * r2[2] - r1[2] * r2[1], r1[2] * r2[0] - r1[0] * r2[2], r1[0] * r2[1] - r1[1] * r2[0]];
  const R = [r1[0], r2[0], r3[0], r1[1], r2[1], r3[1], r1[2], r2[2], r3[2]];
  return { rvec: rotToRvec(R), t: tt };
}

const NI = 6; // fx fy cx cy k1 k2
function residuals(theta: number[], views: Pt[][], world: Pt[]): number[] {
  const [fx, fy, cx, cy, k1, k2] = theta;
  const out: number[] = [];
  for (let v = 0; v < views.length; v++) {
    const o = NI + 6 * v;
    const R = rodrigues([theta[o], theta[o + 1], theta[o + 2]]);
    const tx = theta[o + 3], ty = theta[o + 4], tz = theta[o + 5];
    for (let j = 0; j < world.length; j++) {
      const X = world[j][0], Y = world[j][1];
      const zc = R[6] * X + R[7] * Y + tz;
      const x = (R[0] * X + R[1] * Y + tx) / zc, y = (R[3] * X + R[4] * Y + ty) / zc;
      const r2 = x * x + y * y;
      const rad = 1 + k1 * r2 + k2 * r2 * r2;
      out.push(fx * x * rad + cx - views[v][j][0], fy * y * rad + cy - views[v][j][1]);
    }
  }
  return out;
}
const rms = (r: number[]) => Math.sqrt(r.reduce((s, x) => s + x * x, 0) / (r.length / 2));

function refine(theta0: number[], views: Pt[][], world: Pt[]): number[] {
  let theta = theta0.slice();
  const free = theta.map((_, i) => !(i === 5 && !FIT_K2));
  let r = residuals(theta, views, world);
  let cost = r.reduce((s, x) => s + x * x, 0);
  let lambda = 1e-3;
  const n = theta.length;
  for (let it = 0; it < 100; it++) {
    // central-difference jacobian
    const J: number[][] = Array.from({ length: n }, () => []);
    for (let i = 0; i < n; i++) {
      if (!free[i]) { J[i] = new Array(r.length).fill(0); continue; }
      const e = 1e-6 * Math.max(1, Math.abs(theta[i]));
      const tp = theta.slice(), tm = theta.slice();
      tp[i] += e; tm[i] -= e;
      const rp = residuals(tp, views, world), rm = residuals(tm, views, world);
      J[i] = rp.map((x, k) => (x - rm[k]) / (2 * e));
    }
    const A = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    const g = new Array<number>(n).fill(0);
    for (let a = 0; a < n; a++) {
      for (let k = 0; k < r.length; k++) g[a] += J[a][k] * r[k];
      for (let b = a; b < n; b++) {
        let s = 0;
        for (let k = 0; k < r.length; k++) s += J[a][k] * J[b][k];
        A[a][b] = A[b][a] = s;
      }
    }
    let improved = false;
    for (let tries = 0; tries < 12; tries++) {
      const M = A.map((row, i) => row.map((x, j) => (i === j ? x * (1 + lambda) + (free[i] ? 0 : 1) : x)));
      let delta: number[];
      try { delta = solveLinear(M, g.map((x) => -x)); } catch { lambda *= 10; continue; }
      const cand = theta.map((x, i) => x + (free[i] ? delta[i] : 0));
      const rc = residuals(cand, views, world);
      const cc = rc.reduce((s, x) => s + x * x, 0);
      if (cc < cost) {
        const gain = cost - cc;
        theta = cand; r = rc; cost = cc; lambda = Math.max(lambda / 5, 1e-12); improved = true;
        if (gain < 1e-12 * cost) return theta;
        break;
      }
      lambda *= 5;
    }
    if (!improved) break;
  }
  return theta;
}

/* ------------------------------------------------------------------ main */
const files = readdirSync(dir).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort();
if (!files.length) throw new Error(`no images in ${dir}`);
const world = boardPoints();
const views: Pt[][] = [];
const names: string[] = [];
let W = 0, H = 0;
for (const f of files) {
  const { w, h, frames } = decodeFrames(join(dir, f), 1);
  if (W && (w !== W || h !== H)) { console.log(`${f}: skipped (size ${w}x${h} != ${W}x${H})`); continue; }
  W = w; H = h;
  const corners = detectChessboard(frames[0], w, h);
  console.log(`${f}: ${corners ? "board found" : "NOT found"}`);
  if (overlayDir) {
    const c = new Canvas(frames[0], w, h);
    if (corners) {
      corners.forEach((p, i) => {
        c.dot(p[0], p[1], 2, [255, 0, 0]);
        if (i) c.line(corners[i - 1][0], corners[i - 1][1], p[0], p[1], [0, 255, 0]);
      });
      c.dot(corners[0][0], corners[0][1], 5, [0, 0, 255]);
    }
    writePng(join(overlayDir, f.replace(/\.\w+$/, ".png")), c.data, w, h);
  }
  if (corners) { views.push(corners); names.push(f); }
}
if (views.length < 3) throw new Error(`need >= 3 detected views, got ${views.length}`);

const Hs = views.map((v) => homography(world, v));
const K0 = zhangK(Hs, W, H);
const theta0 = [K0.fx, K0.fy, K0.cx, K0.cy, 0, 0];
for (const Hm of Hs) {
  const e = extrinsics(Hm, K0);
  theta0.push(...e.rvec, ...e.t);
}
console.log(`Zhang init: fx ${K0.fx.toFixed(1)} fy ${K0.fy.toFixed(1)} cx ${K0.cx.toFixed(1)} cy ${K0.cy.toFixed(1)}; rms ${rms(residuals(theta0, views, world)).toFixed(3)} px`);
const theta = refine(theta0, views, world);
const res = residuals(theta, views, world);
const total = rms(res);
const per = views.map((_, v) => rms(res.slice(v * world.length * 2, (v + 1) * world.length * 2)));
names.forEach((n, i) => console.log(`  ${n}: rms ${per[i].toFixed(3)} px`));
const [fx, fy, cx, cy, k1, k2] = theta;
console.log(`RESULT ${W}x${H}: fx ${fx.toFixed(2)} fy ${fy.toFixed(2)} cx ${cx.toFixed(2)} cy ${cy.toFixed(2)} k1 ${k1.toFixed(4)} k2 ${k2.toFixed(4)} | rms ${total.toFixed(3)} px over ${views.length} views | hfov ${((2 * Math.atan(W / 2 / fx) * 180) / Math.PI).toFixed(1)} deg`);

const json = {
  width: W, height: H, fx, fy, cx, cy, k1, k2, p1: 0, p2: 0,
  rmsError: total,
  sampleCount: views.length,
  timestamp: new Date().toISOString(),
  board: { innerCols: COLS, innerRows: ROWS, squareMm: SQ },
};
writeFileSync(outPath, JSON.stringify(json, null, 2) + "\n");
console.log(`wrote ${outPath}`);
