/*
 * MarkerTracker: thin host wrapper around the hand-written WASM SIMD tracker (src/cv/wasm/*.wat).
 *
 * Zero-copy contract: the WASM module owns one fixed linear memory. The host writes pixels straight into
 * `grayView()` / `rgbaView()` (views onto that memory), calls `processGray()` / `processRgba()` once, and reads
 * results in place. No DOM dependency: works in browsers, workers and Node.
 *
 *   const tracker = await MarkerTracker.create(wasmBytes);
 *   tracker.rgbaView(w, h).set(imageData.data);           // or fill grayView() with a Y plane
 *   const markers = tracker.processRgba(w, h);
 */

export type CameraIntrinsics = {
  width?: number;
  height?: number;
  fx: number;
  fy?: number;
  cx: number;
  cy: number;
  k1?: number;
  k2?: number;
  p1?: number;
  p2?: number;
};

export type ResolvedCamera = { fx: number; fy: number; cx: number; cy: number; k1: number; k2: number; p1: number; p2: number };

/** Intrinsics used for a w x h frame (explicit camera scaled to the frame, else a rough uncalibrated pinhole, fx = 0.85 w). */
export function resolveCamera(camera: CameraIntrinsics | undefined, w: number, h: number): ResolvedCamera {
  if (!camera) {
    const fx = w * 0.85;
    return { fx, fy: fx, cx: w / 2, cy: h / 2, k1: 0, k2: 0, p1: 0, p2: 0 };
  }
  const sx = camera.width ? w / camera.width : 1;
  const sy = camera.height ? h / camera.height : 1;
  return {
    fx: camera.fx * sx,
    fy: (camera.fy ?? camera.fx) * sy,
    cx: camera.cx * sx,
    cy: camera.cy * sy,
    k1: camera.k1 ?? 0,
    k2: camera.k2 ?? 0,
    p1: camera.p1 ?? 0,
    p2: camera.p2 ?? 0,
  };
}

/** Project a marker-space point (mm, sheet centre origin) to a raw (distorted) pixel using a marker's pose. */
export function projectPoint(cam: ResolvedCamera, R: ArrayLike<number>, t: ArrayLike<number>, p: ArrayLike<number>): [number, number] {
  const X = R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + t[0];
  const Y = R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + t[1];
  const Z = R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + t[2];
  const x = X / Z, y = Y / Z;
  const r2 = x * x + y * y;
  const rad = 1 + cam.k1 * r2 + cam.k2 * r2 * r2;
  const xd = x * rad + 2 * cam.p1 * x * y + cam.p2 * (r2 + 2 * x * x);
  const yd = y * rad + cam.p1 * (r2 + 2 * y * y) + 2 * cam.p2 * x * y;
  return [cam.cx + cam.fx * xd, cam.cy + cam.fy * yd];
}

export type TrackerOptions = {
  /** ChESS saddle response threshold (higher = fewer, stronger junctions). */
  threshold: number;
  /** Non-maximum suppression radius (px). */
  nms: number;
  /** Max edge/corner asymmetry (DR / SR) accepted for an X-junction. */
  maxAsym: number;
  /** Max distance (px) between linked junctions. */
  maxLink: number;
  /** Min junctions in an edge fragment. */
  minFragLen: number;
  /** Decode ids 0..idCount-1 (max 4096). The id code is nested: ids < 128 have min distance 20, < 1024 have 18, < 4096 have 14, so a smaller range survives heavier occlusion. */
  idCount: number;
  /** Visible id bits (of 64) required before an id decode is attempted. */
  minKnownBits: number;
  /** Tikhonov ridge on the perspective terms of the initial two-edge homography (0 = none, larger = flatter). */
  hypRidge: number;
  /** Frames a track survives without being seen. */
  maxMisses: number;
  /** ChESS ring radius (px); ~cell size is a good value. */
  ringRadius: number;
  /** Printed size of one marker cell, millimetres (pose translation is reported in mm). */
  cellMm: number;
  /** Calibrated intrinsics (OpenCV / Brown-Conrady). If width/height are given they are scaled to the actual frame size. */
  camera?: CameraIntrinsics;
  /** Fill the saddle / fragment debug buffers. */
  debug: boolean;
};

export const DEFAULT_OPTIONS: TrackerOptions = {
  threshold: 24,
  nms: 2,
  maxAsym: 0.6,
  maxLink: 60,
  minFragLen: 4,
  idCount: 128,
  minKnownBits: 14,
  hypRidge: 0.2,
  maxMisses: 8,
  ringRadius: 3,
  cellMm: 3.34,
  debug: false,
};

