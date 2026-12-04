// GET /insights (app only, docs/INSIGHTS.md): a rep's sales numbers for the
// Insights screen. Read-only; uses stored amounts, never recomputes them.
//
// - Visibility mirrors GET /order-reports (comp_code + user_code) and
//   GET /bill-reports (comp_code + user_code, placeholders excluded).
// - Every order / bill belongs to the IST (UTC+05:30) calendar day of its
//   stored `createdAt` — not ord_date / bill_date.
// - Cancelled orders (status_flag C) and bills (status C) are excluded.
// - Money is integer paise: rupee fields as Math.round(x * 100) per document,
//   `*_paise` fields as stored.
import OrdMast from "../models/OrdMast.js";
import OrdTrxfile from "../models/OrdTrxfile.js";
import BillTrxMast from "../models/BillTrxMast.js";
import BillTrxFile from "../models/BillTrxFile.js";
import { HttpError } from "./orderService.js";
import { istDateTime } from "../utils/billing.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;
const IST_TZ = "+05:30";
export const DEFAULT_DAYS = 30;
export const MAX_DAYS = 366;
const MONTHS = 6;
const TOP_ITEMS = 5;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Calendar days as integers (days since 1970-01-01); arithmetic stays exact.
const dayStr = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const istDayStart = (n) => new Date(n * DAY_MS - IST_OFFSET_MS); // 00:00 IST of day n

