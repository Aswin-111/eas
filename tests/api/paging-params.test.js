// Bad paging input never reaches Mongo as NaN (re-check of 3d-7).
import { describe, it, expect } from "vitest";
import { useTestDb } from "../helpers/db.js";
import { api, appHeaders } from "../helpers/app.js";
import { adminToken } from "../helpers/tokens.js";
import { seedTenant } from "../helpers/seed.js";

useTestDb();

describe("paging params on /allcust, /shopdetails, /admin/allcust", () => {
  for (const [page, limit] of [["abc", "abc"], ["1e300", "1e300"], ["-5", "0"]]) {
    it(`page=${page} limit=${limit} → 200 with sane paging`, async () => {
      await seedTenant("C001");
      const a = await api().get("/allcust").set(appHeaders()).query({ page, limit });
      expect(a.status).toBe(200);
      expect(Number.isFinite(a.body.page) && Number.isFinite(a.body.limit)).toBe(true);
      const s = await api().post("/shopdetails").set(appHeaders()).send({ page, limit });
      expect(s.status).toBe(200);
      expect(Number.isFinite(s.body.page) && Number.isFinite(s.body.limit)).toBe(true);
      const ad = await api().get("/admin/allcust").set({ Authorization: `Bearer ${adminToken()}` }).query({ page, limit });
      expect(ad.status).toBe(200);
      expect(Number.isFinite(ad.body.page)).toBe(true);
    });
  }
});
