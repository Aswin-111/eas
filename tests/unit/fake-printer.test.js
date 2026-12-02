// The e2e fake printer (e2e/printer/): ESC/POS decoder, paper inference,
// receipt checks, PNG rendering and the TCP server (on a free port).
import { spawn } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import net from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { describe, it, expect } from "vitest";
import { analyzeCopy, compareWithDb, itemWidths, COMPOSITION_LINE } from "../../e2e/printer/checks.js";
import { decode, inferPaper, splitCopies } from "../../e2e/printer/escpos.js";
import { processJob } from "../../e2e/printer/job.js";
import { render } from "../../e2e/printer/render.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => new Uint8Array(readFileSync(path.join(here, "../fixtures/escpos", name)));

// A tiny mirror of ezbiz/lib/printing/escpos.dart.
class Pos {
  constructor() {
    this.b = [];
  }
  raw(...a) {
    this.b.push(...a.flat());
    return this;
  }
  init() { return this.raw(0x1b, 0x40); }
  align(n) { return this.raw(0x1b, 0x61, n); }
  bold(on) { return this.raw(0x1b, 0x45, on ? 1 : 0); }
  big(on) { return this.raw(0x1d, 0x21, on ? 0x11 : 0); }
  line(s) { return this.raw([...Buffer.from(s, "latin1")], 0x0a); }
  feed(n) { return this.raw(0x1b, 0x64, n); }
  cut(partial = true) { return this.raw(0x1d, 0x56, partial ? 0x42 : 0x41, 0); }
  raster(widthDots, height, fill = 0xff) {
    const wb = widthDots / 8;
    for (let top = 0; top < height; top += 255) {
      const h = Math.min(255, height - top);
      this.raw(0x1d, 0x76, 0x30, 0, wb & 0xff, wb >> 8, h & 0xff, h >> 8, new Array(wb * h).fill(fill));
    }
    return this;
  }
  bitImage(width, stripes) {
    this.raw(0x1b, 0x33, 24);
    for (let s = 0; s < stripes; s++) this.raw(0x1b, 0x2a, 33, width & 0xff, width >> 8, new Array(width * 3).fill(0xaa), 0x0a);
    return this.raw(0x1b, 0x32);
  }
  get bytes() { return new Uint8Array(this.b); }
}

const kv = (a, b, w) => a + " ".repeat(w - a.length - b.length) + b;
const cols = (cells, widths) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("");

/** A text-mode bill laid out like text_layout.dart (w columns). */
function textBill({ w = 32, type = "N", composition = true, total = "253.72", wideLine = false, cut = true } = {}) {
  const iw = itemWidths(w);
  const title = { N: "BILL", R: "TAX INVOICE", C: "BILL OF SUPPLY" }[type];
  const p = new Pos().init();
  p.align(1).bold(true).big(true).line("SHOP").big(false).bold(false).align(0);
  if (type !== "N") p.align(1).line("GSTIN: 27AAPFU0939F1ZV").align(0);
  p.line("-".repeat(w));
  p.align(1).bold(true).big(true).line(title).big(false).bold(false).align(0);
  if (type === "C" && composition) {
    p.align(1).line("Composition taxable person, not").align(0);
    p.align(1).line("eligible to collect tax on").align(0);
    p.align(1).line("supplies").align(0);
  }
  p.line("-".repeat(w));
  p.bold(true).line(kv("Bill No:", "TEST-001/26-27", w)).bold(false);
  p.line("-".repeat(w));
  p.bold(true).line(cols(["Qty", "Rate", "Disc", "Amount"], iw)).bold(false);
  if (type === "R") {
    p.line("Item A (HSN 3305)").line(cols(["2", "100.00", "", "200.00"], iw));
    p.line("Item B").line(cols(["1.5", "12.50", "10%", "16.88"], iw));
  } else {
    p.line("Item A").line(cols(["2", "118.00", "", "236.00"], iw));
    p.line("Item B").line(cols(["1.5", "13.13", "10%", "17.72"], iw));
  }
  if (wideLine) p.line("x".repeat(w + 1));
  p.line("-".repeat(w));
  if (type === "R") {
    p.line(kv("Taxable value", "216.88", w)).line(kv("CGST", "18.42", w)).line(kv("SGST", "18.42", w));
  }
  p.bold(true).line(kv("TOTAL", `Rs.${total}`, w)).bold(false);
  if (type === "R") {
    p.line("-".repeat(w)).bold(true).line("Tax summary").bold(false);
    p.bold(true).line(cols(["Rate", "Taxable", "CGST", "SGST"], [4, w - 22, 9, 9])).bold(false);
    p.line(cols(["5%", "16.88", "0.42", "0.42"], [4, w - 22, 9, 9]));
    p.line(cols(["18%", "200.00", "18.00", "18.00"], [4, w - 22, 9, 9]));
  }
  p.line("Rupees Two Hundred Fifty Three");
  p.line("-".repeat(w));
  for (const [a, b] of [["Paid by", "UPI"], ["Received", "100.00"], ["Old balance", "500.00"], ["This bill", "253.72"], ["Received", "100.00"]]) p.line(kv(a, b, w));
  p.bold(true).line(kv("New balance", "653.72", w)).bold(false);
  p.feed(4);
  if (cut) p.cut();
  return p.bytes;
}

