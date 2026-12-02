// ESC/POS decoder for what the ezbiz app sends (ezbiz/lib/printing/escpos.dart):
// ESC @, ESC a, ESC E, ESC !, GS !, ESC 2 / ESC 3, ESC d, ESC J, LF, GS v 0
// raster bands, ESC * bit-image stripes, GS V cuts. Anything else is recorded
// as a warning and skipped; the decoder never throws on bad input.
//
// Output: a flat list of ops in print order:
//   { op: "init" }
//   { op: "text", text, align, bold, w, h, spacing }      one printed line
//   { op: "feed", dots }                                    blank paper
//   { op: "image", cmd: "raster"|"bitImage", width, height, align, bits, complete, advance }
//   { op: "cut", partial }
// bits: Uint8Array, one byte per dot (1 = black), row-major.

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;
export const DEFAULT_SPACING = 30; // ESC 2: 1/6 inch at 180–203 dpi

const alignOf = (n) => (n >= 48 ? n - 48 : n) % 3; // 0 left, 1 center, 2 right

export function decode(input) {
  const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  const ops = [];
  const warnings = [];
  let st = { align: 0, bold: false, w: 1, h: 1, spacing: DEFAULT_SPACING };
  let text = [];
  let lineStyle = null; // style at the first character of the pending line
  let pendingImage = null; // ESC * stripe waiting for its LF
  let nonAscii = 0;

  const warn = (at, msg) => {
    if (warnings.length < 200) warnings.push(`@${at}: ${msg}`);
  };
  const flushText = (feed) => {
    if (pendingImage) {
      ops.push(pendingImage);
      pendingImage.advance = Math.max(pendingImage.height, st.spacing);
      pendingImage = null;
      if (!text.length) return;
    }
    if (!text.length && !feed) return;
    const s = lineStyle || st;
    ops.push({ op: "text", text: String.fromCharCode(...text), align: s.align, bold: s.bold, w: s.w, h: s.h, spacing: st.spacing });
    text = [];
    lineStyle = null;
  };

  let i = 0;
  const need = (n, at, what) => {
    if (i + n > buf.length) {
      warn(at, `${what} truncated (needs ${n} more bytes, ${buf.length - i} left)`);
      return false;
    }
    return true;
  };

  while (i < buf.length) {
    const at = i;
    const b = buf[i++];
    if (b === LF) {
      flushText(true);
      continue;
    }
    if (b === 0x0d) continue;
    if (b === ESC) {
      if (!need(1, at, "ESC")) break;
      const c = buf[i++];
      switch (c) {
        case 0x40: // ESC @
          if (text.length) warn(at, "ESC @ discards unprinted text");
          text = [];
          lineStyle = null;
          if (pendingImage) flushText(false);
          st = { align: 0, bold: false, w: 1, h: 1, spacing: DEFAULT_SPACING };
          ops.push({ op: "init" });
          break;
        case 0x61: // ESC a n
          if (!need(1, at, "ESC a")) break;
          st = { ...st, align: alignOf(buf[i++]) };
          break;
        case 0x45: // ESC E n
          if (!need(1, at, "ESC E")) break;
          st = { ...st, bold: (buf[i++] & 1) === 1 };
          break;
        case 0x21: { // ESC ! n
          if (!need(1, at, "ESC !")) break;
          const n = buf[i++];
          st = { ...st, bold: !!(n & 8), h: n & 16 ? 2 : 1, w: n & 32 ? 2 : 1 };
          break;
        }
        case 0x32: // ESC 2
          st = { ...st, spacing: DEFAULT_SPACING };
          break;
        case 0x33: // ESC 3 n
          if (!need(1, at, "ESC 3")) break;
          st = { ...st, spacing: buf[i++] };
          break;
        case 0x64: { // ESC d n: print the buffer, feed n lines
          if (!need(1, at, "ESC d")) break;
          const n = buf[i++];
          flushText(false);
          ops.push({ op: "feed", dots: n * st.spacing, lines: n });
          break;
        }
        case 0x4a: // ESC J n: print the buffer, feed n dots
          if (!need(1, at, "ESC J")) break;
          flushText(false);
          ops.push({ op: "feed", dots: buf[i++] });
          break;
        case 0x2a: { // ESC * m nL nH d...
          if (!need(3, at, "ESC *")) break;
          const m = buf[i++];
          const width = buf[i] | (buf[i + 1] << 8);
          i += 2;
          const rows = m === 32 || m === 33 ? 24 : 8;
          const perCol = rows / 8;
          const len = width * perCol;
          const have = Math.min(len, buf.length - i);
          const complete = have === len;
          if (!complete) warn(at, `ESC * ${m} image truncated: ${have} of ${len} bytes`);
          const bits = new Uint8Array(width * rows);
          for (let x = 0; x < width; x++) {
            for (let k = 0; k < perCol; k++) {
              const idx = x * perCol + k;
              if (idx >= have) continue;
              const byte = buf[i + idx];
              for (let bit = 0; bit < 8; bit++) if (byte & (0x80 >> bit)) bits[(k * 8 + bit) * width + x] = 1;
            }
          }
          i += have;
          if (m !== 33) warn(at, `ESC * mode ${m} (the app sends 33)`);
          if (pendingImage) flushText(false);
          pendingImage = { op: "image", cmd: "bitImage", width, height: rows, align: st.align, bits, complete };
          break;
        }
        case 0x74: // ESC t n (code page): no effect on ASCII
        case 0x4d: // ESC M n (font)
        case 0x2d: // ESC - n (underline)
        case 0x47: // ESC G n (double strike)
          if (!need(1, at, "ESC")) break;
          i++;
          warn(at, `ESC 0x${c.toString(16)} ignored (the app does not send it)`);
          break;
        default:
          warn(at, `unknown ESC 0x${c.toString(16)}`);
      }
      continue;
    }
    if (b === GS) {
      if (!need(1, at, "GS")) break;
      const c = buf[i++];
      switch (c) {
        case 0x21: { // GS ! n
          if (!need(1, at, "GS !")) break;
          const n = buf[i++];
          st = { ...st, w: (n >> 4) + 1, h: (n & 15) + 1 };
          break;
        }
        case 0x76: { // GS v 0 m xL xH yL yH d...
          if (!need(6, at, "GS v 0")) break;
          const sub = buf[i++];
          const m = buf[i++];
          const wb = buf[i] | (buf[i + 1] << 8);
          const height = buf[i + 2] | (buf[i + 3] << 8);
          i += 4;
          if (sub !== 0x30) warn(at, `GS v 0x${sub.toString(16)} (expected 0x30)`);
          if (m !== 0 && m !== 48) warn(at, `GS v 0 mode ${m} (scaled raster)`);
          const len = wb * height;
          const have = Math.min(len, buf.length - i);
          const complete = have === len;
          if (!complete) warn(at, `GS v 0 raster truncated: ${have} of ${len} bytes`);
          const width = wb * 8;
          const bits = new Uint8Array(width * height);
          for (let k = 0; k < have; k++) {
            const byte = buf[i + k];
            if (!byte) continue;
            const y = Math.floor(k / wb);
            const x0 = (k % wb) * 8;
            for (let bit = 0; bit < 8; bit++) if (byte & (0x80 >> bit)) bits[y * width + x0 + bit] = 1;
          }
          i += have;
          flushText(false);
          ops.push({ op: "image", cmd: "raster", width, height, align: st.align, bits, complete, advance: height });
          break;
        }
        case 0x56: { // GS V m [n]
          if (!need(1, at, "GS V")) break;
          const m = buf[i++];
          if (m === 65 || m === 66) {
            if (!need(1, at, "GS V")) break;
            i++;
          }
          flushText(false);
          if (text.length) warn(at, "text pending at cut");
          ops.push({ op: "cut", partial: m === 1 || m === 49 || m === 66 });
          break;
        }
        case 0x42: // GS B n (reverse)
        case 0x48: // GS H n (HRI)
          if (!need(1, at, "GS")) break;
          i++;
          warn(at, `GS 0x${c.toString(16)} ignored`);
          break;
        default:
          warn(at, `unknown GS 0x${c.toString(16)}`);
      }
      continue;
    }
    if (b === 0x10 && buf[i] === 0x04) { // DLE EOT n: status request
      i += 2;
      continue;
    }
    if (b < 0x20) {
      warn(at, `control byte 0x${b.toString(16)} ignored`);
      continue;
    }
    if (b >= 0x80) nonAscii++;
    if (!text.length) lineStyle = st;
    text.push(b >= 0x80 ? 0x3f : b);
  }
  if (pendingImage) flushText(false);
  if (text.length) {
    warn(buf.length, "text without a final LF (a printer would not print it yet)");
    flushText(false);
  }
  if (nonAscii) warnings.push(`${nonAscii} non-ASCII byte(s) shown as "?"`);
  return { ops, warnings, bytes: buf.length };
}

