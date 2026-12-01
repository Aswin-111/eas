// critical_audit_3d: item-sync worker + queue robustness.
//
// The real worker processor (workers/itemSyncWorker.js) runs against the real
// ItemMast model on an in-memory MongoDB. BullMQ and Redis are replaced by an
// in-memory fake (no Redis socket is ever opened), the same spirit as
// tests/unit/redis-failfast.test.js.
//
// Tests named "3d-N ..." that FAIL today document open findings in
// docs/critical_audit_3d.md; they pass once the proposed fix lands.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const h = vi.hoisted(() => {
  // Minimal in-memory Redis: only the hash commands the queue/worker use.
  class FakeRedis {
    constructor() {
      this.status = "ready";
      this.hashes = new Map();
      this.failNext = {}; // command -> Error, thrown once
    }
    _maybeFail(cmd) {
      const err = this.failNext[cmd];
      if (err) {
        delete this.failNext[cmd];
        throw err;
      }
    }
    _h(key) {
      if (!this.hashes.has(key)) this.hashes.set(key, {});
      return this.hashes.get(key);
    }
    async ping() { return "PONG"; }
    async hset(key, a, b) {
      this._maybeFail("hset");
      const hash = this._h(key);
      if (a && typeof a === "object") for (const [k, v] of Object.entries(a)) hash[k] = String(v);
      else hash[a] = String(b);
      return 1;
    }
    async hget(key, f) { return this.hashes.get(key)?.[f] ?? null; }
    async hgetall(key) { return { ...(this.hashes.get(key) || {}) }; }
    async hincrby(key, f, n) {
      const hash = this._h(key);
      hash[f] = String(Number(hash[f] || 0) + Number(n));
      return Number(hash[f]);
    }
    async expire() { return 1; }
    async del(key) { return this.hashes.delete(key) ? 1 : 0; }
    multi() {
      const ops = [];
      const self = this;
      const chain = {
        hincrby: (...a) => (ops.push(["hincrby", a]), chain),
        hset: (...a) => (ops.push(["hset", a]), chain),
        hsetnx: (...a) => (ops.push(["hsetnx", a]), chain),
        async exec() {
          self._maybeFail("exec");
          const out = [];
          for (const [cmd, a] of ops) out.push([null, await self[cmd](...a)]);
          return out;
        },
      };
      return chain;
    }
    async hsetnx(key, f, v) {
      const hash = this._h(key);
      if (f in hash) return 0;
      hash[f] = String(v);
      return 1;
    }
    once() {}
    off() {}
    on() {}
  }
  return {
    redis: new FakeRedis(),
    processor: null,
    workerHandlers: {},
    addBulk: null, // set per test
  };
});

vi.mock("../../config/redis.js", () => ({
  getWorkerConnection: () => h.redis,
  getProducerConnection: () => h.redis,
  default: () => h.redis,
}));
vi.mock("../../config/db.js", () => ({ default: async () => {} }));
vi.mock("bullmq", () => ({
  Worker: class {
    constructor(name, processor) {
      h.processor = processor;
    }
    on(evt, fn) {
      h.workerHandlers[evt] = fn;
    }
    close() {}
  },
  Queue: class {
    on() {}
    addBulk(...args) {
      return h.addBulk(...args);
    }
  },
}));

import { useTestDb } from "../helpers/db.js";
import ItemMast from "../../models/ItemMast.js";
const queue = await import("../../queues/itemSyncQueue.js");
await import("../../workers/itemSyncWorker.js");

useTestDb();

const NUMERIC = [
  "item_qty", "item_price1", "item_price2", "item_price3", "item_price4", "item_price5",
  "item_mrp", "item_cost", "item_netcost", "item_tax", "item_disc", "item_cess",
];

// Shapes seen from the billing program: whole and decimal numbers, numbers as
// strings, empty strings for numbers, negative stock, missing optional fields,
// numeric hsn_code, empty hsn_code.
const PROD_ROWS = [
  { comp_code: "12880", item_code: "A1", item_name: "Whole", item_qty: 10, item_price1: 80, item_mrp: 100, item_tax: 18, item_uom: "Nos", hsn_code: "3004" },
  { comp_code: "12880", item_code: "A2", item_name: "Decimal", item_qty: 2.5, item_price1: 12.5, item_mrp: 13.75, item_tax: 5, item_uom: "Nos", hsn_code: "" },
  { comp_code: "12880", item_code: "A3", item_name: "Strings", item_qty: "7", item_price1: "80", item_mrp: "12.50", item_tax: "12", item_disc: "0", item_uom: "Nos", hsn_code: 3004 },
  { comp_code: "12880", item_code: "A4", item_name: "Empty strings", item_qty: "", item_price1: "", item_mrp: "", item_tax: "", item_cess: "", item_uom: "", hsn_code: "" },
  { comp_code: "12880", item_code: "A5", item_name: "Negative stock", item_qty: -5, item_price1: 40 },
  { comp_code: "12880", item_code: "A6" }, // only keys; everything optional missing
];

