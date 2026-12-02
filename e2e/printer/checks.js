// Automatic checks on one decoded copy (see escpos.js). Each check is
// { name, ok, detail }; ok === null means "not applicable / skipped".
// Details never contain line text from bills (customer data): only line
// numbers, widths and amounts.
import { columnsOf } from "./escpos.js";

export const HEADINGS = { BILL: "N", "TAX INVOICE": "R", "BILL OF SUPPLY": "C" };
export const COMPOSITION_LINE = "Composition taxable person, not eligible to collect tax on supplies";
const TEST_PRINTS = [
  [/^Width test: \d+ characters$/, "width ruler"],
  [/^Normal text$/, "text styles"],
  [/^Logo: /, "logo test"],
  [/^Cut test: /, "cut test"],
];

const paise = (s) => {
  const m = String(s ?? "").replace(/Rs\.|,/g, "").trim().match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) return null;
  const v = Number(m[2]) * 100 + Number((m[3] ?? "0").padEnd(2, "0"));
  return m[1] ? -v : v;
};
const rs = (p) => (p / 100).toFixed(2);

/** Same column widths as ezbiz/lib/printing/text_layout.dart itemWidths(). */
export function itemWidths(w) {
  const [rate, disc, amount] = w >= 40 ? [10, 6, 11] : w >= 32 ? [9, 5, 10] : [8, 4, 9];
  return [w - rate - disc - amount, rate, disc, amount];
}

const NUM = /^\s*-?\d+\.\d\d$/;

/** Label/value lines ("TOTAL      Rs.253.72"): first match per label. */
function keyValues(lines) {
  const kv = {};
  lines.forEach((l, idx) => {
    const m = l.match(/^(TOTAL|Taxable value|CGST|SGST|IGST|Received|Old balance|This bill|New balance|Bill No:|Paid by)\s+(\S.*)$/);
    if (m && !(m[1] in kv)) kv[m[1]] = { value: m[2].trim(), line: idx };
  });
  return kv;
}

export function analyzeCopy(ops, paper) {
  const checks = [];
  const add = (name, ok, detail = "") => checks.push({ name, ok, detail });
  const texts = ops.filter((o) => o.op === "text");
  const lines = texts.map((o) => o.text.replace(/\s+$/, ""));
  const images = ops.filter((o) => o.op === "image");
  const imageHeight = images.reduce((a, o) => a + o.height, 0);
  const paperCols = paper.dots === 384 ? 32 : 48;

  // Kind of job.
  const isBillText = lines.some((l) => /^Bill No:/.test(l));
  const fullImages = images.filter((o) => o.width === paper.dots);
  const imageMode = !isBillText && fullImages.length > 0 && lines.filter((l) => l).length === 0;
  const test = TEST_PRINTS.find(([re]) => lines.some((l) => re.test(l)));
  const kind = isBillText ? "bill" : test ? test[1] : imageMode ? "image" : "other";

  // 1. Width: no line wider than the configured characters, and those no
  //    wider than the paper (32 / 48 columns).
  const wide = texts
    .map((o, idx) => ({ idx, cols: columnsOf(o) }))
    .filter((x) => x.cols > paper.cols || x.cols > paperCols);
  add(
    "line width",
    wide.length === 0 && paper.cols <= paperCols,
    wide.length
      ? `${wide.length} line(s) wider than ${Math.min(paper.cols, paperCols)} columns: ${wide.slice(0, 5).map((x) => `#${x.idx + 1} (${x.cols})`).join(", ")}`
      : paper.cols > paperCols
        ? `configured ${paper.cols} characters per line on ${paperCols}-column paper`
        : `max ${texts.reduce((a, o) => Math.max(a, columnsOf(o)), 0)} of ${Math.min(paper.cols, paperCols)} columns`
  );

  // 2. Cut.
  const cuts = ops.filter((o) => o.op === "cut");
  const last = [...ops].reverse().find((o) => o.op !== "init");
  add("cut", cuts.length > 0 && last?.op === "cut", cuts.length ? `${cuts[0].partial ? "partial" : "full"} cut${last?.op === "cut" ? " at the end" : ", but not at the end"}` : "no cut command");

  // 3. Images complete and not wider than the paper.
  if (images.length) {
    const broken = images.filter((o) => !o.complete);
    const tooWide = images.filter((o) => o.width > paper.dots);
    add(
      "images complete",
      broken.length === 0 && tooWide.length === 0,
      `${images.length} image command(s) (${[...new Set(images.map((o) => o.cmd))].join(", ")}), ${imageHeight} rows` +
        (broken.length ? `; ${broken.length} truncated` : "") +
        (tooWide.length ? `; ${tooWide.length} wider than ${paper.dots} dots` : "")
    );
  }

  const bill = {};
  if (imageMode) add("bill text checks", null, "image mode: text checks skipped (see the PNG)");
  if (isBillText) checkBill(texts, lines, paper, add, bill);

  const failed = checks.filter((c) => c.ok === false).length;
  return { kind, verdict: failed ? "FAIL" : "PASS", checks, bill, lines };
}

