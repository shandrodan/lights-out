#!/usr/bin/env node
// Draws the two app icons: node tools/make-icons.mjs
// Front 8×8: a red start lamp, three reds lit from the top right. Back 11×11: the same lamp in #888888.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// h highlight, m mid, s shadow, . transparent
const FRONT = [
  "..mmmh..",
  ".mmmmhh.",
  "smmmmmhm",
  "smmmmmmm",
  "ssmmmmmm",
  "ssmmmmmm",
  ".ssmmmm.",
  "..ssss..",
];
const FRONT_PAL = { h: [255, 150, 140], m: [255, 30, 30], s: [168, 14, 14] };

// # lamp, . transparent: a ring with a lit centre, midpoint-circle symmetric.
const BACK = [
  "...#####...",
  "..#######..",
  ".###...###.",
  "###.###.###",
  "##.#####.##",
  "##.#####.##",
  "##.#####.##",
  "###.###.###",
  ".###...###.",
  "..#######..",
  "...#####...",
];

function png(rows, pal) {
  const w = rows[0].length, h = rows.length;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  rows.forEach((r, y) => [...r].forEach((ch, x) => {
    const c = pal[ch];
    if (!c) return;
    const o = y * (w * 4 + 1) + 1 + x * 4;
    raw[o] = c[0]; raw[o + 1] = c[1]; raw[o + 2] = c[2]; raw[o + 3] = 255;
  }));
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

fs.writeFileSync(path.join(ROOT, "src/appmeta/icon_front_8x8.png"), png(FRONT, FRONT_PAL));
fs.writeFileSync(path.join(ROOT, "src/appmeta/icon_back_11x11.png"), png(BACK, { "#": [0x88, 0x88, 0x88] }));
console.log("icons written");
