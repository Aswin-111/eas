// scripts/create-test-company.js only ever touches the --to company.
import { describe, it, expect, beforeEach } from "vitest";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { useTestDb } from "../helpers/db.js";
import { seedTenant, seedCustomer, seedItems } from "../helpers/seed.js";
import BillTrxMast from "../../models/BillTrxMast.js";
import BillTrxFile from "../../models/BillTrxFile.js";
import CompMast from "../../models/CompMast.js";
import Counter from "../../models/Counter.js";
import CustMast from "../../models/CustMast.js";
import ItemMast from "../../models/ItemMast.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";
import UserMast from "../../models/UserMast.js";
import WhitelistedDevice from "../../models/WhitelistedDevice.js";
import { createTestCompany, parseArgs, removeTestCompany } from "../../scripts/create-test-company.js";

useTestDb();

const MODELS = [ItemMast, CustMast, UserMast, WhitelistedDevice, OrdMast, OrdTrxfile, BillTrxMast, BillTrxFile, CompMast];

/** Every document of every collection except the --to company's (and its counters). */
async function snapshotExcept(to) {
  const snap = {};
  for (const M of MODELS) {
    snap[M.modelName] = JSON.stringify(await M.collection.find({ comp_code: { $ne: to } }).sort({ _id: 1 }).toArray());
  }
  snap.counters = JSON.stringify(
    await Counter.collection.find({ _id: { $not: new RegExp(`(^ord_no:${to}$)|(^bill:${to}:)|(^testco:${to}$)`) } }).sort({ _id: 1 }).toArray()
  );
  return snap;
}

async function seedCompanyData(comp) {
  await seedTenant(comp, { user_id: `U-${comp}`, user_name: `rep-${comp}` });
  await seedItems(comp, Array.from({ length: 5 }, (_, i) => ({ item_code: `${comp}-I${i}`, item_name: `Item ${i}`, item_qty: 10, item_price1: 80 })));
  for (let i = 0; i < 4; i++) await seedCustomer({ comp_code: comp, cust_code: `${comp}-C${i}`, cust_name: `Cust ${i}`, Old_bal: 100 + i });
  await OrdMast.collection.insertOne({ comp_code: comp, ord_no: 1, trx_total: 10 });
  await OrdTrxfile.collection.insertOne({ comp_code: comp, ord_no: 1, line_no: 1, trx_total: 10 });
  const billId = new mongoose.Types.ObjectId();
  await BillTrxMast.collection.insertOne({ _id: billId, comp_code: comp, bill_no: `B1/26-27`, bill_seq: 1, fin_year: "26-27" });
  await BillTrxFile.collection.insertOne({ comp_code: comp, bill_id: billId, bill_no: "B1/26-27", line_no: 1 });
  await Counter.collection.insertMany([{ _id: `ord_no:${comp}`, seq: 1 }, { _id: `bill:${comp}:26-27`, seq: 1 }]);
}

const OPTS = { from: "C001", to: "TEST01", items: "3", customers: "2", user: "TESTBILL", password: "s3cret-pass", device: "dev-123", gst: "N", modules: "O,B", prefix: "TEST-", format: "000" };

beforeEach(async () => {
  await seedCompanyData("C001");
  await seedCompanyData("C002");
});

