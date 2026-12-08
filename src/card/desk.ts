/*
 * Top-down desk-plane perspective rectifier (rotated 180 deg) driven by 3D card pose (R, t).
 *
 * Estimates the physical desk plane (normal n, offset d = n . t) from detected card poses,
 * builds an orthonormal metric desk coordinate frame (mm) rotated 180 deg relative to the
 * camera, and renders the rectified top-down video feed via a lightweight WebGL2 shader.
 */

import type { Marker, ResolvedCamera } from "../cv/tracker.ts";
import { invert3x3, undistortPixel } from "./layout.ts";

export type DeskPlaneView = {
  /** True once a valid 3D card pose has locked the desk plane. */
  locked: boolean;
  /** Unit normal of the desk plane in camera space (pointing away from camera, n . t > 0). */
  normal: [number, number, number];
  /** Signed distance n . t > 0 (mm). */
  distanceMm: number;
  /** Output pixels per physical millimeter on the desk plane. */
  pxPerMm: number;
  /** 3x3 homography: desk mm (origin at optical-axis intersection) -> ideal camera pixels. */
  H_deskToCam: Float64Array;
  /** 3x3 homography: ideal camera pixels -> desk mm. */
  H_camToDesk: Float64Array;
  /** Canvas dimensions this view was built for. */
  canvasW: number;
  canvasH: number;
};

/** Check whether a marker carries a valid non-zero 3D pose (R, t). */
function hasValidPose(m: Marker): boolean {
  const tz = m.t[2];
  if (!Number.isFinite(tz) || tz < 50 || tz > 5000) return false;
  const r2Norm = Math.hypot(m.R[2], m.R[5], m.R[8]);
  return r2Norm > 0.8 && r2Norm < 1.2;
}

/**
 * Maintains a smoothed 3D desk plane from detected card poses and provides exact
 * bidirectional coordinate transforms between camera pixels, desk mm, and top-down canvas pixels.
 */
export class DeskPlaneEstimator {
  private hasPlane = false;
  private nx = 0;
  private ny = 0;
  private nz = 1;
  private dist = 500;
  private alpha: number;

  constructor(alpha = 0.08) {
    this.alpha = alpha;
  }

  reset(): void {
    this.hasPlane = false;
  }

  get locked(): boolean {
    return this.hasPlane;
  }

  /** Update the desk plane estimate using any markers with valid 3D pose (R, t). */
  update(markers: readonly Marker[]): void {
    let sx = 0, sy = 0, sz = 0, sd = 0, count = 0;
    for (const m of markers) {
      if (!hasValidPose(m)) continue;
      // Column 2 of row-major R is the card normal in camera frame.
      let rnx = m.R[2];
      let rny = m.R[5];
      let rnz = m.R[8];
      let d = rnx * m.t[0] + rny * m.t[1] + rnz * m.t[2];
      // Orient normal so d = n . t > 0 (pointing into the desk away from camera).
      if (d < 0) {
        rnx = -rnx;
        rny = -rny;
        rnz = -rnz;
        d = -d;
      }
      if (rnz < 0.25) continue; // reject grazing / degenerate planes
      sx += rnx;
      sy += rny;
      sz += rnz;
      sd += d;
      count++;
    }
    if (count === 0) return;

    const len = Math.hypot(sx, sy, sz);
    if (len < 1e-6) return;
    const mnX = sx / len;
    const mnY = sy / len;
    const mnZ = sz / len;
    const md = sd / count;

    if (!this.hasPlane) {
      this.nx = mnX;
      this.ny = mnY;
      this.nz = mnZ;
      this.dist = md;
      this.hasPlane = true;
    } else {
      const a = this.alpha;
      const bx = this.nx * (1 - a) + mnX * a;
      const by = this.ny * (1 - a) + mnY * a;
      const bz = this.nz * (1 - a) + mnZ * a;
      const bl = Math.hypot(bx, by, bz) || 1;
      this.nx = bx / bl;
      this.ny = by / bl;
      this.nz = bz / bl;
      this.dist = this.dist * (1 - a) + md * a;
    }
  }

