# SCHEMA

**A paper-based programmable drawing medium.**  
Real-time computer vision, printed fiducial cards, and generative rendering—running locally in the browser on an ordinary desk.

<p align="center">
  <img
    src="presentation/assets/highlights/papershop-06-scale-stamp-compose.gif"
    alt="SCHEMA Papershop — resizing, stamping, duplicating, and layering live pixel art across physical paper cards on a desk"
    width="520"
  />
</p>

<p align="center">
  <a href="https://www.youtube.com/watch?v=Ywe-upvalL4">Papershop Demo (1:00)</a> &nbsp;·&nbsp;
  <a href="https://www.youtube.com/watch?v=30h9iPntX54">Lucida Desk Demo (0:54)</a> &nbsp;·&nbsp;
  <a href="presentation/index.html">Presentation Deck</a> &nbsp;·&nbsp;
  <a href="docs/08-card-exp.html">4-Up Card Printer</a>
</p>

---

## Getting Started

SCHEMA turns ordinary printed sheets, a pen, and an overhead webcam into a live spatial art sandbox—no projector, no tablet, no stylus.

### What You Need

- **A printer & US Letter paper** (cardstock feels even better) + scissors
- **An overhead webcam** (or mounted phone camera) aimed down at a well-lit desk
- **A pen or marker** with clean contrast on white paper
- **Chrome or Edge** (requires WebAssembly SIMD, WebGL2, and WebCodecs for zero-copy frame capture)

### 1. Print & Cut Your Cards

Open the built-in 4-up card printer via the **Print** button in the app toolbar—or open [`docs/08-card-exp.html`](docs/08-card-exp.html) directly:

1. Select a card ID range (e.g. `1–4` for standard cards, or toggle **Programmable A–E** for custom softkey cards).
2. Print on **US Letter (8.5 × 11 in)** at **100% actual scale**—disable *"Fit to page"* or printer scaling so the `3.76 mm` fiducial cells stay physically exact.
3. Cut flush along the outer `1.5c` quiet-zone trim lines (`101.6 × 131.7 mm` per card). Every printed millimeter is intentional; leave the `5.6 mm` white outer quiet border intact so the tracker locks cleanly against desk edges.

> Need full-sheet or half-sheet tracing sheets for the standalone Camera Lucida overlay (`lucida.html`)? Use [`printer.html`](printer.html).

### 2. Run Locally

```bash
npm install
npm run dev
```

Open the root URL in your browser (`index.html`). To enable generative rendering, voice prompts, and point-to-segment extraction, enter your API keys directly in the top toolbar (stored locally in `localStorage`) or configure `.env` from [`.env.example`](.env.example):

| Key | Used For | Module |
| --- | --- | --- |
| `GEMINI_API_KEY` | Sketch/trace-to-image rendering & composition | [`src/card/render.ts`](src/card/render.ts) |
| `ELEVENLABS_API_KEY` | Live voice transcription for spoken prompts | [`src/card/voice.ts`](src/card/voice.ts) |
| `FAL_AI_API_KEY` | Interactive fingertip point-to-segment | [`src/card/segment.ts`](src/card/segment.ts) |

### 3. Calibrate Your Webcam

Accurate camera intrinsics (`fx, fy, cx, cy` and Brown–Conrady lens distortion) keep the desk plane flat and prevent millimeter drift when cards tilt or slide toward the corners.

- **Guided In-Browser Calibration (Recommended):** Click **Calibrate** in the toolbar. Hold a single printed card through the 3×3 coverage grid and tilted guide poses until the stability ring locks each capture. SCHEMA runs a two-stage Zhang + Levenberg–Marquardt solve in-browser (`src/card/calibrate.ts`) and saves the profile per webcam in `localStorage`.
- **Offline Chessboard Calibration:** Capture chessboard stills and run `npm run calibrate` (`scripts/cv-calibrate.ts`) to write default intrinsics into [`src/cv/intrinsics.json`](src/cv/intrinsics.json).

