// Auth hardening: JWT secret (no fallback), token `src` claim, login input
// validation, non-enumerating errors, non-unique user_name handling.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";
import { useTestDb } from "../helpers/db.js";
import { api, appHeaders } from "../helpers/app.js";
import { seedTenant, seedUser, seedAdmin, seedDevice, seedCompany, DEVICE, TEST_PASSWORD } from "../helpers/seed.js";
import { loginLimiter } from "../../middleware/loginLimiter.js";

useTestDb();

// The hard-coded fallback secret that used to be in the code (base64 so the
// literal is not repeated in plain text; it is public in git history anyway).
const OLD_FALLBACK_SECRET = Buffer.from("c3VwZXJzZWNyZXQ=", "base64").toString("utf8");

const OTHER_DEVICE = "99999999-8888-4777-8666-555555555555";

beforeEach(() => loginLimiter.reset());

function forge(user, src) {
  return jwt.sign({ user, ...(src ? { src } : {}) }, OLD_FALLBACK_SECRET, { expiresIn: "7d" });
}

describe("JWT secret: tokens signed with the old hard-coded fallback are rejected", () => {
  let savedSecret;
  beforeEach(() => {
    savedSecret = process.env.JWT_SECRET;
  });
  afterEach(() => {
    process.env.JWT_SECRET = savedSecret;
  });

  const adminForgery = () => forge({ role: "admin", admin_id: "x", username: "evil" }, "admin");
  const userForgery = (src) =>
    forge({ role: "user", comp_code: "C001", user_id: "U1", user_name: "rep1" }, src);

  for (const secretState of ["set", "unset"]) {
    describe(`with JWT_SECRET ${secretState}`, () => {
      beforeEach(() => {
        if (secretState === "unset") delete process.env.JWT_SECRET;
      });

      it("adminAuth route → 401", async () => {
        const res = await api().get("/admin/companies").set("Authorization", `Bearer ${adminForgery()}`);
        expect(res.status).toBe(401);
        expect(res.body.msg).toBeTruthy();
        expect(res.body.message).toBe(res.body.msg);
      });

      it("billingAuth route → 401", async () => {
        const res = await api().get("/pending-orders").set("Authorization", `Bearer ${userForgery("billing")}`);
        expect(res.status).toBe(401);
      });

      it("auth (app) route → 401", async () => {
        await seedTenant("C001");
        const res = await api()
          .get("/allcust")
          .set("Authorization", `Bearer ${userForgery("app")}`)
          .set("x-mac-address", DEVICE);
        expect(res.status).toBe(401);
      });
    });
  }

  it("alg:none tokens are rejected", async () => {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const none = `${b64({ alg: "none", typ: "JWT" })}.${b64({ user: { role: "admin", admin_id: "x", username: "evil" } })}.`;
    const res = await api().get("/admin/companies").set("Authorization", `Bearer ${none}`);
    expect(res.status).toBe(401);
  });
});

