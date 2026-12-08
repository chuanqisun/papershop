/*
 * Manual Camera Focus & Exposure HUD for Paper Card CV UI.
 *
 * - Always keeps focusMode and exposureMode in "manual" whenever supported by the active track.
 * - Renders a freely positionable reticle over the desk stage flanked by minimalist vertical
 *   meters for Focus (left) and Exposure (right), plus a minimalist Sharpness bar meter (top)
 *   and a 64-bin Luminance Histogram (bottom).
 * - Mouse-wheel / trackpad scrolling over a meter adjusts strictly 1 smallest hardware unit
 *   (capability.step) at a time with accumulation & cooldown gating to prevent jumping.
 */

import type { ResolvedCamera } from "../cv/tracker.ts";
import { type DeskPlaneView, screenToRawVideo } from "./desk.ts";

export type CameraControlKey = "focusDistance" | "exposureTime";
type CameraModeKey = "focusMode" | "exposureMode";

type CapabilityRange = {
  min: number;
  max: number;
  step?: number;
};

type ExtendedCapabilities = MediaTrackCapabilities & {
  focusMode?: string[];
  focusDistance?: CapabilityRange;
  exposureMode?: string[];
  exposureTime?: CapabilityRange;
};

type ExtendedSettings = MediaTrackSettings & {
  focusMode?: string;
  focusDistance?: number;
  exposureMode?: string;
  exposureTime?: number;
};

type ControlMeta = {
  key: CameraControlKey;
  modeKey: CameraModeKey;
  label: string;
  tag: string;
};

const CONTROL_META: Record<CameraControlKey, ControlMeta> = {
  focusDistance: {
    key: "focusDistance",
    modeKey: "focusMode",
    label: "Focus",
    tag: "FOC",
  },
  exposureTime: {
    key: "exposureTime",
    modeKey: "exposureMode",
    label: "Exposure",
    tag: "EXP",
  },
};

const CONTROL_KEYS: readonly CameraControlKey[] = ["focusDistance", "exposureTime"];

const RETICLE_RADIUS_PX = 56;
const HUD_GAP_PX = 12;
const HUD_MARGIN_PX = 8;
const MEASURE_INTERVAL_MS = 100;
const WHEEL_THRESHOLD_PX = 32;
const WHEEL_COOLDOWN_MS = 75;
const WHEEL_RESET_MS = 180;

type TrackSession = {
  track: MediaStreamTrack;
  caps: ExtendedCapabilities;
  baseline: ExtendedSettings;
  values: Record<string, string | number>;
  draft: Partial<Record<CameraControlKey, number>>;
  pendingValues: Partial<Record<CameraControlKey, number>>;
  flushing: boolean;
  queue: Promise<void>;
  peakSharpness: number;
};

type MeterElements = {
  key: CameraControlKey;
  root: HTMLElement;
  track: HTMLElement;
  inner: HTMLElement;
  fill: HTMLElement;
  thumb: HTMLElement;
  baseline: HTMLElement;
  readout: HTMLElement;
  valEl: HTMLElement;
};

type WheelGate = {
  acc: number;
  lastEventMs: number;
  lastStepMs: number;
};

type MeterDrag = {
  pointerId: number;
  key: CameraControlKey;
  mode: "absolute" | "relative";
  startY: number;
  startNorm: number;
  captureEl: HTMLElement;
};

type ReticleDrag = {
  pointerId: number;
  offsetX: number;
  offsetY: number;
};

export type ManualCameraHudOptions = {
  hudEl: HTMLElement;
  toggleBtn: HTMLButtonElement;
  video: HTMLVideoElement;
  getViewState: () => { view?: DeskPlaneView; cam?: ResolvedCamera };
};

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function hasRange(range: CapabilityRange | undefined): range is CapabilityRange {
  return Boolean(range && Number.isFinite(range.min) && Number.isFinite(range.max) && range.max > range.min);
}

function getSmallestUnit(range: CapabilityRange): number {
  if (range.step !== undefined && Number.isFinite(range.step) && range.step > 0) {
    return range.step;
  }
  const span = range.max - range.min;
  return span >= 100 ? 1 : span / 100;
}

function useLogScale(key: CameraControlKey, range: CapabilityRange): boolean {
  return key === "exposureTime" && range.min > 0 && range.max / range.min >= 10;
}

function snapToRange(value: number, range: CapabilityRange): number {
  let v = clamp(value, range.min, range.max);
  if (range.step !== undefined && Number.isFinite(range.step) && range.step > 0) {
    const steps = Math.round((v - range.min) / range.step);
    v = range.min + steps * range.step;
    const decimals = Math.min(6, Math.max(0, Math.ceil(-Math.log10(range.step)) + 1));
    v = Number(v.toFixed(decimals));
  }
  return clamp(v, range.min, range.max);
}

function valueToNorm(key: CameraControlKey, value: number, range: CapabilityRange): number {
  if (!Number.isFinite(value)) return 0.5;
  const clamped = clamp(value, range.min, range.max);
  if (useLogScale(key, range)) {
    return clamp(Math.log(clamped / range.min) / Math.log(range.max / range.min), 0, 1);
  }
  return clamp((clamped - range.min) / (range.max - range.min), 0, 1);
}

function normToValue(key: CameraControlKey, norm: number, range: CapabilityRange): number {
  const t = clamp(norm, 0, 1);
  const raw = useLogScale(key, range)
    ? range.min * Math.pow(range.max / range.min, t)
    : range.min + t * (range.max - range.min);
  return snapToRange(raw, range);
}

