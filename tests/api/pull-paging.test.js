// VB6 pull paging: every order appears exactly once when paging by last_id,
// and by updated_since (+ last_id tie-breaker) even when many orders share
// the same updatedAt across page boundaries.
import { describe, it, expect, beforeAll } from "vitest";
import mongoose from "mongoose";
import { useTestDb } from "../helpers/db.js";
import { seedCompany } from "../helpers/seed.js";
import { api } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

useTestDb({ clearAfterEach: false });

const N = 12345;
const LIMIT = 1000;
const BASE = Date.UTC(2026, 0, 1);
const billing = () => ({ Authorization: `Bearer ${billingToken()}` });

// Deterministic shuffle so _id order != updatedAt order.
function shuffled(n, seed = 42) {
  const a = Array.from({ length: n }, (_, i) => i);
  let s = seed;
  for (let i = n - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Rank -> timestamp: ranks 0..2499 share ONE timestamp (spans 3 page
// boundaries), the rest come in tie groups of 37 (never aligned to 1000).
function tsForRank(r) {
  if (r < 2500) return new Date(BASE);
  return new Date(BASE + 1000 + Math.floor((r - 2500) / 37) * 1000);
}

beforeAll(async () => {
  await seedCompany("C001");
  const ranks = shuffled(N);
  const docs = [];
  for (let i = 0; i < N; i++) {
    const t = tsForRank(ranks[i]);
    docs.push({
      _id: new mongoose.Types.ObjectId(),
      comp_code: "C001",
      ord_no: i + 1,
      ord_date: "2026-01-01",
      trx_total: 10,
      trx_netamount: 10,
      status_flag: "N",
      user_code: "U1",
      createdAt: t,
      updatedAt: t,
    });
  }
  for (let i = 0; i < docs.length; i += 5000) {
    await OrdMast.collection.insertMany(docs.slice(i, i + 5000), { ordered: false });
  }
  // Another company's orders must never leak into C001's pull.
  await OrdMast.collection.insertMany(
    Array.from({ length: 50 }, (_, i) => ({ comp_code: "C002", ord_no: i + 1, updatedAt: new Date(BASE), createdAt: new Date(BASE) }))
  );

  // Lines for the trxfile pull: 3,210 lines, all tied in blocks of 450.
  const lineRanks = shuffled(3210, 7);
  const lines = lineRanks.map((r, i) => {
    const t = new Date(BASE + Math.floor(r / 450) * 1000);
    return { comp_code: "C001", ord_no: Math.floor(i / 3) + 1, line_no: (i % 3) + 1, item_code: `I${i}`, trx_total: 1, createdAt: t, updatedAt: t };
  });
  await OrdTrxfile.collection.insertMany(lines, { ordered: false });
}, 120000);

async function pageAll(path, { mode }) {
  const seen = new Map();
  let last_id = "";
  let updated_since = mode === "updated_since" ? new Date(0).toISOString() : "";
  let pages = 0;
  for (;;) {
    const query = { limit: LIMIT };
    if (mode === "updated_since") {
      query.updated_since = updated_since;
      if (last_id) query.last_id = last_id;
    } else if (last_id) {
      query.last_id = last_id;
    }
    const res = await api().get(path).set(billing()).query(query);
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(res.body.data.length);
    if (res.body.count === 0) break;
    pages++;
    // updated_since WITHOUT last_id (first page here) never splits an updatedAt
    // tie group, so it may exceed limit; with last_id the cap is exact.
    if (query.last_id || mode !== "updated_since") expect(res.body.count).toBeLessThanOrEqual(LIMIT);
    for (const d of res.body.data) {
      expect(d.comp_code).toBe("C001");
      seen.set(d._id, (seen.get(d._id) || 0) + 1);
    }
    last_id = res.body.next_last_id;
    if (mode === "updated_since") updated_since = res.body.next_updated_since;
    expect(pages).toBeLessThan(100);
  }
  return { seen, pages };
}

describe("pull-ordermast paging over 12,345 orders", () => {
  it("by last_id: every order exactly once", async () => {
    const { seen, pages } = await pageAll("/pull-ordermast", { mode: "last_id" });
    expect(pages).toBe(Math.ceil(N / LIMIT));
    expect(seen.size).toBe(N);
    expect([...seen.values()].every((c) => c === 1)).toBe(true);
  });

  it("by updated_since + last_id tie-breaker: every order exactly once despite equal timestamps", async () => {
    const { seen, pages } = await pageAll("/pull-ordermast", { mode: "updated_since" });
    expect(seen.size).toBe(N);
    expect([...seen.values()].every((c) => c === 1)).toBe(true);
    expect(pages).toBeLessThanOrEqual(Math.ceil(N / LIMIT));
  });

  it("legacy updated_since alone keeps strict > semantics and the same response keys", async () => {
    const res = await api().get("/pull-ordermast").set(billing()).query({ updated_since: new Date(BASE).toISOString(), limit: 5 });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(expect.arrayContaining(["data", "next_last_id", "next_updated_since", "count"]));
    for (const d of res.body.data) expect(new Date(d.updatedAt).getTime()).toBeGreaterThan(BASE);
  });

  it("rejects a malformed last_id alongside updated_since", async () => {
    const res = await api().get("/pull-ordermast").set(billing()).query({ updated_since: new Date(BASE).toISOString(), last_id: "nope" });
    expect(res.status).toBe(400);
  });
});

describe("pull-ordertrxfile paging", () => {
  it("by last_id and by updated_since + last_id: every line exactly once", async () => {
    for (const mode of ["last_id", "updated_since"]) {
      const { seen } = await pageAll("/pull-ordertrxfile", { mode });
      expect(seen.size, mode).toBe(3210);
      expect([...seen.values()].every((c) => c === 1), mode).toBe(true);
    }
  });
});
