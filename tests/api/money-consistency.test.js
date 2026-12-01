// Money consistency audit (critical_audit_3b): for random production-shaped
// carts, every surface that shows or hands out an amount must agree EXACTLY
// (to the paisa, and as the same double — no float-sum noise) with the
// reference formula in utils/money.js (= the app cart).
//
// Surfaces: POST /orders (OrdMast + OrdTrxfile), the PDF bill data (renderer
// input, generateHTMLBill, PDFKit fallback), GET /orders/:n, GET /order-reports,
// GET /pull-ordermast + /pull-ordertrxfile (default + extended=1),
// GET /pending-orders, PUT /orders/:n (unchanged re-save and edited) and the
// create path vs the edit path for the same cart.
//
// Seed: fixed and logged; override with MONEY_SEED=<n>.
// Tests that expose a finding fail on purpose and name it (3b-N, see
// docs/critical_audit_3b.md).
import { describe, it, expect, beforeAll, vi } from "vitest";

vi.mock("../../queues/itemSyncQueue.js", () => ({
  enqueueItemSyncBatch: vi.fn(async (items) => ({ batch_id: "batch-test-1", total_chunks: 1, total_items: items.length })),
  getBatchStatus: vi.fn(async () => null),
}));

import { useTestDb } from "../helpers/db.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import { seedTenant } from "../helpers/seed.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";
import { computeLine, computeOrder, toPaise, fromPaise } from "../../utils/money.js";
import { generateHTMLBill, generatePdfKitBill } from "../../controllers/cust.controller.js";

useTestDb({ clearAfterEach: false });

// ---------------------------------------------------------------- seeded RNG
const SEED = Number(process.env.MONEY_SEED || 20261201);
console.log(`[money-consistency] seed=${SEED} (override with MONEY_SEED)`);
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = (arr) => arr[int(0, arr.length - 1)];
const chance = (p) => rnd() < p;

// Production-shaped values: whole and 1–2 dp prices (the app sends the 2-dp
// rate text parsed back), GST slabs, 0–50 % discount, fractional qty, free
// goods, cess present but never charged.
const genRate = () =>
  chance(0.5)
    ? chance(0.5) ? pick([80, 150, 1000, 45, 250, 12, 5, 20, 99, 360]) : int(1, 2500)
    : chance(0.5) ? pick([12.5, 1.3, 1.65, 84.75, 99.99, 33.33, 19.99, 7.25, 145.5, 0.5, 2.35, 11.11]) : int(1, 250000) / 100;
const genTax = () => pick([0, 5, 12, 18, 28]);
const genDisc = () =>
  chance(0.45) ? 0 : chance(0.5) ? pick([2.5, 5, 7.5, 10, 12.5, 15, 20, 25, 33.33, 50]) : chance(0.5) ? int(0, 50) : int(0, 5000) / 100;
const genQty = () => (chance(0.6) ? int(1, 24) : pick([0.5, 1.5, 2.25, 0.25, 3.75, 1.2, 0.3, 2.1, 0.75, 12.5, 0.1]));
const genFree = () => (chance(0.7) ? 0 : int(1, 5));
const genCess = () => (chance(0.35) ? pick([1, 12, 22, 60, 0.65, 3]) : 0);

let itemSeq = 0;
function genLine() {
  itemSeq += 1;
  const rate = genRate();
  const tax = genTax();
  return {
    code: `I${itemSeq}`,
    name: `Item ${itemSeq}`,
    rate,
    tax,
    disc: genDisc(),
    qty: genQty(),
    free: genFree(),
    cess: genCess(),
    mrp: Math.ceil(rate * (1 + tax / 100)),
  };
}
const genCart = () => Array.from({ length: int(1, 8) }, genLine);

// ------------------------------------------------------------- expectations
// The app cart (userdetail.dart / Dart toStringAsFixed(2)), independent of money.js.
function cartSubtotal({ rate, tax, disc, qty }) {
  const base = rate - (rate * disc / 100);
  return Number(((base + (base * tax / 100)) * qty).toFixed(2));
}
const refLine = (l) => computeLine({ qty: l.qty, rate: l.rate, tax: l.tax, disc: l.disc, cess: l.cess, free: l.free });
const refOrder = (lines) => computeOrder(lines.map((l) => ({ qty: l.qty, rate: l.rate, tax: l.tax, disc: l.disc, cess: l.cess, free: l.free })));
const R = (paise) => fromPaise(paise); // the exact double a paise amount must be stored/returned as
// "R.PP" from integer paise without float maths (what a bill must print).
const rupeesStr = (paise) => `${Math.trunc(paise / 100)}.${String(Math.abs(paise) % 100).padStart(2, "0")}`;
const strToPaise = (s) => {
  const [w, f = "0"] = String(s).split(".");
  return Number(w) * 100 + Number(f.padEnd(2, "0").slice(0, 2));
};
const expNetrate = (l) => fromPaise(toPaise(l.rate + (l.rate * l.tax / 100)));

