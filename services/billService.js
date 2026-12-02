// services/billService.js — billing mode (docs/billing_mode_spec.md).
//  - money through utils/money.js (same line formula as orders, exact paise)
//  - bill numbers from an atomic per-(company, financial year) counter
//  - idempotent by client_bill_id; a number taken for a bill that could not
//    be saved is kept as a cancelled placeholder (no silent gaps)
//  - bills are immutable for reps; only the billing software changes status
import mongoose from "mongoose";
import BillTrxMast from "../models/BillTrxMast.js";
import BillTrxFile from "../models/BillTrxFile.js";
import CustMast from "../models/CustMast.js";
import ItemMast from "../models/ItemMast.js";
import Counter from "../models/Counter.js";
import { computeOrder, fromPaise, toPaise } from "../utils/money.js";
import { HttpError, validateLines } from "./orderService.js";
import { billCounterId, firstSeqOfYear, getCompany } from "./companyService.js";
import {
  BILL_NO_MAX,
  amountInWords,
  finYearLabel,
  formatBillNo,
  gstinState,
  istDateTime,
  normGstin,
  taxSummary,
} from "../utils/billing.js";

const str = (v, max = 500) => (v === undefined || v === null ? "" : String(v).trim().slice(0, max));
const numOr = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const isDupKey = (err) => err && (err.code === 11000 || err?.writeErrors?.some?.((e) => e.code === 11000));
const dupOn = (err, field) => isDupKey(err) && JSON.stringify(err.keyPattern || err.keyValue || err.message || "").includes(field);
const EPOCH = new Date(0);
const PAY_MODES = ["CASH", "UPI", "CREDIT"];

// ---- numbering ----------------------------------------------------------------

/** Take the next bill number for `now`'s financial year. */
export async function takeBillNumber(comp_code, settings, now = new Date()) {
  const fin_year = finYearLabel(now);
  const _id = billCounterId(comp_code, fin_year);
  if (!(await Counter.exists({ _id }))) {
    const start = await firstSeqOfYear(comp_code, settings, fin_year);
    await Counter.create({ _id, seq: start - 1 }).catch((err) => {
      if (!isDupKey(err)) throw err; // another bill created it first
    });
  }
  // Refuse before taking a number when the next one would be too long.
  const peek = await Counter.findById(_id).lean();
  const nextNo = formatBillNo(settings, peek.seq + 1, fin_year);
  if (nextNo.length > BILL_NO_MAX) throw tooLong(nextNo);

  const c = await Counter.findByIdAndUpdate(_id, { $inc: { seq: 1 } }, { new: true }).lean();
  const bill_no = formatBillNo(settings, c.seq, fin_year);
  if (bill_no.length > BILL_NO_MAX) {
    // Lost a race at the length boundary: give the number back if still last.
    await Counter.updateOne({ _id, seq: c.seq }, { $inc: { seq: -1 } });
    throw tooLong(bill_no);
  }
  return { fin_year, bill_seq: c.seq, bill_no };
}

const tooLong = (no) =>
  new HttpError(409, `Bill number "${no}" would be longer than ${BILL_NO_MAX} characters. Ask the office to shorten the bill prefix or format.`);

// ---- balance and stock ---------------------------------------------------------
// Bills the billing software has not reflected yet: status N, or status Y
// imported after the record's last sync. Cancelled bills never count.

const unreflected = (syncedAt) => ({
  $or: [{ status: "N" }, { status: "Y", imported_at: { $gt: syncedAt || EPOCH } }],
});

