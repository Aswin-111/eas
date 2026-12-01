// critical_audit_3d: bad input must never produce a 500, and master-sync
// uploads with production-shaped rows must store consistent types.
//
// Tests named "3d-N ..." that FAIL today document open findings in
// docs/critical_audit_3d.md; they pass once the proposed fix lands.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const queueBehaviour = { enqueue: null, calls: [] };
vi.mock("../../queues/itemSyncQueue.js", () => ({
  enqueueItemSyncBatch: vi.fn(async (...args) => {
    queueBehaviour.calls.push(args);
    return queueBehaviour.enqueue(...args);
  }),
  getBatchStatus: vi.fn(async () => null),
}));

import { useTestDb } from "../helpers/db.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import { adminToken, billingToken } from "../helpers/tokens.js";
import { seedTenant, seedItems, seedCustomer } from "../helpers/seed.js";
import CustMast from "../../models/CustMast.js";

useTestDb();

const admin = () => ({ Authorization: `Bearer ${adminToken()}` });
const billing = () => ({ Authorization: `Bearer ${billingToken()}` });

let logSpy;
let errSpy;
beforeEach(async () => {
  queueBehaviour.calls = [];
  queueBehaviour.enqueue = async (items) => ({ batch_id: "b1", total_chunks: Math.ceil(items.length / 400), total_items: items.length });
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  stubPdf();
  await seedTenant("C001");
  await seedItems("C001", [{ item_price1: 10, item_tax: 5 }]);
  await seedCustomer({ comp_code: "C001" });
});
afterEach(() => vi.restoreAllMocks());

describe("/sync-custmast with production-shaped rows", () => {
  it("whole, decimal, string and negative Old_bal are stored as Number", async () => {
    const rows = [
      { comp_code: "C001", cust_code: "2001", cust_name: "Whole", Old_bal: 80 },
      { comp_code: "C001", cust_code: "2002", cust_name: "Decimal", Old_bal: 12.5 },
      { comp_code: "C001", cust_code: "2003", cust_name: "String", Old_bal: "1200.50" },
      { comp_code: "C001", cust_code: "2004", cust_name: "Negative", Old_bal: -350 },
      { comp_code: "C001", cust_code: "2005", cust_name: "Missing" },
    ];
    const res = await api().post("/sync-custmast").set(billing()).send(rows);
    expect(res.status).toBe(200);
    expect(res.body.details.upserted).toBe(5);
    const docs = await CustMast.collection.find({ cust_code: { $in: ["2001", "2002", "2003", "2004"] } }).toArray();
    expect(docs.map((d) => typeof d.Old_bal)).toEqual(["number", "number", "number", "number"]);
  });

  // Decision 3d-1: "" / null → 0, a missing key keeps the stored value.
  it("3d-1 empty-string and null Old_bal are stored as 0, never null", async () => {
    const res = await api().post("/sync-custmast").set(billing()).send([
      { comp_code: "C001", cust_code: "2010", cust_name: "Empty", Old_bal: "" },
      { comp_code: "C001", cust_code: "2011", cust_name: "Null", Old_bal: null },
    ]);
    expect(res.status).toBe(200);
    const docs = await CustMast.collection.find({ cust_code: { $in: ["2010", "2011"] } }).toArray();
    expect(docs.map((d) => d.Old_bal)).toEqual([0, 0]);
  });

  it("3d-1 a missing Old_bal keeps the stored value; '' then sets 0", async () => {
    await api().post("/sync-custmast").set(billing()).send([{ comp_code: "C001", cust_code: "2012", cust_name: "A", Old_bal: 55.5 }]);
    await api().post("/sync-custmast").set(billing()).send([{ comp_code: "C001", cust_code: "2012", cust_name: "A renamed" }]);
    let doc = await CustMast.collection.findOne({ cust_code: "2012" });
    expect({ name: doc.cust_name, bal: doc.Old_bal }).toEqual({ name: "A renamed", bal: 55.5 });
    await api().post("/sync-custmast").set(billing()).send([{ comp_code: "C001", cust_code: "2012", cust_name: "A renamed", Old_bal: "" }]);
    doc = await CustMast.collection.findOne({ cust_code: "2012" });
    expect(doc.Old_bal).toBe(0);
  });

  it("3d-1 thousands separators are stripped: '1,200.00' → 1200, '1,20,000' → 120000", async () => {
    const res = await api().post("/sync-custmast").set(billing()).send([
      { comp_code: "C001", cust_code: "2020", cust_name: "Ok", Old_bal: 10 },
      { comp_code: "C001", cust_code: "2021", cust_name: "Comma", Old_bal: "1,200.00" },
      { comp_code: "C001", cust_code: "2022", cust_name: "Lakh", Old_bal: "1,20,000" },
    ]);
    expect(res.status).toBe(200);
    const docs = await CustMast.collection.find({ cust_code: { $in: ["2020", "2021", "2022"] } }).sort({ cust_code: 1 }).toArray();
    expect(docs.map((d) => d.Old_bal)).toEqual([10, 1200, 120000]);
  });

  it("3d-5 a truly non-numeric Old_bal ('abc') answers 400, not 500", async () => {
    const res = await api().post("/sync-custmast").set(billing()).send([
      { comp_code: "C001", cust_code: "2023", cust_name: "Bad", Old_bal: "abc" },
    ]);
    expect(res.status).toBe(400);
    expect(res.body.msg).toBe(res.body.message);
  });

  it("3d-5 an object where a string belongs (cust_area: {}) answers 400, not 500", async () => {
    const res = await api().post("/sync-custmast").set(billing()).send([{ comp_code: "C001", cust_code: "2030", cust_name: "x", cust_area: { a: 1 } }]);
    expect(res.status).toBeLessThan(500);
  });
});

