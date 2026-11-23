// Failed-login limiter, regex/search hardening, Zod error formatting,
// comp-code listing, and safe 5xx bodies.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const queueBehaviour = { enqueue: null };
vi.mock("../../queues/itemSyncQueue.js", () => ({
  enqueueItemSyncBatch: vi.fn(async (...args) => queueBehaviour.enqueue(...args)),
  getBatchStatus: vi.fn(async () => null),
}));

import { useTestDb } from "../helpers/db.js";
import { api, appHeaders } from "../helpers/app.js";
import { adminToken, billingToken } from "../helpers/tokens.js";
import { seedTenant, seedCompany, seedCustomer, DEVICE, TEST_PASSWORD } from "../helpers/seed.js";
import { loginLimiter, TOO_MANY_FAILED_LOGINS } from "../../middleware/loginLimiter.js";
import CompMast from "../../models/CompMast.js";

useTestDb();

const admin = () => ({ Authorization: `Bearer ${adminToken()}` });
const billing = () => ({ Authorization: `Bearer ${billingToken()}` });

describe("failed-login limiter", () => {
  let now;
  const saved = {};
  beforeEach(async () => {
    saved.limit = process.env.LOGIN_FAIL_LIMIT;
    saved.window = process.env.LOGIN_FAIL_WINDOW_MIN;
    process.env.LOGIN_FAIL_LIMIT = "3";
    process.env.LOGIN_FAIL_WINDOW_MIN = "15";
    now = 1_000_000;
    loginLimiter.reset();
    loginLimiter.setClock(() => now);
    await seedTenant("C001");
  });
  afterEach(() => {
    for (const [k, env] of [["limit", "LOGIN_FAIL_LIMIT"], ["window", "LOGIN_FAIL_WINDOW_MIN"]]) {
      if (saved[k] === undefined) delete process.env[env];
      else process.env[env] = saved[k];
    }
    loginLimiter.setClock(null);
  });

  const good = { user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE };
  const bad = { ...good, user_password: "wrong" };

  for (const path of ["/login", "/billing-admin-sec"]) {
    it(`${path}: blocks after LOGIN_FAIL_LIMIT failures, then recovers after the window`, async () => {
      for (let i = 0; i < 3; i++) {
        expect((await api().post(path).send(bad)).status).toBe(401);
      }
      const blocked = await api().post(path).send(good);
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({ msg: TOO_MANY_FAILED_LOGINS, message: TOO_MANY_FAILED_LOGINS });
      expect(blocked.body.message).toBe("Too many failed login attempts. Please wait a few minutes and try again.");
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);

      now += 15 * 60 * 1000 - 1;
      expect((await api().post(path).send(good)).status).toBe(429);
      now += 2;
      expect((await api().post(path).send(good)).status).toBe(200);
    });
  }

  it("successful logins are not counted and reset the failure count", async () => {
    for (let i = 0; i < 2; i++) await api().post("/login").send(bad);
    expect((await api().post("/login").send(good)).status).toBe(200);
    for (let i = 0; i < 2; i++) expect((await api().post("/login").send(bad)).status).toBe(401);
    for (let i = 0; i < 10; i++) expect((await api().post("/login").send(good)).status).toBe(200);
  });

  it("key is IP + lowercased username", async () => {
    for (let i = 0; i < 3; i++) await api().post("/login").send({ ...bad, user_name: "REP1" });
    expect((await api().post("/login").send(good)).status).toBe(429); // same name, different case
    expect((await api().post("/login").send({ ...bad, user_name: "someone" })).status).toBe(401); // other name
    const otherIp = await api().post("/login").set("X-Forwarded-For", "203.0.113.7").send(good);
    expect(otherIp.status).toBe(200); // other IP
  });

  it("400 (bad input) and 403 (device not approved) are not counted as failures", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await api().post("/login").send({ user_name: { $ne: null }, user_password: "x" })).status).toBe(400);
      expect((await api().post("/login").send({ ...good, mac_address: "unapproved" })).status).toBe(403);
    }
    expect((await api().post("/login").send(good)).status).toBe(200);
  });

  it("limit defaults to 30 when env is unset (read per request)", async () => {
    delete process.env.LOGIN_FAIL_LIMIT;
    for (let i = 0; i < 30; i++) expect((await api().post("/billing-admin-sec").send(bad)).status).toBe(401);
    expect((await api().post("/billing-admin-sec").send(bad)).status).toBe(429);
  });

  it("no limiter on other routes", async () => {
    for (let i = 0; i < 40; i++) {
      expect((await api().get("/allcust").set(appHeaders({ device: "nope" }))).status).toBe(401);
    }
  });
});