/** Map cust_code → pending paise (bill total − amount received). */
export async function pendingBalances(comp_code, customers) {
  const list = customers.filter((c) => c && c.cust_code !== undefined && c.cust_code !== null);
  if (!list.length) return new Map();
  const rows = await BillTrxMast.aggregate([
    {
      $match: {
        comp_code,
        $or: list.map((c) => ({ act_code: String(c.cust_code), ...unreflected(c.last_synced_at) })),
      },
    },
    { $group: { _id: "$act_code", paise: { $sum: { $subtract: ["$total_paise", "$received_paise"] } } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.paise]));
}

/** Map item_code → quantity (qty + free) on bills not yet reflected. */
export async function pendingStock(comp_code, items) {
  const list = items.filter((i) => i && i.item_code !== undefined && i.item_code !== null);
  if (!list.length) return new Map();
  const rows = await BillTrxFile.aggregate([
    {
      $match: {
        comp_code,
        $or: list.map((i) => ({ item_code: String(i.item_code), ...unreflected(i.last_synced_at) })),
      },
    },
    { $group: { _id: "$item_code", qty: { $sum: { $add: ["$item_qty", { $ifNull: ["$item_free", 0] }] } } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.qty]));
}

const round6 = (n) => Number(Number(n).toFixed(6));

/** display_balance = Old_bal + unreflected bills (rupees). */
export const displayBalance = (cust, pending) => fromPaise(toPaise(numOr(cust?.Old_bal)) + (pending || 0));
/** display_stock = item_qty − unreflected bill quantities (may go negative). */
export const displayStock = (item, pending) => round6(numOr(item?.item_qty) - (pending || 0));

// ---- create ---------------------------------------------------------------------

function buildBillLine(ctx, raw, c, index) {
  const pick = (...keys) => {
    for (const k of keys) if (raw[k] !== undefined && raw[k] !== null) return str(raw[k]);
    return "";
  };
  return {
    comp_code: ctx.comp_code,
    bill_id: ctx.bill_id,
    bill_no: ctx.bill_no,
    line_no: index + 1,
    bill_date: ctx.bill_date,
    item_code: pick("item_code"),
    item_name: pick("item_name"),
    item_qty: c.qty,
    item_free: c.free,
    item_mrp: numOr(raw.item_mrp ?? raw.mrp, 0),
    item_price: c.rate,
    item_tax: c.tax,
    item_disc: c.disc,
    item_cess: c.cess,
    item_netrate: fromPaise(toPaise(c.netrate)),
    item_offer: pick("item_offer", "offer"),
    item_uom: pick("item_uom"),
    hsn_code: pick("hsn_code"),
    taxable: fromPaise(c.taxable_paise),
    tax_amount: fromPaise(c.total_paise - c.taxable_paise),
    trx_total: c.total,
    status: "N",
    imported_at: null,
  };
}

function readPayment(payment) {
  const p = payment && typeof payment === "object" && !Array.isArray(payment) ? payment : {};
  const mode = str(p.mode || "CASH").toUpperCase();
  if (!PAY_MODES.includes(mode)) throw new HttpError(400, "payment.mode must be CASH, UPI or CREDIT");
  const raw = p.amount_received ?? 0;
  if (typeof raw === "object" && raw !== null) throw new HttpError(400, "payment.amount_received must be a number");
  const amount = raw === "" ? 0 : Number(raw);
  if (!Number.isFinite(amount) || amount < 0) throw new HttpError(400, "payment.amount_received must be 0 or more");
  return { mode, received_paise: toPaise(amount) };
}

async function existingByClientId(comp_code, client_bill_id) {
  if (!client_bill_id) return null;
  return BillTrxMast.findOne({ comp_code, client_bill_id: { $eq: client_bill_id, $type: "string" } }).lean();
}

/** Full bill data (header + lines) as the app prints it. */
export async function loadBill(comp_code, filter) {
  const bill = await BillTrxMast.findOne({ comp_code, ...filter }).lean();
  if (!bill) return null;
  const items = await BillTrxFile.find({ comp_code, bill_id: bill._id }).sort({ line_no: 1 }).lean();
  return { bill, items };
}

async function savePlaceholder(base, reason) {
  // Keep the number so the series stays consecutive; never reuse it.
  await BillTrxMast.updateOne(
    { comp_code: base.comp_code, bill_no: base.bill_no },
    {
      $set: { ...base, status: "C", status_reason: reason, placeholder: true },
      $unset: { client_bill_id: 1 },
    },
    { upsert: true }
  );
  await BillTrxFile.deleteMany({ comp_code: base.comp_code, bill_no: base.bill_no }).catch(() => {});
}

/**
 * Create a bill. Returns { bill, items, duplicate }.
 * body: order payload (customer, order_details) + client_bill_id + payment.
 */
export async function createBill({ comp_code, user_id, user_name, body, now = new Date() }) {
  const { order_details, customer } = body || {};
  const client_bill_id =
    typeof body?.client_bill_id === "string" && body.client_bill_id.trim() ? body.client_bill_id.trim().slice(0, 100) : undefined;

  const prior = await existingByClientId(comp_code, client_bill_id);
  if (prior) return { ...(await loadBill(comp_code, { _id: prior._id })), duplicate: true };

  const validated = validateLines(order_details);
  const money = computeOrder(validated.map((v) => v.line));
  const pay = readPayment(body?.payment);
  const settings = await getCompany(comp_code);
  if (!["N", "R", "C"].includes(settings.gst_type)) {
    throw new HttpError(409, "Company GST type not set — sync company settings first");
  }

  // Customer snapshot and balance.
  const cust = customer && typeof customer === "object" ? customer : {};
  const act_code = str(cust.code);
  const custDoc = act_code ? await CustMast.findOne({ comp_code, cust_code: act_code }).lean() : null;
  const custGstin = normGstin(cust.gstin || cust.cust_gst || custDoc?.cust_gst);
  const custState = gstinState(custGstin);
  const companyState = settings.state_code ? { code: settings.state_code, name: settings.state_name } : null;
  // A customer without a (valid) GSTIN counts as the company's own state.
  const place = custState || companyState;
  const interState = settings.gst_type === "R" && !!custState && !!companyState && custState.code !== companyState.code;
  const summary = taxSummary(money.lines, { gst_type: settings.gst_type, interState });

  const pending = act_code ? (await pendingBalances(comp_code, [custDoc || { cust_code: act_code }])).get(act_code) || 0 : 0;
  const before_paise = toPaise(numOr(custDoc?.Old_bal)) + pending;
  const after_paise = before_paise + money.total_paise - pay.received_paise;

  const { date: bill_date, time: bill_time } = istDateTime(now);
  const number = await takeBillNumber(comp_code, settings, now);

  const header = {
    comp_code,
    ...number,
    bill_date,
    bill_time,
    status: "N",
    imported_at: null,
    gst_type: settings.gst_type,
    company: {
      name: settings.comp_name,
      address_one: settings.comp_address_one,
      address_two: settings.comp_address_two,
      phone: settings.comp_phone,
      gstin: settings.gst_type === "N" ? "" : settings.comp_gst_num,
      state_code: settings.state_code,
      state_name: settings.state_name,
      bank_name: settings.bank_name,
      bank_acc_no: settings.bank_acc_no,
      bank_ifsc: settings.bank_ifsc,
      upi_id: settings.upi_id,
      terms: settings.inv_msgs,
    },
    act_code,
    customer: {
      code: act_code,
      name: str(cust.name || custDoc?.cust_name),
      address: str(cust.address || custDoc?.cust_address),
      phone: str(cust.phone || custDoc?.cust_phone),
      area: str(cust.area || custDoc?.cust_area),
      type: str(cust.type || custDoc?.cust_type),
      gstin: custState ? custGstin : "",
      state_code: place?.code ?? null,
      state_name: place?.name ?? null,
    },
    place_of_supply: place ? { code: place.code, name: place.name } : null,
    inter_state: interState,
    tax_summary: summary,
    trx_total: money.trx_total,
    trx_netamount: money.trx_total,
    trx_disc: fromPaise(money.disc_paise),
    total_paise: money.total_paise,
    taxable_paise: summary.taxable_paise,
    tax_paise: summary.tax_paise,
    disc_paise: money.disc_paise,
    amount_in_words: amountInWords(money.total_paise),
    pay_mode: pay.mode,
    amount_received: fromPaise(pay.received_paise),
    received_paise: pay.received_paise,
    balance_before: fromPaise(before_paise),
    balance_after: fromPaise(after_paise),
    user_code: user_id,
    ...(user_name ? { user_name: str(user_name) } : {}),
    line_count: validated.length,
  };

  let master;
  try {
    master = await BillTrxMast.create({ ...header, ...(client_bill_id ? { client_bill_id } : {}) });
  } catch (err) {
    if (client_bill_id && dupOn(err, "client_bill_id")) {
      // The same bill was saved by a parallel retry: give back that bill and
      // keep the number we took as a placeholder so there is no gap.
      await savePlaceholder(header, "Duplicate submit; the first copy was kept").catch(() => {});
      const again = await existingByClientId(comp_code, client_bill_id);
      if (again) return { ...(await loadBill(comp_code, { _id: again._id })), duplicate: true };
    }
    await savePlaceholder(header, `Not saved: ${err.message}`.slice(0, 300)).catch((e) =>
      console.error(`[bills] placeholder failed for ${comp_code} ${header.bill_no}:`, e.message)
    );
    console.error(`[bills] header failed for ${comp_code} ${header.bill_no}:`, err.message);
    throw new HttpError(500, "The bill could not be saved. Please try again.");
  }

  const ctx = { comp_code, bill_id: master._id, bill_no: header.bill_no, bill_date };
  const lineDocs = validated.map((v, i) => buildBillLine(ctx, v.raw, money.lines[i], i));
  try {
    await BillTrxFile.insertMany(lineDocs);
  } catch (err) {
    await savePlaceholder(header, `Not saved: ${err.message}`.slice(0, 300)).catch(() => {});
    console.error(`[bills] lines failed for ${comp_code} ${header.bill_no}, kept as cancelled placeholder:`, err.message);
    throw new HttpError(500, "The bill could not be saved. Please try again.");
  }

  return { ...(await loadBill(comp_code, { _id: master._id })), duplicate: false };
}

// ---- app reads --------------------------------------------------------------------

export async function getBillForRep(comp_code, user_code, id) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) throw new HttpError(400, "Invalid bill id");
  const data = await loadBill(comp_code, { _id: new mongoose.Types.ObjectId(String(id)), user_code, placeholder: { $ne: true } });
  if (!data) throw new HttpError(404, "Bill not found");
  return data;
}

