// scripts/create-test-admin.js: local databases only, only its own admins.
import { describe, it, expect } from "vitest";
import bcrypt from "bcryptjs";
import { useTestDb } from "../helpers/db.js";
import Admin from "../../models/Admin.js";
import { createTestAdmin, isLocalMongoUri, removeTestAdmin } from "../../scripts/create-test-admin.js";

useTestDb();

describe("create-test-admin", () => {
  it("accepts only databases on this machine", () => {
    for (const ok of ["mongodb://127.0.0.1:27018/ezbiz", "mongodb://localhost/ezbiz", "mongodb://u:p@127.0.0.1:27017/x?authSource=admin", "mongodb://[::1]:27017/x"]) {
      expect(isLocalMongoUri(ok), ok).toBe(true);
    }
    for (const bad of ["mongodb://10.0.0.5:27017/ezbiz", "mongodb+srv://cluster.example.net/ezbiz", "mongodb://127.0.0.1,db.example.com/x", "", "mongodb://ezbiz.co.in/ezbiz"]) {
      expect(isLocalMongoUri(bad), bad).toBe(false);
    }
  });

  it("creates a hashed E2E admin, updates and removes only its own", async () => {
    process.env.E2E_TEST_ADMIN_PW = "admin-pass-1";
    expect(await createTestAdmin({ user: "E2EADMIN", "password-env": "E2E_TEST_ADMIN_PW" })).toEqual({ user: "E2EADMIN", created: true });
    const a = await Admin.findOne({ username: "E2EADMIN" }).lean();
    expect(a.password).not.toContain("admin-pass");
    expect(await bcrypt.compare("admin-pass-1", a.password)).toBe(true);
    expect((await createTestAdmin({ user: "E2EADMIN", password: "admin-pass-2" })).created).toBe(false);

    await Admin.create({ username: "E2EREAL", password: "x" });
    await expect(createTestAdmin({ user: "E2EREAL", password: "y" })).rejects.toThrow(/not created by this script/);
    await expect(removeTestAdmin({ user: "E2EREAL" })).rejects.toThrow(/not created by this script/);
    await expect(createTestAdmin({ user: "admin", password: "y" })).rejects.toThrow(/start with E2E/);

    expect(await removeTestAdmin({ user: "E2EADMIN" })).toEqual({ user: "E2EADMIN", removed: 1 });
    expect(await Admin.exists({ username: "E2EADMIN" })).toBeNull();
    expect(await Admin.exists({ username: "E2EREAL" })).toBeTruthy();
    delete process.env.E2E_TEST_ADMIN_PW;
  });
});