// create payload line, exactly as collectCartLine (cart_formulas.dart) builds it, plus item_cess
function appCartLine(l) {
  return {
    item_code: l.code,
    item_name: l.name,
    item_uom: "NOS",
    hsn_code: "1234",
    item_qty: 100, // stock count, not the ordered qty
    item_price1: l.rate,
    item_mrp: l.mrp,
    item_tax: l.tax,
    item_disc: l.disc,
    item_cess: l.cess,
    qty: l.qty,
    free: l.free,
    offer: l.free ? `${l.qty}+${l.free}` : "",
    netrate: l.rate + (l.rate * l.tax / 100),
    subtotal: cartSubtotal(l),
  };
}

// edit payload, exactly as edit_order_page.dart (_mapOrderItemToEditable + _updateOrder) builds it from GET
function editPayloadFromGet(getBody, { oldApp = false } = {}) {
  const order = getBody.order;
  return {
    ord_date: order.ord_date,
    ord_time: order.ord_time,
    status_flag: order.status === "BILLED" ? "Y" : "N",
    customer: { ...order.customer },
    items: getBody.items.map((item) => {
      const line = {
        item_code: item.item_code,
        item_name: item.item_name,
        qty: item.qty ?? 1,
        mrp: item.mrp ?? 0,
        price: item.price ?? 0,
        tax: item.tax ?? 0,
        discount: item.discount ?? 0,
        cess: item.cess ?? 0,
      };
      if (!oldApp) Object.assign(line, { free: item.free, offer: item.offer, item_uom: item.item_uom, hsn_code: item.hsn_code });
      return line;
    }),
  };
}
const fromEditItem = (it, stored) => ({
  code: it.item_code,
  name: it.item_name,
  rate: it.price,
  tax: it.tax,
  disc: it.discount,
  qty: it.qty,
  free: it.free ?? stored?.free ?? 0,
  cess: it.cess ?? 0,
  mrp: it.mrp,
});

// ------------------------------------------------------------------- state
const billing = () => ({ Authorization: `Bearer ${billingToken()}` });
/** ord_no -> { lines, status } : what each order SHOULD hold */
const model = new Map();
let pdfCalls;

async function postCart(lines, cid) {
  const res = await api()
    .post("/orders")
    .set(appHeaders())
    .send({
      client_order_id: cid,
      customer: { code: "1001", name: "Customer One", phone: "", address: "", area: "", type: "R" },
      order_details: lines.map(appCartLine),
    });
  expect(res.status, res.text).toBe(200);
  const ord_no = Number(res.headers["x-order-no"]);
  model.set(ord_no, { lines: lines.map((l) => ({ ...l })), status: "N" });
  return ord_no;
}
const getOrder = async (ord_no) => {
  const res = await api().get(`/orders/${ord_no}`).set(appHeaders());
  expect(res.status).toBe(200);
  return res.body;
};
const setStatus = async (ord_no, s) => {
  const res = await api().post("/update-order-status").set(billing()).send({ ord_no, status_flag: s });
  expect(res.status, res.text).toBe(200);
  model.get(ord_no).status = s;
};

