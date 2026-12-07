/*
 * Card Render Mode: convert hand-drawn card ink into a finished 16-bit SNES pixel art
 * illustration via fal.ai `blackforestlabs/flux-3/klein/edit-image`.
 *
 * Pipeline:
 *   1. Convert the card's ink/content into clean black lines on solid white matching the
 *      source aspect ratio (removes pen-color distraction while preserving contours).
 *   2. Call `https://fal.run/blackforestlabs/flux-3/klein/edit-image` with our concise
 *      final-art pixel-art prompt (`enable_prompt_expansion: true`).
 *   3. Keep the full rendered pixel art (including its background) at exact 1:1 physical
 *      proportions for live preview, scaling, and stamping.
 */

import type { CapturedCardContent } from "./capture.ts";

export const FAL_MODEL_ID = "blackforestlabs/flux-3/klein/edit-image";
export const FAL_ENDPOINT = `https://fal.run/${FAL_MODEL_ID}`;

/**
 * Concise prompt for finished 16-bit SNES pixel art preserving hand-drawn contours & structure.
 */
export const PIXEL_ART_PROMPT =
  "Turn this sketch into a finished 16-bit SNES pixel art illustration. " +
  "Keep the contour and structure of the drawing, using a consistent medium pixel grid, " +
  "natural retro RPG colors, rich pixel shading, and crisp square pixels.";

const FAL_KEY_STORAGE = "schema.fal_ai_api_key";

export function loadSavedFalKey(): string {
  try {
    return localStorage.getItem(FAL_KEY_STORAGE)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function saveFalKey(key: string): void {
  const trimmed = key.trim();
  try {
    if (trimmed) localStorage.setItem(FAL_KEY_STORAGE, trimmed);
    else localStorage.removeItem(FAL_KEY_STORAGE);
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
}

/** Round `v` to a clean multiple of 32 within `[256, 768]`. */
function snapDim32(v: number): number {
  return Math.max(256, Math.min(768, Math.round(v / 32) * 32));
}

/**
 * Convert a transparent ink/content canvas into clean black lines on solid pure white (`#FFFFFF`)
 * for distraction-free contour-preserving rendering.
 */
export function prepareBlackLineSketch(
  source: HTMLCanvasElement,
  widthMm: number,
  heightMm: number,
): { dataUrl: string; width: number; height: number } {
  const aspect = Math.max(0.35, Math.min(2.8, widthMm / Math.max(1, heightMm)));
  const targetLong = 576;
  const outW = aspect >= 1 ? snapDim32(targetLong) : snapDim32(targetLong * aspect);
  const outH = aspect >= 1 ? snapDim32(targetLong / aspect) : snapDim32(targetLong);

  const work = document.createElement("canvas");
  work.width = outW;
  work.height = outH;
  const wctx = work.getContext("2d", { willReadFrequently: true })!;
  wctx.clearRect(0, 0, outW, outH);
  wctx.drawImage(source, 0, 0, outW, outH);

  const img = wctx.getImageData(0, 0, outW, outH);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a < 22) {
      d[i] = 255;
      d[i + 1] = 255;
      d[i + 2] = 255;
      d[i + 3] = 255;
    } else {
      // Boost line darkness and convert any ink color to pure black on white.
      const inkStrength = Math.min(1, (a / 255) * 1.45);
      const lum = Math.round(255 * (1 - inkStrength));
      d[i] = lum;
      d[i + 1] = lum;
      d[i + 2] = lum;
      d[i + 3] = 255;
    }
  }
  wctx.putImageData(img, 0, 0);

  return { dataUrl: work.toDataURL("image/png"), width: outW, height: outH };
}

function loadCorsImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load rendered image from fal.ai"));
    img.src = url;
  });
}

/**
 * Render a card's sketch/content into crisp 16-bit pixel art via fal.ai FLUX.3 Klein.
 */
export async function renderCardToPixelArt(
  markerId: number,
  sourceCanvas: HTMLCanvasElement,
  sourceWidthMm: number,
  sourceHeightMm: number,
  apiKey: string,
  nowMs: number,
): Promise<CapturedCardContent> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error("Missing fal.ai API key. Enter and save your key in the top toolbar.");
  }

  const sketch = prepareBlackLineSketch(sourceCanvas, sourceWidthMm, sourceHeightMm);
  const res = await fetch(FAL_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Key ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt: PIXEL_ART_PROMPT,
      image_urls: [sketch.dataUrl],
      image_size: { width: sketch.width, height: sketch.height },
      output_format: "png",
      enable_prompt_expansion: true,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`fal.ai render failed (${res.status}): ${body.slice(0, 180) || res.statusText}`);
  }

  const json = (await res.json()) as { images?: Array<{ url?: string }> };
  const url = json.images?.[0]?.url;
  if (!url) throw new Error("fal.ai returned no rendered image URL");

  const img = await loadCorsImage(url);
  const w = img.naturalWidth || sketch.width;
  const h = img.naturalHeight || sketch.height;

  const full = document.createElement("canvas");
  full.width = w;
  full.height = h;
  const fctx = full.getContext("2d", { willReadFrequently: true })!;
  fctx.drawImage(img, 0, 0, w, h);

  // Representative average color for sidebar swatch
  const d = fctx.getImageData(0, 0, w, h).data;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let y = 0; y < h; y += 4) {
    const row = y * w;
    for (let x = 0; x < w; x += 4) {
      const o = (row + x) * 4;
      sumR += d[o];
      sumG += d[o + 1];
      sumB += d[o + 2];
      count++;
    }
  }
  const r = count > 0 ? Math.round(sumR / count) : 96;
  const g = count > 0 ? Math.round(sumG / count) : 120;
  const b = count > 0 ? Math.round(sumB / count) : 140;
  const hex = `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;

  return {
    markerId,
    canvas: full,
    hex,
    widthMm: sourceWidthMm,
    heightMm: sourceHeightMm,
    inkPixels: w * h,
    capturedAtMs: nowMs,
    pixelated: true,
    kind: "rendered",
  };
}
