/*
 * Dwell-based hover controller for paper card buttons.
 *
 * When an index fingertip stays inside a button for > dwellMs (default 1000 ms),
 * emits a single CardButtonEvent and latches until the finger leaves the button.
 * Includes a short dropout grace window so 1-2 missed CV frames don't reset progress.
 */

import type { Handedness } from "../cv/hand.ts";
import type { CardButtonId } from "./layout.ts";

export type ButtonHoverSample = {
  markerId: number;
  button: CardButtonId;
  hand: Handedness;
  /** Optional per-button dwell override (ms), e.g. 3000 ms for destructive actions. */
  dwellMs?: number;
};

export type CardButtonEvent = {
  markerId: number;
  button: CardButtonId;
  hand: Handedness;
  timestampMs: number;
};

export type HoverState = {
  markerId: number;
  button: CardButtonId;
  hand: Handedness;
  elapsedMs: number;
  /** Required dwell duration (ms) for this hover target. */
  dwellMs: number;
  /** Normalized dwell progress in [0, 1]. */
  progress: number;
  /** True once the > dwellMs event has fired for the current hover. */
  triggered: boolean;
  /** Timestamp when triggered (for brief UI flash), or 0 if not yet triggered. */
  triggeredAtMs: number;
};

export type HoverControllerOptions = {
  /** Required hover duration in milliseconds before triggering (default 1000). */
  dwellMs?: number;
  /** Grace period (ms) to tolerate transient hand/marker dropouts without resetting (default 180). */
  graceMs?: number;
};

type Entry = {
  markerId: number;
  button: CardButtonId;
  hand: Handedness;
  dwellMs: number;
  startedAtMs: number;
  lastSeenMs: number;
  triggered: boolean;
  triggeredAtMs: number;
};

export class ButtonHoverController {
  dwellMs: number;
  graceMs: number;
  private entries = new Map<string, Entry>();

  constructor(options: HoverControllerOptions = {}) {
    this.dwellMs = options.dwellMs ?? 1000;
    this.graceMs = options.graceMs ?? 180;
  }

  reset(): void {
    this.entries.clear();
  }

  /**
   * Advance hover state for the current frame.
   * Returns any newly triggered CardButtonEvents (each fires once per continuous dwell > dwellMs)
   * plus the active hover states for rendering progress feedback.
   */
  update(samples: readonly ButtonHoverSample[], nowMs: number): { events: CardButtonEvent[]; active: HoverState[] } {
    const events: CardButtonEvent[] = [];
    const seenKeys = new Set<string>();

    for (const s of samples) {
      const key = `${s.markerId}:${s.button}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const requiredDwellMs = s.dwellMs ?? this.dwellMs;
      let entry = this.entries.get(key);
      if (!entry) {
        entry = {
          markerId: s.markerId,
          button: s.button,
          hand: s.hand,
          dwellMs: requiredDwellMs,
          startedAtMs: nowMs,
          lastSeenMs: nowMs,
          triggered: false,
          triggeredAtMs: 0,
        };
        this.entries.set(key, entry);
      } else {
        entry.lastSeenMs = nowMs;
        entry.hand = s.hand;
        entry.dwellMs = requiredDwellMs;
      }

      const elapsed = nowMs - entry.startedAtMs;
      if (!entry.triggered && elapsed > entry.dwellMs) {
        entry.triggered = true;
        entry.triggeredAtMs = nowMs;
        events.push({
          markerId: entry.markerId,
          button: entry.button,
          hand: entry.hand,
          timestampMs: nowMs,
        });
      }
    }

    // Expire entries that have not been hovered beyond the grace window.
    const active: HoverState[] = [];
    for (const [key, entry] of this.entries) {
      if (!seenKeys.has(key) && nowMs - entry.lastSeenMs > this.graceMs) {
        this.entries.delete(key);
        continue;
      }
      const elapsedMs = Math.max(0, nowMs - entry.startedAtMs);
      active.push({
        markerId: entry.markerId,
        button: entry.button,
        hand: entry.hand,
        elapsedMs,
        dwellMs: entry.dwellMs,
        progress: entry.dwellMs > 0 ? Math.min(1, elapsedMs / entry.dwellMs) : 1,
        triggered: entry.triggered,
        triggeredAtMs: entry.triggeredAtMs,
      });
    }

    return { events, active };
  }
}
