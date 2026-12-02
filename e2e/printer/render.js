// Renders decoded ESC/POS ops to a 1-bit PNG exactly as wide as the paper's
// printable dots (384 = 58 mm, 576 = 80 mm). Text uses a 12×24 dot font
// (font-12x24.json, printer font A size), scaled to the characters per line.
import { readFileSync } from "fs";
import { deflateSync } from "zlib";
import { DEFAULT_SPACING } from "./escpos.js";

const FONT = JSON.parse(readFileSync(new URL("./font-12x24.json", import.meta.url), "utf8"));
const glyphCache = new Map();

function glyph(code, bold) {
  const key = `${bold ? "b" : "n"}${code}`;
  let g = glyphCache.get(key);
  if (!g) {
    const set = bold ? FONT.bold : FONT.normal;
    const raw = Buffer.from(set[code] ?? set[0x3f], "base64");
    g = new Uint8Array(FONT.width * FONT.height);
    for (let i = 0; i < g.length; i++) g[i] = (raw[i >> 3] >> (7 - (i & 7))) & 1;
    glyphCache.set(key, g);
  }
  return g;
}

class Canvas {
  constructor(width) {
    this.width = width;
    this.rows = [];
  }
  ensure(h) {
    while (this.rows.length < h) this.rows.push(new Uint8Array(this.width));
  }
  set(x, y) {
    if (x < 0 || x >= this.width || y < 0) return;
    this.ensure(y + 1);
    this.rows[y][x] = 1;
  }
}

/** Draws ops (one job, all copies) and returns { png, height }. */
export function render(ops, { dots, cols }) {
  const cv = new Canvas(dots);
  const cellW = Math.max(4, Math.floor(dots / cols));
  const cellH = Math.round((cellW * FONT.height) / FONT.width);
  let y = 8;
  let spacing = DEFAULT_SPACING;

  const drawText = (o) => {
    const gw = cellW * o.w;
    const gh = cellH * o.h;
    const width = o.text.length * gw;
    const x0 = o.align === 1 ? Math.floor((dots - width) / 2) : o.align === 2 ? dots - width : 0;
    for (let k = 0; k < o.text.length; k++) {
      const code = o.text.charCodeAt(k);
      if (code === 0x20) continue;
      const g = glyph(code, o.bold);
      for (let py = 0; py < gh; py++) {
        const sy = Math.floor((py * FONT.height) / gh);
        for (let px = 0; px < gw; px++) {
          const sx = Math.floor((px * FONT.width) / gw);
          // Text past the paper edge is drawn clipped (and flagged by checks).
          if (g[sy * FONT.width + sx]) cv.set(x0 + k * gw + px, y + py);
        }
      }
    }
    y += Math.max(o.spacing ?? spacing, gh);
  };

  for (const o of ops) {
    switch (o.op) {
      case "init":
        spacing = DEFAULT_SPACING;
        break;
      case "text":
        if (o.text.length) drawText(o);
        else y += o.spacing ?? spacing;
        break;
      case "feed":
        y += o.dots;
        break;
      case "image": {
        const x0 = o.width >= dots ? 0 : o.align === 1 ? Math.floor((dots - o.width) / 2) : o.align === 2 ? dots - o.width : 0;
        for (let py = 0; py < o.height; py++) {
          for (let px = 0; px < o.width; px++) if (o.bits[py * o.width + px]) cv.set(x0 + px, y + py);
        }
        y += o.advance ?? o.height;
        break;
      }
      case "cut": {
        y += 6;
        // Full cut: dashes across; partial: a gap in the middle.
        for (let x = 0; x < dots; x++) {
          if (o.partial && Math.abs(x - dots / 2) < dots / 8) continue;
          if (x % 12 < 7) {
            cv.set(x, y);
            cv.set(x, y + 1);
          }
        }
        y += 14;
        break;
      }
    }
  }
  cv.ensure(y + 8);
  return { png: encodePng1(cv.rows, dots), height: cv.rows.length };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** rows: Uint8Array per row, 1 = black. Writes a 1-bit grayscale PNG. */
export function encodePng1(rows, width) {
  const stride = (width + 7) >> 3;
  const raw = Buffer.alloc(rows.length * (stride + 1));
  rows.forEach((row, y) => {
    const off = y * (stride + 1);
    raw[off] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      // Grayscale 1-bit: 1 = white.
      if (!row[x]) raw[off + 1 + (x >> 3)] |= 0x80 >> (x & 7);
    }
  });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(rows.length, 4);
  ihdr[8] = 1; // bit depth
  ihdr[9] = 0; // grayscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
