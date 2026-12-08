/*
 * One Euro Filter (Casiez, Roussel, Vogel — CHI 2012) for low-latency, low-jitter finger tracking.
 *
 * Operates in canonical 1000-unit raw camera image space BEFORE lens undistortion and perspective
 * projection so velocity estimation is resolution-independent and smooths raw MediaPipe landmarks
 * cleanly before nonlinear undistortion / homography warping.
 *
 * Includes distance-based multi-hand track association with expiry so hand index swaps or
 * re-entries never cause cross-hand fly-in trails.
 */

import { HAND_LANDMARK, type HandDetection, type HandFrameResult } from "../cv/hand.ts";

export type OneEuroParams = {
  /** Enable/disable filtering (when false, landmarks pass through unchanged). */
  enabled: boolean;
  /** Minimum cutoff frequency (Hz) when stationary. Lower = smoother, higher = less lag. */
  minCutoff: number;
  /** Speed coefficient. Higher = faster responsiveness during quick finger movement. */
  beta: number;
  /** Cutoff frequency (Hz) for the derivative low-pass filter. */
  dCutoff: number;
};

export const DEFAULT_ONE_EURO_PARAMS: Readonly<OneEuroParams> = {
  enabled: true,
  minCutoff: 1,
  beta: 0.1,
  dCutoff: 1,
};

/** Canonical coordinate scale (1000 units = frame width/height) so textbook beta (~0.007-0.02) is resolution-independent. */
const CANONICAL_SCALE = 1000;
/** Expire unseen hand tracks after this duration (ms) so re-entering hands start fresh with zero lag. */
const TRACK_EXPIRE_MS = 280;
/** Max normalized distance between frames to associate a detection with an existing hand track. */
const MAX_ASSOC_DIST_NORM = 0.25;

function smoothingAlpha(cutoffHz: number, dtSec: number): number {
  if (!(cutoffHz > 0)) return 0;
  if (!Number.isFinite(cutoffHz)) return 1;
  const tau = 1 / (2 * Math.PI * cutoffHz);
  return 1 / (1 + tau / dtSec);
}

export class OneEuroFilter1D {
  private initialized = false;
  private xPrev = 0;
  private dxPrev = 0;

  reset(): void {
    this.initialized = false;
    this.xPrev = 0;
    this.dxPrev = 0;
  }

  filter(x: number, dtSec: number, minCutoff: number, beta: number, dCutoff: number): number {
    if (!this.initialized) {
      this.initialized = true;
      this.xPrev = x;
      this.dxPrev = 0;
      return x;
    }

    const dt = Math.max(1e-4, dtSec);
    const dx = (x - this.xPrev) / dt;
    const ad = smoothingAlpha(dCutoff, dt);
    const edx = ad * dx + (1 - ad) * this.dxPrev;

    const cutoff = Math.max(0, minCutoff) + Math.max(0, beta) * Math.abs(edx);
    const a = smoothingAlpha(cutoff, dt);
    const xHat = a * x + (1 - a) * this.xPrev;

    this.xPrev = xHat;
    this.dxPrev = edx;
    return xHat;
  }
}

type LandmarkFilter3D = {
  x: OneEuroFilter1D;
  y: OneEuroFilter1D;
  z: OneEuroFilter1D;
};

type HandTrack = {
  id: number;
  lastTimestampMs: number;
  anchorX: number;
  anchorY: number;
  landmarks: LandmarkFilter3D[];
};

/**
 * Multi-hand One Euro Filter applied to raw MediaPipe landmarks before landmark undistortion.
 */
export class HandOneEuroFilter {
  params: OneEuroParams;
  private tracks: HandTrack[] = [];
  private nextTrackId = 1;

  constructor(params: Partial<OneEuroParams> = {}) {
    this.params = {
      ...DEFAULT_ONE_EURO_PARAMS,
      ...params,
    };
  }

  reset(): void {
    this.tracks = [];
  }

  setParams(partial: Partial<OneEuroParams>): void {
    const wasEnabled = this.params.enabled;
    this.params = { ...this.params, ...partial };
    if (!this.params.enabled && wasEnabled) {
      this.reset();
    }
  }

