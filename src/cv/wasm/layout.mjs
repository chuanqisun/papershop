/*
 * Linear-memory layout shared by the WAT sources ({{NAME}} placeholders are substituted by build.mjs).
 * The memory is a fixed 320 pages (20 MiB) and never grows, so typed-array views onto it never detach.
 *
 * Everything the host touches is also exported from the module as immutable globals (OFF_*), so the
 * TypeScript wrapper never hard-codes an offset.
 */

export const MAX_W = 1920;
export const MAX_H = 1080;

export const L = {
  PAGES: 320,
  MEDGAP: 1280,

  /* ---- host-visible block (first 64 KiB) ---- */
  OFF_PARAMS: 0x000000, // 64 B  host -> wasm tunables / camera
  OFF_STATS: 0x000100, // 64 B  wasm -> host counters
  OFF_STATS_REC: 0x000140, // 6 x 32 B diagnostic records
  OFF_STATS_DBG: 0x000120, // diagnostic counters (offset 32.. of the stats block)
  OFF_MARKERS: 0x000200, // MAX_MARKERS * MARKER_SIZE
  MAX_MARKERS: 32,
  MARKER_SIZE: 192,
  OFF_DEBUG_SADDLES: 0x002000, // 4096 * (f32 x, f32 y)
  OFF_DEBUG_FRAGS: 0x00a000, // [i32 count][f32 x,y * count] ...  (24 KiB)

  /* ---- static tables (64 KiB) ---- */
  T_BCH: 0x010000, // 13 * u64: base, basis[0..11]
  T_SYNC: 0x010100, // 48 B
  T_WHITEN: 0x010140, // 64 B
  T_EDGE: 0x010180, // 4 * 24 B: i32 start, len, X0, Y0, ex, ey (perimeter edges, clockwise)
  T_SEAM: 0x010200, // SEAM_COUNT * PT_SIZE : seam lattice (ID independent)
  T_PERIM: 0x011000, // 96 * 32 B: f32 ax,ay,bx,by,ox,oy,ix,iy
  T_GRID: 0x012000, // 24*32 B marker grid scratch
  T_GMAP: 0x014000, // 24*32 u16 cell program
  T_JUNC: 0x013000, // MAX_PTS * PT_SIZE : junctions of one marker
  PT_SIZE: 20, // f32 x, f32 y, i32 seam0, i32 seam1, i32 polarity
  MAX_PTS: 104,
  SEAM_COUNT: 104,

  /* ---- ID code table (SoA so 4 ids are decoded per SIMD step) ---- */
  T_IDLO: 0x020000, // 4096 * u32
  T_IDHI: 0x060000, // 4096 * u32

  /* ---- sparse working structures ---- */
  SADDLES: 0x0a0000, // 4096 * SAD_SIZE
  SADDLES_Y: 0x0a0004,
  SADDLES_USED: 0x0a002c,
  SAD_SIZE: 48, // f32 x,y, ax0,ay0, ax1,ay1, c0,c1,c2, contrast, score, i32 used
  MAX_SADDLES: 4096,
  GRID_HEAD: 0x0d0000, // 16384 * i32
  GRID_NEXT: 0x0e0000, // 4096 * i32
  LINKS: 0x0e4000, // 4096 * 4 * i32
  EDGES: 0x0f4000, // 8192 * 2 * i32
  MAX_EDGES: 8192,
  ADJ_CNT: 0x104000, // 4097 * i32
  ADJ_OFF: 0x108000, // 4098 * i32
  ADJ_LIST: 0x10c000, // 16384 * i32
  EDGE_SEEN: 0x11c000, // 8192 * u8
  CHAIN: 0x11e000, // 4096 * i32
  CHAIN_TMP: 0x122000, // 4096 * i32
  FRAGS: 0x126000, // 256 * FRAG_SIZE
  FRAG_SIZE: 80,
  FRAGS_LOCK: 0x126048, // FRAGS + 72: sync lock word of fragment 0 (stride FRAG_SIZE)
  MAX_FRAGS: 256,
  FRAG_IDX: 0x12b000, // 16384 * i32
  FRAG_N: 0x13b000, // 16384 * i32
  HYPS: 0x14b000, // MAX_HYPS * 80 B (f64[9] H + i32 evidence)
  MAX_HYPS: 448,
  FITS: 0x154000, // hypothesis order (i32 * MAX_HYPS)
  FIT_SIZE: 640,
  MAX_FITS: 128,
  TRACKS: 0x168000, // 32 * TRACK_SIZE
  TRACK_SIZE: 192,
  SCRATCH: 0x16a000, // 64 KiB general scratch (see 00-header.wat for sub-offsets)

  /* ---- image buffers ---- */
  OFF_RGBA: 0x1a0000, // up to 1920*1080*4
  OFF_GRAY: 0x9c0000, // u8 luma (+ room for chroma planes of a WebCodecs frame)
  GRAY_CAPACITY: 0x420000, // bytes from OFF_GRAY to OFF_SMOOTH (gray + tmp, contiguous)
  OFF_GRAY_M1: 0x9bffff,
  OFF_GRAY_P1: 0x9c0001,
  OFF_TMP: 0xbd0000, // u8
  OFF_SMOOTH: 0xde0000, // u8
  OFF_RESP: 0xff0000, // i16
};

