# Papershop

**A paper-based programmable drawing medium.**  
Real-time computer vision, printed fiducial cards, and generative rendering—running locally in the browser on an ordinary desk.

<p align="center">
  <a href="https://chuanqisun.github.io/papershop/"><strong>Launch Papershop</strong></a> &nbsp;·&nbsp;
  <a href="https://chuanqisun.github.io/papershop/template.html">Print template</a> &nbsp;·&nbsp;
  <a href="https://chuanqisun.github.io/papershop/presentation/">Presentation</a>
  <br />
  Papershop Demo (<a href="https://www.instagram.com/p/Dgrg4GTv9-l/">Instagram</a> · <a href="https://www.youtube.com/watch?v=Ywe-upvalL4">YouTube</a>) &nbsp;·&nbsp;
  Lucida Desk Demo (<a href="https://www.instagram.com/p/DgjkkrDOgO6/">Instagram</a> · <a href="https://www.youtube.com/watch?v=30h9iPntX54">YouTube</a>)
</p>

### Highlights

<table>
  <tr>
    <td align="center" width="25%">
      <img src="presentation/assets/highlights/papershop-01-multi-card-sandbox.gif" alt="Four live tracked pixel-art cards arranged on the desk" width="100%" /><br />
      <sub><strong>Multi-Card Sandbox</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="presentation/assets/highlights/papershop-02-lofi-card.gif" alt="Programmable lo-fi vinyl card spinning on paper" width="100%" /><br />
      <sub><strong>Programmable Lo-Fi Card</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="presentation/assets/highlights/papershop-03-draw-to-render.gif" alt="Drawing a train on paper and rendering into pixel art" width="100%" /><br />
      <sub><strong>Draw → Render</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="presentation/assets/highlights/papershop-04-trace-to-render.gif" alt="Tracing a castle reference onto paper and rendering" width="100%" /><br />
      <sub><strong>Trace → Render</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="25%">
      <img src="presentation/assets/highlights/papershop-05-ink-swatch-fuji.gif" alt="Filling the ink swatch circle and sketching Mt. Fuji" width="100%" /><br />
      <sub><strong>Ink Swatch + Sketch → Fuji</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="presentation/assets/highlights/papershop-06-scale-stamp-compose.gif" alt="Scaling, stamping, duplicating, and layering cards on the canvas" width="100%" /><br />
      <sub><strong>Scale, Stamp &amp; Compose</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="presentation/assets/highlights/papershop-07-scan-final-scene.gif" alt="Scanning the multi-card canvas into one unified pixel art scene" width="100%" /><br />
      <sub><strong>Scan &amp; Final Composition</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="presentation/assets/highlights/lucida-01-occlusion-tracking.gif" alt="Both hands covering four fiducial sheets while 3D tracking stays locked" width="100%" /><br />
      <sub><strong>Occlusion-Proof Tracking</strong></sub>
    </td>
  </tr>
</table>

---

## Getting Started