function stepBySingleUnit(current: number, dir: 1 | -1, range: CapabilityRange): number {
  const unit = getSmallestUnit(range);
  const idx = Math.round((current - range.min) / unit);
  return snapToRange(range.min + (idx + dir) * unit, range);
}

function formatControlValue(key: CameraControlKey, value: number, range: CapabilityRange | undefined): string {
  if (!Number.isFinite(value)) return "—";
  if (key === "exposureTime") {
    // WebRTC exposureTime is in 100-microsecond units (10 = 1 ms).
    const ms = value / 10;
    if (ms >= 1000) return `${Number((ms / 1000).toFixed(2))}s`;
    if (ms >= 100) return `${Math.round(ms)}ms`;
    if (ms >= 10) return `${Number(ms.toFixed(1))}ms`;
    return `${Number(ms.toFixed(2))}ms`;
  }
  const step = range?.step && range.step > 0 ? range.step : 0;
  if (step >= 1) return String(Math.round(value));
  if (step > 0) {
    const decimals = Math.min(3, Math.max(0, Math.ceil(-Math.log10(step))));
    return String(Number(value.toFixed(decimals)));
  }
  return String(Number(value.toFixed(2)));
}

function formatSharpness(score: number | null): string {
  if (score === null || !Number.isFinite(score)) return "—";
  if (score >= 100) return String(Math.round(score));
  return score.toFixed(1);
}

export class ManualCameraHud {
  private readonly hudEl: HTMLElement;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly video: HTMLVideoElement;
  private readonly getViewState: () => { view?: DeskPlaneView; cam?: ResolvedCamera };

  private readonly reticleRing: HTMLElement;
  private readonly sharpnessCard: HTMLElement;
  private readonly sharpnessValEl: HTMLElement;
  private readonly sharpnessPeakEl: HTMLElement;
  private readonly sharpnessBarFill: HTMLElement;
  private readonly histogramCard: HTMLElement;
  private readonly histogramCanvas: HTMLCanvasElement;
  private readonly histogramCtx: CanvasRenderingContext2D;
  private readonly histMeanEl: HTMLElement;
  private readonly histClipLowEl: HTMLElement;
  private readonly histClipHighEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly meters: Record<CameraControlKey, MeterElements>;

  private readonly sampleCanvas: HTMLCanvasElement;
  private readonly sampleCtx: CanvasRenderingContext2D;
  private readonly resizeObserver: ResizeObserver;

  private readonly wheelGates: Record<CameraControlKey, WheelGate> = {
    focusDistance: { acc: 0, lastEventMs: 0, lastStepMs: 0 },
    exposureTime: { acc: 0, lastEventMs: 0, lastStepMs: 0 },
  };

  private open = false;
  private session: TrackSession | null = null;
  private reticleNormX = 0.5;
  private reticleNormY = 0.5;
  private meterDrag: MeterDrag | null = null;
  private reticleDrag: ReticleDrag | null = null;
  private measureTimer: number | null = null;
  private statusTimer: number | null = null;

  constructor(options: ManualCameraHudOptions) {
    this.hudEl = options.hudEl;
    this.toggleBtn = options.toggleBtn;
    this.video = options.video;
    this.getViewState = options.getViewState;

    const q = <T extends HTMLElement>(sel: string): T => {
      const el = this.hudEl.querySelector<T>(sel);
      if (!el) throw new Error(`Missing camera HUD element: ${sel}`);
      return el;
    };

    this.reticleRing = q("#camReticleRing");
    this.sharpnessCard = q("#camSharpness");
    this.sharpnessValEl = q("#camSharpnessVal");
    this.sharpnessPeakEl = q("#camSharpnessPeak");
    this.sharpnessBarFill = q("#camSharpnessFill");
    this.histogramCard = q("#camHistogram");
    this.histogramCanvas = q<HTMLCanvasElement>("#camHistogramCanvas");
    this.histogramCtx = this.histogramCanvas.getContext("2d")!;
    this.histMeanEl = q("#camHistMean");
    this.histClipLowEl = q("#camHistClipLow");
    this.histClipHighEl = q("#camHistClipHigh");
    this.statusEl = q("#camHudStatus");

    this.meters = {
      focusDistance: {
        key: "focusDistance",
        root: q("#camMeterFocus"),
        track: q("#camFocusTrack"),
        inner: q("#camFocusTrack .cam-meter-inner"),
        fill: q("#camFocusFill"),
        thumb: q("#camFocusThumb"),
        baseline: q("#camFocusBaseline"),
        readout: q("#camFocusReadout"),
        valEl: q("#camFocusVal"),
      },
      exposureTime: {
        key: "exposureTime",
        root: q("#camMeterExposure"),
        track: q("#camExposureTrack"),
        inner: q("#camExposureTrack .cam-meter-inner"),
        fill: q("#camExposureFill"),
        thumb: q("#camExposureThumb"),
        baseline: q("#camExposureBaseline"),
        readout: q("#camExposureReadout"),
        valEl: q("#camExposureVal"),
      },
    };

    this.sampleCanvas = document.createElement("canvas");
    this.sampleCtx = this.sampleCanvas.getContext("2d", { willReadFrequently: true })!;

    this.bindEvents();
    this.resizeObserver = new ResizeObserver(() => {
      if (this.open) this.layout();
    });
    this.resizeObserver.observe(this.hudEl);

    this.syncToggleButton();
    this.syncMeters();
  }

  get isOpen(): boolean {
    return this.open;
  }

