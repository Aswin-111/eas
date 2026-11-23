// Performance + index checks on a realistic data volume (run: npm run test:perf).
// Seed: 3 companies x 10k items, 3k customers per company, 20k orders and
// 100k lines in total. Asserts no COLLSCAN for the hot query shapes (same
// filters the handlers use) and p95 latency over 30 warm requests.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { useTestDb } from "../helpers/db.js";
import { seedTenant, seedCompany, seedDevice, DEVICE } from "../helpers/seed.js";
import { appHeaders, stubPdf } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import { createApp } from "../../createApp.js";
import ItemMast from "../../models/ItemMast.js";
import CustMast from "../../models/CustMast.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

useTestDb({ clearAfterEach: false });

const COMPS = ["C001", "C002", "C003"];
const ITEMS_PER_COMP = 10000;
const CUSTS_PER_COMP = 3000;
const ORDERS = 20000;
const LINES_PER_ORDER = 5;
const AREAS = ["North", "South", "East", "West", "Central", "Harbour", "Market", "Station"];
const DAYS = 180;
const dateFor = (d) => new Date(Date.UTC(2026, 0, 1) + d * 86400000).toISOString().slice(0, 10);

let app;
const results = [];
const plans = [];

async function batchInsert(Model, docs, size = 10000) {
  for (let i = 0; i < docs.length; i += size) {
    await Model.collection.insertMany(docs.slice(i, i + size), { ordered: false });
  }
}

beforeAll(async () => {
  await seedTenant("C001");
  await seedCompany("C002");
  await seedCompany("C003");
  await seedDevice({ comp_code: "C002", mac_address: DEVICE });

  const now = new Date();
  const items = [];
  const custs = [];
  for (const comp_code of COMPS) {
    for (let i = 0; i < ITEMS_PER_COMP; i++) {
      items.push({
        comp_code, item_code: `IT${String(i).padStart(5, "0")}`, item_name: `Product ${i % 997} Variant ${i}`,
        item_price1: 10 + (i % 90), item_mrp: 20 + (i % 90), item_tax: [0, 5, 12, 18][i % 4], item_disc: 0,
        hsn_code: "1234", item_uom: "NOS", createdAt: now, updatedAt: now,
      });
    }
    for (let i = 0; i < CUSTS_PER_COMP; i++) {
      custs.push({
        comp_code, cust_code: String(1001 + i), cust_name: `Shop ${String.fromCharCode(65 + (i % 26))} ${i}`,
        cust_area: AREAS[i % AREAS.length], cust_phone: "0000000000", cust_type: "R", createdAt: now, updatedAt: now,
      });
    }
  }
  await batchInsert(ItemMast, items);
  await batchInsert(CustMast, custs);

  const orders = [];
  const lines = [];
  const perComp = {};
  for (let i = 0; i < ORDERS; i++) {
    const comp_code = COMPS[i % COMPS.length];
    const ord_no = (perComp[comp_code] = (perComp[comp_code] || 0) + 1);
    const d = i % DAYS;
    const t = new Date(Date.UTC(2026, 0, 1) + d * 86400000 + (i % 1000) * 1000);
    orders.push({
      _id: new mongoose.Types.ObjectId(), comp_code, ord_no, ord_date: dateFor(d), ord_time: "10:00:00",
      act_code: String(1001 + (i % CUSTS_PER_COMP)), act_name: "", trx_total: 500, trx_netamount: 500, trx_disc: 0,
      status_flag: i % 3 === 0 ? "Y" : "N", user_code: i % 2 === 0 ? "U1" : "U2", line_count: LINES_PER_ORDER,
      createdAt: t, updatedAt: t,
    });
    for (let l = 1; l <= LINES_PER_ORDER; l++) {
      lines.push({
        comp_code, ord_no, line_no: l, ord_date: dateFor(d), item_code: `IT${String((i + l) % ITEMS_PER_COMP).padStart(5, "0")}`,
        item_name: "Product", item_qty: 1, item_price: 100, item_tax: 0, item_disc: 0, item_cess: 0, trx_total: 100,
        status_flag: "N", item_free: 0, item_offer: "", item_uom: "NOS", hsn_code: "1234", createdAt: t, updatedAt: t,
      });
    }
  }
  await batchInsert(OrdMast, orders);
  await batchInsert(OrdTrxfile, lines);
  // Counters behind on purpose: nextOrdNo resyncs from the ord_no index.

  app = createApp();
  stubPdf();
}, 600000);