export type Marker = {
  id: number;
  /** Matched X-junctions this frame. */
  matches: number;
  /** Visible id bits and how many disagree with the id's code word. */
  knownBits: number;
  bitErrors: number;
  /** Frames since first acquisition. */
  age: number;
  /** "track" = followed from the previous frame, "detect" = (re)acquired from scratch. */
  source: "track" | "detect";
  /** RMS junction reprojection error (px). */
  rms: number;
  /** Homography marker cells -> pixels (row-major 3x3). Marker grid is 24 x 32 cells. */
  H: Float64Array;
  /** Outer corners of the marker in the image: TL, TR, BR, BL as [x0, y0, x1, y1, ...]. */
  corners: Float32Array;
  /** Rotation (row-major 3x3, marker -> camera) and translation (mm, camera frame) of the sheet centre. */
  R: Float32Array;
  t: Float32Array;
};

export type Stats = { markers: number; saddles: number; fragments: number; hypotheses: number; frame: number; edges: number; tracked: number };

type Exports = {
  memory: WebAssembly.Memory;
  init(): void;
  reset(): void;
  process_frame_rgba(w: number, h: number): number;
  process_frame_gray(w: number, h: number): number;
  OFF_PARAMS: WebAssembly.Global;
  OFF_STATS: WebAssembly.Global;
  OFF_MARKERS: WebAssembly.Global;
  OFF_DEBUG_SADDLES: WebAssembly.Global;
  OFF_DEBUG_FRAGS: WebAssembly.Global;
  OFF_RGBA: WebAssembly.Global;
  OFF_GRAY: WebAssembly.Global;
  MARKER_SIZE: WebAssembly.Global;
  GRAY_CAPACITY: WebAssembly.Global;
};

export type WasmSource = BufferSource | WebAssembly.Module;

export class MarkerTracker {
  readonly memory: WebAssembly.Memory;
  options: TrackerOptions;
  private x: Exports;
  private dv: DataView;
  private offParams: number;
  private offStats: number;
  private offMarkers: number;
  private offSaddles: number;
  private offFrags: number;
  private offRgba: number;
  private offGray: number;
  private markerSize: number;
  private grayCapacity: number;
  private lastW = 0;
  private lastH = 0;

  private constructor(x: Exports, options: TrackerOptions) {
    this.x = x;
    this.memory = x.memory;
    this.dv = new DataView(x.memory.buffer);
    this.offParams = x.OFF_PARAMS.value;
    this.offStats = x.OFF_STATS.value;
    this.offMarkers = x.OFF_MARKERS.value;
    this.offSaddles = x.OFF_DEBUG_SADDLES.value;
    this.offFrags = x.OFF_DEBUG_FRAGS.value;
    this.offRgba = x.OFF_RGBA.value;
    this.offGray = x.OFF_GRAY.value;
    this.markerSize = x.MARKER_SIZE.value;
    this.grayCapacity = x.GRAY_CAPACITY.value;
    this.options = options;
    this.setOptions({});
  }

  static async create(wasm: WasmSource, options: Partial<TrackerOptions> = {}): Promise<MarkerTracker> {
    const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
    const instance = await WebAssembly.instantiate(module, {});
    const x = instance.exports as unknown as Exports;
    x.init();
    return new MarkerTracker(x, { ...DEFAULT_OPTIONS, ...options });
  }

  /** Update tunables (written straight into the module's parameter block). */
  setOptions(patch: Partial<TrackerOptions>) {
    const o = (this.options = { ...this.options, ...patch });
    const p = this.offParams;
    this.dv.setFloat32(p + 16, o.cellMm, true);
    this.dv.setInt32(p + 20, o.threshold, true);
    this.dv.setInt32(p + 24, o.nms, true);
    this.dv.setFloat32(p + 28, o.maxAsym, true);
    this.dv.setFloat32(p + 32, o.maxLink, true);
    this.dv.setInt32(p + 36, o.minFragLen, true);
    this.dv.setInt32(p + 40, o.idCount, true);
    this.dv.setInt32(p + 44, o.maxMisses, true);
    this.dv.setInt32(p + 48, o.debug ? 1 : 0, true);
    this.dv.setInt32(p + 52, o.ringRadius, true);
    this.dv.setInt32(p + 56, o.minKnownBits, true);
    this.dv.setFloat32(p + 60, o.hypRidge, true);
    this.lastW = 0; // re-derive the camera
  }

  /** Forget all tracks. */
  reset() {
    this.x.reset();
  }

  /** Writable RGBA8 frame buffer inside WASM memory (fill, then call processRgba). */
  rgbaView(w: number, h: number): Uint8Array {
    this.check(w, h, 4);
    return new Uint8Array(this.memory.buffer, this.offRgba, w * h * 4);
  }

