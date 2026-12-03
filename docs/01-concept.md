# STRATA × SCOPE

**Conceptual, Artistic, and Technical Companion Specification**

> _A neuro-symbolic, multi-media composition instrument that unites the expressive ambiguity of art with the executable rigor of programming—built on temporal strata, diegetic optics, and an orthogonal eigen-basis of interaction._

---

## 1. First Principles: Abstraction & Composition

At their core, both **art** and **programming** are exercises in managing complexity to produce an intended effect. They rely on the exact same two-stroke cognitive engine:

| Primitive       | First Principle                                                           | In Art                                                                        | In Programming                                                           |
| :-------------- | :------------------------------------------------------------------------ | :---------------------------------------------------------------------------- | :----------------------------------------------------------------------- |
| **Abstraction** | _Selective ignorance_ (subtracting detail to isolate essence)             | Compressing literal reality to maximize **emotional & perceptual resonance**. | Hiding implementation behind interfaces to maximize **cognitive scale**. |
| **Composition** | _Emergent synthesis_ (meaning resides in the relationships between parts) | Arranging space, contrast, and rhythm to direct **attention and feeling**.    | Piping modular logic together to direct **state and behavior**.          |

### The Fundamental Divergence: The Runtime

They feel different only because they execute on different machines:

- **Programming executes on a deterministic machine.** Abstractions must be exact and leak-proof; composition interfaces must fit like rigid bricks. It conquers **complexity**.
- **Art executes on the human nervous system.** Abstractions can—and should—be lossy and ambiguous, inviting the viewer’s mind to fill the gaps. It conquers **apathy**.

### The Synthesis: Cross-Modal Translation

A photograph, a cello note, and a charcoal stroke cannot be combined literally. However, when abstracted far enough, they share identical underlying primitives: **rhythm, density, tension, silence, grain, velocity, and contrast.** Abstraction acts as the universal translator between senses; composition is the loom that reweaves them.

---

## 2. Philosophy: Artistic Thinking vs. Design Thinking

Most creative software (whiteboards, CAD, node graphs, AI generators) is wired for **design thinking**—nudging users toward tidy boxes, resolved states, and smooth averages ("vibe soup"). **STRATA // SCOPE** is deliberately anchored in **artistic thinking**.

| Dimension          | Design Thinking (Convergent)                    | Artistic Thinking (Disruptive)                  |
| :----------------- | :---------------------------------------------- | :---------------------------------------------- |
| **Starting Point** | A deficit or problem to solve.                  | Wonder, obsession, or contradiction.            |
| **Friction**       | Waste to be eliminated; good design disappears. | A lens to break autopilot and force perception. |
| **Ambiguity**      | Error state to collapse into one clear path.    | Material to protect so meaning stays alive.     |
| **The Frame**      | Optimizes _inside_ the brief/constraints.       | Puts the frame and its premises on trial.       |
| **Audience**       | Serves the user via comfort and empathy.        | Confronts the viewer via radical encounter.     |
| **Shelf Life**     | Answers expire as optimization advances.        | Fundamental questions endure indefinitely.      |

**Core Design Stance:** The environment should behave less like an obedient assistant and more like a **sparring partner**—capable of preserving seams, exposing contradictions, and honoring productive friction rather than averaging inputs into predictable outputs.

---

## 3. Preserving Agency & Craft: The Neuro-Symbolic Hinge

To preserve the **joy of craft**, a tool must pass the **1,000-Hour Litmus Test**: _Does a user become noticeably more expressive and virtuosic after 1,000 hours of practice?_

- **Pure Semantic Systems (Generative AI / Latent Spaces)** understand cross-modal mood and meaning, but operate like a **slot machine**. There is no causality, no muscle memory, and little distinction between novice and master.
- **Pure Symbolic Systems (Code / DSP / Shaders)** maximize precision and mastery, but are **blind to meaning**. Users spend their energy on mechanical plumbing instead of artistic inquiry.

