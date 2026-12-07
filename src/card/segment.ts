/*
 * Card Segmentation Mode via Fal.ai SAM 3.1 (`fal-ai/sam-3-1/image`).
 *
 * When a user activates Render mode and points steadily inside the card's image (optionally
 * speaking a target instruction such as "The Castle" or "The lake"), sends the card's imagery,
 * the pointed pixel coordinate, and any spoken prompt to SAM 3.1 on Fal.ai.
 * Applies the returned grayscale mask to the original source image and tightly trims transparent
 * margins so the resulting layer contains ONLY the segmented target area at exact physical scale.
 */

import type { CapturedCardContent } from "./capture.ts";

export const FAL_SAM31_ENDPOINT = "https://fal.run/fal-ai/sam-3-1/image";
const FAL_KEY_STORAGE = "schema.fal_api_key";
const MAX_UPLOAD_DIM = 1024;

export function getDevFalKey(): string {
  return typeof __DEV_FAL_API_KEY__ === "string" ? __DEV_FAL_API_KEY__.trim() : "";
}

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
    // Ignore storage quota / privacy mode failures.
  }
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (!url.startsWith("data:")) img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode segmentation mask image from Fal.ai"));
    img.src = url;
  });
}

export type SegmentCardOptions = {
  markerId: number;
  sourceCanvas: HTMLCanvasElement;
  sourceWidthMm: number;
  sourceHeightMm: number;
  /** Pointed pixel coordinate inside `sourceCanvas` (origin top-left). */
  point: { x: number; y: number };
  /** Optional spoken target description (e.g. "The Castle", "The lake"), or "" for point-only. */
  userPrompt: string;
  apiKey: string;
  nowMs: number;
  pixelated?: boolean;
  sourceKind?: "scanned" | "rendered";
  signal?: AbortSignal;
};

type FalSam31Response = {
  masks?: Array<{ url?: string; width?: number; height?: number; content_type?: string }>;
  image?: { url?: string; width?: number; height?: number; content_type?: string } | null;
  scores?: Array<number | null> | null;
  detail?: unknown;
  message?: string;
};

/**
 * Segment a targeted object/region from `sourceCanvas` via Fal.ai SAM 3.1 (`fal-ai/sam-3-1/image`)
 * using a foreground point prompt + optional text instruction, returning a tightly trimmed
 * transparent cutout containing only the targeted area.
 */
