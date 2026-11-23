// Order create/update/delete under concurrency, compensation on partial
// failure, per-user isolation, and an end-to-end app -> billing lifecycle.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useTestDb } from "../helpers/db.js";
import { seedTenant, seedUser } from "../helpers/seed.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

useTestDb();

const billing = () => ({ Authorization: `Bearer ${billingToken()}` });
const paise = (n) => Math.round(Number(n) * 100);

function line({ code, rate, tax = 5, disc = 0, qty = 1 }) {
  return { item_code: code, item_name: `Item ${code}`, item_price1: rate, item_tax: tax, item_disc: disc, qty, item_mrp: rate * 2 };
}

function cart(n = 2, seed = 1) {
  return Array.from({ length: n }, (_, i) => line({ code: `I${i + 1}`, rate: 10 * seed + i, qty: i + 1 }));
}

function createOrder(body, headers = appHeaders()) {
  return api().post("/orders").set(headers).send(body);
}

async function createOne(body = { order_details: cart(2), customer: { code: "1001", name: "Cust" } }, headers) {
  const res = await createOrder(body, headers);
  expect(res.status).toBe(200);
  return Number(res.headers["x-order-no"]);
}

// Build a PUT payload from the GET detail response (same shape the app sends).
function putPayloadFromDetail(detail) {
  return {
    customer: detail.order.customer,
    items: detail.items.map((it) => ({
      item_code: it.item_code,
      item_name: it.item_name,
      qty: it.qty,
      price: it.price,
      tax: it.tax,
      discount: it.discount,
      cess: it.cess,
      free: it.free,
      mrp: it.mrp,
    })),
  };
}

beforeEach(async () => {
  await seedTenant("C001");
  stubPdf();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parallel order creation", () => {
  it("25 parallel POST /orders produce 25 orders with unique sequential ord_nos 1..25", async () => {
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => createOrder({ order_details: cart(2, i + 1) }))
    );
    for (const r of results) expect(r.status).toBe(200);
    const nos = results.map((r) => Number(r.headers["x-order-no"])).sort((a, b) => a - b);
    expect(nos).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));

    const masters = await OrdMast.find({ comp_code: "C001" }).lean();
    expect(masters).toHaveLength(25);
    expect(new Set(masters.map((m) => m.ord_no)).size).toBe(25);
    expect(await OrdTrxfile.countDocuments({ comp_code: "C001" })).toBe(50);
  });

  it("same client_order_id sent 5x in parallel creates exactly one order", async () => {
    const body = { client_order_id: "cart-abc-123", order_details: cart(3) };
    const results = await Promise.all(Array.from({ length: 5 }, () => createOrder(body)));
    for (const r of results) expect(r.status).toBe(200);
    const nos = new Set(results.map((r) => r.headers["x-order-no"]));
    expect(nos.size).toBe(1);
    expect(await OrdMast.countDocuments({ comp_code: "C001" })).toBe(1);
    const ord_no = Number([...nos][0]);
    expect(await OrdTrxfile.countDocuments({ comp_code: "C001", ord_no })).toBe(3);
    expect(results.filter((r) => r.headers["x-order-duplicate"] === "1")).toHaveLength(4);
  });
});

describe("parallel updates", () => {
  it("5 parallel PUTs leave exactly one complete submitted version; losers get 409", async () => {
    const ord_no = await createOne();
    const payloads = Array.from({ length: 5 }, (_, k) => ({
      customer: { name: `Version ${k}` },
      items: Array.from({ length: k + 1 }, (_, i) => line({ code: `V${k}-${i}`, rate: 100 + k * 10 + i, qty: k + 1 })),
    }));
    const results = await Promise.all(payloads.map((p) => api().put(`/orders/${ord_no}`).set(appHeaders()).send(p)));

    const winners = [];
    results.forEach((r, k) => {
      expect([200, 409]).toContain(r.status);
      if (r.status === 200) winners.push(k);
    });
    expect(winners.length).toBeGreaterThanOrEqual(1);

    const master = await OrdMast.findOne({ comp_code: "C001", ord_no }).lean();
    const lines = await OrdTrxfile.find({ comp_code: "C001", ord_no }).sort({ line_no: 1 }).lean();
    expect(lines.length).toBeGreaterThan(0);

    // The final lines are exactly one payload's items, and that payload won.
    const k = Number(lines[0].item_code.split("-")[0].slice(1));
    expect(winners).toContain(k);
    expect(lines.map((l) => l.item_code)).toEqual(payloads[k].items.map((i) => i.item_code));
    expect(lines.map((l) => l.line_no)).toEqual(payloads[k].items.map((_, i) => i + 1));
    expect(master.act_name).toBe(`Version ${k}`);
    expect(master.line_count).toBe(lines.length);
    expect(paise(master.trx_total)).toBe(lines.reduce((s, l) => s + paise(l.trx_total), 0));
    expect(results[k].body.order.trx_total).toBe(master.trx_total);
    expect(master.edit_lock).toBeUndefined();
  });
});

