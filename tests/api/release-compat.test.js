// Release compatibility: an old-style production database (no billing
// collections, no company settings) and the old APK (1.1.x) requests.
import { describe, it, expect, beforeEach } from "vitest";
import mongoose from "mongoose";
import { useTestDb } from "../helpers/db.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import { seedTenant, seedItems, seedCustomer, TEST_PASSWORD, DEVICE } from "../helpers/seed.js";
import CompMast from "../../models/CompMast.js";

useTestDb();

const has = (obj, keys) => keys.filter((k) => !Object.prototype.hasOwnProperty.call(obj, k));

beforeEach(async () => {
  // Old production shape: a company record without billing settings and no
  // billtrxmast / billtrxfile collections at all.
  await seedTenant("C001");
  await seedItems("C001", [{ item_code: "I1", item_name: "Item 1", item_price1: 80, item_qty: 10, item_mrp: 90 }]);
  await seedCustomer({ comp_code: "C001", cust_code: "1001", cust_name: "Cust", Old_bal: 0 });
  for (const name of ["billtrxmast", "billtrxfile"]) {
    await mongoose.connection.db.dropCollection(name).catch(() => {});
  }
});

describe("old-style database (no billing collections, no settings)", () => {
  it("orders work exactly as before; bills are refused until settings arrive (403 module, then 409 GST type)", async () => {
    const cols = (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name);
    expect(cols).not.toContain("billtrxmast");
    stubPdf();
    const order = await api().post("/orders").set(appHeaders()).send({ customer: { code: "1001" }, order_details: [{ item_code: "I1", item_name: "Item 1", item_price1: 80, qty: 1 }] });
    expect(order.status).toBe(200);
    expect((await api().get("/order-reports").set(appHeaders())).status).toBe(200);

    const bill = { customer: { code: "1001" }, order_details: [{ item_code: "I1", item_name: "Item 1", item_price1: 80, qty: 1 }], payment: { mode: "CASH" } };
    const noModule = await api().post("/bills").set(appHeaders()).send(bill);
    expect(noModule.status).toBe(403);
    expect(noModule.body.message).toBe("Billing is not enabled for this company");
    // Module B arrives before the GST type: 409, never a bill with guessed tax.
    await CompMast.updateOne({ comp_code: "C001" }, { $set: { modules: ["O", "B"] }, $unset: { gst_type: 1 } });
    const noGst = await api().post("/bills").set(appHeaders()).send(bill);
    expect(noGst.status).toBe(409);
    expect(noGst.body.message).toBe("Company GST type not set — sync company settings first");
  });
});

describe("old APK (1.1.x) requests keep their response shapes", () => {
  it("login, items, customers, create order, open, edit (old payload), order list", async () => {
    stubPdf();
    const login = await api().post("/login").send({ user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE });
    expect(login.status).toBe(200);
    expect(has(login.body, ["token", "user"])).toEqual([]);
    expect(has(login.body.user, ["comp_code", "user_id", "user_name", "user_type"])).toEqual([]);

    const items = await api().post("/shopdetails").set(appHeaders()).send({ page: 1, limit: 20 });
    expect(has(items.body, ["total", "page", "limit", "totalPages", "data"])).toEqual([]);
    expect(has(items.body.data[0], ["item_code", "item_name", "item_price1", "item_price2", "item_qty", "item_mrp", "item_tax"])).toEqual([]);

    const custs = await api().get("/allcust").set(appHeaders()).query({ page: 1, limit: 10 });
    expect(has(custs.body, ["users", "areas", "total", "page", "limit", "totalPages"])).toEqual([]);
    expect(has(custs.body.users[0], ["cust_code", "cust_name", "cust_phone", "cust_address", "cust_area", "cust_type", "cust_gst", "old_bal"])).toEqual([]);

    // The old cart sends subtotal and no client_order_id; the response is the PDF.
    const created = await api().post("/orders").set(appHeaders()).send({
      comp_code: "C001", user_id: "U1",
      customer: { code: "1001", name: "Cust" },
      order_details: [{ item_code: "I1", item_name: "Item 1", item_price1: 67.8, item_tax: 18, item_disc: 0, qty: 2, item_mrp: 90, subtotal: 160.01 }],
    });
    expect(created.status).toBe(200);
    expect(created.headers["content-type"]).toMatch(/pdf/);
    const ord_no = Number(created.headers["x-order-no"]);
    expect(ord_no).toBeGreaterThan(0);

    const detail = await api().get(`/orders/${ord_no}`).set(appHeaders());
    expect(has(detail.body, ["order", "items", "computed_summary"])).toEqual([]);
    expect(has(detail.body.order, ["ord_no", "ord_date", "ord_time", "status", "customer", "totals"])).toEqual([]);
    expect(has(detail.body.items[0], ["item_code", "item_name", "qty", "price", "tax", "discount", "total"])).toEqual([]);

    // Old edit screen payload: price/tax/discount names, status_flag, no free/offer/uom.
    const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send({
      ord_date: detail.body.order.ord_date, ord_time: detail.body.order.ord_time, status_flag: "N",
      customer: { code: "1001", name: "Cust" },
      items: [{ item_code: "I1", item_name: "Item 1", qty: 3, price: 67.8, tax: 18, discount: 0, mrp: 90, cess: 0 }],
    });
    expect(put.status).toBe(200);
    expect(has(put.body, ["message", "order"])).toEqual([]);
    expect(has(put.body.order, ["ord_no", "trx_total", "trx_netamount", "item_count"])).toEqual([]);

    const list = await api().get("/order-reports").set(appHeaders()).query({ page: 1, limit: 10 });
    expect(has(list.body, ["filters", "pagination", "subtotal", "data"])).toEqual([]);
    expect(has(list.body.data[0], ["ord_no", "ord_date", "trx_total", "trx_netamount", "status_flag", "cust_name"])).toEqual([]);
  });
});
