/*
 * Guided in-browser camera calibration UI controller for index.html.
 *
 * Renders the raw camera feed + 3x3 coverage grid + 3D-tilted card guide + live
 * per-junction match dots (green = matched, red = missing) + stability lock ring,
 * manages automatic multi-view capture, two-stage wide-angle bootstrap, Zhang + LM
 * solving, and per-webcam localStorage persistence.
 */

import type { CameraIntrinsics, Marker, ResolvedCamera } from "../cv/tracker.ts";
import {
  CALIBRATION_TARGETS,
  type CalibrationSolveResult,
  type CalibrationTargetSlot,
  type CalibrationView,
  type CameraIdentity,
  type CardJunctionMatchResult,
  type CardPoseSummary,
  CardStabilityGate,
  type Pt2,
  type StoredCameraCalibration,
  clearCameraCalibration,
  computeTiltDiversity,
  isPoseNovel,
  matchCardRawJunctions,
  pickMatchingTargetSlot,
  saveCameraCalibration,
  solveCameraCalibration,
} from "./calibrate.ts";

/** Convert a raw-sensor card pose into horizontally mirrored display coordinates for UI guidance. */
function toDisplayPose(pose: CardPoseSummary): CardPoseSummary {
  return {
    ...pose,
    cxNorm: 1 - pose.cxNorm,
    tiltXDeg: -pose.tiltXDeg,
  };
}

export type CalibrationControllerCallbacks = {
  /** Ensure camera is started before entering calibration mode. */
  ensureRunning: () => Promise<boolean>;
  /** Called whenever calibration mode opens/closes or interim bootstrap intrinsics change. */
  onCalibrationStateChange: (active: boolean, bootstrapCamera: CameraIntrinsics | undefined) => void;
  /** Called when a new calibration is solved & saved (or discarded/cleared) for the active webcam. */
  onIntrinsicsApplied: (stored: StoredCameraCalibration | null) => void;
  /** Return identity of the currently selected/active webcam. */
  getCameraIdentity: () => CameraIdentity;
};

const MIN_SOLVE_VIEWS = 3;
const SUGGESTED_VIEWS = CALIBRATION_TARGETS.length; // 12 (suggested, no upper limit)
const CAPTURE_COOLDOWN_MS = 650;

export class CalibrationController {
  private readonly toggleBtn: HTMLButtonElement;
  private readonly hudEl: HTMLElement;
  private readonly camNameEl: HTMLElement;
  private readonly countEl: HTMLElement;
  private readonly captureBtn: HTMLButtonElement;
  private readonly undoBtn: HTMLButtonElement;
  private readonly solveBtn: HTMLButtonElement;
  private readonly clearSavedBtn: HTMLButtonElement;
  private readonly cancelBtn: HTMLButtonElement;
  private readonly stepLabelEl: HTMLElement;
  private readonly instructionEl: HTMLElement;
  private readonly gridCellsEl: HTMLElement;
  private readonly tiltEls: Record<"left" | "right" | "up" | "down", HTMLElement>;
  private readonly pointsValEl: HTMLElement;
  private readonly stableValEl: HTMLElement;
  private readonly stableFillEl: HTMLElement;
  private readonly statusHintEl: HTMLElement;
  private readonly resultCardEl: HTMLElement;
  private readonly resultBadgeEl: HTMLElement;
  private readonly resultTitleEl: HTMLElement;
  private readonly resultMetricsEl: HTMLElement;
  private readonly resultNoteEl: HTMLElement;
  private readonly doneBtn: HTMLButtonElement;
  private readonly moreBtn: HTMLButtonElement;
  private readonly retryBtn: HTMLButtonElement;
  private readonly discardBtn: HTMLButtonElement;

  private readonly cb: CalibrationControllerCallbacks;
  private readonly stability = new CardStabilityGate({
    holdDurationMs: 460,
    minFrames: 6,
    maxDriftPx: 2.6,
    maxStepPx: 1.6,
  });

  private active = false;
  private solvedResult: CalibrationSolveResult | null = null;
  private previousSaved: StoredCameraCalibration | null = null;
  private views: CalibrationView[] = [];
  private completedSlots = new Set<string>();
  private nextViewId = 1;
  private lastCaptureAt = 0;
  private flashUntilMs = 0;
  private flashQuad: [Pt2, Pt2, Pt2, Pt2] | null = null;
  private bootstrapCamera: CameraIntrinsics | undefined = undefined;
  private bootstrapSolvedAtCount = 0;
  private lastFrameW = 1280;
  private lastFrameH = 720;
  private lastCompleteMatch: CardJunctionMatchResult | null = null;
  private errorMessage: string | null = null;
  private currentSavedStatus: StoredCameraCalibration | null = null;

