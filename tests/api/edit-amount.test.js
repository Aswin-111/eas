// Phase 1 reproduction of "editing an order changes the amount".
// Request bodies are built EXACTLY the way the ezbiz app builds them:
//   create: ezbiz/lib/pages/userdetail.dart _collectUpdatedItem + _placeOrderAndGetPdf
//   edit:   ezbiz/lib/pages/edit_order_page.dart _mapOrderItemToEditable + _updateOrder
import { describe, it, expect, beforeEach } from "vitest";
import { useTestDb } from "../helpers/db.js";
import { seedTenant } from "../helpers/seed.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import OrdMast from "../../models/OrdMast.js";

useTestDb();

// Dart: double.parse(x.toStringAsFixed(2)) — same IEEE maths in JS.
const fixed2 = (x) => Number(x.toFixed(2));

// userdetail.dart _collectUpdatedItem (rate/tax/disc/qty already parsed from text)
function appCartLine({ code, name, rate, tax, disc = 0, qty, free = 0, mrp = 0, offer = "" }) {
  const netrate = rate + (rate * tax / 100);
  const subtotalTarget = rate - (rate * disc / 100);
  const subtotal = (subtotalTarget + (subtotalTarget * tax / 100)) * qty;
  return {
    item_code: code,
    item_name: name,
    item_uom: "NOS",
    hsn_code: "1234",
    item_qty: 100,
    item_price1: rate,
    item_mrp: mrp,
    item_tax: tax,
    item_disc: disc,
    qty,
    free,
    offer,
    netrate,
    subtotal: fixed2(subtotal),
  };
}

// edit_order_page.dart _mapOrderItemToEditable, then the _updateOrder payload mapping
function editPayloadFromGet(getBody) {
  const editable = getBody.items.map((item) => {
    const qty = item.qty ?? 1;
    const price = item.price ?? 0;
    const tax = item.tax ?? 0;
    const discount = item.discount ?? 0;
    const mrp = item.mrp ?? 0;
    return {
      item_code: item.item_code,
      item_name: item.item_name,
      item_price1: price,
      item_mrp: mrp,
      item_tax: tax,
      item_disc: discount,
      qty,
      free: 0,
      price,
      tax,
      discount,
      mrp,
      cess: item.cess ?? 0,
      // fields a fixed app sends back (ignored by old servers)
      ...(item.free !== undefined ? { free: item.free } : {}),
    };
  });
  const order = getBody.order;
  return {
    ord_date: order.ord_date,
    ord_time: order.ord_time,
    status_flag: order.status === "BILLED" ? "Y" : "N",
    customer: { ...order.customer },
    items: editable.map((item) => ({
      item_code: item.item_code,
      item_name: item.item_name,
      qty: item.qty,
      mrp: item.item_mrp ?? item.mrp ?? 0,
      price: item.item_price ?? item.item_price1 ?? item.price ?? 0,
      tax: item.item_tax ?? item.tax ?? 0,
      discount: item.item_disc ?? item.discount ?? 0,
      cess: item.item_cess ?? item.cess ?? 0,
      free: item.free,
    })),
  };
}

// Realistic cart: tax 5/12/18/28 %, discounts, fractional qty, free goods,
// a rep-edited rate, a cess item (the app never sends cess at create).
const CART = [
  appCartLine({ code: "I1", name: "Biscuit", rate: 1.3, tax: 5, qty: 1 }),
  appCartLine({ code: "I2", name: "Soap", rate: 84.75, tax: 18, qty: 3 }),
  appCartLine({ code: "I3", name: "Oil 1L", rate: 250, tax: 12, disc: 10, qty: 2 }),
  appCartLine({ code: "I4", name: "Rice kg", rate: 45.5, tax: 5, qty: 1.5 }),
  appCartLine({ code: "I5", name: "Tea", rate: 20, tax: 5, qty: 10, free: 2, offer: "10+2" }),
  appCartLine({ code: "I6", name: "Rep rate", rate: 99.99, tax: 12, disc: 2.5, qty: 4 }),
  appCartLine({ code: "I7", name: "Pan masala (cess item)", rate: 150, tax: 28, qty: 1 }),
  appCartLine({ code: "I8", name: "Detergent", rate: 1.65, tax: 5, qty: 2 }),
];
const CART_TOTAL_PAISE = CART.reduce((s, l) => s + Math.round(l.subtotal * 100), 0);

async function createOrder(lines = CART) {
  const res = await api()
    .post("/orders")
    .set(appHeaders())
    .send({
      comp_code: "C001",
      user_id: "U1",
      customer: { code: "1001", name: "Customer One", phone: "", address: "", area: "", type: "R" },
      order_details: lines,
    });
  expect(res.status).toBe(200);
  const order = await OrdMast.findOne({ comp_code: "C001" }).sort({ ord_no: -1 }).lean();
  return order.ord_no;
}

const getOrder = async (ord_no) => {
  const res = await api().get(`/orders/${ord_no}`).set(appHeaders());
  expect(res.status).toBe(200);
  return res.body;
};
const paise = (x) => Math.round(Number(x) * 100);

