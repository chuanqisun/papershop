# Peripheral CV Marker Design for Occlusion-Robust Paper & Card Tracking

## 1. First-Principles Analysis

### Human Behavior & Channel Model (Shannon)

Frame the paper as a **communication channel**:

- **Transmitter:** Ink printed on the border of the paper.
- **Channel:** Projective warp (homography), lens defocus, uneven lighting/shadows, sensor noise, and **occlusion**.
- **Receiver:** Your WASM SIMD decoder.

Crucially, human occlusion (a hand, wrist, pencil, or overlapping card) is **not** independent random bit-flip noise; it is a **spatially correlated burst erasure**. A wrist doesn't flip random bits—it wipes out 30–60% of a contiguous perimeter region.

- **Shannon’s Erasure Advantage:** A code with minimum Hamming distance $d_{\min}$ corrects $\lfloor(d_{\min}-1)/2\rfloor$ unknown errors, but corrects **$d_{\min}-1$ known-position erasures**. Because a CV pipeline can tell _where_ the border vanished (low contrast / broken geometry), treating occlusions as **erasures** gives us **2× the resilience** of standard error correction.
- **Burst-to-Random Conversion:** If we **interleave** codeword bits around the entire perimeter, a contiguous hand occlusion becomes uniformly scattered erasures in code space.

### The Geometric Minimum Theorem (Why 4 Corners Fail)

Standard square markers (like ArUco/AprilTag) fail if a single corner is occluded, because an 8-DoF planar homography $H \in \mathbb{R}^{3\times 3}$ requires 4 non-collinear point correspondences.

However, consider a remarkable projective-geometry fact:

> **Theorem:** If you see _only_ two non-parallel edge segments (an L-shape, even if the other **2 full edges and 3 corners are completely hidden**), and those edges carry **known metric tick marks** (at least 3 known ticks on each edge, sharing their real or virtual intersection corner), the **full 8-DoF homography $H = [h_1, h_2, h_3]$ is uniquely determined.**

_Proof sketch:_ Fixing global scale fixes the intersection corner $p(0,0) \sim h_3$. Points on edge 1 map as $p(x,0) \sim x h_1 + h_3$. Observing two additional known ticks $x_1, x_2$ yields $h_3 = \alpha p(x_1) + \beta p(x_2)$, uniquely fixing the scale of $h_1$ relative to $h_3$ via the 1D cross-ratio. By symmetry, two known ticks on edge 2 uniquely fix $h_2$ relative to $h_3$. All 3 columns of $H$ are fixed. $\blacksquare$

**Implication:** Do not rely on corners. Turn the **entire perimeter into a continuous metric ruler**. Even if 60% of the paper (including 3 corners) is buried under a hand, the remaining edges still solve full pose.

### Orthogonality to Human Drawing

The interior of the paper is an **adversarial noise source** (arbitrary strokes, text, shading, cross-hatching). To achieve low latency, we must **never** waste CPU tracing user ink strokes. Our low-level pixel feature must have:

1. High response on the marker border.
2. Near-zero response on lines, curves, corners, blobs, and shading.

---

## 2. Physical Signal Design: The 2-Track Complementary Border

Instead of printing squares or barcodes, print a sleek, narrow **2-track complementary strip** running around the periphery of the paper, flanked by narrow blank white quiet zones (1 cell wide):

```text
Outer Quiet Zone:   W  W  W  W  W  W  W  W  W  W  (blank paper margin)
Track A (Outer):    B  W  B  B  W  B  W  W  B  W  (bit k: 0 = B/W, 1 = W/B)
Track B (Inner):    W  B  W  W  B  W  B  B  W  B  (exact complement: ~Track A)
Inner Quiet Zone:   W  W  W  W  W  W  W  W  W  W  (guard band)
                    -------- User Drawing Area --------
```

At each of the four 90° corners where two edges overlap in a $2\times 2$ cell square, place a fixed checkerboard corner tile `[[B, W], [W, B]]`:

```text
Corner:  B W | a0 a1 a2 ...   (Top edge centerline runs between Row 0 & Row 1)
         W B | b0 b1 b2 ...
         ---
         c0 d0
         c1 d1
        (Left edge centerline runs between Col 0 & Col 1)
```

