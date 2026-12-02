// Company settings for billing mode (docs/billing_mode_spec.md).
import CompMast from "../models/CompMast.js";
import Counter from "../models/Counter.js";
import BillTrxMast from "../models/BillTrxMast.js";
import { HttpError } from "./orderService.js";
import {
  BILL_NO_MAX,
  SAFE_CODE,
  ZERO_PATTERN,
  finYearLabel,
  formatBillNo,
  gstinState,
  isValidGstin,
  normGstin,
} from "../utils/billing.js";

const TEXT_FIELDS = [
  "comp_name", "comp_address_one", "comp_address_two", "comp_phone", "comp_email",
  "comp_gst_num", "prefix", "suffix", "inv_msgs", "fin_year",
  "bill_format", "bill_fy_separator", "bank_name", "bank_acc_no", "bank_ifsc", "upi_id",
];
const MAX_TEXT = 500;

export const billCounterId = (comp_code, fy) => `bill:${comp_code}:${fy}`;

/** Normalised settings for a company; no record → orders only (today). */
export function normaliseCompany(doc, comp_code) {
  const c = doc || {};
  const modules = Array.isArray(c.modules) && c.modules.length ? [...new Set(c.modules)] : ["O"];
  // Unknown or missing GST type stays null (never assumed N): bills are
  // refused until the billing software syncs real settings.
  const gst_type = ["R", "C", "N"].includes(c.gst_type) ? c.gst_type : null;
  const state = gstinState(c.comp_gst_num);
  return {
    comp_code: c.comp_code ?? comp_code,
    comp_name: c.comp_name ?? "",
    comp_address_one: c.comp_address_one ?? "",
    comp_address_two: c.comp_address_two ?? "",
    comp_phone: c.comp_phone ?? "",
    comp_email: c.comp_email ?? "",
    comp_gst_num: normGstin(c.comp_gst_num),
    state_code: state?.code ?? null,
    state_name: state?.name ?? null,
    gst_type,
    modules,
    prefix: c.prefix ?? "",
    bill_format: c.bill_format ?? "",
    bill_fy_separator: c.bill_fy_separator ?? "/",
    bill_start_no: c.bill_start_no ?? null,
    bill_restart_each_fy: c.bill_restart_each_fy !== false,
    bank_name: c.bank_name ?? "",
    bank_acc_no: c.bank_acc_no ?? "",
    bank_ifsc: c.bank_ifsc ?? "",
    upi_id: c.upi_id ?? "",
    inv_msgs: c.inv_msgs ?? "",
  };
}

export async function getCompany(comp_code) {
  const doc = await CompMast.findOne({ comp_code: String(comp_code) }).lean();
  return normaliseCompany(doc, String(comp_code));
}

/** The `company` object added to the app login response. */
export function companyForApp(c) {
  return {
    modules: c.modules,
    gst_type: c.gst_type,
    name: c.comp_name,
    address_one: c.comp_address_one,
    address_two: c.comp_address_two,
    phone: c.comp_phone,
    email: c.comp_email,
    gstin: c.gst_type === "N" ? "" : c.comp_gst_num,
    state_code: c.state_code,
    state_name: c.state_name,
    bank_name: c.bank_name,
    bank_acc_no: c.bank_acc_no,
    bank_ifsc: c.bank_ifsc,
    upi_id: c.upi_id,
    terms: c.inv_msgs,
  };
}

function parseModules(v) {
  const list = Array.isArray(v) ? v : String(v).split(",");
  return list.map((m) => String(m).trim().toUpperCase()).filter(Boolean);
}

/** Validate an incoming settings object (partial); returns the $set. */
function buildUpdate(input, existing) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Send the company settings as one object");
  const set = {};
  for (const f of TEXT_FIELDS) {
    if (input[f] === undefined) continue;
    const v = input[f];
    if (v !== null && typeof v !== "string" && typeof v !== "number") throw new HttpError(400, `${f} must be text`);
    // Bill-number parts are validated exactly as sent (a space is refused, not trimmed away).
    const keepRaw = f === "prefix" || f === "bill_fy_separator" || f === "bill_format";
    set[f] = v === null ? "" : keepRaw ? String(v).slice(0, MAX_TEXT) : String(v).trim().slice(0, MAX_TEXT);
  }
  if (input.gst_type !== undefined) {
    const g = String(input.gst_type ?? "").trim().toUpperCase();
    if (!["N", "R", "C"].includes(g)) throw new HttpError(400, "gst_type must be N, R or C");
    set.gst_type = g;
  }
  if (input.modules !== undefined) {
    const m = parseModules(input.modules);
    if (!m.length || m.some((x) => x !== "O" && x !== "B")) throw new HttpError(400, "modules must be a non-empty list of O and/or B");
    set.modules = [...new Set(m)].sort().reverse(); // ["O","B"] order
  }
  if (input.price_inc !== undefined) set.price_inc = input.price_inc === true || input.price_inc === "true";
  if (input.bill_restart_each_fy !== undefined) {
    const r = input.bill_restart_each_fy;
    if (![true, false, "true", "false"].includes(r)) throw new HttpError(400, "bill_restart_each_fy must be true or false");
    set.bill_restart_each_fy = r === true || r === "true";
  }
  if (input.bill_start_no !== undefined && input.bill_start_no !== null && input.bill_start_no !== "") {
    const n = Number(input.bill_start_no);
    if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(400, "bill_start_no must be a whole number of 1 or more");
    set.bill_start_no = n;
  }
  if (set.comp_gst_num !== undefined) set.comp_gst_num = normGstin(set.comp_gst_num);

  const merged = { ...existing, ...set };
  if (!SAFE_CODE.test(merged.prefix ?? "")) throw new HttpError(400, 'prefix may only contain letters, digits, "-" and "/"');
  if (!SAFE_CODE.test(merged.bill_fy_separator ?? "/")) throw new HttpError(400, 'bill_fy_separator may only contain letters, digits, "-" and "/"');
  if (!ZERO_PATTERN.test(merged.bill_format ?? "")) throw new HttpError(400, 'bill_format must be zeros only, e.g. "000"');
  const gst = ["R", "C", "N"].includes(merged.gst_type) ? merged.gst_type : "N";
  if ((gst === "R" || gst === "C") && !isValidGstin(merged.comp_gst_num)) {
    throw new HttpError(400, "A valid 15-character GSTIN (comp_gst_num) is required for gst_type R and C");
  }
  return set;
}