export async function segmentCardWithSam31(opts: SegmentCardOptions): Promise<CapturedCardContent> {
  const key = opts.apiKey.trim();
  if (!key) {
    throw new Error("Missing Fal.ai API key. Enter and save your Fal.ai key in the top toolbar.");
  }

  const srcW = opts.sourceCanvas.width;
  const srcH = opts.sourceCanvas.height;
  if (srcW < 2 || srcH < 2) {
    throw new Error("Card image is too small to segment.");
  }

  // Prepare an opaque white-backed PNG for SAM 3.1 (capped at MAX_UPLOAD_DIM for low latency).
  const longest = Math.max(srcW, srcH);
  const scale = longest > MAX_UPLOAD_DIM ? MAX_UPLOAD_DIM / longest : 1;
  const sendW = Math.max(1, Math.round(srcW * scale));
  const sendH = Math.max(1, Math.round(srcH * scale));

  const prep = document.createElement("canvas");
  prep.width = sendW;
  prep.height = sendH;
  const pctx = prep.getContext("2d")!;
  pctx.fillStyle = "#ffffff";
  pctx.fillRect(0, 0, sendW, sendH);
  pctx.imageSmoothingEnabled = !opts.pixelated;
  pctx.drawImage(opts.sourceCanvas, 0, 0, sendW, sendH);

  const imageDataUrl = prep.toDataURL("image/png");
  const ptX = Math.max(0, Math.min(sendW - 1, Math.round(opts.point.x * scale)));
  const ptY = Math.max(0, Math.min(sendH - 1, Math.round(opts.point.y * scale)));
  const trimmedPrompt = opts.userPrompt.trim();

  // Pass `prompt: ""` explicitly when silent so Fal.ai does not fall back to the schema's default "wheel".
  const payload = {
    image_url: imageDataUrl,
    prompt: trimmedPrompt,
    point_prompts: [{ x: ptX, y: ptY, label: 1 }],
    apply_mask: false,
    sync_mode: true,
    output_format: "png",
    return_multiple_masks: false,
    include_scores: true,
  };

  const res = await fetch(FAL_SAM31_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Key ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: opts.signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    let msg = `Fal.ai SAM 3.1 error (${res.status})`;
    try {
      const parsed = JSON.parse(errText) as FalSam31Response;
      if (typeof parsed.detail === "string") msg = `${msg}: ${parsed.detail}`;
      else if (typeof parsed.message === "string") msg = `${msg}: ${parsed.message}`;
      else if (parsed.detail) msg = `${msg}: ${JSON.stringify(parsed.detail).slice(0, 180)}`;
    } catch {
      if (errText) msg = `${msg}: ${errText.slice(0, 180)}`;
    }
    throw new Error(msg);
  }

  const data = (await res.json()) as FalSam31Response;
  const maskUrl = data.masks?.[0]?.url ?? data.image?.url;
  if (!maskUrl) {
    throw new Error("Fal.ai SAM 3.1 returned no segmentation mask for that point.");
  }

  const maskImg = await loadImage(maskUrl);

  // Rasterize mask at original source resolution and apply it to `sourceCanvas`.
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = srcW;
  maskCanvas.height = srcH;
  const mctx = maskCanvas.getContext("2d", { willReadFrequently: true })!;
  mctx.imageSmoothingEnabled = !opts.pixelated;
  mctx.drawImage(maskImg, 0, 0, srcW, srcH);
  const maskRgba = mctx.getImageData(0, 0, srcW, srcH).data;

  const outCanvas = document.createElement("canvas");
  outCanvas.width = srcW;
  outCanvas.height = srcH;
  const octx = outCanvas.getContext("2d", { willReadFrequently: true })!;
  octx.drawImage(opts.sourceCanvas, 0, 0);
  const outImg = octx.getImageData(0, 0, srcW, srcH);
  const od = outImg.data;

  let minX = srcW;
  let minY = srcH;
  let maxX = -1;
  let maxY = -1;
  let inkPixels = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumA = 0;

  for (let y = 0; y < srcH; y++) {
    const row = y * srcW;
    for (let x = 0; x < srcW; x++) {
      const idx = (row + x) * 4;
      // SAM 3.1 mask is 8-bit grayscale (R=G=B=255 foreground, 0 background).
      const maskVal = maskRgba[idx];
      const srcAlpha = od[idx + 3];
      const combinedA = maskVal < 24 ? 0 : Math.round((srcAlpha * maskVal) / 255);
      od[idx + 3] = combinedA;
      if (combinedA > 16) {
        inkPixels++;
        sumR += od[idx] * combinedA;
        sumG += od[idx + 1] * combinedA;
        sumB += od[idx + 2] * combinedA;
        sumA += combinedA;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (inkPixels === 0 || maxX < minX || maxY < minY) {
    throw new Error("SAM 3.1 found no foreground object at the pointed location.");
  }

  octx.putImageData(outImg, 0, 0);

  // Tightly crop to ONLY the segmented target area, preserving 1:1 physical proportions.
  const pad = 2;
  const tx0 = Math.max(0, minX - pad);
  const ty0 = Math.max(0, minY - pad);
  const tx1 = Math.min(srcW - 1, maxX + pad);
  const ty1 = Math.min(srcH - 1, maxY + pad);
  const tw = tx1 - tx0 + 1;
  const th = ty1 - ty0 + 1;

  const trimmed = document.createElement("canvas");
  trimmed.width = tw;
  trimmed.height = th;
  const tctx = trimmed.getContext("2d")!;
  tctx.drawImage(outCanvas, tx0, ty0, tw, th, 0, 0, tw, th);

  const avgR = Math.round(sumR / sumA);
  const avgG = Math.round(sumG / sumA);
  const avgB = Math.round(sumB / sumA);
  const hex = `#${avgR.toString(16).padStart(2, "0")}${avgG.toString(16).padStart(2, "0")}${avgB.toString(16).padStart(2, "0")}`;

  return {
    markerId: opts.markerId,
    canvas: trimmed,
    hex,
    widthMm: (tw / srcW) * opts.sourceWidthMm,
    heightMm: (th / srcH) * opts.sourceHeightMm,
    inkPixels,
    capturedAtMs: opts.nowMs,
    pixelated: opts.pixelated,
    kind: opts.sourceKind ?? "rendered",
  };
}
