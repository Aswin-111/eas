// Bill layer without Chrome: HTML builder, PDFKit fallback, and the
// Chrome-failure -> PDFKit fallback path of generateBillPdf.
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { useTestDb } from "../helpers/db.js";
import { seedCompany } from "../helpers/seed.js";
import { computeOrder } from "../../utils/money.js";
import { generateHTMLBill, generatePdfKitBill, generateBillPdf } from "../../controllers/cust.controller.js";

useTestDb();

// Format integer paise as "R.PP" without float maths (independent of the code under test).
const rupees = (paise) => `${Math.trunc(paise / 100)}.${String(Math.abs(paise) % 100).padStart(2, "0")}`;

// PDFKit writes standard-font text as hex strings inside TJ operators.
const pdfHex = (s) => Buffer.from(s, "latin1").toString("hex");

const RAW_LINES = [
  { item_name: "അരി 1kg", qty: 3, rate: 33.33, tax: 5, disc: 2.5, free: 2, mrp: 40 },
  { item_name: "Sugar <b>bold</b> & 'sweet'", qty: 7, rate: 19.99, tax: 18, disc: 0, free: 0, mrp: 25 },
  { item_name: "Oil 1L", qty: 1, rate: 145.5, tax: 12, disc: 10, free: 0, mrp: 160 },
];

function buildOrder(lines = RAW_LINES, extra = {}) {
  const order = computeOrder(lines.map(({ qty, rate, tax, disc, free }) => ({ qty, rate, tax, disc, free })));
  const trxItems = lines.map((l, i) => ({
    item_name: l.item_name,
    item_qty: l.qty,
    item_free: l.free,
    item_mrp: l.mrp,
    item_price: l.rate,
    item_tax: l.tax,
    item_disc: l.disc,
    trx_total: order.lines[i].total,
  }));
  const ordMast = {
    ord_date: "23/11/2026",
    ord_time: "10:15",
    act_code: "1001",
    act_name: "രാജു's Store",
    act_phone: "9999999999",
    trx_total: order.trx_total,
    trx_netamount: order.trx_total,
    ...extra,
  };
  return { order, trxItems, ordMast };
}