Papershop turns ordinary printed sheets, a pen, and an overhead webcam into a live spatial art sandbox—no projector, no tablet, no stylus. You can run directly from the hosted site at **[chuanqisun.github.io/papershop](https://chuanqisun.github.io/papershop/)** (all tracking runs 100% client-side in WebAssembly).

### What You Need

- **A printer & US Letter paper** (cardstock feels even better) + scissors
- **An overhead webcam** (or mounted phone camera) aimed down at a well-lit desk
- **A pen or marker** with clean contrast on white paper
- **Chrome or Edge** (uses WebAssembly SIMD, WebGL2, and WebCodecs for zero-copy frame capture)

### 1. Print Template & Cut Cards

Open the **[Template](https://chuanqisun.github.io/papershop/template.html)** to **[Print template](https://chuanqisun.github.io/papershop/template.html)** (also accessible anytime via the **Print template** button in the Papershop toolbar):

1. Pick an ID range (e.g. `1–4` for standard drawing cards, or switch to **Programmable A–E** for custom softkey cards).
2. Print on **US Letter (8.5 × 11 in)** at **100% actual scale**—disable *"Fit to page"* or printer scaling so the `3.76 mm` fiducial cells stay physically exact.
3. Cut flush along the outer `1.5c` quiet-zone trim lines (`101.6 × 131.7 mm` per card). Every printed millimeter is intentional; keep the `5.6 mm` white outer quiet border intact so the tracker locks cleanly against desk edges.

> Looking for full-sheet or half-sheet tracing paper for the standalone **[Lucida Desk](https://chuanqisun.github.io/papershop/lucida.html)** overlay? Print them from the **[Marker Sheet Printer](https://chuanqisun.github.io/papershop/printer.html)**.

### 2. Launch & Add API Keys

Open **[https://chuanqisun.github.io/papershop/](https://chuanqisun.github.io/papershop/)** (or run locally with `npm install && npm run dev`).

Marker tracking, desk rectification, ink extraction, and stamping work with zero keys. To unlock generative rendering, spoken prompts, and point-to-segment extraction, paste your keys into the top toolbar (stored only in your browser's `localStorage`):

| Key | Powers | Module |
| --- | --- | --- |
| `GEMINI_API_KEY` | Sketch/trace-to-image rendering & scene composition | [`src/card/render.ts`](src/card/render.ts) |
| `ELEVENLABS_API_KEY` | Live voice transcription for spoken prompts | [`src/card/voice.ts`](src/card/voice.ts) |
| `FAL_AI_API_KEY` | Interactive fingertip point-to-segment | [`src/card/segment.ts`](src/card/segment.ts) |

### 3. Calibrate Your Webcam

Accurate camera intrinsics (`fx, fy, cx, cy` and Brown–Conrady lens distortion) keep the desk plane flat and prevent millimeter drift as cards tilt or slide toward frame corners.

- **Guided In-Browser Calibration (Recommended):** Click **Calibrate** in the toolbar. Hold a single printed card through the 3×3 coverage grid and tilted guide poses until the stability lock captures views; Papershop runs a two-stage Zhang + Levenberg–Marquardt solve directly in the browser (`src/card/calibrate.ts`) and saves the profile per webcam in `localStorage`.
- **Offline Chessboard Calibration:** When developing locally, capture chessboard stills and run `npm run calibrate` (`scripts/cv-calibrate.ts`) to bake default intrinsics into [`src/cv/intrinsics.json`](src/cv/intrinsics.json).

### 4. Lock the Desk & Draw

1. Click **Start** to begin live webcam tracking.
2. Place a printed card flat on your desk until the top-down perspective-rectified plane locks in (click **Reset plane** anytime the camera moves).
3. Optional: click **Camera** to open the manual focus & exposure reticle HUD so autofocus never hunts while your hand enters the frame.
4. Fill the top-left circle on a card with your pen so ink extraction adapts to your exact ink color under room lighting—then draw, dwell on bottom icons (`1000 ms`), and compose across cards.

---

## Design Notes

*Distilled from the [Papershop Presentation](https://chuanqisun.github.io/papershop/presentation/).*

### Can We Build an Art Tool Under the Principles of Programming Languages?

In 2019, Leslie Lamport summed up computer science in one line: *"Abstraction, abstraction, abstraction!"* Thirty years earlier, Gerald Jay Sussman paired it with its twin in *SICP* (1986): a programming language needs both **means of abstraction** and **means of combination**.

Drawing already has a centuries-old instrument for abstraction—the **line and trace** of the Camera Lucida. Modern optical prisms (NeoLucida) and AR phone overlays keep the camera rigidly fixated and force awkward posture or hand occlusion. Tracking the paper itself frees the sheet, yet tracing alone raises a deeper question: *where does creativity live?*

Anthropologist Tim Ingold's [*The Textility of Making*](https://chuanqisun.github.io/papershop/presentation/#6) (2010) reframes creativity not as projecting a finished mental blueprint onto passive matter, but as a living **feedback loop** between hand, tool, and material. Generative analogical sketching tools like *Inkspire* (CHI 2025) validate that loop digitally—while spatial paper systems like Bret Victor's *Dynamicland* prove the power of physical composition, yet still rely on a detached keyboard rather than the stroke itself, leaving open how spatial and temporal composition (*Dream Brush*) can merge into direct **symbolic → semantic manipulation**.

### Form Factor: Card + Canvas

Rather than mirroring desktop menus on paper, Papershop treats physical and digital actions as one shared task vocabulary:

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

1. **Hand Occlusion (`v0 → v1`):** Four-corner ArUco tags fail the instant a resting wrist hides one corner. Replacing them with a continuous **24 × 32 two-track complementary border fiducial** keeps 3D pose locked even when hands cover half the sheet—letting you draw right across the edge.
2. **Ink Tracking & 1-Bit Iconography (`v1 → v3`):** Added a pen-filled top-left swatch circle so ink segmentation adapts automatically to ink hue and ambient light. Across **46 vector explorations in 9 functional groups** ([live icon sheet](https://chuanqisun.github.io/papershop/docs/09-icon-sheet.html)), each glyph was tuned on a `16 × 16` 1-bit grid for `5.5 mm` print legibility.
3. **Geometry & Mistake Prevention (`v3 → v4`):**
   - **Expanded Drawable Area (`+23%`):** Removing the `8.9 mm` outer slot margin of `v1` and cutting flush on the `1.5c` quiet zone grew cells from `3.34 mm` to `3.76 mm`. Stripping every inner printed box divider opened a borderless **`64.0 × 68.9 mm` (`44.1 cm²`)** drawing field with a `6.0 mm` anti-mistake buffer above the toolbar.
   - **Expanded Touch Targets (`2.08×` Area):** In `v2–v3`, boxed `9.8 × 9.8 mm` (`96 mm²`) buttons were narrower than a `Ø 13 mm` fingertip, inviting accidental neighbor hits. In `v4`, printed icons stay tangent to the safe frame while invisible hit-zones bleed `0.875c` (`3.3 mm`) into the L/B/R quiet zones—creating five gapless **`14.1 × 14.1 mm` (`199 mm²`)** square targets that cleanly contain a single fingertip.
4. **Programmability (`v4 → v5`):** Swapping fixed icons for generic bracketed **`A–E`** softkeys turns paper into an open programmable surface—demonstrated by the physical Lo-fi Record Player card that spins on paper and pops out to ambient playback when lifted.

### Design & Engineering Process

Papershop was built through a series of small, focused prototypes and first-principles studies preserved in [`docs/`](docs/):

- **Fiducial Marker Architecture:** First-principles mathematical derivation of the occlusion-robust perimeter marker in [`docs/01-first-principles.md`](docs/01-first-principles.md), an interactive [2-Track Marker Paper Reference](https://chuanqisun.github.io/papershop/docs/02-reference-app.html), and next-generation coding/quiet-zone refinements in [`docs/03-marker-improvments.md`](docs/03-marker-improvments.md).
- **Drawing & Expressive Brush Studies:** Specifying pattern-swatch brushes in [`docs/04-brush.md`](docs/04-brush.md), paired with live browser sandboxes—[Pattern Brush Lab](https://chuanqisun.github.io/papershop/docs/05-brush-exp.html), [Shade Studies](https://chuanqisun.github.io/papershop/docs/06-shade-exp.html), and the early [Paper & CV Widget Lab](https://chuanqisun.github.io/papershop/docs/07-widget-exp.html).
- **Card Layout, Iconography & Sound:** The production [Template & Geometry Spec](https://chuanqisun.github.io/papershop/template.html) (graduated from `docs/08-card-exp.html`), the complete 46-glyph [1-Bit Card UI Icon Sheet](https://chuanqisun.github.io/papershop/docs/09-icon-sheet.html), and tactile audio tuning in the [Card UI Soundboard](https://chuanqisun.github.io/papershop/docs/12-soundboard.html).
- **Voice, Programmability & Trace Mode:** Latency and turn-taking experiments in [Multi-Provider Streaming STT](https://chuanqisun.github.io/papershop/docs/10-half-duplex-example.html), the [Vinyl YouTube Player](https://chuanqisun.github.io/papershop/docs/11-player-exp.html) behind the programmable `v5` card, and integrating full-viewport Lucida tracing in [Tracing Mode × Camera Lucida](https://chuanqisun.github.io/papershop/docs/13-tracing-card-exp.html).

### Looking Ahead

As real-time generative models achieve continuous scene physics—like adaptive lighting and shadows—Papershop points toward **realtime symbolic → semantic manipulation**: sketching one bird plus a trajectory curve to spawn a flock (*Part → Whole*), hatching a tiny square to load a live procedural brush (*Style Swatch*), or combining abstract symbols like rain + seed to blossom a flower directly on paper.

---

## Developer Documentation

### Deployed Pages & Entry Points

Built as a Vite + TypeScript multi-page application configured in [`vite.config.ts`](vite.config.ts) (`base: "/papershop/"`) and deployed automatically to GitHub Pages via [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml):

| Live URL | Purpose | Source |
| --- | --- | --- |
| [chuanqisun.github.io/papershop/](https://chuanqisun.github.io/papershop/) | **Papershop Sandbox** — multi-card desk, ink extraction, hand gestures, voice/AI render, calibration HUD | [`index.html`](index.html) → [`src/card/app.ts`](src/card/app.ts) |
| […/template.html](https://chuanqisun.github.io/papershop/template.html) | **Template** — print-ready `v4` & programmable `A–E` cards with quiet-zone overlays | [`template.html`](template.html) |
| […/lucida.html](https://chuanqisun.github.io/papershop/lucida.html) | **Lucida Desk** — single-sheet perspective-rectified camera-lucida overlay (WebGL2) | [`lucida.html`](lucida.html) → [`src/lucida/app.ts`](src/lucida/app.ts) |
| […/printer.html](https://chuanqisun.github.io/papershop/printer.html) | **Marker Sheet Printer** — US Letter full (1-up), half (2-up), or quad (4-up) marker sheets | [`printer.html`](printer.html) → [`src/printer.ts`](src/printer.ts) |
| […/cv.html](https://chuanqisun.github.io/papershop/cv.html) | **CV Debugger** — live quad overlays, IDs, 3D pose axes, saddle/chain debug view, frame timings | [`cv.html`](cv.html) → [`src/cv/app.ts`](src/cv/app.ts) |
| […/presentation/](https://chuanqisun.github.io/papershop/presentation/) | **Presentation** — 17-slide dark-theme talk with interactive geometry evolution | [`presentation/index.html`](presentation/index.html) |
| […/docs/09-icon-sheet.html](https://chuanqisun.github.io/papershop/docs/09-icon-sheet.html) *(and all `docs/*.html`)* | **Interactive Process Studies** — brush, shade, widget, icon, STT, vinyl, soundboard, and trace labs | [`docs/`](docs/) |

### Core Subsystems

#### 1. WebAssembly SIMD Fiducial Tracker (`src/cv/`)

The vision core is a hand-written WebAssembly SIMD pipeline (`src/cv/wasm/00-header.wat` → `06-pipeline.wat`) compiled to `tracker.wasm` via `wabt` (`src/cv/wasm/build.mjs`), automatically rebuilt on save during `npm run dev` by `wasmPlugin()` in [`vite.config.ts`](vite.config.ts):

- **Zero-Copy Capture (`src/cv/browser.ts`):** `FrameGrabber` copies WebCodecs `VideoFrame` luma planes directly into WASM linear memory (falling back to Canvas2D RGBA readback when unavailable).
- **Marker Code (`src/printer/marker.ts`):** Unified `24 × 32` cell border (`N = 96` perimeter bits = 48-bit aperiodic sync sequence interleaved with a whitened nested `(48, 12)` linear ID code across `4,096` IDs; `d_min = 20` for IDs `< 128`, `18` for `< 1024`, `14` for `< 4096`), asymmetric top-left `2 × 2` origin tile, and `1.5c` quiet zones.
- **Per-Frame Pipeline (`src/cv/tracker.ts`):**
  1. `01-dense.wat` — SIMD smoothing & ChESS-style sub-pixel X-junction (saddle) extraction
  2. `02-chains.wat` — spatial hashing & alternating-polarity collinear chaining with 1D projective rulers
  3. `03-homography.wat` / `04-detector.wat` — fragment-pair hypotheses, Huber-weighted Gauss–Newton homography refinement, and SIMD differential maximum-likelihood bit decoding
  4. `05-pose.wat` — planar 3D pose decomposition (Zhang)
  5. `06-pipeline.wat` — frame-to-frame temporal tracking with median-shift translation rescue
- **Hand Tracking (`src/cv/hand.ts`):** MediaPipe Tasks Vision (`@mediapipe/tasks-vision`) index-fingertip tracking smoothed through a tunable 1€ filter (`src/card/filter.ts`).

#### 2. Paper Card Sandbox (`src/card/`)

- **Geometry & Desk Plane:** `layout.ts` (exact `v4` cell/mm bounds & hit zones), `desk.ts` (shared 1:1 millimeter rectified desk plane), `undistort.ts` (radial/tangential lens undistortion), `calibrate.ts` + `calibrate-ui.ts` (in-browser Zhang + LM camera calibration), `camera-control.ts` (manual focus/exposure HUD).
- **Drawing & Manipulation:** `ink.ts` (swatch-calibrated ink segmentation), `capture.ts` (pan-scan region capture), `extract.ts` (rectified card extraction), `trace.ts` (full-viewport Lucida trace mode), `hover.ts` (dwell buttons & 4× trigger safety zones), `scale.ts` (bimanual resize), `versions.ts` (per-card render history), `sound.ts` (tactile WebAudio feedback).
- **AI & Programmable Cards:** `render.ts` (Gemini sketch/trace rendering), `voice.ts` (16 kHz mic capture + ElevenLabs transcription), `segment.ts` (Fal.ai point segmentation), `vinyl.ts` (programmable `A–E` card Lo-fi Record Player).

#### 3. Lucida WebGL2 Overlay (`src/lucida/`)

Two-stage WebGL2 renderer (`renderer.ts`) with a `warp` shader (homography + Brown–Conrady lens model into `24 × 32` paper space) and a `composite` shader blending white sheet, reference artwork, and rectified live camera feed at independent opacities, paired with smooth in-plane rotation (`view.ts`) and SVG transform handles (`app.ts`).

### Local Development Commands

```bash
npm install          # Install dependencies
npm run dev          # Start Vite dev server (auto-rebuilds .wat -> tracker.wasm on save)
npm run build:wasm   # Compile src/cv/wasm/*.wat -> src/cv/wasm/tracker.wasm
npm run build        # Build WASM + TypeScript typecheck + production bundle + static docs/presentation
npm run preview      # Preview production build locally at /papershop/
npm run calibrate    # Offline chessboard camera calibration -> src/cv/intrinsics.json
npm run format       # Format codebase with oxfmt
npx tsx scripts/cv-test.ts   # Run offline CV tracker benchmarks
```

### Project Layout

```text
papershop/
├── index.html             # Papershop Paper Card Sandbox (main app)
├── template.html          # 4-Up US Letter Card Template (v4 + programmable A–E)
├── lucida.html            # Standalone Camera Lucida overlay
├── printer.html           # Full / half / quad fiducial sheet printer
├── cv.html                # Live CV tracker debugger
├── src/
│   ├── card/              # Desk plane, ink extraction, gestures, calibration, AI & programmable cards
│   ├── cv/                # MarkerTracker, FrameGrabber, MediaPipe hands, intrinsics, WASM SIMD (.wat)
│   ├── lucida/            # WebGL2 perspective warp + composite renderer
│   └── printer/           # 24×32 two-track fiducial encoder & SVG generator
├── scripts/               # Offline camera calibration & CV benchmark harness
├── docs/                  # First-principles specs (.md) & interactive HTML studies (deployed to /docs/)
└── presentation/          # 17-slide Presentation & optimized WebP/GIF assets (deployed to /presentation/)
```

---

## Citation

If you use or reference Papershop in your work, please cite it using the GitHub *"Cite this repository"* button ([`CITATION.cff`](CITATION.cff)) or the BibTeX entry below:

```bibtex
@software{sun2026papershop,
  author  = {Sun, Chuanqi and Cui, Avril},
  title   = {Papershop: A Paper-Based Programmable Drawing Medium},
  year    = {2026},
  url     = {https://github.com/chuanqisun/papershop}
}
```

## License

MIT — see [LICENSE](LICENSE).
