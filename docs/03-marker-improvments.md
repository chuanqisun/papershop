# Marker Design Improvements for Next-Generation Tracking

Empirical findings from implementing and benchmarking the pure-WASM SIMD tracker against the 21-photo (`1280×720`) and 854-frame video (`640×480`) datasets revealed several structural flaws in the current marker specification (`src/printer/marker.ts` / `docs/02-reference-app.html`) that directly limit recall under occlusion, oblique perspective, and motion blur.

This document summarizes each flaw, the measured impact on tracking, and concrete changes for v2 of the marker design.

---

## 1. Critical Flaw: `SYNC_SEQ` Is Completely Periodic (`010101...`)

### What is broken
In `src/printer/marker.ts` (ported from `docs/02-reference-app.html`), `SYNC_SEQ` is initialized to alternating `0, 1, 0, 1, ...` and optimized by flipping **one random bit at a time**, rejecting any mutation with a run length $\ge 3$:

```ts
const seq = Uint8Array.from({ length: 64 }, (_, i) => i & 1);
// ...
seq[idx] ^= 1;
if (!hasLongRun(seq)) { ... }
```

Flipping *any* single bit in `010101...` always creates `000` or `111`, so `hasLongRun(seq)` rejects **100% of all 600 mutations**. The resulting `SYNC_SEQ` is literally:

```text
0101010101010101010101010101010101010101010101010101010101010101
```

### Measured impact on tracking
1. **Fragments cannot self-localize:** An edge fragment cannot determine its cell offset $p \in [0, 127]$, which edge (T/R/B/L) it belongs to, or which side is inside vs. outside the sheet (`reverse_complement(0101...) === 0101...`).
2. **Forced $O(F^2)$ corner extrapolation:** Without sync-locked offsets, the detector must intersect arbitrary pairs of fragments and extrapolate their 1D projective rulers to (possibly occluded) corners. On short fragments (6–10 cells under hand occlusion), tiny sub-pixel noise explodes the 1D cross-ratio when extrapolated across the sheet, causing initial homographies to miss the opposite corner by 20–30+ px.
3. **Parallel-edge occlusion fails:** When a hand covers the middle of a sheet leaving only two *parallel* edges visible (e.g., `RAW_2026-12-04T21-21-30`), L-shape corner intersection cannot fire at all. With an aperiodic sync sequence, two parallel edges with known cell offsets immediately determine all 4 corners and the full 8-DoF homography.
4. **Single-edge tabletop tracking is impossible:** Even with a calibrated camera and known desk plane, a single edge cannot lock its longitudinal shift along the edge.

### Proposed fix
Replace the single-bit hill climber with a **fixed, precomputed aperiodic 64-bit sync constant** generated offline via simulated annealing (or a punctured De Bruijn / m-sequence search) using **run-preserving moves** (e.g., swapping adjacent `01 ↔ 10`, inserting/deleting 2-bit blocks, or allowing run length $\le 2$ by starting from random runs of length 1 and 2):
- Enforce max run length $\le 2$ (still guarantees a transition every 1–2 sync cells).
- Maximize minimum Hamming distance across all 10-bit (or 12-bit) windows against **every cyclic shift** of `S` and **every cyclic shift** of `reverse_complement(S)` (achievable $d_{\min} \ge 3$–$4$ for 12-bit windows).
- Hard-code the verified 64-bit constant directly rather than running a search at runtime.

**Payoff:** Every edge fragment $\ge 16$ cells immediately locks its exact edge, inside/outside orientation, and integer cell index $p$ in one SIMD correlation pass—eliminating corner extrapolation error, enabling parallel-edge and single-edge recovery, and cutting hypothesis refinement time by ~3–5×.

---

## 2. Cell Density (`30 × 42`, $N = 128$) Exceeds Nyquist on Quad Sheets & 480p Video

### What is broken
The current spec uses a fixed $30 \times 42$ cell grid ($N = 128$ perimeter cells) across all paper sizes. On the **Quad letter** layout (the actual printed sheets in `dataset/`), each cell is only **2.77 mm** wide:
- At typical desk distance in `640×480` video and overhead `1280×720` photos (`21-21-18`..`21-21-49`), cells are only **3.4–4.2 px**.
- On oblique views (`21-19-24`), perspective foreshortening squashes far-edge cells down to **2.5–3.2 px**—below the 4–5 px Nyquist minimum needed for clean X-junction detection and quiet-zone separation.
- Under handheld motion blur in `640×480` video, 4 px cells smear across Track A/B and into the quiet zone, capping video coverage at ~41–56%.

### Proposed fix
Introduce a **two-tier physical grid** (or make the smaller grid the default for Quad/Half cards):

| Tier | Grid ($W \times H$) | Perimeter $N$ | Sync / ID bits | Cell size on Quad | Sensor size @ 480p |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Compact (Cards / Quad)** | `20 × 28` (or `22 × 30`) | `80` (or `88`) | `40 + 40` (or `44 + 44`) | **~4.1 mm** (+48%) | **5.5–6.5 px** |
| **Standard (Full / Half)** | `30 × 42` | `128` | `64 + 64` | 5.95 mm (Full) | 8–12 px |