describe("compensation on partial failure", () => {
  it("create: line insert failure returns 500 and leaves no OrdMast", async () => {
    vi.spyOn(OrdTrxfile, "insertMany").mockRejectedValueOnce(new Error("simulated insert failure"));
    const res = await createOrder({ order_details: cart(2) });
    expect(res.status).toBe(500);
    expect(await OrdMast.countDocuments({})).toBe(0);
    expect(await OrdTrxfile.countDocuments({})).toBe(0);
    // Next create works normally.
    const ok = await createOrder({ order_details: cart(2) });
    expect(ok.status).toBe(200);
  });

  it("update: line insert failure restores old lines and leaves master unchanged", async () => {
    const ord_no = await createOne();
    const before = await OrdMast.findOne({ comp_code: "C001", ord_no }).lean();
    const oldLines = await OrdTrxfile.find({ comp_code: "C001", ord_no }).sort({ line_no: 1 }).lean();

    vi.spyOn(OrdTrxfile, "insertMany").mockRejectedValueOnce(new Error("simulated insert failure"));
    const res = await api()
      .put(`/orders/${ord_no}`)
      .set(appHeaders())
      .send({ customer: { name: "Changed" }, items: [line({ code: "NEW", rate: 999, qty: 9 })] });
    expect(res.status).toBe(500);

    const after = await OrdMast.findOne({ comp_code: "C001", ord_no }).lean();
    const lines = await OrdTrxfile.find({ comp_code: "C001", ord_no }).sort({ line_no: 1 }).lean();
    const pick = (l) => ({ line_no: l.line_no, item_code: l.item_code, item_qty: l.item_qty, item_price: l.item_price, trx_total: l.trx_total });
    expect(lines.map(pick)).toEqual(oldLines.map(pick));
    for (const f of ["trx_total", "trx_netamount", "act_name", "line_count", "status_flag", "ord_date"]) {
      expect(after[f]).toEqual(before[f]);
    }
    expect(after.edit_lock).toBeUndefined();
  });
});

describe("per-user isolation (IDOR)", () => {
  it("user A cannot GET/PUT/DELETE user B's order", async () => {
    await seedUser({ comp_code: "C001", user_id: "U2", user_name: "rep2" });
    const bHeaders = appHeaders({ user_id: "U2", user_name: "rep2" });
    const ord_no = await createOne({ order_details: cart(2) }, bHeaders);

    const get = await api().get(`/orders/${ord_no}`).set(appHeaders());
    expect(get.status).toBe(404);
    const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send({ items: [line({ code: "X", rate: 1 })] });
    expect(put.status).toBe(404);
    const del = await api().delete(`/orders/${ord_no}`).set(appHeaders());
    expect(del.status).toBe(404);

    // B's order is untouched and still visible to B.
    expect(await OrdTrxfile.countDocuments({ comp_code: "C001", ord_no })).toBe(2);
    const own = await api().get(`/orders/${ord_no}`).set(bHeaders);
    expect(own.status).toBe(200);
    expect(own.body.items.map((i) => i.item_code)).toEqual(["I1", "I2"]);
  });
});