const job = (data, { attemptsMade = 0, attempts = 3, id = "1" } = {}) => ({ id, data, attemptsMade, opts: { attempts } });

async function newBatch(items, chunks = 1) {
  const batch_id = `b-${Math.random().toString(36).slice(2)}`;
  await h.redis.hset(queue.batchKey(batch_id), {
    batch_id, status: "queued", total_chunks: chunks, completed_chunks: 0, failed_chunks: 0,
    total_items: items.length, matched: 0, modified: 0, upserted: 0, errors: "[]",
    comp_codes: JSON.stringify(["12880"]), created_at: Date.now(), updated_at: Date.now(),
  });
  return batch_id;
}

beforeEach(() => {
  h.redis.hashes.clear();
  h.redis.failNext = {};
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("worker writes through the mongoose model (schema casting)", () => {
  it("numbers sent as strings and decimals are stored as Number; hsn_code as String", async () => {
    const batch_id = await newBatch(PROD_ROWS);
    await h.processor(job({ batch_id, chunk_index: 0, items: PROD_ROWS.filter((r) => r.item_code !== "A4") }));
    const docs = await ItemMast.collection.find({}).toArray();
    const byCode = Object.fromEntries(docs.map((d) => [d.item_code, d]));
    expect(byCode.A1.item_price1).toBe(80);
    expect(byCode.A2.item_price1).toBe(12.5);
    expect(byCode.A3.item_price1).toBe(80);
    expect(byCode.A3.item_mrp).toBe(12.5);
    expect(byCode.A3.hsn_code).toBe("3004");
    expect(byCode.A5.item_qty).toBe(-5);
    expect(byCode.A6.item_price1).toBe(0); // default on insert
    for (const d of docs) for (const f of NUMERIC) expect(typeof d[f], `${d.item_code}.${f}`).toBe("number");
  });

  // Decision 3d-1: "" / null → 0 (never null), missing key → stored value kept.
  it("3d-1 empty strings for numeric fields are stored as Number, not null", async () => {
    const batch_id = await newBatch(PROD_ROWS);
    await h.processor(job({ batch_id, chunk_index: 0, items: PROD_ROWS }));
    const a4 = await ItemMast.collection.findOne({ item_code: "A4" });
    const bad = NUMERIC.filter((f) => typeof a4[f] !== "number").map((f) => `${f}=${JSON.stringify(a4[f])}`);
    expect(bad, "numeric fields not stored as Number").toEqual([]);
  });

  it("3d-2 thousands separators are parsed; a truly non-numeric value is reported, not silently dropped", async () => {
    const rows = [
      { comp_code: "12880", item_code: "G1", item_price1: 10 },
      { comp_code: "12880", item_code: "COMMA", item_price1: "1,200.00", item_mrp: "1,20,000" },
      { comp_code: "12880", item_code: "BAD", item_price1: "₹45" },
    ];
    const batch_id = await newBatch(rows);
    await h.processor(job({ batch_id, chunk_index: 0, items: rows })).catch(() => {});
    const comma = await ItemMast.collection.findOne({ item_code: "COMMA" });
    const stored = await ItemMast.countDocuments({});
    const s = await queue.getBatchStatus(batch_id);
    expect({ stored, price: comma?.item_price1, mrp: comma?.item_mrp, errors: s.errors.length, status: s.status }).toEqual({
      stored: 2, price: 1200, mrp: 120000, errors: 1, status: "completed_with_errors",
    });
  });

  it("3d-1 a missing key keeps the stored price; null and '' store 0", async () => {
    const b1 = await newBatch([1]);
    await h.processor(job({ batch_id: b1, chunk_index: 0, items: [{ comp_code: "12880", item_code: "K1", item_price1: 80, item_price2: 70, item_mrp: 90 }] }));
    const b2 = await newBatch([1]);
    await h.processor(job({ batch_id: b2, chunk_index: 0, items: [{ comp_code: "12880", item_code: "K1", item_name: "Renamed", item_price2: "", item_mrp: null }] }));
    const k1 = await ItemMast.collection.findOne({ item_code: "K1" });
    expect({ name: k1.item_name, p1: k1.item_price1, p2: k1.item_price2, mrp: k1.item_mrp }).toEqual({ name: "Renamed", p1: 80, p2: 0, mrp: 0 });
  });
});

describe("retried / re-run chunks", () => {
  it("3d-3 a chunk that fails once then succeeds is not counted as failed (no double count)", async () => {
    const rows = PROD_ROWS.slice(0, 3);
    const batch_id = await newBatch(rows);
    vi.spyOn(ItemMast, "bulkWrite").mockRejectedValueOnce(new Error("transient: connection reset"));

    // attempt 1 of 3 fails -> BullMQ will retry
    await expect(h.processor(job({ batch_id, chunk_index: 0, items: rows }, { attemptsMade: 0 }))).rejects.toThrow();
    const midway = await queue.getBatchStatus(batch_id);
    // attempt 2 succeeds
    await h.processor(job({ batch_id, chunk_index: 0, items: rows }, { attemptsMade: 1 }));
    const done = await queue.getBatchStatus(batch_id);

    expect({
      midwayStatus: midway.status,
      completed_chunks: done.completed_chunks,
      failed_chunks: done.failed_chunks,
      status: done.status,
      progress_pct: done.progress_pct,
    }).toEqual({
      midwayStatus: expect.not.stringMatching(/^completed/), // still retrying, not final
      completed_chunks: 1,
      failed_chunks: 0,
      status: "completed",
      progress_pct: 100,
    });
  });

  it("3d-3 a chunk re-run after a Redis blip (stalled job) is counted once", async () => {
    const rows = PROD_ROWS.slice(0, 3);
    const batch_id = await newBatch(rows);
    // bulkWrite succeeds, then the counter MULTI fails (Redis restarting).
    h.redis.failNext.exec = new Error("Connection is closed.");
    await h.processor(job({ batch_id, chunk_index: 0, items: rows })).catch(() => {});
    // BullMQ re-runs the job (retry or stalled-job recovery).
    await h.processor(job({ batch_id, chunk_index: 0, items: rows }, { attemptsMade: 1 }));
    const s = await queue.getBatchStatus(batch_id);
    expect({
      completed: s.completed_chunks,
      failed: s.failed_chunks,
      status: s.status,
      written: s.upserted + s.matched,
    }).toEqual({ completed: 1, failed: 0, status: "completed", written: rows.length });
  });
});

describe("Redis drops during enqueue", () => {
  it("3d-4 addBulk failing after the batch hash was written -> 503 'sync again', batch not left 'queued'", async () => {
    h.addBulk = async () => {
      throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
    };
    const items = Array.from({ length: 900 }, (_, i) => ({ comp_code: "12880", item_code: `I${i}` }));
    const err = await queue.enqueueItemSyncBatch(items, { comp_codes: ["12880"] }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(503); // today: raw ioredis error, no status -> controller sends 500
    expect(err.message).toMatch(/again/i);
    const leftovers = [...h.redis.hashes.values()].filter((v) => v.status === "queued");
    expect(leftovers).toEqual([]); // today: an orphan "queued" batch that never progresses
  });

  it("3d-4 hset failing (Redis gone between ping and write) -> 503, not 500", async () => {
    h.redis.failNext.hset = Object.assign(new Error("Connection is closed."), { name: "Error" });
    const err = await queue.enqueueItemSyncBatch([{ comp_code: "12880", item_code: "I1" }]).catch((e) => e);
    expect(err.status).toBe(503);
  });

  it("happy path: 3,600 items -> 9 chunks of 400, every item enqueued once", async () => {
    let jobs = [];
    h.addBulk = async (j) => {
      jobs = j;
      return j;
    };
    const items = Array.from({ length: 3600 }, (_, i) => ({ comp_code: "12880", item_code: `I${i}` }));
    const r = await queue.enqueueItemSyncBatch(items, { comp_codes: ["12880"] });
    expect(r.total_chunks).toBe(9);
    expect(jobs.map((j) => j.data.items.length)).toEqual(Array(9).fill(400));
    expect(new Set(jobs.flatMap((j) => j.data.items.map((i) => i.item_code))).size).toBe(3600);
  });

  it("worker stores all 9 chunks of a 3,600-item sync", async () => {
    let jobs = [];
    h.addBulk = async (j) => (jobs = j);
    const items = Array.from({ length: 3600 }, (_, i) => ({
      comp_code: "12880", item_code: `I${i}`, item_price1: i % 2 ? `${i}.50` : i, item_qty: i % 7 ? i : -1, item_uom: "Nos", hsn_code: "",
    }));
    const { batch_id } = await queue.enqueueItemSyncBatch(items, { comp_codes: ["12880"] });
    for (const [i, j] of jobs.entries()) await h.processor(job(j.data, { id: String(i) }));
    const s = await queue.getBatchStatus(batch_id);
    expect(await ItemMast.countDocuments({ comp_code: "12880" })).toBe(3600);
    expect(s).toMatchObject({ status: "completed", completed_chunks: 9, failed_chunks: 0, upserted: 3600 });
    const strPrice = await ItemMast.collection.countDocuments({ item_price1: { $type: "string" } });
    expect(strPrice).toBe(0);
  });
});