/** Next bill number for the current financial year (no number is taken). */
export async function previewNextBillNo(comp_code, settings, now = new Date()) {
  const fy = finYearLabel(now);
  const counter = await Counter.findById(billCounterId(comp_code, fy)).lean();
  const seq = counter ? counter.seq + 1 : await firstSeqOfYear(comp_code, settings, fy);
  return formatBillNo(settings, seq, fy);
}

/** Sequence the first bill of `fy` will get when no counter exists yet. */
export async function firstSeqOfYear(comp_code, settings, fy) {
  if (settings.bill_restart_each_fy !== false) return 1;
  return (await lastSeqBefore(comp_code, fy)) + 1;
}

const fyStart = (label) => 2000 + Number(String(label).slice(0, 2));

/** Last sequence of the most recent earlier year (for "continue" numbering). */
export async function lastSeqBefore(comp_code, fy) {
  const esc = String(comp_code).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const counters = await Counter.find({ _id: { $regex: `^bill:${esc}:\\d{2}-\\d{2}$` } }).lean();
  const before = counters
    .map((c) => ({ start: fyStart(c._id.split(":").pop()), seq: c.seq }))
    .filter((c) => c.start < fyStart(fy))
    .sort((a, b) => b.start - a.start);
  return before[0]?.seq ?? 0;
}

/**
 * bill_start_no for the current year: before the year's first bill it sets
 * where numbering starts; after bills exist it may only jump forward.
 * Re-sending the stored value is a no-op (the billing software resends all
 * settings on every sync).
 */
async function applyStartNo(comp_code, newStart, storedStart, now) {
  if (newStart === undefined || newStart === storedStart) return;
  const fy = finYearLabel(now);
  const id = billCounterId(comp_code, fy);
  const issued = await BillTrxMast.exists({ comp_code, fin_year: fy });
  if (!issued) {
    await Counter.updateOne({ _id: id }, { $set: { seq: newStart - 1 } }, { upsert: true });
    return;
  }
  const res = await Counter.updateOne({ _id: id, seq: { $lt: newStart } }, { $set: { seq: newStart - 1 } });
  if (res.matchedCount !== 1) {
    const counter = await Counter.findById(id).lean();
    throw new HttpError(
      400,
      `bill_start_no must be greater than the last bill number issued this year (${counter?.seq ?? 0}); numbers can only jump forward`
    );
  }
}

/** Validate + save settings for the token's company; returns { settings, next_bill_no }. */
export async function saveCompanySettings(comp_code, input, now = new Date()) {
  const existingDoc = (await CompMast.findOne({ comp_code }).lean()) || {};
  const set = buildUpdate(input, existingDoc);
  const preview = normaliseCompany({ ...existingDoc, ...set }, comp_code);

  // Refuse settings whose next bill number would be too long.
  const fy = finYearLabel(now);
  const counter = await Counter.findById(billCounterId(comp_code, fy)).lean();
  let nextSeq = counter ? counter.seq + 1 : await firstSeqOfYear(comp_code, preview, fy);
  if (set.bill_start_no !== undefined && set.bill_start_no !== existingDoc.bill_start_no) nextSeq = Math.max(nextSeq, set.bill_start_no);
  const sample = formatBillNo(preview, nextSeq, fy);
  if (sample.length > BILL_NO_MAX) {
    throw new HttpError(400, `The next bill number "${sample}" is longer than ${BILL_NO_MAX} characters; shorten prefix, format or separator`);
  }

  await applyStartNo(comp_code, set.bill_start_no, existingDoc.bill_start_no, now);
  await CompMast.updateOne(
    { comp_code },
    { $set: { ...set, comp_code, settings_updated_at: now } },
    { upsert: true, strict: true }
  );
  const settings = await getCompany(comp_code);
  return { settings, next_bill_no: await previewNextBillNo(comp_code, settings, now) };
}