### Why This Geometry Is Optimal

1. **Minimal Footprint:** Only **2 cells thick** (e.g., 3 mm total width on a playing card, 5 mm on A4 paper), leaving >85–95% pure white space.
2. **Blur- & Exposure-Invariant Saddle Points (X-Junctions):** Every bit transition (`0→1` or `1→0`) creates a **4-quadrant checkerboard X-junction** sitting _mathematically on the exact centerline seam_ between Track A and Track B.
   - Unlike step edges or square corners (which shift inward/outward with exposure or threshold changes), an X-junction has exact $180^\circ$ point symmetry. Under symmetric defocus blur, lighting shifts, or projective shear, its sub-pixel center has **zero bias** (~0.02–0.05 px accuracy).
   - The $2\times 2$ corner tile places an X-junction at the exact mathematical intersection of the two adjacent edge centerlines—with zero discontinuity.
3. **Zero Ghost Features:** Because both flanking regions are white quiet zones, X-junctions occur **only** along the single centerline seam.
4. **Local Differential Readout (Shadow Immunity):** Every single bit column has 1 Black cell and 1 White cell directly adjacent to each other. Reading a bit is simply the differential voltage:
   $$L_k = I_B(k) - I_A(k)$$
   Ambient lighting gradients and soft hand shadows cancel out completely. No global thresholding is needed.
5. **Alternating Polarity Invariant:** Along any valid edge, consecutive X-junctions **must strictly alternate polarity** (`+` for `0→1`, `-` for `1→0`, `+`, `-`, ...). Even hand-drawn cross-hatching almost never produces a collinear chain of evenly spaced, strictly alternating-polarity saddle points.

---

## 3. Information & Coding Design (Shannon + Hamming)

Suppose the perimeter consists of $N = 128$ cells (e.g., $28 \times 36$ cells on a 3:4 card/sheet; for tiny cards, scale down to $N = 80$ or $N = 96$).

### Why Not Manchester Coding

Manchester coding (`0`=`01`, `1`=`10`) guarantees an X-junction every 2 cells, but cuts capacity in half to $N/2 = 64$ bits. If 60% of a small card is occluded, only ~25 bits remain—barely enough for ID + position + error checking. Instead, we transmit at **1 bit per cell** and split the perimeter into **two interleaved channels**:

- **Even cells ($0, 2, 4, \dots, 126$): Universal Position / Sync Sequence $S$ (64 bits)**
  - Identical on **every** card/sheet.
  - Designed offline (via De Bruijn / simulated annealing) so that:
    1. Its max run length is $\le 2$ (ensuring frequent transitions across the border).
    2. Every contiguous 10-bit window (spanning just 20 cells = half an edge) has maximum Hamming distance from every other cyclic shift of $S$ **and** every cyclic shift of `reverse_complement(S)`.
  - **Why reverse-complement?** When you detect an edge fragment in an image, you don't know which side is the paper's interior. Swapping interior/exterior swaps Track A $\leftrightarrow$ Track B (bit inversion) and reverses clockwise direction (bit reversal). Making $S$ asymmetric against its reverse-complement immediately reveals **which side is inside the paper**, **which edge (T/R/B/L)**, and **exact cell offset $p \in [0, 127]$**.

- **Odd cells ($1, 3, 5, \dots, 127$): Interleaved Card ID Codeword $C$ (64 bits)**
  - Use the extended binary **$\text{BCH}(64, 16, 24)$** linear code:
    - **Payload:** $k = 16$ bits (**65,536 unique cards/papers**).
    - **Minimum Hamming distance:** $d_{\min} = \mathbf{24}$.
    - **Interleaving:** Permute bit $i$ to odd cell index $(2 \cdot ((19i) \bmod 64) + 1)$ so any contiguous hand occlusion scatters uniformly across the codeword.
    - **Run-Length Control:** XOR the 64 ID bits with a fixed alternating mask (or select from the >32,000 codewords whose interleaved perimeter naturally has max run $\le 4$). Average spacing between X-junctions is ~1.8 cells.

### Payoff of Separate Universal Sync and Linear ID Code