/** Splits ops into copies at each ESC @ (the app starts every copy with one). */
export function splitCopies(ops) {
  const copies = [];
  let cur = [];
  for (const o of ops) {
    if (o.op === "init") {
      if (cur.some((x) => x.op !== "init")) copies.push(cur);
      cur = [o];
    } else {
      cur.push(o);
    }
  }
  if (cur.some((x) => x.op !== "init")) copies.push(cur);
  return copies;
}

/** Visible columns of a text op (double width counts twice). */
export const columnsOf = (o) => o.text.replace(/\s+$/, "").length * o.w;

/**
 * Paper width in dots (384 = 58 mm, 576 = 80 mm) and characters per line.
 * Evidence, strongest first:
 *  1. an image exactly 384 or 576 dots wide (image-mode bills and test prints
 *     are padded to the full width; logos are not, but they can't be wider);
 *  2. the bill separator: a line of only "-" is exactly the configured
 *     characters per line (32 → 58 mm, 48 → 80 mm; up to 40 → 58 mm), or
 *     the width ruler's "Width test: N characters";
 *  3. the caller's hint (--paper / --width), so over-long lines on 58 mm
 *     paper are flagged rather than taken as 80 mm;
 *  4. any line longer than 32 columns → 80 mm, else 80 mm.
 */
