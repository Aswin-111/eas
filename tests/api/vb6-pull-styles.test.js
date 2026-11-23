// VB6 pull: the branch must never be worse than `main` for ANY request style
// the billing program might use against /pull-ordermast and /pull-ordertrxfile.
//
// Base = verbatim copy of main's handlers (tests/fixtures/base-pull-handlers.js)
// mounted on a bare express app with req.comp_code set (what billingAuth does).
// Branch = the real app (billingAuth + billingRouteGuard + current handlers).
// Both run against the SAME 12,345 orders / 3,210 lines with large updatedAt
// tie groups straddling page boundaries (same data shape as pull-paging.test.js).
//
// Client simulations (stop when a page comes back empty):
//   updated_since : next request sends updated_since=<next_updated_since> only
//   last_id       : next request sends last_id=<next_last_id> only
//   both          : next request sends both values from the previous response
//   neither       : the same bare request repeated (never advances, by design)
import { describe, it, expect, beforeAll } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { useTestDb } from "../helpers/db.js";
import { seedTenant } from "../helpers/seed.js";
import { api } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import { baseHandlers } from "../fixtures/base-pull-handlers.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

useTestDb({ clearAfterEach: false });

const N_ORDERS = 12345;
const N_LINES = 3210;
const LIMIT = 1000;
const BASE = Date.UTC(2026, 0, 1);
const MAX_PAGES = 500;
const STYLES = ["updated_since", "last_id", "both", "neither"];
const ENDPOINTS = [
  { path: "/pull-ordermast", base: "pullOrderMast", total: N_ORDERS },
  { path: "/pull-ordertrxfile", base: "pullOrderTrxfile", total: N_LINES },
];

function shuffled(n, seed) {
  const a = Array.from({ length: n }, (_, i) => i);
  let s = seed;
  for (let i = n - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ranks 0..2499 share ONE timestamp (spans 3 page boundaries); the rest come in
// tie groups of 37 (never aligned to the page size).
const tsForRank = (r) => (r < 2500 ? new Date(BASE) : new Date(BASE + 1000 + Math.floor((r - 2500) / 37) * 1000));

const baseApp = express();
baseApp.use((req, _res, next) => {
  req.comp_code = "C001"; // what billingAuth sets from the billing token
  next();
});
baseApp.get("/pull-ordermast", baseHandlers.pullOrderMast);
baseApp.get("/pull-ordertrxfile", baseHandlers.pullOrderTrxfile);

const billing = () => ({ Authorization: `Bearer ${billingToken()}` });
const get = {
  base: (path, query) => request(baseApp).get(path).query(query),
  branch: (path, query) => api().get(path).set(billing()).query(query),
};

beforeAll(async () => {
  await seedTenant("C001");
  const ranks = shuffled(N_ORDERS, 42);
  const docs = ranks.map((r, i) => {
    const t = tsForRank(r);
    return {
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
    };
  });
  for (let i = 0; i < docs.length; i += 5000) {
    await OrdMast.collection.insertMany(docs.slice(i, i + 5000), { ordered: false });
  }
  // Lines: 3,210 lines tied in blocks of 450 timestamps.
  const lineRanks = shuffled(N_LINES, 7);
  const lines = lineRanks.map((r, i) => {
    const t = new Date(BASE + Math.floor(r / 450) * 1000);
    return { comp_code: "C001", ord_no: Math.floor(i / 3) + 1, line_no: (i % 3) + 1, item_code: `I${i}`, trx_total: 1, createdAt: t, updatedAt: t };
  });
  await OrdTrxfile.collection.insertMany(lines, { ordered: false });
}, 120000);

async function runClient(impl, path, style) {
  const seen = new Map();
  let updated_since = new Date(0).toISOString();
  let last_id = "";
  let pages = 0;
  let firstCount = 0;
  let maxCount = 0;
  for (;;) {
    const query = { limit: LIMIT };
    if (style === "updated_since" || style === "both") query.updated_since = updated_since;
    if ((style === "last_id" || style === "both") && last_id) query.last_id = last_id;
    const res = await get[impl](path, query);
    expect(res.status, `${impl} ${path} ${style}`).toBe(200);
    expect(Object.keys(res.body)).toEqual(expect.arrayContaining(["data", "next_last_id", "next_updated_since", "count"]));
    if (res.body.count === 0) break;
    pages++;
    if (pages === 1) firstCount = res.body.count;
    maxCount = Math.max(maxCount, res.body.count);
    let fresh = 0;
    for (const d of res.body.data) {
      if (!seen.has(d._id)) fresh++;
      seen.set(d._id, (seen.get(d._id) || 0) + 1);
    }
    // A client that never advances (style "neither") stops once a call brings nothing new.
    if (fresh === 0) break;
    updated_since = res.body.next_updated_since;
    last_id = res.body.next_last_id;
    if (pages >= MAX_PAGES) break;
  }
  const dups = [...seen.values()].filter((c) => c > 1).length;
  return { seen, pages, firstCount, maxCount, dups };
}

const results = [];

describe("VB6 pull request styles: branch never worse than main", () => {
  for (const ep of ENDPOINTS) {
    for (const style of STYLES) {
      it(`${ep.path} style=${style}`, async () => {
        const base = await runClient("base", ep.path, style);
        const branch = await runClient("branch", ep.path, style);
        const row = {
          endpoint: ep.path,
          style,
          base_skips: ep.total - base.seen.size,
          base_dups: base.dups,
          base_pages: base.pages,
          branch_skips: ep.total - branch.seen.size,
          branch_dups: branch.dups,
          branch_pages: branch.pages,
          branch_max_page: branch.maxCount,
        };
        results.push(row);

        if (style === "neither") {
          // Never advances on either side: same single page, same rows.
          expect(branch.firstCount).toBe(base.firstCount);
          expect([...branch.seen.keys()].sort()).toEqual([...base.seen.keys()].sort());
          expect(row.branch_skips).toBe(row.base_skips);
        } else {
          expect(row.branch_skips, "branch must never skip").toBe(0);
          expect(row.branch_dups, "branch dups must be <= base").toBeLessThanOrEqual(row.base_dups);
          expect(branch.pages).toBeLessThan(MAX_PAGES);
        }
      });
    }
  }

  it("prints the comparison table", () => {
    const lines = [
      "| endpoint | style | base skips | base dups | branch skips | branch dups | branch pages (max rows/page) |",
      "|---|---|---|---|---|---|---|",
      ...results.map(
        (r) => `| ${r.endpoint} | ${r.style} | ${r.base_skips} | ${r.base_dups} | ${r.branch_skips} | ${r.branch_dups} | ${r.branch_pages} (${r.branch_max_page}) |`
      ),
    ];
    console.log("\n" + lines.join("\n"));
    expect(results.length).toBe(ENDPOINTS.length * STYLES.length);
  });
});
