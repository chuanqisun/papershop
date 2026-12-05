/*
 * v2 2-track complementary border marker (see docs/01-first-principles.md & docs/03-marker-improvments.md).
 *
 * Single unified 24x32 grid (N = 96 = 48 sync + 48 ID) across all paper layouts:
 * - Precomputed aperiodic 48-bit sync sequence (max run <= 2, asymmetric vs. reverse-complement,
 *   every 12-bit window unique and d_min >= 2 at 14 bits) for direct edge-fragment self-localization.
 * - Nested extended (48, 12) linear ID code (4,096 IDs):
 *     IDs 0..127   -> d_min = 20
 *     IDs 0..1023  -> d_min = 18
 *     IDs 0..4095  -> d_min = 14
 * - Wider quiet zone (QUIET = 1.5 cells) against motion blur and adjacent-sheet contamination.
 * - Asymmetric origin corner tile: TL is [[W, B], [B, W]], while TR/BR/BL are [[B, W], [W, B]].
 */

export const ID_MIN = 0;
export const ID_MAX = 4095;

/** Edge lengths in cells (excluding the 2x2 corner tiles). Sum = 96 (48 sync + 48 ID). */
export const EDGES = { top: 20, right: 28, bottom: 20, left: 28 } as const;

/** Marker grid size in cells (track cells only, no quiet zone). */
export const GRID_W = 2 + EDGES.top + 2; // 24
export const GRID_H = 2 + EDGES.right + 2; // 32

/** Quiet zone (in cells) drawn around the outside of the marker. */
export const QUIET = 1.5;

const HALF_LEN = 48;
const INTERLEAVE = 19; // gcd(19, 48) = 1

/** Precomputed aperiodic 48-bit sync sequence (max run <= 2, asymmetric vs. reverse-complement). */
export const SYNC_SEQ: Uint8Array = Uint8Array.from(
  "010101101011001100110100100101001001011001001101",
  (c) => (c === "1" ? 1 : 0),
);

export const WHITEN_MASK: Uint8Array = Uint8Array.from({ length: HALF_LEN }, (_, i) => (i & 1) ^ ((i >>> 2) & 1));

/** Nested (48, 12) GF(2) generator rows: rows 0..6 d_min=20, 0..9 d_min=18, 0..11 d_min=14. */
const GEN_ROWS: readonly bigint[] = [
  0xc58a38d35cf7n,
  0x4a54e1e6b9een,
  0x5561538d73den,
  0xca82b74ae7bcn,
  0x548dee85cf78n,
  0xc9534d1b9ef8n,
  0xf3268a373df0n,
  0xc0514157541fn,
  0x416a12eea834n,
  0xc2dcb59d506an,
  0xc035a8774ecdn,
  0xc02340be9d92n,
];

/** Encode a 12-bit ID (0..4095) into a 48-bit codeword. */
export function encodeId(id: number): Uint8Array {
  let cw = 0n;
  for (let i = 0; i < GEN_ROWS.length; i++) {
    if ((id >>> i) & 1) cw ^= GEN_ROWS[i];
  }
  const out = new Uint8Array(HALF_LEN);
  for (let i = 0; i < HALF_LEN; i++) out[i] = Number((cw >> BigInt(i)) & 1n);
  return out;
}

/** 96-bit perimeter: even cells = aperiodic sync, odd cells = interleaved + whitened ID codeword. */
export function perimeterBits(id: number): Uint8Array {
  const cw = encodeId(id);
  const perim = new Uint8Array(HALF_LEN * 2);
  for (let k = 0; k < HALF_LEN; k++) {
    perim[2 * k] = SYNC_SEQ[k];
    perim[2 * k + 1] = cw[(INTERLEAVE * k) % HALF_LEN] ^ WHITEN_MASK[k];
  }
  return perim;
}

/** Marker grid [row][col], 1 = black. Size GRID_H x GRID_W (32 x 24). */
export function markerGrid(id: number): Uint8Array[] {
  const { top, right, bottom, left } = EDGES;
  const perim = perimeterBits(id);
  const grid = Array.from({ length: GRID_H }, () => new Uint8Array(GRID_W));

  // Asymmetric origin corner: TL is [[W, B], [B, W]] to break 180-deg ambiguity geometrically.
  grid[0][1] = 1;
  grid[1][0] = 1;

  // Remaining three 2x2 corner tiles: [[B, W], [W, B]].
  for (const [cx, cy] of [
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