describe("customer search: user regex is escaped and bounded", () => {
  beforeEach(async () => {
    await seedTenant("C001");
    await seedCustomer({ cust_code: "1", cust_name: "A.B Stores" });
    await seedCustomer({ cust_code: "2", cust_name: "AxB Stores" });
    await seedCustomer({ cust_code: "3", cust_name: "y".repeat(100) });
  });

  const routes = [
    ["/allcust", () => appHeaders()],
    ["/admin/allcust", () => admin()],
  ];

  for (const [path, headers] of routes) {
    describe(path, () => {
      it("regex metacharacters are literal", async () => {
        const res = await api().get(path).query({ name: "A.B" }).set(headers());
        expect(res.status).toBe(200);
        expect(res.body.users.map((u) => u.cust_name)).toEqual(["A.B Stores"]);
      });

      it("an invalid pattern is not a 500", async () => {
        const res = await api().get(path).query({ name: "(" }).set(headers());
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(0);
      });

      it("search is capped at 100 characters", async () => {
        const res = await api().get(path).query({ name: "y".repeat(100) + "z".repeat(400) }).set(headers());
        expect(res.status).toBe(200);
        expect(res.body.users.map((u) => u.cust_code)).toEqual(["3"]);
      });

      it("operator objects in query are ignored, not a 500", async () => {
        const res = await api().get(`${path}?area[$ne]=x&name[$gt]=`).set(headers());
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(3);
      });
    });
  }
});

describe("sync validation errors (Zod 4 .issues)", () => {
  it("bad /sync-custmast payload → 400 with field list, not 500", async () => {
    await seedTenant("C001");
    const res = await api().post("/sync-custmast").set(billing()).send([{ comp_code: "C001" }]);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Validation Failed");
    expect(res.body.msg).toBe("Validation Failed");
    expect(res.body.errors).toEqual([expect.objectContaining({ field: "0.cust_code" })]);
  });

  it("bad /sync-itemmast payload → 400 with field list", async () => {
    const res = await api().post("/sync-itemmast").set(billing()).send([{ comp_code: "C001", item_code: 5 }]);
    expect(res.status).toBe(400);
    expect(res.body.errors.map((e) => e.field)).toEqual(["0.item_code"]);
  });

  it("bad /sync-usermast payload → 400 with field list", async () => {
    const res = await api().post("/sync-usermast").set(admin()).send([{ user_id: "U1" }]);
    expect(res.status).toBe(400);
    expect(res.body.errors.map((e) => e.field)).toEqual(["0.comp_code"]);
  });
});

describe("/admin/compcodes = CompMast ∪ CustMast", () => {
  it("includes companies without customers, same {count,data} shape and search", async () => {
    await seedCompany("C001"); // no customers
    await seedCustomer({ comp_code: "C002" });
    await seedCustomer({ comp_code: "C002", cust_code: "1002" });
    await seedCompany("C002");

    const all = await api().get("/admin/compcodes").set(admin());
    expect(all.status).toBe(200);
    expect(all.body).toEqual({ count: 2, data: ["C001", "C002"] });

    const searched = await api().get("/admin/compcodes").query({ search: "c002" }).set(admin());
    expect(searched.body).toEqual({ count: 1, data: ["C002"] });
  });
});

describe("5xx bodies never leak stacks; production hides details", () => {
  let savedEnv;
  beforeEach(() => {
    savedEnv = process.env.NODE_ENV;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    process.env.NODE_ENV = savedEnv;
    vi.restoreAllMocks();
  });

  it("syncItemMast failure: no stack in body", async () => {
    queueBehaviour.enqueue = async () => {
      throw new Error("internal detail xyz");
    };
    const res = await api().post("/sync-itemmast").set(billing()).send([{ comp_code: "C001", item_code: "I1" }]);
    expect(res.status).toBe(500);
    expect(res.body.stack).toBeUndefined();
    expect(res.body.msg).toBe(res.body.message);
  });

  it("syncItemMast: queue unavailable keeps 503 and its friendly message", async () => {
    queueBehaviour.enqueue = async () => {
      const e = new Error("Item sync is temporarily unavailable. Please try again in a few minutes.");
      e.status = 503;
      throw e;
    };
    const res = await api().post("/sync-itemmast").set(billing()).send([{ comp_code: "C001", item_code: "I1" }]);
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/temporarily unavailable/);
  });

  it("production: generic 500 message, no error detail", async () => {
    process.env.NODE_ENV = "production";
    vi.spyOn(CompMast, "distinct").mockRejectedValue(new Error("db detail secret-ish"));
    const res = await api().get("/admin/compcodes").set(admin());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ msg: "Internal server error", message: "Internal server error" });
  });

  it("non-production: keeps the `error` detail but never a stack", async () => {
    vi.spyOn(CompMast, "distinct").mockRejectedValue(new Error("db detail"));
    const res = await api().get("/admin/compcodes").set(admin());
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("db detail");
    expect(res.body.stack).toBeUndefined();
  });
});