  /**
   * Writable luma buffer inside WASM memory, stride = w. `capacity` extra bytes after the plane are scratch, so a
   * WebCodecs VideoFrame (Y + chroma planes) can be copied here in one call.
   */
  grayView(w: number, h: number): Uint8Array {
    this.check(w, h, 1);
    return new Uint8Array(this.memory.buffer, this.offGray, this.grayCapacity);
  }

  private check(w: number, h: number, bytesPerPixel: number) {
    if (w < 32 || h < 32 || w > 1920 || h > 1080) throw new RangeError(`frame ${w}x${h} outside 32x32 .. 1920x1080`);
    if (w * h * bytesPerPixel > (bytesPerPixel === 4 ? 1920 * 1080 * 4 : this.grayCapacity)) throw new RangeError("frame too large");
  }

  /** The intrinsics the tracker uses for a w x h frame. */
  resolvedCamera(w: number, h: number): ResolvedCamera {
    return resolveCamera(this.options.camera, w, h);
  }

  private camera(w: number, h: number) {
    if (w === this.lastW && h === this.lastH) return;
    const c = this.resolvedCamera(w, h);
    this.dv.setFloat32(this.offParams, c.fx, true);
    this.dv.setFloat32(this.offParams + 4, c.fy, true);
    this.dv.setFloat32(this.offParams + 8, c.cx, true);
    this.dv.setFloat32(this.offParams + 12, c.cy, true);
    this.dv.setFloat32(this.offParams + 64, c.k1, true);
    this.dv.setFloat32(this.offParams + 68, c.k2, true);
    this.dv.setFloat32(this.offParams + 72, c.p1, true);
    this.dv.setFloat32(this.offParams + 76, c.p2, true);
    this.lastW = w;
    this.lastH = h;
  }

  /** Process the luma plane previously written into grayView(). */
  processGray(w: number, h: number): Marker[] {
    this.check(w, h, 1);
    this.camera(w, h);
    this.x.process_frame_gray(w, h);
    return this.markers();
  }

  /** Process the RGBA frame previously written into rgbaView(). */
  processRgba(w: number, h: number): Marker[] {
    this.check(w, h, 4);
    this.camera(w, h);
    this.x.process_frame_rgba(w, h);
    return this.markers();
  }

  /** Convenience: copy an RGBA frame (e.g. ImageData.data) in and process it. */
  processRgbaBuffer(rgba: ArrayLike<number>, w: number, h: number): Marker[] {
    this.rgbaView(w, h).set(rgba);
    return this.processRgba(w, h);
  }

  stats(): Stats {
    const s = this.offStats;
    const d = this.dv;
    return {
      markers: d.getInt32(s, true),
      saddles: d.getInt32(s + 4, true),
      fragments: d.getInt32(s + 8, true),
      hypotheses: d.getInt32(s + 12, true),
      frame: d.getInt32(s + 16, true),
      edges: d.getInt32(s + 20, true),
      tracked: d.getInt32(s + 24, true),
    };
  }

  /** Read this frame's markers out of WASM memory (sorted by id). */
  markers(): Marker[] {
    const n = this.dv.getInt32(this.offStats, true);
    const out: Marker[] = [];
    const buf = this.memory.buffer;
    for (let i = 0; i < n; i++) {
      const o = this.offMarkers + i * this.markerSize;
      out.push({
        id: this.dv.getInt32(o, true),
        matches: this.dv.getInt32(o + 4, true),
        knownBits: this.dv.getInt32(o + 8, true),
        bitErrors: this.dv.getInt32(o + 12, true),
        age: this.dv.getInt32(o + 16, true),
        source: this.dv.getInt32(o + 20, true) === 0 ? "track" : "detect",
        rms: this.dv.getFloat32(o + 24, true),
        H: new Float64Array(buf.slice(o + 32, o + 104)),
        corners: new Float32Array(buf.slice(o + 104, o + 136)),
        R: new Float32Array(buf.slice(o + 136, o + 172)),
        t: new Float32Array(buf.slice(o + 172, o + 184)),
      });
    }
    return out;
  }

  /** Debug (needs options.debug): junction centres of the last frame as [x0, y0, x1, y1, ...] (live view). */
  debugSaddles(): Float32Array {
    const n = Math.min(this.stats().saddles, 4096);
    return new Float32Array(this.memory.buffer, this.offSaddles, n * 2);
  }

  /** Debug (needs options.debug): edge fragments of the last frame as polylines [x0, y0, x1, y1, ...]. */
  debugFragments(): Float32Array[] {
    const n = this.stats().fragments;
    const out: Float32Array[] = [];
    let o = this.offFrags;
    for (let i = 0; i < n; i++) {
      const m = this.dv.getInt32(o, true);
      o += 4;
      out.push(new Float32Array(this.memory.buffer, o, m * 2));
      o += m * 8;
      if (o > this.offFrags + 24576) break;
    }
    return out;
  }
}
