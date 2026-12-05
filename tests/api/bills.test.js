// Billing mode, Stage 1 (docs/billing_mode_spec.md): settings, modules,
// numbering, money/tax, balance/stock, billing-software routes, immutability.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import { useTestDb } from "../helpers/db.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import { seedTenant, seedCustomer, seedItems, TEST_PASSWORD, DEVICE } from "../helpers/seed.js";
import BillTrxMast from "../../models/BillTrxMast.js";
import BillTrxFile from "../../models/BillTrxFile.js";
import CompMast from "../../models/CompMast.js";
import CustMast from "../../models/CustMast.js";
import ItemMast from "../../models/ItemMast.js";
import { computeOrder, normaliseLine } from "../../utils/money.js";
import { finYearLabel } from "../../utils/billing.js";
import { runSetCompanySettings } from "../../scripts/set-company-settings.js";

useTestDb();

const GSTIN_MH = "27AAPFU0939F1ZV"; // Maharashtra (27)
const GSTIN_KA = "29AAGCB7383J1Z4"; // Karnataka (29)
const billing = (comp_code = "C001") => ({ Authorization: `Bearer ${billingToken({ comp_code })}` });
const FY = () => finYearLabel(new Date());

const line = (o = {}) => ({ item_code: "I1", item_name: "Item 1", item_price1: 100, item_tax: 18, item_disc: 0, qty: 1, item_mrp: 130, ...o });
let cid = 0;
const postBill = (lines = [line()], extra = {}) =>
  api()
    .post("/bills")
    .set(appHeaders())
    .send({ customer: { code: "1001", name: "Cust" }, order_details: lines, client_bill_id: `cb-${++cid}`, payment: { mode: "CASH", amount_received: 0 }, ...extra });
const settings = (body, comp = "C001") => api().post("/sync-compmast").set(billing(comp)).send(body);
const BASE = { modules: ["O", "B"], gst_type: "R", comp_gst_num: GSTIN_MH, prefix: "S-", bill_format: "000", comp_name: "Shop" };

beforeEach(async () => {
  await seedTenant("C001");
  await seedCustomer({ comp_code: "C001", cust_code: "1001", cust_name: "Cust", Old_bal: 500 });
});
afterEach(() => vi.useRealTimers());

// ----------------------------------------------------------------------------- settings
describe("company settings", () => {
  it("sync-compmast saves settings, GET /company-settings returns them with the next bill number", async () => {
    const res = await settings(BASE);
    expect(res.status).toBe(200);
    expect(res.body.next_bill_no).toBe(`S-001/${FY()}`);
    const get = await api().get("/company-settings").set(billing());
    expect(get.status).toBe(200);
    expect(get.body.data).toMatchObject({ modules: ["O", "B"], gst_type: "R", prefix: "S-", bill_format: "000", bill_fy_separator: "/", bill_restart_each_fy: true, state_code: "27" });
    expect(get.body.next_bill_no).toBe(`S-001/${FY()}`);
  });

  it.each([
    [{ gst_type: "X" }, /gst_type/],
    [{ modules: [] }, /modules/],
    [{ modules: ["O", "Z"] }, /modules/],
    [{ prefix: "S#" }, /prefix/],
    [{ bill_fy_separator: " " }, /separator/],
    [{ bill_format: "0a0" }, /bill_format/],
    [{ gst_type: "R", comp_gst_num: "27AAPFU0939F1ZX" }, /GSTIN/],
    [{ gst_type: "C", comp_gst_num: "" }, /GSTIN/],
    [{ bill_start_no: 0 }, /bill_start_no/],
    [{ bill_start_no: 2.5 }, /bill_start_no/],
    [{ prefix: "VERYLONGPREFIX-" }, /16 characters/],
  ])("rejects %j with 400 (msg + message)", async (body, re) => {
    const res = await settings({ ...BASE, ...body });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(re);
    expect(res.body.msg).toBe(res.body.message);
  });

  it("only the token's own company", async () => {
    const res = await settings({ ...BASE, comp_code: "C999" });
    expect(res.status).toBe(403);
    expect(await CompMast.countDocuments({ comp_code: "C999" })).toBe(0);
  });

  it("CompMast has a unique index on comp_code", async () => {
    const idx = await CompMast.collection.indexes();
    expect(idx.some((i) => i.key.comp_code === 1 && Object.keys(i.key).length === 1 && i.unique)).toBe(true);
  });

  it("scripts/set-company-settings.js sets the same fields and reports the next bill number", async () => {
    const out = await runSetCompanySettings(["--comp", "C001", "--modules", "O,B", "--gst_type", "N", "--prefix", "B", "--bill_format", "00", "--bill_fy_separator=-"]);
    expect(out.settings.modules).toEqual(["O", "B"]);
    expect(out.next_bill_no).toBe(`B01-${FY()}`);
    await expect(runSetCompanySettings(["--comp", "C001", "--gst_type", "Q"])).rejects.toThrow(/gst_type/);
  });
});