### 4. Lock the Desk & Draw

1. Click **Start** to begin live webcam tracking.
2. Place a printed card flat on your desk until the top-down perspective-rectified plane locks in (click **Reset plane** anytime you bump the camera).
3. Optional: click **Camera** to open the manual focus & exposure reticle HUD so autofocus never hunts while your hand enters the frame.
4. Fill the top-left circle on a card with your pen so ink extraction adapts to your exact ink color under room lighting, then draw, dwell on bottom icons (`1000 ms`), and compose across cards.

---

## Design Notes

*Distilled from the [SCHEMA presentation deck](presentation/index.html).*

### Can We Build an Art Tool Under the Principles of Programming Languages?

In 2019, Leslie Lamport summed up computer science in one line: *"Abstraction, abstraction, abstraction!"* Thirty years earlier, Gerald Jay Sussman paired it with its twin in *SICP* (1986): a programming language needs both **means of abstraction** and **means of combination**.

Drawing already has a centuries-old instrument for abstraction—the **line and trace** of the Camera Lucida. Modern optical prisms (NeoLucida) and AR phone overlays keep the camera rigidly fixated and force awkward posture or hand occlusion. Tracking the paper itself frees the sheet, yet tracing alone raises a deeper question: *where does creativity live?*

Anthropologist Tim Ingold's [*The Textility of Making*](presentation/index.html#6) (2010) reframes creativity not as projecting a finished mental blueprint onto passive matter, but as a living **feedback loop** between hand, tool, and material. Generative analogical sketching tools like *Inkspire* (CHI 2025) validate that loop digitally—while spatial paper systems like Bret Victor's *Dynamicland* prove the power of physical composition, yet still lean on a detached keyboard rather than the stroke itself, leaving open how spatial and temporal composition (*Dream Brush*) can merge into direct **symbolic → semantic manipulation**.

### Form Factor: Card + Canvas

Rather than mirroring desktop menus on paper, SCHEMA treats physical and digital actions as one shared task vocabulary:

| Task | Mode | What It Does |
| --- | --- | --- |
| **Flip** | Physical | Turn a card face-down to hide its digital content on the desk |
| **Move · Rotate · Arrange** | Physical | Direct bimanual spatial composition in 1:1 millimeter space |
| **Layer** | Physical | The last touched card automatically surfaces on top |
| **Point at** | Hybrid | Point with an index finger to select and segment drawn parts |
| **Draw on** | Hybrid | Trace live references or sketch freely with real ink |
| **Gestures** | Digital | Pinch/drag to resize stamps and scrub version history |
| **Voice** | Digital | Hold and speak to attach semantic intention to a sketch |
| **Stamp** | Digital | Imprint and duplicate card content onto the shared canvas |

### Hardware-on-Paper Iterations (`v0 → v5`)

1. **Hand Occlusion (`v0 → v1`):** Four-corner ArUco tags break the instant a resting wrist hides one corner. Replacing them with a continuous **24 × 32 two-track complementary border fiducial** keeps 3D pose locked even when hands cover half the sheet—letting you draw straight across the edge.
2. **Ink Tracking & 1-Bit Iconography (`v1 → v3`):** Added a pen-filled top-left swatch circle so ink segmentation adapts automatically to ink hue and ambient light. Across **46 vector explorations in 9 functional groups** ([`docs/09-icon-sheet.html`](docs/09-icon-sheet.html)), each icon was tuned on a `16 × 16` 1-bit grid to stay crisp at `5.5 mm` print scale.
3. **Geometry & Mistake Prevention (`v3 → v4`):**
   - **Expanded Drawable Area (`+23%`):** Removing the `8.9 mm` outer slot margin of `v1` and cutting flush on the `1.5c` quiet zone grew cells from `3.34 mm` to `3.76 mm`. Stripping every inner printed box divider opened a borderless **`64.0 × 68.9 mm` (`44.1 cm²`)** drawing field with a `6.0 mm` anti-mistake buffer above the toolbar.
   - **Expanded Touch Targets (`2.08×` Area):** In `v2–v3`, boxed `9.8 × 9.8 mm` (`96 mm²`) buttons were narrower than a `Ø 13 mm` fingertip, inviting accidental neighbor hits. In `v4`, icons stay tangent to the safe frame while invisible hit-zones bleed `0.875c` (`3.3 mm`) into the L/B/R quiet zones—creating five gapless **`14.1 × 14.1 mm` (`199 mm²`)** square targets that cleanly contain a single fingertip.
