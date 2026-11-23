// VB6 / billing-software response contract. Required key sets are taken from
// the ORIGINAL handlers at commit f7c64e5 (controllers/cust.controller.js and
// controllers/auth.controller.js). New keys are allowed; a missing or renamed
// key fails.
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../../queues/itemSyncQueue.js", () => ({
  enqueueItemSyncBatch: vi.fn(async (items) => ({ batch_id: "batch-test-1", total_chunks: 1, total_items: items.length })),
  getBatchStatus: vi.fn(async () => null),
}));

import { useTestDb } from "../helpers/db.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import { seedTenant, seedAdmin, DEVICE, TEST_PASSWORD } from "../helpers/seed.js";

useTestDb();

const billing = () => ({ Authorization: `Bearer ${billingToken()}` });

// --- Contract from f7c64e5 -------------------------------------------------
const LOGIN_USER = ["token", "user"];
const LOGIN_USER_USER = ["role", "comp_code", "user_id", "user_name", "user_type"];
const LOGIN_ADMIN_USER = ["role", "admin_id", "username"];
const PULL_TOP = ["data", "next_last_id", "next_updated_since", "count"];
const ORDMAST_DOC = [
  "_id", "comp_code", "ord_no", "ord_date", "ord_time", "act_code", "trx_total",
  "trx_netamount", "status_flag", "user_code", "createdAt", "updatedAt",
];
const ORDTRX_DOC = [
  "_id", "comp_code", "ord_no", "line_no", "ord_date", "item_name", "item_qty", "item_mrp",
  "item_price", "item_tax", "item_disc", "trx_total", "status_flag", "createdAt", "updatedAt",
];
const PENDING_TOP = ["message", "count", "data"];
const PENDING_EMPTY = ["message", "data"];
const STATUS_TOP = ["message", "data"];
const STATUS_DATA = ["ord_no", "new_status"];
const SYNC_CUST = ["message", "details"];
const SYNC_CUST_DETAILS = ["matched", "modified", "upserted"];
const SYNC_ITEM = ["message", "batch_id", "details", "status_url"];
const SYNC_ITEM_DETAILS = ["received", "queued", "invalid", "total_chunks"];
// ---------------------------------------------------------------------------

function expectKeys(obj, required, label) {
  expect(obj, label).toBeTruthy();
  const missing = required.filter((k) => !Object.prototype.hasOwnProperty.call(obj, k));
  expect(missing, `${label} missing keys`).toEqual([]);
}

async function placeOrder() {
  stubPdf();
  const res = await api()
    .post("/orders")
    .set(appHeaders())
    .send({
      customer: { code: "1001", name: "Cust" },
      order_details: [{ item_code: "I1", item_name: "Item 1", item_price1: 10, item_tax: 5, qty: 2, item_mrp: 12 }],
    });
  expect(res.status).toBe(200);
  return Number(res.headers["x-order-no"]);
}

beforeEach(async () => {
  await seedTenant("C001");
});

describe("VB6 contract: key sets", () => {
  it("/login (user)", async () => {
    const res = await api().post("/login").send({ user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE });
    expect(res.status).toBe(200);
    expectKeys(res.body, LOGIN_USER, "login");
    expectKeys(res.body.user, LOGIN_USER_USER, "login.user");
  });

  it("/login (admin)", async () => {
    await seedAdmin({ username: "boss" });
    const res = await api().post("/login").send({ user_name: "boss", user_password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expectKeys(res.body, LOGIN_USER, "admin login");
    expectKeys(res.body.user, LOGIN_ADMIN_USER, "admin login.user");
  });

  it("/billing-admin-sec", async () => {
    const res = await api().post("/billing-admin-sec").send({ user_name: "rep1", user_password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expectKeys(res.body, LOGIN_USER, "billing-admin-sec");
    expectKeys(res.body.user, LOGIN_USER_USER, "billing-admin-sec.user");
  });

  it("/pull-ordermast (empty and non-empty)", async () => {
    const empty = await api().get("/pull-ordermast").set(billing());
    expect(empty.status).toBe(200);
    expectKeys(empty.body, PULL_TOP, "pull-ordermast empty");

    await placeOrder();
    const res = await api().get("/pull-ordermast").set(billing());
    expect(res.status).toBe(200);
    expectKeys(res.body, PULL_TOP, "pull-ordermast");
    expect(res.body.data).toHaveLength(1);
    expectKeys(res.body.data[0], [...ORDMAST_DOC, "trx_files"], "pull-ordermast.data[0]");
    expectKeys(res.body.data[0].trx_files[0], ORDTRX_DOC, "pull-ordermast.data[0].trx_files[0]");
  });

  it("/pull-ordertrxfile (empty and non-empty)", async () => {
    const empty = await api().get("/pull-ordertrxfile").set(billing());
    expect(empty.status).toBe(200);
    expectKeys(empty.body, PULL_TOP, "pull-ordertrxfile empty");

    await placeOrder();
    const res = await api().get("/pull-ordertrxfile").set(billing());
    expect(res.status).toBe(200);
    expectKeys(res.body, PULL_TOP, "pull-ordertrxfile");
    expectKeys(res.body.data[0], [...ORDTRX_DOC, "order_mast"], "pull-ordertrxfile.data[0]");
    expectKeys(res.body.data[0].order_mast, ORDMAST_DOC, "pull-ordertrxfile.data[0].order_mast");
  });

  it("/pending-orders (empty and non-empty)", async () => {
    const empty = await api().get("/pending-orders").set(billing());
    expect(empty.status).toBe(200);
    expectKeys(empty.body, PENDING_EMPTY, "pending-orders empty");

    await placeOrder();
    const res = await api().get("/pending-orders").set(billing());
    expect(res.status).toBe(200);
    expectKeys(res.body, PENDING_TOP, "pending-orders");
    expectKeys(res.body.data[0], ORDMAST_DOC, "pending-orders.data[0]");
  });

  it("/update-order-status", async () => {
    const ord_no = await placeOrder();
    const res = await api().post("/update-order-status").set(billing()).send({ ord_no, status_flag: "Y" });
    expect(res.status).toBe(200);
    expectKeys(res.body, STATUS_TOP, "update-order-status");
    expectKeys(res.body.data, STATUS_DATA, "update-order-status.data");
  });

  it("/sync-custmast", async () => {
    const res = await api()
      .post("/sync-custmast")
      .set(billing())
      .send([{ comp_code: "C001", cust_code: "2001", cust_name: "Synced" }]);
    expect(res.status).toBe(200);
    expectKeys(res.body, SYNC_CUST, "sync-custmast");
    expectKeys(res.body.details, SYNC_CUST_DETAILS, "sync-custmast.details");
  });

  it("/sync-itemmast (queue mocked)", async () => {
    const res = await api()
      .post("/sync-itemmast")
      .set(billing())
      .send([{ comp_code: "C001", item_code: "X1", item_name: "Synced item" }]);
    expect(res.status).toBe(202);
    expectKeys(res.body, SYNC_ITEM, "sync-itemmast");
    expectKeys(res.body.details, SYNC_ITEM_DETAILS, "sync-itemmast.details");
  });
});
