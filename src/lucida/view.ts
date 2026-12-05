/*
 * Screen <-> paper geometry for the lucida view, and the on-screen handles that place the reference image.
 *
 * Paper space is marker cells (x right, y down). The screen shows it rotated by the sheet's in-plane rotation as the
 * camera sees it (turn the sheet and the whole view turns with it), at a fixed scale that fits the shown paper area at
 * any angle. The reference image lives in paper space: centre, size and angle, all in cells / radians.
 */
import { INNER, VIEW } from "./renderer.ts";

export type Placement = { cx: number; cy: number; w: number; h: number; angle: number };

/** The image fitted (aspect preserved, centred, unrotated) into the marker's inner area. */
export function fitPlacement(imgW: number, imgH: number): Placement {
  const s = Math.min(INNER.w / imgW, INNER.h / imgH);
  return { cx: INNER.x + INNER.w / 2, cy: INNER.y + INNER.h / 2, w: imgW * s, h: imgH * s, angle: 0 };
}

/** Cell -> image uv (0..1), row-major 3x3. */
export function cellToImage({ cx, cy, w, h, angle }: Placement): number[] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [c / w, s / w, 0.5 - (c * cx + s * cy) / w, -s / h, c / h, 0.5 - (-s * cx + c * cy) / h, 0, 0, 1];
}

const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

export class PaperView {
  /** In-plane rotation of the sheet as the camera sees it (radians, clockwise). */
  sheetAngle = 0;
  /** Whether a sheet is currently detected; without one the view is shown unrotated (the reference image upright). */
  tracking = false;
  /** Added to sheetAngle for display: maps the camera's "up" to the user's (180 degrees when the camera faces the user). */
  offset = Math.PI;
  /** CSS pixel size of the view and the device pixel ratio. */
  width = 1;
  height = 1;
  dpr = 1;
  private readonly cx = VIEW.x + VIEW.w / 2;
  private readonly cy = VIEW.y + VIEW.h / 2;

  /** CSS pixels per cell: the whole shown paper fits at any rotation. */
  get scale() {
    return (0.98 * Math.min(this.width, this.height)) / Math.hypot(VIEW.w, VIEW.h);
  }

  /** Rotation of the paper on screen (radians, clockwise). */
  get angle() {
    return this.tracking ? wrap(this.sheetAngle + this.offset) : 0;
  }

  /** Make the sheet's current orientation the upright one. */
  setUpright() {
    if (this.tracking) this.offset = wrap(-this.sheetAngle);
  }

  /**
   * Follow the sheet's in-plane rotation from its homography (cells -> image pixels, row-major). Per frame, unsmoothed
   * (latency matters more than jitter). Uses both marker axes so a foreshortened one doesn't dominate.
   */
  follow(H: ArrayLike<number>) {
    const at = (x: number, y: number) => {
      const z = H[6] * x + H[7] * y + H[8];
      return [(H[0] * x + H[1] * y + H[2]) / z, (H[3] * x + H[4] * y + H[5]) / z];
    };
    const [x0, y0] = at(this.cx - 1, this.cy);
    const [x1, y1] = at(this.cx + 1, this.cy);
    const [x2, y2] = at(this.cx, this.cy - 1);
    const [x3, y3] = at(this.cx, this.cy + 1);
    const ax = Math.hypot(x1 - x0, y1 - y0) || 1;
    const ay = Math.hypot(x3 - x2, y3 - y2) || 1;
    // marker +x direction, plus marker +y direction turned back by 90 degrees
    const vx = (x1 - x0) / ax + (y3 - y2) / ay;
    const vy = (y1 - y0) / ax - (x3 - x2) / ay;
    if (!Number.isFinite(vx) || !Number.isFinite(vy)) return;
    this.sheetAngle = Math.atan2(vy, vx);
  }

  toScreen(x: number, y: number): [number, number] {
    const k = this.scale;
    const c = Math.cos(this.angle);
    const s = Math.sin(this.angle);
    const dx = x - this.cx;
    const dy = y - this.cy;
    return [this.width / 2 + k * (c * dx - s * dy), this.height / 2 + k * (s * dx + c * dy)];
  }

  toCell(sx: number, sy: number): [number, number] {
    const k = this.scale;
    const c = Math.cos(this.angle);
    const s = Math.sin(this.angle);
    const dx = (sx - this.width / 2) / k;
    const dy = (sy - this.height / 2) / k;
    return [this.cx + c * dx + s * dy, this.cy - s * dx + c * dy];
  }

  /** Device pixel (y down) -> cell, row-major 3x3. */
  screenToCell(): number[] {
    const m = 1 / (this.scale * this.dpr);
    const c = Math.cos(this.angle);
    const s = Math.sin(this.angle);
    const X = (this.width / 2) * this.dpr;
    const Y = (this.height / 2) * this.dpr;
    return [m * c, m * s, this.cx - m * (c * X + s * Y), -m * s, m * c, this.cy - m * (-s * X + c * Y), 0, 0, 1];
  }
}

