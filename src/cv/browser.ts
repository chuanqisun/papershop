/*
 * Browser helpers: load the WASM module (bundled by Vite), pick a camera, and feed video frames into the tracker
 * with as little copying as the platform allows.
 *
 * Fast path  (WebCodecs): VideoFrame.copyTo() writes the camera's luma plane straight into WASM memory and the tracker
 *                         runs on it directly. No canvas, no RGBA readback, no colour conversion.
 * Fallback   (Canvas2D):  drawImage -> getImageData -> RGBA buffer inside WASM memory.
 */

import wasmUrl from "./wasm/tracker.wasm?url";
import { type Marker, MarkerTracker, type TrackerOptions } from "./tracker.ts";

export async function loadTracker(options: Partial<TrackerOptions> = {}): Promise<MarkerTracker> {
  let module: WebAssembly.Module;
  try {
    module = await WebAssembly.compileStreaming(fetch(wasmUrl));
  } catch {
    module = await WebAssembly.compile(await (await fetch(wasmUrl)).arrayBuffer());
  }
  return MarkerTracker.create(module, options);
}

/** Video inputs. Labels are only populated once camera permission has been granted. */
export async function listCameras(): Promise<MediaDeviceInfo[]> {
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter((d) => d.kind === "videoinput");
}

export async function openCamera(deviceId: string | undefined, width: number, height: number): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      width: { ideal: width },
      height: { ideal: height },
      frameRate: { ideal: 60 },
    },
  });
}

export type GrabResult = {
  markers: Marker[];
  width: number;
  height: number;
  /** Time spent moving pixels into WASM memory (ms). */
  captureMs: number;
  /** Time spent inside the tracker (ms). */
  processMs: number;
  mode: "y-plane" | "rgba";
};

const LUMA_FIRST = /^(I4|NV)/; // I420, I420A, I422, I444, NV12, NV21: plane 0 is 8-bit luma

export class FrameGrabber {
  mode: "y-plane" | "rgba" = "y-plane";
  private canvas = document.createElement("canvas");
  private ctx = this.canvas.getContext("2d", { willReadFrequently: true })!;
  private yPlaneBroken = typeof VideoFrame === "undefined";

  readonly tracker: MarkerTracker;
  readonly video: HTMLVideoElement;

  constructor(tracker: MarkerTracker, video: HTMLVideoElement) {
    this.tracker = tracker;
    this.video = video;
  }

  async grab(): Promise<GrabResult | null> {
    const w = this.video.videoWidth;
    const h = this.video.videoHeight;
    if (!w || !h) return null;
    const t0 = performance.now();
    if (!this.yPlaneBroken) {
      let frame: VideoFrame | undefined;
      try {
        frame = new VideoFrame(this.video);
        if (!frame.format || !LUMA_FIRST.test(frame.format)) throw new Error("no luma plane");
        const fw = frame.displayWidth;
        const fh = frame.displayHeight;
        const dst = this.tracker.grayView(fw, fh);
        const layout = await frame.copyTo(dst, { rect: { x: 0, y: 0, width: fw, height: fh } });
        const stride = layout[0].stride;
        if (stride !== fw) for (let y = 1; y < fh; y++) dst.copyWithin(y * fw, y * stride, y * stride + fw); // compact in place
        const t1 = performance.now();
        const markers = this.tracker.processGray(fw, fh);
        const t2 = performance.now();
        this.mode = "y-plane";
        return { markers, width: fw, height: fh, captureMs: t1 - t0, processMs: t2 - t1, mode: this.mode };
      } catch {
        this.yPlaneBroken = true; // unsupported format / browser: use the canvas path from now on
      } finally {
        frame?.close();
      }
    }
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.drawImage(this.video, 0, 0, w, h);
    this.tracker.rgbaView(w, h).set(this.ctx.getImageData(0, 0, w, h).data);
    const t1 = performance.now();
    const markers = this.tracker.processRgba(w, h);
    const t2 = performance.now();
    this.mode = "rgba";
    return { markers, width: w, height: h, captureMs: t1 - t0, processMs: t2 - t1, mode: this.mode };
  }
}