describe("token src claim and byte-compatible login responses", () => {
  it("/login user branch → src:app, response {token,user} with the same user keys", async () => {
    await seedTenant("C001");
    const res = await api().post("/login").send({ user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE });
    expect(res.status).toBe(200);
    // billing_mode_spec.md: the login response gains a `company` object (additive).
    expect(Object.keys(res.body)).toEqual(["token", "user", "company"]);
    expect(res.body.user).toEqual({ role: "user", comp_code: "C001", user_id: "U1", user_name: "rep1", user_type: "S" });
    const decoded = jwt.decode(res.body.token);
    expect(decoded.src).toBe("app");
    expect(decoded.user).toEqual(res.body.user);
  });

  it("/billing-admin-sec → src:billing, same response shape", async () => {
    await seedTenant("C001");
    const res = await api().post("/billing-admin-sec").send({ user_name: "rep1", user_password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(["token", "user"]);
    expect(Object.keys(res.body.user)).toEqual(["role", "comp_code", "user_id", "user_name", "user_type"]);
    expect(jwt.decode(res.body.token).src).toBe("billing");
  });

  it("/login admin → src:admin, user {role,admin_id,username}", async () => {
    await seedAdmin({ username: "boss" });
    const res = await api().post("/login").send({ user_name: "boss", user_password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(["token", "user"]);
    expect(Object.keys(res.body.user)).toEqual(["role", "admin_id", "username"]);
    expect(res.body.user.role).toBe("admin");
    expect(jwt.decode(res.body.token).src).toBe("admin");
  });

  it("issued app token works on an app route", async () => {
    await seedTenant("C001");
    const login = await api().post("/login").send({ user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE });
    const res = await api().get("/allcust").set("Authorization", `Bearer ${login.body.token}`).set("x-mac-address", DEVICE);
    expect(res.status).toBe(200);
  });
});

describe("login input hardening", () => {
  for (const path of ["/login", "/billing-admin-sec"]) {
    describe(path, () => {
      it("operator object as user_name → 400 (no NoSQL injection)", async () => {
        await seedTenant("C001");
        const res = await api().post(path).send({ user_name: { $ne: null }, user_password: TEST_PASSWORD, mac_address: DEVICE });
        expect(res.status).toBe(400);
        expect(res.body.token).toBeUndefined();
        expect(res.body.message).toBe(res.body.msg);
      });

      it("operator object as user_password → 400", async () => {
        await seedTenant("C001");
        const res = await api().post(path).send({ user_name: "rep1", user_password: { $ne: null }, mac_address: DEVICE });
        expect(res.status).toBe(400);
      });

      it("array as user_name → 400", async () => {
        await seedTenant("C001");
        const res = await api().post(path).send({ user_name: ["rep1"], user_password: TEST_PASSWORD, mac_address: DEVICE });
        expect(res.status).toBe(400);
      });

      it("unknown user and wrong password give the same 401 body (no enumeration)", async () => {
        await seedTenant("C001");
        const unknown = await api().post(path).send({ user_name: "nobody", user_password: "x", mac_address: DEVICE });
        const wrong = await api().post(path).send({ user_name: "rep1", user_password: "wrong", mac_address: DEVICE });
        expect(unknown.status).toBe(401);
        expect(wrong.status).toBe(401);
        expect(unknown.body).toEqual(wrong.body);
        expect(unknown.body.message).toBe("Invalid credentials");
      });

      it("unknown request fields are ignored", async () => {
        await seedTenant("C001");
        const res = await api().post(path).send({ user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE, extra: { a: 1 } });
        expect(res.status).toBe(200);
      });
    });
  }
});

describe("non-unique user_name across companies", () => {
  it("/login picks the company whose device is whitelisted", async () => {
    await seedTenant("C001", { user_name: "sam", device: DEVICE });
    await seedCompany("C002");
    await seedUser({ comp_code: "C002", user_id: "U9", user_name: "sam" });
    await seedDevice({ comp_code: "C002", mac_address: OTHER_DEVICE });

    const res = await api().post("/login").send({ user_name: "sam", user_password: TEST_PASSWORD, mac_address: OTHER_DEVICE });
    expect(res.status).toBe(200);
    expect(res.body.user.comp_code).toBe("C002");
    expect(res.body.user.user_id).toBe("U9");
  });

  it("/login: password is checked per row (other company's password works for that company)", async () => {
    await seedTenant("C001", { user_name: "sam" });
    await seedCompany("C002");
    await seedUser({ comp_code: "C002", user_id: "U9", user_name: "sam", password: "other-pass-456" });
    await seedDevice({ comp_code: "C002", mac_address: DEVICE });

    const res = await api().post("/login").send({ user_name: "sam", user_password: "other-pass-456", mac_address: DEVICE });
    expect(res.status).toBe(200);
    expect(res.body.user.comp_code).toBe("C002");
  });

  it("/login: same device whitelisted for both matching companies → 409", async () => {
    await seedTenant("C001", { user_name: "sam" });
    await seedCompany("C002");
    await seedUser({ comp_code: "C002", user_id: "U9", user_name: "sam" });
    await seedDevice({ comp_code: "C002", mac_address: DEVICE });

    const res = await api().post("/login").send({ user_name: "sam", user_password: TEST_PASSWORD, mac_address: DEVICE });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/more than one company/);
    expect(res.body.token).toBeUndefined();
  });

  it("/login: password OK but device not whitelisted anywhere → existing 403 shape", async () => {
    await seedTenant("C001", { user_name: "sam" });
    const res = await api().post("/login").send({ user_name: "sam", user_password: TEST_PASSWORD, mac_address: OTHER_DEVICE });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe("This device is not approved. Please ask your admin to approve this login.");
    expect(res.body.mac_address).toBe(OTHER_DEVICE);
  });

  it("/login: missing mac_address after a correct password → 400 (unchanged)", async () => {
    await seedTenant("C001");
    const res = await api().post("/login").send({ user_name: "rep1", user_password: TEST_PASSWORD });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("mac_address is required");
  });

  it("/billing-admin-sec: two companies match the password → first match, like main (no 409)", async () => {
    await seedTenant("C001", { user_name: "sam" });
    await seedCompany("C002");
    await seedUser({ comp_code: "C002", user_id: "U9", user_name: "sam" });
    const res = await api().post("/billing-admin-sec").send({ user_name: "sam", user_password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.user.comp_code).toBe("C001");
  });

  it("/billing-admin-sec: only one row matches the password → that company", async () => {
    await seedTenant("C001", { user_name: "sam" });
    await seedCompany("C002");
    await seedUser({ comp_code: "C002", user_id: "U9", user_name: "sam", password: "other-pass-456" });
    const res = await api().post("/billing-admin-sec").send({ user_name: "sam", user_password: "other-pass-456" });
    expect(res.status).toBe(200);
    expect(res.body.user.comp_code).toBe("C002");
  });
});

describe("Admin username shadowing a user", () => {
  it("admin password wrong → falls through to the user check", async () => {
    await seedAdmin({ username: "rep1", password: "admin-only-pass" });
    await seedTenant("C001");
    const res = await api().post("/login").send({ user_name: "rep1", user_password: TEST_PASSWORD, mac_address: DEVICE });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe("user");
    expect(jwt.decode(res.body.token).src).toBe("app");
  });

  it("admin password right → admin token (no mac needed)", async () => {
    await seedAdmin({ username: "rep1", password: "admin-only-pass" });
    await seedTenant("C001");
    const res = await api().post("/login").send({ user_name: "rep1", user_password: "admin-only-pass" });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe("admin");
  });

  it("neither matches → 401", async () => {
    await seedAdmin({ username: "rep1", password: "admin-only-pass" });
    await seedTenant("C001");
    const res = await api().post("/login").send({ user_name: "rep1", user_password: "nope", mac_address: DEVICE });
    expect(res.status).toBe(401);
  });
});

describe("middleware error bodies carry msg and message", () => {
  it("auth: no token", async () => {
    const res = await api().get("/allcust");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ msg: "No token, authorization denied", message: "No token, authorization denied" });
  });

  it("adminAuth: non-admin token → 403 with both keys", async () => {
    const res = await api().get("/admin/companies").set(appHeaders());
    expect(res.status).toBe(403);
    expect(res.body.msg).toBe("Access denied: Admins only");
    expect(res.body.message).toBe("Access denied: Admins only");
  });

  it("billingAuth: bad token → 401 with both keys", async () => {
    const res = await api().get("/pending-orders").set("Authorization", "Bearer not-a-jwt");
    expect(res.status).toBe(401);
    expect(res.body.msg).toBe("Token is not valid");
    expect(res.body.message).toBe("Token is not valid");
  });
});
