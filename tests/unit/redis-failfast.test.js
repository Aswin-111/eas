// /sync-itemmast must fail fast (503) when Redis is down, never hang.
import { describe, it, expect, afterAll } from "vitest";

process.env.REDIS_URL = "redis://127.0.0.1:1"; // nothing listens on port 1

const { enqueueItemSyncBatch, getBatchStatus, QueueUnavailableError } = await import("../../queues/itemSyncQueue.js");
const { getProducerConnection } = await import("../../config/redis.js");

afterAll(() => getProducerConnection().disconnect());

describe("item sync queue with Redis down", () => {
  it("enqueue rejects quickly with a 503 QueueUnavailableError", async () => {
    const started = Date.now();
    const err = await enqueueItemSyncBatch([{ comp_code: "C001", item_code: "I1" }]).catch((e) => e);
    expect(err).toBeInstanceOf(QueueUnavailableError);
    expect(err.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it("status lookup also fails fast", async () => {
    await expect(getBatchStatus("x")).rejects.toBeInstanceOf(QueueUnavailableError);
  });
});
