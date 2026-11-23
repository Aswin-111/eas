// scripts/check-tax-settings.js — READ-ONLY. Never writes.
// For the owner's decisions on cess and price_inc (fix_report.md §3).
// Usage (from backend/):  node scripts/check-tax-settings.js [--days 90]
import mongoose from "mongoose";
import dotenv from "dotenv";
import { pathToFileURL } from "node:url";

dotenv.config();

export const FORMULA_STATEMENT =
  "Current money formula treats item master prices (item_price1/item_price2) as TAX-INCLUSIVE: " +
  "the app divides tax out to get the rate, then adds tax back per line. Cess is never charged.";

const isoDaysAgo = (days, now = new Date()) =>
  new Date(now.getTime() - days * 86400000).toISOString().split("T")[0];

/** Pure report builder from plain arrays (unit-testable). */
export async function buildTaxReport(db, { days = 90, now = new Date() } = {}) {
  const cutoff = isoDaysAgo(days, now);
  const companies = await db.collection("compmasts")
    .find({}, { projection: { comp_code: 1, comp_name: 1, price_inc: 1, gst_type: 1 } })
    .sort({ comp_code: 1 }).toArray();

  const rows = [];
  for (const c of companies) {
    const comp_code = c.comp_code;
    const item_count = await db.collection("itemmasts").countDocuments({ comp_code });
    const cessItems = await db.collection("itemmasts")
      .find({ comp_code, item_cess: { $gt: 0 } }, { projection: { item_code: 1 } })
      .sort({ item_code: 1 }).toArray();
    const cessCodes = cessItems.map((i) => i.item_code);

    let orders_with_cess_items = 0;
    if (cessCodes.length) {
      const ordNos = await db.collection("ordtrxfiles").distinct("ord_no", {
        comp_code,
        ord_date: { $gte: cutoff },
        item_code: { $in: cessCodes },
      });
      orders_with_cess_items = ordNos.length;
    }

    rows.push({
      comp_code,
      comp_name: c.comp_name || "",
      price_inc: c.price_inc,
      gst_type: c.gst_type ?? "",
      item_count,
      cess_items: cessCodes.length,
      cess_examples: cessCodes.slice(0, 5).join(" "),
      [`orders_${days}d_with_cess_items`]: orders_with_cess_items,
      formula_matches_price_inc: c.price_inc === true ? "yes" : "NO (prices treated as tax-inclusive)",
    });
  }
  return { statement: FORMULA_STATEMENT, cutoff, rows };
}

async function main() {
  const args = process.argv.slice(2);
  const days = args.includes("--days") ? Number(args[args.indexOf("--days") + 1]) : 90;
  await mongoose.connect(process.env.MONGO_URI || "mongodb://127.0.0.1:27017/ezbiz", {
    readPreference: "secondaryPreferred",
    autoIndex: false,
  });
  try {
    const report = await buildTaxReport(mongoose.connection.db, { days });
    console.log(report.statement);
    console.table(report.rows);
  } finally {
    await mongoose.disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((err) => {
    console.error("check-tax-settings failed:", err.message);
    process.exit(1);
  });
}
