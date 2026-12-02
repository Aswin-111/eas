// Orders on real data: an 18 % tax item with a 15 % discount for the CASH
// customer, edits (qty 1→2→3→1, save without change), re-open, PDF, list.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { CFG, app, db, closeDb, record, uid } from "./lib.js";
import { pdfText } from "./pdf-text.js";
import { computeOrder, normaliseLine } from "../utils/money.js";

afterAll(closeDb);

let item;
let cust;
let rate;
let ordNo;
let original; // GET /orders/:n right after create

const line = (qty) => ({ item_code: item.item_code, item_name: item.item_name, item_price1: rate, item_tax: 18, item_disc: 15, qty, item_mrp: item.item_mrp ?? 0, item_uom: item.item_uom ?? "", hsn_code: item.hsn_code ?? "" });
const expected = (qty) => computeOrder([normaliseLine(line(qty), 0).line]);

/** The edit screen's payload, built from a re-opened order (edit_order_page.dart). */
function editPayload(detail, qtyOverride) {
  return {
    ord_date: detail.order.ord_date,
    ord_time: detail.order.ord_time,
    customer: detail.order.customer,
    items: detail.items.map((i) => ({
      item_code: i.item_code, item_name: i.item_name, qty: qtyOverride ?? i.qty, mrp: i.mrp, price: i.price, tax: i.tax,
      discount: i.discount, cess: i.cess, free: i.free, offer: i.offer, item_uom: i.item_uom, hsn_code: i.hsn_code,
    })),
  };
}

const amounts = (d) => ({
  totals: d.order.totals,
  items: d.items.map((i) => ({ qty: i.qty, price: i.price, tax: i.tax, discount: i.discount, cess: i.cess, free: i.free, total: i.total, netrate: i.netrate })),
  summary: d.computed_summary,
});

beforeAll(async () => {
  const s = await app();
  expect(s.login.company?.modules, "company has orders").toContain("O");
  // The CASH customer, found the way the rep does: search.
  const c = await s.get("/allcust", { name: "CASH", limit: 20 });
  expect(c.status).toBe(200);
  cust = c.body.users.find((u) => /^cash/i.test(u.cust_name));
  expect(cust, "a CASH customer exists").toBeTruthy();
  // A real 18 % item with a tax-inclusive price (the app prices from item_price1).
  const candidate = await (await db()).collection("itemmasts").findOne(
    { comp_code: CFG.comp, item_tax: 18, item_price1: { $gt: 50 } },
    { projection: { item_code: 1 }, sort: { item_code: 1 } }
  );
  const r = await s.post("/shopdetails", { search: candidate.item_code, limit: 50 });
  item = r.body.data.find((i) => i.item_code === candidate.item_code);
  expect(item).toBeTruthy();
  // cart_formulas.dart: catalogue rate = price ÷ (1 + tax%), 2 dp.
  rate = Number((item.item_price1 / 1.18).toFixed(2));
});

describe("orders on real data", () => {
  it("create: totals equal utils/money.js; PDF from Chrome contains the order number and amount", async () => {
    const s = await app();
    const exp = expected(1);
    const res = await s.call("POST", "/orders", {
      raw: true,
      body: { client_order_id: uid("e2e-ord"), customer: { code: cust.cust_code, name: cust.cust_name }, order_details: [{ ...line(1), subtotal: exp.trx_total }] },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/pdf/);
    expect(res.headers.get("x-bill-renderer")).toBe("chrome");
    ordNo = Number(res.headers.get("x-order-no"));
    expect(ordNo).toBeGreaterThan(0);
    expect(res.buffer.subarray(0, 5).toString()).toBe("%PDF-");
    const text = pdfText(res.buffer);
    expect(text).toMatch(new RegExp(`Bill #${ordNo}(?!\d)`));
    expect(text).toContain(exp.trx_total.toFixed(2));
    if (CFG.out) fs.writeFileSync(path.join(CFG.out, `order-${ordNo}.pdf`), res.buffer);

    const d = await s.get(`/orders/${ordNo}`);
    expect(d.status).toBe(200);
    original = d.body;
    expect(d.body.order.totals.trx_total).toBe(exp.trx_total);
    expect(d.body.order.totals.trx_netamount).toBe(exp.trx_total);
    expect(d.body.items[0]).toMatchObject({ qty: 1, price: rate, tax: 18, discount: 15, total: exp.lines[0].total });
    expect(Math.round(d.body.computed_summary.subtotal * 100)).toBe(exp.total_paise);
    record("orders", { ord_no: ordNo, renderer: "chrome", pdf_bytes: res.buffer.length, create_ms: Math.round(res.ms) });
  });

  it("edit qty 1→2→3→1: each save equals money.js and the last one returns to the original totals", async () => {
    const s = await app();
    for (const qty of [2, 3, 1]) {
      const before = (await s.get(`/orders/${ordNo}`)).body;
      const put = await s.put(`/orders/${ordNo}`, editPayload(before, qty));
      expect(put.status, `qty ${qty}`).toBe(200);
      const exp = expected(qty);
      expect(put.body.order.trx_total, `qty ${qty}`).toBe(exp.trx_total);
      const after = (await s.get(`/orders/${ordNo}`)).body;
      expect(after.order.totals.trx_total).toBe(exp.trx_total);
      expect(after.items[0]).toMatchObject({ qty, price: rate, discount: 15, tax: 18, total: exp.lines[0].total });
    }
    expect(amounts((await s.get(`/orders/${ordNo}`)).body)).toEqual(amounts(original));
  });

  it("edit-save with no change keeps every amount; re-opened lines keep their discount", async () => {
    const s = await app();
    const before = (await s.get(`/orders/${ordNo}`)).body;
    expect(before.items[0].discount).toBe(15);
    const put = await s.put(`/orders/${ordNo}`, editPayload(before));
    expect(put.status).toBe(200);
    const after = (await s.get(`/orders/${ordNo}`)).body;
    expect(amounts(after)).toEqual(amounts(before));
    // Save twice more from the re-opened copy: nothing drifts.
    await s.put(`/orders/${ordNo}`, editPayload(after));
    const again = (await s.get(`/orders/${ordNo}`)).body;
    expect(amounts(again)).toEqual(amounts(original));
    expect(again.items[0].discount).toBe(15);
  });

  it("order list (app page size 10): the order is listed with the same total; timing recorded", async () => {
    const s = await app();
    const t0 = performance.now();
    const list = await s.get("/order-reports", { page: 1, limit: 10 });
    const ms = Math.round(performance.now() - t0);
    expect(list.status).toBe(200);
    const row = list.body.data.find((r) => r.ord_no === ordNo);
    expect(row, "new order is on page 1").toBeTruthy();
    expect(row.trx_total).toBe(expected(1).trx_total);
    record("orders", { order_list_ms: ms, order_list_rows: list.body.data.length });
  });
});
