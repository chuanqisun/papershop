/*
 * Card Version History & Single-Handed Dwell HUD Version Selector.
 *
 * - Each card maintains an ordered history of content versions starting at index 0 ("empty",
 *   the initial state showing live physical pen ink) followed by every scanned or AI-rendered
 *   version added to the card.
 * - Dwelling one index finger on the 5th (Versions / Delete) button opens a persistent
 *   floating HUD menu anchored above/below the card. The triggering finger can then leave
 *   the button; the user selects any version (including "empty") by dwelling their index
 *   finger directly on that version's tile for 1000 ms.
 */

import type { HandDetection } from "../cv/hand.ts";
import type { ResolvedCamera } from "../cv/tracker.ts";
import type { CapturedCardContent } from "./capture.ts";
import { type DeskPlaneView, deskMmToScreen, markerCellToDeskMm, rawPixelToDeskMm } from "./desk.ts";
import { CARD_BUTTONS, CARD_GRID, hitTestCardButton, pixelToMarkerCell } from "./layout.ts";

/** Required dwell duration (ms) on a version tile to select it. */
export const VERSION_DWELL_MS = 1000;
/** Grace period (ms) to tolerate transient 1-2 frame hand-tracking dropouts without resetting dwell. */
const VERSION_HOVER_GRACE_MS = 180;
const MAX_TILES_PER_ROW = 6;

const VERSION_BTN = CARD_BUTTONS.find((b) => b.id === "delete")!;
const VERSION_BTN_CX = VERSION_BTN.x + VERSION_BTN.w * 0.5;
const VERSION_BTN_CY = VERSION_BTN.y + VERSION_BTN.h * 0.5;

export type CardVersionEntry = {
  /** 0 for the initial "empty" state, 1..N for scanned/rendered versions. */
  index: number;
  /** Null for "empty", otherwise the card's captured or rendered content. */
  content: CapturedCardContent | null;
  /** Short HUD tag ("EMPTY", "SCAN", "ADD SCAN", "PIXEL"). */
  label: string;
  /** Optional voice prompt snippet for rendered versions. */
  prompt?: string;
  createdAtMs: number;
};

export type CardVersionHistory = {
  markerId: number;
  /** Always starts with index 0 = initial "empty" state. */
  versions: CardVersionEntry[];
  /** Currently active version index in `versions`. */
  activeIndex: number;
};

function createEmptyEntry(): CardVersionEntry {
  return {
    index: 0,
    content: null,
    label: "EMPTY",
    createdAtMs: 0,
  };
}

/**
 * Per-card non-destructive version store. Version 0 is always "empty" (initial state).
 */
export class CardVersionStore {
  private histories = new Map<number, CardVersionHistory>();