1. **$O(1)$ Multi-Card Scaling:** You never search a dictionary of 65,536 cards. Sync matching checks only **one** universal 64-bit sequence (64 shifts × 4 phase/direction hypotheses).
2. **Extreme Occlusion Decoding (Ordered Statistics Decoding — OSD-1):**
   Once Sync locks the offset, every visible ID bit is placed at its exact index in a 64-element soft array $Y$ (with occluded bits set to `0.0` = pure erasure).
   - Sort the 64 positions by descending confidence $|Y_i|$ (erased bits sink to the bottom).
   - Pick the **16 most-reliable linearly independent columns** of the $16 \times 64$ generator matrix $G$ using $GF(2)$ Gaussian elimination (16 `u64` bitwise XOR loops: **< 2 microseconds**).
   - Solve for the 16-bit `Card_ID`, re-encode to 64 bits, and verify the soft correlation against all remaining $(N_{\text{vis}} - 16)$ visible parity bits.
   - If 1 of those 16 bits had an error, flip each of the 16 bits individually (Order-1 OSD: 16 XORs) and take the maximum-likelihood codeword.
   - **Result:** Approaches true Shannon maximum-likelihood soft decoding; recovers the exact 16-bit ID with **up to 65–70% of the paper completely occluded**, while verifying against false positives using all remaining visible bits.

---

## 4. Low-Latency WASM SIMD Pipeline

Every stage is designed for linear memory access, zero dense image-wide connected components, and 128-bit WASM SIMD (`v128`). Target budget on 1280×720 grayscale: **~1.5–2.5 ms**.

### Stage 1: Pyramid + Branchless SIMD Saddle Detection (~0.6–1.0 ms)

1. **Downsample:** Build 2×2 box-filtered pyramid levels `L1` (640×360) and `L2` (320×180) in one SIMD pass (`i16x8`). Detect on `L1`/`L2` (covering ~4×–8× scale range); refine on full-res `L0`.
2. **2-Stage Cascade Saddle Filter (ChESS-inspired, pure `i16x8`, zero multiplies):**
   For each pixel $P_c$, sample 8 ring neighbors at radius $r = 3$: cardinal $(E, N, W, S)$ and diagonal $(NE, NW, SW, SE)$.
   - **Saddle Energy ($SR$, $180^\circ$-symmetric, $90^\circ$-antisymmetric):**
     $$SR = |(P_E + P_W) - (P_N + P_S)| + |(P_{NE} + P_{SW}) - (P_{NW} + P_{SE})|$$
   - **Edge/Corner Penalty ($DR$, $180^\circ$-antisymmetry):**
     $$DR = |P_E - P_W| + |P_N - P_S| + |P_{NE} - P_{SW}| + |P_{NW} - P_{SE}|$$
   - **Pencil-Stroke / Ridge Penalty ($MR$, center-to-ring mean mismatch):**
     $$MR = |(P_E + P_W + P_N + P_S) - 4 P_c|$$
     _(On a thin dark pencil stroke, $P_c$ is dark while the ring is mostly white $\implies MR$ is huge. On an X-junction, $P_c$ is 50% gray and the ring is 50/50 black/white $\implies MR \approx 0$.)_
   - **Response:** $\text{Score} = SR - \frac{1}{2}DR - \frac{1}{2}MR$.
   - **Early-out:** Compare 8 pixels at once (`i16x8.gt_s` + `i16x8.bitmask`). For ~98% of the image (white paper, desk, smooth strokes), the mask is `0`—skipping all 8 pixels in a single branch.
3. **Sub-Pixel Quadratic Refinement (on surviving ~200–800 peaks, full-res `L0`):**
   Fit $I(x,y) = c_0 x^2 + c_1 xy + c_2 y^2 + c_3 x + c_4 y + c_5$ via 6 fixed dot products on a $5\times 5$ patch (`f32x4`).
   - Reject if Hessian determinant $4c_0 c_2 - c_1^2 \ge 0$ (not a true hyperbolic saddle).
   - Solve the $2\times 2$ system $\nabla I = 0$ for sub-pixel $(\Delta x, \Delta y)$.
   - The two zero-crossing roots of $c_0 x^2 + c_1 xy + c_2 y^2 = 0$ immediately yield the **exact local crossing angles** $(\theta_1, \theta_2)$ and **polarity** ($\pm 1$).

### Stage 2: Alternating-Polarity Collinear Linking (~0.2 ms)

