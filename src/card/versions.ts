/*
 * Card Layer / Version History & Stabilized Single-Handed Radial Selector.
 *
 * Concentric radial stops centered on the 5th (Layers) button (no floating modal):
 *   - Stop 0 (0 .. NOOP_RADIUS_MM): No-op zone. Starting here does nothing; moving away
 *     and returning into this zone closes the menu without changing the active version.
 *   - Stop 1 (1st stop outside no-op, when card has traceable imagery): Tracing Mode (Lucida).
 *   - Nearest layer stop: v0 ("SKETCH" — live physical sketch layer).
 *   - Subsequent layer stops: all captured/generated layers ordered most recent (v{N-1}) -> oldest (v1).
 *   - Outermost stop: "CLEAR ALL" — removes all captured/generated layers and resets the card to initial state.
 *
 * Stabilization gate:
 *   - Moving the finger quickly sweeps across rings without triggering changes.
 *   - The user's finger must stabilize (stay within STABLE_RADIUS_MM for STABILIZE_MS)
 *     to arm a stop, then dwell for VERSION_DWELL_MS (1000 ms) while steady to commit.
 */

import type { HandDetection, Handedness } from "../cv/hand.ts";
import type { ResolvedCamera } from "../cv/tracker.ts";
import type { CapturedCardContent } from "./capture.ts";
import { type DeskPlaneView, markerCellToDeskMm, rawPixelToDeskMm } from "./desk.ts";
import { CARD_BUTTONS, hitTestCardButton, pixelToMarkerCell } from "./layout.ts";

/** Required steady dwell duration (ms) after stabilization to commit a stop. */
export const VERSION_DWELL_MS = 1000;
/** Time (ms) finger must stay within STABLE_RADIUS_MM to count as stabilized. */
export const VERSION_STABILIZE_MS = 180;
/** Max fingertip drift (mm) allowed while stabilizing / dwelling. */
export const VERSION_STABLE_RADIUS_MM = 5.5;
/** Grace period (ms) to tolerate transient 1-2 frame hand-tracking dropouts without resetting. */
const VERSION_HOVER_GRACE_MS = 180;
/** Outer radius (mm) of the inner no-op / close zone around the Layers button center (+50%). */
export const VERSION_NOOP_RADIUS_MM = 24;
/** Width (mm) of the 1st stop outside the no-op zone (Tracing Mode, +50%). */
const VERSION_TRACE_BAND_MM = 24;
/** Constant width (mm) of each radial version band outward from the Trace stop (+50%). */
const VERSION_STEP_MM = 22.5;
/** Radial hysteresis (mm) across ring boundaries to prevent flicker. */
const VERSION_HYSTERESIS_MM = 3.0;
/** Max frame-to-frame jump (mm) allowed if MediaPipe momentarily flips handedness on the same trackId. */
const VERSION_SAME_TRACK_FLIP_MAX_MM = 35;
/** Max continuity jump (mm) used only when triggerHand was Unknown at activation. */
const VERSION_UNKNOWN_HAND_CONTINUITY_MM = 65;

const LAYERS_BTN = CARD_BUTTONS.find((b) => b.id === "delete")!;
const LAYERS_BTN_CX = LAYERS_BTN.x + LAYERS_BTN.w * 0.5;
const LAYERS_BTN_CY = LAYERS_BTN.y + LAYERS_BTN.h * 0.5;

export type CardVersionEntry = {
  /** 0 for the single live physical sketch layer (nearest layer), 1..N for generated/captured layers. */
  index: number;
  /** Null for the live physical sketch layer, otherwise generated/captured content. */
  content: CapturedCardContent | null;
  /** Short HUD tag ("SKETCH", "SCAN", "ADD SCAN", "PIXEL", "SEGMENT"). */
  label: string;
  /** Optional voice prompt snippet for rendered layers. */
  prompt?: string;
  createdAtMs: number;
};

export type CardVersionHistory = {
  markerId: number;
  /** Always starts with index 0 = the single live sketch layer (nearest layer on the radial menu). */
  versions: CardVersionEntry[];
  /** Currently active layer index in `versions`. */
  activeIndex: number;
};

function createSketchEntry(): CardVersionEntry {
  return {
    index: 0,
    content: null,
    label: "SKETCH",
    createdAtMs: 0,
  };
}

/**
 * Per-card non-destructive layer/version store.
 * Layer 0 is the single live sketch layer (nearest layer); all other layers are generated or captured.
 */