describe("generateHTMLBill", () => {
  it("shows every line amount and the order total exactly as utils/money.js computes them", async () => {
    await seedCompany("C001");
    const { order, trxItems, ordMast } = buildOrder();
    const html = await generateHTMLBill("C001", 42, ordMast, trxItems);

    // Rows are in item order; each row's last numeric cell is the line subtotal.
    const rows = [...html.matchAll(/<tr>\s*<td>(\d+)<\/td>([\s\S]*?)<\/tr>/g)];
    expect(rows).toHaveLength(RAW_LINES.length);
    rows.forEach((m, i) => {
      const nums = [...m[2].matchAll(/<td class="num">([^<]*)<\/td>/g)].map((x) => x[1]);
      expect(nums.at(-1)).toBe(rupees(order.lines[i].total_paise));
    });

    const total = rupees(order.total_paise);
    expect(html).toContain(`<span>Total</span><span>${total}</span>`);
    expect(html).toContain(`<span>Net Amount</span><span>${total}</span>`);
    expect(html).toContain(`<span>Items</span><span>${RAW_LINES.length}</span>`);
    expect(html).toContain("Bill #42");
  });

  it("escapes HTML special characters including ' and <script> in customer, item and company text", async () => {
    await seedCompany("C001", { comp_name: `A & B's "Store"`, inv_msgs: "<script>alert('x')</script>" });
    const { trxItems, ordMast } = buildOrder(RAW_LINES, { act_name: "O'Brien <script>alert(1)</script>" });
    const html = await generateHTMLBill("C001", 7, ordMast, trxItems);

    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("O&#39;Brien &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("A &amp; B&#39;s &quot;Store&quot;");
    expect(html).toContain("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;");
    expect(html).toContain("Sugar &lt;b&gt;bold&lt;/b&gt; &amp; &#39;sweet&#39;");
    expect(html).not.toContain("<b>bold</b>");
  });

  it("renders Malayalam customer and item names unchanged and shows free quantity", async () => {
    await seedCompany("C001");
    const { trxItems, ordMast } = buildOrder();
    const html = await generateHTMLBill("C001", 8, ordMast, trxItems);

    expect(html).toContain('<meta charset="utf-8" />');
    expect(html).toContain('<td class="item">അരി 1kg</td>');
    expect(html).toContain("രാജു&#39;s Store");
    expect(html).toContain(`<td class="num">3 + 2 free</td>`);
    // Lines without free quantity show the plain qty only.
    expect(html).toContain(`<td class="num">7</td>`);
    expect(html.match(/free<\/td>/g)).toHaveLength(1);
  });

  it("falls back to a generic company name when the company is not in CompMast", async () => {
    const { trxItems, ordMast } = buildOrder();
    const html = await generateHTMLBill("C404", 9, ordMast, trxItems);
    expect(html).toContain('<div class="brand">Company C404</div>');
    expect(html).not.toContain("GSTIN:");
  });
});

describe("generatePdfKitBill", () => {
  it("returns a PDF buffer (compressed by default)", async () => {
    await seedCompany("C001");
    const { order, trxItems, ordMast } = buildOrder();
    const buf = await generatePdfKitBill("C001", 42, ordMast, trxItems);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.subarray(0, 4).toString("latin1")).toBe("%PDF");
    // Compressed content streams: the total is not readable in the bytes.
    expect(buf.toString("latin1")).toContain("/FlateDecode");
    expect(buf.toString("latin1")).not.toContain(pdfHex(rupees(order.total_paise)));
  });

  it("with compress:false the order total and line subtotals appear in the PDF text", async () => {
    await seedCompany("C001");
    const { order, trxItems, ordMast } = buildOrder();
    const buf = await generatePdfKitBill("C001", 42, ordMast, trxItems, { compress: false });
    const text = buf.toString("latin1");

    expect(text.startsWith("%PDF")).toBe(true);
    expect(text).not.toContain("/FlateDecode");
    expect(text).toContain(`<${pdfHex(rupees(order.total_paise))}`);
    for (const line of order.lines) expect(text).toContain(pdfHex(rupees(line.total_paise)));
    expect(text).toContain(pdfHex("3+2")); // free qty column
    expect(text).toContain(pdfHex("Shop C001"));
  });

  it("adds pages for long orders without losing the total", async () => {
    await seedCompany("C001");
    const lines = Array.from({ length: 60 }, (_, i) => ({ item_name: `Item ${i + 1}`, qty: i + 1, rate: 10.05, tax: 5, disc: 0, free: 0, mrp: 12 }));
    const { order, trxItems, ordMast } = buildOrder(lines);
    const buf = await generatePdfKitBill("C001", 43, ordMast, trxItems, { compress: false });
    const text = buf.toString("latin1");
    expect((text.match(/\/Type \/Page\b/g) || []).length).toBeGreaterThan(1);
    expect(text).toContain(pdfHex(rupees(order.total_paise)));
  });
});

describe("generateBillPdf Chrome failure -> PDFKit fallback", () => {
  const saved = { exe: process.env.PUPPETEER_EXECUTABLE_PATH };
  afterEach(() => {
    if (saved.exe === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH;
    else process.env.PUPPETEER_EXECUTABLE_PATH = saved.exe;
  });

  it("returns a PDFKit PDF when Chrome cannot be launched", async () => {
    await seedCompany("C001");
    process.env.PUPPETEER_EXECUTABLE_PATH = path.join(os.tmpdir(), `ezbiz-no-chrome-${process.pid}`, "chrome-does-not-exist.exe");
    const { order, trxItems, ordMast } = buildOrder();

    const started = Date.now();
    const { pdfBuffer, renderer } = await generateBillPdf("C001", 44, ordMast, trxItems);
    expect(renderer).toBe("pdfkit");
    expect(pdfBuffer.subarray(0, 4).toString("latin1")).toBe("%PDF");
    expect(Date.now() - started).toBeLessThan(20000);

    // Chrome is now skipped for a while: the next bill goes straight to PDFKit.
    const second = await generateBillPdf("C001", 45, ordMast, trxItems);
    expect(second.renderer).toBe("pdfkit");
    expect(order.trx_total).toBeGreaterThan(0);
  });
});
