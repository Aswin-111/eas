// Read-only over ALL real data: scripts/check-order-totals.js (stored order
// totals vs utils/money.js, and possible old re-open discounts). Records
// counts only (no amounts, names or customer data).
import { describe, it, expect, afterAll } from "vitest";
import { db, closeDb, record } from "./lib.js";
import { findMismatches, findPossibleReopenDiscounts } from "../scripts/check-order-totals.js";

afterAll(closeDb);

const byCompany = (rows) => rows.reduce((acc, r) => ((acc[r.comp_code] = (acc[r.comp_code] || 0) + 1), acc), {});
const isTest = (c) => /^TEST/i.test(String(c));

describe("real data (read-only)", () => {
  it("check-order-totals over every company: counts recorded; test-company orders all match", async () => {
    const d = await db();
    const t0 = performance.now();
    const orders = await d.collection("ordmasts").countDocuments({});
    const realOrders = await d.collection("ordmasts").countDocuments({ comp_code: { $not: /^TEST/i } });
    const mismatches = await findMismatches(d);
    const reopen = await findPossibleReopenDiscounts(d);
    const ms = Math.round(performance.now() - t0);

    // Orders made through today's server (the test companies) must all match.
    expect(mismatches.filter((r) => isTest(r.comp_code)).map((r) => r.ord_no)).toEqual([]);

    const real = mismatches.filter((r) => !isTest(r.comp_code));
    const realReopen = reopen.filter((r) => !isTest(r.comp_code));
    record("check_order_totals", {
      orders_checked: orders,
      real_orders: realOrders,
      mismatched_orders: real.length,
      mismatched_by_company: byCompany(real),
      mismatch_status: real.reduce((acc, r) => ((acc[r.status || "?"] = (acc[r.status || "?"] || 0) + 1), acc), {}),
      possible_reopen_lines: realReopen.length,
      possible_reopen_by_company: byCompany(realReopen),
      ms,
    });
  });
});