export class CardVersionStore {
  private histories = new Map<number, CardVersionHistory>();

  getHistory(markerId: number): CardVersionHistory {
    let history = this.histories.get(markerId);
    if (!history) {
      history = {
        markerId,
        versions: [createSketchEntry()],
        activeIndex: 0,
      };
      this.histories.set(markerId, history);
    }
    return history;
  }

  peekHistory(markerId: number): CardVersionHistory | undefined {
    return this.histories.get(markerId);
  }

  getActiveEntry(markerId: number): CardVersionEntry {
    const history = this.histories.get(markerId);
    if (!history) return createSketchEntry();
    return history.versions[history.activeIndex] ?? history.versions[0];
  }

  getActiveContent(markerId: number): CapturedCardContent | null {
    return this.getActiveEntry(markerId).content;
  }

  /**
   * Return the version that should be traced if the user launches Trace Mode:
   * prefers the currently active layer if non-empty, otherwise falls back to the latest non-empty layer.
   */
  getTraceableEntry(markerId: number): CardVersionEntry | null {
    const history = this.histories.get(markerId);
    if (!history) return null;
    const active = history.versions[history.activeIndex];
    if (active?.content) return active;
    for (let i = history.versions.length - 1; i >= 0; i--) {
      if (history.versions[i].content) return history.versions[i];
    }
    return null;
  }

  hasSavedVersions(markerId: number): boolean {
    const history = this.histories.get(markerId);
    return Boolean(history && history.versions.length > 1);
  }

  markerIds(): number[] {
    const ids: number[] = [];
    for (const [id, history] of this.histories) {
      if (history.versions.length > 1) ids.push(id);
    }
    return ids;
  }

  pushVersion(
    markerId: number,
    content: CapturedCardContent,
    label: string,
    opts?: { prompt?: string; autoSelect?: boolean },
  ): CardVersionEntry {
    const history = this.getHistory(markerId);
    const entry: CardVersionEntry = {
      index: history.versions.length,
      content,
      label,
      prompt: opts?.prompt?.trim() || undefined,
      createdAtMs: content.capturedAtMs,
    };
    history.versions.push(entry);
    if (opts?.autoSelect !== false) {
      history.activeIndex = entry.index;
    }
    return entry;
  }

  selectVersion(markerId: number, index: number): CardVersionEntry {
    const history = this.getHistory(markerId);
    const clamped = Math.max(0, Math.min(history.versions.length - 1, Math.round(index)));
    history.activeIndex = clamped;
    return history.versions[clamped];
  }

  /** Remove all captured/generated layers for a card, effectively resetting it to initial SKETCH state. */
  clearVersions(markerId: number): number {
    const history = this.histories.get(markerId);
    const removed = history ? Math.max(0, history.versions.length - 1) : 0;
    this.histories.delete(markerId);
    return removed;
  }
}

export type RadialStop =
  | { kind: "noop"; innerMm: number; outerMm: number }
  | { kind: "trace"; innerMm: number; outerMm: number }
  | { kind: "version"; versionIndex: number; innerMm: number; outerMm: number }
  | { kind: "clear"; innerMm: number; outerMm: number };

export type VersionRingLayout = {
  stops: RadialStop[];
  /** Outer radii (mm) of each boundary circle between consecutive stops. */
  boundariesMm: number[];
  /** Visual outer radius (mm) for the outermost band highlight. */
  outermostVisualMm: number;
};

/**
 * Build the concentric radial stop layout centered on the Layers button:
 *   Stop 0: no-op / close zone (0 .. VERSION_NOOP_RADIUS_MM)
 *   Stop 1: Tracing Mode (1st stop outside no-op, when `hasTrace` is true)
 *   Nearest layer stop: v0 ("SKETCH")
 *   Subsequent layer stops: captured/generated layers ordered most recent (v{N-1}) -> oldest (v1)
 *   Outermost stop: "CLEAR ALL" (removes all layers and resets the card to initial state)
 */
