// One job (one TCP connection = all copies of one print) → decoded ops,
// paper width, per-copy checks, a PNG at the real dot width, and a JSON
// report next to the .bin.
import { writeFileSync } from "fs";
import { analyzeCopy, compareWithDb } from "./checks.js";
import { decode, inferPaper, splitCopies } from "./escpos.js";
import { render } from "./render.js";

/**
 * @param {Uint8Array} bytes
 * @param {{ hintDots?: number, db?: import("mongodb").Db, comp?: string }} opts
 */
export async function processJob(bytes, opts = {}) {
  const { ops, warnings } = decode(bytes);
  const paper = inferPaper(ops, opts.hintDots);
  const copies = splitCopies(ops).map((c) => analyzeCopy(c, paper));
  if (opts.db) {
    for (const c of copies) await compareWithDb(c, opts.db, opts.comp || "TEST01").catch((e) => c.checks.push({ name: "matches the saved bill", ok: null, detail: `db: ${e.message}` }));
  }
  if (!copies.length) copies.push({ kind: "empty", verdict: "FAIL", checks: [{ name: "content", ok: false, detail: "nothing printable" }], bill: {}, lines: [] });
  const verdict = copies.every((c) => c.verdict === "PASS") ? "PASS" : "FAIL";
  const { png, height } = render(ops, paper);
  return {
    bytes: bytes.length,
    paper: { dots: paper.dots, mm: paper.dots === 384 ? 58 : 80, cols: paper.cols, source: paper.source },
    copies: copies.length,
    kind: copies[0].kind,
    verdict,
    warnings,
    results: copies,
    png,
    pngHeight: height,
  };
}

/** Writes <base>.png and <base>.json; returns a one-line summary (no bill text). */
export function writeJob(base, job) {
  writeFileSync(`${base}.png`, job.png);
  const { png, ...report } = job;
  writeFileSync(`${base}.json`, JSON.stringify(report, null, 2) + "\n");
  const failed = job.results.flatMap((r) => r.checks.filter((c) => c.ok === false).map((c) => c.name));
  const bill = job.results[0]?.bill || {};
  return [
    `${job.verdict}`,
    `${job.bytes} bytes`,
    `${job.paper.mm} mm (${job.paper.dots} dots, ${job.paper.cols} cols; ${job.paper.source})`,
    `${job.kind}${bill.heading ? ` ${bill.heading}` : ""}${bill.billNo ? ` ${bill.billNo}` : ""}`,
    `${job.copies} cop${job.copies === 1 ? "y" : "ies"}`,
    failed.length ? `failed: ${[...new Set(failed)].join(", ")}` : null,
    job.warnings.length ? `${job.warnings.length} warning(s)` : null,
  ]
    .filter(Boolean)
    .join(" | ");
}