export function inferPaper(ops, hintDots) {
  const imgs = ops.filter((o) => o.op === "image");
  const texts = ops.filter((o) => o.op === "text");
  const sep = texts.find((o) => /^-{20,}$/.test(o.text) && o.w === 1);
  const ruler = texts.map((o) => o.text.match(/^Width test: (\d+) characters$/)).find(Boolean);
  const cols = sep ? sep.text.length : ruler ? Number(ruler[1]) : null;
  const full = imgs.find((o) => o.width === 384 || o.width === 576);
  if (full) return { dots: full.width, cols: cols ?? (full.width === 384 ? 32 : 48), source: "full-width image" };
  const maxImg = imgs.reduce((a, o) => Math.max(a, o.width), 0);
  if (cols) {
    const dots = Math.max(cols <= 40 ? 384 : 576, maxImg > 384 ? 576 : 0);
    return { dots, cols, source: sep ? "separator line" : "width ruler" };
  }
  if (maxImg > 384) return { dots: 576, cols: 48, source: "image wider than 384" };
  if (hintDots === 384 || hintDots === 576) return { dots: hintDots, cols: hintDots === 384 ? 32 : 48, source: "hint" };
  const longest = texts.reduce((a, o) => Math.max(a, columnsOf(o)), 0);
  if (longest > 32) return { dots: 576, cols: 48, source: "line longer than 32" };
  return { dots: 576, cols: 48, source: "default (80 mm)" };
}