### The Division of Labor

    SEMANTIC LAYER  =  THE MATERIAL    (clay, pigment, acoustic resonance, raw media)
    SYMBOLIC LAYER  =  THE INSTRUMENT  (chisel, loom, musical score, optical scope)

True craft lives at the boundary where **deterministic, learnable symbolic gestures** sculpt **rich, cross-modal semantic materials**:

1. **Semantic Decomposition → Symbolic Handles:** AI perceives messy media and hands back crisp, editable handles (masks, envelopes, vector skeletons).
2. **Symbolic Composition → Semantic Materialization:** The human authors strict spatial, temporal, and relational rules; semantic engines render the cross-modal tension between them.
3. **Inspectable Causality:** Users can toggle into "X-Ray" mode at any time to inspect, edit, or freeze the exact symbolic structures driving a semantic output.

---

## 4. The UX Metaphor: Temporal Strata + Pilot Gun-Sight

### Why Not an Infinite Canvas?

Infinity kills artistic tension. Without edges, depth, or physical weight, a workspace degrades into an uncomposed storage warehouse.

### 1. Temporal Strata (Depth as Time)

The workspace consists of stacked finite spatial frames receding along the Z-axis:

- **Surface Plane (`T_0`):** The present. Raw sketches, fresh uploads, and newly synthesized artifacts land here.
- **Sediment Layers (`T_-1`, `T_-2`, ... `T_-n`):** The past. Older ideas sink downward, forming a living archaeology of the creative process.
- **Cross-Temporal Movement:** Users can **push** a literal foreground element down into sediment (distilling it into ambient mood/foundation) or **pull** a forgotten sketch back up to the surface to haunt new work.
- **Acoustic Depth:** Z-distance maps directly to Web Audio low-pass filtering and attenuation—the past literally sounds submerged while the focal layer is razor sharp.

### 2. The Pilot Gun-Sight (Diegetic Optics)

Inspired by minimalist aviation/sci-fi HUDs (precision optics, zero bloated sidebars or form menus):

- **The Scope as Abstraction:** A targeting reticle is a literal instrument of selective ignorance—isolating a single target or Z-column out of visual noise.
- **Parallax Reveal:** Subtle cockpit camera tilt tied to cursor movement reveals spatial misalignment and temporal clustering between layers.
- **Zero Chrome Mastery:** All telemetry (frequency, rhythm strips, lock brackets, coordinates) lives diegetically on the reticle and targets.

---

## 5. The Eigen-Basis of UX (6 Orthogonal Operations)

Inspired by linear algebra (basis vectors spanning a space) and **Vim / Emacs** architectures, the interface avoids single-purpose feature buttons. Instead, it defines **6 orthogonal eigen-operators** acting on a **Universal Handle**.

### The Universal Handle Interface

Every artifact—image fragment, audio stem, freehand stroke, or code block—is wrapped as a uniform `Handle` exposing:

- **Bounds:** Spatial (`x, y, w, h`) + Temporal (`z` layer).
- **Semantic State:** Raw media, embedding, or natural-language essence.
- **Symbolic State:** Editable mask/geometry, frequency/rhythm pattern, or executable code.

### The 6 Eigen-Operators