  toggle(): void {
    this.setOpen(!this.open);
  }

  setOpen(open: boolean): void {
    if (this.open === open) return;
    this.open = open;
    this.hudEl.hidden = !open;
    this.syncToggleButton();
    if (open) {
      if (this.session) this.session.peakSharpness = 0;
      this.layout();
      this.syncMeters();
      this.startMeasureLoop();
    } else {
      this.meterDrag = null;
      this.reticleDrag = null;
      this.stopMeasureLoop();
    }
  }

  /** Attach an active video track and immediately lock focus & exposure into manual mode. */
  attachTrack(track: MediaStreamTrack | undefined): void {
    this.detachTrack();
    if (!track) return;

    const caps = (track.getCapabilities?.() ?? {}) as ExtendedCapabilities;
    const settings = (track.getSettings?.() ?? {}) as ExtendedSettings;
    const session: TrackSession = {
      track,
      caps,
      baseline: { ...settings },
      values: {},
      draft: {},
      pendingValues: {},
      flushing: false,
      queue: Promise.resolve(),
      peakSharpness: 0,
    };
    this.session = session;
    this.clearStatus();

    this.enqueue(session, async () => {
      await this.enforceManualMode(session);
      if (this.session !== session || session.track.readyState !== "live") return;
      const settled = (session.track.getSettings?.() ?? {}) as ExtendedSettings;
      for (const key of CONTROL_KEYS) {
        if (Number.isFinite(settled[key])) {
          session.baseline[key] = settled[key];
        }
      }
    });

    this.syncMeters();
    if (this.open) {
      this.layout();
      this.startMeasureLoop();
    }
  }

  detachTrack(): void {
    this.session = null;
    this.meterDrag = null;
    this.stopMeasureLoop();
    this.clearStatus();
    this.resetReadouts();
    this.syncMeters();
  }

  dispose(): void {
    this.detachTrack();
    this.resizeObserver.disconnect();
  }

  /* ---- Hardware constraint pipeline (always manual) ---- */

  private isSupported(session: TrackSession | null, key: CameraControlKey): boolean {
    if (!session) return false;
    const range = session.caps[key];
    if (!hasRange(range)) return false;
    const modeKey = CONTROL_META[key].modeKey;
    const modeCaps = session.caps[modeKey];
    if (Array.isArray(modeCaps) && !modeCaps.includes("manual")) return false;
    return true;
  }

  private enqueue(session: TrackSession, task: () => Promise<void>): void {
    const next = session.queue.then(async () => {
      if (this.session !== session || session.track.readyState !== "live") return;
      await task();
      if (this.session === session && session.queue === next) {
        this.syncMeters();
      }
    });
    session.queue = next;
  }

  private async enforceManualMode(session: TrackSession): Promise<void> {
    const modeConstraint: Record<string, string> = {};
    if (session.caps.focusMode?.includes("manual")) modeConstraint.focusMode = "manual";
    if (session.caps.exposureMode?.includes("manual")) modeConstraint.exposureMode = "manual";
    const keys = Object.keys(modeConstraint);
    if (keys.length === 0) return;

    try {
      await session.track.applyConstraints({ advanced: [modeConstraint as MediaTrackConstraintSet] });
      if (this.session !== session) return;
      Object.assign(session.values, modeConstraint);
      return;
    } catch {
      // Fallback: some drivers reject switching both modes in one constraint object.
    }

    for (const modeKey of keys) {
      try {
        await session.track.applyConstraints({
          advanced: [{ [modeKey]: "manual" } as MediaTrackConstraintSet],
        });
        if (this.session !== session) return;
        session.values[modeKey] = "manual";
      } catch (err) {
        console.warn(`Could not switch ${modeKey} to manual`, err);
      }
    }
  }

  private getCurrentValue(session: TrackSession, key: CameraControlKey, settings?: ExtendedSettings): number {
    if (session.draft[key] !== undefined) return session.draft[key]!;
    const s = settings ?? ((session.track.getSettings?.() ?? {}) as ExtendedSettings);
    const val = s[key] ?? (typeof session.values[key] === "number" ? (session.values[key] as number) : undefined);
    if (val !== undefined && Number.isFinite(val)) return val;
    const range = session.caps[key];
    return hasRange(range) ? (range.min + range.max) / 2 : NaN;
  }

  private setControlValue(key: CameraControlKey, value: number): void {
    const session = this.session;
    if (!session || !this.isSupported(session, key)) return;
    const range = session.caps[key]!;
    const snapped = snapToRange(value, range);
    session.draft[key] = snapped;
    session.pendingValues[key] = snapped;
    this.syncMeters();
    this.flushPending(session);
  }

  private stepControlUnit(key: CameraControlKey, dir: 1 | -1): void {
    const session = this.session;
    if (!session || !this.isSupported(session, key)) return;
    const range = session.caps[key]!;
    const current = this.getCurrentValue(session, key);
    if (!Number.isFinite(current)) return;
    const next = stepBySingleUnit(current, dir, range);
    if (next !== current) {
      this.setControlValue(key, next);
    }
  }

