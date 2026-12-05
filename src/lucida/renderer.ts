/*
 * WebGL2 renderer for the lucida view. All work happens in "paper space": marker cells (24 x 32 grid, origin at the
 * marker's outer top-left corner, y down), rectified at PX_PER_CELL pixels per cell.
 *
 *   warp      camera frame -> rectified paper texture (cell -> ideal pixel via the tracker's homography, then lens
 *             distortion; alpha 0 where the paper is outside the camera frame)
 *   composite per screen pixel (screen -> cells is a similarity, so the view can follow the sheet's rotation), bottom up:
 *             white sheet, the reference image (placed in paper space) at its opacity, the camera's paper at its opacity
 */
import type { ResolvedCamera } from "../cv/tracker.ts";

/** Paper area shown, in cells: the marker plus its 1.5-cell quiet zone. */
export const VIEW = { x: -1.5, y: -1.5, w: 27, h: 35 };
/** Area the uploaded image is initially fitted into, in cells: inside the marker's 2-cell border. */
export const INNER = { x: 2, y: 2, w: 20, h: 28 };
/** Rectified pixels per cell. */
const PX_PER_CELL = 24;

const VS = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

const WARP_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uVideo;
uniform mat3 uH;      // cells -> ideal (undistorted) pixels
uniform vec4 uK;      // fx fy cx cy
uniform vec4 uD;      // k1 k2 p1 p2
uniform vec2 uFrame;  // frame size in pixels
uniform vec4 uView;   // x y w h in cells
void main() {
  vec2 cell = uView.xy + vUv * uView.zw;
  vec3 p = uH * vec3(cell, 1.0);
  vec2 n = (p.xy / p.z - uK.zw) / uK.xy;
  float r2 = dot(n, n);
  float rad = 1.0 + r2 * (uD.x + uD.y * r2);
  vec2 d = n * rad + vec2(2.0 * uD.z * n.x * n.y + uD.w * (r2 + 2.0 * n.x * n.x), uD.z * (r2 + 2.0 * n.y * n.y) + 2.0 * uD.w * n.x * n.y);
  vec2 uv = (uK.zw + uK.xy * d) / uFrame;
  if (p.z <= 0.0 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) outColor = vec4(0.0);
  else outColor = vec4(texture(uVideo, uv).rgb, 1.0);
}`;

const COMPOSITE_FS = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uPaper;
uniform sampler2D uImage;
uniform bool uHasImage;
uniform bool uHasPaper;
uniform float uCanvasH;
uniform mat3 uScreenToCell; // device pixel (x right, y down) -> cell
uniform mat3 uCellToImage;  // cell -> reference image uv
uniform vec4 uView;         // cells covered by the paper texture
uniform float uPaperOpacity;
uniform float uImageOpacity;
void main() {
  vec2 cell = (uScreenToCell * vec3(gl_FragCoord.x, uCanvasH - gl_FragCoord.y, 1.0)).xy;
  vec2 uv = (cell - uView.xy) / uView.zw;
  bool inView = all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0)));

  vec3 col = inView ? vec3(1.0) : vec3(0.16);
  vec2 iuv = (uCellToImage * vec3(cell, 1.0)).xy;
  if (uHasImage && all(greaterThanEqual(iuv, vec2(0.0))) && all(lessThanEqual(iuv, vec2(1.0)))) {
    vec4 img = texture(uImage, iuv);
    col = mix(col, img.rgb, uImageOpacity * img.a);
  }
  if (uHasPaper && inView) {
    vec4 P = texture(uPaper, uv);
    col = mix(col, P.rgb, uPaperOpacity * P.a);
  }
  outColor = vec4(col, 1.0);
}`;

type Target = { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number };

export type WarpInput = {
  video: TexImageSource;
  frameW: number;
  frameH: number;
  /** Homography marker cells -> ideal pixels, row-major 3x3. */
  H: ArrayLike<number>;
  cam: ResolvedCamera;
};

export type CompositeOptions = {
  imageOpacity: number;
  paperOpacity: number;
  /** Device pixel (x right, y down) -> cell, row-major 3x3. */
  screenToCell: ArrayLike<number>;
  /** Cell -> reference image uv (0..1), row-major 3x3. */
  cellToImage: ArrayLike<number>;
};

