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

/**
 * POSSIBLE re-open discounts (old cart bug, fixed on this branch): re-opening
 * a cart item removed tax a second time, so the stored rate is about
 * price / (1 + tax%)² instead of price / (1 + tax%). Item prices may have
 * changed since the order, so every row is only "possible".
 * Pure: takes a stored line and the current item master row.
 */
export function possibleReopenDiscount(line, item, tolerance = 0.01) {
  const tax = Number(line.item_tax || 0);
  const qty = Number(line.item_qty || 0);
  if (!item || tax <= 0 || qty <= 0) return null;
  const stored = Number(line.item_price || 0);
  for (const key of ["item_price1", "item_price2"]) {
    const price = Number(item[key] || 0);
    if (price <= 0) continue;
    const correctRate = Number((price / (1 + tax / 100)).toFixed(2));
    const reopenedRate = Number((correctRate / (1 + tax / 100)).toFixed(2));
    if (Math.abs(stored - reopenedRate) <= tolerance && Math.abs(stored - correctRate) > tolerance) {
      const disc = Number(line.item_disc || 0);
      const correct = computeLine({ qty, rate: correctRate, tax, disc }).total_paise;
      return {
        comp_code: line.comp_code,
        ord_no: line.ord_no,
        item_code: line.item_code,
        stored_price: stored,
        item_price: price,
        price_field: key,
        estimated_shortfall: fromPaise(correct - toPaise(Number(line.trx_total || 0))),
      };
    }
  }
  return null;
}

/** Scan order lines against the current item master. Read-only. */
export async function findPossibleReopenDiscounts(db, { comp_code } = {}) {
  const rows = [];
  const filter = comp_code ? { comp_code } : {};
  const itemCache = new Map();
  const cursor = db.collection("ordtrxfiles")
    .find({ ...filter, item_tax: { $gt: 0 } }, { projection: { comp_code: 1, ord_no: 1, item_code: 1, item_qty: 1, item_price: 1, item_tax: 1, item_disc: 1, trx_total: 1 } })
    .sort({ comp_code: 1, ord_no: 1, line_no: 1 });
  for await (const line of cursor) {
    const key = `${line.comp_code}|${line.item_code}`;
    if (!itemCache.has(key)) {
      itemCache.set(key, await db.collection("itemmasts").findOne(
        { comp_code: line.comp_code, item_code: line.item_code },
        { projection: { item_price1: 1, item_price2: 1 } }
      ));
    }
    const row = possibleReopenDiscount(line, itemCache.get(key));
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
    const reopen = await findPossibleReopenDiscounts(mongoose.connection.db, { comp_code: comp });
    console.log("");
    console.log("POSSIBLE re-open discounts (item prices may have changed since the order):");
    if (csv) {
      console.log("comp_code,ord_no,item_code,stored_price,item_price,price_field,estimated_shortfall");
      for (const r of reopen) console.log([r.comp_code, r.ord_no, r.item_code, r.stored_price, r.item_price, r.price_field, r.estimated_shortfall].join(","));
    } else {
      console.table(reopen);
      console.log(`${reopen.length} possible line(s).`);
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
