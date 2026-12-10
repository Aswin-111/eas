// Admin view and edit of a company's modules (Whitelist Admin, Sales & billing).
// Validation and saving go through saveCompanySettings (one set of rules);
// this file only adds the company lookup, the audit fields and warnings.
import CompMast from "../models/CompMast.js";
import CustMast from "../models/CustMast.js";
import UserMast from "../models/UserMast.js";
import { HttpError } from "./orderService.js";
import { normaliseCompany, saveCompanySettings } from "./companyService.js";
import { SAFE_CODE } from "../utils/billing.js";

export const COMP_CODE_MAX = 32;
export const WARN_GST = "Reps can't save bills until the billing software sends the GST type.";
export const WARN_SIGN_IN = "Reps see this change after they sign out and sign in again.";

/** Trimmed comp_code from a URL, or 400. */
export function parseCompCode(raw) {
  const code = String(raw ?? "").trim();
  if (!code || code.length > COMP_CODE_MAX || !SAFE_CODE.test(code)) throw new HttpError(400, "Invalid company code");
  return code;
}

/** One row of GET /admin/company-modules. `doc` is the raw CompMast record (or null). */
export function moduleRow(comp_code, doc) {
  const c = normaliseCompany(doc, comp_code);
  return {
    comp_code,
    comp_name: c.comp_name,
    modules: c.modules,
    gst_type_set: c.gst_type !== null,
    modules_updated_at: doc?.modules_updated_at ?? null,
    modules_updated_by: doc?.modules_updated_by ?? null,
    modules_updated_src: doc?.modules_updated_src ?? null,
  };
}

const cleanCodes = (list) => list.filter((c) => c !== null && c !== undefined).map((c) => String(c).trim()).filter(Boolean);

/** Every known comp_code (CompMast ∪ CustMast, as /admin/compcodes), with its row. */
export async function listCompanyModules(search = "") {
  const [fromCompanies, fromCustomers] = await Promise.all([CompMast.distinct("comp_code"), CustMast.distinct("comp_code")]);
  let codes = [...new Set([...cleanCodes(fromCompanies), ...cleanCodes(fromCustomers)])];
  if (search) {
    const lower = search.toLowerCase();
    codes = codes.filter((code) => code.toLowerCase().includes(lower));
  }
  codes.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const docs = await CompMast.find({ comp_code: { $in: codes } }).lean();
  const byCode = new Map(docs.map((d) => [String(d.comp_code).trim(), d]));
  const data = codes.map((code) => moduleRow(code, byCode.get(code) ?? null));
  return { count: data.length, data };
}

/** The row for one company; 404 when the code is unknown everywhere. */
export async function getCompanyModules(comp_code) {
  const doc = await CompMast.findOne({ comp_code }).lean();
  if (!doc) {
    const [cust, user] = await Promise.all([CustMast.exists({ comp_code }), UserMast.exists({ comp_code })]);
    if (!cust && !user) throw new HttpError(404, "Company not found");
  }
  return moduleRow(comp_code, doc);
}

/** PUT body { modules } → saved row + warnings. Never creates an unknown company. */
export async function setCompanyModules(comp_code, body, adminUsername, now = new Date()) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => k !== "modules")) {
    throw new HttpError(400, "Only modules can be changed here");
  }
  await getCompanyModules(comp_code); // 404 first
  // A missing value is validated like an empty one (saveCompanySettings skips undefined).
  await saveCompanySettings(comp_code, { modules: body.modules ?? null }, now);
  await recordModulesChange(comp_code, adminUsername, "admin", now);
  const row = await getCompanyModules(comp_code);
  const warnings = [];
  if (row.modules.includes("B") && !row.gst_type_set) warnings.push(WARN_GST);
  warnings.push(WARN_SIGN_IN);
  return { row, warnings };
}

export async function recordModulesChange(comp_code, by, src, now = new Date()) {
  await CompMast.updateOne(
    { comp_code },
    { $set: { modules_updated_at: now, modules_updated_by: String(by ?? "").slice(0, 100), modules_updated_src: src } },
    { strict: true }
  );
}

/** True when two effective module lists differ (order ignored). */
export function modulesChanged(before, after) {
  const a = [...new Set(before)].sort().join(",");
  const b = [...new Set(after)].sort().join(",");
  return a !== b;
}
