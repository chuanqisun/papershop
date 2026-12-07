/*
 * Card Scale Mode: two-finger distance-based scaling with 1000 ms solo-hold reset.
 *
 * - Hold one index finger on the Scale button for >1000 ms to activate.
 * - While holding, a second finger's top-down distance (mm) from the Scale button center
 *   determines the card's scale multiplier (default 60 mm = 1.00x, min 0.25x, uncapped max).
 * - If activated without showing a second finger for 1000 ms, resets the card's scale to 1.00x.
 */

import type { HandDetection } from "../cv/hand.ts";
import type { ResolvedCamera } from "../cv/tracker.ts";
import { type DeskPlaneView, markerCellToDeskMm, rawPixelToDeskMm } from "./desk.ts";
import { CARD_BUTTONS, hitTestCardButton, pixelToMarkerCell } from "./layout.ts";

export const SCALE_MIN = 0.25;
/** Top-down desk distance (mm) from Scale button center corresponding to 1.00x scale. */
export const SCALE_REF_DIST_MM = 60;
/** Solo-hold duration (ms) without a second finger required to reset scale to 1.00x. */
export const SCALE_RESET_MS = 1000;
/** Brief grace (ms) when a finger visibly moves off the Scale button before confirming. */
const SCALE_RELEASE_GRACE_MS = 90;
/** Grace (ms) when all hands drop out (e.g. lifted out of view or 1-2 frame MediaPipe blink). */
const SCALE_HAND_LOST_GRACE_MS = 140;
const SCALE_CARD_LOST_MS = 450;
const SCALE_EMA_ALPHA = 0.35;

const SCALE_BTN = CARD_BUTTONS.find((b) => b.id === "scale")!;
const SCALE_BTN_CX = SCALE_BTN.x + SCALE_BTN.w * 0.5;
const SCALE_BTN_CY = SCALE_BTN.y + SCALE_BTN.h * 0.5;

export type ScaleSession = {
  markerId: number;
  startedAtMs: number;
  lastHoveredMs: number;
  lastCardSeenMs: number;
  initialScale: number;
  currentScale: number;
  /** True once a second finger has appeared during this activation (prevents accidental solo-reset). */
  hadOtherFinger: boolean;
  /** True once the 1000 ms solo-hold reset has fired during this activation. */
  resetTriggered: boolean;
  buttonCenterMm: [number, number] | null;
  otherTipMm: [number, number] | null;
  distanceMm: number | null;
  /** Progress [0..1] toward 1000 ms solo-hold reset while no second finger has appeared. */
  resetProgress: number;
};

export type ScaleStepOutcome = {
  scale: number;
  justReset: boolean;
  released: boolean;
};

export function clampScale(s: number): number {
  if (!Number.isFinite(s)) return 1;
  return Math.max(SCALE_MIN, s);
}

export function distanceMmToScale(distMm: number, refDistMm = SCALE_REF_DIST_MM): number {
  return clampScale(distMm / Math.max(1, refDistMm));
}

export function createScaleSession(
  markerId: number,
  initialScale: number,
  nowMs: number,
  view: DeskPlaneView,
  markerH: ArrayLike<number>,
): ScaleSession {
  const s = clampScale(initialScale);
  return {
    markerId,
    startedAtMs: nowMs,
    lastHoveredMs: nowMs,
    lastCardSeenMs: nowMs,
    initialScale: s,
    currentScale: s,
    hadOtherFinger: false,
    resetTriggered: false,
    buttonCenterMm: markerCellToDeskMm(view, markerH, SCALE_BTN_CX, SCALE_BTN_CY),
    otherTipMm: null,
    distanceMm: null,
    resetProgress: 0,
  };
}

/**
 * Advance an active ScaleSession by one frame using top-down desk coordinates and detected hands.
 */
