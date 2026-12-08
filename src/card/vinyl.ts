/*
 * Minimalist 20 RPM Picture-Disc Vinyl Player for Programmable Cards (IDs 32–36).
 *
 * - Plays/pauses Lofi Girl (YouTube ID: CFGLoQIhmow) via a single persistent YT.Player
 *   hosted on youtube-nocookie.com.
 * - Renders a clean, simple spinning picture-disc vinyl inside the programmable card's
 *   drawable area while the card is visible on the desk.
 * - When the card leaves the screen while playing, audio continues uninterrupted and the
 *   vinyl smoothly animates to a compact dock in the top-right corner of the screen; when
 *   the card returns, it smoothly flies back into the card's drawable area.
 */

const LOFI_VIDEO_ID = "CFGLoQIhmow";
const VINYL_RPM = 20;
const TARGET_RAD_PER_SEC = (VINYL_RPM * Math.PI * 2) / 60; // 20 RPM = 120 deg/s (3.0 s/rev)
const CARD_ABSENCE_GRACE_MS = 220;

export type VinylCardPose = {
  /** Center X on overlay canvas (px). */
  x: number;
  /** Center Y on overlay canvas (px). */
  y: number;
  /** Disc radius matching the card's drawable area (px). */
  radius: number;
  /** Card in-plane rotation on the desk (radians). */
  rotation: number;
};

type YtPlayerInstance = {
  playVideo(): void;
  pauseVideo(): void;
  stopVideo(): void;
  mute(): void;
  unMute(): void;
  setVolume(vol: number): void;
  seekTo(seconds: number, allowSeekAhead?: boolean): void;
  getPlayerState?(): number;
  getIframe?(): HTMLIFrameElement | null;
  destroy?(): void;
};

type YtNamespace = {
  loaded?: number;
  Player: new (
    element: HTMLElement | string,
    options: {
      host?: string;
      width?: string | number;
      height?: string | number;
      videoId?: string;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (e: { target: YtPlayerInstance }) => void;
        onStateChange?: (e: { data: number; target: YtPlayerInstance }) => void;
        onError?: (e: { data: number }) => void;
      };
    },
  ) => YtPlayerInstance;
  PlayerState: {
    UNSTARTED: -1;
    ENDED: 0;
    PLAYING: 1;
    PAUSED: 2;
    BUFFERING: 3;
    CUED: 5;
  };
};