// ---------------------------------------------------------------- explain --
function collectStages(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    node.forEach((n) => collectStages(n, out));
    return out;
  }
  if (typeof node.stage === "string") out.push(node.indexName ? `${node.stage}(${node.indexName})` : node.stage);
  for (const [k, v] of Object.entries(node)) {
    if (k === "rejectedPlans") continue;
    if (v && typeof v === "object") collectStages(v, out);
  }
  return out;
}

function lookupCollScans(explain) {
  let scans = 0;
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.$lookup && typeof n.collectionScans === "number") scans += n.collectionScans;
    Object.values(n).forEach(walk);
  };
  walk(explain);
  return scans;
}

function winningPlans(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    node.forEach((n) => winningPlans(n, out));
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "winningPlan") out.push(v);
    else if (k !== "rejectedPlans" && v && typeof v === "object") winningPlans(v, out);
  }
  return out;
}

function recordPlan(name, explain) {
  const stages = [...new Set(collectStages(winningPlans(explain)))];
  const lookupScans = lookupCollScans(explain);
  plans.push({ query: name, stages: stages.join(" > "), lookup_collscans: lookupScans });
  return { stages, lookupScans };
}

function expectNoCollscan(name, explain) {
  const { stages, lookupScans } = recordPlan(name, explain);
  expect(stages.some((s) => s.startsWith("COLLSCAN")), `${name}: ${stages.join(", ")}`).toBe(false);
  expect(stages.some((s) => s.startsWith("IXSCAN")), `${name}: ${stages.join(", ")}`).toBe(true);
  expect(lookupScans, `${name}: $lookup collection scans`).toBe(0);
}