4. **Programmability (`v4 → v5`):** Swapping fixed icons for generic bracketed **`A–E`** softkeys turns a sheet of paper into an open programmable surface—demonstrated by the physical Lo-fi Record Player card that spins on paper and pops out to ambient playback when lifted.

### Looking Ahead

As real-time generative models achieve continuous scene physics—like adaptive lighting and shadows—SCHEMA points toward **realtime symbolic → semantic manipulation**: sketching one bird plus a trajectory curve to spawn a flock (*Part → Whole*), hatching a tiny square to load a live procedural brush (*Style Swatch*), or combining abstract symbols like rain + seed to blossom a flower directly on paper.

---

## Developer Documentation

### Pages & Entry Points

Built as a Vite + TypeScript multi-page application configured in [`vite.config.ts`](vite.config.ts):

| Page | Purpose | Entry Module |
| --- | --- | --- |
| [`index.html`](index.html) | **Paper Card Sandbox** — multi-card top-down desk, ink extraction, hand gestures, voice/AI render, calibration HUD | [`src/card/app.ts`](src/card/app.ts) |
| [`lucida.html`](lucida.html) | **Lucida Desk** — single-sheet perspective-rectified camera-lucida overlay with WebGL2 compositing | [`src/lucida/app.ts`](src/lucida/app.ts) |
| [`printer.html`](printer.html) | **Marker Printer** — US Letter full (1-up), half (2-up), or quad (4-up) fiducial sheet generator | [`src/printer.ts`](src/printer.ts) |
| [`cv.html`](cv.html) | **CV Debugger** — live quad overlays, IDs, 3D pose axes, saddle/chain debug view, and frame timings | [`src/cv/app.ts`](src/cv/app.ts) |
| [`docs/08-card-exp.html`](docs/08-card-exp.html) | **4-Up Card Printer & Geometry Spec** — print-ready `v4` & programmable `A–E` cards with quiet-zone overlays | Standalone |
| [`docs/09-icon-sheet.html`](docs/09-icon-sheet.html) | **1-Bit Icon Sheet** — interactive sheet of all 46 explored `16 × 16` icons across 9 categories | Standalone |
| [`presentation/index.html`](presentation/index.html) | **Project Presentation Deck** — 17-slide dark-theme deck with interactive geometry evolution | Standalone |

### Core Subsystems

#### 1. WebAssembly SIMD Fiducial Tracker (`src/cv/`)

The vision core is a hand-written WebAssembly SIMD pipeline (`src/cv/wasm/00-header.wat` → `06-pipeline.wat`) compiled to `tracker.wasm` via `wabt` (`src/cv/wasm/build.mjs`), hot-rebuilt automatically during `npm run dev` by the custom `wasmPlugin()` in [`vite.config.ts`](vite.config.ts):

- **Zero-Copy Capture (`src/cv/browser.ts`):** `FrameGrabber` copies WebCodecs `VideoFrame` luma planes straight into WASM linear memory (falling back to Canvas2D RGBA readback when unavailable).
- **Marker Code (`src/printer/marker.ts`):** Unified `24 × 32` cell border (`N = 96` perimeter bits = 48-bit aperiodic sync sequence interleaved with a whitened nested `(48, 12)` linear ID code across `4,096` IDs; `d_min = 20` for IDs `< 128`, `18` for `< 1024`, `14` for `< 4096`), asymmetric top-left `2 × 2` origin tile, and `1.5c` quiet zones.
- **Per-Frame Pipeline (`src/cv/tracker.ts`):**
  1. `01-dense.wat` — SIMD smoothing & ChESS-style sub-pixel X-junction (saddle) extraction
  2. `02-chains.wat` — spatial hashing & alternating-polarity collinear chaining with 1D projective rulers
  3. `03-homography.wat` / `04-detector.wat` — fragment-pair hypotheses, Huber-weighted Gauss–Newton homography refinement, and SIMD differential maximum-likelihood bit decoding
  4. `05-pose.wat` — planar 3D pose decomposition (Zhang)
  5. `06-pipeline.wat` — frame-to-frame temporal tracking with median-shift translation rescue
