// Hot request paths must not print per-request debug lines.
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../../queues/itemSyncQueue.js", () => ({
  enqueueItemSyncBatch: vi.fn(async (items) => ({ batch_id: "b1", total_chunks: 1, total_items: items.length })),
  getBatchStatus: vi.fn(async () => null),
}));

import { useTestDb } from "../helpers/db.js";
import { api } from "../helpers/app.js";
import { billingToken } from "../helpers/tokens.js";
import { seedTenant } from "../helpers/seed.js";

useTestDb();
const billing = () => ({ Authorization: `Bearer ${billingToken()}` });

describe("no debug console.log on sync and delete paths", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sync-itemmast and delete-all-custmast print nothing on success", async () => {
    await seedTenant("C001");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const sync = await api().post("/sync-itemmast").set(billing()).send([{ comp_code: "C001", item_code: "1", item_name: "A" }]);
    expect(sync.status).toBe(202);
    const del = await api().post("/delete-all-custmast").set(billing()).send({ comp_code: "C001" });
    expect(del.status).toBe(200);
    expect(log.mock.calls.map((c) => c.join(" "))).toEqual([]);
  });
});
