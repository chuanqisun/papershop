/*
 * Occlusion-robust paper marker tracking (2-track complementary border, see docs/01-first-principles.md).
 *
 * Core (no DOM): MarkerTracker over the hand-written WASM SIMD module in ./wasm/*.wat.
 * Browser helpers (Vite only, they import the bundled .wasm): import from "./browser.ts".
 *
 *   import { MarkerTracker } from "./cv";
 *   const tracker = await MarkerTracker.create(await (await fetch(url)).arrayBuffer());
 *   tracker.rgbaView(w, h).set(imageData.data);
 *   for (const m of tracker.processRgba(w, h)) console.log(m.id, m.t);
 */
export {
  type CameraIntrinsics,
  DEFAULT_OPTIONS,
  type Marker,
  MarkerTracker,
  projectPoint,
  resolveCamera,
  type ResolvedCamera,
  type Stats,
  type TrackerOptions,
  type WasmSource,
} from "./tracker.ts";