export function buildVersionRingLayout(totalCount: number, hasTrace: boolean): VersionRingLayout {
  const n = Math.max(1, totalCount);
  const stops: RadialStop[] = [];
  const boundariesMm: number[] = [];

  // Stop 0: No-op / Close zone
  let cursor = VERSION_NOOP_RADIUS_MM;
  stops.push({ kind: "noop", innerMm: 0, outerMm: cursor });
  boundariesMm.push(cursor);

  // Stop 1: 1st stop outside no-op is Tracing Mode (whenever card has traceable imagery)
  if (hasTrace) {
    const next = cursor + VERSION_TRACE_BAND_MM;
    stops.push({ kind: "trace", innerMm: cursor, outerMm: next });
    cursor = next;
    boundariesMm.push(cursor);
  }

  const stepMm = VERSION_STEP_MM;

  // Nearest layer stop: live physical SKETCH (index 0)
  stops.push({ kind: "version", versionIndex: 0, innerMm: cursor, outerMm: cursor + stepMm });
  cursor += stepMm;
  boundariesMm.push(cursor);

  // Subsequent layer stops: all captured/generated layers ordered most recent (v{N-1}) -> oldest (v1)
  for (let versionIndex = n - 1; versionIndex >= 1; versionIndex--) {
    stops.push({ kind: "version", versionIndex, innerMm: cursor, outerMm: cursor + stepMm });
    cursor += stepMm;
    boundariesMm.push(cursor);
  }

  // Outermost stop: special CLEAR ALL reset action
  stops.push({ kind: "clear", innerMm: cursor, outerMm: Number.POSITIVE_INFINITY });

  const outermostVisualMm = cursor + stepMm;
  return { stops, boundariesMm, outermostVisualMm };
}

function resolveStopIndex(distMm: number, layout: VersionRingLayout, currentStopIdx: number): number {
  const { boundariesMm, stops } = layout;
  let rawIdx = 0;
  while (rawIdx < boundariesMm.length && distMm >= boundariesMm[rawIdx]) {
    rawIdx++;
  }
  const clampedCur = Math.max(0, Math.min(stops.length - 1, currentStopIdx));
  if (rawIdx === clampedCur) return clampedCur;

  if (rawIdx > clampedCur) {
    const boundary = boundariesMm[clampedCur];
    return distMm >= boundary + VERSION_HYSTERESIS_MM ? rawIdx : clampedCur;
  } else {
    const boundary = boundariesMm[clampedCur - 1];
    return distMm <= boundary - VERSION_HYSTERESIS_MM ? rawIdx : clampedCur;
  }
}

export type VersionSession = {
  markerId: number;
  startedAtMs: number;
  /** Handedness of the finger that triggered the Layers menu — only this finger may select layers. */
  triggerHand: Handedness;
  /** Persistent tracker ID of the triggering finger (from HandOneEuroFilter when active). */
  triggerTrackId: number | null;
  /** Last known desk mm position of the triggering finger for continuity. */
  lastTrackedFingerMm: [number, number] | null;
  /** Committed version index before opening the Layers radial menu. */
  initialActiveIndex: number;
  /** Version index currently rendered directly on the card (updates once finger stabilizes on a stop). */
  previewIndex: number;
  /** Non-empty version index that Stop 1 (Tracing Mode) will launch. */
  traceTargetIndex: number | null;
  /** Becomes true once the finger moves outside the inner no-op zone (or lifts). */
  hasLeftNoOp: boolean;
  /** Index into `buildVersionRingLayout().stops` where the fingertip currently sits. */
  currentStopIdx: number;
  /** Stabilization anchor in desk mm; resets whenever finger drifts > VERSION_STABLE_RADIUS_MM. */
  stableAnchorMm: [number, number] | null;
  /** Timestamp when fingertip entered its current stability anchor. */
  stableSinceMs: number;
  /** True once finger has stayed within VERSION_STABLE_RADIUS_MM for >= VERSION_STABILIZE_MS. */
  isStable: boolean;
  /** Last frame timestamp a fingertip was tracked (for dropout grace). */
  lastFingerSeenMs: number;
  /** Normalized [0..1] dwell progress on the stabilized stop. */
  dwellProgress: number;
  /** Anchor center of the Layers button in top-down desk mm. */
  buttonCenterMm: [number, number] | null;
  /** Current fingertip position in top-down desk mm. */
  fingerMm: [number, number] | null;
  /** Current distance (mm) from finger to Layers button center. */
  distanceMm: number | null;
};

export type VersionStepOutcome = {
  committed: boolean;
  action: "select" | "trace" | "clear" | "close" | null;
  selectedIndex: number;
  layout: VersionRingLayout;
};

