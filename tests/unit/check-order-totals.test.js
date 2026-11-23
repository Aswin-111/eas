import { describe, it, expect } from "vitest";
import mongoose from "mongoose";
import { useTestDb } from "../helpers/db.js";
import { checkOrder, findMismatches } from "../../scripts/check-order-totals.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

useTestDb();

const line = (o) => ({ comp_code: "C001", ord_no: 1, line_no: 1, item_qty: 1, item_price: 1.3, item_tax: 5, item_disc: 0, trx_total: 1.36, ...o });

describe("check-order-totals (read-only)", () => {
  it("matching order → null", () => {
    expect(checkOrder({ comp_code: "C001", ord_no: 1, trx_total: 1.36 }, [line()])).toBeNull();
  });
  it("order saved by the old edit path (+1 paisa) is reported", () => {
    const row = checkOrder({ comp_code: "C001", ord_no: 1, trx_total: 1.37, status_flag: "N" }, [line({ trx_total: 1.37 })]);
    expect(row).toMatchObject({ stored: 1.37, recomputed: 1.36, diff: 0.01, stored_lines_sum: 1.37 });
  });
  it("scans the db, reports mismatches and never writes", async () => {
    await OrdMast.create([
      { comp_code: "C001", ord_no: 1, trx_total: 1.36 },
      { comp_code: "C001", ord_no: 2, trx_total: 9.99 },
    ]);
    await OrdTrxfile.create([line(), line({ ord_no: 2 })]);
    const before = JSON.stringify(await OrdMast.find().sort({ ord_no: 1 }).lean());
    const rows = await findMismatches(mongoose.connection.db, { comp_code: "C001" });
    expect(rows.map((r) => r.ord_no)).toEqual([2]);
    expect(JSON.stringify(await OrdMast.find().sort({ ord_no: 1 }).lean())).toBe(before);
  });
});
