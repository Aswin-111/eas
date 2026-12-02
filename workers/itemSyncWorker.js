// workers/itemSyncWorker.js
//
// Run this as its own process, separate from the Express app:
//   node workers/itemSyncWorker.js
// or under pm2:
//   pm2 start workers/itemSyncWorker.js --name item-sync-worker
//
import { Worker } from "bullmq";
import mongoose from "mongoose";
import dotenv from "dotenv";

import { getWorkerConnection } from "../config/redis.js";
const connection = getWorkerConnection();
import connectDB from "../config/db.js";
import ItemMast from "../models/ItemMast.js";
import { ITEM_SYNC_QUEUE, batchKey } from "../queues/itemSyncQueue.js";
import { numericPaths, cleanNumericFields } from "../utils/numbers.js";

const ITEM_NUMERIC = numericPaths(ItemMast);

dotenv.config();

// This worker needs its own Mongo connection since it runs as a separate process.
await connectDB();

const CONCURRENCY = Number(process.env.ITEM_SYNC_CONCURRENCY || 3);

// One error entry per chunk (a re-run replaces it); `failed` also counts the
// chunk as failed and marks it done so a later re-run doesn't count it again.
async function chunkErrorsJson(key, chunk_index, { message, item_count }) {
  const errors = JSON.parse((await connection.hget(key, "errors")) || "[]").filter(
    (e) => e.chunk_index !== chunk_index
  );
  errors.push({ chunk_index, message, item_count, at: Date.now() });
  return JSON.stringify(errors);
}

async function recordChunkError(key, chunk_index, { message, item_count }, failed = false) {
  const errorsJson = await chunkErrorsJson(key, chunk_index, { message, item_count });
  const multi = connection.multi();
  if (failed) {
    multi.hincrby(key, "failed_chunks", 1);
    multi.hset(key, `chunk_done:${chunk_index}`, 1);
  }
  multi.hset(key, "errors", errorsJson);
  multi.hset(key, "updated_at", Date.now());
  await multi.exec();
}

const worker = new Worker(
  ITEM_SYNC_QUEUE,
  async (job) => {
    const { batch_id, chunk_index, items } = job.data;
    const key = batchKey(batch_id);

    if (!Array.isArray(items) || items.length === 0) {
      await connection.hincrby(key, "completed_chunks", 1);
      await connection.hset(key, "updated_at", Date.now());
      return { chunk_index, skipped: true };
    }

    const syncedAt = new Date();
    const bulkOps = items.map((raw) => cleanNumericFields(raw, ITEM_NUMERIC)).map((item) => ({
      updateOne: {
        filter: { comp_code: item.comp_code, item_code: item.item_code },
        update: { $set: { ...item, last_synced_at: syncedAt } },
        upsert: true,
      },
    }));

    // A chunk is counted once, however often BullMQ runs it (retry after a
    // failure, or stalled-job recovery after a Redis blip).
    const doneField = `chunk_done:${chunk_index}`;
    if (await connection.hget(key, doneField)) return { chunk_index, duplicate: true };

    try {
      const result = await ItemMast.bulkWrite(bulkOps, { ordered: false });

      const matched = result.matchedCount ?? 0;
      const modified = result.modifiedCount ?? 0;
      const upserted = result.upsertedCount ?? 0;
      // Rows mongoose could not cast (e.g. item_price1 "1,200.00") are skipped
      // without throwing; report them instead of a silent "completed".
      const skipped = (result.mongoose?.validationErrors || []).length;

      // The skipped-rows error goes in the same MULTI as the completion, so a
      // status poll never sees "completed" before the error is recorded.
      const errorsJson = skipped > 0
        ? await chunkErrorsJson(key, chunk_index, {
            message: `${skipped} row(s) skipped: a number field could not be read`,
            item_count: skipped,
          })
        : null;
      const multi = connection.multi();
      multi.hincrby(key, "matched", matched);
      multi.hincrby(key, "modified", modified);
      multi.hincrby(key, "upserted", upserted);
      multi.hincrby(key, "completed_chunks", 1);
      multi.hset(key, doneField, 1);
      multi.hset(key, "status", "processing");
      if (errorsJson) multi.hset(key, "errors", errorsJson);
      multi.hset(key, "updated_at", Date.now());
      await multi.exec();

      return { chunk_index, matched, modified, upserted, skipped };
    } catch (err) {
      console.error(
        `item-sync chunk ${chunk_index} (batch ${batch_id}) failed:`,
        err.message
      );

      // Count the chunk as failed only when BullMQ will not retry it again.
      const attempts = Number(job.opts?.attempts || 1);
      const finalAttempt = Number(job.attemptsMade || 0) + 1 >= attempts;
      if (finalAttempt) {
        await recordChunkError(key, chunk_index, { message: err.message, item_count: items.length }, true).catch(
          () => {}
        );
      }

      // Re-throw so BullMQ applies its retry/backoff policy for this chunk.
      throw err;
    }
  },
  {
    connection,
    concurrency: CONCURRENCY,
  }
);

worker.on("completed", (job) => {
  console.log(`Chunk job ${job.id} completed (batch ${job.data.batch_id})`);
});

// Without an "error" listener BullMQ prints a full stack on every Redis hiccup.
worker.on("error", (err) => {
  console.error("item-sync worker error:", err.message);
});

worker.on("failed", (job, err) => {
  console.error(
    `Chunk job ${job?.id} failed permanently (batch ${job?.data?.batch_id}):`,
    err.message
  );
});

process.on("SIGTERM", async () => {
  console.log("item-sync worker shutting down...");
  await worker.close();
  await mongoose.disconnect();
  process.exit(0);
});

console.log(`item-sync worker started with concurrency ${CONCURRENCY}`);