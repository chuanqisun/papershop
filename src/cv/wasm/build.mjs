/*
 * Assembles src/cv/wasm/0*.wat into tracker.wasm with wabt.
 *
 *   node src/cv/wasm/build.mjs
 *
 * - Sources are concatenated inside one (module ...); {{NAME}} placeholders are replaced by the
 *   constants in layout.mjs, and the lookup tables (BCH basis, sync, whitening) are generated from the
 *   canonical encoder in src/printer/marker.ts so the WASM can never drift from the printed markers.
 * - Parse / validation errors are mapped back to the originating .wat file and line.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import wabtInit from "wabt";
import { SYNC_SEQ, WHITEN_MASK, gridMap, idChannelBasis, perimeterSamples, seamLattice } from "./spec.mjs";
import { constants } from "./layout.mjs";

const dir = dirname(fileURLToPath(import.meta.url));
const C = constants();

const bytes = (arr) => Array.from(arr, (b) => "\\" + (b & 255).toString(16).padStart(2, "0")).join("");
const u32le = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];

const { base, basis } = idChannelBasis();
const bch = [base, ...basis].flatMap(([lo, hi]) => [...u32le(lo), ...u32le(hi)]);
const f32le = (v) => Array.from(new Uint8Array(new Float32Array([v]).buffer));
const seam = seamLattice().flatMap(([x, y, s0, s1]) => [...f32le(x), ...f32le(y), ...u32le(s0 >>> 0), ...u32le(s1 >>> 0), ...u32le(0)]);
const perim = perimeterSamples().flatMap((r) => r.flatMap(f32le));
const edges = [[0, 20, 2, 1, 1, 0], [20, 28, 23, 2, 0, 1], [48, 20, 22, 31, -1, 0], [68, 28, 1, 30, 0, -1]].flatMap((e) => e.flatMap((v) => u32le(v >>> 0)));
const gmap = Array.from(new Uint8Array(gridMap().buffer));
const tables = `
  (data (i32.const ${C.T_BCH}) "${bytes(bch)}")
  (data (i32.const ${C.T_SYNC}) "${bytes(SYNC_SEQ)}")
  (data (i32.const ${C.T_WHITEN}) "${bytes(WHITEN_MASK)}")
  (data (i32.const ${C.T_SEAM}) "${bytes(seam)}")
  (data (i32.const ${C.T_PERIM}) "${bytes(perim)}")
  (data (i32.const ${C.T_EDGE}) "${bytes(edges)}")
  (data (i32.const ${C.T_GMAP}) "${bytes(gmap)}")
`;

const files = readdirSync(dir)
  .filter((f) => /^0\d.*\.wat$/.test(f))
  .sort();

let text = "(module\n";
const ranges = []; // { file, start (1-based line in text), lines }
let line = 2;
for (const f of files) {
  let src = readFileSync(join(dir, f), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => {
    if (!(k in C)) throw new Error(`${f}: unknown constant {{${k}}}`);
    return String(C[k]);
  });
  if (f.startsWith("00")) src = src.replace(";;TABLES;;", tables);
  const n = src.split("\n").length;
  ranges.push({ file: f, start: line, lines: n });
  text += src + "\n";
  line += n;
}
text += ")\n";

const mapLines = (msg) =>
  msg.replace(/tracker\.wat:(\d+):(\d+)/g, (m, l, c) => {
    const r = ranges.find((x) => +l >= x.start && +l < x.start + x.lines);
    return r ? `${r.file}:${+l - r.start + 1}:${c}` : m;
  });

const wabt = await wabtInit();
const features = { simd: true, bulk_memory: true, sign_extension: true, sat_float_to_int: true, mutable_globals: true, multi_value: true };
let mod;
try {
  mod = wabt.parseWat("tracker.wat", text, features);
  mod.resolveNames();
  mod.validate();
} catch (e) {
  console.error(mapLines(String(e.message ?? e)));
  process.exit(1);
}
const { buffer } = mod.toBinary({ log: false, write_debug_names: true });
writeFileSync(join(dir, "tracker.wasm"), buffer);
if (process.argv.includes("--wat")) writeFileSync(join(dir, "tracker.full.wat"), text);
console.log(`tracker.wasm: ${buffer.length} bytes from ${files.length} sources`);
