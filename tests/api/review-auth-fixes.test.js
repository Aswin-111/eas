// Review follow-ups: login input bounds, limiter/controller normalisation,
// optional comp_code on login, big-body path matching, billing-guard input
// handling, bcrypt work equalisation.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import bcrypt from "bcryptjs";
import { useTestDb } from "../helpers/db.js";
import { api } from "../helpers/app.js";
import { userToken } from "../helpers/tokens.js";
import { seedTenant, seedCompany, seedUser, seedDevice, seedAdmin, DEVICE, TEST_PASSWORD } from "../helpers/seed.js";
import { loginLimiter } from "../../middleware/loginLimiter.js";
import UserMast from "../../models/UserMast.js";
import Admin from "../../models/Admin.js";

useTestDb();

const saved = {};
beforeEach(() => {
  saved.limit = process.env.LOGIN_FAIL_LIMIT;
  saved.guard = process.env.BILLING_GUARD;
  loginLimiter.reset();
});
afterEach(() => {
  if (saved.limit === undefined) delete process.env.LOGIN_FAIL_LIMIT;
  else process.env.LOGIN_FAIL_LIMIT = saved.limit;
  if (saved.guard === undefined) delete process.env.BILLING_GUARD;
  else process.env.BILLING_GUARD = saved.guard;
  vi.restoreAllMocks();
});

describe("RA1: over-long credentials are rejected before any DB query", () => {
  for (const path of ["/login", "/billing-admin-sec"]) {
    for (const field of ["user_name", "user_password"]) {
      it(`${path}: ${field} of 201 chars → 400, no DB lookup`, async () => {
        const find = vi.spyOn(UserMast, "find");
        const findOne = vi.spyOn(Admin, "findOne");
        const body = { user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE, [field]: "a".repeat(201) };
        const res = await api().post(path).send(body);
        expect(res.status).toBe(400);
        expect(res.body.message).toBe(res.body.msg);
        expect(find).not.toHaveBeenCalled();
        expect(findOne).not.toHaveBeenCalled();
      });
    }
  }

  it("200 chars is still accepted (401 for a wrong login, not 400)", async () => {
    const res = await api().post("/billing-admin-sec").send({ user_name: "a".repeat(200), user_password: "b".repeat(200) });
    expect(res.status).toBe(401);
  });
});

describe("RA6: limiter normalises user_name like the controller", () => {
  it("alternating 1234 and '1234' hits 429 after LOGIN_FAIL_LIMIT failures in total", async () => {
    process.env.LOGIN_FAIL_LIMIT = "3";
    for (const user_name of ["1234", 1234, "1234"]) {
      expect((await api().post("/billing-admin-sec").send({ user_name, user_password: "wrong" })).status).toBe(401);
    }
    expect((await api().post("/billing-admin-sec").send({ user_name: 1234, user_password: "wrong" })).status).toBe(429);
  });
});