describe("full lifecycle app -> billing", () => {
  it("create, read, edit, pull, bill, then edits blocked; totals identical everywhere", async () => {
    const pdfCalls = stubPdf();
    const created = await createOrder({
      order_details: [line({ code: "A", rate: 33.33, tax: 18, disc: 2.5, qty: 3 }), line({ code: "B", rate: 7.1, tax: 5, qty: 7 })],
      customer: { code: "1001", name: "Cust One" },
    });
    expect(created.status).toBe(200);
    const ord_no = Number(created.headers["x-order-no"]);
    expect(pdfCalls).toHaveLength(1);
    const pdfTotal = pdfCalls[0].ordMast.trx_total;

    const detail = await api().get(`/orders/${ord_no}`).set(appHeaders());
    expect(detail.status).toBe(200);
    const detailTotal = detail.body.order.totals.trx_total;
    expect(detail.body.items).toHaveLength(2);

    const reports = await api().get("/order-reports").set(appHeaders());
    expect(reports.status).toBe(200);
    const row = reports.body.data.find((o) => o.ord_no === ord_no);
    expect(row).toBeTruthy();

    const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(putPayloadFromDetail(detail.body));
    expect(put.status).toBe(200);
    expect(put.body.order.trx_total).toBe(detailTotal);

    const pullMast = await api().get("/pull-ordermast").set(billing());
    expect(pullMast.status).toBe(200);
    const pulled = pullMast.body.data.find((o) => o.ord_no === ord_no);
    expect(pulled.trx_files).toHaveLength(2);

    const pullTrx = await api().get("/pull-ordertrxfile").set(billing());
    expect(pullTrx.status).toBe(200);
    const trxRows = pullTrx.body.data.filter((l) => l.ord_no === ord_no);
    expect(trxRows).toHaveLength(2);

    const bill = await api().post("/update-order-status").set(billing()).send({ ord_no, status_flag: "Y" });
    expect(bill.status).toBe(200);
    expect(bill.body.data).toEqual({ ord_no, new_status: "Y" });

    const putAfter = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(putPayloadFromDetail(detail.body));
    expect(putAfter.status).toBe(409);
    const delAfter = await api().delete(`/orders/${ord_no}`).set(appHeaders());
    expect(delAfter.status).toBe(409);
    expect(await OrdTrxfile.countDocuments({ comp_code: "C001", ord_no })).toBe(2);

    const lineSum = trxRows.reduce((s, l) => s + paise(l.trx_total), 0);
    const totals = {
      pdf: paise(pdfTotal),
      detail: paise(detailTotal),
      history: paise(row.trx_total),
      put: paise(put.body.order.trx_total),
      pullMast: paise(pulled.trx_total),
      pullMastLines: pulled.trx_files.reduce((s, l) => s + paise(l.trx_total), 0),
      pullTrxMast: paise(trxRows[0].order_mast.trx_total),
      pullTrxLines: lineSum,
    };
    expect(new Set(Object.values(totals)).size, JSON.stringify(totals)).toBe(1);

    const billedDetail = await api().get(`/orders/${ord_no}`).set(appHeaders());
    expect(billedDetail.body.order.status).toBe("BILLED");
    expect(paise(billedDetail.body.order.totals.trx_total)).toBe(totals.detail);
  });

  it("update-order-status rejects unknown flags and accepts lower-case", async () => {
    const ord_no = await createOne();
    const bad = await api().post("/update-order-status").set(billing()).send({ ord_no, status_flag: "X" });
    expect(bad.status).toBe(400);
    expect((await OrdMast.findOne({ comp_code: "C001", ord_no }).lean()).status_flag).toBe("N");

    const ok = await api().post("/update-order-status").set(billing()).send({ ord_no, status_flag: "y" });
    expect(ok.status).toBe(200);
    expect(ok.body.data.new_status).toBe("Y");

    const back = await api().post("/update-order-status").set(billing()).send({ ord_no, status_flag: "n" });
    expect(back.status).toBe(200);
    expect(back.body.data.new_status).toBe("N");

    const missing = await api().post("/update-order-status").set(billing()).send({ ord_no: 99999, status_flag: "Y" });
    expect(missing.status).toBe(404);
  });
});