  /**
   * Build the top-down (180-deg rotated) desk homography for the current camera & canvas size.
   * Before any card pose is seen, falls back to a clean 180-deg rotated flat plane at z = 500 mm.
   */
  buildView(cam: ResolvedCamera, frameW: number, canvasW: number, canvasH: number): DeskPlaneView {
    const nx = this.hasPlane ? this.nx : 0;
    const ny = this.hasPlane ? this.ny : 0;
    const nz = this.hasPlane ? this.nz : 1;
    const d = this.hasPlane ? this.dist : 500;

    // Desk origin = intersection of camera optical axis (0, 0, z) with plane n . p = d.
    const z0 = d / Math.max(0.25, nz);

    // 180-deg rotated top-down desk basis:
    //   ex = projection of camera (-1, 0, 0) onto desk plane (screen +X = camera left)
    //   ey = n x ex (screen +Y = camera up, right-handed without mirroring)
    const dotLeft = -nx; // (-1, 0, 0) . n
    let exX = -1 - dotLeft * nx;
    let exY = -dotLeft * ny;
    let exZ = -dotLeft * nz;
    const exLen = Math.hypot(exX, exY, exZ) || 1;
    exX /= exLen;
    exY /= exLen;
    exZ /= exLen;

    const eyX = ny * exZ - nz * exY;
    const eyY = nz * exX - nx * exZ;
    const eyZ = nx * exY - ny * exX;

    // H_deskToCam = K * [ex, ey, (0, 0, z0)] (row-major 3x3: desk mm -> ideal camera pixels)
    const fx = cam.fx;
    const fy = cam.fy;
    const cx = cam.cx;
    const cy = cam.cy;
    const H_deskToCam = new Float64Array([
      fx * exX + cx * exZ, fx * eyX + cx * eyZ, cx * z0,
      fy * exY + cy * exZ, fy * eyY + cy * eyZ, cy * z0,
      exZ,                 eyZ,                 z0,
    ]);
    const H_camToDesk = invert3x3(H_deskToCam) ?? new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

    // Natural metric scale matching the camera's field of view at the optical-axis desk center.
    const pxPerMm = (canvasW / Math.max(1, frameW)) * (fx / z0);

    return {
      locked: this.hasPlane,
      normal: [nx, ny, nz],
      distanceMm: d,
      pxPerMm,
      H_deskToCam,
      H_camToDesk,
      canvasW,
      canvasH,
    };
  }
}