const analyze = (bytes, hint) => {
  const { ops } = decode(bytes);
  const paper = inferPaper(ops, hint);
  return { paper, results: splitCopies(ops).map((c) => analyzeCopy(c, paper)) };
};
const failed = (r) => r.checks.filter((c) => c.ok === false).map((c) => c.name);

describe("decoder", () => {
  it("text, alignment, bold, double size, feeds and cut", () => {
    const p = new Pos().init().align(1).bold(true).big(true).line("BILL").big(false).bold(false).align(2).line("R").feed(3).cut(false);
    const { ops, warnings } = decode(p.bytes);
    expect(warnings).toEqual([]);
    expect(ops.map((o) => o.op)).toEqual(["init", "text", "text", "feed", "cut"]);
    expect(ops[1]).toMatchObject({ text: "BILL", align: 1, bold: true, w: 2, h: 2 });
    expect(ops[2]).toMatchObject({ text: "R", align: 2, bold: false, w: 1, h: 1 });
    expect(ops[3]).toMatchObject({ dots: 90, lines: 3 });
    expect(ops[4]).toEqual({ op: "cut", partial: false });
  });

  it("GS v 0 raster in ≤255-row bands; a truncated band is reported, not thrown", () => {
    const bytes = new Pos().init().raster(384, 300).cut().bytes;
    const imgs = decode(bytes).ops.filter((o) => o.op === "image");
    expect(imgs.map((o) => [o.width, o.height, o.complete])).toEqual([[384, 255, true], [384, 45, true]]);
    expect(imgs[0].bits.every((b) => b === 1)).toBe(true);
    const cutShort = bytes.slice(0, bytes.length - 100);
    const d = decode(cutShort);
    expect(d.ops.filter((o) => o.op === "image").at(-1).complete).toBe(false);
    expect(d.warnings.join(" ")).toMatch(/truncated/);
  });

  it("ESC * 33 stripes are 24 dots high and advance exactly 24 dots", () => {
    const { ops } = decode(new Pos().init().align(1).bitImage(200, 3).cut().bytes);
    const imgs = ops.filter((o) => o.op === "image");
    expect(imgs).toHaveLength(3);
    expect(imgs[0]).toMatchObject({ cmd: "bitImage", width: 200, height: 24, advance: 24, align: 1, complete: true });
    // 0xAA = dots 0, 2, 4, 6 of each byte.
    expect([0, 1, 2, 3].map((y) => imgs[0].bits[y * 200])).toEqual([1, 0, 1, 0]);
  });

  it("unknown commands and non-ASCII become warnings", () => {
    const d = decode(new Uint8Array([0x1b, 0x40, 0x1b, 0x7e, 0x41, 0xe9, 0x0a]));
    expect(d.ops.find((o) => o.op === "text").text).toBe("A?");
    expect(d.warnings.join(" ")).toMatch(/unknown ESC 0x7e.*non-ASCII/);
  });

  it("splits copies at ESC @", () => {
    const one = textBill();
    expect(splitCopies(decode(new Uint8Array([...one, ...one])).ops)).toHaveLength(2);
  });
});