  constructor(cb: CalibrationControllerCallbacks) {
    this.cb = cb;
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    this.toggleBtn = $<HTMLButtonElement>("toggleCalibrate");
    this.hudEl = $("calibHud");
    this.camNameEl = $("calibCamName");
    this.countEl = $("calibCount");
    this.captureBtn = $<HTMLButtonElement>("calibCapture");
    this.undoBtn = $<HTMLButtonElement>("calibUndo");
    this.solveBtn = $<HTMLButtonElement>("calibSolve");
    this.clearSavedBtn = $<HTMLButtonElement>("calibClearSaved");
    this.cancelBtn = $<HTMLButtonElement>("calibCancel");
    this.stepLabelEl = $("calibStepLabel");
    this.instructionEl = $("calibInstruction");
    this.gridCellsEl = $("calibGridCells");
    this.tiltEls = {
      left: $("calibTiltL"),
      right: $("calibTiltR"),
      up: $("calibTiltU"),
      down: $("calibTiltD"),
    };
    this.pointsValEl = $("calibPointsVal");
    this.stableValEl = $("calibStableVal");
    this.stableFillEl = $("calibStableFill");
    this.statusHintEl = $("calibStatusHint");
    this.resultCardEl = $("calibResultCard");
    this.resultBadgeEl = $("calibResultBadge");
    this.resultTitleEl = $("calibResultTitle");
    this.resultMetricsEl = $("calibResultMetrics");
    this.resultNoteEl = $("calibResultNote");
    this.doneBtn = $<HTMLButtonElement>("calibDoneBtn");
    this.moreBtn = $<HTMLButtonElement>("calibMoreBtn");
    this.retryBtn = $<HTMLButtonElement>("calibRetryBtn");
    this.discardBtn = $<HTMLButtonElement>("calibDiscardBtn");

    this.bindEvents();
    this.updateToolbarButton();
  }

  get isActive(): boolean {
    return this.active;
  }

  get currentBootstrapCamera(): CameraIntrinsics | undefined {
    return this.bootstrapCamera;
  }

  /** Sync toolbar button badge when active camera changes or loads saved intrinsics. */
  setSavedStatus(saved: StoredCameraCalibration | null): void {
    this.currentSavedStatus = saved;
    this.updateToolbarButton();
    this.clearSavedBtn.disabled = !saved;
  }

  private updateToolbarButton(): void {
    this.toggleBtn.classList.toggle("active", this.active);
    this.toggleBtn.classList.toggle("calibrated", !this.active && Boolean(this.currentSavedStatus));
    this.toggleBtn.setAttribute("aria-pressed", String(this.active));
    if (this.active) {
      this.toggleBtn.textContent = "Calibrating…";
      this.toggleBtn.title = "Exit card camera calibration";
    } else if (this.currentSavedStatus) {
      this.toggleBtn.textContent = `Calibrate ✓ (${this.currentSavedStatus.rmsError.toFixed(2)}px)`;
      this.toggleBtn.title =
        `Calibrated for ${this.currentSavedStatus.label || "this webcam"} ` +
        `(${this.currentSavedStatus.intrinsics.width}×${this.currentSavedStatus.intrinsics.height}, ` +
        `HFOV ${this.currentSavedStatus.hfovDeg.toFixed(1)}°, RMS ${this.currentSavedStatus.rmsError.toFixed(2)} px). Click to recalibrate.`;
    } else {
      this.toggleBtn.textContent = "Calibrate";
      this.toggleBtn.title = "Calibrate this webcam's intrinsics using a printed card";
    }
  }

  private bindEvents(): void {
    this.toggleBtn.addEventListener("click", () => {
      if (this.active) {
        this.exit(false);
      } else {
        void this.enter();
      }
    });

    this.captureBtn.addEventListener("click", () => this.captureManualShot());
    this.undoBtn.addEventListener("click", () => this.undoLastView());
    this.solveBtn.addEventListener("click", () => this.solveAndSave());
    this.clearSavedBtn.addEventListener("click", () => this.clearSavedForCurrentCamera());
    this.cancelBtn.addEventListener("click", () => this.exit(false));

    this.doneBtn.addEventListener("click", () => this.exit(true));
    this.moreBtn.addEventListener("click", () => this.resumeCapturingMore());
    this.retryBtn.addEventListener("click", () => this.resetSession(true));
    this.discardBtn.addEventListener("click", () => this.discardAndRevert());

    window.addEventListener("keydown", (e) => {
      if (!this.active || this.solvedResult) return;
      if (e.code !== "Space" || e.repeat) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      this.captureManualShot();
    });
  }

  async enter(): Promise<void> {
    if (this.active) return;
    const ok = await this.cb.ensureRunning();
    if (!ok) return;

    this.previousSaved = this.currentSavedStatus;
    this.active = true;
    this.resetSession(false);
    this.hudEl.hidden = false;
    this.updateToolbarButton();
    this.cb.onCalibrationStateChange(true, undefined);
    this.syncHudDom(null, 0, "Hold a card inside the frame");
  }

