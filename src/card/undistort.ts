/*
 * GPU WebGL2 Video Lens Undistorter.
 *
 * Applies Brown-Conrady lens intrinsics correction (fx, fy, cx, cy, k1, k2, p1, p2) directly
 * to the raw camera video frame, outputting an upright rectilinear frame in ideal camera
 * pixel coordinates so MediaPipe HandLandmarker runs on distortion-free imagery.
 */

import type { ResolvedCamera } from "../cv/tracker.ts";

const VS = `#version 300 es
in vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uVideo;
uniform vec4 uK;      // fx fy cx cy
uniform vec4 uD;      // k1 k2 p1 p2
uniform vec2 uFrame;  // width, height
void main() {
  // Ideal (undistorted) pixel coordinates, origin top-left (x right, y down)
  vec2 ideal = vec2(gl_FragCoord.x, uFrame.y - gl_FragCoord.y);
  vec2 n = (ideal - uK.zw) / uK.xy;
  float r2 = dot(n, n);
  float rad = 1.0 + r2 * (uD.x + uD.y * r2);
  vec2 d = n * rad + vec2(
    2.0 * uD.z * n.x * n.y + uD.w * (r2 + 2.0 * n.x * n.x),
    uD.z * (r2 + 2.0 * n.y * n.y) + 2.0 * uD.w * n.x * n.y
  );
  vec2 uv = (uK.zw + uK.xy * d) / uFrame;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
  } else {
    outColor = vec4(texture(uVideo, uv).rgb, 1.0);
  }
}`;

export class VideoUndistorter {
  readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly prog: WebGLProgram;
  private readonly tex: WebGLTexture;
  private readonly locK: WebGLUniformLocation;
  private readonly locD: WebGLUniformLocation;
  private readonly locFrame: WebGLUniformLocation;

  constructor() {
    this.canvas = document.createElement("canvas");
    const gl = this.canvas.getContext("webgl2", {
      antialias: false,
      alpha: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error("WebGL2 is required for lens intrinsics correction");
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
        throw new Error(gl.getShaderInfoLog(sh) ?? "Undistort shader compile error");
      }
      return sh;
    };

    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
    gl.bindAttribLocation(prog, 0, "aPos");
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) ?? "Undistort program link error");
    }
    this.prog = prog;

    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.tex = tex;

    this.locK = gl.getUniformLocation(prog, "uK")!;
    this.locD = gl.getUniformLocation(prog, "uD")!;
    this.locFrame = gl.getUniformLocation(prog, "uFrame")!;
  }

  /**
   * Render an undistorted rectilinear frame from `video` into `this.canvas` at `(frameW, frameH)`.
   */
  render(video: TexImageSource, frameW: number, frameH: number, cam: ResolvedCamera): HTMLCanvasElement {
    const gl = this.gl;
    if (this.canvas.width !== frameW || this.canvas.height !== frameH) {
      this.canvas.width = frameW;
      this.canvas.height = frameH;
    }
    gl.viewport(0, 0, frameW, frameH);
    gl.useProgram(this.prog);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

    gl.uniform4f(this.locK, cam.fx, cam.fy, cam.cx, cam.cy);
    gl.uniform4f(this.locD, cam.k1, cam.k2, cam.p1, cam.p2);
    gl.uniform2f(this.locFrame, frameW, frameH);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return this.canvas;
  }
}
