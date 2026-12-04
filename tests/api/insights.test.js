// GET /insights (docs/INSIGHTS.md): visibility, IST day assignment of
// createdAt, stored paise amounts, series shapes, top items, payment mix.
import { describe, it, expect, beforeEach } from "vitest";
import mongoose from "mongoose";
import { useTestDb } from "../helpers/db.js";
import { api, appHeaders } from "../helpers/app.js";
import { seedTenant } from "../helpers/seed.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";
import BillTrxMast from "../../models/BillTrxMast.js";
import BillTrxFile from "../../models/BillTrxFile.js";
import CompMast from "../../models/CompMast.js";
import { istDateTime } from "../../utils/billing.js";
import { getInsights, resolveRange } from "../../services/insightsService.js";

useTestDb();

const RANGE = { from: "2026-11-06", to: "2026-12-05" }; // 30 days; previous 2026-10-07 .. 2026-11-05
const get = (query = RANGE, headers = appHeaders()) => api().get("/insights").query(query).set(headers);
const setModules = (modules, comp_code = "C001") => CompMast.updateOne({ comp_code }, { $set: { modules } });
const day = (body, date, key = "daily") => body[key].find((d) => d.date === date);

let ordNo = 0;
async function order({ createdAt, net = 100, total, status_flag = "N", comp_code = "C001", user_code = "U1", ord_date, lines = [] }) {
  const ord_no = ++ordNo;
  const at = new Date(createdAt);
  await OrdMast.collection.insertOne({
    comp_code, ord_no, user_code, status_flag,
    ord_date: ord_date ?? at.toISOString().slice(0, 10), // the app's UTC ord_date (known bug)
    trx_total: total ?? net, trx_netamount: net, createdAt: at, updatedAt: at,
  });
  if (lines.length) {
    await OrdTrxfile.collection.insertMany(lines.map((l, i) => ({
      comp_code, ord_no, line_no: i + 1, item_code: l.code, item_name: l.name ?? `Item ${l.code}`,
      item_qty: l.qty ?? 1, trx_total: l.total, createdAt: at, updatedAt: at,
    })));
  }
  return ord_no;
}

let billSeq = 0;
async function bill({ createdAt, paise = 10000, received = 0, pay_mode = "CASH", status = "N", placeholder, comp_code = "C001", user_code = "U1", lines = [] }) {
  const bill_seq = ++billSeq;
  const _id = new mongoose.Types.ObjectId();
  const at = new Date(createdAt);
  const doc = {
    _id, comp_code, user_code, bill_seq, bill_no: `B-${bill_seq}`, fin_year: "26-27", status, pay_mode,
    bill_date: at.toISOString().slice(0, 10), total_paise: paise, received_paise: received,
    trx_total: 999999, trx_netamount: 999999, amount_received: 999999, // rupee copies are ignored
    createdAt: at, updatedAt: at,
  };
  if (placeholder !== undefined) doc.placeholder = placeholder;
  await BillTrxMast.collection.insertOne(doc);
  if (lines.length) {
    await BillTrxFile.collection.insertMany(lines.map((l, i) => ({
      comp_code, bill_id: _id, bill_no: doc.bill_no, line_no: i + 1, item_code: l.code, item_name: l.name ?? `Item ${l.code}`,
      item_qty: l.qty ?? 1, trx_total: l.total, status, createdAt: at, updatedAt: at,
    })));
  }
  return _id;
}

beforeEach(async () => {
  await seedTenant("C001");
});

describe("GET /insights — auth", () => {
  it("401 without a token, with an invalid token, and with a revoked device", async () => {
    const none = await api().get("/insights");
    expect(none.status).toBe(401);
    expect(none.body.message).toBeTruthy();
    expect((await get(RANGE, { ...appHeaders(), Authorization: "Bearer not-a-jwt" })).status).toBe(401);
    expect((await get(RANGE, appHeaders({ device: "99999999-2222-4333-8444-555555555555" }))).status).toBe(401);
  });
});