export function createVersionSession(
  markerId: number,
  activeIndex: number,
  totalCount: number,
  initialTraceIndex: number | null,
  triggerHand: Handedness,
  nowMs: number,
  view: DeskPlaneView,
  cam: ResolvedCamera,
  markerH: ArrayLike<number>,
  Hinv: ArrayLike<number> | undefined,
  hands: readonly HandDetection[],
): VersionSession {
  const clampedActive = Math.max(0, Math.min(Math.max(0, totalCount - 1), activeIndex));
  const buttonCenterMm = markerCellToDeskMm(view, markerH, LAYERS_BTN_CX, LAYERS_BTN_CY);

  // Lock onto the exact triggering finger currently on the Layers button.
  let matchedHand: HandDetection | null = null;
  let matchedMm: [number, number] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const hand of hands) {
    const mm = rawPixelToDeskMm(view, cam, hand.indexTip.x, hand.indexTip.y);
    if (!mm) continue;
    let onButton = false;
    if (Hinv) {
      const cell = pixelToMarkerCell(cam, Hinv, hand.indexTip.x, hand.indexTip.y);
      if (cell && hitTestCardButton(cell[0], cell[1])?.id === "delete") {
        onButton = true;
      }
    }
    const distMm = buttonCenterMm ? Math.hypot(mm[0] - buttonCenterMm[0], mm[1] - buttonCenterMm[1]) : 0;
    const handPenalty =
      triggerHand !== "Unknown" && hand.handedness !== "Unknown" && hand.handedness !== triggerHand ? 1000 : 0;
    const buttonPenalty = onButton ? 0 : 200;
    const score = handPenalty + buttonPenalty + distMm;
    if (score < bestScore) {
      bestScore = score;
      matchedHand = hand;
      matchedMm = mm;
    }
  }

  const resolvedHand: Handedness =
    triggerHand !== "Unknown"
      ? triggerHand
      : (matchedHand?.handedness ?? "Unknown");

  return {
    markerId,
    startedAtMs: nowMs,
    triggerHand: resolvedHand,
    triggerTrackId: matchedHand?.trackId ?? null,
    lastTrackedFingerMm: matchedMm ?? buttonCenterMm,
    initialActiveIndex: clampedActive,
    // Start inside the no-op zone: keep the card showing its current version with zero jump.
    previewIndex: clampedActive,
    traceTargetIndex: initialTraceIndex,
    hasLeftNoOp: false,
    currentStopIdx: 0,
    stableAnchorMm: null,
    stableSinceMs: nowMs,
    isStable: false,
    lastFingerSeenMs: nowMs,
    dwellProgress: 0,
    buttonCenterMm,
    fingerMm: matchedMm,
    distanceMm:
      matchedMm && buttonCenterMm
        ? Math.hypot(matchedMm[0] - buttonCenterMm[0], matchedMm[1] - buttonCenterMm[1])
        : null,
  };
}

/**
 * Resolve ONLY the finger that triggered the Layers menu — completely ignoring any other hand.
 */
