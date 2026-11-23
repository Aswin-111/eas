// BILLING_GUARD=log|enforce: token origin (`src`) and tenant (comp_code)
// checks on app (`auth`) and billing (`billingAuth`) routes.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// getSyncStatus reads Redis through the queue module; stub it (no Redis in tests).
const batches = new Map();
vi.mock("../../queues/itemSyncQueue.js", () => ({
  enqueueItemSyncBatch: vi.fn(async () => ({ batch_id: "b-new", total_chunks: 1, total_items: 1 })),
  getBatchStatus: vi.fn(async (id) => batches.get(id) || null),
}));

import { useTestDb } from "../helpers/db.js";
import { api } from "../helpers/app.js";
import { userToken, billingToken } from "../helpers/tokens.js";
import { seedTenant, seedCompany, seedItems, seedCustomer, DEVICE } from "../helpers/seed.js";
import CustMast from "../../models/CustMast.js";
import CompMast from "../../models/CompMast.js";
import ItemMast from "../../models/ItemMast.js";

useTestDb();

let warn;
let savedMode;
beforeEach(() => {
  savedMode = process.env.BILLING_GUARD;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  batches.clear();
});
afterEach(() => {
  process.env.BILLING_GUARD = savedMode;
  warn.mockRestore();
});

const guardLines = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[billing-guard]"));

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const appH = (t) => ({ ...bearer(t), "x-mac-address": DEVICE });

const LINE_RE =
  /^\[billing-guard\] (GET|POST|PUT|DELETE) \/\S* src=\S+ token_comp=\S+ requested_comp=\S+ user=\S+$/;

// Each scenario: how to call, and whether it is a violation.
const scenarios = [
  {
    name: "billing route, src:billing, own comp",
    call: () => api().get("/pull-ordermast").set(bearer(billingToken())),
    violation: false,
  },
  {
    name: "billing route, src:app token",
    call: () => api().get("/pull-ordermast").set(bearer(userToken({ src: "app" }))),
    violation: true,
    expectLine: { src: "app", requested: "-" },
  },
  {
    name: "billing route, token without src (pre-deploy)",
    call: () => api().get("/pull-ordermast").set(bearer(userToken({ src: null }))),
    violation: true,
    expectLine: { src: "none", requested: "-" },
  },
  {
    name: "billing route, query comp_code of another company",
    call: () => api().get("/pull-ordermast?comp_code=C002").set(bearer(billingToken())),
    violation: true,
    expectLine: { src: "billing", requested: "C002" },
  },
  {
    name: "billing route, query comp_code equal to token",
    call: () => api().get("/pull-ordermast?comp_code=C001").set(bearer(billingToken())),
    violation: false,
  },
  {
    name: "billing sync array, one element of another company",
    call: () =>
      api()
        .post("/sync-custmast")
        .set(bearer(billingToken()))
        .send([
          { comp_code: "C001", cust_code: "1", cust_name: "Own" },
          { comp_code: "C002", cust_code: "2", cust_name: "Foreign" },
        ]),
    violation: true,
    expectLine: { src: "billing", requested: "C001,C002" },
  },
  {
    name: "billing sync array, all own company",
    call: () =>
      api().post("/sync-custmast").set(bearer(billingToken())).send([{ comp_code: "C001", cust_code: "1", cust_name: "Own" }]),
    violation: false,
  },
  {
    name: "app route, src:app, own comp",
    call: () => api().get("/allcust").set(appH(userToken())),
    violation: false,
  },
  {
    name: "app route, src:billing token",
    call: () => api().get("/allcust").set(appH(billingToken())),
    violation: true,
    expectLine: { src: "billing", requested: "-" },
  },
  {
    name: "app route, token without src (pre-deploy)",
    call: () => api().get("/allcust").set(appH(userToken({ src: null }))),
    violation: true,
    expectLine: { src: "none", requested: "-" },
  },
  {
    name: "app route, query comp_code of another company",
    call: () => api().get("/allcust?comp_code=C002").set(appH(userToken())),
    violation: true,
    expectLine: { src: "app", requested: "C002" },
  },
  {
    name: "app route, body comp_code of another company",
    call: () => api().post("/create-customer").set(appH(userToken())).send({ cust_name: "New Shop", comp_code: "C002" }),
    violation: true,
    expectLine: { src: "app", requested: "C002" },
  },
  {
    name: "app route, item comp_code of another company",
    call: () =>
      api()
        .post("/shopdetails")
        .set(appH(userToken()))
        .send({ items: [{ comp_code: "C002" }] }),
    violation: true,
    expectLine: { src: "app", requested: "C002" },
  },
];