describe("GET /insights — response", () => {
  it("has the contract shape; empty data gives zeros", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.range).toEqual({ from: "2026-11-06", to: "2026-12-05", days: 30 });
    expect(res.body.previous).toEqual({ from: "2026-10-07", to: "2026-11-05", days: 30 });
    const zeroTotals = { sales_paise: 0, orders_paise: 0, orders_count: 0, bills_paise: 0, bills_count: 0, collected_paise: 0, avg_bill_paise: 0 };
    expect(res.body.totals).toEqual(zeroTotals);
    expect(res.body.previous_totals).toEqual(zeroTotals);
    expect(res.body.daily[0]).toEqual({ date: "2026-11-06", sales_paise: 0, orders_paise: 0, bills_paise: 0, orders_count: 0, bills_count: 0, collected_paise: 0 });
    expect(res.body.top_items).toEqual([]);
    expect(res.body.payment_mix).toEqual({ cash_paise: 0, upi_paise: 0, credit_paise: 0, cash_count: 0, upi_count: 0, credit_count: 0 });
    expect(res.body.months.map((m) => m.month)).toEqual(["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]);
  });

  it("daily and previous_daily: one zero-filled entry per day, oldest first", async () => {
    await order({ createdAt: "2026-11-20T06:00:00Z", net: 50 });
    const res = await get();
    expect(res.body.daily).toHaveLength(30);
    expect(res.body.previous_daily).toHaveLength(30);
    expect(res.body.daily.map((d) => d.date)[0]).toBe("2026-11-06");
    expect(res.body.daily.at(-1).date).toBe("2026-12-05");
    expect(res.body.previous_daily[0].date).toBe("2026-10-07");
    expect(res.body.previous_daily.at(-1).date).toBe("2026-11-05");
    const dates = res.body.daily.map((d) => d.date);
    expect([...dates].sort()).toEqual(dates);
    expect(new Set(dates).size).toBe(30);
    expect(res.body.daily.filter((d) => d.orders_count > 0).map((d) => d.date)).toEqual(["2026-11-20"]);
    expect(day(res.body, "2026-11-21")).toMatchObject({ orders_paise: 0, orders_count: 0, sales_paise: 0 });
    // a one-day range
    const one = await get({ from: "2026-11-20", to: "2026-11-20" });
    expect(one.body.daily).toHaveLength(1);
    expect(one.body.previous).toEqual({ from: "2026-11-19", to: "2026-11-19", days: 1 });
  });

  it("default range: the 30 days ending today (IST)", async () => {
    const res = await api().get("/insights").set(appHeaders());
    expect(res.status).toBe(200);
    expect(res.body.range.to).toBe(istDateTime(new Date()).date);
    expect(res.body.range.days).toBe(30);
    expect(res.body.daily).toHaveLength(30);
    // fixed clock: 2026-12-04T19:00Z is already 5 Dec in IST
    const r = resolveRange({}, new Date("2026-12-04T19:00:00Z"));
    const out = await getInsights({ comp_code: "C001", user_code: "U1", query: {}, now: new Date("2026-12-04T19:00:00Z") });
    expect(out.range).toEqual({ from: "2026-11-06", to: "2026-12-05", days: 30 });
    expect(r.to - r.from).toBe(29);
    const onlyTo = await get({ to: "2026-03-10" });
    expect(onlyTo.body.range).toEqual({ from: "2026-02-09", to: "2026-03-10", days: 30 });
  });

  it.each([
    [{ from: "2026-02-30", to: "2026-03-05" }],
    [{ from: "2026-13-01", to: "2026-12-05" }],
    [{ from: "abc", to: "2026-12-05" }],
    [{ from: "2026-1-01", to: "2026-12-05" }],
    [{ from: "2026-11-01", to: "2026-11-01T00:00" }],
    [{ from: "2026-12-06", to: "2026-12-05" }], // from > to
    [{ from: "2025-01-01", to: "2026-01-02" }], // 367 days
    [{ from: "2024-12-01", to: "2026-12-05" }],
  ])("400 for %j", async (query) => {
    const res = await get(query);
    expect(res.status).toBe(400);
    expect(typeof res.body.message).toBe("string");
  });

  it("400 for a repeated parameter; 366 days is allowed", async () => {
    expect((await api().get("/insights?from=2026-11-01&from=2026-11-02&to=2026-11-30").set(appHeaders())).status).toBe(400);
    const res = await get({ from: "2024-01-01", to: "2024-12-31" });
    expect(res.status).toBe(200);
    expect(res.body.range.days).toBe(366);
    expect(res.body.daily).toHaveLength(366);
  });
});