/* sub-offsets inside SCRATCH */
export const S = {
  SRC: L.SCRATCH + 0x0000, // f64 * 2 * 160  (marker/lattice coords)
  DST: L.SCRATCH + 0x1000, // f64 * 2 * 160  (image coords)
  A: L.SCRATCH + 0x2000, // 8x8 f64 normal matrix + 8 rhs (+ spare)
  X: L.SCRATCH + 0x3000, // 8 f64 solution / misc
  H1: L.SCRATCH + 0x3100, // 9 f64
  H2: L.SCRATCH + 0x3200, // 9 f64
  H3: L.SCRATCH + 0x3300, // 9 f64
  H4: L.SCRATCH + 0x3400, // 9 f64
  R: L.SCRATCH + 0x3d00, // 8 f64 jacobian / design row
  SC: L.SCRATCH + 0x3d80, // 8 f64 Jacobi scaling
  MATCH: L.SCRATCH + 0x3500, // 160 i32
  DIFF: L.SCRATCH + 0x3800, // 128 f32
  MAGS: L.SCRATCH + 0x3a00, // 128 f32
  KNOWN: L.SCRATCH + 0x3c00, // 128 i8 (0 / +1 / -1 bit sign) per perimeter cell
  US: L.SCRATCH + 0x4000, // f64 * 512  (fragment projections)
  NS: L.SCRATCH + 0x5000, // i32 * 512
  GAPS: L.SCRATCH + 0x5800, // f64 * 512
  MED: L.SCRATCH + 0x6800, // f32 * 160 median buffers
  PTS: L.SCRATCH + 0x7000, // misc point buffer (f64): dx[160] then dy[160] (MEDGAP apart)
  PTS_DY: L.SCRATCH + 0x7500,
  REC: L.SCRATCH + 0xa000, // one marker record (sorting temp)
  M3: L.SCRATCH + 0x8000, // 3x3 helpers (several f64[9])
  ORDER: L.SCRATCH + 0x8400, // i32 * 32
  CAND: L.SCRATCH + 0x8500, // i32 * 128 (fit order)
  HA: L.SCRATCH + 0x9000, // 9 f64 working homographies (detector / tracker)
  HB: L.SCRATCH + 0x9100,
  HC: L.SCRATCH + 0x9200,
  HD: L.SCRATCH + 0x9300,
  HE: L.SCRATCH + 0x9400,
  FUSED: L.SCRATCH + 0x8800, // i32 * 136
};

export const constants = () => ({ ...L, ...Object.fromEntries(Object.entries(S).map(([k, v]) => ["S_" + k, v])) });
