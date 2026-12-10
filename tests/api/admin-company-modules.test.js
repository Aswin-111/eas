// Whitelist Admin: GET/PUT /admin/company-modules (adminAuth), and the
// modules audit fields written by PUT and by POST /sync-compmast.
import { describe, it, expect, beforeEach } from "vitest";
import { useTestDb } from "../helpers/db.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import { adminToken, billingToken, userToken } from "../helpers/tokens.js";
import { seedTenant, seedCustomer } from "../helpers/seed.js";
import CompMast from "../../models/CompMast.js";
import CustMast from "../../models/CustMast.js";
import UserMast from "../../models/UserMast.js";

useTestDb();

const GSTIN_MH = "27AAPFU0939F1ZV";
const admin = (username = "boss") => ({ Authorization: `Bearer ${adminToken({ username })}` });
const billing = (comp_code = "C001", user_name = "vb6user") => ({ Authorization: `Bearer ${billingToken({ comp_code, user_name })}` });
const appTok = () => ({ Authorization: `Bearer ${userToken()}` });
const put = (code, body, h = admin()) => api().put(`/admin/company-modules/${code}`).set(h).send(body);
const getOne = (code, h = admin()) => api().get(`/admin/company-modules/${code}`).set(h);
const sync = (body, comp = "C001") => api().post("/sync-compmast").set(billing(comp)).send(body);
let cid = 0;
const postBill = () =>
  api()
    .post("/bills")
    .set(appHeaders())
    .send({
      customer: { code: "1001", name: "Cust" },
      order_details: [{ item_code: "I1", item_name: "Item 1", item_price1: 100, item_tax: 18, item_disc: 0, qty: 1, item_mrp: 130 }],
      client_bill_id: `mod-${++cid}`,
      payment: { mode: "CASH", amount_received: 0 },
    });

beforeEach(async () => {
  stubPdf();
  await seedTenant("C001"); // CompMast with a legacy gst_type ("L"), user, device
  await seedCustomer({ comp_code: "C001", cust_code: "1001", cust_name: "Cust" });
});

describe("auth", () => {
  it("401 without a token; 403 with an app token and with a billing token", async () => {
    for (const req of [() => api().get("/admin/company-modules"), () => api().get("/admin/company-modules/C001"), () => api().put("/admin/company-modules/C001").send({ modules: ["O"] })]) {
      expect((await req()).status).toBe(401);
      expect((await req().set(appTok())).status).toBe(403);
      expect((await req().set(billing())).status).toBe(403);
    }
  });
});

describe("GET /admin/company-modules", () => {
  it("one row per known comp_code (CompMast ∪ CustMast), sorted like /admin/compcodes, with search", async () => {
    await CustMast.create({ comp_code: "C010", cust_code: "1", cust_name: "Only customer" });
    await CustMast.create({ comp_code: "C002", cust_code: "1", cust_name: "Only customer" });
    const res = await api().get("/admin/company-modules").set(admin());
    expect(res.status).toBe(200);
    const codes = await api().get("/admin/compcodes").set(admin());
    expect(res.body.data.map((r) => r.comp_code)).toEqual(codes.body.data);
    expect(res.body.count).toBe(3);
    expect(res.body.data[0]).toEqual({
      comp_code: "C001", comp_name: expect.any(String), modules: ["O"], gst_type_set: false,
      modules_updated_at: null, modules_updated_by: null, modules_updated_src: null,
    });
    const c010 = res.body.data.find((r) => r.comp_code === "C010");
    expect(c010).toMatchObject({ comp_name: "", modules: ["O"], gst_type_set: false });

    const found = await api().get("/admin/company-modules?search=c01").set(admin());
    expect(found.body.data.map((r) => r.comp_code)).toEqual(["C010"]);
  });

  it("gst_type_set is true only when a real GST type (N/R/C) was synced", async () => {
    expect((await getOne("C001")).body.data.gst_type_set).toBe(false); // legacy "L"
    await sync({ gst_type: "N" });
    expect((await getOne("C001")).body.data.gst_type_set).toBe(true);
  });

  it("one company: 404 when unknown everywhere, known via UserMast only, 400 for a bad code", async () => {
    expect((await getOne("NOPE")).status).toBe(404);
    expect((await getOne("NOPE")).body.message).toBe("Company not found");
    await UserMast.create({ comp_code: "U77", user_id: "x", user_name: "x", user_password: "x", user_type: "S" });
    expect((await getOne("U77")).body.data).toMatchObject({ comp_code: "U77", modules: ["O"] });
    expect((await getOne("bad%20code")).status).toBe(400);
    expect((await getOne("A".repeat(33))).status).toBe(400);
    expect((await getOne("C001$")).status).toBe(400);
    expect((await getOne("%20C001%20")).body.data.comp_code).toBe("C001"); // trimmed
  });
});

