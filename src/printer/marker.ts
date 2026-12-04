/*
 * 2-track complementary border marker (see docs/01-first-principles.md).
 * Encoding is a straight port of docs/02-reference-app.html so printed sheets
 * stay bit-compatible with the reference.
 */

export const ID_MIN = 0;
export const ID_MAX = 65535;

/** Edge lengths in cells (excluding the 2x2 corner tiles). Sum must be 128. */
export const EDGES = { top: 26, right: 38, bottom: 26, left: 38 } as const;

/** Marker grid size in cells (track cells only, no quiet zone). */
export const GRID_W = 2 + EDGES.top + 2; // 30
export const GRID_H = 2 + EDGES.right + 2; // 42

/** Quiet zone (in cells) drawn around the outside of the marker. */
export const QUIET = 1;

/** Extended BCH(64, 16, 24) over GF(2^6) with x^6 + x + 1. */
export const encodeBCH: (msg16: number) => Uint8Array = (() => {
  const EXP = new Uint8Array(128);
  const LOG = new Uint8Array(64);
  let v = 1;
  for (let i = 0; i < 63; i++) {
    EXP[i] = EXP[i + 63] = v;
    LOG[v] = i;
    v = (v << 1) ^ (v & 32 ? 0x43 : 0);
  }
  const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

  const used = new Uint8Array(63);
  let g: number[] = [1];
  for (let r = 1; r <= 22; r++) {
    if (used[r]) continue;
    let cur = r;
    const coset: number[] = [];
    while (!used[cur]) {
      used[cur] = 1;
      coset.push(cur);
      cur = (cur * 2) % 63;
    }
    for (const e of coset) {
      const root = EXP[e];
      const next: number[] = new Array(g.length + 1).fill(0);
      for (let i = 0; i < g.length; i++) {
        next[i] ^= gfMul(g[i], root);
        next[i + 1] ^= g[i];
      }
      g = next;
    }
  }
  const DEG = g.length - 1; // 47

  return (msg16: number) => {
    const poly = new Uint8Array(63);
    for (let i = 0; i < 16; i++) poly[DEG + i] = (msg16 >>> i) & 1;
    const rem = poly.slice();
    for (let i = 62; i >= DEG; i--) {
      if (rem[i]) {
        for (let j = 0; j <= DEG; j++) if (g[j]) rem[i - DEG + j] ^= 1;
      }
    }
    const cw = new Uint8Array(64);
    let parity = 0;
    for (let i = 0; i < DEG; i++) {
      cw[i] = rem[i];
      parity ^= cw[i];
    }
    for (let i = DEG; i < 63; i++) {
      cw[i] = poly[i];
      parity ^= cw[i];
    }
    cw[63] = parity;
    return cw;
  };
})();

/** Universal 64-bit sync sequence (max run <= 2), deterministic search. */
export const SYNC_SEQ: Uint8Array = (() => {
  let seed = 0x5eed1234;
  const rand = () => {
    seed ^= seed << 13;
    seed >>>= 0;
    seed ^= seed >>> 17;
    seed >>>= 0;
    seed ^= seed << 5;
    seed >>>= 0;
    return seed >>> 0;
  };
  const seq = Uint8Array.from({ length: 64 }, (_, i) => i & 1);
  const hasLongRun = (a: Uint8Array) => {
    for (let i = 0; i < 64; i++) {
      if (a[i] === a[(i + 1) & 63] && a[i] === a[(i + 2) & 63]) return true;
    }
    return false;
  };
  const scoreSeq = (a: Uint8Array) => {
    let minD = 99;
    const rc = Uint8Array.from({ length: 64 }, (_, i) => a[63 - i] ^ 1);
    for (let i = 0; i < 64; i++) {
      for (let j = i + 1; j < 64; j++) {
        let d = 0;
        for (let k = 0; k < 10; k++) if (a[(i + k) & 63] !== a[(j + k) & 63]) d++;
        if (d < minD) minD = d;
      }
      for (let j = 0; j < 64; j++) {
        let d = 0;
        for (let k = 0; k < 10; k++) if (a[(i + k) & 63] !== rc[(j + k) & 63]) d++;
        if (d < minD) minD = d;
      }
    }
    return minD;
  };
  let best = seq.slice();
  let bestScore = -1;
  for (let step = 0; step < 600; step++) {
    const idx = rand() & 63;
    seq[idx] ^= 1;
    if (!hasLongRun(seq)) {
      const sc = scoreSeq(seq);
      if (sc >= bestScore) {
        bestScore = sc;
        best = seq.slice();
      } else seq[idx] ^= 1;
    } else seq[idx] ^= 1;
  }
  return best;
})();

export const WHITEN_MASK = Uint8Array.from({ length: 64 }, (_, i) => (i & 1) ^ ((i >>> 2) & 1));

/** 128-bit perimeter: even cells = sync, odd cells = interleaved + whitened ID codeword. */
export function perimeterBits(id: number): Uint8Array {
  const cw = encodeBCH(id);
  const perim = new Uint8Array(128);
  for (let k = 0; k < 64; k++) {
    perim[2 * k] = SYNC_SEQ[k];
    perim[2 * k + 1] = cw[(19 * k) % 64] ^ WHITEN_MASK[k];
  }
  return perim;
}

/** Marker grid [row][col], 1 = black. Size GRID_H x GRID_W. */
export function markerGrid(id: number): Uint8Array[] {
  const { top, right, bottom, left } = EDGES;
  const perim = perimeterBits(id);
  const grid = Array.from({ length: GRID_H }, () => new Uint8Array(GRID_W));

  // 2x2 checkerboard corner tiles [[B, W], [W, B]]
  for (const [cx, cy] of [
    [0, 0],
    [GRID_W - 2, 0],
    [GRID_W - 2, GRID_H - 2],
    [0, GRID_H - 2],
  ]) {
    grid[cy][cx] = 1;
    grid[cy + 1][cx + 1] = 1;
  }

  // Clockwise; (a) = outer track A, (b) = inner track B. bit 0 -> A black, 1 -> B black.
  let p = 0;
  const place = (ax: number, ay: number, bx: number, by: number) => {
    const bit = perim[p++];
    grid[ay][ax] = bit === 0 ? 1 : 0;
    grid[by][bx] = bit === 0 ? 0 : 1;
  };
  for (let i = 0; i < top; i++) place(2 + i, 0, 2 + i, 1);
  for (let i = 0; i < right; i++) place(GRID_W - 1, 2 + i, GRID_W - 2, 2 + i);
  for (let i = 0; i < bottom; i++) place(GRID_W - 3 - i, GRID_H - 1, GRID_W - 3 - i, GRID_H - 2);
  for (let i = 0; i < left; i++) place(0, GRID_H - 3 - i, 1, GRID_H - 3 - i);

  return grid;
}

/** SVG path data for the black cells, in cell units, horizontal runs merged. */
export function markerPath(id: number): string {
  const grid = markerGrid(id);
  const parts: string[] = [];
  for (let y = 0; y < GRID_H; y++) {
    let x = 0;
    while (x < GRID_W) {
      if (!grid[y][x]) {
        x++;
        continue;
      }
      const x0 = x;
      while (x < GRID_W && grid[y][x]) x++;
      parts.push(`M${x0} ${y}h${x - x0}v1h${x0 - x}z`);
    }
  }
  return parts.join("");
}
