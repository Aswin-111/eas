// Read-only owner scripts: check-tax-settings.js and the re-open list in
// check-order-totals.js. Both must report correctly and never write.
import { describe, it, expect } from "vitest";
import mongoose from "mongoose";
import { useTestDb } from "../helpers/db.js";
import { seedCompany, seedItems } from "../helpers/seed.js";
import { buildTaxReport, FORMULA_STATEMENT } from "../../scripts/check-tax-settings.js";
import { possibleReopenDiscount, findPossibleReopenDiscounts } from "../../scripts/check-order-totals.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

useTestDb();

const snapshot = async () => {
  const db = mongoose.connection.db;
  const out = {};
  for (const c of await db.collections()) out[c.collectionName] = await c.find().sort({ _id: 1 }).toArray();
  return JSON.stringify(out);
};

describe("check-tax-settings", () => {
  it("reports price_inc, gst_type, cess items and recent orders with cess items, read-only", async () => {
    await seedCompany("C001", { price_inc: true, gst_type: "L" });
    await seedCompany("C002", { price_inc: false, gst_type: "I" });
    await seedItems("C001", [{ item_cess: 12 }, { item_cess: 0 }, { item_cess: 1 }]);
    await seedItems("C002", [{ item_cess: 0 }]);
    const today = new Date("2026-11-23T10:00:00Z");
    await OrdTrxfile.create([
      { comp_code: "C001", ord_no: 1, line_no: 1, ord_date: "2026-11-01", item_code: "I1" },
      { comp_code: "C001", ord_no: 2, line_no: 1, ord_date: "2026-01-01", item_code: "I1" }, // older than 90 days
      { comp_code: "C001", ord_no: 3, line_no: 1, ord_date: "2026-11-20", item_code: "I2" }, // no cess
    ]);
    const before = await snapshot();
    const report = await buildTaxReport(mongoose.connection.db, { days: 90, now: today });
    expect(report.statement).toBe(FORMULA_STATEMENT);
    expect(report.statement).toMatch(/TAX-INCLUSIVE/);
    const [c1, c2] = report.rows;
    expect(c1).toMatchObject({ comp_code: "C001", price_inc: true, gst_type: "L", item_count: 3, cess_items: 2, cess_examples: "I1 I3", orders_90d_with_cess_items: 1, formula_matches_price_inc: "yes" });
    expect(c2).toMatchObject({ comp_code: "C002", price_inc: false, cess_items: 0, orders_90d_with_cess_items: 0 });
    expect(c2.formula_matches_price_inc).toMatch(/^NO/);
    expect(await snapshot()).toBe(before);
  });
});

describe("possible re-open discount list", () => {
  const item = { item_price1: 118, item_price2: 112 };
  const line = (o) => ({ comp_code: "C001", ord_no: 7, item_code: "I1", item_qty: 1, item_tax: 18, item_disc: 0, ...o });

  it("flags a line billed at price/(1+tax)^2 with the shortfall", () => {
    // 118 incl 18%: correct rate 100.00 (bill 118.00); re-opened rate 84.75 (bill 100.01)
    const row = possibleReopenDiscount(line({ item_price: 84.75, trx_total: 100.01 }), item);
    expect(row).toMatchObject({ stored_price: 84.75, item_price: 118, price_field: "item_price1", estimated_shortfall: 17.99 });
  });
  it("does not flag a correctly priced line, zero-tax lines, or unknown items", () => {
    expect(possibleReopenDiscount(line({ item_price: 100, trx_total: 118 }), item)).toBeNull();
    expect(possibleReopenDiscount(line({ item_price: 84.75, item_tax: 0 }), item)).toBeNull();
    expect(possibleReopenDiscount(line({ item_price: 84.75 }), null)).toBeNull();
  });
  it("checks wholesale price2 too", () => {
    // 112 incl 18%: correct 94.92; re-opened 80.44
    expect(possibleReopenDiscount(line({ item_price: 80.44, trx_total: 94.92 }), item)).toMatchObject({ price_field: "item_price2" });
  });
  it("scans the database read-only", async () => {
    await seedItems("C001", [{ item_price1: 118, item_price2: 112 }]);
    await OrdTrxfile.create([
      { comp_code: "C001", ord_no: 1, line_no: 1, item_code: "I1", item_qty: 2, item_price: 84.75, item_tax: 18, trx_total: 200.01 },
      { comp_code: "C001", ord_no: 2, line_no: 1, item_code: "I1", item_qty: 2, item_price: 100, item_tax: 18, trx_total: 236 },
    ]);
    const before = await snapshot();
    const rows = await findPossibleReopenDiscounts(mongoose.connection.db, { comp_code: "C001" });
    expect(rows.map((r) => r.ord_no)).toEqual([1]);
    expect(rows[0].estimated_shortfall).toBe(35.99);
    expect(await snapshot()).toBe(before);
  });
});
