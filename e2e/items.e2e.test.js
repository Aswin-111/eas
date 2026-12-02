// Items: page through every item of the test company the way the app does.
import { describe, it, expect, afterAll } from "vitest";
import { CFG, app, db, closeDb, record } from "./lib.js";

afterAll(closeDb);

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

async function pullAll(limit) {
  const s = await app();
  const rows = [];
  let page = 1;
  let totalPages = 1;
  let total = null;
  const t0 = performance.now();
  do {
    const r = await s.post("/shopdetails", { page, limit });
    expect(r.status, `page ${page}`).toBe(200);
    if (total === null) total = r.body.total;
    expect(r.body.total, "total stays the same while paging").toBe(total);
    expect(r.body.page).toBe(page);
    totalPages = r.body.totalPages;
    rows.push(...r.body.data);
    page++;
  } while (page <= totalPages);
  return { rows, total, pages: totalPages, ms: Math.round(performance.now() - t0) };
}

describe("items: full pull on real data", () => {
  it("app page size (20): count equals the DB, no duplicates or gaps, every price parses", async () => {
    const dbCount = await (await db()).collection("itemmasts").countDocuments({ comp_code: CFG.comp });
    expect(dbCount, "the test company has items").toBeGreaterThan(1000);

    const { rows, total, pages, ms } = await pullAll(20);
    expect(total).toBe(dbCount);
    expect(rows.length).toBe(dbCount);
    const codes = rows.map((r) => r.item_code);
    expect(new Set(codes).size, "no duplicate item_code").toBe(dbCount);
    // No gaps: every DB item code was returned.
    const dbCodes = await (await db()).collection("itemmasts").distinct("item_code", { comp_code: CFG.comp });
    expect(dbCodes.filter((c) => !codes.includes(c))).toEqual([]);
    // Same order the app shows (item_name, item_code), no row out of place.
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1];
      const b = rows[i];
      const cmp = a.item_name === b.item_name ? (a.item_code <= b.item_code ? -1 : 1) : a.item_name < b.item_name ? -1 : 1;
      expect(cmp, `order at row ${i}`).toBe(-1);
    }

    // Every price is a number (int or double), never a string or NaN.
    const bad = [];
    let ints = 0;
    let doubles = 0;
    for (const r of rows) {
      for (const k of ["item_price1", "item_price2", "item_mrp", "item_tax", "display_stock"]) {
        if (r[k] === undefined || r[k] === null) continue;
        if (!isNum(r[k])) bad.push(`${r.item_code}.${k}`);
      }
      if (isNum(r.item_price1)) Number.isInteger(r.item_price1) ? ints++ : doubles++;
      if (!String(r.item_name || "").trim()) bad.push(`${r.item_code}.item_name empty`);
    }
    expect(bad).toEqual([]);
    expect(ints).toBeGreaterThan(0);
    expect(doubles).toBeGreaterThan(0);

    record("items", { db_count: dbCount, pulled: rows.length, pages, page_size: 20, full_pull_ms: ms, price1_int: ints, price1_double: doubles });
  });

  it("large pages (500) return the same items", async () => {
    const small = (await pullAll(20)).rows.map((r) => r.item_code);
    const { rows, ms } = await pullAll(500);
    expect(rows.map((r) => r.item_code)).toEqual(small);
    record("items", { full_pull_500_ms: ms });
  });
});
