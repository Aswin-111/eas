// scripts/check-order-totals.js — READ-ONLY report of orders whose stored
// totals don't match their lines recomputed with utils/money.js.
// It never writes. Usage (from backend/):
//   node scripts/check-order-totals.js                    # uses MONGO_URI from .env
//   node scripts/check-order-totals.js --comp C001 --csv > mismatches.csv
// Columns: comp_code, ord_no, status, stored, recomputed, diff, stored_lines_sum
import mongoose from "mongoose";
import dotenv from "dotenv";
import { pathToFileURL } from "node:url";
import { computeLine, toPaise, fromPaise } from "../utils/money.js";

dotenv.config();

/** Pure: compare one order header with its lines. Returns a row or null. */
export function checkOrder(order, lines) {
  let recomputed = 0;
  let storedLines = 0;
  for (const l of lines) {
    storedLines += toPaise(Number(l.trx_total || 0));
    const qty = Number(l.item_qty || 0);
    if (qty > 0) {
      recomputed += computeLine({
        qty,
        rate: Number(l.item_price || 0),
        tax: Number(l.item_tax || 0),
        disc: Number(l.item_disc || 0),
      }).total_paise;
    }
  }
  const stored = toPaise(Number(order.trx_total || 0));
  if (stored === recomputed && storedLines === recomputed) return null;
  return {
    comp_code: order.comp_code,
    ord_no: order.ord_no,
    status: order.status_flag || "",
    stored: fromPaise(stored),
    recomputed: fromPaise(recomputed),
    diff: fromPaise(stored - recomputed),
    stored_lines_sum: fromPaise(storedLines),
  };
}

/** Streams orders (optionally one company) and returns mismatch rows. Read-only. */
export async function findMismatches(db, { comp_code } = {}) {
  const filter = comp_code ? { comp_code } : {};
  const rows = [];
  const cursor = db.collection("ordmasts").find(filter, { projection: { comp_code: 1, ord_no: 1, trx_total: 1, status_flag: 1 } }).sort({ comp_code: 1, ord_no: 1 });
  for await (const order of cursor) {
    const lines = await db
      .collection("ordtrxfiles")
      .find({ comp_code: order.comp_code, ord_no: order.ord_no }, { projection: { trx_total: 1, item_qty: 1, item_price: 1, item_tax: 1, item_disc: 1 } })
      .toArray();
    const row = checkOrder(order, lines);
    if (row) rows.push(row);
  }
  return rows;
}

async function main() {
  const args = process.argv.slice(2);
  const comp = args.includes("--comp") ? args[args.indexOf("--comp") + 1] : undefined;
  const csv = args.includes("--csv");
  const uri = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/ezbiz";
  // readPreference secondaryPreferred keeps load off the primary when a replica set exists.
  await mongoose.connect(uri, { readPreference: "secondaryPreferred", autoIndex: false });
  try {
    const rows = await findMismatches(mongoose.connection.db, { comp_code: comp });
    if (csv) {
      console.log("comp_code,ord_no,status,stored,recomputed,diff,stored_lines_sum");
      for (const r of rows) console.log([r.comp_code, r.ord_no, r.status, r.stored, r.recomputed, r.diff, r.stored_lines_sum].join(","));
    } else {
      console.table(rows);
      console.log(`${rows.length} order(s) differ.`);
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((err) => {
    console.error("check-order-totals failed:", err.message);
    process.exit(1);
  });
}