  private flushPending(session: TrackSession): void {
    if (session.flushing) return;
    session.flushing = true;
    this.enqueue(session, async () => {
      try {
        while (
          this.session === session &&
          session.track.readyState === "live" &&
          Object.keys(session.pendingValues).length > 0
        ) {
          const batch = { ...session.pendingValues };
          session.pendingValues = {};

          const nextValues: Record<string, string | number> = { ...session.values };
          const modeSet: Record<string, string> = {};
          for (const key of Object.keys(batch) as CameraControlKey[]) {
            const val = batch[key];
            if (val === undefined) continue;
            const modeKey = CONTROL_META[key].modeKey;
            if (session.caps[modeKey]?.includes("manual")) {
              nextValues[modeKey] = "manual";
              modeSet[modeKey] = "manual";
            }
            nextValues[key] = val;
          }

          try {
            await session.track.applyConstraints({ advanced: [nextValues as MediaTrackConstraintSet] });
            if (this.session !== session) return;
            session.values = nextValues;
            this.clearStatus();
          } catch (err) {
            let recovered = false;
            if (Object.keys(modeSet).length > 0) {
              try {
                await session.track.applyConstraints({
                  advanced: [{ ...session.values, ...modeSet } as MediaTrackConstraintSet],
                });
                await session.track.applyConstraints({ advanced: [nextValues as MediaTrackConstraintSet] });
                if (this.session !== session) return;
                session.values = nextValues;
                this.clearStatus();
                recovered = true;
              } catch (retryErr) {
                console.warn("Manual camera constraint retry failed", retryErr);
              }
            }
            if (!recovered && this.session === session) {
              const names = (Object.keys(batch) as CameraControlKey[])
                .map((k) => CONTROL_META[k].label)
                .join(" & ");
              this.showStatus(`${names} rejected by camera`);
              console.warn(err);
            }
          }
        }
      } finally {
        session.flushing = false;
        for (const key of CONTROL_KEYS) {
          if (this.meterDrag?.key !== key && !(key in session.pendingValues)) {
            delete session.draft[key];
          }
        }
      }
    });
  }

  /* ---- UI state & layout ---- */

  private syncToggleButton(): void {
    this.toggleBtn.setAttribute("aria-pressed", String(this.open));
    this.toggleBtn.classList.toggle("active", this.open);
    this.toggleBtn.textContent = this.open ? "Camera: On" : "Camera";
  }

  private showStatus(msg: string): void {
    this.statusEl.textContent = msg;
    this.statusEl.hidden = false;
    if (this.statusTimer !== null) window.clearTimeout(this.statusTimer);
    this.statusTimer = window.setTimeout(() => {
      this.statusEl.hidden = true;
      this.statusTimer = null;
    }, 3200);
  }

  private clearStatus(): void {
    if (this.statusTimer !== null) {
      window.clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }
    this.statusEl.textContent = "";
    this.statusEl.hidden = true;
  }

  private resetReadouts(): void {
    this.sharpnessValEl.textContent = "—";
    this.sharpnessValEl.classList.remove("at-peak");
    this.sharpnessPeakEl.textContent = "PK —";
    this.sharpnessBarFill.style.width = "0%";
    this.sharpnessBarFill.classList.remove("at-peak");
    this.histMeanEl.textContent = "—";
    this.histClipLowEl.hidden = true;
    this.histClipHighEl.hidden = true;
    this.histogramCtx.clearRect(0, 0, this.histogramCanvas.width, this.histogramCanvas.height);
  }

  private syncMeters(settingsOverride?: ExtendedSettings): void {
    const session = this.session;
    const settings = settingsOverride ?? ((session?.track.getSettings?.() ?? {}) as ExtendedSettings);

    for (const key of CONTROL_KEYS) {
      const m = this.meters[key];
      const meta = CONTROL_META[key];
      const supported = this.isSupported(session, key);
      const range = session?.caps[key];

      m.root.dataset.disabled = String(!supported);
      m.root.dataset.active = String(this.meterDrag?.key === key);
      m.track.setAttribute("aria-disabled", String(!supported));
      m.track.tabIndex = supported ? 0 : -1;

      if (!session || !supported || !hasRange(range)) {
        m.valEl.textContent = session ? "N/A" : "—";
        m.fill.style.height = "0%";
        m.thumb.style.bottom = "0%";
        m.baseline.hidden = true;
        const msg = session
          ? `${meta.label} is not supported in manual mode on this camera`
          : `Start camera to adjust ${meta.label.toLowerCase()}`;
        m.root.title = msg;
        continue;
      }

      const val = this.getCurrentValue(session, key, settings);
      if (session.baseline[key] === undefined && settings[key] !== undefined && Number.isFinite(settings[key])) {
        session.baseline[key] = settings[key];
      }
      const norm = valueToNorm(key, val, range);
      const pct = `${(norm * 100).toFixed(2)}%`;
      m.fill.style.height = pct;
      m.thumb.style.bottom = pct;

      const base = session.baseline[key];
      if (base !== undefined && Number.isFinite(base)) {
        const baseNorm = valueToNorm(key, base, range);
        m.baseline.hidden = false;
        m.baseline.style.bottom = `${(baseNorm * 100).toFixed(2)}%`;
      } else {
        m.baseline.hidden = true;
      }

      const formatted = formatControlValue(key, val, range);
      const unitLabel = formatControlValue(key, getSmallestUnit(range), range);
      m.valEl.textContent = formatted;
      m.root.title = `${meta.label} (Manual) · Drag or scroll ±${unitLabel} · Double-click to reset`;
      m.track.setAttribute("aria-valuemin", String(range.min));
      m.track.setAttribute("aria-valuemax", String(range.max));
      m.track.setAttribute("aria-valuenow", String(val));
      m.track.setAttribute("aria-valuetext", formatted);
    }
  }