  getHistory(markerId: number): CardVersionHistory {
    let history = this.histories.get(markerId);
    if (!history) {
      history = {
        markerId,
        versions: [createEmptyEntry()],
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
    if (!history) return createEmptyEntry();
    return history.versions[history.activeIndex] ?? history.versions[0];
  }

  getActiveContent(markerId: number): CapturedCardContent | null {
    return this.getActiveEntry(markerId).content;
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
}

export type ScreenBox = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
};

export type VersionHudTile = {
  versionIndex: number;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type VersionHudLayout = {
  hudX: number;
  hudY: number;
  hudW: number;
  hudH: number;
  tileW: number;
  tileH: number;
  gap: number;
  cols: number;
  rows: number;
  totalCount: number;
  tiles: VersionHudTile[];
};

export type VersionSession = {
  markerId: number;
  startedAtMs: number;
  /** The card's committed version index when the HUD opened. */
  activeIndex: number;
  /** Version tile index currently being hovered for dwell selection, or null. */
  hoveredIndex: number | null;
  /** Timestamp when continuous dwell on `hoveredIndex` began. */
  hoverStartedAtMs: number;
  /** Last frame timestamp `hoveredIndex` was directly hit (for dropout grace). */
  hoverLastSeenMs: number;
  /** Normalized [0..1] dwell progress toward VERSION_DWELL_MS on `hoveredIndex`. */
  dwellProgress: number;
  /** True once the triggering finger has left the Versions button after opening the HUD. */
  triggerButtonReleased: boolean;
  /** Latest screen coordinates of the hovering fingertip, or null. */
  cursorScreen: [number, number] | null;
  /** Anchor position of the Versions button in desk mm (for visual connector). */
  buttonCenterMm: [number, number] | null;
  /** Frozen card screen bounding box captured when the session opened so the HUD stays steady. */
  anchorCardBox: ScreenBox | null;
};

export type VersionStepOutcome = {
  /** True once a version tile has been dwelled on for >= dwellMs. */
  committed: boolean;
  /** Selected version index when `committed` is true, else current `activeIndex`. */
  selectedIndex: number;
  layout: VersionHudLayout;
};

function computeCardScreenBox(view: DeskPlaneView, markerH: ArrayLike<number>): ScreenBox | null {
  const c0 = markerCellToDeskMm(view, markerH, 0, 0);
  const c1 = markerCellToDeskMm(view, markerH, CARD_GRID.W, 0);
  const c2 = markerCellToDeskMm(view, markerH, CARD_GRID.W, CARD_GRID.H);
  const c3 = markerCellToDeskMm(view, markerH, 0, CARD_GRID.H);
  if (!c0 || !c1 || !c2 || !c3) return null;
  const s0 = deskMmToScreen(view, c0[0], c0[1]);
  const s1 = deskMmToScreen(view, c1[0], c1[1]);
  const s2 = deskMmToScreen(view, c2[0], c2[1]);
  const s3 = deskMmToScreen(view, c3[0], c3[1]);
  return {
    minX: Math.min(s0[0], s1[0], s2[0], s3[0]),
    minY: Math.min(s0[1], s1[1], s2[1], s3[1]),
    maxX: Math.max(s0[0], s1[0], s2[0], s3[0]),
    maxY: Math.max(s0[1], s1[1], s2[1], s3[1]),
  };
}

/**
 * Compute the screen-space grid HUD layout so every version tile is directly visible and
 * comfortably sized for single-finger dwell selection.
 */
export function computeVersionHudLayout(
  view: DeskPlaneView,
  totalCount: number,
  anchorCardBox: ScreenBox | null,
): VersionHudLayout {
  const count = Math.max(1, totalCount);
  const rows = Math.max(1, Math.ceil(count / MAX_TILES_PER_ROW));
  const cols = Math.ceil(count / rows);

  const margin = 14;
  const padX = 12;
  const gap = 8;
  const headerH = 26;
  const footerH = 22;
  const padBottom = 10;

  const maxHudW = Math.max(260, view.canvasW - margin * 2);
  const maxGridH = Math.max(110, view.canvasH - margin * 2 - headerH - footerH - padBottom);
  const availForCols = maxHudW - padX * 2 - gap * Math.max(0, cols - 1);
  const maxTileWByWidth = Math.floor(availForCols / Math.max(1, cols));
  const maxTileHByHeight = Math.floor((maxGridH - gap * Math.max(0, rows - 1)) / rows);
  const maxTileWByHeight = Math.floor(maxTileHByHeight / 1.12);

  const tileW = Math.min(104, Math.max(58, Math.min(maxTileWByWidth, maxTileWByHeight)));
  const tileH = Math.round(tileW * 1.12);
  const gridW = cols * tileW + Math.max(0, cols - 1) * gap;
  const gridH = rows * tileH + Math.max(0, rows - 1) * gap;
  const hudW = Math.min(maxHudW, Math.max(320, gridW + padX * 2));
  const hudH = headerH + gridH + footerH + padBottom;

  let hudX: number;
  let hudY: number;
  if (anchorCardBox) {
    const cardCx = (anchorCardBox.minX + anchorCardBox.maxX) * 0.5;
    hudX = Math.round(Math.max(margin, Math.min(view.canvasW - margin - hudW, cardCx - hudW * 0.5)));
    const aboveY = anchorCardBox.minY - hudH - 18;
    const belowY = anchorCardBox.maxY + 18;
    if (aboveY >= margin) {
      hudY = Math.round(aboveY);
    } else if (belowY + hudH <= view.canvasH - margin) {
      hudY = Math.round(belowY);
    } else {
      hudY = Math.round(Math.max(margin, Math.min(view.canvasH - margin - hudH, margin)));
    }
  } else {
    hudX = Math.round((view.canvasW - hudW) * 0.5);
    hudY = margin;
  }

  const gridStartY = hudY + headerH;
  const tiles: VersionHudTile[] = [];
  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const rowItems = Math.min(cols, count - row * cols);
    const rowW = rowItems * tileW + Math.max(0, rowItems - 1) * gap;
    const rowStartX = hudX + Math.round((hudW - rowW) * 0.5);
    tiles.push({
      versionIndex: i,
      x: rowStartX + col * (tileW + gap),
      y: gridStartY + row * (tileH + gap),
      w: tileW,
      h: tileH,
    });
  }

  return {
    hudX,
    hudY,
    hudW,
    hudH,
    tileW,
    tileH,
    gap,
    cols,
    rows,
    totalCount: count,
    tiles,
  };
}

export function createVersionSession(
  markerId: number,
  activeIndex: number,
  nowMs: number,
  view: DeskPlaneView,
  markerH: ArrayLike<number>,
): VersionSession {
  return {
    markerId,
    startedAtMs: nowMs,
    activeIndex: Math.max(0, activeIndex),
    hoveredIndex: null,
    hoverStartedAtMs: 0,
    hoverLastSeenMs: 0,
    dwellProgress: 0,
    triggerButtonReleased: false,
    cursorScreen: null,
    buttonCenterMm: markerCellToDeskMm(view, markerH, VERSION_BTN_CX, VERSION_BTN_CY),
    anchorCardBox: computeCardScreenBox(view, markerH),
  };
}

/**
 * Advance a single-handed VersionSession by one frame.
 * Once opened, the triggering finger can leave the button and the menu stays open until the user
 * dwells their index finger on any version tile for `dwellMs` (default 1000 ms).
 */
export function updateVersionSession(
  session: VersionSession,
  totalCount: number,
  nowMs: number,
  view: DeskPlaneView,
  cam: ResolvedCamera,
  markerH: ArrayLike<number> | undefined,
  Hinv: ArrayLike<number> | undefined,
  hands: readonly HandDetection[],
  stillOnTriggerButton: boolean,
  dwellMs = VERSION_DWELL_MS,
): VersionStepOutcome {
  if (markerH) {
    session.buttonCenterMm = markerCellToDeskMm(view, markerH, VERSION_BTN_CX, VERSION_BTN_CY);
  }
  if (!stillOnTriggerButton) {
    session.triggerButtonReleased = true;
  }

  const layout = computeVersionHudLayout(view, totalCount, session.anchorCardBox);
  if (session.hoveredIndex !== null && session.hoveredIndex >= layout.totalCount) {
    session.hoveredIndex = null;
    session.dwellProgress = 0;
  }

  // Hit-test any visible hand's index fingertip directly against the HUD version tiles.
  let hitTileIndex: number | null = null;
  let hitCursor: [number, number] | null = null;
  const hitPad = 3;

  for (const hand of hands) {
    // If the triggering finger has not yet left the Versions button, ignore it for tile hits
    // in case a tight viewport forced the HUD to overlap the card edge.
    if (!session.triggerButtonReleased && Hinv) {
      const cell = pixelToMarkerCell(cam, Hinv, hand.indexTip.x, hand.indexTip.y);
      if (cell && hitTestCardButton(cell[0], cell[1])?.id === "delete") {
        continue;
      }
    }

    const mm = rawPixelToDeskMm(view, cam, hand.indexTip.x, hand.indexTip.y);
    if (!mm) continue;
    const screen = deskMmToScreen(view, mm[0], mm[1]);
    const [fx, fy] = screen;

    for (const tile of layout.tiles) {
      if (
        fx >= tile.x - hitPad &&
        fx <= tile.x + tile.w + hitPad &&
        fy >= tile.y - hitPad &&
        fy <= tile.y + tile.h + hitPad
      ) {
        hitTileIndex = tile.versionIndex;
        hitCursor = screen;
        break;
      }
    }
    if (hitTileIndex !== null) break;
  }

  session.cursorScreen = hitCursor;

  if (hitTileIndex !== null) {
    if (session.hoveredIndex !== hitTileIndex) {
      session.hoveredIndex = hitTileIndex;
      session.hoverStartedAtMs = nowMs;
      session.hoverLastSeenMs = nowMs;
      session.dwellProgress = 0;
    } else {
      session.hoverLastSeenMs = nowMs;
      const elapsed = Math.max(0, nowMs - session.hoverStartedAtMs);
      session.dwellProgress = dwellMs > 0 ? Math.min(1, elapsed / dwellMs) : 1;
      if (elapsed >= dwellMs) {
        return {
          committed: true,
          selectedIndex: hitTileIndex,
          layout,
        };
      }
    }
  } else if (session.hoveredIndex !== null && nowMs - session.hoverLastSeenMs > VERSION_HOVER_GRACE_MS) {
    session.hoveredIndex = null;
    session.dwellProgress = 0;
  }

  return {
    committed: false,
    selectedIndex: session.activeIndex,
    layout,
  };
}