describe("paper width", () => {
  it("full-width image, separator, width ruler, hint, long line, default", () => {
    const ops = (b) => decode(b).ops;
    expect(inferPaper(ops(new Pos().init().raster(576, 10).bytes))).toMatchObject({ dots: 576, cols: 48 });
    expect(inferPaper(ops(textBill({ w: 32 })))).toMatchObject({ dots: 384, cols: 32, source: "separator line" });
    expect(inferPaper(ops(textBill({ w: 48 })))).toMatchObject({ dots: 576, cols: 48 });
    expect(inferPaper(ops(new Pos().init().line("Width test: 32 characters").bytes))).toMatchObject({ dots: 384, cols: 32 });
    expect(inferPaper(ops(new Pos().init().line("x".repeat(40)).bytes), 384)).toMatchObject({ dots: 384, source: "hint" });
    expect(inferPaper(ops(new Pos().init().line("x".repeat(40)).bytes))).toMatchObject({ dots: 576 });
    expect(inferPaper(ops(new Pos().init().line("short").bytes))).toMatchObject({ dots: 576, source: "default (80 mm)" });
  });
});

describe("checks", () => {
  it("N, R and C text bills pass on 58 and 80 mm", () => {
    for (const w of [32, 48]) {
      for (const type of ["N", "R", "C"]) {
        const { results } = analyze(textBill({ w, type }));
        expect(failed(results[0]), `${type} ${w}`).toEqual([]);
        expect(results[0].bill).toMatchObject({ type, billNo: "TEST-001/26-27", total: "253.72", items: 2 });
      }
    }
  });

  it("flags a wide line, a missing cut, a missing composition line and wrong totals", () => {
    expect(failed(analyze(textBill({ wideLine: true })).results[0])).toEqual(["line width"]);
    expect(failed(analyze(textBill({ cut: false })).results[0])).toEqual(["cut"]);
    expect(failed(analyze(textBill({ type: "C", composition: false })).results[0])).toEqual(["composition line"]);
    expect(failed(analyze(textBill({ total: "253.70" })).results[0])).toEqual(["items = total", "balance"]);
    expect(failed(analyze(textBill({ type: "R", total: "253.73" })).results[0])).toEqual(["taxable + tax = total", "balance"]);
    // A double-size line counts twice.
    const big = new Pos().init().big(true).line("x".repeat(17)).big(false).cut().bytes;
    expect(failed(analyze(big, 384).results[0])).toEqual(["line width"]);
  });

  it("composition text matches the app constant", () => {
    expect(COMPOSITION_LINE).toBe("Composition taxable person, not eligible to collect tax on supplies");
  });
});

describe("real app output (ezbiz renderBillBytes)", () => {
  it("R bill with IGST, 58 mm, two copies over one connection", async () => {
    const job = await processJob(fixture("app-R-igst-58-2copies.bin"));
    expect(job).toMatchObject({ verdict: "PASS", copies: 2, kind: "bill", paper: { dots: 384, cols: 32 } });
    expect(job.results[0].bill).toMatchObject({ heading: "TAX INVOICE", type: "R", total: "253.72" });
    expect(job.results[0].checks.find((c) => c.name === "R taxes printed").detail).toBe("IGST");
  });

  it("C bill in text mode with a raster logo", async () => {
    const job = await processJob(fixture("app-C-58-text-logo.bin"));
    expect(job).toMatchObject({ verdict: "PASS", kind: "bill", paper: { dots: 384 } });
    expect(job.results[0].checks.find((c) => c.name === "composition line").ok).toBe(true);
  });

  it("image mode with ESC * stripes: text checks skipped, image complete", async () => {
    const job = await processJob(fixture("app-image-bitimage-58.bin"));
    expect(job).toMatchObject({ verdict: "PASS", kind: "image", paper: { dots: 384 } });
    expect(job.results[0].checks.find((c) => c.name === "bill text checks")).toMatchObject({ ok: null });
  });
});

