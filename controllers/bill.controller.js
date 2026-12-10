// Billing mode routes (docs/billing_mode_spec.md).
import mongoose from "mongoose";
import BillTrxMast from "../models/BillTrxMast.js";
import BillTrxFile from "../models/BillTrxFile.js";
import { sendError, sendServerError } from "../middleware/respond.js";
import { HttpError } from "../services/orderService.js";
import { createBill, getBillForRep, updateBillStatus } from "../services/billService.js";
import { getCompany, previewNextBillNo, saveCompanySettings } from "../services/companyService.js";
import { fromPaise } from "../utils/money.js";
import { modulesChanged, recordModulesChange } from "../services/adminCompanyService.js";

const handle = (res, where, err) => {
  if (err instanceof HttpError) return sendError(res, err.status, err.message, err.extra);
  return sendServerError(res, err, where);
};

const pageParam = (value, fallback, max) => {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
};

const NOT_PLACEHOLDER = { placeholder: { $ne: true } };

// ---- company settings (billing software) ---------------------------------------

export async function syncCompMast(req, res) {
  try {
    const tokenComp = String(req.comp_code || "").trim();
    const body = Array.isArray(req.body) ? req.body[0] : req.body;
    if (Array.isArray(req.body) && req.body.length !== 1) return sendError(res, 400, "Send exactly one company");
    const bodyComp = body && body.comp_code !== undefined ? String(body.comp_code).trim() : tokenComp;
    // Always the token's own company (whatever BILLING_GUARD says).
    if (!tokenComp || bodyComp !== tokenComp) {
      return sendError(res, 403, "Forbidden: you can change only your own company settings");
    }
    const before = body && body.modules !== undefined ? (await getCompany(tokenComp)).modules : null;
    const { settings, next_bill_no } = await saveCompanySettings(tokenComp, body);
    if (before && modulesChanged(before, settings.modules)) {
      await recordModulesChange(tokenComp, req.user?.user_name, "billing");
    }
    return res.status(200).json({ message: "Company settings saved", data: settings, next_bill_no });
  } catch (err) {
    return handle(res, "syncCompMast", err);
  }
}

export async function getCompanySettings(req, res) {
  try {
    const settings = await getCompany(String(req.comp_code));
    return res.status(200).json({ data: settings, next_bill_no: await previewNextBillNo(settings.comp_code, settings) });
  } catch (err) {
    return handle(res, "getCompanySettings", err);
  }
}

// ---- app (reps) -----------------------------------------------------------------

export async function postBill(req, res) {
  try {
    const result = await createBill({
      comp_code: String(req.comp_code || "").trim(),
      user_id: String(req.user?.user_id || "").trim(),
      user_name: req.user?.user_name,
      body: req.body,
    });
    if (result.duplicate) res.set("X-Bill-Duplicate", "1");
    return res.status(result.duplicate ? 200 : 201).json({ bill: result.bill, items: result.items });
  } catch (err) {
    return handle(res, "postBill", err);
  }
}

export async function getBill(req, res) {
  try {
    const data = await getBillForRep(String(req.comp_code), String(req.user?.user_id || ""), req.params.id);
    return res.status(200).json(data);
  } catch (err) {
    return handle(res, "getBill", err);
  }
}

export async function getBillReports(req, res) {
  try {
    const comp_code = String(req.comp_code || "").trim();
    const user_code = String(req.user?.user_id || "").trim();
    if (!comp_code || !user_code) return sendError(res, 401, "Invalid token context");
    const page = pageParam(req.query.page, 1, 100000);
    const limit = pageParam(req.query.limit, 10, 1000);
    const from = req.query.from ? String(req.query.from).trim() : null;
    const to = req.query.to ? String(req.query.to).trim() : null;
    const statuses = req.query.status
      ? String(req.query.status).split(",").map((s) => s.trim().toUpperCase()).filter((s) => ["N", "Y", "C"].includes(s))
      : [];

    const match = { comp_code, user_code, ...NOT_PLACEHOLDER };
    if (from || to) match.bill_date = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    if (statuses.length) match.status = { $in: statuses };

    const [data, total, sums] = await Promise.all([
      BillTrxMast.find(match).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      BillTrxMast.countDocuments(match),
      // Cancelled bills are listed but never added to the subtotal.
      BillTrxMast.aggregate([
        { $match: { ...match, $and: [{ status: { $ne: "C" } }] } },
        { $group: { _id: null, total_paise: { $sum: "$total_paise" }, received_paise: { $sum: "$received_paise" }, count: { $sum: 1 } } },
      ]),
    ]);
    const s = sums[0] || { total_paise: 0, received_paise: 0, count: 0 };
    return res.status(200).json({
      filters: { from, to, statuses: statuses.length ? statuses : "ALL" },
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      subtotal: { trx_total: fromPaise(s.total_paise), amount_received: fromPaise(s.received_paise), count: s.count },
      data,
    });
  } catch (err) {
    return handle(res, "getBillReports", err);
  }
}