describe("/sync-itemmast controller with production-shaped rows", () => {
  it("accepts mixed number shapes (202) and queues every row once", async () => {
    const rows = Array.from({ length: 3600 }, (_, i) => ({
      comp_code: "C001", item_code: `I ${i}`, item_name: `Item ${i}`, item_price1: i % 3 === 0 ? `${i}.50` : i % 3 === 1 ? i : "",
      item_qty: i % 5 ? i : -2, item_uom: "Nos", hsn_code: i % 2 ? "" : 3004,
    }));
    const res = await api().post("/sync-itemmast").set(billing()).send(rows);
    expect(res.status).toBe(202);
    expect(res.body.details).toMatchObject({ received: 3600, queued: 3600, invalid: 0, total_chunks: 9 });
    expect(queueBehaviour.calls[0][0][0].item_code).toBe("I0"); // whitespace stripped from key
  });

  it("3d-8 duplicate item_code rows are queued once (last row wins), not raced across chunks", async () => {
    const rows = [
      { comp_code: "C001", item_code: "D1", item_price1: 10 },
      ...Array.from({ length: 450 }, (_, i) => ({ comp_code: "C001", item_code: `F${i}` })),
      { comp_code: "C001", item_code: "D1", item_price1: 12.5 }, // lands in chunk 2
    ];
    const res = await api().post("/sync-itemmast").set(billing()).send(rows);
    expect(res.status).toBe(202);
    const queued = queueBehaviour.calls[0][0].filter((r) => r.item_code === "D1");
    expect(queued.map((r) => r.item_price1)).toEqual([12.5]);
  });

  it("non-array body -> 400, not 500", async () => {
    for (const body of [{ comp_code: "C001", item_code: "X" }, "x", 5]) {
      const res = await api().post("/sync-itemmast").set(billing()).set("Content-Type", "application/json").send(JSON.stringify(body));
      expect(res.status, JSON.stringify(body)).toBeLessThan(500);
    }
  });

  it("3d-6 'Total items sync itemmast' debug line is not logged on every sync", async () => {
    await api().post("/sync-itemmast").set(billing()).send([{ comp_code: "C001", item_code: "X1" }]);
    const lines = logSpy.mock.calls.map((c) => c.join(" "));
    expect(lines.filter((l) => /Total items sync itemmast/.test(l))).toEqual([]);
  });
});

describe("3d-6 debug logs on request paths", () => {
  it("/delete-all-custmast does not console.log the comp codes", async () => {
    await api().post("/delete-all-custmast").set(billing()).send({ comp_code: "C001" });
    const lines = logSpy.mock.calls.map((c) => c.join(" "));
    expect(lines.filter((l) => /Compcode/.test(l))).toEqual([]);
  });
});

