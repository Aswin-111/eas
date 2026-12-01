// /allcust pages over a non-unique name: every customer exactly once.
import { describe, it, expect } from "vitest";
import { useTestDb } from "../helpers/db.js";
import { api, appHeaders } from "../helpers/app.js";
import { seedTenant } from "../helpers/seed.js";
import CustMast from "../../models/CustMast.js";

useTestDb();

describe("GET /allcust paging with repeated names", () => {
  it("walks 60 customers (many sharing a name, some empty) with no repeats or gaps", async () => {
    await seedTenant("C001");
    const names = ["CASH", "cash", "", "Apollo Stores", "apollo stores"];
    await CustMast.collection.insertMany(
      Array.from({ length: 60 }, (_, i) => ({ comp_code: "C001", cust_code: String(3000 + i), cust_name: names[i % names.length] }))
    );
    const seen = [];
    for (let page = 1; page <= 20; page++) {
      const res = await api().get("/allcust").set(appHeaders()).query({ page, limit: 7 });
      expect(res.status).toBe(200);
      seen.push(...res.body.users.map((u) => u.cust_code));
      if (res.body.users.length < 7) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe(60);
  });
});