describe("GET /insights — visibility and amounts", () => {
  it("counts only the rep's own orders and bills (not another user's or company's), placeholders excluded", async () => {
    await setModules(["O", "B"]);
    await seedTenant("C002");
    await setModules(["O", "B"], "C002");
    await order({ createdAt: "2026-11-20T06:00:00Z", net: 10 });
    await order({ createdAt: "2026-11-20T06:00:00Z", net: 1000, user_code: "U2" });
    await order({ createdAt: "2026-11-20T06:00:00Z", net: 1000, comp_code: "C002" });
    await bill({ createdAt: "2026-11-20T06:00:00Z", paise: 500, received: 200 });
    await bill({ createdAt: "2026-11-20T06:00:00Z", paise: 90000, user_code: "U2" });
    await bill({ createdAt: "2026-11-20T06:00:00Z", paise: 90000, comp_code: "C002" });
    await bill({ createdAt: "2026-11-20T06:00:00Z", paise: 90000, status: "N", placeholder: true });
    const res = await get();
    expect(res.body.totals).toEqual({
      sales_paise: 1500, orders_paise: 1000, orders_count: 1, bills_paise: 500, bills_count: 1, collected_paise: 200, avg_bill_paise: 500,
    });
  });

  it("excludes cancelled orders and bills everywhere (totals, daily, months, top items, payment mix)", async () => {
    await setModules(["O", "B"]);
    await order({ createdAt: "2026-11-20T06:00:00Z", net: 10, lines: [{ code: "A", total: 10 }] });
    await order({ createdAt: "2026-11-20T06:00:00Z", net: 500, status_flag: "C", lines: [{ code: "X", total: 500 }] });
    await order({ createdAt: "2026-11-20T06:00:00Z", net: 20, status_flag: "Y", lines: [{ code: "A", total: 20 }] });
    await bill({ createdAt: "2026-11-20T06:00:00Z", paise: 700, pay_mode: "UPI", lines: [{ code: "B", total: 7 }] });
    await bill({ createdAt: "2026-11-20T06:00:00Z", paise: 99900, status: "C", pay_mode: "UPI", lines: [{ code: "Y", total: 999 }] });
    const res = await get();
    expect(res.body.totals).toMatchObject({ orders_paise: 3000, orders_count: 2, bills_paise: 700, bills_count: 1 });
    expect(day(res.body, "2026-11-20")).toMatchObject({ orders_paise: 3000, bills_paise: 700, sales_paise: 3700 });
    expect(res.body.months.at(-2)).toMatchObject({ month: "2026-11", orders_paise: 3000, bills_paise: 700, sales_paise: 3700 });
    expect(res.body.top_items.map((i) => i.item_code)).toEqual(["A", "B"]);
    expect(res.body.payment_mix).toMatchObject({ upi_paise: 700, upi_count: 1 });
  });

  it("sums stored paise: Math.round(trx_netamount * 100) per order, bill total_paise / received_paise as stored", async () => {
    await setModules(["O", "B"]);
    await order({ createdAt: "2026-11-20T06:00:00Z", net: 123.45, total: 130 }); // net amount, not trx_total
    await order({ createdAt: "2026-11-20T07:00:00Z", net: 0.1 + 0.2 }); // 0.30000000000000004 → 30
    await order({ createdAt: "2026-11-20T08:00:00Z", net: 19.99 });
    await bill({ createdAt: "2026-11-20T06:00:00Z", paise: 50050, received: 20000 });
    await bill({ createdAt: "2026-11-20T06:00:00Z", paise: 101, received: 101 });
    const res = await get();
    expect(res.body.totals).toEqual({
      sales_paise: 12345 + 30 + 1999 + 50151,
      orders_paise: 14374,
      orders_count: 3,
      bills_paise: 50151,
      bills_count: 2,
      collected_paise: 20101,
      avg_bill_paise: Math.round(50151 / 2), // 25076 (25075.5 rounds up)
    });
    for (const v of Object.values(res.body.totals)) expect(Number.isInteger(v)).toBe(true);
  });

  it("previous period: same length, ending the day before from", async () => {
    await order({ createdAt: "2026-10-06T12:00:00Z", net: 1 }); // before previous
    await order({ createdAt: "2026-10-07T00:00:00Z", net: 2 }); // previous, first day
    await order({ createdAt: "2026-11-05T18:29:59Z", net: 3 }); // previous, last day (23:59:59 IST)
    await order({ createdAt: "2026-11-05T18:30:00Z", net: 4 }); // 6 Nov 00:00 IST → current
    const res = await get();
    expect(res.body.previous_totals).toMatchObject({ orders_paise: 500, orders_count: 2 });
    expect(day(res.body, "2026-10-07", "previous_daily").orders_paise).toBe(200);
    expect(day(res.body, "2026-11-05", "previous_daily").orders_paise).toBe(300);
    expect(res.body.totals).toMatchObject({ orders_paise: 400, orders_count: 1 });
    expect(res.body.daily[0]).toMatchObject({ date: "2026-11-06", orders_paise: 400 });
  });

  it("months: 6 calendar months ending with the month of to, oldest first; last is month-to-date up to to", async () => {
    await setModules(["O", "B"]);
    await order({ createdAt: "2026-06-30T18:29:59Z", net: 1 }); // 30 Jun IST: outside
    await order({ createdAt: "2026-06-30T18:30:00Z", net: 2 }); // 1 Jul 00:00 IST
    await order({ createdAt: "2026-09-15T10:00:00Z", net: 3 });
    await bill({ createdAt: "2026-09-16T10:00:00Z", paise: 400 });
    await order({ createdAt: "2026-12-05T18:29:59Z", net: 5 }); // 5 Dec 23:59:59 IST: in MTD
    await order({ createdAt: "2026-12-05T18:30:00Z", net: 6 }); // 6 Dec IST: after `to`
    const res = await get();
    expect(res.body.months).toEqual([
      { month: "2026-07", sales_paise: 200, orders_paise: 200, bills_paise: 0, mtd: false },
      { month: "2026-08", sales_paise: 0, orders_paise: 0, bills_paise: 0, mtd: false },
      { month: "2026-09", sales_paise: 700, orders_paise: 300, bills_paise: 400, mtd: false },
      { month: "2026-10", sales_paise: 0, orders_paise: 0, bills_paise: 0, mtd: false },
      { month: "2026-11", sales_paise: 0, orders_paise: 0, bills_paise: 0, mtd: false },
      { month: "2026-12", sales_paise: 500, orders_paise: 500, bills_paise: 0, mtd: true },
    ]);
    // across a year boundary
    const jan = await get({ from: "2027-01-01", to: "2027-01-10" });
    expect(jan.body.months.map((m) => m.month)).toEqual(["2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01"]);
    expect(jan.body.months.at(-2)).toMatchObject({ month: "2026-12", orders_paise: 1100 });
  });

  it("top items: up to 5 by value desc from stored order + bill line totals in range", async () => {
    await setModules(["O", "B"]);
    await order({
      createdAt: "2026-11-10T06:00:00Z", net: 1,
      lines: [
        { code: "821", name: "Tea", qty: 2, total: 100.1 },
        { code: "I2", qty: 1, total: 50 },
        { code: "I3", qty: 3, total: 300 },
        { code: "I4", qty: 1, total: 10 },
      ],
    });
    await order({ createdAt: "2026-11-11T06:00:00Z", net: 1, lines: [{ code: "I5", qty: 1, total: 20 }, { code: "I6", qty: 1, total: 5 }, { code: "I2", qty: 4, total: 200 }] });
    await bill({ createdAt: "2026-11-12T06:00:00Z", lines: [{ code: "821", name: "Tea", qty: 1.5, total: 75.25 }, { code: "I7", qty: 1, total: 1 }] });
    // outside the range / cancelled: never counted
    await order({ createdAt: "2026-11-05T18:29:59Z", net: 1, lines: [{ code: "I4", qty: 1, total: 100000 }] });
    await order({ createdAt: "2026-11-12T06:00:00Z", net: 1, status_flag: "C", lines: [{ code: "I6", qty: 1, total: 100000 }] });
    const res = await get();
    expect(res.body.top_items).toEqual([
      { item_code: "I3", item_name: "Item I3", value_paise: 30000, qty: 3 },
      { item_code: "I2", item_name: "Item I2", value_paise: 25000, qty: 5 },
      { item_code: "821", item_name: "Tea", value_paise: 10010 + 7525, qty: 3.5 },
      { item_code: "I5", item_name: "Item I5", value_paise: 2000, qty: 1 },
      { item_code: "I4", item_name: "Item I4", value_paise: 1000, qty: 1 },
    ]);
  });

  it("payment mix: bills in range by pay_mode (total_paise and counts)", async () => {
    await setModules(["O", "B"]);
    await bill({ createdAt: "2026-11-10T06:00:00Z", paise: 1000, received: 1000, pay_mode: "CASH" });
    await bill({ createdAt: "2026-11-10T06:00:00Z", paise: 2000, received: 2000, pay_mode: "CASH" });
    await bill({ createdAt: "2026-11-11T06:00:00Z", paise: 3000, received: 3000, pay_mode: "UPI" });
    await bill({ createdAt: "2026-11-12T06:00:00Z", paise: 4000, received: 500, pay_mode: "CREDIT" });
    await bill({ createdAt: "2026-11-01T06:00:00Z", paise: 9000, pay_mode: "CASH" }); // previous period
    await bill({ createdAt: "2026-11-12T06:00:00Z", paise: 9000, pay_mode: "UPI", status: "C" });
    const res = await get();
    expect(res.body.payment_mix).toEqual({ cash_paise: 3000, upi_paise: 3000, credit_paise: 4000, cash_count: 2, upi_count: 1, credit_count: 1 });
    expect(res.body.totals).toMatchObject({ bills_paise: 10000, bills_count: 4, collected_paise: 6500, avg_bill_paise: 2500 });
  });

  it("modules: no B → bill numbers are zero (no 403); B only → orders are zero", async () => {
    await order({ createdAt: "2026-11-10T06:00:00Z", net: 10 });
    await bill({ createdAt: "2026-11-10T06:00:00Z", paise: 1000, pay_mode: "UPI", lines: [{ code: "B1", total: 10 }] });
    const ordersOnly = await get();
    expect(ordersOnly.status).toBe(200);
    expect(ordersOnly.body.totals).toMatchObject({ orders_paise: 1000, bills_paise: 0, bills_count: 0, collected_paise: 0 });
    expect(ordersOnly.body.payment_mix.upi_count).toBe(0);
    expect(ordersOnly.body.top_items).toEqual([]);

    await setModules(["B"]);
    const billsOnly = await get();
    expect(billsOnly.status).toBe(200);
    expect(billsOnly.body.totals).toMatchObject({ orders_paise: 0, orders_count: 0, bills_paise: 1000, bills_count: 1 });
    expect(billsOnly.body.top_items.map((i) => i.item_code)).toEqual(["B1"]);
  });
});