describe("edit-amount bug: save an order unchanged", () => {
  beforeEach(async () => {
    stubPdf();
    await seedTenant("C001");
  });

  it("create stores exactly what the app cart showed", async () => {
    const ord_no = await createOrder();
    const body = await getOrder(ord_no);
    expect(paise(body.order.totals.trx_total)).toBe(CART_TOTAL_PAISE);
    body.items.forEach((item, i) => expect(paise(item.total)).toBe(paise(CART[i].subtotal)));
  });

  it("(a) PUT built from GET with no changes keeps every line and the total to the paisa", async () => {
    const ord_no = await createOrder();
    const before = await getOrder(ord_no);

    const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayloadFromGet(before));
    expect(put.status).toBe(200);

    const after = await getOrder(ord_no);
    expect(after.items.map((i) => paise(i.total))).toEqual(before.items.map((i) => paise(i.total)));
    expect(paise(after.order.totals.trx_total)).toBe(paise(before.order.totals.trx_total));
    expect(paise(put.body.order.trx_total)).toBe(CART_TOTAL_PAISE);
  });

  it("(b) the total the edit screen shows equals what the server saves", async () => {
    const ord_no = await createOrder();
    const before = await getOrder(ord_no);
    // edit screen: sum of _mapOrderItemToEditable subtotals (cart formula)
    const shown = before.items.reduce((s, item) => {
      const b = item.price - (item.price * item.discount / 100);
      return s + paise(fixed2((b + (b * item.tax / 100)) * item.qty));
    }, 0);
    const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayloadFromGet(before));
    expect(paise(put.body.order.trx_total)).toBe(shown);
  });

  it("free quantity survives a round trip through the edit screen", async () => {
    const ord_no = await createOrder();
    const before = await getOrder(ord_no);
    expect(before.items[4].free).toBe(2);
    await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayloadFromGet(before));
    const after = await getOrder(ord_no);
    expect(after.items[4].free).toBe(2);
  });

  it("an old-app PUT that omits free keeps the stored free quantity", async () => {
    const ord_no = await createOrder();
    const before = await getOrder(ord_no);
    const payload = editPayloadFromGet(before);
    payload.items.forEach((i) => delete i.free);
    await api().put(`/orders/${ord_no}`).set(appHeaders()).send(payload);
    const after = await getOrder(ord_no);
    expect(after.items[4].free).toBe(2);
  });

  it("a cess value on a line does not change the billed amount on edit (latent: create never charged cess)", async () => {
    const lines = CART.map((l) => (l.item_code === "I7" ? { ...l, item_cess: 12 } : l));
    const ord_no = await createOrder(lines);
    const before = await getOrder(ord_no);
    const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayloadFromGet(before));
    expect(paise(put.body.order.trx_total)).toBe(CART_TOTAL_PAISE);
  });
});

describe("(d) detail / history / PDF agree", () => {
  beforeEach(async () => {
    stubPdf();
    await seedTenant("C001");
  });

  it("order detail 'tax' and 'discount' are rupee amounts, not sums of percentages", async () => {
    const ord_no = await createOrder();
    const body = await getOrder(ord_no);
    const pctSum = CART.reduce((s, l) => s + l.item_tax, 0); // 5+18+12+5+5+12+28+5 = 90
    expect(body.computed_summary.tax).not.toBe(pctSum);
    // taxable + tax == total, in paise
    expect(paise(body.computed_summary.taxable) + paise(body.computed_summary.tax)).toBe(CART_TOTAL_PAISE);
  });

  it("detail total, history row and PDF data show the same amount", async () => {
    const calls = stubPdf();
    const ord_no = await createOrder();
    const detail = await getOrder(ord_no);
    const hist = await api().get("/order-reports").set(appHeaders());
    expect(hist.status).toBe(200);
    const row = hist.body.data.find((o) => o.ord_no === ord_no);
    expect(paise(row.trx_total)).toBe(paise(detail.order.totals.trx_total));
    expect(paise(detail.computed_summary.subtotal)).toBe(paise(detail.order.totals.trx_total));
    expect(paise(calls.at(-1).ordMast.trx_total)).toBe(paise(detail.order.totals.trx_total));
  });
});

describe("billed orders", () => {
  beforeEach(async () => {
    stubPdf();
    await seedTenant("C001");
  });

  it("an app edit cannot flip status_flag (PUT ignores it)", async () => {
    const ord_no = await createOrder();
    const before = await getOrder(ord_no);
    const payload = { ...editPayloadFromGet(before), status_flag: "Y" };
    await api().put(`/orders/${ord_no}`).set(appHeaders()).send(payload);
    const stored = await OrdMast.findOne({ comp_code: "C001", ord_no }).lean();
    expect(stored.status_flag).toBe("N");
  });

  it("a billed order cannot be edited or deleted from the app (409)", async () => {
    const ord_no = await createOrder();
    await OrdMast.updateOne({ comp_code: "C001", ord_no }, { $set: { status_flag: "Y" } });
    const before = await getOrder(ord_no);
    const put = await api().put(`/orders/${ord_no}`).set(appHeaders()).send(editPayloadFromGet(before));
    expect(put.status).toBe(409);
    expect(put.body.message).toMatch(/billed/i);
    expect(put.body.msg).toBe(put.body.message);
    const del = await api().delete(`/orders/${ord_no}`).set(appHeaders());
    expect(del.status).toBe(409);
  });
});
