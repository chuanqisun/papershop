/*
 * Card Render Mode: convert hand-drawn card ink (or iteratively edit an existing render)
 * into Japanese lo-fi pixel art via the official Google GenAI SDK's Gemini 3.1 Flash Lite Image
 * model (`gemini-3.1-flash-lite-image`, aka Nano Banana 2 Lite).
 *
 * Pipeline:
 *   1. Prepare the card's ink as clean black lines on solid white (or preserve full color when
 *      iteratively editing an already-rendered image) fitted cleanly to the closest supported
 *      Gemini aspect ratio without stretching.
 *   2. Call `ai.models.generateContent` on `gemini-3.1-flash-lite-image` with:
 *        - `systemInstruction`: generic style-only Japanese lo-fi pixel art direction
 *        - `contents`: [input sketch/image, user's spoken instruction]
 *   3. Crop back to the exact source aspect ratio so pixels stay 1:1 square and aligned to the
 *      card's physical millimeters for live preview, scaling, and stamping.
 */

import { GoogleGenAI } from "@google/genai";
import type { CapturedCardContent } from "./capture.ts";

export const GEMINI_IMAGE_MODEL = "gemini-3.1-flash-lite-image";

/**
 * Style-only system instruction: defines the Japanese lo-fi pixel art aesthetic, sketch-contour
 * fidelity, and seamless single-scene composition rules without prescribing any specific subject
 * (left entirely to the user's voice prompt).
 */
export const STYLE_SYSTEM_PROMPT =
  "You are a Japanese lo-fi pixel art illustrator. " +
  "Create a finished Japanese lo-fi pixel art illustration " +
  "(modern 16-bit/32-bit retro Japanese RPG and anime-inspired pixel art aesthetic). " +
  "Use crisp, well-defined square pixels on a consistent pixel grid, clean dark pixel outlines, " +
  "rich multi-tone pixel shading with subtle dithering, delicate atmospheric lighting and reflections, " +
  "and a harmonious nostalgic color palette. " +
  "When given a black-and-white sketch, faithfully follow its contours, silhouette, proportions, " +
  "and spatial layout as the structural blueprint while fulfilling the user's specific instruction. " +
  "When given multiple captured images, cut-out elements, or arranged items on a canvas, " +
  "seamlessly compose and incorporate ALL items into ONE single unified layout and cohesive scene " +
  "in the exact same Japanese lo-fi pixel art style—unifying perspective, scale transitions, lighting, " +
  "color palette, pixel grid density, and connecting backgrounds naturally. " +
  "Completely avoid separating frames, panel dividers, borders, rectangular cut-out edges, collage tiles, " +
  "or white gaps between items; blend everything continuously into one full-bleed illustration. " +
  "When given an existing illustration, apply the user's requested edits in the same pixel art style. " +
  "When given only a text instruction with no input image, compose and illustrate the requested subject " +
  "and scene from scratch in this exact Japanese lo-fi pixel art style. " +
  "Render the artwork full-bleed edge-to-edge with no borders, frames, UI chrome, or watermarks, " +
  "and avoid painterly blur, photorealism, or smooth 3D rendering.";

const DEFAULT_FALLBACK_INSTRUCTION =
  "Turn this sketch into a complete, richly detailed illustration following the drawn contours.";

const DEFAULT_COMPOSITION_INSTRUCTION =
  "Compose all captured items and elements into one single unified, richly detailed Japanese lo-fi pixel art scene " +
  "in the exact same art style. Seamlessly integrate every item into one continuous full-bleed layout with cohesive " +
  "lighting, perspective, and connecting background—do not separate them into distinct frames, boxes, or panels.";

const GEMINI_KEY_STORAGE = "schema.gemini_api_key";

const SUPPORTED_ASPECTS: ReadonlyArray<{ label: string; ratio: number }> = [
  { label: "1:1", ratio: 1 },
  { label: "4:5", ratio: 4 / 5 },
  { label: "5:4", ratio: 5 / 4 },
  { label: "3:4", ratio: 3 / 4 },
  { label: "4:3", ratio: 4 / 3 },
  { label: "2:3", ratio: 2 / 3 },
  { label: "3:2", ratio: 3 / 2 },
  { label: "9:16", ratio: 9 / 16 },
  { label: "16:9", ratio: 16 / 9 },
];

export function getDevGeminiKey(): string {
  return typeof __DEV_GEMINI_API_KEY__ === "string" ? __DEV_GEMINI_API_KEY__.trim() : "";
}