| #     | Operator           | Problem Class Solved                                               | Concrete Mechanics                                                                                                                                                       | A&C Principle                         |
| :---- | :----------------- | :----------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------ |
| **1** | **ADDRESS**        | Selection & boundaries across messy media.                         | Reticle **Lock** produces a Handle (SAM mask on image, slice on audio, stroke cluster, or Z-column bore-sight).                                                          | Abstraction (figure vs. ground)       |
| **2** | **SHATTER / FUSE** | Granularity & hierarchy management.                                | **Shatter:** cracks 1 Handle into orthogonal sub-Handles (`FORM`, `PULSE`, `GRAIN`). **Fuse:** bore-sight core-samples across X/Y/Z to spawn a new `T_0` surface Handle. | Abstraction ↔ Composition hinge       |
| **3** | **TRANSDUCE**      | Cross-modal & neuro-symbolic translation ($N^2$ pipeline problem). | **Change of Basis:** preserves essence while swapping Modality (`Visual ↔ Sonic ↔ Text`) or Representation (`Semantic ↔ Symbolic`).                                      | Medium-independent abstraction        |
| **4** | **TETHER**         | Relationships, constraints, and causality.                         | Directed vector coupling between any two Handles across time or modality. Supports **Polarity** (`+` attract/drive vs. `-` friction/contradict).                         | Pure composition (meaning in the gap) |
| **5** | **SCOPE**          | Cognitive overload & perspective control.                          | **Z-Aperture:** shifts focal depth plane (single layer vs. wide bore-sight). **Spectrum Toggle:** flips between _Semantic Surface_ and _Symbolic X-Ray_.                 | Selective ignorance                   |
| **6** | **ACTUATE**        | Direct manipulation & temporal execution.                          | **Displace:** drag in `X/Y` or push/pull along `Z` time. **Excite:** one-shot synthesis trigger or rhythmic clock propagation through tethers.                           | Live runtime execution                |

### Compositional "Sentences" (Vim-Style Workflows)

Complex creative operations emerge without adding UI chrome:

- **Extract photo rhythm → drive 3D sketch:**
  `ADDRESS` (SAM lock on `T_0`) → `TRANSDUCE` (to Symbolic Strudel) → `TETHER` (to sketch at `T_-2`) → `ACTUATE` (Clock).
- **Archaeological Remix:**
  `SCOPE` (Bore-Sight Wide) → `ADDRESS` (Z-column) → `FUSE` (Core-Sample to new `T_0`) → `TRANSDUCE` (Semantic Image + Audio).
- **Human Craft Refinement of AI Output:**
  `SCOPE` (X-Ray Symbolic) → `SHATTER` (expose editable vectors/stems/code) → `ACTUATE` (sculpt by hand) → `SCOPE` (Surface Semantic).

### Extensibility Architecture (Emacs / VS Code Model)

Because all operations target the `Universal Handle`, future AI models and web APIs plug into just **two extension points** without altering user muscle memory:

1. **Transducers:** Any function transforming `(Handle, TargetBasis) → Handle`.
2. **Tether Laws:** Any mathematical, DSP, or LLM-generated rule defining how `Handle A` modulates `Handle B`.

---

## 6. Web Technology Stack Mapping

How modern web capabilities map directly onto the neuro-symbolic engine:

| Capability                         | Role in System                                                                           | Layer               | Mapped Eigen-Operator(s)        |
| :--------------------------------- | :--------------------------------------------------------------------------------------- | :------------------ | :------------------------------ |
| **SAM 3.1 (API)**                  | Silhouette segmentation & conceptual boundary detection                                  | Semantic → Symbolic | `ADDRESS`, `SHATTER`            |
| **Image-to-Text / Audio Analysis** | Extracts structural descriptors, envelopes, color/frequency telemetry                    | Semantic → Symbolic | `SHATTER`, `SCOPE`, `TRANSDUCE` |
| **Fast Code-Gen LLMs**             | Compiles sketches, semantics, and tether bridges into live JS / SVG / Three.js / Strudel | Semantic ↔ Symbolic | `TRANSDUCE`, `TETHER`           |
| **Near-Instant Text LLMs**         | Rapid conceptual labeling, dialectic provocation, prompt synthesis                       | Semantic            | `SHATTER`, `FUSE`, `TETHER (-)` |
| **T2I / Img2Img (Fast API)**       | Materializes fused core-samples and surface recompositions                               | Symbolic → Semantic | `FUSE`, `TRANSDUCE`, `ACTUATE`  |
| **Semantic Audio API**             | Generates raw atmospheric textures, foley, and non-symbolic soundscapes                  | Symbolic → Semantic | `FUSE`, `TRANSDUCE`             |
| **Strudel API + Web Audio API**    | Live-coded rhythmic clocks, deterministic synthesis, Z-depth LPF spatialization          | Symbolic            | `ACTUATE`, `SCOPE`, `TRANSDUCE` |
| **Canvas API / SVG / Three.js**    | Diegetic HUD optics, 2D vector sketches, 2.5D/3D temporal strata & shaders               | Symbolic + Render   | `SCOPE`, `ADDRESS`, `ACTUATE`   |

