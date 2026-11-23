// /sync-itemmast must fail fast (503) when Redis is down, never hang.
import { describe, it, expect, afterAll } from "vitest";

process.env.REDIS_URL = "redis://127.0.0.1:1"; // nothing listens on port 1

const { enqueueItemSyncBatch, getBatchStatus, ensureRedis, QueueUnavailableError } = await import("../../queues/itemSyncQueue.js");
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
  it("repeated failed checks do not pile up 'ready'/'error' listeners", async () => {
    const conn = getProducerConnection();
    const ready = conn.listenerCount("ready");
    const error = conn.listenerCount("error");
    for (let i = 0; i < 20; i++) {
      await expect(ensureRedis(10)).rejects.toBeInstanceOf(QueueUnavailableError);
    }
    // Other code (BullMQ) may add/remove its own listeners; ours must not grow.
    expect(conn.listenerCount("ready")).toBeLessThanOrEqual(ready);
    expect(conn.listenerCount("error")).toBeLessThanOrEqual(error);
  });
});
