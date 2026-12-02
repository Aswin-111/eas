// Billing-software order endpoints on real data: paging with updated_since +
// last_id across equal timestamps, the default (old) response shape,
// extended=1, status N→Y→C and Y→N, and the stale updated_at guard.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { CFG, app, billing, db, closeDb, record, uid, sortedKeys } from "./lib.js";

afterAll(closeDb);

// Exact key sets the original handlers (f7c64e5) returned for an app-created
// order; same lists as tests/api/billing-integration.test.js.
const BASE_ORDMAST = [
  "_id", "comp_code", "ord_no", "ord_date", "ord_time", "act_code", "act_name", "act_phone",
  "act_address", "act_area", "act_type", "trx_total", "trx_netamount", "user_code", "status_flag",
  "createdAt", "updatedAt", "__v",
].sort();
const BASE_ORDTRX = [
  "_id", "comp_code", "ord_no", "line_no", "ord_date", "item_code", "item_name", "item_qty", "item_mrp",
  "item_price", "item_tax", "item_disc", "item_cess", "trx_total", "status_flag", "createdAt", "updatedAt", "__v",
].sort();
const NEW_TRX_FIELDS = ["item_free", "item_offer", "item_netrate", "item_uom", "hsn_code"];
const PULL_TOP = ["data", "next_last_id", "next_updated_since", "count"].sort();

let since; // ISO time just before this file's orders
const created = [];

async function placeOrder(nLines, custCode) {
  const s = await app();
  const items = (await s.post("/shopdetails", { page: 3, limit: 20 })).body.data.slice(0, nLines);
  const res = await s.call("POST", "/orders", {
    raw: true,
    body: {
      client_order_id: uid("e2e-bs"),
      customer: { code: custCode },
      order_details: items.map((i, k) => ({ item_code: i.item_code, item_name: i.item_name, item_price1: 10 + k, item_tax: 5, qty: 1 + k, free: k % 2, item_mrp: 20 })),
    },
  });
  expect(res.status).toBe(200);
  const ord_no = Number(res.headers.get("x-order-no"));
  created.push(ord_no);
  return ord_no;
}

/** Pull every page with both cursors; returns the rows in order. */
async function pullAll(path, limit, extra = {}) {
  const b = await billing();
  const rows = [];
  let last_id;
  let updated_since = since;
  for (let guard = 0; guard < 10000; guard++) {
    const r = await b.get(path, { limit, updated_since, last_id, ...extra });
    expect(r.status).toBe(200);
    // BILLING_INTEGRATION.md §3: the first page (updated_since alone) may
    // finish a group of equal timestamps; with both cursors never above limit.
    if (last_id) expect(r.body.data.length, "a page never exceeds limit with both cursors").toBeLessThanOrEqual(limit);
    rows.push(...r.body.data);
    if (r.body.data.length < limit || r.body.count === 0) break;
    last_id = r.body.next_last_id;
    updated_since = r.body.next_updated_since;
  }
  return rows;
}

let cashCode;

beforeAll(async () => {
  const s = await app();
  cashCode = (await s.get("/allcust", { name: "CASH", limit: 20 })).body.users[0].cust_code;
  since = new Date(Date.now() - 1).toISOString();
  // Orders with several lines: a line batch is saved in one insert, so lines
  // share one updatedAt (equal-timestamp groups); parallel creates add more.
  for (let i = 0; i < 4; i++) await placeOrder(6, cashCode);
  await Promise.all(Array.from({ length: 8 }, () => placeOrder(3, cashCode)));
});