---

## 7. Prototype Companion Map (`strata-scope.html`)

The standalone monochrome HTML prototype demonstrates the spatial mechanics, Web Audio depth filtering, and all 6 eigen-operators without external API dependencies.

| Input / Key             | Eigen-Operator      | Behavior in Prototype                                                                                             |
| :---------------------- | :------------------ | :---------------------------------------------------------------------------------------------------------------- |
| **Click / Shift+Click** | `ADDRESS`           | Locks reticle onto target handle(s); drag to displace in `X/Y`.                                                   |
| **Scroll / `W`, `S`**   | `SCOPE` (Z-Depth)   | Dives camera through temporal strata (`T_0` to `T_-n`); sweeps audio low-pass filter.                             |
| **`TAB`**               | `SCOPE` (Spectrum)  | Toggles optics between **Surface Semantic** (forms/waves) and **X-Ray Symbolic** (wireframes, code, 8-step grid). |
| **`B`**                 | `SCOPE` (Aperture)  | Toggles **Bore-Sight** wide Z-aperture to address handles across all time layers simultaneously.                  |
| **`X`**                 | `SHATTER`           | Decomposes locked handle into 3 orthogonal sub-handles (`FORM`, `PULSE`, `GRAIN`).                                |
| **`F`**                 | `FUSE`              | Fires vertical Bore-Sight core-sample across strata, spawning a new `T_0` surface layer and pushing history down. |
| **`T`**                 | `TRANSDUCE`         | Cycles locked handle across `[Visual/Sonic] × [Semantic/Symbolic]`, updating timbre and code.                     |
| **`L` → Click Target**  | `TETHER`            | Wires a directed cross-temporal signal vector between two handles.                                                |
| **`P`**                 | `TETHER` (Polarity) | Flips tether polarity between `+` (solid line / harmonic drive) and `-` (dashed line / tritone tension).          |
| **`Q` / `E`**           | `ACTUATE` (Z-Move)  | Pushes locked handle deeper into the past (`Z-`) or pulls it forward toward the surface (`Z+`).                   |
| **Hold `D` + Drag**     | `ACTUATE` (Sketch)  | Captures freehand vector gesture directly as a new Handle on the focal temporal plane.                            |
| **`SPACE`**             | `ACTUATE` (Clock)   | Starts/stops rhythmic clock, propagating live visual & sonic pulses across strata and tethers.                    |

---

## 8. Open Design Tensions for Next Iterations

1. **Crisp Handles vs. Fuzzy Fields:**
   - _Tension:_ Symbolic craft loves exact boundaries (masks, nodes); artistic moodboards thrive on bleed and proximity.
   - _Direction:_ Explore giving every `Handle` an adjustable **falloff radius** so nearby handles on the same stratum subtly cross-pollinate without requiring explicit tethers.
2. **Evolutionary Stack vs. Live Stage:**
   - _Tension:_ Should `FUSE` always push history down and spawn a new `T_0` layer (archaeological model), or should users also switch into a **Viewport / Fly-Through Mode** where the entire 3D stack _is_ the finished audiovisual performance?
3. **Latency Choreography (Real AI APIs):**
   - _Tension:_ Symbolic operations (Web Audio, SVG, Three.js) run at 60fps; Semantic APIs (SAM, Img2Img, Audio Gen) take 1–4 seconds.
   - _Direction:_ Treat API latency diegetically inside the gun-sight—visualizing semantic synthesis as a crisp "optical exposure" or "target calibration lock" so waiting feels tactile and intentional rather than broken.