describe("PUT /admin/company-modules/:comp_code", () => {
  it("400 for an empty list, an unknown module, extra keys, no modules and a bad code", async () => {
    expect((await put("C001", { modules: [] })).status).toBe(400);
    expect((await put("C001", { modules: ["X"] })).body.message).toBe("modules must be a non-empty list of O and/or B");
    const extra = await put("C001", { modules: ["O"], gst_type: "R" });
    expect(extra.status).toBe(400);
    expect(extra.body.message).toBe("Only modules can be changed here");
    expect((await put("C001", {})).status).toBe(400);
    expect((await put("C0 01", { modules: ["O"] })).status).toBe(400);
    const doc = await CompMast.findOne({ comp_code: "C001" }).lean();
    expect(doc.modules).toBeUndefined(); // nothing saved
  });

  it("404 for an unknown company, and no company is created", async () => {
    const res = await put("NOPE", { modules: ["O", "B"] });
    expect(res.status).toBe(404);
    expect(await CompMast.exists({ comp_code: "NOPE" })).toBeNull();
  });

  it("saves O, B and O+B with the audit fields; bills follow straight away", async () => {
    await sync({ gst_type: "R", comp_gst_num: GSTIN_MH, prefix: "S-", bill_format: "000" });

    for (const modules of [["O"], ["B"], ["O", "B"]]) {
      const before = Date.now();
      const res = await put("C001", { modules }, admin("boss"));
      expect(res.status).toBe(200);
      expect(res.body.message).toBe("Saved");
      expect(res.body.data).toMatchObject({ comp_code: "C001", modules, gst_type_set: true, modules_updated_by: "boss", modules_updated_src: "admin" });
      expect(new Date(res.body.data.modules_updated_at).getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(res.body.warnings).toEqual(["Reps see this change after they sign out and sign in again."]);
    }

    expect((await put("C001", { modules: ["O"] })).status).toBe(200);
    expect((await postBill()).status).toBe(403); // B off: refused at once
    expect((await put("C001", { modules: ["O", "B"] })).status).toBe(200);
    expect((await postBill()).status).toBe(201); // B back on (bill created)
  });

  it("warns about the GST type only when bills are on and no GST type was synced", async () => {
    const on = await put("C001", { modules: ["O", "B"] });
    expect(on.body.warnings).toEqual([
      "Reps can't save bills until the billing software sends the GST type.",
      "Reps see this change after they sign out and sign in again.",
    ]);
    expect((await put("C001", { modules: ["O"] })).body.warnings).toHaveLength(1);
    await sync({ gst_type: "N" });
    expect((await put("C001", { modules: ["B"] })).body.warnings).toHaveLength(1);
  });

  it("a company known only from customers gets its modules saved", async () => {
    await CustMast.create({ comp_code: "C020", cust_code: "1", cust_name: "x" });
    const res = await put("C020", { modules: ["O", "B"] });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ comp_code: "C020", modules: ["O", "B"], modules_updated_src: "admin" });
  });
});

describe("POST /sync-compmast records billing changes to modules", () => {
  it("a changed value records src billing and the billing user; the response shape is unchanged", async () => {
    const res = await sync({ modules: ["O", "B"], gst_type: "N" });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["data", "message", "next_bill_no"]);
    expect(res.body.data.modules_updated_src).toBeUndefined();
    const doc = await CompMast.findOne({ comp_code: "C001" }).lean();
    expect(doc).toMatchObject({ modules_updated_by: "vb6user", modules_updated_src: "billing" });
    expect(doc.modules_updated_at).toBeInstanceOf(Date);
  });

  it("an unchanged value (or no modules key) leaves the audit fields alone", async () => {
    await put("C001", { modules: ["O", "B"] }, admin("boss"));
    const first = await CompMast.findOne({ comp_code: "C001" }).lean();
    await sync({ modules: ["B", "O"] }); // same set
    await sync({ gst_type: "N" }); // no modules key
    const after = await CompMast.findOne({ comp_code: "C001" }).lean();
    expect(after).toMatchObject({ modules_updated_by: "boss", modules_updated_src: "admin" });
    expect(after.modules_updated_at.getTime()).toBe(first.modules_updated_at.getTime());
  });

  it("no record yet: sending [\"O\"] is no change (orders only is the default)", async () => {
    await CompMast.deleteOne({ comp_code: "C001" });
    await sync({ modules: ["O"] });
    const doc = await CompMast.findOne({ comp_code: "C001" }).lean();
    expect(doc.modules_updated_src).toBeUndefined();
  });
});