// ------------------------------------------------------- surface checkers
// Each pushes "where: got X, want Y" strings so one run reports every mismatch.
function cmp(errs, where, got, want) {
  if (!Object.is(got, want)) errs.push(`${where}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

function checkStoredLine(errs, where, doc, l, i) {
  const c = refLine(l);
  cmp(errs, `${where} line_no`, doc.line_no, i + 1);
  cmp(errs, `${where} trx_total`, doc.trx_total, R(c.total_paise));
  cmp(errs, `${where} item_qty`, doc.item_qty, l.qty);
  cmp(errs, `${where} item_price`, doc.item_price, l.rate);
  cmp(errs, `${where} item_tax`, doc.item_tax, l.tax);
  cmp(errs, `${where} item_disc`, doc.item_disc, l.disc);
  cmp(errs, `${where} item_cess`, doc.item_cess, l.cess);
  if ("item_free" in doc) cmp(errs, `${where} item_free`, doc.item_free, l.free);
  if ("item_netrate" in doc) cmp(errs, `${where} item_netrate`, doc.item_netrate, expNetrate(l));
}

function checkHeader(errs, where, doc, lines) {
  const o = refOrder(lines);
  cmp(errs, `${where} trx_total`, doc.trx_total, R(o.total_paise));
  cmp(errs, `${where} trx_netamount`, doc.trx_netamount, R(o.total_paise));
}

async function checkStored(errs) {
  for (const [ord_no, m] of model) {
    const master = await OrdMast.findOne({ comp_code: "C001", ord_no }).lean();
    checkHeader(errs, `DB OrdMast #${ord_no}`, master, m.lines);
    const lines = await OrdTrxfile.find({ comp_code: "C001", ord_no }).sort({ line_no: 1 }).lean();
    cmp(errs, `DB OrdTrxfile #${ord_no} count`, lines.length, m.lines.length);
    lines.forEach((d, i) => m.lines[i] && checkStoredLine(errs, `DB OrdTrxfile #${ord_no}/${i + 1}`, d, m.lines[i], i));
    const linePaise = lines.reduce((s, d) => s + toPaise(d.trx_total), 0);
    cmp(errs, `DB #${ord_no} sum(lines) paise vs header`, linePaise, toPaise(master.trx_total));
  }
}

async function checkGet(errs) {
  for (const [ord_no, m] of model) {
    const body = await getOrder(ord_no);
    const o = refOrder(m.lines);
    const w = `GET /orders/${ord_no}`;
    cmp(errs, `${w} totals.trx_total`, body.order.totals.trx_total, R(o.total_paise));
    cmp(errs, `${w} totals.trx_netamount`, body.order.totals.trx_netamount, R(o.total_paise));
    cmp(errs, `${w} items.length`, body.items.length, m.lines.length);
    body.items.forEach((it, i) => {
      const l = m.lines[i];
      if (!l) return;
      const c = refLine(l);
      cmp(errs, `${w} item ${i + 1} total`, it.total, R(c.total_paise));
      cmp(errs, `${w} item ${i + 1} price`, it.price, l.rate);
      cmp(errs, `${w} item ${i + 1} qty`, it.qty, l.qty);
      cmp(errs, `${w} item ${i + 1} tax`, it.tax, l.tax);
      cmp(errs, `${w} item ${i + 1} discount`, it.discount, l.disc);
      cmp(errs, `${w} item ${i + 1} cess`, it.cess, l.cess);
      cmp(errs, `${w} item ${i + 1} free`, it.free, l.free);
      cmp(errs, `${w} item ${i + 1} netrate`, it.netrate, expNetrate(l));
    });
    const s = body.computed_summary;
    cmp(errs, `${w} summary.subtotal`, s.subtotal, R(o.total_paise));
    cmp(errs, `${w} summary.subtotal vs totals.trx_total`, s.subtotal, body.order.totals.trx_total);
    cmp(errs, `${w} summary.taxable`, s.taxable, R(o.taxable_paise));
    cmp(errs, `${w} summary.tax`, s.tax, R(o.tax_paise));
    cmp(errs, `${w} summary.discount`, s.discount, R(o.disc_paise));
    // taxable + tax = subtotal, in paise (rupee doubles are the paise / 100)
    cmp(errs, `${w} taxable+tax paise`, toPaise(s.taxable) + toPaise(s.tax), toPaise(s.subtotal));
    const itemsPaise = body.items.reduce((acc, it) => acc + toPaise(it.total), 0);
    cmp(errs, `${w} sum(items.total) paise`, itemsPaise, toPaise(body.order.totals.trx_total));
  }
}