// ---- billing software ---------------------------------------------------------------

export async function getPendingBills(req, res) {
  try {
    const data = await BillTrxMast.find({ comp_code: String(req.comp_code), status: "N", ...NOT_PLACEHOLDER })
      .sort({ fin_year: 1, bill_seq: 1 })
      .lean();
    return res.status(200).json({ message: data.length ? "Pending bills fetched successfully" : "No pending bills found", count: data.length, data });
  } catch (err) {
    return handle(res, "getPendingBills", err);
  }
}

/**
 * Same paging rules as the order pulls: last_id alone (by _id), updated_since
 * (by updatedAt, a full page finishes its tie group), or both (tie-break on
 * _id, pages never exceed limit).
 */
async function pagedPull(Model, req, defaultLimit, maxLimit) {
  const comp_code = String(req.comp_code || "").trim();
  const limitNum = Math.min(Number(req.query.limit || defaultLimit), maxLimit);
  const last_id = req.query.last_id ? String(req.query.last_id).trim() : null;
  const updated_since = req.query.updated_since ? String(req.query.updated_since).trim() : null;
  const q = { comp_code };
  if (last_id && !mongoose.Types.ObjectId.isValid(last_id)) throw new HttpError(400, "last_id must be a valid ObjectId");
  if (updated_since) {
    const dt = new Date(updated_since);
    if (Number.isNaN(dt.getTime())) throw new HttpError(400, "updated_since must be a valid date/ISO string");
    if (last_id) {
      q.$or = [{ updatedAt: { $gt: dt } }, { updatedAt: dt, _id: { $gt: new mongoose.Types.ObjectId(last_id) } }];
    } else {
      q.updatedAt = { $gt: dt };
    }
  } else if (last_id) {
    q._id = { $gt: new mongoose.Types.ObjectId(last_id) };
  }
  const docs = await Model.find(q).sort(updated_since ? { updatedAt: 1, _id: 1 } : { _id: 1 }).limit(limitNum).lean();
  if (updated_since && !last_id && docs.length === limitNum && docs.length > 0) {
    const tail = docs[docs.length - 1];
    docs.push(...(await Model.find({ comp_code, updatedAt: tail.updatedAt, _id: { $gt: tail._id } }).sort({ _id: 1 }).lean()));
  }
  const last = docs[docs.length - 1];
  return {
    docs,
    next_last_id: last ? String(last._id) : "",
    next_updated_since: last ? last.updatedAt : updated_since || "",
  };
}

export async function pullBillMast(req, res) {
  try {
    const { docs, next_last_id, next_updated_since } = await pagedPull(BillTrxMast, req, 1000, 5000);
    const ids = docs.map((d) => d._id);
    const lines = ids.length ? await BillTrxFile.find({ comp_code: String(req.comp_code), bill_id: { $in: ids } }).sort({ line_no: 1 }).lean() : [];
    const byBill = new Map();
    for (const l of lines) {
      const k = String(l.bill_id);
      if (!byBill.has(k)) byBill.set(k, []);
      byBill.get(k).push(l);
    }
    const data = docs.map((d) => ({ ...d, items: byBill.get(String(d._id)) || [] }));
    return res.status(200).json({ data, next_last_id, next_updated_since, count: data.length });
  } catch (err) {
    return handle(res, "pullBillMast", err);
  }
}

export async function pullBillTrxFile(req, res) {
  try {
    const { docs, next_last_id, next_updated_since } = await pagedPull(BillTrxFile, req, 2000, 10000);
    const ids = [...new Set(docs.map((d) => String(d.bill_id)))].map((id) => new mongoose.Types.ObjectId(id));
    const masts = ids.length ? await BillTrxMast.find({ comp_code: String(req.comp_code), _id: { $in: ids } }).lean() : [];
    const byId = new Map(masts.map((m) => [String(m._id), m]));
    const data = docs.map((d) => ({ ...d, bill_mast: byId.get(String(d.bill_id)) || null }));
    return res.status(200).json({ data, next_last_id, next_updated_since, count: data.length });
  } catch (err) {
    return handle(res, "pullBillTrxFile", err);
  }
}

export async function postUpdateBillStatus(req, res) {
  try {
    const updated = await updateBillStatus(String(req.comp_code), req.body || {});
    return res.status(200).json({
      message: "Bill status updated successfully",
      data: { bill_no: updated.bill_no, new_status: updated.status, imported_at: updated.imported_at, updatedAt: updated.updatedAt },
    });
  } catch (err) {
    return handle(res, "postUpdateBillStatus", err);
  }
}