const SVG = "http://www.w3.org/2000/svg";
const ROTATE_OFFSET = 28; // CSS px from the top edge to the rotation handle
const MIN_SIZE = 0.5; // cells

type Drag = { kind: "move" | "scale" | "rotate"; id: number; p0: [number, number]; start: Placement };

/** Pan (drag inside), uniform resize (corners, or wheel), rotate (top handle; Shift snaps to 15 degrees). */
export class ImageHandles {
  placement: Placement | null = null;
  private readonly svg: SVGSVGElement;
  private readonly view: PaperView;
  private readonly onChange: () => void;
  private readonly g: SVGGElement;
  private readonly outline: SVGPolygonElement;
  private readonly stem: SVGLineElement;
  private readonly corners: SVGCircleElement[];
  private readonly rotor: SVGCircleElement;
  private drag: Drag | null = null;

  constructor(svg: SVGSVGElement, view: PaperView, onChange: () => void) {
    this.svg = svg;
    this.view = view;
    this.onChange = onChange;
    const el = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>) => {
      const e = document.createElementNS(SVG, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      return e;
    };
    this.g = el("g", {});
    this.outline = el("polygon", { class: "outline" });
    this.stem = el("line", { class: "stem" });
    this.corners = [0, 1, 2, 3].map(() => el("circle", { class: "corner", r: "7" }));
    this.rotor = el("circle", { class: "rotor", r: "8" });
    this.g.append(this.outline, this.stem, ...this.corners, this.rotor);
    svg.append(this.g);

    this.bind(this.outline, "move");
    for (const c of this.corners) this.bind(c, "scale");
    this.bind(this.rotor, "rotate");
    this.outline.addEventListener(
      "wheel",
      (e) => {
        if (!this.placement) return;
        e.preventDefault();
        this.resize(this.placement, Math.exp(-e.deltaY / 500));
        this.onChange();
      },
      { passive: false },
    );
  }

  private pointerCell(e: PointerEvent): [number, number] {
    const r = this.svg.getBoundingClientRect();
    return this.view.toCell(e.clientX - r.left, e.clientY - r.top);
  }

  private resize(p: Placement, f: number) {
    f = Math.max(f, MIN_SIZE / Math.min(p.w, p.h));
    p.w *= f;
    p.h *= f;
  }

  private bind(target: SVGElement, kind: Drag["kind"]) {
    target.addEventListener("pointerdown", (e) => {
      if (!this.placement || this.drag) return;
      e.preventDefault();
      target.setPointerCapture(e.pointerId);
      this.drag = { kind, id: e.pointerId, p0: this.pointerCell(e), start: { ...this.placement } };
    });
    target.addEventListener("pointermove", (e) => {
      const d = this.drag;
      if (!d || d.id !== e.pointerId || !this.placement) return;
      const [px, py] = this.pointerCell(e);
      const s = d.start;
      const p: Placement = { ...s };
      if (d.kind === "move") {
        p.cx = s.cx + px - d.p0[0];
        p.cy = s.cy + py - d.p0[1];
      } else if (d.kind === "scale") {
        const r0 = Math.hypot(d.p0[0] - s.cx, d.p0[1] - s.cy) || 1;
        this.resize(p, Math.hypot(px - s.cx, py - s.cy) / r0);
      } else {
        let a = s.angle + Math.atan2(py - s.cy, px - s.cx) - Math.atan2(d.p0[1] - s.cy, d.p0[0] - s.cx);
        if (e.shiftKey) a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12);
        p.angle = wrap(a);
      }
      this.placement = p;
      this.onChange();
    });
    const end = (e: PointerEvent) => {
      if (this.drag?.id === e.pointerId) this.drag = null;
    };
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);
  }

  /** Redraw the handles for the current placement and view. */
  update() {
    const p = this.placement;
    this.g.style.display = p ? "" : "none";
    if (!p) return;
    const c = Math.cos(p.angle);
    const s = Math.sin(p.angle);
    const at = (u: number, v: number) => this.view.toScreen(p.cx + c * u - s * v, p.cy + s * u + c * v);
    const pts = [at(-p.w / 2, -p.h / 2), at(p.w / 2, -p.h / 2), at(p.w / 2, p.h / 2), at(-p.w / 2, p.h / 2)];
    this.outline.setAttribute("points", pts.map((q) => q.join(",")).join(" "));
    pts.forEach((q, i) => {
      this.corners[i].setAttribute("cx", String(q[0]));
      this.corners[i].setAttribute("cy", String(q[1]));
    });
    const top = at(0, -p.h / 2);
    const knob = at(0, -p.h / 2 - ROTATE_OFFSET / this.view.scale);
    this.stem.setAttribute("x1", String(top[0]));
    this.stem.setAttribute("y1", String(top[1]));
    this.stem.setAttribute("x2", String(knob[0]));
    this.stem.setAttribute("y2", String(knob[1]));
    this.rotor.setAttribute("cx", String(knob[0]));
    this.rotor.setAttribute("cy", String(knob[1]));
  }
}
