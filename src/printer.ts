import { GRID_H, GRID_W, ID_MAX, ID_MIN, QUIET, markerPath } from "./printer/marker.ts";
import "./style.css";

/* All page geometry in inches. US Letter portrait. */
const PAGE_W = 8.5;
const PAGE_H = 11;
/** Clearance between a slot edge and the marker's quiet zone (printer margin / cut tolerance). */
const SLOT_PAD = 0.35;
const MAX_SHEETS = 1000;

type Slot = { x: number; y: number; w: number; h: number; rotate: boolean };
/** Full-page trim lines: horizontal cuts at y = h[i], vertical cuts at x = v[i]. */
type Cuts = { h: number[]; v: number[] };
type Layout = { label: string; slots: Slot[]; cuts: Cuts };

/* Crop marks (inches): short ticks on the trim lines at the page edges, plus a cross where trims meet. */
const MARK_INSET = 0.15; // from page edge; marks inside a printer's unprintable margin get clipped (harmless)
const MARK_LEN = 0.2;
const MARK_CROSS = 0.12; // half-arm length of the center cross
const MARK_STROKE = 0.006; // ~0.4 pt

/** ID label (inches), centered just below the marker's quiet zone. */
const ID_FONT = 0.1;
const ID_GAP = 0.04;

const LAYOUTS: Record<string, Layout> = {
  full: {
    label: "US Letter full (1/page)",
    slots: [{ x: 0, y: 0, w: PAGE_W, h: PAGE_H, rotate: false }],
    cuts: { h: [], v: [] },
  },
  half: {
    label: "US Letter half (2/page)",
    // Half-letter slots are landscape; rotate the portrait marker 90deg to fill them.
    slots: [
      { x: 0, y: 0, w: PAGE_W, h: PAGE_H / 2, rotate: true },
      { x: 0, y: PAGE_H / 2, w: PAGE_W, h: PAGE_H / 2, rotate: true },
    ],
    cuts: { h: [PAGE_H / 2], v: [] },
  },
  quad: {
    label: "US Letter quad (4/page)",
    slots: [
      { x: 0, y: 0, w: PAGE_W / 2, h: PAGE_H / 2, rotate: false },
      { x: PAGE_W / 2, y: 0, w: PAGE_W / 2, h: PAGE_H / 2, rotate: false },
      { x: 0, y: PAGE_H / 2, w: PAGE_W / 2, h: PAGE_H / 2, rotate: false },
      { x: PAGE_W / 2, y: PAGE_H / 2, w: PAGE_W / 2, h: PAGE_H / 2, rotate: false },
    ],
    cuts: { h: [PAGE_H / 2], v: [PAGE_W / 2] },
  },
};

/** Marker footprint including quiet zone, in cells. */
const FOOT_W = GRID_W + 2 * QUIET;
const FOOT_H = GRID_H + 2 * QUIET;

function cellSize(slot: Slot): number {
  const fw = slot.rotate ? FOOT_H : FOOT_W;
  const fh = slot.rotate ? FOOT_W : FOOT_H;
  return Math.min((slot.w - 2 * SLOT_PAD) / fw, (slot.h - 2 * SLOT_PAD) / fh);
}

function slotSvg(slot: Slot, id: number, showId: boolean): string {
  const cell = cellSize(slot);
  const fw = (slot.rotate ? FOOT_H : FOOT_W) * cell;
  const fh = (slot.rotate ? FOOT_W : FOOT_H) * cell;
  const ox = slot.x + (slot.w - fw) / 2;
  const oy = slot.y + (slot.h - fh) / 2;
  // Marker-local coords: cells, origin at the outer edge of the quiet zone.
  // Rotation is 90deg clockwise: (x, y) -> (FOOT_H - y, x).
  const rot = slot.rotate ? ` translate(${FOOT_H} 0) rotate(90)` : "";
  return (
    `<g transform="translate(${ox} ${oy}) scale(${cell})${rot}">` +
    `<path transform="translate(${QUIET} ${QUIET})" d="${markerPath(id)}" fill="#000"/>` +
    // ID label: bottom center, outside the marker + quiet zone (in the slot padding).
    (showId
      ? `<text x="${FOOT_W / 2}" y="${FOOT_H + (ID_GAP + ID_FONT) / cell}" text-anchor="middle" ` +
        `font-size="${ID_FONT / cell}" font-family="monospace" fill="#999">${id}</text>`
      : "") +
    `</g>`
  );
}