export function updateScaleSession(
  session: ScaleSession,
  nowMs: number,
  view: DeskPlaneView,
  cam: ResolvedCamera,
  markerH: ArrayLike<number> | undefined,
  Hinv: ArrayLike<number> | undefined,
  hands: readonly HandDetection[],
  stillOnScale: boolean,
  resetMs = SCALE_RESET_MS,
  refDistMm = SCALE_REF_DIST_MM,
): ScaleStepOutcome {
  if (markerH) {
    session.lastCardSeenMs = nowMs;
    session.buttonCenterMm = markerCellToDeskMm(view, markerH, SCALE_BTN_CX, SCALE_BTN_CY);
  }
  if (stillOnScale) {
    session.lastHoveredMs = nowMs;
  }

  // Disambiguate the holding index finger (strictly on the Scale button) from any other hand's index finger.
  let holdingIdx = -1;
  let bestHoldDist2 = Number.POSITIVE_INFINITY;
  if (Hinv) {
    for (let i = 0; i < hands.length; i++) {
      const tip = hands[i].indexTip;
      const cell = pixelToMarkerCell(cam, Hinv, tip.x, tip.y);
      if (!cell) continue;
      const hit = hitTestCardButton(cell[0], cell[1]);
      if (hit?.id === "scale") {
        const dx = cell[0] - SCALE_BTN_CX;
        const dy = cell[1] - SCALE_BTN_CY;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestHoldDist2) {
          bestHoldDist2 = d2;
          holdingIdx = i;
        }
      }
    }
  }

  // Only update scale while the holding finger is actively on the Scale button;
  // the instant the finger leaves the button, freeze `currentScale` so lifting/pulling away never corrupts it.
  let otherTipMm: [number, number] | null = null;
  if (stillOnScale && holdingIdx !== -1 && session.buttonCenterMm && hands.length >= 2) {
    for (let i = 0; i < hands.length; i++) {
      if (i === holdingIdx) continue;
      const mm = rawPixelToDeskMm(view, cam, hands[i].indexTip.x, hands[i].indexTip.y);
      if (mm) {
        otherTipMm = mm;
        break;
      }
    }
  }

  let justReset = false;
  if (stillOnScale && holdingIdx !== -1 && otherTipMm && session.buttonCenterMm) {
    const distMm = Math.hypot(otherTipMm[0] - session.buttonCenterMm[0], otherTipMm[1] - session.buttonCenterMm[1]);
    const target = distanceMmToScale(distMm, refDistMm);
    session.hadOtherFinger = true;
    session.resetProgress = 0;
    session.otherTipMm = otherTipMm;
    session.distanceMm = distMm;
    session.currentScale = clampScale(
      session.currentScale + SCALE_EMA_ALPHA * (target - session.currentScale),
    );
  } else {
    session.otherTipMm = null;
    session.distanceMm = null;
    if (stillOnScale && !session.hadOtherFinger && !session.resetTriggered) {
      const elapsed = Math.max(0, nowMs - session.startedAtMs);
      session.resetProgress = Math.min(1, elapsed / Math.max(1, resetMs));
      if (elapsed >= resetMs) {
        session.currentScale = 1.0;
        session.resetTriggered = true;
        session.resetProgress = 1;
        justReset = true;
      }
    }
  }

  // Confirm scaling cleanly as soon as the holding hand leaves the Scale button:
  // - If hands are visible (or marker is visible) and not on Scale beyond SCALE_RELEASE_GRACE_MS -> confirm.
  // - If all hands disappeared from the camera beyond SCALE_HAND_LOST_GRACE_MS -> confirm even if marker flickered.
  // - If the card itself is lost beyond SCALE_CARD_LOST_MS -> confirm.
  const offButtonMs = nowMs - session.lastHoveredMs;
  const released =
    (!stillOnScale &&
      ((markerH !== undefined && offButtonMs > SCALE_RELEASE_GRACE_MS) ||
        offButtonMs > SCALE_HAND_LOST_GRACE_MS)) ||
    nowMs - session.lastCardSeenMs > SCALE_CARD_LOST_MS;

  return {
    scale: session.currentScale,
    justReset,
    released,
  };
}