  /** Close calibration mode. If `keepSolved` is false and unsolved, leaves previous saved calibration intact. */
  exit(keepSolved: boolean): void {
    if (!this.active) return;
    if (!keepSolved && this.solvedResult) {
      // User already saved when solved; closing via Done or toolbar keeps it.
    }
    this.active = false;
    this.hudEl.hidden = true;
    this.resultCardEl.hidden = true;
    this.bootstrapCamera = undefined;
    this.stability.reset();
    this.updateToolbarButton();
    this.cb.onCalibrationStateChange(false, undefined);
  }

  /** Force-stop calibration when camera stops or switches mid-session. */
  abort(): void {
    if (!this.active) return;
    this.active = false;
    this.hudEl.hidden = true;
    this.resultCardEl.hidden = true;
    this.bootstrapCamera = undefined;
    this.stability.reset();
    this.updateToolbarButton();
    this.cb.onCalibrationStateChange(false, undefined);
  }

  private resetSession(notifyTracker: boolean): void {
    this.views = [];
    this.completedSlots.clear();
    this.solvedResult = null;
    this.errorMessage = null;
    this.lastCaptureAt = 0;
    this.lastCompleteMatch = null;
    this.flashUntilMs = 0;
    this.flashQuad = null;
    this.bootstrapCamera = undefined;
    this.bootstrapSolvedAtCount = 0;
    this.stability.reset();
    this.resultCardEl.hidden = true;
    if (notifyTracker) {
      this.cb.onCalibrationStateChange(true, undefined);
    }
    this.syncHudDom(null, 0, "Hold a card inside the frame");
  }

  private undoLastView(): void {
    const popped = this.views.pop();
    if (!popped) return;
    if (popped.targetSlotId) {
      // Re-check if another view still satisfies that slot; otherwise reopen it.
      const stillCovered = this.views.some((v) => v.targetSlotId === popped.targetSlotId);
      if (!stillCovered) this.completedSlots.delete(popped.targetSlotId);
    }
    this.errorMessage = null;
    this.stability.reset();
    this.syncHudDom(null, 0, "Removed last capture");
  }

  private clearSavedForCurrentCamera(): void {
    const camId = this.cb.getCameraIdentity();
    clearCameraCalibration(camId);
    this.previousSaved = null;
    this.setSavedStatus(null);
    this.cb.onIntrinsicsApplied(null);
    this.syncHudDom(null, 0, "Cleared saved calibration for this camera");
  }

  private discardAndRevert(): void {
    const camId = this.cb.getCameraIdentity();
    if (this.previousSaved) {
      // Restore prior calibration record for this camera.
      saveCameraCalibration(camId, {
        intrinsics: this.previousSaved.intrinsics,
        rmsError: this.previousSaved.rmsError,
        perViewRms: [],
        hfovDeg: this.previousSaved.hfovDeg,
        sampleCount: this.previousSaved.sampleCount,
        totalPoints: 0,
      });
      this.setSavedStatus(this.previousSaved);
      this.cb.onIntrinsicsApplied(this.previousSaved);
    } else {
      clearCameraCalibration(camId);
      this.setSavedStatus(null);
      this.cb.onIntrinsicsApplied(null);
    }
    this.exit(false);
  }

  private getNextTargetSlot(): CalibrationTargetSlot | null {
    for (const slot of CALIBRATION_TARGETS) {
      if (!this.completedSlots.has(slot.id)) return slot;
    }
    return null;
  }

  private resumeCapturingMore(): void {
    this.solvedResult = null;
    this.errorMessage = null;
    this.resultCardEl.hidden = true;
    this.stability.reset();
    this.syncHudDom(this.lastCompleteMatch, 0, "Keep capturing extra shots, then click Solve & Save");
  }

  private captureManualShot(): void {
    if (!this.active || this.solvedResult) return;
    const match = this.lastCompleteMatch;
    if (!match || !match.complete) {
      this.syncHudDom(match, 0, "Show all border points clearly to capture a shot");
      return;
    }
    const world: Pt2[] = [];
    const image: Pt2[] = [];
    for (const item of match.items) {
      if (!item.raw) return;
      world.push([item.junction.wx, item.junction.wy]);
      image.push([item.raw[0], item.raw[1]]);
    }
    if (world.length !== match.expectedCount) return;

    const nowMs = performance.now();
    const nextTarget = this.getNextTargetSlot();
    const slot = pickMatchingTargetSlot(toDisplayPose(match.pose), this.completedSlots, nextTarget);
    const view: CalibrationView = {
      id: this.nextViewId++,
      markerId: match.markerId,
      targetSlotId: slot?.id ?? null,
      world,
      image,
      pose: match.pose,
      averagedFrames: 1,
    };
    this.views.push(view);
    if (slot) this.completedSlots.add(slot.id);
    this.lastCaptureAt = nowMs;
    this.flashUntilMs = nowMs + 340;
    this.flashQuad = match.pose.corners;
    this.errorMessage = null;
    this.stability.reset();
    this.maybeUpdateBootstrap();
    this.syncHudDom(
      match,
      0,
      slot ? `Captured: ${slot.label}! (${this.views.length} total)` : `Captured view #${this.views.length}!`,
    );
  }