function checkBill(texts, lines, paper, add, bill) {
  // Heading: the double-size bold centred title.
  const heads = texts
    .map((o, idx) => ({ o, idx }))
    .filter(({ o }) => o.w === 2 && o.h === 2 && o.bold && o.align === 1 && o.text.trim() in HEADINGS);
  const head = heads[0];
  const type = head ? HEADINGS[head.o.text.trim()] : null;
  bill.heading = head?.o.text.trim() ?? null;
  bill.type = type;
  add("heading", heads.length === 1, heads.length === 1 ? bill.heading : `${heads.length} title lines found`);
  if (!head) return;

  // Lines between the title and the next separator.
  const sepAfter = (from) => {
    const i = lines.findIndex((l, k) => k > from && /^-+$/.test(l));
    return i < 0 ? lines.length : i;
  };
  const underTitle = lines.slice(head.idx + 1, sepAfter(head.idx)).map((l) => l.trim()).join(" ");
  const hasTax = lines.some((l) => /^(CGST|SGST|IGST)\s/.test(l) || l === "Tax summary");
  const hasGstin = lines.some((l) => /^GSTIN: /.test(l.trim()));
  if (type === "C") {
    add("composition line", underTitle === COMPOSITION_LINE, underTitle === COMPOSITION_LINE ? "directly under the title" : "missing or different under the title");
    add("no tax on bill of supply", !hasTax, hasTax ? "CGST/SGST/IGST or a tax summary printed" : "");
  } else {
    add("nothing under the title", underTitle === "", underTitle ? "unexpected text under the title" : "");
  }
  if (type === "N") {
    add("no GSTIN or tax on BILL", !hasTax && !hasGstin, hasTax || hasGstin ? "GSTIN or tax lines printed" : "");
  }

  const kv = keyValues(lines);
  bill.billNo = kv["Bill No:"]?.value ?? null;
  const total = paise(kv.TOTAL?.value);
  bill.total = total == null ? null : rs(total);
  add("total printed", total != null, total != null ? `TOTAL ${rs(total)}` : "no TOTAL line");

  // Item rows: right-aligned rate and amount columns (itemWidths).
  const header = lines.findIndex((l) => /^Qty\s+Rate\s+Disc\s+Amount$/.test(l));
  const [qw, rw, dw, aw] = itemWidths(paper.cols);
  const amounts = [];
  if (header >= 0) {
    const end = sepAfter(header);
    for (let k = header + 1; k < end; k++) {
      const l = lines[k].padEnd(paper.cols);
      if (l.length !== paper.cols) continue;
      const rate = l.slice(qw, qw + rw);
      const amount = l.slice(qw + rw + dw, qw + rw + dw + aw);
      if (NUM.test(rate) && NUM.test(amount)) amounts.push(paise(amount));
      else {
        const m = lines[k].match(/^Amount\s+(-?\d+\.\d\d)$/); // long-number fallback layout
        if (m) amounts.push(paise(m[1]));
      }
    }
  }
  bill.items = amounts.length;
  const itemSum = amounts.reduce((a, b) => a + b, 0);
  add("item rows", amounts.length > 0, `${amounts.length} item row(s)`);

  const taxable = paise(kv["Taxable value"]?.value);
  if (type === "R") {
    const cgst = paise(kv.CGST?.value);
    const sgst = paise(kv.SGST?.value);
    const igst = paise(kv.IGST?.value);
    const taxTotal = igst != null ? igst : (cgst ?? 0) + (sgst ?? 0);
    add("GSTIN on tax invoice", hasGstin, hasGstin ? "" : "no GSTIN line");
    add("R taxes printed", taxable != null && (igst != null || (cgst != null && sgst != null)), igst != null ? "IGST" : cgst != null ? "CGST + SGST" : "no tax lines");
    add("items = taxable value", taxable != null && itemSum === taxable, `items ${rs(itemSum)}, taxable ${taxable == null ? "?" : rs(taxable)}`);
    add("taxable + tax = total", total != null && taxable != null && taxable + taxTotal === total, `${taxable == null ? "?" : rs(taxable)} + ${rs(taxTotal)} vs ${total == null ? "?" : rs(total)}`);
    // Tax summary table.
    const ts = lines.indexOf("Tax summary");
    if (ts < 0) {
      add("tax summary", false, "no Tax summary section");
    } else {
      const rows = [];
      for (let k = ts + 2; k < lines.length; k++) {
        const parts = lines[k].trim().split(/\s+/);
        if (!/^\d+(\.\d+)?%$/.test(parts[0] ?? "")) break;
        rows.push(parts.slice(1).map(paise));
      }
      const sum = (i) => rows.reduce((a, r) => a + (r[i] ?? 0), 0);
      const okRows = rows.length > 0 && sum(0) === taxable && (igst != null ? sum(1) === igst : sum(1) === cgst && sum(2) === sgst);
      add("tax summary", okRows, `${rows.length} rate row(s); taxable ${rs(sum(0))}${igst != null ? `, IGST ${rs(sum(1))}` : `, CGST ${rs(sum(1))}, SGST ${rs(sum(2))}`}`);
    }
  } else if (amounts.length) {
    add("items = total", total != null && itemSum === total, `items ${rs(itemSum)} vs TOTAL ${total == null ? "?" : rs(total)}`);
  }

  // Balance: old + this bill − received = new.
  const oldBal = paise(kv["Old balance"]?.value);
  const thisBill = paise(kv["This bill"]?.value);
  const received = paise(kv.Received?.value);
  const newBal = paise(kv["New balance"]?.value);
  if ([oldBal, thisBill, received, newBal].every((v) => v != null)) {
    add("balance", thisBill === total && oldBal + thisBill - received === newBal, `${rs(oldBal)} + ${rs(thisBill)} - ${rs(received)} = ${rs(newBal)}`);
  } else {
    add("balance", false, "balance lines missing");
  }
  bill.received = received == null ? null : rs(received);
}

