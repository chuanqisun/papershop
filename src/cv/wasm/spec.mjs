/*
 * Self-contained spec of the v2 2-track complementary border marker used by the CV
 * (see docs/01-first-principles.md and docs/03-marker-improvments.md).
 * Deliberately independent of the printer page: the tracker owns its copy of the code so it can evolve
 * (and be embedded) without pulling in any printing code. Build-time only; tables are baked into the WASM.
 *
 *   24 x 32 cells, N = 96 perimeter cells = 48 sync (even cells) + 48 id (odd cells, nested (48,12) code, 4096 ids).
 *   Aperiodic sync sequence, asymmetric origin corner (TL = [[W,B],[B,W]], others [[B,W],[W,B]]).
 */

export const GRID_W = 24;
export const GRID_H = 32;
export const EDGES = { top: 20, right: 28, bottom: 20, left: 28 };
export const HALF_LEN = 48;
export const INTERLEAVE = 19;
export const ID_MAX = 4095;

export const SYNC_SEQ = Uint8Array.from("010101101011001100110100100101001001011001001101", (c) => (c === "1" ? 1 : 0));
export const WHITEN_MASK = Uint8Array.from({ length: HALF_LEN }, (_, i) => (i & 1) ^ ((i >>> 2) & 1));

const GEN_ROWS = [
  0xc58a38d35cf7n, 0x4a54e1e6b9een, 0x5561538d73den, 0xca82b74ae7bcn, 0x548dee85cf78n, 0xc9534d1b9ef8n,
  0xf3268a373df0n, 0xc0514157541fn, 0x416a12eea834n, 0xc2dcb59d506an, 0xc035a8774ecdn, 0xc02340be9d92n,
];

export function encodeId(id) {
  let cw = 0n;
  for (let i = 0; i < GEN_ROWS.length; i++) if ((id >>> i) & 1) cw ^= GEN_ROWS[i];
  const out = new Uint8Array(HALF_LEN);
  for (let i = 0; i < HALF_LEN; i++) out[i] = Number((cw >> BigInt(i)) & 1n);
  return out;
}

/** 96-bit perimeter: even cells = sync, odd cells = interleaved + whitened id code word. */
export function perimeterBits(id) {
  const cw = encodeId(id);
  const perim = new Uint8Array(HALF_LEN * 2);
  for (let k = 0; k < HALF_LEN; k++) {
    perim[2 * k] = SYNC_SEQ[k];
    perim[2 * k + 1] = cw[(INTERLEAVE * k) % HALF_LEN] ^ WHITEN_MASK[k];
  }
  return perim;
}

/** ID-channel (odd perimeter cells) bits packed [lo, hi] u32: bit j = perimeter cell 2j+1 (hi holds bits 32..47). */
export function idChannelBits(id) {
  const p = perimeterBits(id);
  let lo = 0, hi = 0;
  for (let j = 0; j < 32; j++) lo |= p[2 * j + 1] << j;
  for (let j = 32; j < HALF_LEN; j++) hi |= p[2 * j + 1] << (j - 32);
  return [lo >>> 0, hi >>> 0];
}

/** The code is affine (linear code xor whitening): word(id) = base xor basis[i] for each set bit i (12 id bits). */
export function idChannelBasis() {
  const base = idChannelBits(0);
  const basis = [];
  for (let i = 0; i < 12; i++) {
    const b = idChannelBits(1 << i);
    basis.push([(b[0] ^ base[0]) >>> 0, (b[1] ^ base[1]) >>> 0]);
  }
  return { base, basis };
}

/** Every integer X-junction candidate on the four seams (between track A and B), ID independent. 104 points. */
export function seamLattice() {
  const X0 = 1, X1 = GRID_W - 1, Y0 = 1, Y1 = GRID_H - 1;
  const pts = []; // [x, y, seam0, seam1]
  for (let x = X0; x <= X1; x++) pts.push([x, Y0, 0, x === X0 ? 3 : x === X1 ? 1 : -1]);
  for (let y = Y0 + 1; y <= Y1; y++) pts.push([X1, y, 1, y === Y1 ? 2 : -1]);
  for (let x = X1 - 1; x >= X0; x--) pts.push([x, Y1, 2, x === X0 ? 3 : -1]);
  for (let y = Y1 - 1; y > Y0; y--) pts.push([X0, y, 3, -1]);
  return pts;
}

/** Perimeter cell k (0..95, clockwise from top-left) -> sample points: track A, track B, outer / inner quiet-zone centres. */
export function perimeterSamples() {
  const { top, right, bottom, left } = EDGES;
  const out = [];
  for (let i = 0; i < top; i++) {
    const x = 2 + i + 0.5;
    out.push([x, 0.5, x, 1.5, x, -0.5, x, 2.5]);
  }
  for (let i = 0; i < right; i++) {
    const y = 2 + i + 0.5;
    out.push([GRID_W - 0.5, y, GRID_W - 1.5, y, GRID_W + 0.5, y, GRID_W - 2.5, y]);
  }
  for (let i = 0; i < bottom; i++) {
    const x = GRID_W - 3 - i + 0.5;
    out.push([x, GRID_H - 0.5, x, GRID_H - 1.5, x, GRID_H + 0.5, x, GRID_H - 2.5]);
  }
  for (let i = 0; i < left; i++) {
    const y = GRID_H - 3 - i + 0.5;
    out.push([0.5, y, 1.5, y, -0.5, y, 2.5, y]);
  }
  return out;
}

/**
 * Cell program for the marker grid (row-major GRID_H x GRID_W, u16 each):
 *   0 = white, 1 = black (fixed corner tiles), 2 + 2k = track-A cell of perimeter bit k (black when bit = 0),
 *   3 + 2k = track-B cell of perimeter bit k (black when bit = 1).
 */
export function gridMap() {
  const { top, right, bottom, left } = EDGES;
  const g = new Uint16Array(GRID_W * GRID_H);
  const set = (x, y, v) => (g[y * GRID_W + x] = v);
  // asymmetric origin corner: TL is [[W,B],[B,W]]
  set(1, 0, 1);
  set(0, 1, 1);
  for (const [cx, cy] of [[GRID_W - 2, 0], [GRID_W - 2, GRID_H - 2], [0, GRID_H - 2]]) {
    set(cx, cy, 1);
    set(cx + 1, cy + 1, 1);
  }
  let k = 0;
  const place = (ax, ay, bx, by) => {
    set(ax, ay, 2 + 2 * k);
    set(bx, by, 3 + 2 * k);
    k++;
  };
  for (let i = 0; i < top; i++) place(2 + i, 0, 2 + i, 1);
  for (let i = 0; i < right; i++) place(GRID_W - 1, 2 + i, GRID_W - 2, 2 + i);
  for (let i = 0; i < bottom; i++) place(GRID_W - 3 - i, GRID_H - 1, GRID_W - 3 - i, GRID_H - 2);
  for (let i = 0; i < left; i++) place(0, GRID_H - 3 - i, 1, GRID_H - 3 - i);
  return g;
}
