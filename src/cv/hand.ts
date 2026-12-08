/*
 * Reusable MediaPipe Hand Landmarker wrapper for live video CV pipelines.
 *
 * Keeps all MediaPipe setup, GPU->CPU delegate fallback, monotonic timestamp enforcement,
 * and normalized->pixel landmark projection encapsulated behind a small, typed API
 * matching the ergonomics of MarkerTracker (src/cv/tracker.ts).
 */

import { FilesetResolver, HandLandmarker, type NormalizedLandmark } from "@mediapipe/tasks-vision";

/** Canonical MediaPipe 21-point hand landmark indices. */
export const HAND_LANDMARK = {
  WRIST: 0,
  THUMB_CMC: 1,
  THUMB_MCP: 2,
  THUMB_IP: 3,
  THUMB_TIP: 4,
  INDEX_FINGER_MCP: 5,
  INDEX_FINGER_PIP: 6,
  INDEX_FINGER_DIP: 7,
  INDEX_FINGER_TIP: 8,
  MIDDLE_FINGER_MCP: 9,
  MIDDLE_FINGER_PIP: 10,
  MIDDLE_FINGER_DIP: 11,
  MIDDLE_FINGER_TIP: 12,
  RING_FINGER_MCP: 13,
  RING_FINGER_PIP: 14,
  RING_FINGER_DIP: 15,
  RING_FINGER_TIP: 16,
  PINKY_MCP: 17,
  PINKY_PIP: 18,
  PINKY_DIP: 19,
  PINKY_TIP: 20,
} as const;

/** Skeleton edges between landmark indices for debug / HUD visualization. */
export const HAND_CONNECTIONS: readonly (readonly [number, number])[] = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

export const DEFAULT_HAND_WASM_ROOT = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm";
export const DEFAULT_HAND_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

export type Handedness = "Left" | "Right" | "Unknown";

export type HandPoint = {
  /** Image pixel X coordinate. */
  x: number;
  /** Image pixel Y coordinate. */
  y: number;
  /** Normalized depth relative to wrist (MediaPipe convention). */
  z: number;
};

export type HandDetection = {
  handedness: Handedness;
  score: number;
  /** Optional persistent per-hand track ID assigned by the downstream One Euro tracker. */
  trackId?: number;
  /** Raw MediaPipe normalized [0..1] landmarks (21 points). */
  normalized: NormalizedLandmark[];
  /** Image pixel-space landmarks (21 points). */
  pixels: HandPoint[];
  /** Convenience reference to landmark 8 (INDEX_FINGER_TIP) in pixel coordinates. */
  indexTip: HandPoint;
};

export type HandFrameResult = {
  hands: HandDetection[];
  width: number;
  height: number;
  processMs: number;
};

export type HandTrackerOptions = {
  numHands?: number;
  minHandDetectionConfidence?: number;
  minHandPresenceConfidence?: number;
  minTrackingConfidence?: number;
  delegate?: "GPU" | "CPU";
  wasmRoot?: string;
  modelAssetPath?: string;
};

export type DrawHandsOptions = {
  showSkeleton?: boolean;
  showIndexTip?: boolean;
  skeletonColor?: string;
  tipColor?: string;
};

export class HandTracker {
  readonly delegate: "GPU" | "CPU";
  private landmarker: HandLandmarker;
  private lastTimestampMs = -1;
  private closed = false;

  private constructor(landmarker: HandLandmarker, delegate: "GPU" | "CPU") {
    this.landmarker = landmarker;
    this.delegate = delegate;
  }

  static async create(options: HandTrackerOptions = {}): Promise<HandTracker> {
    const wasmRoot = options.wasmRoot ?? DEFAULT_HAND_WASM_ROOT;
    const modelAssetPath = options.modelAssetPath ?? DEFAULT_HAND_MODEL_URL;
    const preferred = options.delegate ?? "GPU";

    const vision = await FilesetResolver.forVisionTasks(wasmRoot);
    const make = (delegate: "GPU" | "CPU") =>
      HandLandmarker.createFromOptions(vision, {
        baseOptions: { modelAssetPath, delegate },
        runningMode: "VIDEO",
        numHands: options.numHands ?? 2,
        minHandDetectionConfidence: options.minHandDetectionConfidence ?? 0.5,
        minHandPresenceConfidence: options.minHandPresenceConfidence ?? 0.5,
        minTrackingConfidence: options.minTrackingConfidence ?? 0.5,
      });

    if (preferred === "GPU") {
      try {
        return new HandTracker(await make("GPU"), "GPU");
      } catch {
        // Fall back cleanly to CPU when WebGL / GPU delegate is unavailable.
      }
    }
    return new HandTracker(await make("CPU"), "CPU");
  }