describe("billing software: order pulls on real data", () => {
  it("updated_since + last_id paging over equal timestamps: no misses, no repeats (limits 1, 2, 5)", async () => {
    const d = await db();
    const q = { comp_code: CFG.comp, updatedAt: { $gt: new Date(since) } };
    const mastIds = (await d.collection("ordmasts").find(q, { projection: { _id: 1 } }).toArray()).map((x) => String(x._id)).sort();
    const lineIds = (await d.collection("ordtrxfiles").find(q, { projection: { _id: 1 } }).toArray()).map((x) => String(x._id)).sort();
    // The data really has ties (otherwise this proves nothing).
    const ties = await d.collection("ordtrxfiles").aggregate([
      { $match: q }, { $group: { _id: "$updatedAt", n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }, { $count: "groups" },
    ]).toArray();
    const tieGroups = ties[0]?.groups || 0;
    expect(tieGroups, "line rows share timestamps").toBeGreaterThan(0);
    const mastTies = (await d.collection("ordmasts").aggregate([
      { $match: q }, { $group: { _id: "$updatedAt", n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }, { $count: "groups" },
    ]).toArray())[0]?.groups || 0;

    for (const limit of [1, 2, 5]) {
      const masts = (await pullAll("/pull-ordermast", limit)).map((r) => String(r._id));
      expect(masts.length, `ordermast limit ${limit}: no repeats`).toBe(new Set(masts).size);
      expect([...masts].sort(), `ordermast limit ${limit}: no misses`).toEqual(mastIds);
      const lines = (await pullAll("/pull-ordertrxfile", limit)).map((r) => String(r._id));
      expect(lines.length, `ordertrxfile limit ${limit}: no repeats`).toBe(new Set(lines).size);
      expect([...lines].sort(), `ordertrxfile limit ${limit}: no misses`).toEqual(lineIds);
    }
    record("billing_software", { orders_created: created.length, order_lines: lineIds.length, line_tie_groups: tieGroups, header_tie_groups: mastTies });
  });

  it("default response shape is unchanged; extended=1 adds the new fields", async () => {
    const b = await billing();
    const mast = await b.get("/pull-ordermast", { updated_since: since, limit: 3 });
    expect(sortedKeys(mast.body)).toEqual(PULL_TOP);
    for (const row of mast.body.data) {
      const { trx_files, ...m } = row;
      expect(sortedKeys(m)).toEqual(BASE_ORDMAST);
      for (const l of trx_files) expect(sortedKeys(l)).toEqual(BASE_ORDTRX);
    }
    const trx = await b.get("/pull-ordertrxfile", { updated_since: since, limit: 5 });
    expect(sortedKeys(trx.body)).toEqual(PULL_TOP);
    for (const row of trx.body.data) {
      const { order_mast, ...l } = row;
      expect(sortedKeys(l)).toEqual(BASE_ORDTRX);
      expect(sortedKeys(order_mast)).toEqual(BASE_ORDMAST);
    }
    const pend = await b.get("/pending-orders");
    expect(sortedKeys(pend.body)).toEqual(["count", "data", "message"]);
    for (const row of pend.body.data.slice(0, 20)) expect(sortedKeys(row)).toEqual(BASE_ORDMAST);

    const ext = await b.get("/pull-ordermast", { updated_since: since, limit: 3, extended: 1 });
    const { trx_files, ...em } = ext.body.data[0];
    expect(Object.keys(em)).toEqual(expect.arrayContaining([...BASE_ORDMAST, "line_count", "client_order_id", "user_name"]));
    expect(Object.keys(trx_files[0])).toEqual(expect.arrayContaining([...BASE_ORDTRX, ...NEW_TRX_FIELDS]));
    expect(em.line_count).toBe(trx_files.length);
    const extTrx = await b.get("/pull-ordertrxfile", { updated_since: since, limit: 6, extended: "1" });
    const withFree = extTrx.body.data.find((l) => l.item_free === 1);
    expect(withFree, "free qty visible with extended=1").toBeTruthy();
    expect(Object.keys(extTrx.body.data[0].order_mast)).toEqual(expect.arrayContaining(BASE_ORDMAST));
  });

  it("status N→Y→C and Y→N; pending-orders lists only N; billed orders are locked for the rep", async () => {
    const b = await billing();
    const s = await app();
    const ord_no = created[0];
    const setStatus = (status_flag, extra = {}) => b.post("/update-order-status", { ord_no, status_flag, ...extra });
    const pendingNos = async () => (await b.get("/pending-orders")).body.data.map((o) => o.ord_no);

    expect(await pendingNos()).toContain(ord_no);
    const y = await setStatus("Y");
    expect(y.status).toBe(200);
    expect(sortedKeys(y.body)).toEqual(["data", "message"]);
    expect(y.body.data).toEqual({ ord_no, new_status: "Y" });
    expect(await pendingNos()).not.toContain(ord_no);
    const detail = (await s.get(`/orders/${ord_no}`)).body;
    const edit = await s.put(`/orders/${ord_no}`, { ord_date: detail.order.ord_date, ord_time: detail.order.ord_time, customer: detail.order.customer, items: detail.items.map((i) => ({ ...i, qty: i.qty + 1 })) });
    expect(edit.status, "rep cannot edit a billed order").not.toBe(200);

    expect((await setStatus("C")).body.data.new_status).toBe("C");
    expect((await setStatus("N")).body.data.new_status).toBe("N");
    expect(await pendingNos()).toContain(ord_no);
    expect((await setStatus("Y")).body.data.new_status).toBe("Y");
    expect((await setStatus("n")).body.data.new_status).toBe("N"); // trimmed + uppercased
    expect((await setStatus("X")).status).toBe(400);
  });

  it("a stale updated_at is refused (409) and changes nothing; the fresh one works", async () => {
    const b = await billing();
    const s = await app();
    const ord_no = created[1];
    const pulled = (await b.get("/pull-ordermast", { updated_since: since, limit: 100 })).body.data.find((o) => o.ord_no === ord_no);
    expect(pulled).toBeTruthy();
    // The rep edits the order after the pull.
    const detail = (await s.get(`/orders/${ord_no}`)).body;
    const put = await s.put(`/orders/${ord_no}`, { ord_date: detail.order.ord_date, ord_time: detail.order.ord_time, customer: detail.order.customer, items: detail.items.map((i) => ({ ...i, qty: i.qty + 1 })) });
    expect(put.status).toBe(200);
    const stale = await b.post("/update-order-status", { ord_no, status_flag: "Y", updated_at: pulled.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.message).toBe(stale.body.msg);
    const still = (await b.get("/pending-orders")).body.data.find((o) => o.ord_no === ord_no);
    expect(still?.status_flag).toBe("N");
    const fresh = (await b.get("/pull-ordermast", { updated_since: since, limit: 100 })).body.data.find((o) => o.ord_no === ord_no);
    const ok = await b.post("/update-order-status", { ord_no, status_flag: "Y", updated_at: fresh.updatedAt });
    expect(ok.status).toBe(200);
  });
});