function resolveTriggerFingerMm(
  session: VersionSession,
  hands: readonly HandDetection[],
  view: DeskPlaneView,
  cam: ResolvedCamera,
): [number, number] | null {
  type ProjectedHand = { hand: HandDetection; mm: [number, number] };
  const projected: ProjectedHand[] = [];
  for (const hand of hands) {
    const mm = rawPixelToDeskMm(view, cam, hand.indexTip.x, hand.indexTip.y);
    if (mm) projected.push({ hand, mm });
  }
  if (projected.length === 0) return null;

  const refMm = session.lastTrackedFingerMm ?? session.buttonCenterMm;
  const hasSameHandedness =
    session.triggerHand !== "Unknown" && projected.some((p) => p.hand.handedness === session.triggerHand);

  // 1. Exact persistent trackId match for the triggering finger.
  if (session.triggerTrackId !== null) {
    const byTrack = projected.find((p) => p.hand.trackId === session.triggerTrackId);
    if (byTrack) {
      const sameOrUnknown =
        session.triggerHand === "Unknown" ||
        byTrack.hand.handedness === "Unknown" ||
        byTrack.hand.handedness === session.triggerHand;
      if (sameOrUnknown) {
        if (session.triggerHand === "Unknown" && byTrack.hand.handedness !== "Unknown") {
          session.triggerHand = byTrack.hand.handedness;
        }
        return byTrack.mm;
      }
      // Tolerate a brief 1-frame MediaPipe handedness flicker ONLY when no other hand has
      // `triggerHand` and the tracked finger moved continuously within a tight step radius.
      if (
        !hasSameHandedness &&
        refMm &&
        Math.hypot(byTrack.mm[0] - refMm[0], byTrack.mm[1] - refMm[1]) <= VERSION_SAME_TRACK_FLIP_MAX_MM
      ) {
        return byTrack.mm;
      }
    }
  }

  // 2. Strict handedness match: ONLY the triggering hand ("Left" or "Right") can select layers.
  if (session.triggerHand !== "Unknown") {
    let best: ProjectedHand | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const p of projected) {
      if (p.hand.handedness !== session.triggerHand) continue;
      const d = refMm ? Math.hypot(p.mm[0] - refMm[0], p.mm[1] - refMm[1]) : 0;
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    if (best) {
      session.triggerTrackId = best.hand.trackId ?? null;
      return best.mm;
    }
    return null;
  }

  // 3. Fallback only if triggerHand was Unknown at activation: require tight spatial continuity.
  if (refMm) {
    let best: ProjectedHand | null = null;
    let bestDist = VERSION_UNKNOWN_HAND_CONTINUITY_MM;
    for (const p of projected) {
      const d = Math.hypot(p.mm[0] - refMm[0], p.mm[1] - refMm[1]);
      if (d <= bestDist) {
        bestDist = d;
        best = p;
      }
    }
    if (best) {
      if (best.hand.handedness !== "Unknown") {
        session.triggerHand = best.hand.handedness;
      }
      session.triggerTrackId = best.hand.trackId ?? null;
      return best.mm;
    }
  }

  return null;
}

/**
 * Advance the stabilized single-handed radial Layers selector by one frame.
 * - Stop 0: No-op zone near button; returning here after leaving closes without changes.
 * - Stop 1: Tracing Mode (1st stop outside no-op, when traceable imagery exists).
 * - Nearest layer: v0 SKETCH, then captured/generated layers ordered newest (v{N-1}) -> oldest (v1).
 * - Outermost stop: CLEAR ALL (removes all layers and resets the card to initial state).
 * - Finger must stabilize (within VERSION_STABLE_RADIUS_MM for VERSION_STABILIZE_MS) before
 *   committing, then hold steady for VERSION_DWELL_MS to commit.
 */