  /** Position the reticle and keep all surrounding HUD widgets unobstructed and inside the stage. */
  layout(): void {
    if (!this.open) return;
    const W = this.hudEl.clientWidth;
    const H = this.hudEl.clientHeight;
    if (W < 40 || H < 40) return;

    const R = RETICLE_RADIUS_PX;
    const x = clamp(this.reticleNormX * W, 0, W);
    const y = clamp(this.reticleNormY * H, 0, H);

    // Reticle ring centered on (x, y)
    this.reticleRing.style.left = `${x - R}px`;
    this.reticleRing.style.top = `${y - R}px`;
    this.reticleRing.style.width = `${R * 2}px`;
    this.reticleRing.style.height = `${R * 2}px`;

    // Measure actual HUD widget sizes (with safe fallbacks)
    const focusW = this.meters.focusDistance.root.offsetWidth || 86;
    const focusH = this.meters.focusDistance.root.offsetHeight || 116;
    const expW = this.meters.exposureTime.root.offsetWidth || 86;
    const expH = this.meters.exposureTime.root.offsetHeight || 116;
    const sharpW = this.sharpnessCard.offsetWidth || 152;
    const sharpH = this.sharpnessCard.offsetHeight || 34;
    const histW = this.histogramCard.offsetWidth || 152;
    const histH = this.histogramCard.offsetHeight || 54;

    // Left (Focus) & Right (Exposure) vertical meters: flip beside opposite meter if near stage edge
    const idealFocusLeft = x - R - HUD_GAP_PX - focusW;
    const idealExpLeft = x + R + HUD_GAP_PX;
    let focusLeft = idealFocusLeft;
    let expLeft = idealExpLeft;

    if (idealFocusLeft < HUD_MARGIN_PX) {
      // Reticle is near the left edge: place Focus cleanly to the right of Exposure so reticle stays clear.
      expLeft = clamp(idealExpLeft, HUD_MARGIN_PX, Math.max(HUD_MARGIN_PX, W - expW - HUD_MARGIN_PX));
      const besideExp = expLeft + expW + 6;
      focusLeft = besideExp + focusW <= W - HUD_MARGIN_PX ? besideExp : HUD_MARGIN_PX;
    } else if (idealExpLeft + expW > W - HUD_MARGIN_PX) {
      // Reticle is near the right edge: place Exposure cleanly to the left of Focus so reticle stays clear.
      focusLeft = clamp(idealFocusLeft, HUD_MARGIN_PX, Math.max(HUD_MARGIN_PX, W - focusW - HUD_MARGIN_PX));
      const besideFocus = focusLeft - expW - 6;
      expLeft = besideFocus >= HUD_MARGIN_PX ? besideFocus : Math.max(HUD_MARGIN_PX, W - expW - HUD_MARGIN_PX);
    }

    const focusTop = clamp(y - focusH * 0.5, HUD_MARGIN_PX, Math.max(HUD_MARGIN_PX, H - focusH - HUD_MARGIN_PX));
    const expTop = clamp(y - expH * 0.5, HUD_MARGIN_PX, Math.max(HUD_MARGIN_PX, H - expH - HUD_MARGIN_PX));

    this.meters.focusDistance.root.style.left = `${Math.round(focusLeft)}px`;
    this.meters.focusDistance.root.style.top = `${Math.round(focusTop)}px`;
    this.meters.exposureTime.root.style.left = `${Math.round(expLeft)}px`;
    this.meters.exposureTime.root.style.top = `${Math.round(expTop)}px`;

    // Top (Sharpness) & Bottom (Histogram) cards: stack on the open side if reticle approaches top/bottom edge
    const cardLeft = (w: number) =>
      Math.round(clamp(x - w * 0.5, HUD_MARGIN_PX, Math.max(HUD_MARGIN_PX, W - w - HUD_MARGIN_PX)));

    const idealSharpTop = y - R - HUD_GAP_PX - sharpH;
    const idealHistTop = y + R + HUD_GAP_PX;
    let sharpTop = idealSharpTop;
    let histTop = idealHistTop;

    if (idealSharpTop < HUD_MARGIN_PX) {
      histTop = clamp(idealHistTop, HUD_MARGIN_PX, Math.max(HUD_MARGIN_PX, H - histH - HUD_MARGIN_PX));
      const belowHist = histTop + histH + 6;
      sharpTop = belowHist + sharpH <= H - HUD_MARGIN_PX ? belowHist : HUD_MARGIN_PX;
    } else if (idealHistTop + histH > H - HUD_MARGIN_PX) {
      sharpTop = clamp(idealSharpTop, HUD_MARGIN_PX, Math.max(HUD_MARGIN_PX, H - sharpH - HUD_MARGIN_PX));
      const aboveSharp = sharpTop - histH - 6;
      histTop = aboveSharp >= HUD_MARGIN_PX ? aboveSharp : Math.max(HUD_MARGIN_PX, H - histH - HUD_MARGIN_PX);
    }

    this.sharpnessCard.style.left = `${cardLeft(sharpW)}px`;
    this.sharpnessCard.style.top = `${Math.round(sharpTop)}px`;
    this.histogramCard.style.left = `${cardLeft(histW)}px`;
    this.histogramCard.style.top = `${Math.round(histTop)}px`;
  }

  /* ---- Sharpness & Histogram Measurement ---- */

  private startMeasureLoop(): void {
    if (this.measureTimer !== null) return;
    this.measureNow();
    this.measureTimer = window.setInterval(() => {
      if (!document.hidden && this.open) {
        this.measureNow();
      }
    }, MEASURE_INTERVAL_MS);
  }