// ----------------------------------------------------------------------------- modules
describe("modules", () => {
  it("no CompMast modules → orders work as today, bill routes 403", async () => {
    stubPdf();
    const order = await api().post("/orders").set(appHeaders()).send({ customer: { code: "1001" }, order_details: [line()] });
    expect(order.status).toBe(200);
    const res = await postBill();
    expect(res.status).toBe(403);
    expect(res.body.message).toBe("Billing is not enabled for this company");
    expect(res.body.msg).toBe(res.body.message);
    for (const path of ["/bill-reports", "/bills/" + new mongoose.Types.ObjectId()]) {
      expect((await api().get(path).set(appHeaders())).status).toBe(403);
    }
    expect((await api().get("/pending-bills").set(billing())).status).toBe(403);
  });

  it("B only → order routes 403, bills work", async () => {
    await settings({ ...BASE, modules: ["B"] });
    stubPdf();
    const order = await api().post("/orders").set(appHeaders()).send({ customer: { code: "1001" }, order_details: [line()] });
    expect(order.status).toBe(403);
    expect(order.body.message).toBe("Orders are not enabled for this company");
    for (const [m, p] of [["get", "/order-reports"], ["get", "/orders/1"], ["put", "/orders/1"], ["delete", "/orders/1"]]) {
      expect((await api()[m](p).set(appHeaders())).status, `${m} ${p}`).toBe(403);
    }
    expect((await postBill()).status).toBe(201);
  });

  it("login carries the company object (additive)", async () => {
    await settings({ ...BASE, bank_name: "SBI", upi_id: "shop@upi", inv_msgs: "Goods once sold…" });
    const res = await api().post("/login").send({ user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE });
    expect(res.status).toBe(200);
    expect(res.body.company).toMatchObject({ modules: ["O", "B"], gst_type: "R", name: "Shop", gstin: GSTIN_MH, state_code: "27", bank_name: "SBI", upi_id: "shop@upi", terms: "Goods once sold…" });
  });
});

