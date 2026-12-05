// ord_date / ord_time are the IST (Asia/Kolkata) calendar date and clock time,
// whatever time zone the server runs in (production runs UTC). Before the fix
// the date was the UTC date, so orders placed 00:00–05:30 IST got yesterday.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useTestDb } from "../helpers/db.js";
import { api, appHeaders, stubPdf } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import { seedTenant } from "../helpers/seed.js";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

useTestDb();

const billing = () => ({ Authorization: `Bearer ${billingToken()}` });
const originalTz = process.env.TZ;

async function placeOrder() {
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
  stubPdf();
  await seedTenant("C001");
});
afterEach(() => {
  vi.useRealTimers();
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

// [instant (UTC), IST date, IST time]
const CASES = [
  ["2026-12-04T18:29:30Z", "2026-12-04", "23:59:30"], // 23:59 IST
  ["2026-12-04T18:31:00Z", "2026-12-05", "00:01:00"], // 00:01 IST: UTC date is still the 4th
  ["2026-12-04T23:59:00Z", "2026-12-05", "05:29:00"], // 05:29 IST: UTC date is still the 4th
  ["2026-12-05T00:01:00Z", "2026-12-05", "05:31:00"], // 05:31 IST: UTC date is the 5th too
];

describe.each(["UTC", "Asia/Kolkata"])("order date and time in IST (server TZ %s)", (tz) => {
  it.each(CASES)("order placed at %s gets %s %s", async (instant, date, time) => {
    process.env.TZ = tz;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(instant));

    const ord_no = await placeOrder();

    const master = await OrdMast.findOne({ comp_code: "C001", ord_no }).lean();
    expect(master).toMatchObject({ ord_date: date, ord_time: time });
    const lines = await OrdTrxfile.find({ comp_code: "C001", ord_no }).lean();
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l.ord_date).toBe(date);

    // Same strings in what the app and the billing program read.
    const detail = await api().get(`/orders/${ord_no}`).set(appHeaders());
    expect(detail.body.order).toMatchObject({ ord_date: date, ord_time: time });
    const pulled = await api().get("/pull-ordermast").set(billing());
    const row = pulled.body.data.find((o) => o.ord_no === ord_no);
    expect(row).toMatchObject({ ord_date: date, ord_time: time });
    expect(row.trx_files[0].ord_date).toBe(date);

    // The rep's history filter (phone-local IST dates) finds it on its IST day.
    const day = await api().get(`/order-reports?from=${date}&to=${date}`).set(appHeaders());
    expect(day.body.data.map((o) => o.ord_no)).toContain(ord_no);
  });
});

it("keeps the stored format: YYYY-MM-DD and HH:MM:SS strings", async () => {
  const ord_no = await placeOrder();
  const m = await OrdMast.findOne({ comp_code: "C001", ord_no }).lean();
  expect(m.ord_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(m.ord_time).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  expect(m.createdAt).toBeInstanceOf(Date); // stored instants unchanged
});