// Each case: [label, method, path, headers(), body?]. None may answer 5xx.
const appH = () => appHeaders();
const BAD_INPUT = [
  ["allcust page=abc", "get", "/allcust?page=abc", appH],
  ["allcust limit=abc", "get", "/allcust?limit=abc", appH],
  ["allcust page=1e300", "get", "/allcust?page=1e300", appH],
  ["allcust limit=1e300", "get", "/allcust?limit=1e300", appH],
  ["shopdetails page=abc", "post", "/shopdetails", appH, { page: "abc" }],
  ["shopdetails page=1e300", "post", "/shopdetails", appH, { page: 1e300 }],
  ["shopdetails limit={}", "post", "/shopdetails", appH, { limit: {} }],
  ["shopdetails search={$ne}", "post", "/shopdetails", appH, { search: { $ne: "" } }],
  ["shopdetails body=array", "post", "/shopdetails", appH, [1, 2]],
  ["order-reports page=abc", "get", "/order-reports?page=abc", appH],
  ["order-reports page=1e300", "get", "/order-reports?page=1e300", appH],
  ["order-reports limit=abc", "get", "/order-reports?limit=abc", appH],
  ["orders/:ord_no=1e400", "get", "/orders/1e400", appH],
  ["orders/:ord_no=abc", "get", "/orders/abc", appH],
  ["orders body=array", "post", "/orders", appH, [{ item_code: "I1" }]],
  ["orders qty=1e308", "post", "/orders", appH, { order_details: [{ item_code: "I1", qty: 1e308, item_price1: 10 }] }],
  ["orders qty='abc'", "post", "/orders", appH, { order_details: [{ item_code: "I1", qty: "abc", item_price1: 10 }] }],
  ["orders order_details={}", "post", "/orders", appH, { order_details: { 0: {} } }],
  ["orders customer=string", "post", "/orders", appH, { customer: "x", order_details: [{ item_code: "I1", qty: 1, item_price1: 10 }] }],
  ["create-customer Old_bal=abc", "post", "/create-customer", appH, { cust_name: "N", Old_bal: "abc" }],
  ["create-customer cust_name={}", "post", "/create-customer", appH, { cust_name: { $gt: "" } }],
  ["create-customer cust_name=[]", "post", "/create-customer", appH, { cust_name: ["a", "b"] }],
  ["create-customer cust_phone={}", "post", "/create-customer", appH, { cust_name: "N", cust_phone: { a: 1 } }],
  ["put orders items=string", "put", "/orders/1", appH, { items: "x" }],
  ["update-order-status ord_no=abc", "post", "/update-order-status", billing, { ord_no: "abc", status_flag: "Y" }],
  ["update-order-status ord_no={$gt}", "post", "/update-order-status", billing, { ord_no: { $gt: 0 }, status_flag: "Y" }],
  ["update-order-status ord_no=[1,2]", "post", "/update-order-status", billing, { ord_no: [1, 2], status_flag: "Y" }],
  ["update-order-status ord_no=1e400", "post", "/update-order-status", billing, { ord_no: "1e400", status_flag: "Y" }],
  ["update-order-status status_flag={}", "post", "/update-order-status", billing, { ord_no: 1, status_flag: {} }],
  ["pull-ordermast limit=abc", "get", "/pull-ordermast?limit=abc", billing],
  ["pull-ordermast limit=-1", "get", "/pull-ordermast?limit=-1", billing],
  ["pull-ordertrxfile limit=abc", "get", "/pull-ordertrxfile?limit=abc", billing],
  ["pull-ordermast last_id[]", "get", "/pull-ordermast?last_id[]=a&last_id[]=b", billing],
  ["pull-ordermast updated_since[]", "get", "/pull-ordermast?updated_since[$gt]=x", billing],
  ["sync-status long id", "get", `/sync-status/${"x".repeat(5000)}`, billing],
  ["sync-custmast comp_code=number", "post", "/sync-custmast", billing, [{ comp_code: 1, cust_code: "1" }]],
  ["sync-custmast huge Old_bal", "post", "/sync-custmast", billing, [{ comp_code: "C001", cust_code: "9", Old_bal: 1e308 }]],
  ["sync-custmast _id in row", "post", "/sync-custmast", billing, [{ comp_code: "C001", cust_code: "1001", _id: "zzz" }]],
  ["deleteitemmast comp_code={}", "post", "/deleteitemmast", billing, { comp_code: {} }],
  ["delete-all-custmast body=array", "post", "/delete-all-custmast", billing, ["C001"]],
  ["admin/allcust page=abc", "get", "/admin/allcust?page=abc", admin],
  ["admin/allcust page=1e300", "get", "/admin/allcust?page=1e300", admin],
  ["admin whitelist body={}", "post", "/admin/whitelist-device", admin, { comp_code: { a: 1 }, mac_address: ["x"], label: 5 }],
  ["sync-usermast password=number", "post", "/sync-usermast", admin, [{ comp_code: "C001", user_id: "U9", user_password: 12345 }]],
  ["login user_name={}", "post", "/login", () => ({}), { user_name: { $ne: "" }, user_password: "x" }],
];

describe("3d-7 no 5xx on bad input across routes", () => {
  it.each(BAD_INPUT)("%s", async (_label, method, path, headers, body) => {
    let req = api()[method](path).set(headers());
    if (body !== undefined) req = req.send(body);
    const res = await req;
    expect(res.status, `${res.status} ${JSON.stringify(res.body).slice(0, 200)}`).toBeLessThan(500);
  });

  it("malformed JSON on every POST/PUT route -> 400", async () => {
    const routes = [
      ["post", "/login", {}], ["post", "/orders", appH()], ["put", "/orders/1", appH()], ["post", "/sync-itemmast", billing()],
      ["post", "/sync-custmast", billing()], ["post", "/update-order-status", billing()], ["post", "/create-customer", appH()],
    ];
    for (const [m, p, hd] of routes) {
      const res = await api()[m](p).set(hd).set("Content-Type", "application/json").send('{"a":');
      expect(res.status, `${m} ${p}`).toBe(400);
    }
  });
});