  private stopMeasureLoop(): void {
    if (this.measureTimer !== null) {
      window.clearInterval(this.measureTimer);
      this.measureTimer = null;
    }
  }

  private resolveVideoRegion(): { x: number; y: number; radius: number } | null {
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    const stageW = this.hudEl.clientWidth;
    const stageH = this.hudEl.clientHeight;
    if (!vw || !vh || !stageW || !stageH) return null;

    const { view, cam } = this.getViewState();
    if (view && cam) {
      const sx = this.reticleNormX * view.canvasW;
      const sy = this.reticleNormY * view.canvasH;
      const rCanvas = RETICLE_RADIUS_PX * (view.canvasW / stageW);
      const center = screenToRawVideo(view, cam, sx, sy);
      if (!center) return null;
      const edgeX = screenToRawVideo(view, cam, sx + rCanvas, sy);
      const edgeY = screenToRawVideo(view, cam, sx, sy + rCanvas);
      const rx = edgeX ? Math.hypot(edgeX[0] - center[0], edgeX[1] - center[1]) : rCanvas;
      const ry = edgeY ? Math.hypot(edgeY[0] - center[0], edgeY[1] - center[1]) : rCanvas;
      const radius = clamp(0.5 * (rx + ry), 8, Math.min(vw, vh) * 0.45);
      return { x: center[0], y: center[1], radius };
    }

    // Fallback before first desk plane view: 180-deg rotated camera frame.
    const x = (1 - this.reticleNormX) * vw;
    const y = (1 - this.reticleNormY) * vh;
    const radius = clamp(RETICLE_RADIUS_PX * (vw / stageW), 8, Math.min(vw, vh) * 0.45);
    return { x, y, radius };
  }

  private measureNow(): void {
    if (this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (!vw || !vh) return;

    const region = this.resolveVideoRegion();
    if (!region) {
      this.resetReadouts();
      return;
    }

    const { x, y, radius } = region;
    const left = Math.max(0, Math.floor(x - radius));
    const top = Math.max(0, Math.floor(y - radius));
    const width = Math.min(vw, Math.ceil(x + radius)) - left;
    const height = Math.min(vh, Math.ceil(y + radius)) - top;
    if (width < 2 || height < 2) {
      this.resetReadouts();
      return;
    }

    const scale = Math.min(1, 128 / Math.max(width, height));
    const cols = Math.max(2, Math.round(width * scale));
    const rows = Math.max(2, Math.round(height * scale));
    if (this.sampleCanvas.width !== cols) this.sampleCanvas.width = cols;
    if (this.sampleCanvas.height !== rows) this.sampleCanvas.height = rows;

    this.sampleCtx.drawImage(this.video, left, top, width, height, 0, 0, cols, rows);
    const data = this.sampleCtx.getImageData(0, 0, cols, rows).data;
    const luma = new Float32Array(cols * rows);
    for (let i = 0; i < luma.length; i++) {
      const p = i * 4;
      luma[i] = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
    }

    const stepX = width / cols;
    const stepY = height / rows;
    const radiusSq = radius * radius;
    const innerRadius = Math.max(0, radius - Math.max(stepX, stepY));
    const innerRadiusSq = innerRadius * innerRadius;

    const bins = new Uint32Array(64);
    let lumaSum = 0;
    let pixelCount = 0;
    let shadowClip = 0;
    let highlightClip = 0;
    let lapSum = 0;
    let lapSquares = 0;
    let lapCount = 0;

    for (let row = 0; row < rows; row++) {
      const dy = top + (row + 0.5) * stepY - y;
      const dySq = dy * dy;
      const interiorRow = row >= 1 && row < rows - 1;
      for (let col = 0; col < cols; col++) {
        const dx = left + (col + 0.5) * stepX - x;
        const distSq = dx * dx + dySq;
        if (distSq > radiusSq) continue;

        const i = row * cols + col;
        const l = luma[i];
        const p = i * 4;
        bins[Math.min(63, l >> 2)]++;
        lumaSum += l;
        pixelCount++;

        if (l <= 2 || (data[p] === 0 && data[p + 1] === 0 && data[p + 2] === 0)) shadowClip++;
        if (l >= 253 || data[p] >= 254 || data[p + 1] >= 254 || data[p + 2] >= 254) highlightClip++;

        if (interiorRow && col >= 1 && col < cols - 1 && distSq <= innerRadiusSq) {
          const edge = luma[i - cols] + luma[i + cols] + luma[i - 1] + luma[i + 1] - 4 * l;
          lapSum += edge;
          lapSquares += edge * edge;
          lapCount++;
        }
      }
    }

    // 1. Sharpness minimalist bar meter
    const score = lapCount > 0 ? Math.max(0, lapSquares / lapCount - (lapSum / lapCount) ** 2) : null;
    if (this.session && score !== null && score > this.session.peakSharpness) {
      this.session.peakSharpness = score;
    }
    const peak = this.session?.peakSharpness ?? (score ?? 0);
    const ratio = peak > 0 && score !== null ? clamp(score / peak, 0, 1) : 0;
    const isPeak = peak > 2 && ratio >= 0.92;

    this.sharpnessValEl.textContent = formatSharpness(score);
    this.sharpnessValEl.classList.toggle("at-peak", isPeak);
    this.sharpnessPeakEl.textContent = `PK ${formatSharpness(peak > 0 ? peak : null)}`;
    this.sharpnessBarFill.style.width = `${(ratio * 100).toFixed(1)}%`;
    this.sharpnessBarFill.classList.toggle("at-peak", isPeak);

    // 2. Luminance histogram
    const meanLuma = pixelCount > 0 ? lumaSum / pixelCount : 0;
    const shadowClipPct = pixelCount > 0 ? (shadowClip / pixelCount) * 100 : 0;
    const highlightClipPct = pixelCount > 0 ? (highlightClip / pixelCount) * 100 : 0;
    this.histMeanEl.textContent = pixelCount > 0 ? `${Math.round((meanLuma / 255) * 100)}%` : "—";
    this.histClipLowEl.hidden = shadowClipPct < 2;
    this.histClipHighEl.hidden = highlightClipPct < 2;
    this.drawHistogram(bins, meanLuma, shadowClipPct, highlightClipPct);

    // Keep hardware readings in sync when idle
    if (
      this.session &&
      !this.meterDrag &&
      !this.session.flushing &&
      Object.keys(this.session.pendingValues).length === 0
    ) {
      this.syncMeters();
    }
  }

  private drawHistogram(
    bins: Uint32Array,
    meanLuma: number,
    shadowClipPct: number,
    highlightClipPct: number,
  ): void {
    const ctx = this.histogramCtx;
    const w = this.histogramCanvas.width;
    const h = this.histogramCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // Subtle 25 / 50 / 75% zone guides
    ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
    ctx.lineWidth = 1;
    for (const frac of [0.25, 0.5, 0.75]) {
      const gx = Math.round(w * frac) + 0.5;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
    }

    // Normalize against interior peak so edge clipping spikes don't flatten midtones
    let maxInterior = 0;
    let maxAll = 0;
    for (let i = 0; i < bins.length; i++) {
      if (bins[i] > maxAll) maxAll = bins[i];
      if (i > 0 && i < bins.length - 1 && bins[i] > maxInterior) maxInterior = bins[i];
    }
    const scaleMax = maxInterior >= maxAll * 0.05 && maxInterior > 0 ? maxInterior : Math.max(1, maxAll);

    const barW = w / bins.length;
    for (let i = 0; i < bins.length; i++) {
      const norm = Math.min(1, bins[i] / scaleMax);
      const barH = norm * (h - 4);
      if (barH <= 0.5) continue;
      if (i === 0 && shadowClipPct >= 2) {
        ctx.fillStyle = "#60a5fa";
      } else if (i === bins.length - 1 && highlightClipPct >= 2) {
        ctx.fillStyle = "#ff4444";
      } else {
        ctx.fillStyle = "rgba(255, 255, 255, 0.86)";
      }
      ctx.fillRect(i * barW, h - barH, Math.max(1.5, barW - 0.8), barH);
    }

    // Mean luminance marker tick at top
    const meanX = clamp((meanLuma / 255) * w, 2, w - 2);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.8)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(meanX, 0);
    ctx.lineTo(meanX, 9);
    ctx.stroke();
  }