declare global {
  interface Window {
    YT?: YtNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<YtNamespace> | null = null;

function loadYouTubeIframeApi(): Promise<YtNamespace> {
  if (window.YT?.Player && window.YT.loaded) {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise<YtNamespace>((resolve) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      if (window.YT) resolve(window.YT);
    };
    const existing = document.querySelector<HTMLScriptElement>('script[src="https://www.youtube.com/iframe_api"]');
    if (!existing) {
      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.async = true;
      document.head.appendChild(script);
    }
  });
  return ytApiPromise;
}

function wrapAngle(rad: number): number {
  return rad - Math.PI * 2 * Math.round(rad / (Math.PI * 2));
}

function expLerpFactor(dtSec: number, tauSec: number): number {
  return 1 - Math.exp(-dtSec / Math.max(0.001, tauSec));
}

export class CardVinylPlayer {
  private readonly hostEl: HTMLElement;
  private readonly coverImg: HTMLImageElement;
  private coverLoaded = false;

  private player: YtPlayerInstance | null = null;
  private playerReady = false;
  private playerBooting = false;
  private wantedPlaying = false;
  private isPlaying = false;
  private isBuffering = false;
  private mutedFallback = false;
  private playRequestedAtMs = 0;

  // Spin physics (20 RPM)
  private spinAngle = 0;
  private spinVel = 0;
  private lastStepMs = 0;

  // Card <-> Top-Right Dock smooth animation state
  private hasInitGeom = false;
  private curX = 0;
  private curY = 0;
  private curR = 48;
  private curBaseRot = 0;
  private curAlpha = 0;
  private dockBlend = 0; // 0 = on card, 1 = docked top-right
  private dockedPersistent = false;
  private lastCardSeenMs = -Infinity;
  private lastCardPose: VinylCardPose | null = null;

  private readonly onWindowPointerDown: () => void;

  constructor(hostEl: HTMLElement) {
    this.hostEl = hostEl;

    // Load Lofi Girl cover thumbnail (maxresdefault with hqdefault fallback)
    this.coverImg = new Image();
    this.coverImg.crossOrigin = "anonymous";
    this.coverImg.onload = () => {
      if (this.coverImg.naturalWidth <= 120 && !this.coverImg.src.includes("hqdefault")) {
        this.coverImg.src = `https://i.ytimg.com/vi/${LOFI_VIDEO_ID}/hqdefault.jpg`;
        return;
      }
      this.coverLoaded = true;
    };
    this.coverImg.onerror = () => {
      if (!this.coverImg.src.includes("hqdefault")) {
        this.coverImg.src = `https://i.ytimg.com/vi/${LOFI_VIDEO_ID}/hqdefault.jpg`;
      }
    };
    this.coverImg.src = `https://i.ytimg.com/vi/${LOFI_VIDEO_ID}/maxresdefault.jpg`;

    // If autoplay ever fell back to muted due to browser policy, unmute on the very next click anywhere.
    this.onWindowPointerDown = () => {
      if (this.mutedFallback && this.playerReady && this.player) {
        this.mutedFallback = false;
        this.player.unMute();
        this.player.setVolume(100);
      }
    };
    window.addEventListener("pointerdown", this.onWindowPointerDown, { passive: true });
  }

  get playing(): boolean {
    return this.wantedPlaying;
  }

  get activeAudio(): boolean {
    return this.wantedPlaying || this.isPlaying || this.isBuffering;
  }

  /** Pre-warm the persistent YT.Player inside a user gesture (e.g. Start button click) so audio is unlocked. */
  prime(): void {
    void this.ensurePlayer();
  }

  /** Toggle Lofi Girl playback (Programmable Button A or direct mouse click on disc). */
  togglePlay(): boolean {
    if (this.mutedFallback && this.wantedPlaying && this.playerReady && this.player) {
      this.mutedFallback = false;
      this.player.unMute();
      this.player.setVolume(100);
      return true;
    }
    this.wantedPlaying = !this.wantedPlaying;
    this.playRequestedAtMs = performance.now();
    void this.ensurePlayer().then(() => {
      if (!this.playerReady || !this.player) return;
      if (this.wantedPlaying) {
        this.startPlayback();
      } else {
        this.isBuffering = false;
        this.player.pauseVideo();
      }
    });
    return this.wantedPlaying;
  }

  /** Hit-test overlay canvas coordinates against the visible vinyl disc (on card or docked). */
  hitTest(canvasX: number, canvasY: number, pad = 6): boolean {
    if (this.curAlpha <= 0.2 || this.curR < 6) return false;
    return Math.hypot(canvasX - this.curX, canvasY - this.curY) <= this.curR + pad;
  }

  pause(): void {
    this.wantedPlaying = false;
    this.isPlaying = false;
    this.isBuffering = false;
    this.dockedPersistent = false;
    if (this.playerReady && this.player) {
      try {
        this.player.pauseVideo();
      } catch {
        // Ignore teardown races
      }
    }
  }

  dispose(): void {
    this.pause();
    window.removeEventListener("pointerdown", this.onWindowPointerDown);
    try {
      this.player?.destroy?.();
    } catch {
      // Ignore
    }
    this.player = null;
    this.playerReady = false;
    this.playerBooting = false;
  }

  private startPlayback(): void {
    if (!this.playerReady || !this.player) return;
    this.isBuffering = true;
    this.mutedFallback = false;
    this.playRequestedAtMs = performance.now();
    this.player.unMute();
    this.player.setVolume(100);
    this.player.playVideo();
  }

  private async ensurePlayer(): Promise<void> {
    if (this.player || this.playerBooting) return;
    this.playerBooting = true;
    try {
      const YT = await loadYouTubeIframeApi();
      if (this.player) return;

      const mount = document.createElement("div");
      this.hostEl.replaceChildren(mount);

      const playerVars: Record<string, string | number> = {
        autoplay: 0,
        controls: 0,
        disablekb: 1,
        modestbranding: 1,
        rel: 0,
        iv_load_policy: 3,
        playsinline: 1,
        fs: 0,
        enablejsapi: 1,
      };
      if (location.origin && location.origin.startsWith("http")) {
        playerVars.origin = location.origin;
      }

      this.player = new YT.Player(mount, {
        host: "https://www.youtube-nocookie.com",
        width: "100%",
        height: "100%",
        videoId: LOFI_VIDEO_ID,
        playerVars,
        events: {
          onReady: (e) => {
            this.playerReady = true;
            const iframe = e.target.getIframe?.();
            if (iframe) {
              iframe.setAttribute(
                "allow",
                "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share",
              );
              iframe.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");
            }
            if (this.wantedPlaying) {
              this.startPlayback();
            }
          },
          onStateChange: (e) => {
            const ps = e.data;
            if (ps === YT.PlayerState.PLAYING) {
              this.isPlaying = true;
              this.isBuffering = false;
            } else if (ps === YT.PlayerState.BUFFERING) {
              this.isBuffering = true;
            } else if (ps === YT.PlayerState.PAUSED) {
              this.isPlaying = false;
              this.isBuffering = false;
            } else if (ps === YT.PlayerState.ENDED) {
              if (this.wantedPlaying) {
                e.target.seekTo(0, true);
                e.target.playVideo();
              } else {
                this.isPlaying = false;
                this.isBuffering = false;
              }
            }
          },
          onError: () => {
            this.isPlaying = false;
            this.isBuffering = false;
          },
        },
      });
    } finally {
      this.playerBooting = false;
    }
  }

  /**
   * Advance spin physics and card <-> top-right dock animation, then draw the simpler 20 RPM
   * picture-disc vinyl onto the unified 2D overlay canvas.
   */
  updateAndDraw(
    ctx: CanvasRenderingContext2D,
    canvasW: number,
    canvasH: number,
    cardPose: VinylCardPose | null,
    nowMs: number,
  ): void {
    const dt = this.lastStepMs > 0 ? Math.min(0.05, Math.max(0.001, (nowMs - this.lastStepMs) / 1000)) : 1 / 60;
    this.lastStepMs = nowMs;

    // Autoplay policy safety fallback: if unmuted play stayed stuck in UNSTARTED/CUED for >1.6s, retry muted.
    if (
      this.wantedPlaying &&
      this.playerReady &&
      this.player &&
      !this.isPlaying &&
      !this.mutedFallback &&
      nowMs - this.playRequestedAtMs > 1600
    ) {
      const ps = this.player.getPlayerState?.();
      if (ps === -1 || ps === 5) {
        this.mutedFallback = true;
        this.player.mute();
        this.player.playVideo();
      }
    }

    // 1. Update 20 RPM spin physics (smooth spin-up & coast-down)
    const shouldSpin = this.isPlaying || (this.wantedPlaying && this.isBuffering);
    const targetVel = shouldSpin ? TARGET_RAD_PER_SEC : 0;
    const velTau = targetVel > this.spinVel ? 0.45 : 0.85;
    this.spinVel += (targetVel - this.spinVel) * expLerpFactor(dt, velTau);
    if (!shouldSpin && this.spinVel < 0.01) this.spinVel = 0;
    this.spinAngle = (this.spinAngle + this.spinVel * dt) % (Math.PI * 2);

    // 2. Determine target mode: on card drawable area vs docked in top-right corner vs hidden
    if (cardPose) {
      this.lastCardSeenMs = nowMs;
      this.lastCardPose = cardPose;
    }

    const cardPresent = Boolean(cardPose || (this.lastCardPose && nowMs - this.lastCardSeenMs <= CARD_ABSENCE_GRACE_MS));
    const dockR = Math.max(38, Math.min(54, Math.round(Math.min(canvasW, canvasH) * 0.068)));
    const dockX = canvasW - dockR - 20;
    const dockY = dockR + 20;

    let targetMode: "card" | "dock" | "hidden";
    if (cardPresent && this.lastCardPose) {
      targetMode = "card";
      this.dockedPersistent = false;
    } else if (this.activeAudio || this.dockedPersistent) {
      targetMode = "dock";
      this.dockedPersistent = true;
    } else {
      targetMode = "hidden";
    }

    if (targetMode === "hidden" && this.curAlpha < 0.01) {
      this.curAlpha = 0;
      this.hasInitGeom = false;
      return;
    }

    // 3. Smoothly animate position, size, rotation, and opacity
    if (targetMode === "card" && this.lastCardPose) {
      const p = this.lastCardPose;
      if (!this.hasInitGeom) {
        this.curX = p.x;
        this.curY = p.y;
        this.curR = p.radius;
        this.curBaseRot = p.rotation;
        this.dockBlend = 0;
        this.hasInitGeom = true;
      } else {
        // Tight tracking once seated on card; smooth flight when returning from the top-right dock.
        const returning = this.dockBlend > 0.06;
        const kPos = expLerpFactor(dt, returning ? 0.13 : 0.025);
        this.curX += (p.x - this.curX) * kPos;
        this.curY += (p.y - this.curY) * kPos;
        this.curR += (p.radius - this.curR) * kPos;
        this.curBaseRot += wrapAngle(p.rotation - this.curBaseRot) * kPos;
        this.dockBlend += (0 - this.dockBlend) * expLerpFactor(dt, 0.13);
      }
      this.curAlpha += (1 - this.curAlpha) * expLerpFactor(dt, 0.08);
    } else if (targetMode === "dock") {
      if (!this.hasInitGeom) {
        this.curX = dockX;
        this.curY = dockY;
        this.curR = dockR;
        this.curBaseRot = 0;
        this.dockBlend = 1;
        this.hasInitGeom = true;
      } else {
        const kDock = expLerpFactor(dt, 0.14);
        this.curX += (dockX - this.curX) * kDock;
        this.curY += (dockY - this.curY) * kDock;
        this.curR += (dockR - this.curR) * kDock;
        this.curBaseRot += wrapAngle(0 - this.curBaseRot) * kDock;
        this.dockBlend += (1 - this.dockBlend) * kDock;
      }
      this.curAlpha += (1 - this.curAlpha) * expLerpFactor(dt, 0.08);
    } else {
      // Fading out while paused and card is off-screen
      this.curAlpha += (0 - this.curAlpha) * expLerpFactor(dt, 0.1);
      if (this.curAlpha < 0.01) {
        this.curAlpha = 0;
        this.hasInitGeom = false;
        return;
      }
    }

    this.drawDisc(ctx, this.curX, this.curY, this.curR, this.curBaseRot + this.spinAngle, this.curAlpha, this.dockBlend);
  }

  private drawDisc(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    r: number,
    rot: number,
    alpha: number,
    dockBlend: number,
  ): void {
    if (r < 6 || alpha <= 0.01) return;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(x, y);

    // 1. Soft platter shadow (slightly stronger when docked in the top-right corner)
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
    ctx.shadowBlur = 10 + dockBlend * 10;
    ctx.shadowOffsetY = 3 + dockBlend * 3;
    ctx.fillStyle = "#111216";
    ctx.fill();
    ctx.restore();

    // 2. Rotating picture-disc vinyl surface
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.clip();

    ctx.rotate(rot);

    if (this.coverLoaded && this.coverImg.naturalWidth > 0 && this.coverImg.naturalHeight > 0) {
      // Center-crop cover image cleanly to fill the circular vinyl face
      const iw = this.coverImg.naturalWidth;
      const ih = this.coverImg.naturalHeight;
      const side = Math.min(iw, ih);
      const sx = (iw - side) * 0.5;
      const sy = (ih - side) * 0.5;
      ctx.drawImage(this.coverImg, sx, sy, side, side, -r, -r, r * 2, r * 2);
    } else {
      const grad = ctx.createRadialGradient(0, 0, r * 0.15, 0, 0, r);
      grad.addColorStop(0, "#2b2f3a");
      grad.addColorStop(1, "#12141a");
      ctx.fillStyle = grad;
      ctx.fillRect(-r, -r, r * 2, r * 2);
    }

    // Minimalist inner label ring + small rotation dot so 20 RPM motion reads clearly
    ctx.strokeStyle = "rgba(255, 255, 255, 0.34)";
    ctx.lineWidth = Math.max(1, r * 0.016);
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.24, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
    ctx.beginPath();
    ctx.arc(0, -r * 0.17, Math.max(1.6, r * 0.026), 0, Math.PI * 2);
    ctx.fill();

    ctx.restore(); // end clip + rotation

    // 3. Stationary (non-rotating) subtle specular sheen across the disc
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.96, 0, Math.PI * 2);
    ctx.clip();
    const sheen = ctx.createLinearGradient(-r, -r, r, r);
    sheen.addColorStop(0.0, "rgba(255, 255, 255, 0.14)");
    sheen.addColorStop(0.32, "rgba(255, 255, 255, 0.0)");
    sheen.addColorStop(0.68, "rgba(255, 255, 255, 0.0)");
    sheen.addColorStop(1.0, "rgba(255, 255, 255, 0.10)");
    ctx.fillStyle = sheen;
    ctx.fillRect(-r, -r, r * 2, r * 2);
    ctx.restore();

    // 4. Crisp outer vinyl rim
    ctx.strokeStyle = "#0e1014";
    ctx.lineWidth = Math.max(2, r * 0.055);
    ctx.beginPath();
    ctx.arc(0, 0, r - ctx.lineWidth * 0.5, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = this.isPlaying ? "rgba(74, 222, 128, 0.65)" : "rgba(255, 255, 255, 0.28)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.stroke();

    // 5. Center spindle hole
    const holeR = Math.max(3.5, r * 0.095);
    ctx.fillStyle = "#111318";
    ctx.beginPath();
    ctx.arc(0, 0, holeR, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.55)";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // 6. Subtle center play icon when paused (both on card and docked; no text labels)
    if (!this.wantedPlaying && !this.isPlaying) {
      const pr = Math.max(10, r * 0.24);
      ctx.fillStyle = "rgba(10, 12, 16, 0.68)";
      ctx.beginPath();
      ctx.arc(0, 0, pr, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.moveTo(-pr * 0.28, -pr * 0.42);
      ctx.lineTo(pr * 0.46, 0);
      ctx.lineTo(-pr * 0.28, pr * 0.42);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }
}
