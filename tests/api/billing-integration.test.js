// Billing-program integration: status C and Y/C → N, main-shaped responses
// unless ?extended=1, the optional updated_at stale guard, and limit=1 paging.
import { describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("../../queues/itemSyncQueue.js", () => ({
  enqueueItemSyncBatch: vi.fn(async (items) => ({ batch_id: "batch-test-1", total_chunks: 1, total_items: items.length })),
  getBatchStatus: vi.fn(async (batch_id) => ({
    batch_id, status: "completed", total_chunks: 1, completed_chunks: 1, failed_chunks: 0, progress_pct: 100,
    total_items: 1, matched: 0, modified: 0, upserted: 1, errors: [], comp_codes: ["C001"], created_at: 1, updated_at: 2,
  })),
}));

import { useTestDb } from "../helpers/db.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import { seedTenant, seedCompany, seedItems, TEST_PASSWORD } from "../helpers/seed.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

useTestDb();

const billing = () => ({ Authorization: `Bearer ${billingToken()}` });
const sorted = (a) => [...a].sort();
const keysOf = (o) => sorted(Object.keys(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Exact key sets main (f7c64e5) returned for an app-created order --------
// OrdMast: main's create (controllers/cust.controller.js `orders`) + mongoose.
const BASE_ORDMAST = sorted([
  "_id", "comp_code", "ord_no", "ord_date", "ord_time", "act_code", "act_name", "act_phone",
  "act_address", "act_area", "act_type", "trx_total", "trx_netamount", "user_code", "status_flag",
  "createdAt", "updatedAt", "__v",
]);
const BASE_ORDTRX = sorted([
  "_id", "comp_code", "ord_no", "line_no", "ord_date", "item_code", "item_name", "item_qty", "item_mrp",
  "item_price", "item_tax", "item_disc", "item_cess", "trx_total", "status_flag", "createdAt", "updatedAt", "__v",
]);
const NEW_TRX_FIELDS = ["item_free", "item_offer", "item_netrate", "item_uom", "hsn_code"];
const PULL_TOP = sorted(["data", "next_last_id", "next_updated_since", "count"]);
// ---------------------------------------------------------------------------

async function placeOrder(extra = {}) {
  stubPdf();
  const res = await api()
    .post("/orders")
    .set(appHeaders())
    .send({
      client_order_id: `cid-${Math.random()}`,
      customer: { code: "1001", name: "Cust" },
      order_details: [
        { item_code: "I1", item_name: "Item 1", item_price1: 10, item_tax: 5, qty: 2, item_mrp: 12, free: 1, item_uom: "PCS", hsn_code: "1234" },
      ],
      ...extra,
    });
  expect(res.status).toBe(200);
  return Number(res.headers["x-order-no"]);
}

const setStatus = (ord_no, status_flag, extra = {}) =>
  api().post("/update-order-status").set(billing()).send({ ord_no, status_flag, ...extra });

const editPayload = (name = "Cust") => ({
  customer: { code: "1001", name },
  items: [{ item_code: "I1", item_name: "Item 1", item_price1: 10, item_tax: 5, qty: 3, item_mrp: 12 }],
});

beforeEach(async () => {
  await seedTenant("C001");
});

describe("1. status C and transitions", () => {
  it("accepts N, Y, C (trimmed, any case) and any transition; rejects the rest with msg + message", async () => {
    const ord_no = await placeOrder();
    for (const s of [" c ", "N", "y", "N", "C", "Y", "C", "n"]) {
      const res = await setStatus(ord_no, s);
      expect(res.status, s).toBe(200);
      expect(res.body.data.new_status).toBe(s.trim().toUpperCase());
    }
    for (const bad of ["X", "YES", "cancelled", "B"]) {
      const res = await setStatus(ord_no, bad);
      expect(res.status, bad).toBe(400);
      expect(res.body.msg).toBe("status_flag must be N, Y or C");
      expect(res.body.message).toBe(res.body.msg);
    }
    const missing = await api().post("/update-order-status").set(billing()).send({ ord_no });
    expect(missing.status).toBe(400);
    expect(missing.body.msg).toBeTruthy();
    expect((await OrdMast.findOne({ ord_no }).lean()).status_flag).toBe("N");
  });

  it("cancelled orders: app edit/delete → 409 'Cancelled in the billing software'; detail says CANCELLED", async () => {
    const ord_no = await placeOrder();
    expect((await setStatus(ord_no, "C")).status).toBe(200);

    const detail = await api().get(`/orders/${ord_no}`).set(appHeaders());
    expect(detail.body.order.status).toBe("CANCELLED");

    const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayload("Changed"));
    expect(put.status).toBe(409);
    expect(put.body.message).toBe("Cancelled in the billing software");
    expect(put.body.msg).toBe(put.body.message);

    const del = await api().delete(`/orders/${ord_no}`).set(appHeaders());
    expect(del.status).toBe(409);
    expect(del.body.message).toBe("Cancelled in the billing software");
    expect(await OrdMast.countDocuments({ ord_no })).toBe(1);
  });

  for (const from of ["Y", "C"]) {
    it(`${from} → N lets the rep edit again`, async () => {
      const ord_no = await placeOrder();
      await setStatus(ord_no, from);
      expect((await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayload())).status).toBe(409);
      expect((await setStatus(ord_no, "N")).status).toBe(200);
      const detail = await api().get(`/orders/${ord_no}`).set(appHeaders());
      expect(detail.body.order.status).toBe("PENDING");
      const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayload("Again"));
      expect(put.status).toBe(200);
      expect((await api().delete(`/orders/${ord_no}`).set(appHeaders())).status).toBe(200);
    });
  }

  it("pending-orders returns only N", async () => {
    const a = await placeOrder();
    const b = await placeOrder();
    const c = await placeOrder();
    await setStatus(b, "Y");
    await setStatus(c, "C");
    const res = await api().get("/pending-orders").set(billing());
    expect(res.body.data.map((d) => d.ord_no)).toEqual([a]);
  });

  it("order-reports: cancelled listed but not in subtotals; pending/billed filters exclude it", async () => {
    const n = await placeOrder(); // 21.00 each
    const y = await placeOrder();
    const c = await placeOrder();
    await setStatus(y, "Y");
    await setStatus(c, "C");
    const total = (await OrdMast.findOne({ ord_no: n }).lean()).trx_total;

    const all = await api().get("/order-reports").set(appHeaders()).query({ limit: 50 });
    expect(all.status).toBe(200);
    expect(all.body.data.map((d) => d.ord_no).sort()).toEqual([n, y, c].sort());
    expect(all.body.data.find((d) => d.ord_no === c).status_flag).toBe("C");
    expect(all.body.pagination.total).toBe(3);
    expect(all.body.subtotal.count).toBe(2);
    expect(all.body.subtotal.trx_total).toBeCloseTo(total * 2, 2);

    const pending = await api().get("/order-reports").set(appHeaders()).query({ pending: "true" });
    expect(pending.body.data.map((d) => d.ord_no)).toEqual([n]);
    expect(pending.body.subtotal.count).toBe(1);

    const billed = await api().get("/order-reports").set(appHeaders()).query({ billed: "true" });
    expect(billed.body.data.map((d) => d.ord_no)).toEqual([y]);

    const both = await api().get("/order-reports").set(appHeaders()).query({ pending: "true", billed: "true" });
    expect(both.body.data.map((d) => d.ord_no).sort()).toEqual([n, y].sort());

    const onlyC = await api().get("/order-reports").set(appHeaders()).query({ status: "C" });
    expect(onlyC.body.data.map((d) => d.ord_no)).toEqual([c]);
    expect(onlyC.body.subtotal.count).toBe(0);
    expect(onlyC.body.subtotal.trx_total).toBe(0);
  });
});