// ----------------------------------------------------------------------------- numbering
describe("numbering", () => {
  beforeEach(async () => {
    await settings(BASE);
  });

  it("consecutive numbers with the format; 50 parallel bills are unique and gap-free", async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => postBill()));
    expect(results.every((r) => r.status === 201)).toBe(true);
    const seqs = results.map((r) => r.body.bill.bill_seq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    const nos = new Set(results.map((r) => r.body.bill.bill_no));
    expect(nos.size).toBe(50);
    expect(nos.has(`S-001/${FY()}`) && nos.has(`S-050/${FY()}`)).toBe(true);
  });

  it("same client_bill_id retried → the same bill, no new number", async () => {
    const body = { customer: { code: "1001" }, order_details: [line()], client_bill_id: "same-1", payment: { mode: "CASH" } };
    const a = await api().post("/bills").set(appHeaders()).send(body);
    const b = await api().post("/bills").set(appHeaders()).send(body);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.headers["x-bill-duplicate"]).toBe("1");
    expect(b.body.bill.bill_no).toBe(a.body.bill.bill_no);
    expect(await BillTrxMast.countDocuments({})).toBe(1);
    expect((await postBill()).body.bill.bill_seq).toBe(2);
  });

  it("failed save after the number was taken → cancelled placeholder, next bill continues", async () => {
    const spy = vi.spyOn(BillTrxFile, "insertMany").mockRejectedValueOnce(new Error("disk full"));
    const failed = await postBill();
    expect(failed.status).toBe(500);
    spy.mockRestore();
    const ph = await BillTrxMast.findOne({ bill_seq: 1 }).lean();
    expect(ph).toMatchObject({ status: "C", placeholder: true, bill_no: `S-001/${FY()}` });
    expect(ph.status_reason).toMatch(/Not saved/);
    expect(await BillTrxFile.countDocuments({ bill_no: ph.bill_no })).toBe(0);
    const next = await postBill();
    expect(next.body.bill.bill_no).toBe(`S-002/${FY()}`);
    // A placeholder is never shown to reps and never changes status.
    expect((await api().get(`/bills/${ph._id}`).set(appHeaders())).status).toBe(404);
    expect((await api().post("/update-bill-status").set(billing()).send({ bill_no: ph.bill_no, status_flag: "N" })).status).toBe(409);
  });

  it("start number before the first bill continues an existing bill book", async () => {
    await settings({ ...BASE, bill_start_no: 451 });
    expect((await postBill()).body.bill.bill_no).toBe(`S-451/${FY()}`);
    expect((await postBill()).body.bill.bill_no).toBe(`S-452/${FY()}`);
  });

  it("start number after bills exist: only forward; re-sending the same value is a no-op", async () => {
    await settings({ ...BASE, bill_start_no: 10 });
    await postBill();
    await postBill(); // 10, 11
    const back = await settings({ ...BASE, bill_start_no: 11 });
    expect(back.status).toBe(400);
    expect(back.body.message).toMatch(/jump forward/);
    expect((await settings({ ...BASE, bill_start_no: 10 })).status).toBe(200); // unchanged → no-op
    expect((await settings({ ...BASE, bill_start_no: 20 })).status).toBe(200);
    expect((await postBill()).body.bill.bill_seq).toBe(20);
  });

  it("new financial year restarts at 1 (default) or continues when restart is off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-31T18:29:00Z")); // 31 Mar 23:59 IST
    await postBill();
    const last = await postBill();
    expect(last.body.bill).toMatchObject({ bill_no: "S-002/26-27", bill_date: "2027-03-31", bill_time: "23:59:00" });
    vi.setSystemTime(new Date("2027-03-31T18:30:00Z")); // 1 Apr 00:00 IST
    const first = await postBill();
    expect(first.body.bill).toMatchObject({ bill_no: "S-001/27-28", fin_year: "27-28", bill_date: "2027-04-01", bill_time: "00:00:00" });

    await settings({ ...BASE, bill_restart_each_fy: false });
    vi.setSystemTime(new Date("2028-04-01T06:00:00Z"));
    expect((await postBill()).body.bill.bill_no).toBe("S-002/28-29"); // continues from 27-28's last
  });

  it("a bill number longer than 16 characters is refused with a clear error and no number is used", async () => {
    // SHOP-A-999/26-27 is 16 characters; the next one (SHOP-A-1000/…) is 17.
    expect((await settings({ ...BASE, prefix: "SHOP-A-", bill_format: "000", bill_start_no: 999 })).status).toBe(200);
    expect((await postBill()).body.bill.bill_no).toBe(`SHOP-A-999/${FY()}`);
    const res = await postBill();
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/16 characters/);
    expect(res.body.msg).toBe(res.body.message);
    expect(await BillTrxMast.countDocuments({})).toBe(1);
    const preview = await api().get("/company-settings").set(billing());
    expect(preview.body.next_bill_no).toBe(`SHOP-A-1000/${FY()}`); // the number was not used up
  });
});

