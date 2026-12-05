// services/orderService.js — order create / update / delete with:
//  - server-side money (utils/money.js); client subtotal/trx_total ignored
//  - sequential ord_no from an atomic per-company counter (+ retry on dup)
//  - idempotency via optional client_order_id
//  - compensation instead of transactions (works without a replica set)
//  - a short edit lock so concurrent PUTs cannot interleave line writes
import { randomUUID } from "crypto";
import OrdMast from "../models/OrdMast.js";
import OrdTrxfile from "../models/OrdTrxfile.js";
import Counter from "../models/Counter.js";
import { computeOrder, computeLine, normaliseLine, fromPaise, toPaise } from "../utils/money.js";
import { istDateTime } from "../utils/billing.js";

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const BILLED_MESSAGE = "Already billed — make changes in the billing software";
export const CANCELLED_MESSAGE = "Cancelled in the billing software";
// Orders the app may no longer edit or delete: billed (Y) or cancelled (C).
const LOCKED_STATUSES = ["Y", "C"];
const lockedError = (status) =>
  status === "C" ? new HttpError(409, CANCELLED_MESSAGE) : status === "Y" ? new HttpError(409, BILLED_MESSAGE) : null;
const MAX_LINES = 1000;
const ORD_NO_ATTEMPTS = 5;
const EDIT_LOCK_MS = 30000;

const str = (v, max = 500) => (v === undefined || v === null ? "" : String(v).trim().slice(0, max));
const numOr = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const isDupKey = (err) => err && (err.code === 11000 || err?.writeErrors?.some?.((e) => e.code === 11000));
const dupOn = (err, field) => isDupKey(err) && JSON.stringify(err.keyPattern || err.keyValue || err.message || "").includes(field);

export function validateLines(rawLines, fallbacks = []) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new HttpError(400, "At least one item is required");
  }
  if (rawLines.length > MAX_LINES) throw new HttpError(400, `Too many items (max ${MAX_LINES})`);
  return rawLines.map((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, `line ${i + 1}: invalid item`);
    }
    const { line, error } = normaliseLine(raw, i, fallbacks[i] || {});
    if (error) throw new HttpError(400, error);
    return { raw, line };
  });
}

function buildLineDoc({ comp_code, ord_no, ord_date, status_flag }, raw, computed, index, stored = {}) {
  const pickStr = (keys, fb) => {
    for (const k of keys) if (raw[k] !== undefined && raw[k] !== null) return str(raw[k]);
    return fb ?? "";
  };
  return {
    comp_code,
    ord_no,
    line_no: index + 1,
    ord_date,
    item_code: pickStr(["item_code"], stored.item_code),
    item_name: pickStr(["item_name"], stored.item_name),
    item_qty: computed.qty,
    item_mrp: numOr(raw.item_mrp ?? raw.mrp, stored.item_mrp ?? 0),
    item_price: computed.rate,
    item_tax: computed.tax,
    item_disc: computed.disc,
    item_cess: computed.cess,
    item_free: computed.free,
    item_offer: pickStr(["item_offer", "offer"], stored.item_offer),
    item_netrate: fromPaise(toPaise(computed.netrate)),
    item_uom: pickStr(["item_uom"], stored.item_uom),
    hsn_code: pickStr(["hsn_code"], stored.hsn_code),
    trx_total: computed.total,
    status_flag,
  };
}

async function resyncCounter(comp_code) {
  const last = await OrdMast.findOne({ comp_code }).sort({ ord_no: -1 }).select("ord_no").lean();
  await Counter.updateOne({ _id: `ord_no:${comp_code}` }, { $max: { seq: last?.ord_no || 0 } }, { upsert: true });
}

export async function nextOrdNo(comp_code) {
  const _id = `ord_no:${comp_code}`;
  let c = await Counter.findOneAndUpdate({ _id }, { $inc: { seq: 1 } }, { new: true }).lean();
  if (!c) {
    const last = await OrdMast.findOne({ comp_code }).sort({ ord_no: -1 }).select("ord_no").lean();
    try {
      await Counter.create({ _id, seq: last?.ord_no || 0 });
    } catch (err) {
      if (!isDupKey(err)) throw err; // another request created it first
    }
    c = await Counter.findOneAndUpdate({ _id }, { $inc: { seq: 1 } }, { new: true }).lean();
  }
  return c.seq;
}