describe("2. billing responses keep main's shape unless extended=1", () => {
  it("pull-ordermast: exact base keys by default; extended adds the new fields", async () => {
    await placeOrder();
    const res = await api().get("/pull-ordermast").set(billing());
    expect(keysOf(res.body)).toEqual(PULL_TOP);
    const doc = res.body.data[0];
    const { trx_files, ...mast } = doc;
    expect(keysOf(mast)).toEqual(BASE_ORDMAST);
    expect(keysOf(trx_files[0])).toEqual(BASE_ORDTRX);

    const ext = await api().get("/pull-ordermast").set(billing()).query({ extended: 1 });
    expect(keysOf(ext.body)).toEqual(PULL_TOP);
    const { trx_files: extLines, ...extMast } = ext.body.data[0];
    expect(Object.keys(extMast)).toEqual(expect.arrayContaining([...BASE_ORDMAST, "line_count", "client_order_id"]));
    expect(Object.keys(extMast)).not.toContain("edit_lock");
    expect(Object.keys(extLines[0])).toEqual(expect.arrayContaining([...BASE_ORDTRX, ...NEW_TRX_FIELDS]));
    expect(extLines[0].item_free).toBe(1);
  });

  it("pull-ordertrxfile: exact base keys by default; extended includes item_free", async () => {
    await placeOrder();
    const res = await api().get("/pull-ordertrxfile").set(billing());
    expect(keysOf(res.body)).toEqual(PULL_TOP);
    const { order_mast, ...line } = res.body.data[0];
    expect(keysOf(line)).toEqual(BASE_ORDTRX);
    expect(keysOf(order_mast)).toEqual(BASE_ORDMAST);

    const ext = await api().get("/pull-ordertrxfile").set(billing()).query({ extended: "1" });
    const { order_mast: extMast, ...extLine } = ext.body.data[0];
    expect(Object.keys(extLine)).toEqual(expect.arrayContaining([...BASE_ORDTRX, ...NEW_TRX_FIELDS]));
    expect(extLine.item_free).toBe(1);
    expect(extLine.item_uom).toBe("PCS");
    expect(Object.keys(extMast)).toEqual(expect.arrayContaining(BASE_ORDMAST));
  });

  it("pull with a full page extended over a tie group keeps the base shape", async () => {
    await placeOrder();
    await placeOrder();
    const t = new Date("2026-01-01T00:00:00.000Z");
    await OrdMast.collection.updateMany({}, { $set: { updatedAt: t } });
    await OrdTrxfile.collection.updateMany({}, { $set: { updatedAt: t } });
    for (const path of ["/pull-ordermast", "/pull-ordertrxfile"]) {
      const res = await api().get(path).set(billing()).query({ updated_since: "2025-01-01T00:00:00.000Z", limit: 1 });
      expect(res.body.count, path).toBe(2);
      for (const d of res.body.data) {
        const { trx_files, order_mast, ...rest } = d;
        expect(keysOf(rest)).toEqual(path === "/pull-ordermast" ? BASE_ORDMAST : BASE_ORDTRX);
      }
    }
  });

  it("pending-orders: exact base keys by default (empty and non-empty); extended is a superset", async () => {
    const empty = await api().get("/pending-orders").set(billing());
    expect(keysOf(empty.body)).toEqual(sorted(["message", "data"]));
    await placeOrder();
    const res = await api().get("/pending-orders").set(billing());
    expect(keysOf(res.body)).toEqual(sorted(["message", "count", "data"]));
    expect(keysOf(res.body.data[0])).toEqual(BASE_ORDMAST);
    const ext = await api().get("/pending-orders").set(billing()).query({ extended: 1 });
    expect(Object.keys(ext.body.data[0])).toEqual(expect.arrayContaining([...BASE_ORDMAST, "line_count"]));
  });

  it("update-order-status, login, sync and delete routes: exact base keys", async () => {
    const ord_no = await placeOrder();
    const st = await setStatus(ord_no, "Y");
    expect(keysOf(st.body)).toEqual(sorted(["message", "data"]));
    expect(keysOf(st.body.data)).toEqual(sorted(["ord_no", "new_status"]));

    const login = await api().post("/billing-admin-sec").send({ user_name: "rep1", user_password: TEST_PASSWORD });
    expect(keysOf(login.body)).toEqual(sorted(["token", "user"]));
    expect(keysOf(login.body.user)).toEqual(sorted(["role", "comp_code", "user_id", "user_name", "user_type"]));

    const cust = await api().post("/sync-custmast").set(billing()).send([{ comp_code: "C001", cust_code: "2001", cust_name: "S" }]);
    expect(keysOf(cust.body)).toEqual(sorted(["message", "details"]));
    expect(keysOf(cust.body.details)).toEqual(sorted(["matched", "modified", "upserted"]));

    const item = await api().post("/sync-itemmast").set(billing()).send([{ comp_code: "C001", item_code: "X1", item_name: "S" }]);
    expect(keysOf(item.body)).toEqual(sorted(["message", "batch_id", "details", "status_url"]));
    expect(keysOf(item.body.details)).toEqual(sorted(["received", "queued", "invalid", "total_chunks"]));

    const ss = await api().get("/sync-status/batch-test-1").set(billing());
    expect(keysOf(ss.body)).toEqual(sorted([
      "batch_id", "status", "total_chunks", "completed_chunks", "failed_chunks", "progress_pct",
      "total_items", "matched", "modified", "upserted", "errors", "created_at", "updated_at",
    ]));

    await seedItems("C001", [{ item_code: "D1", item_name: "Del" }]);
    const delItem = await api().post("/deleteitemmast").set(billing()).send({ comp_code: " C001 " });
    expect(delItem.status).toBe(200);
    expect(keysOf(delItem.body)).toEqual(sorted(["message", "deletedCount"]));
    const delComp = await api().post("/deletecompmast").set(billing()).send({ comp_code: "C001" });
    expect(keysOf(delComp.body)).toEqual(sorted(["message", "deletedCount"]));
    const none = await api().post("/deletecompmast").set(billing()).send({ comp_code: "C001" });
    expect(none.status).toBe(404);
    expect(none.body.msg).toBe(none.body.message);
  });

  it("billing error bodies carry both msg and message", async () => {
    const checks = [
      api().get("/pull-ordermast").set(billing()).query({ updated_since: "nope" }),
      api().get("/pull-ordertrxfile").set(billing()).query({ last_id: "nope" }),
      api().post("/update-order-status").set(billing()).send({ status_flag: "Y" }),
      api().post("/update-order-status").set(billing()).send({ ord_no: 999, status_flag: "Y" }),
      api().post("/delete-all-itemmast").set(billing()).send({}),
      api().post("/delete-all-custmast").set(billing()).send({ comp_code: "C002" }),
    ];
    for (const res of await Promise.all(checks)) {
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.body.msg, JSON.stringify(res.body)).toBeTruthy();
      expect(res.body.message).toBe(res.body.msg);
    }
  });
});