async function checkReports(errs) {
  const res = await api().get("/order-reports").set(appHeaders()).query({ limit: 1000 });
  expect(res.status).toBe(200);
  const rows = new Map(res.body.data.map((r) => [r.ord_no, r]));
  cmp(errs, "order-reports pagination.total", res.body.pagination.total, model.size);
  let wantPaise = 0;
  let wantCount = 0;
  for (const [ord_no, m] of model) {
    const row = rows.get(ord_no);
    if (!row) {
      errs.push(`order-reports: #${ord_no} missing`);
      continue;
    }
    checkHeader(errs, `order-reports row #${ord_no}`, row, m.lines);
    cmp(errs, `order-reports row #${ord_no} status_flag`, row.status_flag, m.status);
    if (m.status !== "C") {
      wantPaise += refOrder(m.lines).total_paise;
      wantCount += 1;
    }
  }
  cmp(errs, "order-reports subtotal.trx_total", res.body.subtotal.trx_total, R(wantPaise));
  cmp(errs, "order-reports subtotal.trx_netamount", res.body.subtotal.trx_netamount, R(wantPaise));
  cmp(errs, "order-reports subtotal.count", res.body.subtotal.count, wantCount);
  // subtotal must equal the paise sum of the non-cancelled rows it lists
  const rowPaise = res.body.data.filter((r) => r.status_flag !== "C").reduce((s, r) => s + toPaise(r.trx_total), 0);
  cmp(errs, "order-reports subtotal vs paise sum of rows", toPaise(res.body.subtotal.trx_total), rowPaise);

  // status filters: N / Y / C and N,C
  for (const [query, statuses] of [
    [{ pending: "true" }, ["N"]],
    [{ billed: "true" }, ["Y"]],
    [{ status: "C" }, ["C"]],
    [{ status: "N,C" }, ["N", "C"]],
    [{ status: "Y,N" }, ["Y", "N"]],
  ]) {
    const r = await api().get("/order-reports").set(appHeaders()).query({ limit: 1000, ...query });
    expect(r.status).toBe(200);
    let p = 0;
    let n = 0;
    for (const [, m] of model) {
      if (statuses.includes(m.status) && m.status !== "C") {
        p += refOrder(m.lines).total_paise;
        n += 1;
      }
    }
    const q = JSON.stringify(query);
    cmp(errs, `order-reports ${q} subtotal.trx_total`, r.body.subtotal.trx_total, R(p));
    cmp(errs, `order-reports ${q} subtotal.count`, r.body.subtotal.count, n);
    cmp(errs, `order-reports ${q} rows`, r.body.data.length, [...model.values()].filter((m) => statuses.includes(m.status)).length);
  }
}

async function checkPullOrderMast(errs, extended) {
  const res = await api().get("/pull-ordermast").set(billing()).query({ limit: 5000, ...(extended ? { extended: 1 } : {}) });
  expect(res.status).toBe(200);
  const tag = `pull-ordermast${extended ? "?extended=1" : ""}`;
  const docs = new Map(res.body.data.map((d) => [d.ord_no, d]));
  for (const [ord_no, m] of model) {
    const d = docs.get(ord_no);
    if (!d) {
      errs.push(`${tag}: #${ord_no} missing`);
      continue;
    }
    checkHeader(errs, `${tag} #${ord_no}`, d, m.lines);
    const files = [...d.trx_files].sort((a, b) => a.line_no - b.line_no);
    cmp(errs, `${tag} #${ord_no} trx_files.length`, files.length, m.lines.length);
    files.forEach((f, i) => m.lines[i] && checkStoredLine(errs, `${tag} #${ord_no}/${i + 1}`, f, m.lines[i], i));
    if (extended) files.forEach((f, i) => cmp(errs, `${tag} #${ord_no}/${i + 1} has item_free`, "item_free" in f, true));
    else files.forEach((f, i) => cmp(errs, `${tag} #${ord_no}/${i + 1} hides item_free`, "item_free" in f, false));
    cmp(errs, `${tag} #${ord_no} sum(trx_files) paise vs header`, files.reduce((s, f) => s + toPaise(f.trx_total), 0), toPaise(d.trx_total));
  }
}

async function checkPullOrderTrx(errs, extended) {
  const res = await api().get("/pull-ordertrxfile").set(billing()).query({ limit: 10000, ...(extended ? { extended: 1 } : {}) });
  expect(res.status).toBe(200);
  const tag = `pull-ordertrxfile${extended ? "?extended=1" : ""}`;
  const byOrder = new Map();
  for (const d of res.body.data) {
    if (!byOrder.has(d.ord_no)) byOrder.set(d.ord_no, []);
    byOrder.get(d.ord_no).push(d);
  }
  for (const [ord_no, m] of model) {
    const lines = (byOrder.get(ord_no) || []).sort((a, b) => a.line_no - b.line_no);
    cmp(errs, `${tag} #${ord_no} lines`, lines.length, m.lines.length);
    lines.forEach((d, i) => {
      if (!m.lines[i]) return;
      checkStoredLine(errs, `${tag} #${ord_no}/${i + 1}`, d, m.lines[i], i);
      checkHeader(errs, `${tag} #${ord_no}/${i + 1} order_mast`, d.order_mast || {}, m.lines);
    });
  }
}