// ---- billing software: status ----------------------------------------------------

export async function updateBillStatus(comp_code, { bill_no, status_flag, updated_at, reason } = {}) {
  if (typeof bill_no !== "string" || !bill_no.trim()) throw new HttpError(400, "bill_no is required");
  if (!status_flag) throw new HttpError(400, "status_flag is required");
  const status = String(status_flag).trim().toUpperCase();
  if (!["N", "Y", "C"].includes(status)) throw new HttpError(400, "status_flag must be N, Y or C");

  const filter = { comp_code, bill_no: bill_no.trim() };
  const existing = await BillTrxMast.findOne(filter).lean();
  if (!existing) throw new HttpError(404, `Bill ${bill_no} not found for this company.`);
  if (existing.placeholder) throw new HttpError(409, "This bill number was never saved (cancelled placeholder) and cannot change status.");

  const hasUpdatedAt = updated_at !== undefined && updated_at !== null && String(updated_at).trim() !== "";
  if (hasUpdatedAt) {
    const pulledAt = new Date(String(updated_at).trim());
    if (Number.isNaN(pulledAt.getTime())) throw new HttpError(400, "updated_at must be a valid date/ISO string");
    filter.updatedAt = pulledAt;
  }
  const imported_at = status === "Y" ? new Date() : null;
  const set = { status, imported_at };
  if (status === "C") set.status_reason = str(reason) || "Cancelled in the billing software";
  const updated = await BillTrxMast.findOneAndUpdate(filter, { $set: set }, { new: true }).lean();
  if (!updated) throw new HttpError(409, "This bill was changed after you pulled it. Pull again before updating it.");
  await BillTrxFile.updateMany({ comp_code, bill_id: updated._id }, { $set: { status, imported_at } });
  return updated;
}