// ----------------------------------------------------------------------------- money and tax
describe("money and tax", () => {
  const LINES = [
    line({ item_code: "A", item_price1: 10.05, item_tax: 18, qty: 1 }),
    line({ item_code: "B", item_price1: 33.33, item_tax: 18, item_disc: 15, qty: 3, free: 1 }),
    line({ item_code: "C", item_price1: 99.99, item_tax: 18, qty: 1.5 }),
    line({ item_code: "D", item_price1: 12.5, item_tax: 5, item_disc: 10, qty: 2, item_cess: 4 }),
  ];
  const expected = computeOrder(LINES.map((l, i) => normaliseLine(l, i).line));

  it("R same state: totals equal money.js; taxable + tax = total; CGST + SGST per rate; words", async () => {
    await settings(BASE);
    const { body } = await postBill(LINES);
    const b = body.bill;
    expect(b.total_paise).toBe(expected.total_paise);
    expect(b.trx_total).toBe(expected.trx_total);
    expect(b.taxable_paise + b.tax_paise).toBe(b.total_paise);
    expect(b.inter_state).toBe(false);
    for (const r of b.tax_summary.rates) expect(r.cgst_paise + r.sgst_paise).toBe(r.tax_paise);
    expect(body.items.map((i) => i.trx_total)).toEqual(expected.lines.map((l) => l.total));
    expect(body.items[1]).toMatchObject({ item_free: 1, item_qty: 3 });
    expect(b.amount_in_words).toMatch(/^Rupees .* Only$/);
    expect(b.trx_disc * 100).toBeCloseTo(expected.disc_paise, 6);
    expect(b.place_of_supply).toEqual({ code: "27", name: "Maharashtra" });
    expect(b.company).toMatchObject({ gstin: GSTIN_MH, state_code: "27" });
  });

  it("customer GSTIN in another state → IGST; customer without GSTIN counts as same state", async () => {
    await settings(BASE);
    await CustMast.updateOne({ cust_code: "1001" }, { $set: { cust_gst: GSTIN_KA } });
    const inter = (await postBill(LINES)).body.bill;
    expect(inter.inter_state).toBe(true);
    expect(inter.tax_summary.kind).toBe("IGST");
    for (const r of inter.tax_summary.rates) expect(r.igst_paise).toBe(r.tax_paise);
    expect(inter.customer).toMatchObject({ gstin: GSTIN_KA, state_code: "29" });
    expect(inter.total_paise).toBe(expected.total_paise);

    await CustMast.updateOne({ cust_code: "1001" }, { $set: { cust_gst: "" } });
    const local = (await postBill(LINES)).body.bill;
    expect(local.inter_state).toBe(false);
    expect(local.tax_summary.kind).toBe("CGST_SGST");
  });

  it("a customer GSTIN that isn't valid counts as none: not printed, not used for place of supply or IGST", async () => {
    await settings(BASE);
    // Real data has 15-character GSTINs with a wrong check character, short
    // typos and placeholder codes; all must behave like an empty GSTIN.
    const badChecksum = GSTIN_KA.slice(0, 14) + (GSTIN_KA[14] === "4" ? "5" : "4");
    for (const bad of [badChecksum, GSTIN_KA.slice(0, 13), "NA ", "XXX"]) {
      await CustMast.updateOne({ cust_code: "1001" }, { $set: { cust_gst: bad } });
      const b = (await postBill(LINES)).body.bill;
      expect(b.customer.gstin, bad).toBe("");
      expect(b.inter_state, bad).toBe(false);
      expect(b.tax_summary.kind, bad).toBe("CGST_SGST");
      expect(b.place_of_supply, bad).toEqual({ code: "27", name: "Maharashtra" });
      expect(b.total_paise).toBe(expected.total_paise);
    }
  });

  it("C and N show no tax; totals identical to R", async () => {
    for (const gst_type of ["C", "N"]) {
      await settings({ ...BASE, gst_type });
      const b = (await postBill(LINES)).body.bill;
      expect(b.tax_summary.rates).toEqual([]);
      expect(b.tax_paise).toBe(0);
      expect(b.total_paise).toBe(expected.total_paise);
      expect(b.gst_type).toBe(gst_type);
      expect(b.company.gstin).toBe(gst_type === "N" ? "" : GSTIN_MH);
    }
  });

  it("unknown or missing gst_type is never treated as N: POST /bills → 409, no number taken", async () => {
    await settings({ modules: ["O", "B"], prefix: "S-" }); // seeded gst_type "L" is not N/R/C
    const res = await postBill();
    expect(res.status).toBe(409);
    expect(res.body.message).toBe("Company GST type not set — sync company settings first");
    expect(res.body.msg).toBe(res.body.message);
    await CompMast.updateOne({ comp_code: "C001" }, { $unset: { gst_type: 1 } });
    expect((await postBill()).status).toBe(409);
    expect(await BillTrxMast.countDocuments({})).toBe(0);
    const login = await api().post("/login").send({ user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE });
    expect(login.body.company.gst_type).toBeNull();
    await settings({ gst_type: "N" });
    expect((await postBill()).body.bill.bill_seq).toBe(1);
  });

  it("bad lines and payment are refused before a number is taken", async () => {
    await settings(BASE);
    expect((await postBill([line({ qty: -1 })])).status).toBe(400);
    expect((await postBill([line()], { payment: { mode: "CHEQUE" } })).status).toBe(400);
    expect((await postBill([line()], { payment: { mode: "UPI", amount_received: -5 } })).status).toBe(400);
    expect((await postBill()).body.bill.bill_seq).toBe(1);
  });
});