describe("RA3: optional comp_code on login", () => {
  async function twoCompanies() {
    // C002 is inserted first, so natural order != comp_code order.
    await seedCompany("C002");
    await seedUser({ comp_code: "C002", user_id: "U9", user_name: "sam" });
    await seedDevice({ comp_code: "C002", mac_address: DEVICE });
    await seedTenant("C001", { user_name: "sam" });
  }

  it("/billing-admin-sec with comp_code picks that company", async () => {
    await twoCompanies();
    const res = await api().post("/billing-admin-sec").send({ user_name: "sam", user_password: TEST_PASSWORD, comp_code: "C001" });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(["token", "user"]);
    expect(res.body.user.comp_code).toBe("C001");
  });

  it("/billing-admin-sec without comp_code and 2 matches → first row in natural order (like main), one log line", async () => {
    await twoCompanies();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await api().post("/billing-admin-sec").send({ user_name: "sam", user_password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.user.comp_code).toBe("C002");
    const lines = warn.mock.calls.map((c) => c.join(" ")).filter((l) => l.startsWith("[login]"));
    expect(lines).toEqual(["[login] ambiguous user_name resolved to first match comp_code=C002"]);
    expect(warn.mock.calls.flat().join(" ")).not.toContain(TEST_PASSWORD);
  });

  it("/billing-admin-sec with comp_code of a company that lacks the user → 401", async () => {
    await twoCompanies();
    const res = await api().post("/billing-admin-sec").send({ user_name: "sam", user_password: TEST_PASSWORD, comp_code: "C777" });
    expect(res.status).toBe(401);
  });

  it("/login with comp_code resolves what would otherwise be 409", async () => {
    await twoCompanies();
    const ambiguous = await api().post("/login").send({ user_name: "sam", user_password: TEST_PASSWORD, mac_address: DEVICE });
    expect(ambiguous.status).toBe(409);
    const res = await api()
      .post("/login")
      .send({ user_name: "sam", user_password: TEST_PASSWORD, mac_address: DEVICE, comp_code: "C001" });
    expect(res.status).toBe(200);
    expect(res.body.user.comp_code).toBe("C001");
  });

  it("non-scalar comp_code → 400", async () => {
    await twoCompanies();
    const res = await api().post("/billing-admin-sec").send({ user_name: "sam", user_password: TEST_PASSWORD, comp_code: { $ne: null } });
    expect(res.status).toBe(400);
  });
});

describe("RA4: 40 MB body limit matches paths like Express routing does", () => {
  const big = Array.from({ length: 30000 }, (_, i) => ({ comp_code: "C001", item_code: `I${i}`, item_name: "x".repeat(60) }));
  for (const path of ["/Sync-ItemMast/", "/SYNC-CUSTMAST", "/sync-usermast/"]) {
    it(`${path} with a >2 MB body is not 413`, async () => {
      expect(JSON.stringify(big).length).toBeGreaterThan(2 * 1024 * 1024);
      const res = await api().post(path).send(big); // no token → reaches auth
      expect(res.status).not.toBe(413);
      expect(res.status).toBe(401);
    });
  }
});

describe("RA5: billing guard comp_code collection is bounded and never 500s", () => {
  // Raw JSON text (supertest's own stringify would overflow on this nesting).
  const deepBody = (n) => `{"comp_code":${"[".repeat(n)}"C002"${"]".repeat(n)}}`;
  const sendRaw = (req, text) => req.set("Content-Type", "application/json").send(text);
  const appH = () => ({ Authorization: `Bearer ${userToken()}`, "x-mac-address": DEVICE });

  it("log mode: 20k-deep nested comp_code gets the normal handler status, not 500", async () => {
    process.env.BILLING_GUARD = "log";
    await seedTenant("C001");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const baseline = await api().post("/shopdetails").set(appH()).send({});
    const res = await sendRaw(api().post("/shopdetails").set(appH()), deepBody(20000));
    expect(res.status).not.toBe(500);
    expect(res.status).toBe(baseline.status);
  });

  it("log mode: object comp_code is logged as a fixed marker, never stringified", async () => {
    process.env.BILLING_GUARD = "log";
    await seedTenant("C001");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await api().post("/shopdetails").set(appH()).send({ comp_code: { $ne: "zzz" } });
    const line = warn.mock.calls.map((c) => c.join(" ")).find((l) => l.startsWith("[billing-guard]"));
    expect(line).toContain("requested_comp=[object]");
    expect(line).not.toContain("$ne");
  });

  for (const [name, text] of [
    ["object", JSON.stringify({ comp_code: { $ne: "zzz" } })],
    ["20k-deep array", deepBody(20000)],
  ]) {
    it(`enforce mode: ${name} comp_code → 403`, async () => {
      process.env.BILLING_GUARD = "enforce";
      await seedTenant("C001");
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const res = await sendRaw(api().post("/shopdetails").set(appH()), text);
      expect(res.status).toBe(403);
    });
  }
});

describe("RA7: /login runs the same number of bcrypt compares for every failure", () => {
  async function comparesFor(body) {
    const spy = vi.spyOn(bcrypt, "compare");
    const res = await api().post("/login").send({ mac_address: DEVICE, ...body });
    const n = spy.mock.calls.length;
    spy.mockRestore();
    return { status: res.status, n };
  }

  it("unknown user, admin name + wrong password, user + wrong password → equal compare counts", async () => {
    await seedAdmin({ username: "boss", password: "admin-only-pass" });
    await seedTenant("C001");
    const unknown = await comparesFor({ user_name: "nobody", user_password: "wrong" });
    const adminWrong = await comparesFor({ user_name: "boss", user_password: "wrong" });
    const userWrong = await comparesFor({ user_name: "rep1", user_password: "wrong" });
    expect([unknown.status, adminWrong.status, userWrong.status]).toEqual([401, 401, 401]);
    expect(unknown.n).toBeGreaterThan(0);
    expect(adminWrong.n).toBe(unknown.n);
    expect(userWrong.n).toBe(unknown.n);
  });

  it("a password equal to the dummy secret never logs in as a non-existent admin", async () => {
    const res = await api().post("/login").send({ user_name: "ghost", user_password: "ezbiz-no-such-user", mac_address: DEVICE });
    expect(res.status).toBe(401);
  });
});