  private canSolveNow(): boolean {
    return this.views.length >= MIN_SOLVE_VIEWS;
  }

  private maybeUpdateBootstrap(): void {
    if (this.views.length < 4 || this.views.length === this.bootstrapSolvedAtCount) return;
    if (this.views.length > 8 && this.bootstrapCamera) return;
    const tilt = computeTiltDiversity(this.views);
    if (tilt.tiltedCount < 2) return;
    try {
      const prelim = solveCameraCalibration(this.views, this.lastFrameW, this.lastFrameH, {
        fitK2: false,
        lockAspect: true,
        maxIterations: 35,
      });
      if (prelim.rmsError < 2.2) {
        this.bootstrapCamera = prelim.intrinsics;
        this.bootstrapSolvedAtCount = this.views.length;
        this.cb.onCalibrationStateChange(true, this.bootstrapCamera);
      }
    } catch {
      // Keep current bootstrap camera if preliminary views aren't rich enough yet.
    }
  }

  private solveAndSave(): void {
    this.errorMessage = null;
    if (this.views.length < 3) {
      this.errorMessage = "Capture at least 3 tilted views first.";
      this.syncHudDom(null, 0, this.errorMessage);
      return;
    }
    try {
      const result = solveCameraCalibration(this.views, this.lastFrameW, this.lastFrameH, {
        fitK2: this.views.length >= 6,
      });
      const camId = this.cb.getCameraIdentity();
      const stored = saveCameraCalibration(
        { ...camId, width: this.lastFrameW, height: this.lastFrameH },
        result,
      );
      this.solvedResult = result;
      this.setSavedStatus(stored);
      this.cb.onIntrinsicsApplied(stored);
      this.showResultCard(stored, result);
    } catch (err) {
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.syncHudDom(null, 0, this.errorMessage);
    }
  }

  private showResultCard(stored: StoredCameraCalibration, result: CalibrationSolveResult): void {
    const rms = result.rmsError;
    let badgeText = "EXCELLENT";
    let badgeClass = "calib-badge good";
    let note = "Saved for this webcam and applied live. Reprojection error is sub-pixel.";
    if (rms > 1.5) {
      badgeText = "HIGH ERROR";
      badgeClass = "calib-badge warn";
      note = "RMS is higher than usual — keep the card rigid/flat and avoid motion blur, or click Recalibrate.";
    } else if (rms > 0.8) {
      badgeText = "FAIR";
      badgeClass = "calib-badge fair";
      note = "Saved for this webcam. For even tighter accuracy, hold the card on a flat surface and recalibrate.";
    } else if (rms > 0.4) {
      badgeText = "GOOD";
      badgeClass = "calib-badge good";
    }

    const intr = stored.intrinsics;
    this.resultBadgeEl.className = badgeClass;
    this.resultBadgeEl.textContent = badgeText;
    this.resultTitleEl.textContent = `${stored.label || "Active Webcam"} (${intr.width}×${intr.height})`;
    this.resultMetricsEl.innerHTML =
      `<div><span>RMS Error</span><strong>${rms.toFixed(3)} px</strong></div>` +
      `<div><span>HFOV</span><strong>${result.hfovDeg.toFixed(1)}°</strong></div>` +
      `<div><span>Views / Pts</span><strong>${result.sampleCount} / ${result.totalPoints}</strong></div>` +
      `<div><span>Focal (fx, fy)</span><strong>${intr.fx.toFixed(1)}, ${(intr.fy ?? intr.fx).toFixed(1)}</strong></div>` +
      `<div><span>Center (cx, cy)</span><strong>${intr.cx.toFixed(1)}, ${intr.cy.toFixed(1)}</strong></div>` +
      `<div><span>Distortion k1, k2</span><strong>${(intr.k1 ?? 0).toFixed(4)}, ${(intr.k2 ?? 0).toFixed(4)}</strong></div>`;
    this.resultNoteEl.textContent = note;
    this.resultCardEl.hidden = false;
  }

