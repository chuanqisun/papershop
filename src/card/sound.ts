/*
 * Unified Web Audio Sound Engine for Paper Card CV UI.
 *
 * Implements the selected soundboard palette (docs/12-soundboard.html):
 *   - 1E  Micro Telemetry Grain    (timed hover / dwell charge 0 -> 1000 ms)
 *   - 2A  Switch Click + Pure Pip  (instant trigger / activation)
 *   - 3A  Physical Stamp + Shimmer (positive commit / stamp / scan / scale / layer / trace)
 *   - 4A  Soft Descending Fifth    (neutral cancel / close / reset / abort / error)
 *   - 5B  Vernier Ruler Detents    (continuous distance-mapped Scale ticks + 1.00x accent)
 *   - 6A  Pentatonic Depth Steps   (discrete distance-mapped Layers concentric rings)
 *   - 7A  Warm Studio Telemetry    (mic open, gentle scan/processing pulse, AI arrival chord)
 */

type DwellTracker = {
  lastTickMs: number;
  maxProgress: number;
  lastSeenMs: number;
};

export class CardSoundEngine {
  enabled = true;
  volume = 0.7;

  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private dwellTrackers = new Map<string, DwellTracker>();
  private lastScaleStep: number | null = null;
  private lastPulseAtMs = 0;