For the compact 80-cell tier (`40` sync + `40` ID), a `(40, 12, 14)` or punctured/extended BCH `(40, 10, 16)` code still supports **1,024–4,096 unique sheets** while boosting spatial SNR and motion-blur survival dramatically.

---

## 3. Quiet Zone (`QUIET = 1`) Is Too Narrow for Blur and Adjacent Sheets

### What is broken
`src/printer/marker.ts` sets `QUIET = 1` cell (2.77 mm on Quad), smaller than `docs/02-reference-app.html` (`QUIET = 1.5`).
- Under slight defocus or motion blur, dark Track A/B cells bleed into the 1-cell quiet zone, tripping the quiet-zone occlusion guard (`O >= qz && I >= qz`) and falsely erasing valid bits.
- When two printed sheets lie next to each other or slightly overlap (`21-19-24`), a 1-cell outer quiet zone is immediately contaminated by the neighboring sheet's border or paper shadow.

### Proposed fix
- Increase the **outer quiet zone** to **1.5–2.0 cells** and keep the **inner quiet zone** at **1.5 cells**.
- Keep the printed ID label at least **2 cells** outside the outer quiet zone (already outside the drawing area, ensure it never intrudes on the outer quiet-zone sample centers at `y = GRID_H + 0.5`).

---

## 4. Identical Corner Tiles Waste Orientation Information & Complicate Rulers

### What is broken
All four $2 \times 2$ corners use the exact same checkerboard tile `[[B, W], [W, B]]`:
1. The corner pattern is 180°-symmetric, so the geometric stage cannot distinguish $0^\circ$ from $180^\circ$ and must run the ID decoder twice per candidate.
2. Adjacent edge cells next to the fixed corner tile can produce `(1, 1, 1)` consecutive 1-cell junction gaps, forcing special-case end-of-chain exemptions in ruler validation.

### Proposed fix
- **Asymmetric corner polarity:** Make **one** designated origin corner (e.g., Top-Left) have inverted polarity `[[W, B], [B, W]]` while the other three remain `[[B, W], [W, B]]` (or assign a unique 2-corner asymmetry). Even when 1–2 corners are visible, orientation is immediately disambiguated before decoding, cutting decode work in half and rejecting mirrored/180°-flipped false hypotheses.
- **Boundary-cell polarity constraint:** Fix the first/last non-coding transition adjacent to each corner so the corner junction cleanly alternates with the edge's first bit.

---

## 5. ID Code Minimum Distance vs. Heavy Occlusion (`idCount` Tradeoff)

### What is broken
`BCH(64, 16, 24)` supports 65,536 IDs, which is far larger than most physical paper sets (typically 4–256 sheets). When a hand occludes 55–70% of a sheet (leaving only 18–28 of 64 ID bits visible), puncturing `BCH(64, 16, 24)` to 20–24 bits reduces the minimum distance between the closest of 65,536 codewords to just 2–4 bits.

In our dataset benchmark, the exact same geometry & bit readout achieved:
- **`idCount = 65536`:** 69/84 photos
- **`idCount = 256`:** 73/84 photos
- **`idCount = 16`:** 77/84 photos (all with **0** unexpected IDs)

The missed sheets were valid detections rejected solely by the ambiguity margin check (`secondBest - best >= 4`).

### Proposed fix
1. **Nested linear code (hierarchical distance):** Structure the generator matrix so the low $k_0 = 8$ bits (IDs `0..255`) form a higher-distance subcode — e.g., **extended BCH$(64, 7, 32)$ / Reed-Muller $\text{RM}(1, 6)$** (128 IDs, $d_{\min} = 32$) or **$\text{BCH}(64, 10, 28)$** (1,024 IDs, $d_{\min} = 28$) — nested inside the full 16-bit code. Users working with $\le 128$ or $\le 1,024$ sheets gain **+17% to +33% erasure resilience** automatically.
2. **Soft-decision (LLR) decoding:** Instead of hard-thresholding cells into `{0, 1, erased}`, keep the continuous differential contrast $L_k = I_B(k) - I_A(k)$ (weighted by quiet-zone brightness) and score codewords by soft inner product $\sum_k L_k (2 c_k - 1)$ (or soft OSD-1). This avoids throwing away weak-but-correct bits on motion-blurred video frames and recovers ~2–3 dB of effective SNR.

---

## Summary Priority for v2

| Priority | Change | Primary Benefit |
| :--- | :--- | :--- |
| **P0** | Fix `SYNC_SEQ` to a true aperiodic 64-bit sequence (asymmetric vs. reverse-complement, max run $\le 2$) | Eliminates corner extrapolation failures; enables parallel-edge & single-edge occlusion recovery; 3–5× faster detection |
| **P1** | Add a compact `20×28` ($N = 80$) grid tier for Quad/small sheets | +48% larger physical cells; fixes Nyquist & motion-blur drop-off on 480p video and oblique views |
| **P1** | Widen quiet zone to `1.5–2.0` cells | Prevents blur bleed and neighboring-sheet contamination from erasing valid bits |
| **P2** | Nested high-$d_{\min}$ subcode (`d_min = 28..32` for low IDs) + soft LLR decoding | Recovers heavily occluded sheets (>60% covered) without raising false positives |
| **P3** | Asymmetric origin corner tile (`[[W, B], [B, W]]` at TL) | Instant 180° orientation disambiguation from geometry alone |