for (const mode of ["log", "enforce"]) {
  describe(`BILLING_GUARD=${mode}`, () => {
    beforeEach(async () => {
      process.env.BILLING_GUARD = mode;
      await seedTenant("C001");
    });

    for (const s of scenarios) {
      it(s.name, async () => {
        const res = await s.call();
        const lines = guardLines();

        if (!s.violation) {
          expect(res.status).toBeLessThan(400);
          expect(lines).toHaveLength(0);
          return;
        }

        // Exactly one log line, in the documented format, never the token.
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(LINE_RE);
        expect(lines[0]).toContain(`src=${s.expectLine.src}`);
        expect(lines[0]).toContain("token_comp=C001");
        expect(lines[0]).toContain(`requested_comp=${s.expectLine.requested}`);
        expect(lines[0]).toContain("user=U1");
        expect(lines[0]).not.toMatch(/eyJ/);

        if (mode === "log") {
          expect(res.status).toBeLessThan(400);
        } else {
          expect(res.status).toBe(403);
          expect(res.body.msg).toBeTruthy();
          expect(res.body.message).toBe(res.body.msg);
        }
      });
    }

    it("enforce blocks the cross-tenant sync write; log lets it through", async () => {
      await api()
        .post("/sync-custmast")
        .set(bearer(billingToken()))
        .send([{ comp_code: "C002", cust_code: "9", cust_name: "Foreign" }]);
      const written = await CustMast.countDocuments({ comp_code: "C002" });
      expect(written).toBe(mode === "log" ? 1 : 0);
    });

    it("default mode (unset) behaves as log", async () => {
      delete process.env.BILLING_GUARD;
      const res = await api().get("/pull-ordermast").set(bearer(userToken({ src: "app" })));
      expect(res.status).toBe(200);
      expect(guardLines()).toHaveLength(1);
    });

    describe("/deletecompmast and /deleteitemmast always require own comp_code", () => {
      beforeEach(async () => {
        await seedCompany("C002");
        await seedItems("C001", [{}]);
        await seedItems("C002", [{}]);
      });

      for (const path of ["/deletecompmast", "/deleteitemmast"]) {
        it(`${path}: foreign comp_code → 403, nothing deleted`, async () => {
          const res = await api().post(path).set(bearer(billingToken())).send({ comp_code: "C002" });
          expect(res.status).toBe(403);
          // log mode: the handler's own check; enforce: the guard rejects first.
          if (mode === "log") {
            expect(res.body.message).toBe("Forbidden: you can delete only your own company data");
          }
          expect(res.body.msg).toBe(res.body.message);
          expect(await CompMast.countDocuments({ comp_code: "C002" })).toBe(1);
          expect(await ItemMast.countDocuments({ comp_code: "C002" })).toBe(1);
        });

        it(`${path}: operator object as comp_code → rejected, nothing deleted`, async () => {
          const res = await api().post(path).set(bearer(billingToken())).send({ comp_code: { $ne: null } });
          expect(res.status).toBe(mode === "log" ? 400 : 403);
          expect(await CompMast.countDocuments({})).toBe(2);
          expect(await ItemMast.countDocuments({})).toBe(2);
        });

        it(`${path}: own comp_code → 200`, async () => {
          const res = await api().post(path).set(bearer(billingToken())).send({ comp_code: "C001" });
          expect(res.status).toBe(200);
          expect(res.body.deletedCount).toBe(1);
          expect(await CompMast.countDocuments({ comp_code: "C002" })).toBe(1);
          expect(await ItemMast.countDocuments({ comp_code: "C002" })).toBe(1);
        });
      }
    });

    describe("/sync-status tenant check", () => {
      const status = (comp_codes) => ({ batch_id: "b1", status: "completed", total_chunks: 1, comp_codes });

      it("own batch → 200, comp_codes not exposed", async () => {
        batches.set("b1", status(["C001"]));
        const res = await api().get("/sync-status/b1").set(bearer(billingToken()));
        expect(res.status).toBe(200);
        expect(res.body.batch_id).toBe("b1");
        expect(res.body.comp_codes).toBeUndefined();
        expect(guardLines()).toHaveLength(0);
      });

      it("foreign batch → log: 200 + one line; enforce: 404 like a missing batch", async () => {
        batches.set("b1", status(["C002"]));
        const res = await api().get("/sync-status/b1").set(bearer(billingToken()));
        expect(guardLines()).toHaveLength(1);
        if (mode === "log") {
          expect(res.status).toBe(200);
        } else {
          expect(res.status).toBe(404);
          expect(res.body.message).toBe("Batch not found or expired");
        }
      });
    });
  });
}

describe("enforce: cross-tenant pull returns no data", () => {
  it("enforce + foreign query comp_code on /pull-ordermast → 403, no data", async () => {
    process.env.BILLING_GUARD = "enforce";
    await seedTenant("C001");
    await seedCustomer({ comp_code: "C002" });
    const res = await api().get("/pull-ordermast?comp_code=C002").set(bearer(billingToken()));
    expect(res.status).toBe(403);
    expect(res.body.data).toBeUndefined();
  });
});
