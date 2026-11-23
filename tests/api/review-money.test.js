// Independent-review findings RM1–RM4, RM6 (see review_findings.md).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useTestDb } from "../helpers/db.js";
import { seedTenant } from "../helpers/seed.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

useTestDb();

// Old APK (ezbiz@7a4ecaf) cart line: only checks quantity is not empty.
const oldLine = (code, rate, tax, qty, free = 0) => {
  const t = rate - rate * 0 / 100;
  return {
    item_code: code, item_name: code, item_price1: rate, item_tax: tax, item_disc: 0,
    item_mrp: 0, qty, free, offer: "", netrate: rate + rate * tax / 100,
    subtotal: Number(((t + t * tax / 100) * qty).toFixed(2)),
  };
};

const createOrder = (lines) =>
  api().post("/orders").set(appHeaders()).send({ customer: { code: "1", name: "C" }, order_details: lines });
const getOrder = (n) => api().get(`/orders/${n}`).set(appHeaders());
const putBody = (detail, items) => ({
  ord_date: detail.order.ord_date, ord_time: detail.order.ord_time, customer: detail.order.customer, items,
});

beforeEach(async () => {
  stubPdf();
  await seedTenant("C001");
});
afterEach(() => vi.restoreAllMocks());

describe("RM1: old APK compatibility for zero-quantity (free-only) lines", () => {
  it("create accepts a free-only line (qty 0, free 5) as a zero-amount line", async () => {
    const res = await createOrder([oldLine("I1", 100, 18, 2), oldLine("I2", 50, 5, 0, 5)]);
    expect(res.status).toBe(200);
    const detail = (await getOrder(1)).body;
    expect(detail.items[1]).toMatchObject({ qty: 0, free: 5, total: 0 });
    expect(detail.order.totals.trx_total).toBe(236);
  });
  it("old edit PUT with a zero-quantity line is accepted", async () => {
    await createOrder([oldLine("I1", 100, 18, 2)]);
    const detail = (await getOrder(1)).body;
    const res = await api().put("/orders/1").set(appHeaders()).send(putBody(detail, [
      { item_code: "I1", item_name: "I1", qty: 2, price: 100, tax: 18, discount: 0, cess: 0, mrp: 0 },
      { item_code: "I2", item_name: "I2", qty: 0, price: 50, tax: 5, discount: 0, cess: 0, mrp: 0 },
    ]));
    expect(res.status).toBe(200);
    expect(res.body.order.trx_total).toBe(236);
  });
  it("negative quantity is still rejected", async () => {
    const res = await createOrder([oldLine("I1", 100, 18, -1)]);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/quantity/);
  });
});

describe("RM2: billing landing mid-edit cannot be overwritten", () => {
  it("if the order is billed between line rewrite and header update → 409, old lines restored, header untouched", async () => {
    await createOrder([oldLine("I1", 100, 18, 2)]);
    const detail = (await getOrder(1)).body;
    const realInsert = OrdTrxfile.insertMany.bind(OrdTrxfile);
    vi.spyOn(OrdTrxfile, "insertMany").mockImplementationOnce(async (docs, opts) => {
      const out = await realInsert(docs, opts);
      await OrdMast.updateOne({ comp_code: "C001", ord_no: 1 }, { $set: { status_flag: "Y" } }); // VB6 bills now
      return out;
    });
    const res = await api().put("/orders/1").set(appHeaders()).send(putBody(detail, [
      { item_code: "I1", item_name: "I1", qty: 10, price: 100, tax: 18, discount: 0, cess: 0, mrp: 0 },
    ]));
    expect(res.status).toBe(409);
    const master = await OrdMast.findOne({ comp_code: "C001", ord_no: 1 }).lean();
    expect(master).toMatchObject({ status_flag: "Y", trx_total: 236 });
    const lines = await OrdTrxfile.find({ comp_code: "C001", ord_no: 1 }).lean();
    expect(lines.map((l) => [l.item_qty, l.trx_total])).toEqual([[2, 236]]);
  });
});

describe("RM3: an expired lock taken over by another device is never clobbered", () => {
  it("A's late header update fails → 409 and B's lines stay", async () => {
    await createOrder([oldLine("I1", 100, 18, 2)]);
    const detail = (await getOrder(1)).body;
    const realInsert = OrdTrxfile.insertMany.bind(OrdTrxfile);
    vi.spyOn(OrdTrxfile, "insertMany").mockImplementationOnce(async (docs, opts) => {
      await realInsert(docs, opts);
      // A's lock expired; device B takes over and saves its own version.
      await OrdMast.updateOne({ comp_code: "C001", ord_no: 1 }, { $set: { edit_lock: "device-B", trx_total: 590, line_count: 1 } });
      await OrdTrxfile.deleteMany({ comp_code: "C001", ord_no: 1 });
      return realInsert([{ comp_code: "C001", ord_no: 1, line_no: 1, item_code: "B", item_qty: 5, item_price: 100, item_tax: 18, trx_total: 590 }]);
    });
    const res = await api().put("/orders/1").set(appHeaders()).send(putBody(detail, [
      { item_code: "I1", item_name: "I1", qty: 3, price: 100, tax: 18, discount: 0, cess: 0, mrp: 0 },
    ]));
    expect(res.status).toBe(409);
    const lines = await OrdTrxfile.find({ comp_code: "C001", ord_no: 1 }).lean();
    expect(lines.map((l) => l.item_code)).toEqual(["B"]);
    expect((await OrdMast.findOne({ ord_no: 1 }).lean()).trx_total).toBe(590);
  });
});

describe("RM4: huge but individually valid values → 400, not 500", () => {
  it("rate 1e9 × qty 1e7", async () => {
    const res = await createOrder([{ item_code: "X", qty: 1e7, item_price1: 1e9, item_tax: 0, item_disc: 0 }]);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/too large/);
  });
});

describe("RM6: create keeps main's header fields (no trx_disc on create)", () => {
  it("created order has no trx_disc, like main", async () => {
    await createOrder([{ ...oldLine("I1", 100, 18, 2), item_disc: 10 }]);
    const master = await OrdMast.findOne({ comp_code: "C001", ord_no: 1 }).lean();
    expect(master.trx_disc).toBeUndefined();
  });
});