// ----------------------------------------------------------------------------- balance and stock
describe("balance and stock (billing software stays master)", () => {
  const balance = async () => (await api().get("/allcust").set(appHeaders()).query({ limit: 50 })).body.users.find((u) => u.cust_code === "1001").display_balance;
  const stock = async () => (await api().post("/shopdetails").set(appHeaders()).send({ limit: 50 })).body.data.find((i) => i.item_code === "I1").display_stock;

  beforeEach(async () => {
    await settings(BASE);
    await seedItems("C001", [{ item_code: "I1", item_name: "Item 1", item_qty: 40 }]);
  });

  it("create → balance rises by total − received and stock falls by qty + free; imported stays counted until the next sync; then counted once; cancelled removed", async () => {
    expect(await balance()).toBe(500);
    expect(await stock()).toBe(40);
    // 2 × 100 @18% = 236.00; paid 100 → +136.00. qty 2 + free 1 = 3.
    const b = (await postBill([line({ qty: 2, free: 1 })], { payment: { mode: "UPI", amount_received: 100 } })).body.bill;
    expect(b).toMatchObject({ balance_before: 500, balance_after: 636, amount_received: 100, pay_mode: "UPI" });
    expect(await balance()).toBe(636);
    expect(await stock()).toBe(37);

    // Imported by the billing software: still counted (its Old_bal / item_qty don't include it yet).
    expect((await api().post("/update-bill-status").set(billing()).send({ bill_no: b.bill_no, status_flag: "Y" })).status).toBe(200);
    expect(await balance()).toBe(636);
    expect(await stock()).toBe(37);

    // The next sync carries the new Old_bal / item_qty → counted once, never twice.
    await new Promise((r) => setTimeout(r, 5));
    await api().post("/sync-custmast").set(billing()).send([{ comp_code: "C001", cust_code: "1001", cust_name: "Cust", Old_bal: 636 }]);
    await ItemMast.updateOne({ item_code: "I1" }, { $set: { item_qty: 37, last_synced_at: new Date() } }); // what the worker writes
    expect(await balance()).toBe(636);
    expect(await stock()).toBe(37);

    // A new bill after the sync is counted on top; cancelling removes it.
    const b2 = (await postBill([line({ qty: 1 })], { payment: { mode: "CREDIT" } })).body.bill;
    expect(b2.balance_before).toBe(636);
    expect(await balance()).toBe(754);
    expect(await stock()).toBe(36);
    await api().post("/update-bill-status").set(billing()).send({ bill_no: b2.bill_no, status_flag: "C" });
    expect(await balance()).toBe(636);
    expect(await stock()).toBe(37);
  });

  it("never writes Old_bal or item_qty", async () => {
    await postBill([line({ qty: 5 })], { payment: { mode: "CASH", amount_received: 0 } });
    expect((await CustMast.findOne({ cust_code: "1001" }).lean()).Old_bal).toBe(500);
    expect((await ItemMast.findOne({ item_code: "I1" }).lean()).item_qty).toBe(40);
  });

  it("orders-only company: display fields equal the synced values, no bill query", async () => {
    await settings({ ...BASE, modules: ["O"] });
    expect(await balance()).toBe(500);
    expect(await stock()).toBe(40);
  });
});