- Insert the sparse saddle points into a flat-array 2D spatial hash grid (zero heap allocations).
- Link neighbor $p_j$ to $p_i$ only if:
  1. Vector $p_j - p_i$ aligns (within $\sim 10^\circ$) with a crossing axis of both $p_i$ and $p_j$.
  2. Their polarities along that axis are **opposite** (`+` linked only to `-`).
  3. Midpoint sampling confirms a continuous high-contrast seam `|I_B - I_A|` between them (prevents jumping across fingers).
- Fit an orthogonal least-squares line to each connected chain = **Edge Fragment** $F_m$.

### Stage 3: 1D Projective Ruler & Soft Bit Readout (~0.2 ms)

- On each fragment, project saddle points onto the line: $u_0 < u_1 < \dots < u_{r-1}$.
- Estimate initial local cell width $w$ from the minimum gap $\Delta u$ and the perpendicular half-width of the border strip.
- Assign integer step indices $n_k$ (gaps $\in \{1,2,3,4\}$) and fit the 3-parameter 1D projective warp $u(n) = \frac{an + b}{cn + 1}$ (2 iterations of re-indexing eliminates any perspective drift).
- Sample Track A and Track B at every integer cell center $u(n + 0.5)$ to produce the soft bit vector $L_n = I_B(n) - I_A(n)$. Down-weight $L_n$ toward `0` if either adjacent quiet-zone sample is dark (finger/drawing spillover).

### Stage 4: Sync Locking, Multi-Card Grouping & OSD-1 Decoding (~0.2 ms)

- **Sync Correlation:** Correlate the 4 phase/direction extractions of each fragment against the universal 64-bit Sync sequence $S$ using SIMD soft dot-products (`i16x8` or `f32x4`).
- **Multi-Card Grouping:** Fragments whose Sync-predicted paper coordinates intersect cleanly at expected corners (or form a plausible convex quad) are clustered into a single card instance—naturally separating overlapping cards.
  - _Extreme Occlusion Rescue:_ If two short fragments (<14 cells each) intersect at a plausible corner, jointly score their Sync bits constrained by their relative corner offset.
- **ID Decoding:** Merge all clustered fragments' soft ID bits into $Y \in \mathbb{R}^{64}$ and run **OSD-1 on $\text{BCH}(64,16,24)$**.

### Stage 5: High-Precision Homography (~0.2 ms)

- Instead of fitting a homography to 4 noisy corners, pass **all 30–80 sub-pixel X-junctions** $(x_k, y_k) \leftrightarrow (X_k, Y_k)$ from every visible edge of the card into normalized DLT followed by 3–5 iterations of **Huber-weighted Gauss-Newton**.
- Averaging ~50 independent 0.03-pixel saddle points reduces pose noise by $\sim\sqrt{50}$, achieving **sub-0.01 pixel effective stability**.

---

## 5. Practical Physical Limits & Variants

1. **Nyquist Cell-Size Limit:** Each cell needs at least **4–5 pixels** on the sensor for clean saddle detection and quiet-zone separation.
   - _Example:_ On a 720p webcam covering a 50 cm desk (~2.5 px/mm), cells should be $\ge 2.0\text{ mm}$ (4 mm total border).
   - For small playing cards viewed from farther away, shrink the perimeter to $N = 80$ cells (40 Sync + 40 ID using e.g. $\text{BCH}(31, 11, 11)$ or a $(40, 12, 14)$ linear code for 4,096 cards) to keep physical cells large.
2. **The Single-Edge Tabletop Bonus:** If >75% of a card is occluded leaving **only a single straight edge** visible, an unconstrained 8-DoF homography is ill-posed (pitch rotation around that single line is ambiguous). However, if the camera is calibrated and the cards rest flat on a **known desk plane**, the card only has **3-DoF** $(x, y, \theta)$ on that plane—meaning **even one 14-cell fragment of a single edge uniquely and precisely tracks the card**.
3. **Slight Paper Curvature:** Because Stage 2 links local saddle pairs incrementally, relaxing the collinearity check to allow gentle smooth curvature ($<3^\circ$ turn per cell) lets you detect mildly bent paper and optionally upgrade Stage 5 from a rigid homography to a thin-plate spline.