export class PaperRenderer {
  readonly gl: WebGL2RenderingContext;
  private warpProg: WebGLProgram;
  private compositeProg: WebGLProgram;
  private videoTex: WebGLTexture;
  private imageTex: WebGLTexture;
  private paper: Target;
  private hasImage = false;
  private hasFrame = false;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error("WebGL2 is not available");
    this.gl = gl;

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.warpProg = this.program(WARP_FS);
    this.compositeProg = this.program(COMPOSITE_FS);
    this.videoTex = this.texture(gl.LINEAR);
    this.imageTex = this.texture(gl.LINEAR);
    this.paper = this.target(VIEW.w * PX_PER_CELL, VIEW.h * PX_PER_CELL);
  }

  private program(fs: string): WebGLProgram {
    const gl = this.gl;
    const p = gl.createProgram();
    for (const [type, src] of [
      [gl.VERTEX_SHADER, VS],
      [gl.FRAGMENT_SHADER, fs],
    ] as const) {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader compile failed");
      gl.attachShader(p, s);
    }
    gl.bindAttribLocation(p, 0, "aPos");
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "program link failed");
    return p;
  }

  private texture(filter: number): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  private target(w: number, h: number): Target {
    const gl = this.gl;
    const tex = this.texture(gl.LINEAR);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, w, h };
  }

  private use(p: WebGLProgram, dst: Target | null, textures: Record<string, WebGLTexture>) {
    const gl = this.gl;
    gl.useProgram(p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.fbo : null);
    gl.viewport(0, 0, dst ? dst.w : gl.drawingBufferWidth, dst ? dst.h : gl.drawingBufferHeight);
    let unit = 0;
    for (const [uniform, tex] of Object.entries(textures)) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(p, uniform), unit++);
    }
    return (n: string) => gl.getUniformLocation(p, n);
  }

  private draw() {
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
  }

  /** Reference image (null clears it); where it goes is passed to composite() as cellToImage. */
  setImage(img: ImageBitmap | null) {
    const gl = this.gl;
    this.hasImage = !!img;
    if (!img) return;
    gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D); // the image may be shown much smaller than it is
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  }

  /** No sheet in view: stop drawing the paper layer (the last frame would be stale) until the next warp(). */
  clearPaper() {
    this.hasFrame = false;
  }

  /** Rectify the current camera frame into paper space. */
  warp({ video, frameW, frameH, H, cam }: WarpInput) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    const u = this.use(this.warpProg, this.paper, { uVideo: this.videoTex });
    gl.uniformMatrix3fv(u("uH"), true, Float32Array.from(H));
    gl.uniform4f(u("uK"), cam.fx, cam.fy, cam.cx, cam.cy);
    gl.uniform4f(u("uD"), cam.k1, cam.k2, cam.p1, cam.p2);
    gl.uniform2f(u("uFrame"), frameW, frameH);
    gl.uniform4f(u("uView"), VIEW.x, VIEW.y, VIEW.w, VIEW.h);
    this.draw();
    this.hasFrame = true;
  }

  /** Draw white, the reference image, then the paper, to the canvas. */
  composite({ imageOpacity, paperOpacity, screenToCell, cellToImage }: CompositeOptions) {
    const gl = this.gl;
    const u = this.use(this.compositeProg, null, { uPaper: this.paper.tex, uImage: this.imageTex });
    gl.uniform1i(u("uHasImage"), this.hasImage ? 1 : 0);
    gl.uniform1i(u("uHasPaper"), this.hasFrame ? 1 : 0);
    gl.uniform1f(u("uCanvasH"), gl.drawingBufferHeight);
    gl.uniformMatrix3fv(u("uScreenToCell"), true, Float32Array.from(screenToCell));
    gl.uniformMatrix3fv(u("uCellToImage"), true, Float32Array.from(cellToImage));
    gl.uniform4f(u("uView"), VIEW.x, VIEW.y, VIEW.w, VIEW.h);
    gl.uniform1f(u("uImageOpacity"), imageOpacity);
    gl.uniform1f(u("uPaperOpacity"), paperOpacity);
    this.draw();
  }
}