describe("render", () => {
  it("PNG exactly as wide as the paper's dots", () => {
    for (const w of [32, 48]) {
      const { ops } = decode(textBill({ w }));
      const { png, height } = render(ops, inferPaper(ops));
      expect([...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
      expect(png.readUInt32BE(16)).toBe(w === 32 ? 384 : 576);
      expect(png.readUInt32BE(20)).toBe(height);
      expect(height).toBeGreaterThan(500);
    }
  });
});

describe("server", () => {
  it("saves each connection as a job (chunked writes), decodes it, stops on the STOP file", async () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "fakeprn-"));
    const proc = spawn(process.execPath, [path.join(here, "../../e2e/printer/server.js"), "--port", "0", "--out", out], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      const port = await new Promise((resolve, reject) => {
        let buf = "";
        proc.stdout.on("data", (d) => {
          buf += d;
          const m = buf.match(/listening on 127\.0\.0\.1:(\d+)/);
          if (m) resolve(Number(m[1]));
        });
        proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
      });
      const bytes = textBill({ w: 32, type: "C" });
      await new Promise((resolve, reject) => {
        const s = net.connect(port, "127.0.0.1", async () => {
          for (let i = 0; i < bytes.length; i += 64) {
            s.write(bytes.subarray(i, i + 64));
            await new Promise((r) => setTimeout(r, 2));
          }
          s.end();
        });
        s.on("close", resolve);
        s.on("error", reject);
      });
      const report = path.join(out, "job-001.json");
      for (let i = 0; i < 100 && !existsSync(report); i++) await new Promise((r) => setTimeout(r, 50));
      expect(readFileSync(path.join(out, "job-001.bin"))).toEqual(Buffer.from(bytes));
      expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({ verdict: "PASS", kind: "bill", paper: { mm: 58 } });
      expect(existsSync(path.join(out, "job-001.png"))).toBe(true);
      const exited = new Promise((r) => proc.on("exit", r));
      writeFileSync(path.join(out, "STOP"), "");
      await exited;
      expect(JSON.parse(readFileSync(path.join(out, "summary.json"), "utf8")).jobs).toMatchObject([{ job: "job-001", verdict: "PASS", heading: "BILL OF SUPPLY" }]);
    } finally {
      proc.kill();
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("fake printer: comparison with the saved bill", () => {
  const fakeDb = (bills, prefix = "TEST-") => ({
    collection: (name) => ({
      findOne: async (q) => (name === "compmasts" ? { prefix } : bills.find((b) => b.bill_no === q.bill_no) || null),
    }),
  });
  const result = (billNo, total = "200.01", type = "N") => ({ verdict: "PASS", checks: [], bill: { billNo, total, type } });

  it("compares a bill of the company's series; a missing or different one fails", async () => {
    const saved = [{ bill_no: "TEST-001/26-27", trx_total: 200.01, gst_type: "N" }];
    const ok = result("TEST-001/26-27");
    expect((await compareWithDb(ok, fakeDb(saved), "TEST01")).ok).toBe(true);
    const wrong = result("TEST-001/26-27", "200.02");
    expect((await compareWithDb(wrong, fakeDb(saved), "TEST01")).ok).toBe(false);
    expect(wrong.verdict).toBe("FAIL");
    const missing = result("TEST-009/26-27");
    expect((await compareWithDb(missing, fakeDb(saved), "TEST01")).ok).toBe(false);
  });

  it("a Settings sample bill (number outside the series) is not compared and does not fail", async () => {
    const sample = result("7/26-27");
    const c = await compareWithDb(sample, fakeDb([]), "TEST01");
    expect(c.ok).toBeNull();
    expect(sample.verdict).toBe("PASS");
  });
});