describe("4. optional updated_at stale guard", () => {
  const pulledUpdatedAt = async (ord_no) => {
    const res = await api().get("/pull-ordermast").set(billing());
    return res.body.data.find((d) => d.ord_no === ord_no).updatedAt;
  };

  it("matching updated_at → billed", async () => {
    const ord_no = await placeOrder();
    const updated_at = await pulledUpdatedAt(ord_no);
    const res = await setStatus(ord_no, "Y", { updated_at });
    expect(res.status).toBe(200);
    expect((await OrdMast.findOne({ ord_no }).lean()).status_flag).toBe("Y");
  });

  it("an app edit (header only, or lines) after the pull changes updatedAt → 409, status unchanged", async () => {
    for (const kind of ["header", "lines"]) {
      const ord_no = await placeOrder();
      const updated_at = await pulledUpdatedAt(ord_no);
      await sleep(5);
      const payload = kind === "header" ? { ...editPayload("Renamed"), items: [{ ...editPayload().items[0], qty: 2 }] } : editPayload();
      expect((await api().put(`/orders/${ord_no}`).set(appHeaders()).send(payload)).status).toBe(200);
      const after = await pulledUpdatedAt(ord_no);
      expect(after, kind).not.toBe(updated_at);

      const res = await setStatus(ord_no, "Y", { updated_at });
      expect(res.status, kind).toBe(409);
      expect(res.body.message).toBe("This order was changed after you pulled it. Pull again before billing.");
      expect(res.body.msg).toBe(res.body.message);
      expect((await OrdMast.findOne({ ord_no }).lean()).status_flag).toBe("N");

      expect((await setStatus(ord_no, "Y", { updated_at: after })).status).toBe(200);
    }
  });

  it("stale by one millisecond → 409; unknown order with updated_at → 404; bad date → 400", async () => {
    const ord_no = await placeOrder();
    const updated_at = await pulledUpdatedAt(ord_no);
    const off = new Date(new Date(updated_at).getTime() + 1).toISOString();
    expect((await setStatus(ord_no, "Y", { updated_at: off })).status).toBe(409);
    expect((await setStatus(9999, "Y", { updated_at })).status).toBe(404);
    expect((await setStatus(ord_no, "Y", { updated_at: "not-a-date" })).status).toBe(400);
    expect((await OrdMast.findOne({ ord_no }).lean()).status_flag).toBe("N");
  });

  it("no updated_at → billed (today's behaviour)", async () => {
    const ord_no = await placeOrder();
    await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayload("X"));
    expect((await setStatus(ord_no, "Y")).status).toBe(200);
    expect((await setStatus(ord_no, "N", { updated_at: "" })).status).toBe(200);
  });
});