  /* ---- Pointer, Wheel & Keyboard Interactions ---- */

  private bindEvents(): void {
    this.toggleBtn.addEventListener("click", () => this.toggle());

    // Click Sharpness card to reset peak
    this.sharpnessCard.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.sharpnessCard.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.session) this.session.peakSharpness = 0;
      this.measureNow();
    });

    this.histogramCard.addEventListener("pointerdown", (e) => e.stopPropagation());

    // Position reticle anywhere by clicking/dragging on the HUD background or dragging the circle
    this.hudEl.addEventListener("pointerdown", (e) => {
      if (!this.open || !e.isPrimary || e.button !== 0) return;
      const target = e.target as HTMLElement;
      if (target.closest(".cam-meter, .cam-card")) return;

      const rect = this.hudEl.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;

      e.preventDefault();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;

      if (target.closest("#camReticleRing")) {
        const curX = this.reticleNormX * rect.width;
        const curY = this.reticleNormY * rect.height;
        this.reticleDrag = {
          pointerId: e.pointerId,
          offsetX: px - curX,
          offsetY: py - curY,
        };
      } else {
        // Click anywhere on stage to place the reticle immediately, then drag smoothly if held
        this.reticleNormX = clamp(px / rect.width, 0, 1);
        this.reticleNormY = clamp(py / rect.height, 0, 1);
        this.reticleDrag = { pointerId: e.pointerId, offsetX: 0, offsetY: 0 };
        if (this.session) this.session.peakSharpness = 0;
        this.layout();
        this.measureNow();
      }

      this.hudEl.setPointerCapture(e.pointerId);
      this.reticleRing.dataset.dragging = "true";
    });

    this.hudEl.addEventListener("pointermove", (e) => {
      if (!this.reticleDrag || this.reticleDrag.pointerId !== e.pointerId) return;
      const rect = this.hudEl.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const nx = clamp((e.clientX - rect.left - this.reticleDrag.offsetX) / rect.width, 0, 1);
      const ny = clamp((e.clientY - rect.top - this.reticleDrag.offsetY) / rect.height, 0, 1);
      this.reticleNormX = nx;
      this.reticleNormY = ny;
      if (this.session) this.session.peakSharpness = 0;
      this.layout();
      this.measureNow();
    });

    const endReticleDrag = (e: PointerEvent) => {
      if (!this.reticleDrag || this.reticleDrag.pointerId !== e.pointerId) return;
      this.reticleDrag = null;
      this.reticleRing.dataset.dragging = "false";
    };
    this.hudEl.addEventListener("pointerup", endReticleDrag);
    this.hudEl.addEventListener("pointercancel", endReticleDrag);
    this.hudEl.addEventListener("lostpointercapture", endReticleDrag);

    // Wire Focus & Exposure vertical meters
    for (const key of CONTROL_KEYS) {
      this.bindMeterEvents(this.meters[key]);
    }
  }

  private bindMeterEvents(m: MeterElements): void {
    const { key } = m;

    // Wheel: strictly 1 smallest hardware unit at a time, gated against jumping
    const onWheel = (e: WheelEvent) => {
      if (!this.isSupported(this.session, key)) return;
      e.preventDefault();
      e.stopPropagation();

      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 32;
      else if (e.deltaMode === 2) dy *= 100;
      if (dy === 0) return;

      const gate = this.wheelGates[key];
      const now = performance.now();

      if (now - gate.lastEventMs > WHEEL_RESET_MS || (gate.acc !== 0 && Math.sign(dy) !== Math.sign(gate.acc))) {
        gate.acc = 0;
      }
      gate.lastEventMs = now;

      if (now - gate.lastStepMs < WHEEL_COOLDOWN_MS) {
        return;
      }

      gate.acc += dy;
      if (Math.abs(gate.acc) < WHEEL_THRESHOLD_PX) return;

      const dir: 1 | -1 = gate.acc < 0 ? 1 : -1;
      gate.acc = 0;
      gate.lastStepMs = now;
      this.stepControlUnit(key, dir);
    };

    m.root.addEventListener("wheel", onWheel, { passive: false });

    const normFromTrackY = (clientY: number): number => {
      const rect = m.inner.getBoundingClientRect();
      return clamp((rect.bottom - clientY) / Math.max(1, rect.height), 0, 1);
    };

    const startDrag = (e: PointerEvent, mode: "absolute" | "relative") => {
      const session = this.session;
      if (!e.isPrimary || e.button !== 0 || !this.isSupported(session, key) || !session) return;
      e.preventDefault();
      e.stopPropagation();

      const range = session.caps[key]!;
      const captureEl = e.currentTarget as HTMLElement;
      captureEl.setPointerCapture(e.pointerId);

      if (mode === "absolute" && !e.shiftKey) {
        const clickedNorm = normFromTrackY(e.clientY);
        this.setControlValue(key, normToValue(key, clickedNorm, range));
      }

      const startNorm = valueToNorm(key, this.getCurrentValue(session, key), range);
      this.meterDrag = {
        pointerId: e.pointerId,
        key,
        mode: e.shiftKey ? "relative" : mode,
        startY: e.clientY,
        startNorm,
        captureEl,
      };
      this.syncMeters();
    };

    const moveDrag = (e: PointerEvent) => {
      const drag = this.meterDrag;
      const session = this.session;
      if (!drag || drag.pointerId !== e.pointerId || drag.key !== key || !session || !this.isSupported(session, key)) {
        return;
      }
      const range = session.caps[key]!;
      let nextNorm: number;
      if (drag.mode === "absolute" && !e.shiftKey) {
        nextNorm = normFromTrackY(e.clientY);
      } else {
        const speed = e.shiftKey ? 0.25 : 1;
        const span = Math.max(110, m.track.clientHeight || 116);
        nextNorm = clamp(drag.startNorm + ((drag.startY - e.clientY) / span) * speed, 0, 1);
      }
      this.setControlValue(key, normToValue(key, nextNorm, range));
    };

    const endDrag = (e: PointerEvent) => {
      if (!this.meterDrag || this.meterDrag.pointerId !== e.pointerId || this.meterDrag.key !== key) return;
      this.meterDrag = null;
      const session = this.session;
      if (session && !session.flushing && !(key in session.pendingValues)) {
        delete session.draft[key];
      }
      this.syncMeters();
    };

    const resetToBaseline = (e: MouseEvent) => {
      const session = this.session;
      if (!session || !this.isSupported(session, key)) return;
      const base = session.baseline[key];
      if (base === undefined || !Number.isFinite(base)) return;
      e.preventDefault();
      e.stopPropagation();
      this.setControlValue(key, base);
    };

    m.track.addEventListener("pointerdown", (e) => startDrag(e, "absolute"));
    m.track.addEventListener("pointermove", moveDrag);
    m.track.addEventListener("pointerup", endDrag);
    m.track.addEventListener("pointercancel", endDrag);
    m.track.addEventListener("lostpointercapture", endDrag);
    m.track.addEventListener("dblclick", resetToBaseline);

    m.readout.addEventListener("pointerdown", (e) => startDrag(e, "relative"));
    m.readout.addEventListener("pointermove", moveDrag);
    m.readout.addEventListener("pointerup", endDrag);
    m.readout.addEventListener("pointercancel", endDrag);
    m.readout.addEventListener("lostpointercapture", endDrag);
    m.readout.addEventListener("dblclick", resetToBaseline);

    // Keyboard: Arrow keys also step strictly 1 smallest unit at a time
    m.track.addEventListener("keydown", (e) => {
      const session = this.session;
      if (!session || !this.isSupported(session, key)) return;
      const range = session.caps[key]!;
      if (e.key === "ArrowUp" || e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        this.stepControlUnit(key, 1);
      } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        this.stepControlUnit(key, -1);
      } else if (e.key === "Home") {
        e.preventDefault();
        e.stopPropagation();
        this.setControlValue(key, range.min);
      } else if (e.key === "End") {
        e.preventDefault();
        e.stopPropagation();
        this.setControlValue(key, range.max);
      }
    });
  }
}
