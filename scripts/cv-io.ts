// Shared helpers for node-side CV tests: decode media with ffmpeg, write PNG overlays.
import { spawnSync } from "node:child_process";

export function probeSize(path: string): { w: number; h: number } {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", path]);
  const [w, h] = r.stdout.toString().trim().split(",").map(Number);
  return { w, h };
}

/** Decode an image (or the frames of a video) to RGBA. */
export function decodeFrames(path: string, maxFrames = Infinity): { w: number; h: number; frames: Uint8Array[] } {
  const { w, h } = probeSize(path);
  const args = ["-v", "error", "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough"];
  if (Number.isFinite(maxFrames)) args.push("-frames:v", String(maxFrames));
  args.push("-f", "rawvideo", "-pix_fmt", "rgba", "-");
  const r = spawnSync("ffmpeg", args, { maxBuffer: Infinity });
  const buf = r.stdout;
  const fs = w * h * 4;
  const frames: Uint8Array[] = [];
  for (let o = 0; o + fs <= buf.length; o += fs) frames.push(new Uint8Array(buf.buffer, buf.byteOffset + o, fs));
  return { w, h, frames };
}

export function writePng(path: string, rgba: Uint8Array, w: number, h: number) {
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${w}x${h}`, "-i", "-", path], { input: rgba });
}

/** Tiny raster helpers for debug overlays. */
export class Canvas {
  data: Uint8Array;
  w: number;
  h: number;
  constructor(rgba: Uint8Array, w: number, h: number) {
    this.data = new Uint8Array(rgba);
    this.w = w;
    this.h = h;
  }
  px(x: number, y: number, c: [number, number, number]) {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 4;
    this.data[i] = c[0];
    this.data[i + 1] = c[1];
    this.data[i + 2] = c[2];
  }
  dot(x: number, y: number, r: number, c: [number, number, number]) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) this.px(x + dx, y + dy, c);
  }
  line(x0: number, y0: number, x1: number, y1: number, c: [number, number, number]) {
    const n = Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))) + 1;
    for (let i = 0; i <= n; i++) this.px(x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n, c);
  }
}