// ----------------------------------------------------------------------------- billing routes
describe("billing-software bill routes", () => {
  beforeEach(async () => {
    await settings(BASE);
  });

  it("pending-bills, status changes (Y sets imported_at, N clears it, C) and the stale guard", async () => {
    const a = (await postBill()).body.bill;
    const b = (await postBill()).body.bill;
    let pend = await api().get("/pending-bills").set(billing());
    expect(pend.body.data.map((d) => d.bill_no)).toEqual([a.bill_no, b.bill_no]);

    const stale = await api().post("/update-bill-status").set(billing()).send({ bill_no: a.bill_no, status_flag: "Y", updated_at: "2020-01-01T00:00:00Z" });
    expect(stale.status).toBe(409);
    expect(stale.body.msg).toBe(stale.body.message);
    const pulled = (await api().get("/pull-billmast").set(billing())).body.data.find((d) => d.bill_no === a.bill_no);
    const y = await api().post("/update-bill-status").set(billing()).send({ bill_no: a.bill_no, status_flag: "y", updated_at: pulled.updatedAt });
    expect(y.status).toBe(200);
    expect(y.body.data.new_status).toBe("Y");
    expect(y.body.data.imported_at).toBeTruthy();
    expect((await BillTrxFile.findOne({ bill_no: a.bill_no }).lean()).status).toBe("Y");
    pend = await api().get("/pending-bills").set(billing());
    expect(pend.body.data.map((d) => d.bill_no)).toEqual([b.bill_no]);

    const n = await api().post("/update-bill-status").set(billing()).send({ bill_no: a.bill_no, status_flag: "N" });
    expect(n.body.data.imported_at).toBeNull();
    expect((await api().post("/update-bill-status").set(billing()).send({ bill_no: a.bill_no, status_flag: "X" })).status).toBe(400);
    expect((await api().post("/update-bill-status").set(billing()).send({ bill_no: "NOPE", status_flag: "Y" })).status).toBe(404);
    const c = await api().post("/update-bill-status").set(billing()).send({ bill_no: b.bill_no, status_flag: "C" });
    expect(c.body.data.new_status).toBe("C");
  });

  it("own company only: another company's token never sees or changes these bills", async () => {
    const a = (await postBill()).body.bill;
    await seedTenant("C002", { user_id: "U2", user_name: "rep2" });
    await settings({ ...BASE }, "C002");
    expect((await api().get("/pending-bills").set(billing("C002"))).body.data).toEqual([]);
    expect((await api().get("/pull-billmast").set(billing("C002"))).body.data).toEqual([]);
    expect((await api().post("/update-bill-status").set(billing("C002")).send({ bill_no: a.bill_no, status_flag: "Y" })).status).toBe(404);
  });

  it("pull-billmast / pull-billtrxfile: tied timestamps, every style, limit 1 → nothing skipped", async () => {
    for (let i = 0; i < 7; i++) await postBill([line({ item_code: `I${i}` }), line({ item_code: `J${i}` })]);
    const t = new Date("2026-06-01T00:00:00.000Z");
    await BillTrxMast.collection.updateMany({}, { $set: { updatedAt: t } });
    await BillTrxFile.collection.updateMany({}, { $set: { updatedAt: t } });
    for (const [path, total] of [["/pull-billmast", 7], ["/pull-billtrxfile", 14]]) {
      for (const style of ["updated_since", "last_id", "both"]) {
        const seen = new Set();
        let last_id = "";
        let updated_since = style === "last_id" ? "" : "2020-01-01T00:00:00.000Z";
        for (let guard = 0; guard < 100; guard++) {
          const q = { limit: 1 };
          if (style !== "last_id") q.updated_since = updated_since;
          if (style !== "updated_since" && last_id) q.last_id = last_id;
          const res = await api().get(path).set(billing()).query(q);
          expect(res.status).toBe(200);
          res.body.data.forEach((d) => seen.add(String(d._id)));
          if (res.body.count < 1) break;
          last_id = res.body.next_last_id;
          if (style !== "last_id") updated_since = res.body.next_updated_since;
        }
        expect(seen.size, `${path} ${style}`).toBe(total);
      }
    }
    const one = (await api().get("/pull-billmast").set(billing()).query({ limit: 1 })).body.data[0];
    expect(one.items).toHaveLength(2);
    const l = (await api().get("/pull-billtrxfile").set(billing()).query({ limit: 1 })).body.data[0];
    expect(l.bill_mast.bill_no).toBeTruthy();
  });
});