function parseDay(value, name) {
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a date YYYY-MM-DD`);
  const m = DATE_RE.exec(value.trim());
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  if (!m || !Number.isFinite(ms) || dayStr(ms / DAY_MS) !== value.trim()) {
    throw new HttpError(400, `${name} must be a valid date YYYY-MM-DD`);
  }
  return ms / DAY_MS;
}

const given = (v) => v !== undefined && v !== null && v !== "";

/** { from, to } day numbers from the query (IST dates, inclusive). */
export function resolveRange(query = {}, now = new Date()) {
  const today = parseDay(istDateTime(now).date, "today");
  const to = given(query.to) ? parseDay(query.to, "to") : today;
  const from = given(query.from) ? parseDay(query.from, "from") : to - (DEFAULT_DAYS - 1);
  if (from > to) throw new HttpError(400, "from must not be after to");
  if (to - from + 1 > MAX_DAYS) throw new HttpError(400, `The range can be at most ${MAX_DAYS} days`);
  return { from, to };
}

// Math.round(x * 100) per document; non-numbers count as 0 (as $sum does).
const rupeesToPaise = (field) => ({
  $floor: { $add: [{ $multiply: [{ $cond: [{ $isNumber: field }, field, 0] }, 100] }, 0.5] },
});
const num = (field) => ({ $cond: [{ $isNumber: field }, field, 0] });
const istDay = { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: IST_TZ } };

const orderMatch = (comp_code, user_code, start, end) => ({
  comp_code, user_code, createdAt: { $gte: start, $lt: end }, status_flag: { $ne: "C" },
});
const billMatch = (comp_code, user_code, start, end) => ({
  comp_code, user_code, createdAt: { $gte: start, $lt: end }, status: { $ne: "C" }, placeholder: { $ne: true },
});

async function orderData(comp_code, user_code, span, range) {
  const [days, rangeOrders] = await Promise.all([
    OrdMast.aggregate([
      { $match: orderMatch(comp_code, user_code, span.start, span.end) },
      { $group: { _id: istDay, paise: { $sum: rupeesToPaise("$trx_netamount") }, count: { $sum: 1 } } },
    ]),
    OrdMast.find(orderMatch(comp_code, user_code, range.start, range.end), { _id: 0, ord_no: 1 }).lean(),
  ]);
  const ordNos = rangeOrders.map((o) => o.ord_no);
  const items = ordNos.length
    ? await OrdTrxfile.aggregate([
      { $match: { comp_code, ord_no: { $in: ordNos } } },
      { $group: { _id: "$item_code", value: { $sum: rupeesToPaise("$trx_total") }, qty: { $sum: num("$item_qty") }, name: { $max: "$item_name" } } },
    ])
    : [];
  return { days, items };
}

async function billData(comp_code, user_code, span, range) {
  const [days, rangeBills, mix] = await Promise.all([
    BillTrxMast.aggregate([
      { $match: billMatch(comp_code, user_code, span.start, span.end) },
      {
        $group: {
          _id: istDay,
          paise: { $sum: "$total_paise" },
          received: { $sum: "$received_paise" },
          count: { $sum: 1 },
        },
      },
    ]),
    BillTrxMast.find(billMatch(comp_code, user_code, range.start, range.end), { _id: 1 }).lean(),
    BillTrxMast.aggregate([
      { $match: billMatch(comp_code, user_code, range.start, range.end) },
      { $group: { _id: "$pay_mode", paise: { $sum: "$total_paise" }, count: { $sum: 1 } } },
    ]),
  ]);
  const ids = rangeBills.map((b) => b._id);
  const items = ids.length
    ? await BillTrxFile.aggregate([
      { $match: { comp_code, bill_id: { $in: ids } } },
      { $group: { _id: "$item_code", value: { $sum: rupeesToPaise("$trx_total") }, qty: { $sum: num("$item_qty") }, name: { $max: "$item_name" } } },
    ])
    : [];
  return { days, items, mix };
}

const EMPTY = { days: [], items: [], mix: [] };
const ZERO_DAY = Object.freeze({ date: "", sales_paise: 0, orders_paise: 0, bills_paise: 0, orders_count: 0, bills_count: 0, collected_paise: 0 });

function totalsOf(entries) {
  const t = { sales_paise: 0, orders_paise: 0, orders_count: 0, bills_paise: 0, bills_count: 0, collected_paise: 0 };
  for (const e of entries) {
    t.orders_paise += e.orders_paise;
    t.orders_count += e.orders_count;
    t.bills_paise += e.bills_paise;
    t.bills_count += e.bills_count;
    t.collected_paise += e.collected_paise;
  }
  t.sales_paise = t.orders_paise + t.bills_paise;
  t.avg_bill_paise = t.bills_count ? Math.round(t.bills_paise / t.bills_count) : 0;
  return t;
}

/**
 * The /insights response for one rep. `modules` is the company's module list:
 * orders count only with "O", bills only with "B" (as the list routes allow).
 */
export async function getInsights({ comp_code, user_code, modules = ["O"], query = {}, now = new Date() }) {
  const { from, to } = resolveRange(query, now);
  const days = to - from + 1;
  const prevTo = from - 1;
  const prevFrom = prevTo - (days - 1);

  // The 6 calendar months ending with the month of `to`.
  const toDate = new Date(to * DAY_MS);
  const monthStarts = [];
  for (let i = MONTHS - 1; i >= 0; i--) {
    monthStarts.push(Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth() - i, 1) / DAY_MS);
  }

  const windowFrom = Math.min(prevFrom, monthStarts[0]);
  const span = { start: istDayStart(windowFrom), end: istDayStart(to + 1) };
  const range = { start: istDayStart(from), end: istDayStart(to + 1) };

  const [orders, bills] = await Promise.all([
    modules.includes("O") ? orderData(comp_code, user_code, span, range) : EMPTY,
    modules.includes("B") ? billData(comp_code, user_code, span, range) : EMPTY,
  ]);

  const byDay = new Map();
  const slot = (date) => {
    if (!byDay.has(date)) byDay.set(date, { ...ZERO_DAY, date });
    return byDay.get(date);
  };
  for (const d of orders.days) {
    const e = slot(d._id);
    e.orders_paise = d.paise;
    e.orders_count = d.count;
  }
  for (const d of bills.days) {
    const e = slot(d._id);
    e.bills_paise = d.paise;
    e.bills_count = d.count;
    e.collected_paise = d.received;
  }
  for (const e of byDay.values()) e.sales_paise = e.orders_paise + e.bills_paise;

  const series = (a, b) => {
    const out = [];
    for (let n = a; n <= b; n++) {
      const date = dayStr(n);
      out.push(byDay.has(date) ? { ...byDay.get(date) } : { ...ZERO_DAY, date });
    }
    return out;
  };
  const daily = series(from, to);
  const previous_daily = series(prevFrom, prevTo);

  const months = monthStarts.map((start, i) => {
    const last = i === MONTHS - 1;
    const end = last ? to : monthStarts[i + 1] - 1;
    const t = totalsOf(series(start, end));
    return { month: dayStr(start).slice(0, 7), sales_paise: t.sales_paise, orders_paise: t.orders_paise, bills_paise: t.bills_paise, mtd: last };
  });

  const items = new Map();
  for (const it of [...orders.items, ...bills.items]) {
    const code = it._id === null || it._id === undefined ? "" : String(it._id);
    const cur = items.get(code) || { item_code: code, item_name: "", value_paise: 0, qty: 0 };
    cur.value_paise += it.value;
    cur.qty += it.qty;
    if (it.name && String(it.name) > cur.item_name) cur.item_name = String(it.name);
    items.set(code, cur);
  }
  const top_items = [...items.values()]
    .sort((a, b) => b.value_paise - a.value_paise || (a.item_code < b.item_code ? -1 : a.item_code > b.item_code ? 1 : 0))
    .slice(0, TOP_ITEMS)
    .map((it) => ({ ...it, qty: Math.round(it.qty * 1e6) / 1e6 }));

  const payment_mix = { cash_paise: 0, upi_paise: 0, credit_paise: 0, cash_count: 0, upi_count: 0, credit_count: 0 };
  for (const m of bills.mix) {
    const key = String(m._id || "").toLowerCase();
    if (!["cash", "upi", "credit"].includes(key)) continue;
    payment_mix[`${key}_paise`] += m.paise;
    payment_mix[`${key}_count`] += m.count;
  }

  return {
    range: { from: dayStr(from), to: dayStr(to), days },
    previous: { from: dayStr(prevFrom), to: dayStr(prevTo), days },
    totals: totalsOf(daily),
    previous_totals: totalsOf(previous_daily),
    daily,
    previous_daily,
    months,
    top_items,
    payment_mix,
  };
}