/** Map a raw (distorted) camera pixel to top-down desk millimeters (X_mm, Y_mm). */
export function rawPixelToDeskMm(view: DeskPlaneView, cam: ResolvedCamera, u: number, v: number): [number, number] | null {
  const [uu, vv] = undistortPixel(cam, u, v);
  const H = view.H_camToDesk;
  const w = H[6] * uu + H[7] * vv + H[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return null;
  return [(H[0] * uu + H[1] * vv + H[2]) / w, (H[3] * uu + H[4] * vv + H[5]) / w];
}

/** Map an ideal (undistorted) camera pixel to top-down desk millimeters (X_mm, Y_mm). */
export function idealPixelToDeskMm(view: DeskPlaneView, uu: number, vv: number): [number, number] | null {
  const H = view.H_camToDesk;
  const w = H[6] * uu + H[7] * vv + H[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return null;
  return [(H[0] * uu + H[1] * vv + H[2]) / w, (H[3] * uu + H[4] * vv + H[5]) / w];
}

/** Map a marker-grid cell (mx, my) directly into top-down desk millimeters via marker.H. */
export function markerCellToDeskMm(view: DeskPlaneView, markerH: ArrayLike<number>, mx: number, my: number): [number, number] | null {
  const w = markerH[6] * mx + markerH[7] * my + markerH[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return null;
  const uu = (markerH[0] * mx + markerH[1] * my + markerH[2]) / w;
  const vv = (markerH[3] * mx + markerH[4] * my + markerH[5]) / w;
  return idealPixelToDeskMm(view, uu, vv);
}

/** Convert top-down desk millimeters to unified canvas pixel coordinates (x right, y down). */
export function deskMmToScreen(view: DeskPlaneView, xMm: number, yMm: number): [number, number] {
  return [view.canvasW * 0.5 + xMm * view.pxPerMm, view.canvasH * 0.5 + yMm * view.pxPerMm];
}

/**
 * Inverse of the WebGL2 top-down shader: map a top-down canvas pixel (sx, sy)
 * back to the corresponding raw (distorted) camera video pixel (u, v).
 */
export function screenToRawVideo(
  view: DeskPlaneView,
  cam: ResolvedCamera,
  sx: number,
  sy: number,
): [number, number] | null {
  const deskX = (sx - view.canvasW * 0.5) / view.pxPerMm;
  const deskY = (sy - view.canvasH * 0.5) / view.pxPerMm;
  const H = view.H_deskToCam;
  const pz = H[6] * deskX + H[7] * deskY + H[8];
  if (!Number.isFinite(pz) || pz <= 1e-6) return null;
  const idealX = (H[0] * deskX + H[1] * deskY + H[2]) / pz;
  const idealY = (H[3] * deskX + H[4] * deskY + H[5]) / pz;
  const nx = (idealX - cam.cx) / cam.fx;
  const ny = (idealY - cam.cy) / cam.fy;
  const r2 = nx * nx + ny * ny;
  const rad = 1 + r2 * (cam.k1 + cam.k2 * r2);
  const dx = nx * rad + 2 * cam.p1 * nx * ny + cam.p2 * (r2 + 2 * nx * nx);
  const dy = ny * rad + cam.p1 * (r2 + 2 * ny * ny) + 2 * cam.p2 * nx * ny;
  const u = cam.cx + cam.fx * dx;
  const v = cam.cy + cam.fy * dy;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  return [u, v];
}

/* ---- WebGL2 Top-Down Perspective-Corrected Video Renderer ---- */

const VS = `#version 300 es
in vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uVideo;
uniform mat3 uDeskToCam; // desk mm -> ideal camera pixels
uniform vec4 uK;         // fx fy cx cy
uniform vec4 uD;         // k1 k2 p1 p2
uniform vec2 uFrame;     // raw video frame w, h
uniform vec2 uCanvas;    // output canvas w, h
uniform float uPxPerMm;
void main() {
  // Top-down screen pixel (x right, y down) -> desk mm
  float sx = gl_FragCoord.x;
  float sy = uCanvas.y - gl_FragCoord.y;
  vec2 desk = (vec2(sx, sy) - uCanvas * 0.5) / uPxPerMm;

  vec3 p = uDeskToCam * vec3(desk, 1.0);
  if (p.z <= 0.0) {
    outColor = vec4(0.08, 0.08, 0.09, 1.0);
    return;
  }
  vec2 ideal = p.xy / p.z;
  vec2 n = (ideal - uK.zw) / uK.xy;
  float r2 = dot(n, n);
  float rad = 1.0 + r2 * (uD.x + uD.y * r2);
  vec2 d = n * rad + vec2(
    2.0 * uD.z * n.x * n.y + uD.w * (r2 + 2.0 * n.x * n.x),
    uD.z * (r2 + 2.0 * n.y * n.y) + 2.0 * uD.w * n.x * n.y
  );
  vec2 uv = (uK.zw + uK.xy * d) / uFrame;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) {
    outColor = vec4(0.08, 0.08, 0.09, 1.0);
  } else {
    outColor = vec4(texture(uVideo, uv).rgb, 1.0);
  }
}`;

export class TopDownVideoRenderer {
  private gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private tex: WebGLTexture;
  private locDeskToCam: WebGLUniformLocation;
  private locK: WebGLUniformLocation;
  private locD: WebGLUniformLocation;
  private locFrame: WebGLUniformLocation;
  private locCanvas: WebGLUniformLocation;
  private locPxPerMm: WebGLUniformLocation;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false });
    if (!gl) throw new Error("WebGL2 is required for top-down perspective rectification");
    this.gl = gl;

    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(sh) ?? "Shader compile error");
      }
      return sh;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
    gl.bindAttribLocation(prog, 0, "aPos");
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) ?? "Program link error");
    }
    this.prog = prog;

    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.tex = tex;

    this.locDeskToCam = gl.getUniformLocation(prog, "uDeskToCam")!;
    this.locK = gl.getUniformLocation(prog, "uK")!;
    this.locD = gl.getUniformLocation(prog, "uD")!;
    this.locFrame = gl.getUniformLocation(prog, "uFrame")!;
    this.locCanvas = gl.getUniformLocation(prog, "uCanvas")!;
    this.locPxPerMm = gl.getUniformLocation(prog, "uPxPerMm")!;
  }

  render(video: TexImageSource, frameW: number, frameH: number, cam: ResolvedCamera, view: DeskPlaneView): void {
    const gl = this.gl;
    if (gl.canvas.width !== view.canvasW || gl.canvas.height !== view.canvasH) {
      gl.canvas.width = view.canvasW;
      gl.canvas.height = view.canvasH;
    }
    gl.viewport(0, 0, view.canvasW, view.canvasH);
    gl.useProgram(this.prog);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

    // GLSL mat3 is column-major; transpose row-major H_deskToCam into column-major Float32Array.
    const H = view.H_deskToCam;
    gl.uniformMatrix3fv(
      this.locDeskToCam,
      false,
      new Float32Array([H[0], H[3], H[6], H[1], H[4], H[7], H[2], H[5], H[8]]),
    );
    gl.uniform4f(this.locK, cam.fx, cam.fy, cam.cx, cam.cy);
    gl.uniform4f(this.locD, cam.k1, cam.k2, cam.p1, cam.p2);
    gl.uniform2f(this.locFrame, frameW, frameH);
    gl.uniform2f(this.locCanvas, view.canvasW, view.canvasH);
    gl.uniform1f(this.locPxPerMm, view.pxPerMm);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