- **Hand Tracking (`src/cv/hand.ts`):** MediaPipe Tasks Vision (`@mediapipe/tasks-vision`) index-fingertip tracking smoothed through a configurable 1€ filter (`src/card/filter.ts`).

#### 2. Paper Card Sandbox (`src/card/`)

- **Geometry & Desk Plane:** `layout.ts` (exact `v4` cell/mm bounds & hit zones), `desk.ts` (shared 1:1 millimeter rectified desk plane), `undistort.ts` (radial/tangential lens undistortion), `calibrate.ts` + `calibrate-ui.ts` (in-browser Zhang + LM camera calibration), `camera-control.ts` (manual focus/exposure HUD).
- **Drawing & Manipulation:** `ink.ts` (swatch-calibrated ink segmentation), `capture.ts` (pan-scan region capture), `extract.ts` (rectified card extraction), `trace.ts` (full-viewport Lucida trace mode), `hover.ts` (dwell buttons & 4× trigger safety zones), `scale.ts` (bimanual resize), `versions.ts` (per-card render history), `sound.ts` (tactile WebAudio feedback).
- **AI & Programmable Cards:** `render.ts` (Gemini sketch/trace rendering), `voice.ts` (16 kHz mic capture + ElevenLabs transcription), `segment.ts` (Fal.ai point segmentation), `vinyl.ts` (programmable `A–E` card Lo-fi Record Player).

#### 3. Lucida WebGL2 Overlay (`src/lucida/`)

Two-stage WebGL2 renderer (`renderer.ts`) with a `warp` shader (homography + Brown–Conrady lens model into `24 × 32` paper space) and a `composite` shader blending white sheet, reference artwork, and rectified live camera feed at independent opacities, paired with smooth in-plane rotation (`view.ts`) and SVG transform handles (`app.ts`).

### Scripts & Commands

```bash
npm run dev          # Start Vite dev server (auto-rebuilds .wat -> tracker.wasm on save)
npm run build:wasm   # Compile src/cv/wasm/*.wat -> src/cv/wasm/tracker.wasm
npm run build        # Build WASM + TypeScript typecheck + production Vite bundle (dist/)
npm run preview      # Preview production build locally
npm run calibrate    # Offline chessboard camera calibration -> src/cv/intrinsics.json
npm run format       # Format codebase with oxfmt
npx tsx scripts/cv-test.ts   # Run offline CV tracker benchmarks
```

### Project Layout

```text
schema/
├── index.html             # Paper Card Sandbox (main app)
├── lucida.html            # Standalone Camera Lucida overlay
├── printer.html           # Fiducial marker sheet printer
├── cv.html                # Live CV tracker debugger
├── src/
│   ├── card/              # Desk plane, ink extraction, gestures, calibration, AI & programmable cards
│   ├── cv/                # MarkerTracker, FrameGrabber, MediaPipe hands, intrinsics, WASM SIMD (.wat)
│   ├── lucida/            # WebGL2 perspective warp + composite renderer
│   └── printer/           # 24×32 two-track fiducial encoder & SVG generator
├── scripts/               # Offline camera calibration & CV benchmark harness
├── docs/                  # First-principles design notes, 4-up card printer (08), icon sheet (09)
└── presentation/          # 17-slide presentation deck & optimized WebP/GIF assets
```

---

## License

MIT — see [LICENSE](LICENSE).
