// Billing mode on real data, with the company settings sent through
// POST /sync-compmast the way the billing software does: N, R and C; cash and
// credit (part payment) bills; numbering (also 20 in parallel); IGST vs
// CGST+SGST; display_balance / display_stock; unknown gst_type → 409.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { CFG, app, billing, db, closeDb, record, uid, testCompanyScript } from "./lib.js";
import { computeOrder, normaliseLine, toPaise, fromPaise } from "../utils/money.js";
import { finYearLabel, isValidGstin } from "../utils/billing.js";

const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
function withCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = CHARS.indexOf(first14[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return first14 + CHARS[(36 - (sum % 36)) % 36];
}
// Local test GSTINs only (checksum-valid; not real registrations).
const GSTIN_KL = withCheckChar("32AAPFU0939F1Z"); // company, Kerala (32)
const GSTIN_KA = "29AAGCB7383J1Z4"; // customer, Karnataka (29)
const FY = finYearLabel(new Date());
const NOGST_COMP = `${CFG.comp}G`; // throw-away company without a GST type

const SETTINGS = { modules: ["O", "B"], prefix: "TEST-", bill_format: "000", bill_fy_separator: "/" };
let custA; // same state (no GSTIN)
let custB; // other state (GSTIN set through sync-custmast)
let itemX; // 18 %
let itemY; // another rate
let billsBefore;
let since;
const results = {};

const rateOf = (item) => Number((item.item_price1 / (1 + item.item_tax / 100)).toFixed(2));
const LINES = () => [
  { item_code: itemX.item_code, item_name: itemX.item_name, item_price1: rateOf(itemX), item_tax: itemX.item_tax, item_disc: 15, qty: 2, free: 1, item_mrp: itemX.item_mrp ?? 0, hsn_code: itemX.hsn_code ?? "" },
  { item_code: itemY.item_code, item_name: itemY.item_name, item_price1: rateOf(itemY), item_tax: itemY.item_tax, item_disc: 0, qty: 3, item_mrp: itemY.item_mrp ?? 0, hsn_code: itemY.hsn_code ?? "" },
];
const expectedMoney = () => computeOrder(LINES().map((l, i) => normaliseLine(l, i).line));

const postBill = async (cust, payment, lines = LINES(), comp = CFG.comp) =>
  (await app(comp)).post("/bills", { client_bill_id: uid("e2e-bill"), customer: { code: cust.cust_code, name: cust.cust_name }, order_details: lines, payment });

async function balanceOf(cust) {
  const r = await (await app()).get("/allcust", { name: cust.cust_name, limit: 100 });
  return r.body.users.find((u) => u.cust_code === cust.cust_code).display_balance;
}
async function stockOf(item) {
  const r = await (await app()).post("/shopdetails", { search: item.item_code, limit: 100 });
  return r.body.data.find((i) => i.item_code === item.item_code).display_stock;
}
const settings = (body, comp = CFG.comp) => billing(comp).then((b) => b.post("/sync-compmast", { ...SETTINGS, ...body }));

afterAll(async () => {
  record("bills", results);
  try {
    testCompanyScript(["--remove", "--to", NOGST_COMP]);
  } catch {}
  await closeDb();
});

beforeAll(async () => {
  expect(isValidGstin(GSTIN_KL) && isValidGstin(GSTIN_KA)).toBe(true);
  const s = await app();
  const d = await db();
  billsBefore = await d.collection("billtrxmast").countDocuments({ comp_code: CFG.comp });
  since = new Date(Date.now() - 1).toISOString();
  // Two ordinary retail customers with distinct names (not the CASH customer).
  const page = (await s.get("/allcust", { page: 2, limit: 50 })).body.users;
  const names = new Map();
  for (const u of page) names.set(u.cust_name, (names.get(u.cust_name) || 0) + 1);
  const usable = page.filter((u) => u.cust_type !== "W" && names.get(u.cust_name) === 1 && !/^cash/i.test(u.cust_name) && !isValidGstin(u.cust_gst)); // real rows carry placeholder text, not GSTINs
  [custA, custB] = usable;
  expect(custB, "two usable customers").toBeTruthy();
  // The billing software gives customer B a GSTIN from another state.
  const b = await billing();
  const sync = await b.post("/sync-custmast", [{ comp_code: CFG.comp, cust_code: custB.cust_code, cust_gst: GSTIN_KA }]);
  expect(sync.status).toBe(200);
  // Real items: one at 18 %, one at another non-zero rate.
  const pick = async (filter) => {
    const row = await d.collection("itemmasts").findOne({ comp_code: CFG.comp, item_price1: { $gt: 20 }, ...filter }, { projection: { item_code: 1 }, sort: { item_code: 1 } });
    return (await s.post("/shopdetails", { search: row.item_code, limit: 100 })).body.data.find((i) => i.item_code === row.item_code);
  };
  itemX = await pick({ item_tax: 18 });
  itemY = await pick({ item_tax: { $in: [5, 12] } });
  expect(itemX && itemY).toBeTruthy();
});

describe("billing mode on real data", () => {
  it("unknown gst_type → 409 and no number is used; after the GST type arrives the first bill is 001", async () => {
    testCompanyScript(["--from", CFG.comp, "--to", NOGST_COMP, "--items", "5", "--customers", "2", "--user", CFG.user, "--password-env", "E2E_SCRIPT_PW", "--device", CFG.device, "--gst", "none", "--modules", "O,B", "--prefix", "TEST-", "--format", "000"]);
    const s = await app(NOGST_COMP);
    expect(s.login.company.modules).toContain("B");
    expect(s.login.company.gst_type).toBeNull();
    const item = (await s.post("/shopdetails", { limit: 1 })).body.data[0];
    const cust = (await s.get("/allcust", { limit: 1 })).body.users[0];
    const line = [{ item_code: item.item_code, item_name: item.item_name, item_price1: 10, item_tax: 0, qty: 1 }];
    const res = await postBill(cust, { mode: "CASH", amount_received: 10 }, line, NOGST_COMP);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe("Company GST type not set — sync company settings first");
    expect(res.body.msg).toBe(res.body.message);
    const ok = await settings({ gst_type: "N" }, NOGST_COMP);
    expect(ok.status).toBe(200);
    expect(ok.body.next_bill_no).toBe(`TEST-001/${FY}`);
    const first = await postBill(cust, { mode: "CASH", amount_received: 10 }, line, NOGST_COMP);
    expect(first.status).toBe(201);
    expect(first.body.bill.bill_no).toBe(`TEST-001/${FY}`);
  });

  for (const gst_type of ["N", "R", "C"]) {
    it(`${gst_type}: cash bill and credit bill with part payment; numbers, totals, tax, balance and stock`, async () => {
      const set = await settings({ gst_type, ...(gst_type === "N" ? {} : { comp_gst_num: GSTIN_KL }) });
      expect(set.status).toBe(200);
      expect(set.body.data).toMatchObject({ gst_type, modules: ["O", "B"] });
      if (gst_type !== "N") expect(set.body.data.state_code).toBe("32");
      const next = set.body.next_bill_no;
      if (gst_type === "N" && billsBefore === 0) expect(next).toBe(`TEST-001/${FY}`);

      const exp = expectedMoney();
      const bal0 = await balanceOf(custA);
      const stockX0 = await stockOf(itemX);
      const stockY0 = await stockOf(itemY);

      // Cash: the app's default "received" is the full total → balance unchanged.
      const cash = await postBill(custA, { mode: "CASH", amount_received: exp.trx_total });
      expect(cash.status).toBe(201);
      const cb = cash.body.bill;
      expect(cb.bill_no).toBe(next);
      expect(cb.bill_no.length).toBeLessThanOrEqual(16);
      expect(cb).toMatchObject({ gst_type, fin_year: FY, pay_mode: "CASH", amount_received: exp.trx_total, total_paise: exp.total_paise, trx_total: exp.trx_total, balance_before: bal0, balance_after: bal0 });
      expect(cash.body.items.map((i) => i.trx_total)).toEqual(exp.lines.map((l) => l.total));
      expect(cash.body.items[0]).toMatchObject({ item_qty: 2, item_free: 1, item_disc: 15 });
      expect(cb.amount_in_words).toMatch(/^Rupees .* Only$/);
      expect(await balanceOf(custA)).toBe(bal0);

      // Credit with a part payment: balance rises by total − received.
      const part = fromPaise(Math.floor(exp.total_paise / 3));
      const credit = await postBill(custA, { mode: "CREDIT", amount_received: part });
      expect(credit.status).toBe(201);
      const kb = credit.body.bill;
      expect(kb.bill_seq).toBe(cb.bill_seq + 1);
      expect(kb.bill_no).toBe(`TEST-${String(cb.bill_seq + 1).padStart(3, "0")}/${FY}`);
      const rise = exp.total_paise - toPaise(part);
      expect(kb).toMatchObject({ pay_mode: "CREDIT", amount_received: part, balance_before: bal0, balance_after: fromPaise(toPaise(bal0) + rise) });
      expect(await balanceOf(custA)).toBe(fromPaise(toPaise(bal0) + rise));

      // Stock falls by qty + free for each bill (2 bills).
      expect(await stockOf(itemX)).toBeCloseTo(stockX0 - 2 * 3, 6);
      expect(await stockOf(itemY)).toBeCloseTo(stockY0 - 2 * 3, 6);

      // Tax by type.
      if (gst_type === "R") {
        expect(cb.company.gstin).toBe(GSTIN_KL);
        expect(cb.inter_state).toBe(false);
        expect(cb.tax_summary.kind).toBe("CGST_SGST");
        expect(cb.taxable_paise + cb.tax_paise).toBe(cb.total_paise);
        expect(cb.tax_summary.rates.map((r) => r.rate).sort((a, b) => a - b)).toEqual([...new Set([itemX.item_tax, itemY.item_tax])].sort((a, b) => a - b));
        for (const r of cb.tax_summary.rates) {
          expect(r.cgst_paise + r.sgst_paise).toBe(r.tax_paise);
          expect(r.cgst_paise - r.sgst_paise).toBeGreaterThanOrEqual(0);
          expect(r.cgst_paise - r.sgst_paise).toBeLessThanOrEqual(1);
        }
        // Other-state customer → IGST, same total.
        const balB0 = await balanceOf(custB);
        const igst = await postBill(custB, { mode: "UPI", amount_received: exp.trx_total });
        expect(igst.status).toBe(201);
        const ib = igst.body.bill;
        expect(ib.inter_state).toBe(true);
        expect(ib.tax_summary.kind).toBe("IGST");
        for (const r of ib.tax_summary.rates) expect(r.igst_paise).toBe(r.tax_paise);
        expect(ib.customer).toMatchObject({ gstin: GSTIN_KA, state_code: "29" });
        expect(ib.place_of_supply).toEqual({ code: "29", name: "Karnataka" });
        expect(ib.total_paise).toBe(exp.total_paise);
        expect(await balanceOf(custB)).toBe(balB0);
        results.R_igst_bill = ib.bill_no;
      } else {
        // N and C: no tax lines; C carries the company GSTIN (bill of supply), N none.
        expect(cb.tax_summary.rates).toEqual([]);
        expect(cb.tax_paise).toBe(0);
        expect(cb.company.gstin).toBe(gst_type === "C" ? GSTIN_KL : "");
      }
      results[gst_type] = { cash: cb.bill_no, credit: kb.bill_no, total: exp.trx_total, balance_rise: fromPaise(rise) };
    });
  }

  it("20 parallel bills: all saved, unique, consecutive; the whole series has no silent gaps", async () => {
    const before = (await (await billing()).get("/company-settings")).body.next_bill_no;
    const t0 = performance.now();
    const res = await Promise.all(Array.from({ length: 20 }, () => postBill(custA, { mode: "CASH", amount_received: expectedMoney().trx_total })));
    const ms = Math.round(performance.now() - t0);
    expect(res.map((r) => r.status)).toEqual(Array(20).fill(201));
    const seqs = res.map((r) => r.body.bill.bill_seq).sort((a, b) => a - b);
    const first = seqs[0];
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => first + i));
    expect(new Set(res.map((r) => r.body.bill.bill_no)).size).toBe(20);
    expect(res.find((r) => r.body.bill.bill_seq === first).body.bill.bill_no).toBe(before);

    // The billing software's view: pull everything of this year (limit 3, both
    // cursors) — every number from 1 to the last is present exactly once; any
    // gap would have to be a visible cancelled placeholder.
    const b = await billing();
    const rows = [];
    let last_id;
    let updated_since = "2000-01-01T00:00:00.000Z";
    for (let guard = 0; guard < 5000; guard++) {
      const r = await b.get("/pull-billmast", { limit: 3, updated_since, last_id });
      expect(r.status).toBe(200);
      rows.push(...r.body.data);
      if (r.body.data.length < 3) break;
      last_id = r.body.next_last_id;
      updated_since = r.body.next_updated_since;
    }
    const ids = rows.map((r) => String(r._id));
    expect(ids.length, "no repeats").toBe(new Set(ids).size);
    const fy = rows.filter((r) => r.fin_year === FY).map((r) => r.bill_seq).sort((a, x) => a - x);
    expect(fy).toEqual(Array.from({ length: fy.length }, (_, i) => fy[0] + i));
    expect(fy[0]).toBe(1);
    const placeholders = rows.filter((r) => r.placeholder).length;
    expect(await (await db()).collection("billtrxmast").countDocuments({ comp_code: CFG.comp })).toBe(rows.length);
    results.parallel = { count: 20, ms, first_seq: first, series_length: fy.length, placeholders };
  });
});