function cropMarks({ h, v }: Cuts): string {
  const d: string[] = [];
  const a = MARK_INSET;
  const b = MARK_INSET + MARK_LEN;
  for (const y of h) d.push(`M${a} ${y}H${b}`, `M${PAGE_W - a} ${y}H${PAGE_W - b}`);
  for (const x of v) d.push(`M${x} ${a}V${b}`, `M${x} ${PAGE_H - a}V${PAGE_H - b}`);
  for (const y of h) {
    for (const x of v) {
      d.push(`M${x - MARK_CROSS} ${y}H${x + MARK_CROSS}`, `M${x} ${y - MARK_CROSS}V${y + MARK_CROSS}`);
    }
  }
  return d.length ? `<path d="${d.join("")}" stroke="#000" stroke-width="${MARK_STROKE}" fill="none"/>` : "";
}

function pageSvg(layout: Layout, ids: number[], cutLines: boolean, showId: boolean): string {
  const body = ids.map((id, i) => slotSvg(layout.slots[i], id, showId)).join("");
  const cuts = cutLines ? cropMarks(layout.cuts) : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${PAGE_W} ${PAGE_H}" ` +
    `preserveAspectRatio="xMidYMid meet">` +
    `<rect width="${PAGE_W}" height="${PAGE_H}" fill="#fff"/>${cuts}${body}</svg>`
  );
}

/* ---- UI ---- */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const fromInput = $<HTMLInputElement>("idFrom");
const toInput = $<HTMLInputElement>("idTo");
const layoutSelect = $<HTMLSelectElement>("layout");
const cutsInput = $<HTMLInputElement>("cuts");
const showIdInput = $<HTMLInputElement>("showId");
const info = $<HTMLSpanElement>("info");
const pages = $<HTMLDivElement>("pages");

for (const [key, l] of Object.entries(LAYOUTS)) layoutSelect.add(new Option(l.label, key));

const clampId = (s: string, fallback: number) => {
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? Math.max(ID_MIN, Math.min(ID_MAX, n)) : fallback;
};

// Restore state from the URL so a configuration can be bookmarked/shared.
const params = new URLSearchParams(location.search);
fromInput.value = params.get("from") ?? "1";
toInput.value = params.get("to") ?? "4";
layoutSelect.value = LAYOUTS[params.get("layout") ?? ""] ? params.get("layout")! : "quad";
cutsInput.checked = params.get("cuts") !== "0";
showIdInput.checked = params.get("showId") !== "0";

function render() {
  const layout = LAYOUTS[layoutSelect.value];
  const from = clampId(fromInput.value, 1);
  const to = clampId(toInput.value, from);
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);

  const url = new URL(location.href);
  url.search = new URLSearchParams({
    from: String(from),
    to: String(to),
    layout: layoutSelect.value,
    cuts: cutsInput.checked ? "1" : "0",
    showId: showIdInput.checked ? "1" : "0",
  }).toString();
  history.replaceState(null, "", url);

  const count = hi - lo + 1;
  if (count > MAX_SHEETS) {
    info.textContent = `Too many sheets (${count}); max ${MAX_SHEETS}.`;
    pages.innerHTML = "";
    return;
  }

  const ids = Array.from({ length: count }, (_, i) => lo + i);
  const per = layout.slots.length;
  const html: string[] = [];
  for (let i = 0; i < ids.length; i += per) {
    html.push(`<div class="page">${pageSvg(layout, ids.slice(i, i + per), cutsInput.checked, showIdInput.checked)}</div>`);
  }
  pages.innerHTML = html.join("");

  const cellMm = cellSize(layout.slots[0]) * 25.4;
  info.textContent =
    `IDs ${lo}..${hi}: ${count} sheet(s) on ${html.length} page(s). ` +
    `${GRID_W}×${GRID_H}, cell ${cellMm.toFixed(2)} mm, border ${(2 * cellMm).toFixed(2)} mm, ` +
    `quiet ${(QUIET * cellMm).toFixed(2)} mm. Print at 100% / "Actual size", no margins.`;
}

for (const el of [fromInput, toInput, layoutSelect, cutsInput, showIdInput]) {
  el.addEventListener("input", render);
}
$<HTMLButtonElement>("print").addEventListener("click", () => window.print());

render();