describe("explain: hot query shapes use indexes", () => {
  it("/allcust search (comp_code $in + case-insensitive name regex, collated sort)", async () => {
    // Same query object as getAllCust.
    const query = { comp_code: { $in: ["C001"] }, cust_name: { $regex: "shop a", $options: "i" } };
    const ex = await CustMast.find(query).collation({ locale: "en", strength: 2 }).sort({ cust_name: 1 }).skip(0).limit(20).explain("executionStats");
    expectNoCollscan("allcust search", ex);
    const exArea = await CustMast.find({ comp_code: { $in: ["C001"] }, cust_area: "North" }).collation({ locale: "en", strength: 2 }).sort({ cust_name: 1 }).limit(20).explain("executionStats");
    expectNoCollscan("allcust area", exArea);
    const exCount = await CustMast.find(query).explain("executionStats");
    expectNoCollscan("allcust count/distinct filter", exCount);
  });

  it("/shopdetails search (comp_code + $or regex on item_code/item_name)", async () => {
    const q = { comp_code: "C001", $or: [{ item_code: { $regex: "variant 12", $options: "i" } }, { item_name: { $regex: "variant 12", $options: "i" } }] };
    expectNoCollscan("shopdetails search", await ItemMast.find(q).sort({ item_name: 1, item_code: 1 }).skip(0).limit(20).explain("executionStats"));
    expectNoCollscan("shopdetails list", await ItemMast.find({ comp_code: "C001" }).sort({ item_name: 1, item_code: 1 }).skip(0).limit(20).explain("executionStats"));
  });

  it("/order-reports (comp_code + user_code + ord_date range), incl. customer $lookup", async () => {
    const match = { comp_code: "C001", user_code: "U1", ord_date: { $gte: dateFor(30), $lte: dateFor(59) } };
    expectNoCollscan("order-reports match", await OrdMast.find(match).explain("executionStats"));
    const pipeline = [
      { $match: match },
      { $sort: { createdAt: -1 } },
      { $skip: 0 },
      { $limit: 10 },
      {
        $lookup: {
          from: "custmasts",
          let: { compCode: "$comp_code", actCode: { $toString: "$act_code" } },
          pipeline: [{ $match: { $expr: { $and: [{ $eq: ["$comp_code", "$$compCode"] }, { $eq: [{ $toString: "$cust_code" }, "$$actCode"] }] } } }],
          as: "customer",
        },
      },
    ];
    expectNoCollscan("order-reports aggregate", await OrdMast.aggregate(pipeline).explain("executionStats"));
  });

  it("order detail (OrdMast by comp_code+ord_no+user_code; lines by comp_code+ord_no)", async () => {
    expectNoCollscan("detail master", await OrdMast.find({ comp_code: "C001", ord_no: 1234, user_code: "U1" }).limit(1).explain("executionStats"));
    expectNoCollscan("detail lines", await OrdTrxfile.find({ comp_code: "C001", ord_no: 1234 }).sort({ line_no: 1 }).explain("executionStats"));
  });

  it("pulls by _id and by updatedAt (+ tie-breaker) and their enrichment lookups", async () => {
    const id = new mongoose.Types.ObjectId("000000000000000000000000");
    const dt = new Date(Date.UTC(2026, 1, 1));
    expectNoCollscan("pull-ordermast last_id", await OrdMast.find({ comp_code: "C001", _id: { $gt: id } }).sort({ _id: 1 }).limit(1000).explain("executionStats"));
    expectNoCollscan("pull-ordermast updated_since", await OrdMast.find({ comp_code: "C001", updatedAt: { $gt: dt } }).sort({ updatedAt: 1, _id: 1 }).limit(1000).explain("executionStats"));
    expectNoCollscan(
      "pull-ordermast updated_since+last_id",
      await OrdMast.find({ comp_code: "C001", $or: [{ updatedAt: { $gt: dt } }, { updatedAt: dt, _id: { $gt: id } }] }).sort({ updatedAt: 1, _id: 1 }).limit(1000).explain("executionStats")
    );
    expectNoCollscan("pull-ordertrxfile last_id", await OrdTrxfile.find({ comp_code: "C001", _id: { $gt: id } }).sort({ _id: 1 }).limit(1000).explain("executionStats"));
    expectNoCollscan("pull-ordertrxfile updated_since", await OrdTrxfile.find({ comp_code: "C001", updatedAt: { $gt: dt } }).sort({ updatedAt: 1, _id: 1 }).limit(1000).explain("executionStats"));
    const ordNos = Array.from({ length: 1000 }, (_, i) => i + 1);
    expectNoCollscan("pull enrich lines by ord_no $in", await OrdTrxfile.find({ comp_code: "C001", ord_no: { $in: ordNos } }).explain("executionStats"));
    expectNoCollscan("pull enrich masters by ord_no $in", await OrdMast.find({ comp_code: "C001", ord_no: { $in: ordNos } }).explain("executionStats"));
  });

  it("ord_no lookups (latest ord_no, client_order_id idempotency)", async () => {
    expectNoCollscan("latest ord_no", await OrdMast.find({ comp_code: "C001" }).sort({ ord_no: -1 }).limit(1).explain("executionStats"));
    expectNoCollscan("client_order_id", await OrdMast.find({ comp_code: "C001", client_order_id: "abc" }).limit(1).explain("executionStats"));
    expectNoCollscan("pending-orders", await OrdMast.find({ comp_code: "C001", status_flag: "N" }).sort({ ord_date: -1, ord_no: -1 }).explain("executionStats"));
  });
});

afterAll(() => {
  console.log("EXPLAIN (winning plans)");
  console.table(plans);
  console.log("PERF (p95 over 30 warm requests)");
  console.table(results);
});

// -------------------------------------------------------------- latency --
async function measure(name, fn, budgetMs, n = 30) {
  for (let i = 0; i < 3; i++) await fn(-1 - i); // warm-up
  const times = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    await fn(i);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const p = (q) => times[Math.min(times.length - 1, Math.ceil(q * times.length) - 1)];
  const row = { endpoint: name, p50_ms: +p(0.5).toFixed(1), p95_ms: +p(0.95).toFixed(1), max_ms: +times[times.length - 1].toFixed(1), budget_ms: budgetMs };
  results.push(row);
  return row;
}

