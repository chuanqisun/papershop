# Presentation Outline

## Intro video

- ![YouTube video embed: "Papershop - Pixel Art Sandbox", showing a drawing canvas with pixel art elements and captions reading "and combine them to..."](video)

---

## Can we make an art tool under the principle of programming language?

In his 2019 talk, Leslie Lamport said:

> _"Abstraction, abstraction, abstraction! That's how you win a Turing Award."_

---

## Abstraction, Tracing, and Prior Art

### Abstraction

- ![Picasso's "The Bull" (Le Taureau) lithograph series, showing 11 stages of abstracting a bull from a detailed drawing down to a few simple lines](image)

### Means of Abstraction - Line and Trace

- ![Historical engraving of an artist using a camera lucida optical device to trace a scene onto paper](image)

### Prior (Modern) Art

- ![Two photos of the NeoLucida optical drawing aid in use, showing an artist tracing a bouquet of flowers onto paper](image)
- **Link:** NeoLucida – Interactive Art by Golan Levin and Collaborators (`flong.com`)
- ![Promotional screenshots of the "Camera Lucida™: AR Drawing App" showing features to "Draw Anything" including Portraits, Animals, Comics, and Architectural sketches using a phone/tablet overlay](image)
- **Link:** Camera Lucida™: AR Drawing App – App Store (`apps.apple.com`)

### Issues

- Camera must be fixated
- The device impairs drawing (posture, occlusion)

---

## Lucida Desk

- ![YouTube video embed: "Schema 2", showing a person drawing on an illuminated desk surface with captions reading "and for sketching."](video)
- Ink visibility
- Creativity?

---

## Feedback Loop

- **Link:** `https://dl.acm.org/doi/full/10.1145/3706598.3713387`
- **Inkspire: Supporting Design Exploration with Generative AI through Analogical Sketching**
  - ![Two screenshots of the Inkspire interface showing a user sketching a chair on the right while generative AI renders a corresponding chair design on the left](image)
  - ![Diagram titled "Inkspire facilitates a new kind of interactive sketching workflow", showing iterative design progression across "transparent chair", "glass chair", "crown chair", and "jellyfish chair"](image)
  - ![An excerpt of a text titled "The reality of reading" next to a black-and-white portrait of a man](image)

---

## Is Abstraction + Feedback all you need?

**Programming Language = Means of abstraction and means of combination**  
1986 Gerald Jay Sussman

- ![Book cover of "Structure and Interpretation of Computer Programs" by Harold Abelson and Gerald Jay Sussman featuring a wizard with an EVAL/APPLY symbol, alongside an inset photo of Gerald Jay Sussman wearing a hat](image)

---

## Combination / Composition

**Bret Victor, Dynamic Land** — _Expensive/Calibration/Contrast_

- ![Photo of a Dynamicland table with printed papers, a keyboard, and digital UI elements projected onto the surface](image)
- ![Photo of a table with hand-drawn paper sketches arranged next to a patterned mat](image)
  - _where is the trace from? and what else can it do?_

---

## Combination in space, and in time

- ![Photo of a person drawing on a digital display tablet with a stylus](image)
- ![Four panels of traditional Chinese ink wash paintings demonstrating how written characters modify the scene, labeled: "Size (How large you write is how much of the painting changes)", "Location (Where you write is where the change happens)", "Context (What is already there decides whether a character replaces, modifies, or adds)", and "Semantics (Some characters are pictures. Others change the weather, or the hour)"](image)

**Dream Brush - Sun Chuanqi + Yuhan Wang**

Combination + Tracing + Symbolic → Semantic Generation

How about Symbolic → Semantic Manipulation?

---

## Interaction Design

### Form factor: Card + Canvas

- **Physical Affordance:** flip, rotate, move, layer, arrange, point at, draw on
- **Digital Affordance:** duplicate, edit, undo/redo, resize, segmentation, generation

### Iterations

- Hand occlusion (v0 → v1)
- Iconography, ink tracking, affordance (v1 → v3)
- Optimization (v3 → v4) _(show safe zone visualization)_
- Programmability (v4 → v5) _(show lofi-pop video/gif)_

---

## Future work

### Towards Realtime Symbolic → Semantic Manipulation

a. **Part → Whole:** draw one bird and a trace → A Flock of Birds  
b. **Style swatch:** draw hatch marks → Hatch marks loaded as a new brush stroke  
c. **Abstract combination:** draw drain + seed → Flower blossoms

### Programmability

- Lofi Record Player as an example