/**
 * Compares a text-mode bill with the saved bill (read-only): total and type.
 * db: a connected mongodb Db; comp: the test company.
 */
export async function compareWithDb(result, db, comp) {
  if (!result.bill?.billNo) return null;
  const doc = await db.collection("billtrxmast").findOne({ comp_code: comp, bill_no: result.bill.billNo }, { projection: { trx_total: 1, gst_type: 1, total_paise: 1 } });
  const check = { name: "matches the saved bill", ok: false, detail: "" };
  if (!doc) {
    // Settings' "Sample bill" prints fixed numbers (e.g. 7/26-27) that are
    // not in the company's series: nothing to compare. A number in the
    // company's series that is missing is a failure.
    const company = await db.collection("compmasts").findOne({ comp_code: comp }, { projection: { prefix: 1 } });
    const prefix = company?.prefix || "";
    if (!prefix || !result.bill.billNo.startsWith(prefix)) {
      check.ok = null;
      check.detail = `sample bill ${result.bill.billNo}: not in ${comp}'s series (${prefix || "no prefix"}), not compared`;
      result.checks.push(check);
      return check;
    }
    check.detail = `no bill ${result.bill.billNo} in ${comp}`;
  } else {
    const savedTotal = doc.total_paise != null ? rs(doc.total_paise) : Number(doc.trx_total).toFixed(2);
    const typeOk = !result.bill.type || doc.gst_type === result.bill.type;
    check.ok = savedTotal === result.bill.total && typeOk;
    check.detail = `saved ${savedTotal} (${doc.gst_type}), printed ${result.bill.total} (${result.bill.type})`;
  }
  result.checks.push(check);
  if (check.ok === false) result.verdict = "FAIL";
  return check;
}