  /**
   * Process one raw camera frame during calibration mode, update stability/capture state,
   * and draw the full guided calibration overlay onto `ctx`.
   */
  processAndRender(
    video: HTMLVideoElement,
    overlayCanvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    markers: readonly Marker[],
    rawSaddles: Float32Array,
    trackerCam: ResolvedCamera,
    frameW: number,
    frameH: number,
    nowMs: number,
  ): void {
    this.lastFrameW = frameW;
    this.lastFrameH = frameH;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const cssW = overlayCanvas.clientWidth || frameW;
    const cssH = overlayCanvas.clientHeight || frameH;
    const backingW = Math.max(frameW, Math.round(cssW * dpr));
    const backingH = Math.max(frameH, Math.round(cssH * dpr));
    if (overlayCanvas.width !== backingW || overlayCanvas.height !== backingH) {
      overlayCanvas.width = backingW;
      overlayCanvas.height = backingH;
    }
    ctx.setTransform(backingW / frameW, 0, 0, backingH / frameH, 0, 0);

    // 1. Draw raw live video frame mirrored horizontally for natural human hand-eye alignment.
    //    (Solver & matched saddle coordinates remain in raw unmirrored sensor space.)
    ctx.save();
    ctx.save();
    ctx.translate(frameW, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, 0, 0, frameW, frameH);
    ctx.restore();

    // 2. Match raw distorted saddles for every detected card and pick the best candidate.
    let bestMatch: CardJunctionMatchResult | null = null;
    for (const m of markers) {
      const res = matchCardRawJunctions(m, rawSaddles, trackerCam, frameW, frameH);
      if (!res) continue;
      if (!bestMatch) {
        bestMatch = res;
        continue;
      }
      if (res.complete !== bestMatch.complete) {
        if (res.complete) bestMatch = res;
      } else if (res.matchedCount / res.expectedCount !== bestMatch.matchedCount / bestMatch.expectedCount) {
        if (res.matchedCount / res.expectedCount > bestMatch.matchedCount / bestMatch.expectedCount) bestMatch = res;
      } else if (res.pose.areaFrac > bestMatch.pose.areaFrac) {
        bestMatch = res;
      }
    }

    this.lastCompleteMatch = bestMatch?.complete ? bestMatch : null;

    const nextTarget = this.getNextTargetSlot();
    let holdProgress = 0;
    let statusHint = "Show a flat card to the camera";
    let cardState: "none" | "incomplete" | "duplicate" | "settling" | "holding" | "captured" = "none";

    if (!this.solvedResult) {
      if (!bestMatch) {
        this.stability.reset();
        cardState = "none";
        statusHint = "Place a card in view";
      } else if (!bestMatch.complete) {
        this.stability.reset();
        cardState = "incomplete";
        const missing = bestMatch.expectedCount - bestMatch.matchedCount;
        statusHint = `Missing ${missing} border point${missing === 1 ? "" : "s"} — keep full card clear & flat`;
      } else if (nowMs - this.lastCaptureAt < CAPTURE_COOLDOWN_MS) {
        this.stability.reset();
        cardState = "captured";
        statusHint = "Captured! Move or tilt card for next view";
      } else {
        const displayPose = toDisplayPose(bestMatch.pose);
        const matchedSlot = pickMatchingTargetSlot(displayPose, this.completedSlots, nextTarget);
        // While working through the 12 suggested targets, avoid duplicating prior shots automatically;
        // once 12+ shots or all suggested targets are done, only guard against back-to-back stillness
        // so the user can take unlimited extra shots anywhere in the frame (and Space/Capture Shot works anytime).
        const noveltyPool =
          nextTarget === null || this.views.length >= SUGGESTED_VIEWS ? this.views.slice(-1) : this.views;
        const novel = isPoseNovel(bestMatch.pose, noveltyPool);
        if (!novel && !matchedSlot) {
          this.stability.reset();
          cardState = "duplicate";
          statusHint = "Move/tilt for auto-shot, or press Space / Capture Shot";
        } else {
          const gate = this.stability.update(bestMatch, nowMs);
          holdProgress = gate.progress;
          if (gate.ready) {
            const readyDisplayPose = toDisplayPose(gate.ready.pose);
            const slot = pickMatchingTargetSlot(readyDisplayPose, this.completedSlots, nextTarget);
            const view: CalibrationView = {
              id: this.nextViewId++,
              markerId: bestMatch.markerId,
              targetSlotId: slot?.id ?? null,
              world: gate.ready.world,
              image: gate.ready.image,
              pose: gate.ready.pose,
              averagedFrames: gate.ready.averagedFrames,
            };
            this.views.push(view);
            if (slot) this.completedSlots.add(slot.id);
            this.lastCaptureAt = nowMs;
            this.flashUntilMs = nowMs + 340;
            this.flashQuad = gate.ready.pose.corners;
            cardState = "captured";
            statusHint = slot
              ? `Captured: ${slot.label}! (${this.views.length} total)`
              : `Captured view #${this.views.length}!`;

            this.maybeUpdateBootstrap();
          } else if (holdProgress > 0.05) {
            cardState = "holding";
            statusHint = `Hold still… ${Math.round(holdProgress * 100)}%`;
          } else {
            cardState = "settling";
            statusHint = "Hold card steady to lock (or press Space)";
          }
        }
      }
    } else {
      statusHint = "Calibration complete";
    }

    // 3. Draw 3x3 coverage grid & captured footprints (mirrored display space).
    this.drawCoverageGrid(ctx, frameW, frameH, nextTarget);
    this.drawCapturedFootprints(ctx, frameW);

    // 4. Draw 3D-tilted target wireframe guide for the next uncompleted step.
    if (!this.solvedResult && nextTarget) {
      const targetSatisfied = Boolean(
        bestMatch && bestMatch.complete && nextTarget.matches(toDisplayPose(bestMatch.pose)) && cardState === "holding",
      );
      this.drawTargetWireframe(ctx, frameW, frameH, nextTarget, targetSatisfied, nowMs);
    }

    // 5. Draw live card quad, per-junction dots, stability ring & floating status pill.
    if (bestMatch) {
      this.drawLiveCardOverlay(ctx, frameW, frameH, bestMatch, cardState, holdProgress, statusHint);
    }

    // 6. Draw brief shutter flash on newly captured quad.
    if (nowMs < this.flashUntilMs && this.flashQuad) {
      const alpha = Math.max(0, (this.flashUntilMs - nowMs) / 340);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(frameW - this.flashQuad[0][0], this.flashQuad[0][1]);
      for (let i = 1; i < 4; i++) ctx.lineTo(frameW - this.flashQuad[i][0], this.flashQuad[i][1]);
      ctx.closePath();
      ctx.fillStyle = `rgba(74, 222, 128, ${(alpha * 0.35).toFixed(3)})`;
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = `rgba(255, 255, 255, ${(alpha * 0.95).toFixed(3)})`;
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();

    this.syncHudDom(bestMatch, holdProgress, this.errorMessage ?? statusHint);
  }

  private drawCoverageGrid(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    nextTarget: CalibrationTargetSlot | null,
  ): void {
    const cw = w / 3;
    const ch = h / 3;
    const zoneCounts = Array.from({ length: 9 }, () => 0);
    for (const v of this.views) {
      const dp = toDisplayPose(v.pose);
      const c = dp.cxNorm < 0.36 ? 0 : dp.cxNorm > 0.64 ? 2 : 1;
      const r = dp.cyNorm < 0.36 ? 0 : dp.cyNorm > 0.64 ? 2 : 1;
      zoneCounts[r * 3 + c]++;
    }

    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const count = zoneCounts[r * 3 + c];
        const isTarget = Boolean(nextTarget && nextTarget.gridCol === c && nextTarget.gridRow === r);
        if (isTarget) {
          ctx.fillStyle = "rgba(56, 189, 248, 0.09)";
          ctx.fillRect(c * cw, r * ch, cw, ch);
        } else if (count > 0) {
          ctx.fillStyle = "rgba(34, 197, 94, 0.06)";
          ctx.fillRect(c * cw, r * ch, cw, ch);
        }
      }
    }

    ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cw, 0);
    ctx.lineTo(cw, h);
    ctx.moveTo(cw * 2, 0);
    ctx.lineTo(cw * 2, h);
    ctx.moveTo(0, ch);
    ctx.lineTo(w, ch);
    ctx.moveTo(0, ch * 2);
    ctx.lineTo(w, ch * 2);
    ctx.stroke();
  }

  private drawCapturedFootprints(ctx: CanvasRenderingContext2D, frameW: number): void {
    if (this.views.length === 0) return;
    ctx.save();
    for (const v of this.views) {
      const q = v.pose.corners;
      ctx.beginPath();
      ctx.moveTo(frameW - q[0][0], q[0][1]);
      ctx.lineTo(frameW - q[1][0], q[1][1]);
      ctx.lineTo(frameW - q[2][0], q[2][1]);
      ctx.lineTo(frameW - q[3][0], q[3][1]);
      ctx.closePath();
      ctx.fillStyle = "rgba(34, 197, 94, 0.07)";
      ctx.fill();
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = "rgba(74, 222, 128, 0.38)";
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Draw a 3D-tilted wireframe card ghost in the suggested screen zone. */
  private drawTargetWireframe(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    slot: CalibrationTargetSlot,
    aligned: boolean,
    nowMs: number,
  ): void {
    const cx = slot.targetX * w;
    const cy = slot.targetY * h;
    const halfW = Math.min(w, h) * 0.115;
    const halfH = halfW * (32 / 24);
    const focal = Math.min(w, h) * 1.1;

    const ry = (slot.previewTiltX * Math.PI) / 180;
    const rx = (slot.previewTiltY * Math.PI) / 180;
    const cyR = Math.cos(ry);
    const syR = Math.sin(ry);
    const cxR = Math.cos(rx);
    const sxR = Math.sin(rx);

    const projectLocal = (lx: number, ly: number): [number, number, number] => {
      // Rotate around Y (left/right tilt), then X (up/down tilt), matching displayPose tilt signs.
      const x1 = lx * cyR;
      const z1 = -lx * syR;
      const y2 = ly * cxR + z1 * sxR;
      const z2 = -ly * sxR + z1 * cxR;
      const scale = focal / (focal + z2);
      return [cx + x1 * scale, cy + y2 * scale, z2];
    };

    const corners3 = [
      projectLocal(-halfW, -halfH),
      projectLocal(halfW, -halfH),
      projectLocal(halfW, halfH),
      projectLocal(-halfW, halfH),
    ];

    const pulse = 0.65 + 0.35 * Math.sin(nowMs * 0.005);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(corners3[0][0], corners3[0][1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(corners3[i][0], corners3[i][1]);
    ctx.closePath();
    ctx.fillStyle = aligned ? "rgba(74, 222, 128, 0.12)" : `rgba(56, 189, 248, ${(0.06 + 0.05 * pulse).toFixed(3)})`;
    ctx.fill();

    // Draw each edge with depth cue (closer edge = brighter & thicker).
    ctx.setLineDash([8, 5]);
    for (let i = 0; i < 4; i++) {
      const a = corners3[i];
      const b = corners3[(i + 1) % 4];
      const avgZ = (a[2] + b[2]) * 0.5;
      const closer = avgZ < -8;
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.lineWidth = closer ? 3 : 1.75;
      ctx.strokeStyle = aligned
        ? "rgba(74, 222, 128, 0.95)"
        : closer
          ? `rgba(125, 211, 252, ${(0.75 + 0.25 * pulse).toFixed(3)})`
          : `rgba(56, 189, 248, ${(0.45 + 0.2 * pulse).toFixed(3)})`;
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Label tag centered inside the target ghost.
    const label = slot.label.toUpperCase();
    ctx.font = "700 11px ui-monospace, monospace";
    const tw = ctx.measureText(label).width;
    const pw = tw + 14;
    const ph = 20;
    ctx.fillStyle = "rgba(10, 12, 16, 0.78)";
    ctx.fillRect(cx - pw * 0.5, cy - ph * 0.5, pw, ph);
    ctx.strokeStyle = aligned ? "rgba(74, 222, 128, 0.85)" : "rgba(56, 189, 248, 0.7)";
    ctx.lineWidth = 1;
    ctx.strokeRect(cx - pw * 0.5, cy - ph * 0.5, pw, ph);
    ctx.fillStyle = aligned ? "#86efac" : "#bae6fd";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, cx, cy + 0.5);
    ctx.restore();
  }

  private drawLiveCardOverlay(
    ctx: CanvasRenderingContext2D,
    frameW: number,
    frameH: number,
    match: CardJunctionMatchResult,
    state: "none" | "incomplete" | "duplicate" | "settling" | "holding" | "captured",
    holdProgress: number,
    hint: string,
  ): void {
    const q = match.pose.corners;
    const mx = (rawX: number) => frameW - rawX;
    const strokeByState: Record<typeof state, string> = {
      none: "#94a3b8",
      incomplete: "#f59e0b",
      duplicate: "#94a3b8",
      settling: "#38bdf8",
      holding: "#22c55e",
      captured: "#4ade80",
    };
    const stroke = strokeByState[state];

    ctx.save();
    // Card perimeter quad (mirrored X).
    ctx.beginPath();
    ctx.moveTo(mx(q[0][0]), q[0][1]);
    ctx.lineTo(mx(q[1][0]), q[1][1]);
    ctx.lineTo(mx(q[2][0]), q[2][1]);
    ctx.lineTo(mx(q[3][0]), q[3][1]);
    ctx.closePath();
    ctx.lineWidth = state === "holding" ? 3 : 2;
    if (state === "duplicate") ctx.setLineDash([6, 4]);
    ctx.strokeStyle = stroke;
    ctx.stroke();
    ctx.setLineDash([]);

    // Draw every expected X-junction for this card ID: green filled = matched, red ring = missing.
    for (const item of match.items) {
      if (item.raw) {
        const rx = mx(item.raw[0]);
        const ry = item.raw[1];
        ctx.beginPath();
        ctx.arc(rx, ry, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(0, 0, 0, 0.75)";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(rx, ry, 2.4, 0, Math.PI * 2);
        ctx.fillStyle = "#4ade80";
        ctx.fill();
      } else if (item.pred[0] > 0 || item.pred[1] > 0) {
        const px = mx(item.pred[0]);
        const py = item.pred[1];
        ctx.beginPath();
        ctx.arc(px, py, 5, 0, Math.PI * 2);
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#f87171";
        ctx.stroke();
      }
    }

    // Center stability ring when holding still.
    const cx = mx((q[0][0] + q[1][0] + q[2][0] + q[3][0]) * 0.25);
    const cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) * 0.25;
    if (state === "holding" || state === "settling") {
      const r = Math.max(20, Math.min(34, match.pose.cellPx * 3.5));
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.lineWidth = 4;
      ctx.strokeStyle = "rgba(15, 23, 42, 0.65)";
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx, cy, r, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * holdProgress);
      ctx.lineWidth = 4;
      ctx.strokeStyle = "#4ade80";
      ctx.stroke();

      ctx.font = "700 11px ui-monospace, monospace";
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`${Math.round(holdProgress * 100)}%`, cx, cy);
    }

    // Compact floating pill above card showing ID, point completeness, tilt, and hint.
    const topY = Math.min(q[0][1], q[1][1], q[2][1], q[3][1]);
    const pillText = `ID ${match.markerId} · ${match.matchedCount}/${match.expectedCount} pts · tilt ${Math.round(match.pose.tiltMagDeg)}°`;
    ctx.font = "700 11px ui-monospace, monospace";
    const tw = Math.max(ctx.measureText(pillText).width, ctx.measureText(hint).width * 0.92);
    const pw = tw + 16;
    const ph = 34;
    const px = Math.max(8, Math.min(frameW - pw - 8, cx - pw * 0.5));
    const py = topY > ph + 16 ? topY - ph - 10 : Math.min(frameH - ph - 8, cy + 36);

    ctx.fillStyle = "rgba(10, 12, 16, 0.86)";
    ctx.fillRect(px, py, pw, ph);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(px, py, pw, ph);

    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = match.complete ? "#86efac" : "#fcd34d";
    ctx.fillText(pillText, px + 8, py + 4);
    ctx.font = "500 10px ui-monospace, monospace";
    ctx.fillStyle = "#e2e8f0";
    ctx.fillText(hint, px + 8, py + 19);
    ctx.restore();
  }

  private syncHudDom(match: CardJunctionMatchResult | null, holdProgress: number, statusHint: string): void {
    const camId = this.cb.getCameraIdentity();
    this.camNameEl.textContent = `${camId.label || "Webcam"} · ${this.lastFrameW}×${this.lastFrameH}`;
    this.countEl.textContent = `${this.views.length} / ${SUGGESTED_VIEWS}+`;

    this.captureBtn.disabled = Boolean(this.solvedResult) || !Boolean(match?.complete);
    this.undoBtn.disabled = this.views.length === 0 || Boolean(this.solvedResult);
    this.solveBtn.disabled = !this.canSolveNow() || Boolean(this.solvedResult);
    this.solveBtn.textContent = this.views.length > 0 ? `Solve & Save (${this.views.length})` : "Solve & Save";
    this.clearSavedBtn.disabled = !this.currentSavedStatus;

    const nextTarget = this.getNextTargetSlot();
    if (this.solvedResult) {
      this.stepLabelEl.textContent = "CALIBRATED";
      this.instructionEl.textContent = `Solved (${this.solvedResult.rmsError.toFixed(3)} px RMS) & saved for this webcam.`;
    } else if (nextTarget) {
      const stepNum = Math.min(SUGGESTED_VIEWS, this.completedSlots.size + 1);
      this.stepLabelEl.textContent = `STEP ${stepNum}/${SUGGESTED_VIEWS} (SUGGESTED) · ${nextTarget.label}`;
      this.instructionEl.textContent =
        this.views.length >= SUGGESTED_VIEWS
          ? `${nextTarget.instruction} — or click Solve & Save anytime.`
          : nextTarget.instruction;
    } else {
      this.stepLabelEl.textContent = `READY · ${this.views.length} SHOTS (FREE CAPTURE)`;
      this.instructionEl.textContent =
        "Suggested 12 views covered — keep capturing as many extra shots as you want, then click Solve & Save.";
    }

    // Update 3x3 coverage mini-grid (mirrored display space).
    const zoneCounts = Array.from({ length: 9 }, () => 0);
    for (const v of this.views) {
      const dp = toDisplayPose(v.pose);
      const c = dp.cxNorm < 0.36 ? 0 : dp.cxNorm > 0.64 ? 2 : 1;
      const r = dp.cyNorm < 0.36 ? 0 : dp.cyNorm > 0.64 ? 2 : 1;
      zoneCounts[r * 3 + c]++;
    }
    const cells = this.gridCellsEl.children;
    for (let idx = 0; idx < 9 && idx < cells.length; idx++) {
      const cell = cells[idx] as HTMLElement;
      const c = idx % 3;
      const r = Math.floor(idx / 3);
      const isTarget = Boolean(nextTarget && !this.solvedResult && nextTarget.gridCol === c && nextTarget.gridRow === r);
      cell.classList.toggle("covered", zoneCounts[idx] > 0);
      cell.classList.toggle("target", isTarget);
    }

    // Update tilt diversity pills (L/R flipped to match mirrored display).
    const tilt = computeTiltDiversity(this.views);
    this.tiltEls.left.classList.toggle("done", tilt.right);
    this.tiltEls.right.classList.toggle("done", tilt.left);
    this.tiltEls.up.classList.toggle("done", tilt.up);
    this.tiltEls.down.classList.toggle("done", tilt.down);

    // Update live point completeness & stability meter.
    if (!match) {
      this.pointsValEl.textContent = "—";
      this.pointsValEl.className = "calib-val";
    } else {
      this.pointsValEl.textContent = `${match.matchedCount}/${match.expectedCount}`;
      this.pointsValEl.className = match.complete ? "calib-val ok" : "calib-val warn";
    }

    const pct = Math.round(holdProgress * 100);
    this.stableValEl.textContent = pct > 0 ? `${pct}%` : "0%";
    this.stableFillEl.style.width = `${pct}%`;
    this.statusHintEl.textContent = statusHint;
    this.statusHintEl.classList.toggle("error", Boolean(this.errorMessage));
  }
}