/** Wait (bounded) until a concurrently-created order has all its lines. */
async function loadCompleteOrder(comp_code, ord_no, { waitMs = 5000 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const master = await OrdMast.findOne({ comp_code, ord_no }).lean();
    if (!master) return null;
    const lines = await OrdTrxfile.find({ comp_code, ord_no }).sort({ line_no: 1 }).lean();
    if (lines.length > 0 && lines.length >= (master.line_count || 0)) return { master, lines };
    if (Date.now() >= deadline) {
      throw new HttpError(409, `Order #${ord_no} is still being saved. Please check Order History before submitting again.`, { ord_no });
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function existingByClientId(comp_code, client_order_id) {
  if (!client_order_id) return null;
  const found = await OrdMast.findOne({ comp_code, client_order_id: { $eq: client_order_id, $type: "string" } }).select("ord_no").lean();
  if (!found) return null;
  return loadCompleteOrder(comp_code, found.ord_no);
}

/**
 * Create an order. Returns { master, lines, duplicate } — duplicate=true when
 * the same client_order_id was already saved (caller re-sends that bill).
 */
export async function createOrder({ comp_code, user_id, user_name, body }) {
  const { order_details, customer } = body || {};
  const validated = validateLines(order_details);
  const order = computeOrder(validated.map((v) => v.line));

  const client_order_id =
    typeof body?.client_order_id === "string" && body.client_order_id.trim()
      ? body.client_order_id.trim().slice(0, 100)
      : undefined;

  const prior = await existingByClientId(comp_code, client_order_id);
  if (prior) return { ...prior, duplicate: true };

  // Calendar date and clock time in IST (Asia/Kolkata), the same as bills;
  // the server runs in UTC. Same "YYYY-MM-DD" / "HH:MM:SS" strings as before.
  const { date: ord_date, time: ord_time } = istDateTime(new Date());
  const cust = customer && typeof customer === "object" ? customer : {};

  let master;
  for (let attempt = 1; ; attempt++) {
    const ord_no = await nextOrdNo(comp_code);
    try {
      master = await OrdMast.create({
        comp_code,
        ord_no,
        ord_date,
        ord_time,
        act_code: str(cust.code),
        act_name: str(cust.name),
        act_phone: str(cust.phone),
        act_address: str(cust.address),
        act_area: str(cust.area),
        act_type: str(cust.type),
        // trx_disc is not set on create (same as main; VB6 reads this header).
        trx_total: order.trx_total,
        trx_netamount: order.trx_total,
        user_code: user_id,
        ...(user_name ? { user_name: str(user_name) } : {}),
        status_flag: "N",
        line_count: validated.length,
        ...(client_order_id ? { client_order_id } : {}),
      });
      break;
    } catch (err) {
      if (client_order_id && dupOn(err, "client_order_id")) {
        const again = await existingByClientId(comp_code, client_order_id);
        if (again) return { ...again, duplicate: true };
      }
      if (dupOn(err, "ord_no") && attempt < ORD_NO_ATTEMPTS) {
        await resyncCounter(comp_code); // counter behind (orders created elsewhere)
        continue;
      }
      throw err;
    }
  }

  const ctx = { comp_code, ord_no: master.ord_no, ord_date, status_flag: "N" };
  const lineDocs = validated.map((v, i) => buildLineDoc(ctx, v.raw, order.lines[i], i));
  let lines;
  try {
    lines = await OrdTrxfile.insertMany(lineDocs);
  } catch (err) {
    // Compensate: never leave a header without its lines.
    await OrdTrxfile.deleteMany({ comp_code, ord_no: master.ord_no }).catch(() => {});
    await OrdMast.deleteOne({ _id: master._id }).catch(() => {});
    console.error(`[orders] lines failed for ${comp_code}#${master.ord_no}, order rolled back:`, err.message);
    throw new HttpError(500, "The order could not be saved. Please try again.");
  }

  return { master: master.toObject(), lines: lines.map((l) => l.toObject()), duplicate: false };
}

async function acquireEditLock(order) {
  const lockId = randomUUID();
  const now = new Date();
  const locked = await OrdMast.findOneAndUpdate(
    {
      _id: order._id,
      status_flag: { $nin: LOCKED_STATUSES },
      $or: [{ edit_lock_until: { $exists: false } }, { edit_lock_until: null }, { edit_lock_until: { $lt: now } }],
    },
    { $set: { edit_lock: lockId, edit_lock_until: new Date(now.getTime() + EDIT_LOCK_MS) } },
    { new: true }
  ).lean();
  if (locked) return lockId;
  const fresh = await OrdMast.findById(order._id).select("status_flag").lean();
  if (lockedError(fresh?.status_flag)) throw lockedError(fresh.status_flag);
  throw new HttpError(409, "This order is being updated on another device. Please try again in a moment.");
}

const releaseEditLock = (orderId, lockId) =>
  OrdMast.updateOne({ _id: orderId, edit_lock: lockId }, { $unset: { edit_lock: 1, edit_lock_until: 1 } }).catch(() => {});

/** Update an order's customer + lines from the app. status_flag from the app is ignored. */
export async function updateOrder({ comp_code, user_code, ord_no, body }) {
  const existing = await OrdMast.findOne({ comp_code, ord_no, user_code }).lean();
  if (!existing) throw new HttpError(404, "Order not found");
  if (lockedError(existing.status_flag)) throw lockedError(existing.status_flag);

  const { customer, items, ord_date, ord_time } = body || {};
  if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, "At least one item is required");

  // Lock first, then read the current lines/header under the lock, so a PUT
  // that waited behind another never restores a stale version.
  const lockId = await acquireEditLock(existing);
  try {
    return await updateLocked({ comp_code, ord_no, user_code, lockId, items, customer, ord_date, ord_time });
  } finally {
    await releaseEditLock(existing._id, lockId);
  }
}

async function updateLocked({ comp_code, ord_no, user_code, lockId, items, customer, ord_date, ord_time }) {
  const existing = await OrdMast.findOne({ comp_code, ord_no, user_code }).lean();
  if (!existing) throw new HttpError(404, "Order not found");
  if (lockedError(existing.status_flag)) throw lockedError(existing.status_flag);
  const oldLines = await OrdTrxfile.find({ comp_code, ord_no }).sort({ line_no: 1 }).lean();

  // Old app versions omit newer fields (e.g. free): keep the stored value
  // for that item (matched by item_code, in order).
  const used = new Set();
  const storedFor = items.map((raw) => {
    const code = str(raw?.item_code);
    const idx = oldLines.findIndex((l, i) => !used.has(i) && l.item_code === code);
    if (idx < 0) return null;
    used.add(idx);
    return oldLines[idx];
  });
  const fallbacks = storedFor.map((s) =>
    s ? { qty: s.item_qty, rate: s.item_price, tax: s.item_tax, disc: s.item_disc, cess: s.item_cess, free: s.item_free } : {}
  );

  const validated = validateLines(items, fallbacks);
  const order = computeOrder(validated.map((v) => v.line));

  const newDate = str(ord_date) || existing.ord_date;
  const ctx = { comp_code, ord_no, ord_date: newDate, status_flag: existing.status_flag };
  const lineDocs = validated.map((v, i) => buildLineDoc(ctx, v.raw, order.lines[i], i, storedFor[i] || {}));

  // Only touch the lines while the edit lock is still ours: if it expired and
  // another device took over, its lines must never be overwritten.
  const restoreOld = async () => {
    const stillOurs = await OrdMast.exists({ _id: existing._id, edit_lock: lockId });
    if (!stillOurs) return false;
    await OrdTrxfile.deleteMany({ comp_code, ord_no });
    if (oldLines.length) await OrdTrxfile.insertMany(oldLines);
    return true;
  };

  {
    try {
      await OrdTrxfile.deleteMany({ comp_code, ord_no });
      await OrdTrxfile.insertMany(lineDocs);
    } catch (err) {
      await restoreOld().catch((e) => console.error(`[orders] restore failed ${comp_code}#${ord_no}:`, e.message));
      console.error(`[orders] update lines failed ${comp_code}#${ord_no}, old lines restored:`, err.message);
      throw new HttpError(500, "The order could not be updated. Your previous version is unchanged. Please try again.");
    }

    const cust = customer && typeof customer === "object" ? customer : {};
    const keep = (v, fb) => (v === undefined || v === null ? fb : str(v));
    let updated;
    try {
      updated = await OrdMast.updateOne(
        { _id: existing._id, edit_lock: lockId, status_flag: { $nin: LOCKED_STATUSES } },
        {
          $set: {
            ord_date: newDate,
            ord_time: str(ord_time) || existing.ord_time,
            act_code: keep(cust.code, existing.act_code),
            act_name: keep(cust.name, existing.act_name),
            act_phone: keep(cust.phone, existing.act_phone),
            act_address: keep(cust.address, existing.act_address),
            act_area: keep(cust.area, existing.act_area),
            act_type: keep(cust.type, existing.act_type),
            // trx_disc is never set (same as create): the app has only line
            // discounts, and a bill-level trx_disc could be applied twice.
            trx_total: order.trx_total,
            trx_netamount: order.trx_total,
            line_count: lineDocs.length,
          },
          $unset: { edit_lock: 1, edit_lock_until: 1 },
        }
      );
    } catch (err) {
      await restoreOld().catch(() => {});
      throw new HttpError(500, "The order could not be updated. Your previous version is unchanged. Please try again.");
    }
    if (updated.matchedCount !== 1) {
      // Either billed meanwhile (lock still ours → put the old lines back) or
      // our lock expired and another device took over (leave its lines alone).
      const restored = await restoreOld().catch(() => false);
      if (restored) {
        const fresh = await OrdMast.findById(existing._id).select("status_flag").lean();
        throw lockedError(fresh?.status_flag) || new HttpError(409, BILLED_MESSAGE);
      }
      throw new HttpError(409, "This order was changed on another device. Please reopen it and try again.");
    }
  }

  return {
    ord_no,
    trx_total: order.trx_total,
    trx_netamount: order.trx_total,
    item_count: lineDocs.length,
  };
}

/** Delete an order from the app (blocked once billed). */
export async function deleteOrder({ comp_code, user_code, ord_no }) {
  const existing = await OrdMast.findOne({ comp_code, ord_no, user_code }).lean();
  if (!existing) throw new HttpError(404, "Order not found");
  if (lockedError(existing.status_flag)) throw lockedError(existing.status_flag);

  const lockId = await acquireEditLock(existing);
  // Delete the header first (guarded by the lock and not-billed), then lines,
  // so a concurrent "mark billed" can't leave a billed header without lines.
  const orderDeleteResult = await OrdMast.deleteOne({ _id: existing._id, edit_lock: lockId, status_flag: { $nin: LOCKED_STATUSES } });
  if (orderDeleteResult.deletedCount !== 1) {
    await releaseEditLock(existing._id, lockId);
    const fresh = await OrdMast.findById(existing._id).select("status_flag").lean();
    throw lockedError(fresh?.status_flag) || new HttpError(409, BILLED_MESSAGE);
  }
  const lineDeleteResult = await OrdTrxfile.deleteMany({ comp_code, ord_no });
  return { ord_no, deletedLineItems: lineDeleteResult.deletedCount, deletedOrders: orderDeleteResult.deletedCount };
}

/** Rupee summary for one order's stored lines (detail screen). */
export function summariseStoredLines(lines) {
  let total_qty = 0;
  let subtotal_paise = 0;
  let taxable_paise = 0;
  let disc_paise = 0;
  for (const l of lines) {
    const qty = numOr(l.item_qty);
    total_qty += qty;
    subtotal_paise += toPaise(numOr(l.trx_total));
    if (qty > 0) {
      const c = computeLine({ qty, rate: numOr(l.item_price), tax: numOr(l.item_tax), disc: numOr(l.item_disc) });
      taxable_paise += c.taxable_paise;
      disc_paise += c.disc_paise;
    }
  }
  return {
    total_qty: Number(total_qty.toFixed(6)), // no float noise (1.1 + 2.2)
    subtotal: fromPaise(subtotal_paise),
    taxable: fromPaise(taxable_paise),
    tax: fromPaise(subtotal_paise - taxable_paise),
    discount: fromPaise(disc_paise),
  };
}