export function updateVersionSession(
  session: VersionSession,
  versions: readonly CardVersionEntry[],
  nowMs: number,
  view: DeskPlaneView,
  cam: ResolvedCamera,
  markerH: ArrayLike<number> | undefined,
  hands: readonly HandDetection[],
  dwellMs = VERSION_DWELL_MS,
): VersionStepOutcome {
  if (markerH) {
    session.buttonCenterMm = markerCellToDeskMm(view, markerH, LAYERS_BTN_CX, LAYERS_BTN_CY);
  }

  const totalCount = Math.max(1, versions.length);
  session.previewIndex = Math.max(0, Math.min(totalCount - 1, session.previewIndex));

  // Keep traceTargetIndex pointing at a valid non-empty version if one exists.
  if (session.traceTargetIndex !== null && !versions[session.traceTargetIndex]?.content) {
    session.traceTargetIndex = null;
  }
  if (session.traceTargetIndex === null) {
    for (let i = totalCount - 1; i >= 0; i--) {
      if (versions[i]?.content) {
        session.traceTargetIndex = i;
        break;
      }
    }
  }

  const hasTrace = session.traceTargetIndex !== null;
  const layout = buildVersionRingLayout(totalCount, hasTrace);

  // Track ONLY the triggering finger — ignore all other hands/fingers completely.
  const bestTipMm = session.buttonCenterMm ? resolveTriggerFingerMm(session, hands, view, cam) : null;
  const bestDistMm =
    bestTipMm && session.buttonCenterMm
      ? Math.hypot(bestTipMm[0] - session.buttonCenterMm[0], bestTipMm[1] - session.buttonCenterMm[1])
      : Number.POSITIVE_INFINITY;

  if (!bestTipMm || !Number.isFinite(bestDistMm)) {
    session.fingerMm = null;
    session.distanceMm = null;
    if (nowMs - session.lastFingerSeenMs > VERSION_HOVER_GRACE_MS) {
      session.stableAnchorMm = null;
      session.isStable = false;
      session.dwellProgress = 0;
    }
    return { committed: false, action: null, selectedIndex: session.previewIndex, layout };
  }

  session.lastFingerSeenMs = nowMs;
  session.lastTrackedFingerMm = bestTipMm;
  session.fingerMm = bestTipMm;
  session.distanceMm = bestDistMm;

  const stopIdx = resolveStopIndex(bestDistMm, layout, session.currentStopIdx);
  const stopChanged = stopIdx !== session.currentStopIdx;
  session.currentStopIdx = stopIdx;
  const stop = layout.stops[stopIdx];

  if (stop.kind !== "noop") {
    session.hasLeftNoOp = true;
  }

  // Render the live preview directly on the card the instant the finger enters a zone.
  if (stop.kind === "noop") {
    session.previewIndex = session.initialActiveIndex;
  } else if (stop.kind === "trace" && session.traceTargetIndex !== null) {
    session.previewIndex = session.traceTargetIndex;
  } else if (stop.kind === "version") {
    session.previewIndex = stop.versionIndex;
    if (versions[stop.versionIndex]?.content) {
      session.traceTargetIndex = stop.versionIndex;
    }
  } else if (stop.kind === "clear") {
    session.previewIndex = 0;
  }

  // Finger stabilization check: must stay within VERSION_STABLE_RADIUS_MM on the same stop to trigger a commit.
  if (stopChanged || !session.stableAnchorMm) {
    session.stableAnchorMm = bestTipMm;
    session.stableSinceMs = nowMs;
    session.isStable = false;
    session.dwellProgress = 0;
    return { committed: false, action: null, selectedIndex: session.previewIndex, layout };
  }

  const driftMm = Math.hypot(
    bestTipMm[0] - session.stableAnchorMm[0],
    bestTipMm[1] - session.stableAnchorMm[1],
  );
  if (driftMm > VERSION_STABLE_RADIUS_MM) {
    session.stableAnchorMm = bestTipMm;
    session.stableSinceMs = nowMs;
    session.isStable = false;
    session.dwellProgress = 0;
    return { committed: false, action: null, selectedIndex: session.previewIndex, layout };
  }

  const stableElapsed = Math.max(0, nowMs - session.stableSinceMs);
  if (stableElapsed < VERSION_STABILIZE_MS) {
    session.isStable = false;
    session.dwellProgress = 0;
    return { committed: false, action: null, selectedIndex: session.previewIndex, layout };
  }

  // Finger is stabilized: advance dwell toward committing the stop.
  session.isStable = true;

  if (stop.kind === "noop") {
    if (!session.hasLeftNoOp) {
      session.dwellProgress = 0;
      return { committed: false, action: null, selectedIndex: session.previewIndex, layout };
    }
    const dwellElapsed = stableElapsed - VERSION_STABILIZE_MS;
    session.dwellProgress = dwellMs > 0 ? Math.min(1, dwellElapsed / dwellMs) : 1;
    if (dwellElapsed >= dwellMs) {
      return { committed: true, action: "close", selectedIndex: session.initialActiveIndex, layout };
    }
    return { committed: false, action: null, selectedIndex: session.previewIndex, layout };
  }

  if (stop.kind === "trace" && session.traceTargetIndex !== null) {
    const dwellElapsed = stableElapsed - VERSION_STABILIZE_MS;
    session.dwellProgress = dwellMs > 0 ? Math.min(1, dwellElapsed / dwellMs) : 1;
    if (dwellElapsed >= dwellMs) {
      return { committed: true, action: "trace", selectedIndex: session.traceTargetIndex, layout };
    }
    return { committed: false, action: null, selectedIndex: session.previewIndex, layout };
  }

  if (stop.kind === "version") {
    const dwellElapsed = stableElapsed - VERSION_STABILIZE_MS;
    session.dwellProgress = dwellMs > 0 ? Math.min(1, dwellElapsed / dwellMs) : 1;
    if (dwellElapsed >= dwellMs) {
      return { committed: true, action: "select", selectedIndex: stop.versionIndex, layout };
    }
  }

  if (stop.kind === "clear") {
    const dwellElapsed = stableElapsed - VERSION_STABILIZE_MS;
    session.dwellProgress = dwellMs > 0 ? Math.min(1, dwellElapsed / dwellMs) : 1;
    if (dwellElapsed >= dwellMs) {
      return { committed: true, action: "clear", selectedIndex: 0, layout };
    }
  }

  return { committed: false, action: null, selectedIndex: session.previewIndex, layout };
}