export function loadSavedGeminiKey(): string {
  try {
    return localStorage.getItem(GEMINI_KEY_STORAGE)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function saveGeminiKey(key: string): void {
  const trimmed = key.trim();
  try {
    if (trimmed) localStorage.setItem(GEMINI_KEY_STORAGE, trimmed);
    else localStorage.removeItem(GEMINI_KEY_STORAGE);
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
}

function pickClosestAspectRatio(aspect: number): { label: string; ratio: number } {
  const clamped = Math.max(0.45, Math.min(2.2, aspect));
  let best = SUPPORTED_ASPECTS[0];
  let bestDist = Math.abs(Math.log(clamped / best.ratio));
  for (let i = 1; i < SUPPORTED_ASPECTS.length; i++) {
    const candidate = SUPPORTED_ASPECTS[i];
    const dist = Math.abs(Math.log(clamped / candidate.ratio));
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

export type PreparedSketch = {
  base64: string;
  mimeType: "image/png";
  aspectRatio: string;
  width: number;
  height: number;
  /** Normalized region inside the padded aspect-ratio frame where the source content sits. */
  cropNorm: { x: number; y: number; w: number; h: number };
};

function computeTargetFrame(widthMm: number, heightMm: number): {
  aspectRatio: string;
  width: number;
  height: number;
  drawW: number;
  drawH: number;
  padX: number;
  padY: number;
  cropNorm: { x: number; y: number; w: number; h: number };
} {
  const srcAspect = Math.max(0.35, Math.min(2.8, widthMm / Math.max(1, heightMm)));
  const chosen = pickClosestAspectRatio(srcAspect);
  const targetLong = 768;
  const outW = chosen.ratio >= 1 ? targetLong : Math.round(targetLong * chosen.ratio);
  const outH = chosen.ratio >= 1 ? Math.round(targetLong / chosen.ratio) : targetLong;

  let drawW: number;
  let drawH: number;
  if (srcAspect >= chosen.ratio) {
    drawW = outW;
    drawH = Math.max(1, Math.round(outW / srcAspect));
  } else {
    drawH = outH;
    drawW = Math.max(1, Math.round(outH * srcAspect));
  }
  const padX = Math.floor((outW - drawW) * 0.5);
  const padY = Math.floor((outH - drawH) * 0.5);

  return {
    aspectRatio: chosen.label,
    width: outW,
    height: outH,
    drawW,
    drawH,
    padX,
    padY,
    cropNorm: {
      x: padX / outW,
      y: padY / outH,
      w: drawW / outW,
      h: drawH / outH,
    },
  };
}

/**
 * Prepare a card's ink/content canvas for Gemini image editing.
 * - For hand-drawn / scanned ink: converts any ink color into crisp black lines on solid `#FFFFFF`.
 * - For already-rendered pixel art (`preserveColor = true`): keeps original RGB colors for iterative edits.
 * Pads cleanly to the closest supported Gemini aspect ratio without distorting the drawing.
 */
export function prepareSketchForGemini(
  source: HTMLCanvasElement,
  widthMm: number,
  heightMm: number,
  preserveColor = false,
): PreparedSketch {
  const frame = computeTargetFrame(widthMm, heightMm);
  const { width: outW, height: outH, drawW, drawH, padX, padY } = frame;

  const work = document.createElement("canvas");
  work.width = outW;
  work.height = outH;
  const wctx = work.getContext("2d", { willReadFrequently: true })!;

  if (preserveColor) {
    wctx.fillStyle = "#ffffff";
    wctx.fillRect(0, 0, outW, outH);
    wctx.imageSmoothingEnabled = false;
    wctx.drawImage(source, padX, padY, drawW, drawH);
  } else {
    wctx.clearRect(0, 0, outW, outH);
    wctx.drawImage(source, padX, padY, drawW, drawH);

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
  }

  const dataUrl = work.toDataURL("image/png");
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);

  return {
    base64,
    mimeType: "image/png",
    aspectRatio: frame.aspectRatio,
    width: outW,
    height: outH,
    cropNorm: frame.cropNorm,
  };
}

function loadImageFromDataUrl(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode rendered image from Gemini"));
    img.src = dataUrl;
  });
}

export type RenderSourceKind = "sketch" | "scanned" | "rendered";

export type RenderCardOptions = {
  markerId: number;
  /** Optional card sketch or captured content; omit/null to generate purely from `userPrompt`. */
  sourceCanvas?: HTMLCanvasElement | null;
  sourceWidthMm: number;
  sourceHeightMm: number;
  apiKey: string;
  userPrompt: string;
  nowMs: number;
  /** True when iteratively editing an already-rendered full-color image instead of a raw ink sketch. */
  preserveColor?: boolean;
  /** Origin of `sourceCanvas` so scanned captures get explicit seamless-composition instructions. */
  sourceKind?: RenderSourceKind;
  signal?: AbortSignal;
};

function buildRenderInstruction(trimmedPrompt: string, sourceKind?: RenderSourceKind): string {
  if (sourceKind === "scanned") {
    if (!trimmedPrompt) return DEFAULT_COMPOSITION_INSTRUCTION;
    return (
      "Compose all captured items and elements in this image seamlessly into one single unified layout " +
      "and cohesive scene in the exact same Japanese lo-fi pixel art style. " +
      "Incorporate every item naturally with consistent lighting, perspective, palette, and continuous connecting backgrounds, " +
      "completely avoiding separating frames, borders, dividing lines, or cut-out boxes. " +
      `Direction: ${trimmedPrompt}`
    );
  }
  return trimmedPrompt || DEFAULT_FALLBACK_INSTRUCTION;
}

/**
 * Render a card's sketch/captured content (or generate from scratch on a blank card)
 * into Japanese lo-fi pixel art via Gemini 3.1 Flash Lite Image.
 */
export async function renderCardToPixelArt(opts: RenderCardOptions): Promise<CapturedCardContent> {
  const key = opts.apiKey.trim();
  if (!key) {
    throw new Error("Missing Gemini API key. Enter and save your Gemini key in the top toolbar.");
  }

  const trimmedPrompt = opts.userPrompt.trim();
  if (!opts.sourceCanvas && !trimmedPrompt) {
    throw new Error("Blank card: speak a prompt while holding Render to generate an image.");
  }

  const sketch = opts.sourceCanvas
    ? prepareSketchForGemini(
        opts.sourceCanvas,
        opts.sourceWidthMm,
        opts.sourceHeightMm,
        Boolean(opts.preserveColor),
      )
    : null;
  const frame = sketch ?? computeTargetFrame(opts.sourceWidthMm, opts.sourceHeightMm);
  const instruction = buildRenderInstruction(trimmedPrompt, opts.sourceCanvas ? opts.sourceKind : undefined);

  const contents = sketch
    ? [
        {
          inlineData: {
            mimeType: sketch.mimeType,
            data: sketch.base64,
          },
        },
        { text: instruction },
      ]
    : [{ text: instruction }];

  const ai = new GoogleGenAI({ apiKey: key });
  const response = await ai.models.generateContent({
    model: GEMINI_IMAGE_MODEL,
    contents,
    config: {
      systemInstruction: STYLE_SYSTEM_PROMPT,
      responseModalities: ["IMAGE"],
      imageConfig: {
        aspectRatio: frame.aspectRatio,
        imageSize: "1K",
      },
      abortSignal: opts.signal,
    },
  });

  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const imagePart = parts.find((p) => p.inlineData?.data);
  if (!imagePart?.inlineData?.data) {
    const textReply = parts
      .map((p) => p.text)
      .filter(Boolean)
      .join(" ")
      .trim();
    throw new Error(
      textReply
        ? `Gemini returned no image: ${textReply.slice(0, 180)}`
        : "Gemini returned no rendered image.",
    );
  }

  const outMime = imagePart.inlineData.mimeType || "image/png";
  const img = await loadImageFromDataUrl(`data:${outMime};base64,${imagePart.inlineData.data}`);
  const natW = img.naturalWidth || frame.width;
  const natH = img.naturalHeight || frame.height;

  // Crop back to the exact physical source aspect ratio so pixels remain square and 1:1 aligned.
  const sx = Math.round(frame.cropNorm.x * natW);
  const sy = Math.round(frame.cropNorm.y * natH);
  const sw = Math.max(1, Math.min(natW - sx, Math.round(frame.cropNorm.w * natW)));
  const sh = Math.max(1, Math.min(natH - sy, Math.round(frame.cropNorm.h * natH)));

  const full = document.createElement("canvas");
  full.width = sw;
  full.height = sh;
  const fctx = full.getContext("2d", { willReadFrequently: true })!;
  fctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

  // Representative average color for sidebar swatch.
  const d = fctx.getImageData(0, 0, sw, sh).data;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let y = 0; y < sh; y += 4) {
    const row = y * sw;
    for (let x = 0; x < sw; x += 4) {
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
    markerId: opts.markerId,
    canvas: full,
    hex,
    widthMm: opts.sourceWidthMm,
    heightMm: opts.sourceHeightMm,
    inkPixels: sw * sh,
    capturedAtMs: opts.nowMs,
    pixelated: true,
    kind: "rendered",
  };
}