  /**
   * Filter all detected hands at timestamp `nowMs`.
   * Smooths landmarks in raw image space and returns filtered pixel coordinates ready for undistortion.
   */
  filter(frame: HandFrameResult, nowMs: number): HandFrameResult {
    if (!this.params.enabled || frame.hands.length === 0) {
      if (frame.hands.length === 0) {
        this.tracks = this.tracks.filter((t) => nowMs - t.lastTimestampMs <= TRACK_EXPIRE_MS);
      }
      return frame;
    }

    // Expire stale tracks so returning hands never smear from old positions.
    this.tracks = this.tracks.filter((t) => nowMs - t.lastTimestampMs <= TRACK_EXPIRE_MS);

    // Greedy nearest-neighbor track association using indexTip (fallback wrist) in normalized [0..1] space.
    const usedTrackIdx = new Set<number>();
    const assignedTracks: Array<HandTrack | null> = new Array(frame.hands.length).fill(null);

    type Pair = { handIdx: number; trackIdx: number; dist: number };
    const pairs: Pair[] = [];
    for (let hi = 0; hi < frame.hands.length; hi++) {
      const lm = frame.hands[hi].normalized[HAND_LANDMARK.INDEX_FINGER_TIP] ?? frame.hands[hi].normalized[0];
      if (!lm) continue;
      for (let ti = 0; ti < this.tracks.length; ti++) {
        const tr = this.tracks[ti];
        const d = Math.hypot(lm.x - tr.anchorX, lm.y - tr.anchorY);
        if (d <= MAX_ASSOC_DIST_NORM) {
          pairs.push({ handIdx: hi, trackIdx: ti, dist: d });
        }
      }
    }
    pairs.sort((a, b) => a.dist - b.dist);

    for (const p of pairs) {
      if (assignedTracks[p.handIdx] || usedTrackIdx.has(p.trackIdx)) continue;
      assignedTracks[p.handIdx] = this.tracks[p.trackIdx];
      usedTrackIdx.add(p.trackIdx);
    }

    const { minCutoff, beta, dCutoff } = this.params;
    const filteredHands: HandDetection[] = [];

    for (let hi = 0; hi < frame.hands.length; hi++) {
      const hand = frame.hands[hi];
      const count = hand.normalized.length;
      let track = assignedTracks[hi];
      if (!track || track.landmarks.length !== count) {
        track = {
          id: this.nextTrackId++,
          lastTimestampMs: nowMs,
          anchorX: 0,
          anchorY: 0,
          landmarks: Array.from({ length: count }, () => ({
            x: new OneEuroFilter1D(),
            y: new OneEuroFilter1D(),
            z: new OneEuroFilter1D(),
          })),
        };
        this.tracks.push(track);
      }

      const dtSec = Math.max(1e-4, (nowMs - track.lastTimestampMs) / 1000);
      track.lastTimestampMs = nowMs;

      const nextNorm = hand.normalized.map((lm, i) => {
        const f = track.landmarks[i];
        const fx = f.x.filter(lm.x * CANONICAL_SCALE, dtSec, minCutoff, beta, dCutoff) / CANONICAL_SCALE;
        const fy = f.y.filter(lm.y * CANONICAL_SCALE, dtSec, minCutoff, beta, dCutoff) / CANONICAL_SCALE;
        const fz = f.z.filter(lm.z * CANONICAL_SCALE, dtSec, minCutoff, beta, dCutoff) / CANONICAL_SCALE;
        return { x: fx, y: fy, z: fz, visibility: lm.visibility };
      });

      const nextPixels = nextNorm.map((lm) => ({
        x: lm.x * frame.width,
        y: lm.y * frame.height,
        z: lm.z,
      }));

      const tipLm = nextNorm[HAND_LANDMARK.INDEX_FINGER_TIP] ?? nextNorm[0];
      if (tipLm) {
        track.anchorX = tipLm.x;
        track.anchorY = tipLm.y;
      }

      filteredHands.push({
        handedness: hand.handedness,
        score: hand.score,
        trackId: track.id,
        normalized: nextNorm,
        pixels: nextPixels,
        indexTip: nextPixels[HAND_LANDMARK.INDEX_FINGER_TIP],
      });
    }

    return {
      hands: filteredHands,
      width: frame.width,
      height: frame.height,
      processMs: frame.processMs,
    };
  }
}