describe("create-test-company", () => {
  it("parses flags", () => {
    expect(parseArgs(["--remove", "--to", "TEST01", "--force", "--items=5"])).toEqual({ remove: true, to: "TEST01", force: true, items: "5" });
  });

  it("creates TEST01 (items, customers with Old_bal 0, hashed user, device, settings) and never touches another company", async () => {
    const before = await snapshotExcept("TEST01");
    const r = await createTestCompany(OPTS);
    expect(r).toMatchObject({ items: 3, customers: 2, user: "TESTBILL", device: true, next_bill_no: expect.stringMatching(/^TEST-001\/\d\d-\d\d$/) });
    expect(await ItemMast.countDocuments({ comp_code: "TEST01" })).toBe(3);
    const custs = await CustMast.find({ comp_code: "TEST01" }).lean();
    expect(custs.map((c) => c.Old_bal)).toEqual([0, 0]);
    const user = await UserMast.findOne({ comp_code: "TEST01", user_id: "TESTBILL" }).lean();
    expect(user.user_password).not.toContain("s3cret");
    expect(await bcrypt.compare("s3cret-pass", user.user_password)).toBe(true);
    expect(await WhitelistedDevice.exists({ comp_code: "TEST01", mac_address: "dev-123" })).toBeTruthy();
    expect(await CompMast.findOne({ comp_code: "TEST01" }).lean()).toMatchObject({ gst_type: "N", modules: ["O", "B"], prefix: "TEST-", bill_format: "000" });
    expect(await snapshotExcept("TEST01")).toEqual(before);

    // Re-running refreshes TEST01 (no duplicates), still without touching others.
    await createTestCompany({ ...OPTS, gst: "R", gstin: "27AAPFU0939F1ZV" });
    expect(await ItemMast.countDocuments({ comp_code: "TEST01" })).toBe(3);
    expect((await CompMast.findOne({ comp_code: "TEST01" }).lean()).gst_type).toBe("R");
    expect(await snapshotExcept("TEST01")).toEqual(before);
  });

  it("--items/--customers all copy everything; --skip-masters keeps them; --password-env reads the env", async () => {
    const before = await snapshotExcept("TEST01");
    process.env.E2E_TEST_PW = "env-pass-123";
    const r = await createTestCompany({ ...OPTS, items: "all", customers: "all", password: undefined, "password-env": "E2E_TEST_PW" });
    expect(r).toMatchObject({ items: 5, customers: 4 });
    const user = await UserMast.findOne({ comp_code: "TEST01", user_id: "TESTBILL" }).lean();
    expect(await bcrypt.compare("env-pass-123", user.user_password)).toBe(true);
    await ItemMast.updateOne({ comp_code: "TEST01" }, { $set: { item_qty: 777 } });
    const r2 = await createTestCompany({ ...OPTS, user: "TESTAPI", "skip-masters": true, items: "1", device: "api-dev" });
    expect(r2).toMatchObject({ items: 5, customers: 4, user: "TESTAPI" });
    expect(await ItemMast.countDocuments({ comp_code: "TEST01", item_qty: 777 })).toBe(1);
    expect(await UserMast.countDocuments({ comp_code: "TEST01" })).toBe(2);
    await expect(createTestCompany({ ...OPTS, password: undefined, "password-env": "E2E_UNSET_PW" })).rejects.toThrow(/password/);
    expect((await createTestCompany({ ...OPTS, items: "0" })).items).toBe(0);
    delete process.env.E2E_TEST_PW;
    expect(await snapshotExcept("TEST01")).toEqual(before);
  });

  it("--gst none saves the settings without a GST type (bills then get 409)", async () => {
    await createTestCompany({ ...OPTS, gst: "none" });
    const c = await CompMast.findOne({ comp_code: "TEST01" }).lean();
    expect(c.gst_type ?? null).toBeNull();
    expect(c.modules).toEqual(["O", "B"]);
  });

  it("remove deletes everything for TEST01 only", async () => {
    await createTestCompany(OPTS);
    await OrdMast.collection.insertOne({ comp_code: "TEST01", ord_no: 1 });
    await Counter.collection.insertMany([{ _id: "ord_no:TEST01", seq: 1 }, { _id: "bill:TEST01:26-27", seq: 3 }]);
    const before = await snapshotExcept("TEST01");
    const removed = await removeTestCompany({ to: "TEST01" });
    expect(removed).toMatchObject({ items: 3, customers: 2, users: 1, devices: 1, orders: 1, company: 1, counters: 3 });
    for (const M of MODELS) expect(await M.countDocuments({ comp_code: "TEST01" }), M.modelName).toBe(0);
    expect(await Counter.countDocuments({ _id: /TEST01/ })).toBe(0);
    expect(await snapshotExcept("TEST01")).toEqual(before);
  });

  it("refuses a --to that has real data (create and remove) unless --force; refuses from = to and bad codes", async () => {
    const before = await snapshotExcept("__none__");
    await expect(createTestCompany({ ...OPTS, to: "C002" })).rejects.toThrow(/did not create/);
    await expect(removeTestCompany({ to: "C002" })).rejects.toThrow(/without --force/);
    await expect(createTestCompany({ ...OPTS, to: "C001" })).rejects.toThrow(/different/);
    await expect(removeTestCompany({ to: "C0{$ne:1}" })).rejects.toThrow(/company code/);
    await expect(removeTestCompany({ to: "" })).rejects.toThrow(/company code/);
    expect(await snapshotExcept("__none__")).toEqual(before);
    // --force is explicit and still only touches --to.
    const other = await snapshotExcept("C002");
    await removeTestCompany({ to: "C002", force: true });
    expect(await ItemMast.countDocuments({ comp_code: "C002" })).toBe(0);
    expect(await snapshotExcept("C002")).toEqual(other);
  });
});