describe("GET /insights — IST day of createdAt", () => {
  it("18:29:59Z is that IST date; 18:30:00Z is the next IST day; 23:59:59Z and 00:00:00Z (05:30 IST) stay on the same calendar day", async () => {
    await setModules(["O", "B"]);
    await order({ createdAt: "2026-11-10T18:29:59Z", net: 1 }); // 10 Nov 23:59:59 IST
    await order({ createdAt: "2026-11-10T18:30:00Z", net: 2 }); // 11 Nov 00:00:00 IST
    await order({ createdAt: "2026-11-12T23:59:59Z", net: 4 }); // 13 Nov 05:29:59 IST
    await order({ createdAt: "2026-11-14T00:00:00Z", net: 8 }); // 14 Nov 05:30:00 IST
    await bill({ createdAt: "2026-11-15T18:29:59.999Z", paise: 16 }); // 15 Nov IST
    await bill({ createdAt: "2026-11-15T18:30:00Z", paise: 32 }); // 16 Nov IST
    const res = await get();
    expect(day(res.body, "2026-11-10").orders_paise).toBe(100);
    expect(day(res.body, "2026-11-11").orders_paise).toBe(200);
    expect(day(res.body, "2026-11-12").orders_paise).toBe(0);
    expect(day(res.body, "2026-11-13").orders_paise).toBe(400);
    expect(day(res.body, "2026-11-14").orders_paise).toBe(800);
    expect(day(res.body, "2026-11-15").bills_paise).toBe(16);
    expect(day(res.body, "2026-11-16").bills_paise).toBe(32);
  });

  it("range edges are IST day boundaries (from 00:00 IST = previous day 18:30Z, to 23:59:59.999 IST)", async () => {
    await order({ createdAt: "2026-11-05T18:29:59.999Z", net: 1 }); // 5 Nov IST: previous period
    await order({ createdAt: "2026-11-05T18:30:00.000Z", net: 2 }); // 6 Nov 00:00 IST: first day
    await order({ createdAt: "2026-12-05T18:29:59.999Z", net: 4 }); // 5 Dec 23:59:59.999 IST: last day
    await order({ createdAt: "2026-12-05T18:30:00.000Z", net: 8 }); // 6 Dec IST: outside
    const res = await get();
    expect(res.body.totals).toMatchObject({ orders_paise: 600, orders_count: 2 });
    expect(res.body.daily[0].orders_paise).toBe(200);
    expect(res.body.daily.at(-1).orders_paise).toBe(400);
    expect(res.body.previous_totals.orders_paise).toBe(100);
  });

  it("an order whose ord_date is the UTC date (bug) still lands on the IST day of createdAt", async () => {
    await order({ createdAt: "2026-11-10T20:00:00Z", ord_date: "2026-11-10", net: 7 }); // 11 Nov 01:30 IST
    const res = await get();
    expect(day(res.body, "2026-11-10").orders_count).toBe(0);
    expect(day(res.body, "2026-11-11")).toMatchObject({ orders_count: 1, orders_paise: 700 });
    // ord_date is not changed
    expect((await OrdMast.findOne({ ord_no: ordNo }).lean()).ord_date).toBe("2026-11-10");
    // a range ending on the UTC ord_date does not include it
    const r = await get({ from: "2026-11-10", to: "2026-11-10" });
    expect(r.body.totals.orders_count).toBe(0);
  });
});