  /** Run hand landmark inference on the current frame of an HTMLVideoElement. */
  detectVideo(
    video: HTMLVideoElement,
    timestampMs = performance.now(),
    outputWidth?: number,
    outputHeight?: number,
  ): HandFrameResult {
    const srcW = video.videoWidth;
    const srcH = video.videoHeight;
    const width = outputWidth ?? srcW;
    const height = outputHeight ?? srcH;
    if (this.closed || !srcW || !srcH || video.readyState < 2) {
      return { hands: [], width, height, processMs: 0 };
    }
    return this.detectSource(video, width, height, timestampMs);
  }

  /**
   * Run hand landmark inference on an HTMLCanvasElement (e.g. a proportionally downscaled raw frame).
   * Optional `outputWidth`/`outputHeight` project normalized landmarks directly into full raw frame pixels.
   */
  detectCanvas(
    canvas: HTMLCanvasElement,
    timestampMs = performance.now(),
    outputWidth?: number,
    outputHeight?: number,
  ): HandFrameResult {
    const srcW = canvas.width;
    const srcH = canvas.height;
    const width = outputWidth ?? srcW;
    const height = outputHeight ?? srcH;
    if (this.closed || !srcW || !srcH) {
      return { hands: [], width, height, processMs: 0 };
    }
    return this.detectSource(canvas, width, height, timestampMs);
  }

  private detectSource(
    source: HTMLVideoElement | HTMLCanvasElement,
    width: number,
    height: number,
    timestampMs: number,
  ): HandFrameResult {
    // MediaPipe VIDEO mode requires strictly increasing integer-like timestamps.
    const ts = timestampMs > this.lastTimestampMs ? timestampMs : this.lastTimestampMs + 1;
    this.lastTimestampMs = ts;

    const t0 = performance.now();
    const res = this.landmarker.detectForVideo(source, ts);
    const processMs = performance.now() - t0;

    const hands: HandDetection[] = [];
    for (let i = 0; i < res.landmarks.length; i++) {
      const normalized = res.landmarks[i];
      if (normalized.length <= HAND_LANDMARK.INDEX_FINGER_TIP) continue;

      const pixels: HandPoint[] = normalized.map((lm) => ({
        x: lm.x * width,
        y: lm.y * height,
        z: lm.z,
      }));
      const cat = res.handedness[i]?.[0];
      const rawName = cat?.categoryName;
      const handedness: Handedness = rawName === "Left" || rawName === "Right" ? rawName : "Unknown";

      hands.push({
        handedness,
        score: cat?.score ?? 1,
        normalized,
        pixels,
        indexTip: pixels[HAND_LANDMARK.INDEX_FINGER_TIP],
      });
    }

    return { hands, width, height, processMs };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.landmarker.close();
  }
}

/** Draw hand skeleton and/or index fingertip markers onto a 2D overlay canvas. */
export function drawHands(ctx: CanvasRenderingContext2D, hands: readonly HandDetection[], opts: DrawHandsOptions = {}): void {
  const showSkeleton = opts.showSkeleton ?? true;
  const showIndexTip = opts.showIndexTip ?? true;
  const skeletonColor = opts.skeletonColor ?? "rgba(0, 220, 255, 0.72)";
  const tipColor = opts.tipColor ?? "#00e5ff";

  ctx.save();
  for (const hand of hands) {
    if (showSkeleton) {
      ctx.strokeStyle = skeletonColor;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (const [a, b] of HAND_CONNECTIONS) {
        const pa = hand.pixels[a];
        const pb = hand.pixels[b];
        ctx.moveTo(pa.x, pa.y);
        ctx.lineTo(pb.x, pb.y);
      }
      ctx.stroke();

      ctx.fillStyle = skeletonColor;
      for (const p of hand.pixels) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (showIndexTip) {
      const tip = hand.indexTip;
      ctx.strokeStyle = tipColor;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, 9, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = tipColor;
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}
