// Minimal text extraction for the PDFs Chrome (Skia) writes: FlateDecode
// streams, Type0 fonts with ToUnicode CMaps, Tj/TJ text operators. Enough to
// check that a bill PDF contains its number and amounts; not a general parser.
import zlib from "node:zlib";

function objects(src) {
  const out = new Map();
  const re = /(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g;
  let m;
  while ((m = re.exec(src))) out.set(Number(m[1]), m[2]);
  // Objects packed in object streams.
  for (const body of [...out.values()]) {
    if (!/\/Type\s*\/ObjStm/.test(body)) continue;
    const data = streamData(body);
    if (!data) continue;
    const n = Number(/\/N\s+(\d+)/.exec(body)?.[1] || 0);
    const first = Number(/\/First\s+(\d+)/.exec(body)?.[1] || 0);
    const head = data.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i < n; i++) {
      const start = first + head[2 * i + 1];
      const end = i + 1 < n ? first + head[2 * i + 3] : data.length;
      out.set(head[2 * i], data.slice(start, end));
    }
  }
  return out;
}

function streamData(body) {
  const i = body.indexOf("stream");
  if (i < 0) return null;
  let start = i + 6;
  if (body[start] === "\r") start++;
  if (body[start] === "\n") start++;
  const end = body.lastIndexOf("endstream");
  const raw = Buffer.from(body.slice(start, end), "latin1");
  if (!/\/FlateDecode/.test(body.slice(0, i))) return raw.toString("latin1");
  try {
    return zlib.inflateSync(raw).toString("latin1");
  } catch {
    try {
      return zlib.inflateSync(raw.subarray(0, raw.length - 1)).toString("latin1");
    } catch {
      return null;
    }
  }
}

const hexToStr = (hex) => {
  let s = "";
  for (let i = 0; i + 3 < hex.length + 1; i += 4) s += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  return s;
};

function parseCMap(text) {
  const map = new Map();
  let width = 2;
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      width = m[1].length / 2;
      map.set(parseInt(m[1], 16), hexToStr(m[2]));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g)) {
      width = m[1].length / 2;
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      if (m[3].startsWith("[")) {
        const list = [...m[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => hexToStr(x[1]));
        for (let c = lo; c <= hi; c++) map.set(c, list[c - lo] ?? "");
      } else {
        const base = m[3].slice(1, -1);
        const last = parseInt(base.slice(-4), 16);
        for (let c = lo; c <= hi; c++) map.set(c, hexToStr(base.slice(0, -4)) + String.fromCharCode(last + (c - lo)));
      }
    }
  }
  return { map, width };
}

/** Returns the PDF's text (lines joined with \n). */
export function pdfText(buffer) {
  const src = Buffer.from(buffer).toString("latin1");
  const objs = objects(src);
  // Font object id → CMap.
  const fontCMap = new Map();
  for (const [id, body] of objs) {
    const tu = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(body);
    if (tu && objs.has(Number(tu[1]))) {
      const data = streamData(objs.get(Number(tu[1])));
      if (data) fontCMap.set(id, parseCMap(data));
    }
  }
  // Resource name (/F4) → font object id, from every /Font << … >> dictionary.
  const nameToFont = new Map();
  for (const body of objs.values()) {
    for (const fd of body.matchAll(/\/Font\s*<<([\s\S]*?)>>/g)) {
      for (const m of fd[1].matchAll(/\/([\w.+-]+)\s+(\d+)\s+0\s+R/g)) nameToFont.set(m[1], Number(m[2]));
    }
  }

  const lines = [];
  for (const body of objs.values()) {
    if (!body.includes("stream")) continue;
    const data = streamData(body);
    if (!data || !/\bBT\b/.test(data)) continue;
    let cmap = null;
    let cur = "";
    const flush = () => {
      if (cur.trim()) lines.push(cur.trim());
      cur = "";
    };
    const decode = (bytes) => {
      if (!cmap) return bytes.replace(/[^\x20-\x7e]/g, "");
      let s = "";
      for (let i = 0; i < bytes.length; i += cmap.width) {
        let code = 0;
        for (let k = 0; k < cmap.width; k++) code = (code << 8) | (bytes.charCodeAt(i + k) || 0);
        s += cmap.map.get(code) ?? "";
      }
      return s;
    };
    const tokenRe = /\/([\w.+-]+)\s+[\d.]+\s+Tf|<([0-9a-fA-F\s]*)>|\(((?:\\.|[^\\)])*)\)|(-?\d*\.?\d+)|\b(Td|TD|T\*|Tm|ET|BT|TJ|Tj|')\b|\[|\]/g;
    let m;
    let lastNum = 0;
    while ((m = tokenRe.exec(data))) {
      if (m[1]) {
        const fid = nameToFont.get(m[1]);
        cmap = fid !== undefined ? fontCMap.get(fid) || null : null;
      } else if (m[2] !== undefined) {
        const hex = m[2].replace(/\s+/g, "");
        let bytes = "";
        for (let i = 0; i < hex.length; i += 2) bytes += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
        cur += decode(bytes);
      } else if (m[3] !== undefined) {
        const lit = m[3].replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e) =>
          /^[0-7]+$/.test(e) ? String.fromCharCode(parseInt(e, 8)) : { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }[e] ?? e
        );
        cur += decode(lit);
      } else if (m[4] !== undefined) {
        lastNum = Number(m[4]);
        // Large negative kerning inside TJ is a word gap.
        if (lastNum < -200 && !cur.endsWith(" ")) cur += " ";
      } else if (m[5]) {
        if (m[5] === "Td" || m[5] === "TD" || m[5] === "T*" || m[5] === "Tm" || m[5] === "ET") flush();
      }
    }
    flush();
  }
  return lines.join("\n");
}