describe("latency (p95 over 30 warm requests)", () => {
  const H = () => appHeaders();
  const B = () => ({ Authorization: `Bearer ${billingToken()}` });

  it("list/search endpoints < 250 ms", async () => {
    const rows = [
      await measure("GET /allcust (page)", async () => {
        const r = await request(app).get("/allcust").set(H()).query({ page: 3, limit: 20 });
        expect(r.status).toBe(200);
      }, 250),
      await measure("GET /allcust?name=", async (i) => {
        const r = await request(app).get("/allcust").set(H()).query({ name: `shop ${String.fromCharCode(65 + (Math.abs(i) % 26))}`, limit: 20 });
        expect(r.status).toBe(200);
        expect(r.body.users.length).toBeGreaterThan(0);
      }, 250),
      await measure("GET /allcust?area=", async () => {
        const r = await request(app).get("/allcust").set(H()).query({ area: "North", limit: 20 });
        expect(r.status).toBe(200);
      }, 250),
      await measure("POST /shopdetails (page)", async () => {
        const r = await request(app).post("/shopdetails").set(H()).send({ page: 5, limit: 20 });
        expect(r.status).toBe(200);
      }, 250),
      await measure("POST /shopdetails search", async (i) => {
        const r = await request(app).post("/shopdetails").set(H()).send({ search: `variant ${100 + Math.abs(i)}`, limit: 20 });
        expect(r.status).toBe(200);
        expect(r.body.total).toBeGreaterThan(0);
      }, 250),
    ];
    for (const r of rows) expect(r.p95_ms, r.endpoint).toBeLessThan(r.budget_ms);
  });

  it("order create (PDF stubbed) < 300 ms", async () => {
    const row = await measure("POST /orders", async (i) => {
      const r = await request(app).post("/orders").set(H()).send({
        client_order_id: `perf-${i}`,
        customer: { code: "1001", name: "Perf" },
        order_details: Array.from({ length: 10 }, (_, k) => ({ item_code: `IT${String(k).padStart(5, "0")}`, item_name: "P", item_price1: 10 + k, item_tax: 18, qty: 1 + k })),
      });
      expect(r.status).toBe(200);
    }, 300);
    expect(row.p95_ms).toBeLessThan(row.budget_ms);
  });

  it("order detail and order-reports < 300 ms", async () => {
    const detail = await measure("GET /orders/:ord_no", async (i) => {
      const r = await request(app).get(`/orders/${2 * (Math.abs(i) + 50) + 1}`).set(H());
      expect(r.status).toBe(200);
    }, 250);
    const reports = await measure("GET /order-reports (30-day range)", async () => {
      const r = await request(app).get("/order-reports").set(H()).query({ from: dateFor(30), to: dateFor(59), page: 1, limit: 10 });
      expect(r.status).toBe(200);
      expect(r.body.pagination.total).toBeGreaterThan(100);
    }, 300);
    const reportsAll = await measure("GET /order-reports (all dates)", async () => {
      const r = await request(app).get("/order-reports").set(H()).query({ page: 2, limit: 10 });
      expect(r.status).toBe(200);
    }, 300);
    for (const r of [detail, reports, reportsAll]) expect(r.p95_ms, r.endpoint).toBeLessThan(r.budget_ms);
  });

  it("pull page of 1000 < 1 s", async () => {
    const mast = await measure("GET /pull-ordermast limit=1000", async (i) => {
      const r = await request(app).get("/pull-ordermast").set(B()).query({ limit: 1000, ...(i >= 0 && i % 2 ? { updated_since: new Date(Date.UTC(2026, 1, 1)).toISOString() } : {}) });
      expect(r.status).toBe(200);
      // updated_since-only pages are extended to finish the tied-timestamp group
      // at the boundary (VB6 pull fix: never skip an order), so >= limit.
      if (i >= 0 && i % 2) expect(r.body.count).toBeGreaterThanOrEqual(1000);
      else expect(r.body.count).toBe(1000);
    }, 1000);
    const trx = await measure("GET /pull-ordertrxfile limit=1000", async () => {
      const r = await request(app).get("/pull-ordertrxfile").set(B()).query({ limit: 1000 });
      expect(r.status).toBe(200);
      expect(r.body.count).toBe(1000);
    }, 1000);
    for (const r of [mast, trx]) expect(r.p95_ms, r.endpoint).toBeLessThan(r.budget_ms);

    console.log("\nPERF (p95 over 30 warm requests)");
    console.table(results);
    console.log("EXPLAIN (winning plans)");
    console.table(plans);
  });
});
