import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { useTestDb } from "../helpers/db.js";
import BillTrxMast from "../../models/BillTrxMast.js";
import CompMast from "../../models/CompMast.js";
import { ensureIndexes, loadModels, MODEL_FILES } from "../../scripts/ensure-indexes.js";

useTestDb();

const keys = async (M) => (await M.collection.indexes()).map((i) => JSON.stringify(i.key));

describe("scripts/ensure-indexes.js", () => {
  it("lists every model file (and not the addcustdata data script)", () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "models");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".js") && f !== "addcustdata.js");
    expect([...MODEL_FILES].sort()).toEqual(files.sort());
  });

  it("creates missing indexes (incl. the unique bill number per company + FY), keeps extra ones, is idempotent", async () => {
    const models = await loadModels();
    await BillTrxMast.collection.dropIndexes();
    await BillTrxMast.collection.createIndex({ some_ops_field: 1 }, { name: "ops_extra" });
    expect(await keys(BillTrxMast)).not.toContain(JSON.stringify({ comp_code: 1, fin_year: 1, bill_seq: 1 }));

    const first = await ensureIndexes(models);
    const bill = first.find((r) => r.model === "BillTrxMast");
    expect(bill.failed).toEqual([]);
    expect(bill.created).toEqual(expect.arrayContaining([
      JSON.stringify({ comp_code: 1, fin_year: 1, bill_seq: 1 }),
      JSON.stringify({ comp_code: 1, bill_no: 1 }),
    ]));
    const idx = await BillTrxMast.collection.indexes();
    expect(idx.find((i) => i.name === "comp_code_1_fin_year_1_bill_seq_1").unique).toBe(true);
    expect(idx.find((i) => i.name === "comp_code_1_bill_no_1").unique).toBe(true);
    expect(idx.some((i) => i.name === "ops_extra")).toBe(true); // never drops

    const second = await ensureIndexes(models);
    expect(second.every((r) => r.created.length === 0 && r.failed.length === 0)).toBe(true);
  });

  it("reports (does not hide) an index that can't be built because of duplicate data", async () => {
    await CompMast.collection.dropIndexes();
    await CompMast.collection.insertMany([{ comp_code: "DUP" }, { comp_code: "DUP" }]);
    const report = await ensureIndexes([CompMast]);
    expect(report[0].failed).toEqual([{ index: JSON.stringify({ comp_code: 1 }), error: expect.stringMatching(/Duplicate|E11000/i) }]);
  });
});