describe("6. paging with limit=1 and limit=1000 over tied timestamps", () => {
  const N = 230;
  const LINES = 150;
  const BASE = Date.UTC(2026, 0, 1);

  async function seedTied() {
    // C001 is already seeded by beforeEach (comp_code is unique in CompMast).
    // ranks 0..59 share ONE timestamp; the rest come in tie groups of 7.
    const order = Array.from({ length: N }, (_, i) => (i * 97) % N); // _id order != time order
    const docs = order.map((r, i) => {
      const t = new Date(r < 60 ? BASE : BASE + 1000 + Math.floor((r - 60) / 7) * 1000);
      return { _id: new mongoose.Types.ObjectId(), comp_code: "C001", ord_no: i + 1, status_flag: "N", createdAt: t, updatedAt: t };
    });
    await OrdMast.collection.insertMany(docs);
    const lines = Array.from({ length: LINES }, (_, i) => {
      const t = new Date(BASE + Math.floor(((i * 61) % LINES) / 40) * 1000);
      return { comp_code: "C001", ord_no: Math.floor(i / 3) + 1, line_no: (i % 3) + 1, createdAt: t, updatedAt: t };
    });
    await OrdTrxfile.collection.insertMany(lines);
  }

  async function walk(path, style, limit) {
    const seen = new Set();
    let last_id = "";
    let updated_since = style === "last_id" ? "" : new Date(0).toISOString();
    let prev = null;
    for (let requests = 0; ; requests++) {
      expect(requests).toBeLessThan(N * 3); // the walk ends
      const q = { limit };
      if (style !== "last_id") q.updated_since = updated_since;
      if (style !== "updated_since" && last_id) q.last_id = last_id;
      const res = await api().get(path).set(billing()).query(q);
      expect(res.status).toBe(200);
      for (const d of res.body.data) seen.add(String(d._id));
      if (res.body.count < limit) break; // short page: done for now
      const cursor = `${res.body.next_updated_since}|${res.body.next_last_id}`;
      expect(cursor, "cursor advances").not.toBe(prev);
      prev = cursor;
      last_id = res.body.next_last_id;
      if (style !== "last_id") updated_since = res.body.next_updated_since;
    }
    return seen.size;
  }

  it("0 skipped, cursor always advances, walk ends — every style, both endpoints", async () => {
    await seedTied();
    for (const limit of [1, 1000]) {
      for (const style of ["updated_since", "last_id", "both"]) {
        expect(await walk("/pull-ordermast", style, limit), `ordermast ${style} ${limit}`).toBe(N);
        expect(await walk("/pull-ordertrxfile", style, limit), `ordertrxfile ${style} ${limit}`).toBe(LINES);
      }
    }
  }, 120000);
});