async function checkPending(errs, extended) {
  const res = await api().get("/pending-orders").set(billing()).query(extended ? { extended: 1 } : {});
  expect(res.status).toBe(200);
  const tag = `pending-orders${extended ? "?extended=1" : ""}`;
  const got = new Map(res.body.data.map((d) => [d.ord_no, d]));
  for (const [ord_no, m] of model) {
    if (m.status !== "N") {
      cmp(errs, `${tag} #${ord_no} (${m.status}) listed`, got.has(ord_no), false);
      continue;
    }
    const d = got.get(ord_no);
    if (!d) {
      errs.push(`${tag}: #${ord_no} missing`);
      continue;
    }
    checkHeader(errs, `${tag} #${ord_no}`, d, m.lines);
  }
}

async function checkAllSurfaces() {
  const errs = [];
  await checkStored(errs);
  await checkGet(errs);
  await checkReports(errs);
  for (const ext of [false, true]) {
    await checkPullOrderMast(errs, ext);
    await checkPullOrderTrx(errs, ext);
    await checkPending(errs, ext);
  }
  return errs;
}

// Parse generateHTMLBill output: one entry per item row.
function parseHtmlBill(html) {
  const rows = [...html.matchAll(/<tr>\s*<td>(\d+)<\/td>([\s\S]*?)<\/tr>/g)].map((m) =>
    [...m[2].matchAll(/<td class="num">([^<]*)<\/td>/g)].map((x) => x[1])
  );
  const total = html.match(/<span>Total<\/span><span>([^<]*)<\/span>/)?.[1];
  const net = html.match(/<span>Net Amount<\/span><span>([^<]*)<\/span>/)?.[1];
  const headers = [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
  return { rows, total, net, headers };
}

// ======================================================================
describe(`money consistency (seed ${SEED})`, () => {
  const N_ORDERS = 24;
  const created = []; // ord_nos created in beforeAll, in order

  beforeAll(async () => {
    await seedTenant("C001");
    pdfCalls = stubPdf();
    for (let i = 0; i < N_ORDERS; i++) created.push(await postCart(genCart(), `seed-${SEED}-${i}`));
  });

  it("0. reference: utils/money.js line total = the app cart subtotal for every random line", () => {
    const errs = [];
    for (const [ord_no, m] of model) {
      m.lines.forEach((l, i) => cmp(errs, `#${ord_no}/${i + 1} ${JSON.stringify(l)}`, refLine(l).total_paise, Math.round(cartSubtotal(l) * 100)));
    }
    expect(errs).toEqual([]);
  });

  it("1. POST /orders stores the reference money in OrdMast and OrdTrxfile (cess/free not charged)", async () => {
    const errs = [];
    await checkStored(errs);
    expect(errs).toEqual([]);
  });

  it("2. the PDF renderer is handed exactly the stored OrdMast / OrdTrxfile money", async () => {
    const errs = [];
    expect(pdfCalls).toHaveLength(N_ORDERS);
    for (const call of pdfCalls) {
      const m = model.get(call.ord_no);
      checkHeader(errs, `pdf ordMast #${call.ord_no}`, call.ordMast, m.lines);
      cmp(errs, `pdf #${call.ord_no} trxItems.length`, call.trxItems.length, m.lines.length);
      call.trxItems.forEach((d, i) => checkStoredLine(errs, `pdf trxItems #${call.ord_no}/${i + 1}`, d, m.lines[i], i));
    }
    expect(errs).toEqual([]);
  });

  it("3. generateHTMLBill prints every amount equal to the stored values; printed lines add up to the printed total", async () => {
    const errs = [];
    for (const call of pdfCalls) {
      const m = model.get(call.ord_no);
      const o = refOrder(m.lines);
      const bill = parseHtmlBill(await generateHTMLBill("C001", call.ord_no, call.ordMast, call.trxItems));
      const w = `html #${call.ord_no}`;
      cmp(errs, `${w} rows`, bill.rows.length, m.lines.length);
      bill.rows.forEach(([qty, mrp, rate, tax, disc, subtotal], i) => {
        const l = m.lines[i];
        cmp(errs, `${w}/${i + 1} qty`, qty, l.free > 0 ? `${l.qty} + ${l.free} free` : `${l.qty}`);
        cmp(errs, `${w}/${i + 1} mrp`, mrp, rupeesStr(Math.round(l.mrp * 100)));
        cmp(errs, `${w}/${i + 1} rate`, rate, rupeesStr(Math.round(l.rate * 100)));
        cmp(errs, `${w}/${i + 1} tax`, tax, rupeesStr(Math.round(l.tax * 100)));
        cmp(errs, `${w}/${i + 1} disc`, disc, rupeesStr(Math.round(l.disc * 100)));
        cmp(errs, `${w}/${i + 1} subtotal`, subtotal, rupeesStr(refLine(l).total_paise));
      });
      cmp(errs, `${w} Total`, bill.total, rupeesStr(o.total_paise));
      cmp(errs, `${w} Net Amount`, bill.net, rupeesStr(o.total_paise));
      cmp(errs, `${w} sum(printed subtotals) vs printed Total`, bill.rows.reduce((s, r) => s + strToPaise(r[5]), 0), strToPaise(bill.total));
    }
    expect(errs).toEqual([]);
  });

  it("3b. the PDFKit fallback bill prints the stored line totals and order total", async () => {
    const hex = (s) => Buffer.from(s, "latin1").toString("hex");
    const errs = [];
    for (const call of pdfCalls.slice(0, 8)) {
      const m = model.get(call.ord_no);
      const text = (await generatePdfKitBill("C001", call.ord_no, call.ordMast, call.trxItems, { compress: false })).toString("latin1");
      const o = refOrder(m.lines);
      if (!text.includes(hex(rupeesStr(o.total_paise)))) errs.push(`pdfkit #${call.ord_no} total ${rupeesStr(o.total_paise)} not printed`);
      m.lines.forEach((l, i) => {
        const s = rupeesStr(refLine(l).total_paise);
        if (!text.includes(hex(s))) errs.push(`pdfkit #${call.ord_no}/${i + 1} subtotal ${s} not printed`);
      });
    }
    expect(errs).toEqual([]);
  });

  it("4. GET /orders/:n totals, items and computed_summary agree with the stored values (taxable + tax = subtotal)", async () => {
    const errs = [];
    await checkGet(errs);
    expect(errs).toEqual([]);
  });

  it("5. order-reports rows and subtotal (cancelled C excluded) agree, for every status filter", async () => {
    // Some orders billed / cancelled by the billing program.
    await setStatus(created[1], "Y");
    await setStatus(created[2], "C");
    await setStatus(created[5], "C");
    await setStatus(created[7], "Y");
    await setStatus(created[11], "C");
    const errs = [];
    await checkReports(errs);
    expect(errs).toEqual([]);
  });

  it("6. pull-ordermast (default and extended=1) headers and trx_files agree with the stored values", async () => {
    const errs = [];
    await checkPullOrderMast(errs, false);
    await checkPullOrderMast(errs, true);
    expect(errs).toEqual([]);
  });

  it("7. pull-ordertrxfile (default and extended=1) lines and order_mast agree with the stored values", async () => {
    const errs = [];
    await checkPullOrderTrx(errs, false);
    await checkPullOrderTrx(errs, true);
    expect(errs).toEqual([]);
  });

  it("8. pending-orders (default and extended=1) lists only N with the stored totals", async () => {
    const errs = [];
    await checkPending(errs, false);
    await checkPending(errs, true);
    expect(errs).toEqual([]);
  });

  it("9. PUT unchanged re-save (current app and old-app payloads) keeps every money field; all surfaces still agree", async () => {
    const errs = [];
    const pending = created.filter((n) => model.get(n).status === "N");
    for (const [k, ord_no] of pending.entries()) {
      const before = await getOrder(ord_no);
      const linesBefore = await OrdTrxfile.find({ comp_code: "C001", ord_no }).sort({ line_no: 1 }).lean();
      const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayloadFromGet(before, { oldApp: k % 3 === 2 }));
      expect(put.status, put.text).toBe(200);
      const o = refOrder(model.get(ord_no).lines);
      cmp(errs, `PUT #${ord_no} response trx_total`, put.body.order.trx_total, R(o.total_paise));
      cmp(errs, `PUT #${ord_no} response trx_netamount`, put.body.order.trx_netamount, R(o.total_paise));
      const linesAfter = await OrdTrxfile.find({ comp_code: "C001", ord_no }).sort({ line_no: 1 }).lean();
      for (const [i, a] of linesAfter.entries()) {
        for (const f of ["trx_total", "item_qty", "item_price", "item_tax", "item_disc", "item_cess", "item_free", "item_netrate", "item_mrp"]) {
          cmp(errs, `PUT unchanged #${ord_no}/${i + 1} ${f}`, a[f], linesBefore[i]?.[f]);
        }
      }
      const after = await getOrder(ord_no);
      cmp(errs, `PUT unchanged #${ord_no} GET body money`, JSON.stringify({ t: after.order.totals, i: after.items.map((x) => [x.total, x.netrate, x.free]), s: after.computed_summary }),
        JSON.stringify({ t: before.order.totals, i: before.items.map((x) => [x.total, x.netrate, x.free]), s: before.computed_summary }));
    }
    errs.push(...(await checkAllSurfaces()));
    expect(errs).toEqual([]);
  });

  it("10. PUT with edited carts (qty/discount/price changes, removed and added lines) — every surface agrees with the reference", async () => {
    const pending = created.filter((n) => model.get(n).status === "N");
    for (const ord_no of pending) {
      const body = await getOrder(ord_no);
      const payload = editPayloadFromGet(body);
      let items = payload.items.map((it) => {
        const e = { ...it };
        if (chance(0.4)) e.qty = genQty();
        if (chance(0.3)) e.discount = genDisc();
        if (chance(0.2)) e.price = genRate();
        if (chance(0.2)) e.free = genFree();
        return e;
      });
      if (items.length > 1 && chance(0.3)) items.splice(int(0, items.length - 1), 1);
      if (chance(0.5)) {
        const n = genLine();
        items.push({ item_code: n.code, item_name: n.name, qty: n.qty, mrp: n.mrp, price: n.rate, tax: n.tax, discount: n.disc, cess: n.cess, free: n.free, item_uom: "NOS", hsn_code: "1234" });
      }
      payload.items = items;
      const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(payload);
      expect(put.status, put.text).toBe(200);
      model.get(ord_no).lines = items.map((it) => fromEditItem(it));
      expect(put.body.order.trx_total).toBe(R(refOrder(model.get(ord_no).lines).total_paise));
    }
    expect(await checkAllSurfaces()).toEqual([]);
  });

  // OPEN 3b-1: confirm with the billing developer whether trx_disc is read — see critical_audit.md.
  it.skip("11. [3b-1] create path vs edit path for the same cart store identical OrdMast/OrdTrxfile money (and pull identical headers)", async () => {
    // 3b-1: an edited order's header carries trx_disc (orderService.js:303),
    // a created order with the very same cart has none (orderService.js:161),
    // so the billing program pulls different header money for the same cart.
    const errs = [];
    const edited = created.filter((n) => model.get(n).status === "N");
    for (const ord_no of edited) {
      const lines = model.get(ord_no).lines;
      const twin = await postCart(lines, `twin-${SEED}-${ord_no}`);
      const [a, b] = await Promise.all([
        OrdMast.findOne({ comp_code: "C001", ord_no }).lean(),
        OrdMast.findOne({ comp_code: "C001", ord_no: twin }).lean(),
      ]);
      for (const f of ["trx_total", "trx_netamount", "trx_disc"]) cmp(errs, `edited #${ord_no} vs created #${twin} OrdMast.${f}`, a[f], b[f]);
      const [la, lb] = await Promise.all([
        OrdTrxfile.find({ comp_code: "C001", ord_no }).sort({ line_no: 1 }).lean(),
        OrdTrxfile.find({ comp_code: "C001", ord_no: twin }).sort({ line_no: 1 }).lean(),
      ]);
      la.forEach((x, i) => {
        for (const f of ["trx_total", "item_qty", "item_price", "item_tax", "item_disc", "item_cess", "item_free", "item_netrate"]) {
          cmp(errs, `edited #${ord_no} vs created #${twin} line ${i + 1} ${f}`, x[f], lb[i]?.[f]);
        }
      });
      const [ga, gb] = [await getOrder(ord_no), await getOrder(twin)];
      cmp(errs, `edited #${ord_no} vs created #${twin} computed_summary`, JSON.stringify(ga.computed_summary), JSON.stringify(gb.computed_summary));
    }
    // default pull shape: same key set for both kinds of order
    const pull = await api().get("/pull-ordermast").set(billing()).query({ limit: 5000 });
    const keySets = new Set(pull.body.data.map((d) => Object.keys(d).sort().join(",")));
    cmp(errs, "pull-ordermast default: distinct header key sets", keySets.size, 1);
    expect(errs).toEqual([]);
  });

  it("12. [3b-2] GET computed_summary.total_qty is the exact decimal sum of the line quantities", async () => {
    // 3b-2: summariseStoredLines (orderService.js:362) adds qty as doubles,
    // e.g. 1.1 + 2.2 -> 3.3000000000000003; the app prints it verbatim
    // ("Total Items", order_detail.dart:528).
    const errs = [];
    const thou = (q) => Math.round(q * 1000);
    for (const [ord_no, m] of model) {
      const body = await getOrder(ord_no);
      const want = m.lines.reduce((s, l) => s + thou(l.qty), 0) / 1000;
      cmp(errs, `GET /orders/${ord_no} total_qty`, body.computed_summary.total_qty, want);
    }
    // deterministic repro, independent of the seed
    const fixed = await postCart(
      [
        { code: "Q1", name: "Rice kg", rate: 45.5, tax: 5, disc: 0, qty: 1.1, free: 0, cess: 0, mrp: 48 },
        { code: "Q2", name: "Dal kg", rate: 80, tax: 5, disc: 0, qty: 2.2, free: 0, cess: 0, mrp: 84 },
      ],
      `qty-${SEED}`
    );
    cmp(errs, `GET /orders/${fixed} total_qty (1.1 + 2.2)`, (await getOrder(fixed)).computed_summary.total_qty, 3.3);
    expect(errs).toEqual([]);
  });

  it("13. [3b-3] a legacy order (main stored trx_total as a float sum) is returned with the paise total everywhere", async () => {
    // 3b-3: main (f7c64e5) stored OrdMast.trx_total = order_details.reduce(sum + subtotal)
    // — a double sum, e.g. 1.1 + 2.2 = 3.3000000000000003. GET /orders/:n
    // (cust.controller.js:686) returns it raw while computed_summary.subtotal
    // is the paise sum 3.3; the app shows "₹3.3000000000000003"
    // (order_detail.dart:792). order-reports rows / pulls also return it raw.
    const legacy = [
      { code: "L1", name: "Legacy A", rate: 1.1, tax: 0, disc: 0, qty: 1, free: 0, cess: 0, mrp: 2 },
      { code: "L2", name: "Legacy B", rate: 2.2, tax: 0, disc: 0, qty: 1, free: 0, cess: 0, mrp: 3 },
    ];
    const subtotals = legacy.map(cartSubtotal);
    const floatSum = subtotals.reduce((s, x) => s + x, 0); // exactly what main stored
    expect(floatSum).not.toBe(3.3); // the noise is real
    const ord_no = 900001;
    await OrdMast.create({
      comp_code: "C001", ord_no, ord_date: "2026-11-01", ord_time: "10:00:00", act_code: "1001", act_name: "Legacy",
      trx_total: floatSum, trx_netamount: floatSum, user_code: "U1", status_flag: "N",
    });
    await OrdTrxfile.insertMany(legacy.map((l, i) => ({
      comp_code: "C001", ord_no, line_no: i + 1, ord_date: "2026-11-01", item_code: l.code, item_name: l.name,
      item_qty: l.qty, item_mrp: l.mrp, item_price: l.rate, item_tax: l.tax, item_disc: l.disc, item_cess: 0,
      trx_total: subtotals[i], status_flag: "N",
    })));
    model.set(ord_no, { lines: legacy, status: "N" });

    const errs = [];
    const body = await getOrder(ord_no);
    cmp(errs, "legacy GET totals.trx_total", body.order.totals.trx_total, 3.3);
    cmp(errs, "legacy GET totals.trx_total vs computed_summary.subtotal", body.order.totals.trx_total, body.computed_summary.subtotal);
    const rep = await api().get("/order-reports").set(appHeaders()).query({ limit: 1000 });
    cmp(errs, "legacy order-reports row trx_total", rep.body.data.find((r) => r.ord_no === ord_no)?.trx_total, 3.3);
    const pull = await api().get("/pull-ordermast").set(billing()).query({ limit: 5000 });
    cmp(errs, "legacy pull-ordermast trx_total", pull.body.data.find((d) => d.ord_no === ord_no)?.trx_total, 3.3);
    expect(errs).toEqual([]);
  });

  it("14. [3b-4] the bill labels the discount column as a percentage (it prints item_disc %, not rupees)", async () => {
    // 3b-4: generateHTMLBill (cust.controller.js:1732, header :1830) and the PDFKit
    // bill (cust.controller.js:2041, :2077) print item_disc — a PERCENT — with
    // money() under the header "Disc", next to rupee columns, so "10.00"
    // reads as ₹10 off. (Tax is correctly headed "Tax %".)
    const call = pdfCalls[0];
    const { headers } = parseHtmlBill(await generateHTMLBill("C001", call.ord_no, call.ordMast, call.trxItems));
    expect(headers).toContain("Tax %");
    expect(headers).toContain("Disc %");
  });
});