// ----------------------------------------------------------------------------- app reads + immutability
describe("app bill reads and immutability", () => {
  beforeEach(async () => {
    await settings(BASE);
  });

  it("GET /bills/:id (own bills only) and /bill-reports (cancelled listed, not in subtotal)", async () => {
    const a = (await postBill([line()], { payment: { mode: "CASH", amount_received: 50 } })).body.bill;
    const b = (await postBill()).body.bill;
    await api().post("/update-bill-status").set(billing()).send({ bill_no: b.bill_no, status_flag: "C" });
    const one = await api().get(`/bills/${a._id}`).set(appHeaders());
    expect(one.status).toBe(200);
    expect(one.body.bill.bill_no).toBe(a.bill_no);
    expect(one.body.items).toHaveLength(1);
    expect((await api().get(`/bills/${a._id}`).set(appHeaders({ user_id: "U9" }))).status).toBe(404);
    expect((await api().get("/bills/not-an-id").set(appHeaders())).status).toBe(400);

    const rep = await api().get("/bill-reports").set(appHeaders());
    expect(rep.status).toBe(200);
    expect(rep.body.pagination.total).toBe(2);
    expect(rep.body.subtotal).toEqual({ trx_total: 118, amount_received: 50, count: 1 });
    const onlyC = await api().get("/bill-reports").set(appHeaders()).query({ status: "C" });
    expect(onlyC.body.data.map((d) => d.bill_no)).toEqual([b.bill_no]);
  });

  it("no PUT or DELETE on bills", async () => {
    const a = (await postBill()).body.bill;
    expect((await api().put(`/bills/${a._id}`).set(appHeaders()).send({})).status).toBe(404);
    expect((await api().delete(`/bills/${a._id}`).set(appHeaders())).status).toBe(404);
    expect(await BillTrxMast.countDocuments({ _id: a._id })).toBe(1);
  });
});

// ----------------------------------------------------------------------------- indexes
describe("hot bill queries use indexes", () => {
  const plan = (exp) => JSON.stringify(exp.queryPlanner?.winningPlan ?? exp);
  it("balance, stock, pending-bills and bill-reports never COLLSCAN", async () => {
    await settings(BASE);
    for (let i = 0; i < 3; i++) await postBill();
    const since = new Date(0);
    const unreflected = { $or: [{ status: "N" }, { status: "Y", imported_at: { $gt: since } }] };
    const checks = [
      await BillTrxMast.find({ comp_code: "C001", $or: [{ act_code: "1001", ...unreflected }] }).explain(),
      await BillTrxFile.find({ comp_code: "C001", $or: [{ item_code: "I1", ...unreflected }] }).explain(),
      await BillTrxMast.find({ comp_code: "C001", status: "N", placeholder: { $ne: true } }).sort({ fin_year: 1, bill_seq: 1 }).explain(),
      await BillTrxMast.find({ comp_code: "C001", user_code: "U1", placeholder: { $ne: true } }).sort({ createdAt: -1, _id: -1 }).explain(),
    ];
    for (const exp of checks) {
      expect(plan(exp)).toContain("IXSCAN");
      expect(plan(exp)).not.toContain("COLLSCAN");
    }
  });
});