  /** Unlock / initialize AudioContext inside a user gesture (e.g. Start button click). */
  unlock(): void {
    this.ensureAudio();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.dwellTrackers.clear();
      this.lastScaleStep = null;
    }
  }

  setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
    }
  }

  private ensureAudio(): { ctx: AudioContext; out: GainNode; noise: AudioBuffer } | null {
    if (!this.enabled) return null;
    if (typeof window === "undefined") return null;
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;

    if (!this.ctx) {
      this.ctx = new AC();
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -12;
      comp.knee.value = 18;
      comp.ratio.value = 6;
      comp.attack.value = 0.002;
      comp.release.value = 0.08;

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;
      this.masterGain.connect(comp);
      comp.connect(this.ctx.destination);

      const len = this.ctx.sampleRate;
      this.noiseBuffer = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const ch = this.noiseBuffer.getChannelData(0);
      for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
    }

    if (this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {});
    }
    return { ctx: this.ctx, out: this.masterGain!, noise: this.noiseBuffer! };
  }

  private tone(
    ctx: AudioContext,
    out: GainNode,
    opts: {
      type?: OscillatorType;
      freq: number;
      freqEnd?: number;
      start?: number;
      dur?: number;
      gain?: number;
      attack?: number;
    },
  ): void {
    const start = opts.start ?? 0;
    const dur = opts.dur ?? 0.09;
    const gain = opts.gain ?? 0.2;
    const attack = opts.attack ?? 0.004;
    const t0 = ctx.currentTime + start;

    const osc = ctx.createOscillator();
    osc.type = opts.type ?? "sine";
    osc.frequency.setValueAtTime(Math.max(20, opts.freq), t0);
    if (opts.freqEnd !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.freqEnd), t0 + dur);
    }

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, gain), t0 + Math.min(attack, dur * 0.45));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    osc.connect(g);
    g.connect(out);
    osc.start(t0);
    osc.stop(t0 + dur + 0.015);
  }

  private noiseBurst(
    ctx: AudioContext,
    out: GainNode,
    noise: AudioBuffer,
    opts: {
      start?: number;
      dur?: number;
      gain?: number;
      filterType?: BiquadFilterType;
      freq?: number;
      q?: number;
    },
  ): void {
    const start = opts.start ?? 0;
    const dur = opts.dur ?? 0.02;
    const gain = opts.gain ?? 0.16;
    const t0 = ctx.currentTime + start;

    const src = ctx.createBufferSource();
    src.buffer = noise;

    const f = ctx.createBiquadFilter();
    f.type = opts.filterType ?? "bandpass";
    f.frequency.setValueAtTime(opts.freq ?? 2400, t0);
    f.Q.value = opts.q ?? 2.2;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gain, t0 + Math.min(0.002, dur * 0.2));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    src.connect(f);
    f.connect(g);
    g.connect(out);
    src.start(t0, Math.random() * 0.5, dur + 0.02);
  }

  private fmPing(
    ctx: AudioContext,
    out: GainNode,
    opts: { carrier: number; ratio?: number; modDepth?: number; start?: number; dur?: number; gain?: number },
  ): void {
    const start = opts.start ?? 0;
    const dur = opts.dur ?? 0.12;
    const t0 = ctx.currentTime + start;

    const car = ctx.createOscillator();
    const mod = ctx.createOscillator();
    const modG = ctx.createGain();
    const g = ctx.createGain();

    car.frequency.setValueAtTime(opts.carrier, t0);
    mod.frequency.setValueAtTime(opts.carrier * (opts.ratio ?? 2.0), t0);
    modG.gain.setValueAtTime(opts.modDepth ?? 140, t0);
    modG.gain.exponentialRampToValueAtTime(0.5, t0 + dur);

    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(opts.gain ?? 0.16, t0 + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    mod.connect(modG);
    modG.connect(car.frequency);
    car.connect(g);
    g.connect(out);

    car.start(t0);
    mod.start(t0);
    car.stop(t0 + dur + 0.02);
    mod.stop(t0 + dur + 0.02);
  }

  /* ---- 1E: Micro Telemetry Grain (Timed Hover / Dwell Charge 0 -> 1) ---- */

  playDwellGrain(progress: number): void {
    const a = this.ensureAudio();
    if (!a) return;
    const p = Math.max(0, Math.min(1, progress));
    this.noiseBurst(a.ctx, a.out, a.noise, {
      dur: 0.009,
      gain: 0.07 + p * 0.07,
      freq: 2600 + p * 3200,
      q: 4.5,
    });
  }

  /**
   * Call once per frame for every currently charging timed dwell (button hover, layer commit,
   * scale solo-reset, SAM target lock, or trace confirm/reject).
   */
  updateDwell(key: string, progress: number, nowMs: number): void {
    const p = Math.max(0, Math.min(1, progress));
    let tr = this.dwellTrackers.get(key);
    if (!tr) {
      tr = { lastTickMs: -1e9, maxProgress: 0, lastSeenMs: nowMs };
      this.dwellTrackers.set(key, tr);
    }
    tr.lastSeenMs = nowMs;
    if (p > tr.maxProgress) tr.maxProgress = p;

    const intervalMs = 150 - p * 95; // 150 ms -> 55 ms as progress approaches 1.0
    if (p > 0.02 && p < 0.995 && nowMs - tr.lastTickMs >= intervalMs) {
      tr.lastTickMs = nowMs;
      this.playDwellGrain(p);
    }
  }

  /** Mark a dwell key as completed so pruning does not treat it as an aborted dwell. */
  completeDwell(key: string): void {
    this.dwellTrackers.delete(key);
  }

  /** Clear all active dwell trackers without playing cancel sounds (e.g. on mode switch). */
  clearAllDwells(): void {
    this.dwellTrackers.clear();
  }

  /**
   * Prune dwells that were NOT updated this frame; if a dwell had progressed past 25%
   * and vanished without completing, play a soft cancel (4A).
   */
  pruneDwells(activeKeys: ReadonlySet<string>, nowMs: number, playCancelOnAbort = true): void {
    for (const [key, tr] of this.dwellTrackers) {
      if (activeKeys.has(key)) continue;
      if (nowMs - tr.lastSeenMs > 90) {
        if (playCancelOnAbort && tr.maxProgress >= 0.25 && tr.maxProgress < 0.98) {
          this.playCancel();
        }
        this.dwellTrackers.delete(key);
      }
    }
  }

  /* ---- 2A: Switch Click + Pure Pip (Trigger / Activate) ---- */

  playTrigger(): void {
    const a = this.ensureAudio();
    if (!a) return;
    this.noiseBurst(a.ctx, a.out, a.noise, { dur: 0.012, gain: 0.22, freq: 2600, q: 2.0 });
    this.tone(a.ctx, a.out, { type: "sine", freq: 880, dur: 0.09, gain: 0.18, attack: 0.002 });
  }

  /* ---- 3A: Physical Stamp + Shimmer (Commit / Stamp / Finish) ---- */

  playCommit(): void {
    const a = this.ensureAudio();
    if (!a) return;
    this.tone(a.ctx, a.out, { type: "sine", freq: 150, freqEnd: 58, dur: 0.09, gain: 0.34, attack: 0.002 });
    this.noiseBurst(a.ctx, a.out, a.noise, { dur: 0.024, gain: 0.18, filterType: "lowpass", freq: 900, q: 1.0 });
    this.tone(a.ctx, a.out, { type: "sine", freq: 523.25, start: 0.035, dur: 0.22, gain: 0.14 });
    this.tone(a.ctx, a.out, { type: "sine", freq: 783.99, start: 0.055, dur: 0.24, gain: 0.13 });
  }

  /* ---- 4A: Soft Descending Fifth (Cancel / Exit / Close / Reset) ---- */

  playCancel(): void {
    const a = this.ensureAudio();
    if (!a) return;
    this.tone(a.ctx, a.out, { type: "sine", freq: 392.0, dur: 0.08, gain: 0.15 });
    this.tone(a.ctx, a.out, { type: "sine", freq: 293.66, start: 0.05, dur: 0.11, gain: 0.14 });
  }

  /* ---- 5B: Vernier Ruler Detents (Continuous Distance-Sensitive Scale) ---- */

  resetScaleTracker(initialScale?: number): void {
    this.lastScaleStep = initialScale !== undefined ? Math.round(initialScale * 10) : null;
  }

  updateScaleDistance(scale: number): void {
    const step = Math.round(scale * 10);
    if (this.lastScaleStep === null) {
      this.lastScaleStep = step;
      return;
    }
    if (step === this.lastScaleStep) return;
    this.lastScaleStep = step;

    const a = this.ensureAudio();
    if (!a) return;
    const isOne = step === 10;
    const clampedStep = Math.max(2, Math.min(40, step));
    const freq = 260 + clampedStep * 32;
    this.noiseBurst(a.ctx, a.out, a.noise, {
      dur: 0.009,
      gain: isOne ? 0.24 : 0.12,
      freq: isOne ? 3600 : 2000 + clampedStep * 70,
      q: 3.2,
    });
    this.tone(a.ctx, a.out, {
      type: "triangle",
      freq,
      dur: isOne ? 0.065 : 0.028,
      gain: isOne ? 0.18 : 0.09,
    });
  }

  /* ---- 6A: Pentatonic Depth Steps (Discrete Distance-Sensitive Layers Rings) ---- */

  playRingStop(kind: "noop" | "trace" | "version" | "clear", versionDepthIndex = 0): void {
    const a = this.ensureAudio();
    if (!a) return;
    if (kind === "noop") {
      this.tone(a.ctx, a.out, { type: "sine", freq: 210, dur: 0.055, gain: 0.13 });
    } else if (kind === "trace") {
      this.fmPing(a.ctx, a.out, { carrier: 1174.66, ratio: 2.0, modDepth: 140, dur: 0.11, gain: 0.15 });
    } else if (kind === "clear") {
      this.tone(a.ctx, a.out, { type: "triangle", freq: 196.0, freqEnd: 155.56, dur: 0.11, gain: 0.16 });
    } else {
      const notes = [659.25, 587.33, 523.25, 440.0, 392.0, 329.63, 293.66]; // E5 D5 C5 A4 G4 E4 D4
      const idx = Math.max(0, Math.min(notes.length - 1, versionDepthIndex));
      this.tone(a.ctx, a.out, { type: "sine", freq: notes[idx], dur: 0.095, gain: 0.17 });
    }
  }

  /* ---- 7A: Warm Studio Telemetry (Mic Open · Gentle Pulse · AI Arrival) ---- */

  playMicOpen(): void {
    const a = this.ensureAudio();
    if (!a) return;
    this.tone(a.ctx, a.out, { type: "sine", freq: 587.33, dur: 0.06, gain: 0.16 });
    this.tone(a.ctx, a.out, { type: "sine", freq: 880.0, start: 0.065, dur: 0.09, gain: 0.16 });
  }

  playPulse(nowMs: number, minIntervalMs = 750, gain = 0.08): void {
    if (nowMs - this.lastPulseAtMs < minIntervalMs) return;
    this.lastPulseAtMs = nowMs;
    const a = this.ensureAudio();
    if (!a) return;
    this.tone(a.ctx, a.out, { type: "sine", freq: 330, dur: 0.08, gain });
  }

  playAiReady(): void {
    const a = this.ensureAudio();
    if (!a) return;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      this.tone(a.ctx, a.out, { type: "sine", freq: f, start: i * 0.055, dur: 0.26, gain: 0.13 });
    });
  }
}
