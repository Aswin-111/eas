# Critical audit 3d: master sync, Redis outages, bad input, log noise

Branch `fix/critical-audit`. Audit only: no source files were changed. Two test files were added:

- `tests/unit/robustness.test.js`: runs the real worker processor (`workers/itemSyncWorker.js`) and the queue (`queues/itemSyncQueue.js`) against the real `ItemMast` model on in-memory MongoDB. BullMQ and Redis are replaced by an in-memory fake, so no Redis socket is opened.
- `tests/api/robustness.test.js`: supertest against `createApp()` with the queue mocked, the same pattern as `security.test.js`.

Run them with `npx vitest run tests/unit/robustness.test.js tests/api/robustness.test.js`. Current result: 64 tests, 41 pass and 23 fail. Each failing test is named after its finding (`3d-N ...`) and should pass once that fix lands.

## What is fine (verified)

- **The worker writes through the mongoose model, not the raw collection.** `ItemMast.bulkWrite` (`workers/itemSyncWorker.js:46`) casts each `$set` against the schema, so `catchall(z.any())` cannot put strings into Number fields. Values like `"80"` and `"12.50"` are stored as `80` and `12.5`. Whole and decimal numbers, negative stock (`-5`), a numeric `hsn_code` (`3004` becomes `"3004"`), an empty `hsn_code`, `item_uom: "Nos"` and missing optional fields (schema default `0` on insert) all store correctly. Strict mode drops unknown keys.
- **Production volume works.** 3,600 rows for comp 12880 become 9 chunks of 400. Every item is enqueued once, and running all 9 chunks through the worker stores 3,600 docs. The batch status is `completed` with `upserted: 3600` and no string prices.
- **Redis down at request time returns a friendly 503.** `ensureRedis` fails fast within 3 s (existing `redis-failfast.test.js`). `sendServerError` keeps the 503 and its message ("...Please try again in a few minutes."). `/sync-status` also returns 503 while Redis is down.
- **The worker resumes when Redis comes back (checked by reading the code, not by restarting Redis).**
  - The worker connection uses `maxRetriesPerRequest: null` (`config/redis.js:24`) with the ioredis default `retryStrategy`, which reconnects forever. BullMQ only stops at `end`, and that never happens with this strategy.
  - The BullMQ 5.79 worker loop swallows connection errors and retries after `runRetryDelay` (`node_modules/bullmq/dist/cjs/classes/worker.js:455`).
  - There is no `worker.on("error")` listener, but this does not crash the process: `QueueBase.emit` catches the unhandled `error` event (`queue-base.js:89`). See 3d-6 for the log noise this causes.
  - The producer connection also reconnects by itself.
- **Malformed JSON returns 400 on every POST/PUT route.** Arrays in place of objects (and the reverse), Mongo operator objects, `1e308`/`1e400`, and NaN on order routes, pulls, logins, whitelist and `/admin/allcust` all return 4xx (see the `3d-7` table in the API test).
- **The local `ezbiz-redis` container** runs with `--appendonly yes --maxmemory-policy noeviction` and a volume, so queued jobs survive a reboot there. **Production Redis must be checked for the same settings.** Without AOF/RDB a reboot loses queued chunks, and `/sync-status` then answers 404 "Batch not found or expired".

## Findings

| id | severity | summary |
|---|---|---|
| 3d-1 | Medium | `""` for numeric fields is stored as `null` (items and customers) |
| 3d-2 | High | Unparseable numbers (`"1,200.00"`, `"₹45"`) are dropped from item sync without any report; the batch says `completed` |
| 3d-3 | High | Retried or re-run chunks are double-counted: `failed_chunks` counts every attempt, status turns final while retries are pending, progress reaches 200% |
| 3d-4 | Medium | Redis dropping after `ensureRedis` returns 500, not 503, and leaves an orphan `queued` batch |
| 3d-5 | High | `/sync-custmast`: one bad value returns 500 and nothing is written (all 1,000 rows rejected) |
| 3d-6 | Low | Debug logs on request paths (`Compcode`, `Total items sync itemmast`, one warning per duplicate row), Redis error log spam |
| 3d-7 | Medium | Remaining 500s on bad input: `/order-reports` paging, `/create-customer` types, `/update-order-status` `ord_no` |
| 3d-8 | Low | Duplicate `item_code` rows are queued twice and can land in different chunks that run concurrently (last write is random; E11000 retry) |

---

### 3d-1: Empty strings for numeric fields are stored as `null` (Medium)

**Evidence:** Mongoose `castNumber("")` returns `null` (`node_modules/mongoose/lib/cast/number.js:19`). Item fields (`models/ItemMast.js:23-80`) and `CustMast.Old_bal` (`models/CustMast.js:14`) have no setter, and `$set: item` (`workers/itemSyncWorker.js:40`, `controllers/cust.controller.js:1026`) writes the `null`.

**Impact:**
- The same field holds a Number in some docs and `null` in others.
- An update with `""` overwrites an existing price or MRP with `null`.
- `/shopdetails` returns `null` to the app. The app's `_toDouble` helpers tolerate it, but `stock.dart:371` shows an empty box.
- `Old_bal` `null` is masked by `?? 0` in `/allcust`.

**Repro:** POST `/sync-itemmast` with `[{comp_code, item_code:"A4", item_price1:"", item_qty:""}]`. After the worker runs, `db.itemmasts.findOne({item_code:"A4"}).item_price1 === null`.

**Fix (minimal, model-level, covers every write path):** add a setter to every Number path in `ItemMast` and to `CustMast.Old_bal`:

```js
const emptyToZero = (v) => (v === "" || v === null ? 0 : v);
item_price1: { type: Number, default: 0, set: emptyToZero },
```

Setters run before casting on `$set` in `bulkWrite`. String fields such as `hsn_code` and `item_uom` keep their current behaviour.

**Failing tests:**
- `tests/unit/robustness.test.js` › `3d-1 empty strings for numeric fields are stored as Number, not null`
- `tests/api/robustness.test.js` › `3d-1 empty-string Old_bal is stored as a Number, not null`

---

### 3d-2: Uncastable item numbers are silently dropped (High)

**Evidence:**
- `itemMastSchema` (`controllers/cust.controller.js:53-60`) uses `catchall(z.any())`, so `"1,200.00"` reaches the queue.
- The worker calls `ItemMast.bulkWrite(bulkOps, { ordered: false })` (`workers/itemSyncWorker.js:46`). For unordered bulk writes, Mongoose removes ops that fail casting and still runs the rest. It reports them only in `result.mongoose.validationErrors` (`node_modules/mongoose/lib/model.js:3466-3551`, `throwOnValidationError` defaults to false). The worker never reads that field.
- Result: those items are never written, the chunk counts as completed, and `/sync-status` says `completed`. The billing program gets no signal that items are missing.

**Repro:** a chunk with `[{item_code:"G1", item_price1:10}, {item_code:"BAD", item_price1:"1,200.00"}, {item_code:"G2", item_price1:"₹45"}]` stores 1 of 3 rows. The batch status is `completed`, with `errors: []` and `failed_chunks: 0`.

**Fix:**
1. **Controller (primary):** in `itemMastSchema` and `custMastSchema`, declare the numeric fields with a loose number type:

   ```js
   z.union([z.number(), z.string().trim().regex(/^-?[\d,]*\.?\d*$/), z.null()]).optional()
   ```

   Transform it so that `""` and `null` become `0`, and strings become `Number(s.replace(/,/g, ""))`. Anything else fails with the existing 400 `{msg, message:"Validation failed", errors:[{field:"12.item_price1", ...}]}` shape, which the billing program already handles.
2. **Worker (defence in depth):** after `bulkWrite`, if `result.mongoose?.validationErrors?.length` is non-zero, push one entry per skipped row (`item_code` and message) into the batch `errors`. `getBatchStatus` (`queues/itemSyncQueue.js:139-140`) should then report `completed_with_errors` when `errors.length > 0`. The response shape stays the same.

**Failing test:** `tests/unit/robustness.test.js` › `3d-2 a row with an uncastable number is reported, not silently dropped`

---

### 3d-3: Retried or re-run chunks are double-counted (High)

This is the known issue, now confirmed.

**Evidence:**
- **Every failed attempt counts as a failure.** The catch block increments `failed_chunks` on every attempt (`workers/itemSyncWorker.js:78-82`) and then rethrows for a BullMQ retry (`:85`, `attempts: 3`, `queues/itemSyncQueue.js:17`). A chunk that fails once and then succeeds ends with `completed_chunks: 1, failed_chunks: 1` for `total_chunks: 1`.
- **Status and progress go wrong.** `getBatchStatus` (`queues/itemSyncQueue.js:139-153`) reports `completed_with_errors` and `progress_pct: 200`. It is already `completed_with_errors` right after the first failed attempt, while the retry is still pending, so the client stops polling with a false error.
- **A Redis blip marks a successful write as failed.** The success-path counter `MULTI` (`:52-59`) is inside the same `try`. If Redis blips after `bulkWrite` succeeded, the chunk is counted as failed. The retry or stalled-job re-run then counts it as completed as well (`completed: 1, failed: 1`). If the re-run happens after a successful `exec` (stalled job, lost lock), `completed_chunks`, `matched` and `upserted` are added twice.
- **Concurrent failures can lose error entries.** `errors` is read-modify-written (`hget` at `:69`, then `hset` at `:80`). With concurrency 3, simultaneous failures overwrite each other's entries.

**Repro:** see the tests. In the first test, `bulkWrite` rejects once and then succeeds, giving `failed_chunks: 1`, `status: completed_with_errors`, `progress_pct: 200`.

**Fix (idempotent per-chunk records, same response shape):**
- On success: `HSET key chunk:<i> '{"matched":..,"modified":..,"upserted":..}'` and `HDEL key failed:<i>`.
- On failure: record `HSET key failed:<i> '<message>'` only on the final attempt (`job.attemptsMade + 1 >= (job.opts.attempts ?? 1)`). Otherwise just rethrow.
- `getBatchStatus`: derive `completed_chunks` and `failed_chunks` by counting the `chunk:*` and `failed:*` fields, sum `matched`, `modified` and `upserted` from the `chunk:*` values, and build `errors` from the `failed:*` fields.
- Re-runs then overwrite their own field instead of incrementing counters, and the concurrent `errors` read-modify-write goes away.

**Failing tests:**
- `tests/unit/robustness.test.js` › `3d-3 a chunk that fails once then succeeds is not counted as failed (no double count)`
- `tests/unit/robustness.test.js` › `3d-3 a chunk re-run after a Redis blip (stalled job) is counted once`

---

### 3d-4: Redis dropping during enqueue returns 500 and orphans a batch (Medium)

**Evidence:**
- `enqueueItemSyncBatch` maps only the `ensureRedis()` failure to `QueueUnavailableError` (503).
- The `hset` (`queues/itemSyncQueue.js:89`), `expire` (`:104`) and `addBulk` (`:107`) that follow throw raw ioredis errors with no `status`. Examples: "Stream isn't writeable and enableOfflineQueue options is false" and "Connection is closed.". `sendServerError` turns these into **500 "Internal Server Error"**.
- The hash written at `:89` stays at `status: "queued"` for 6 h with no jobs.
- BullMQ `addBulk` is a pipeline, not a `MULTI` (`node_modules/bullmq/dist/cjs/classes/job.js:146-160`). A drop mid-pipeline can enqueue some chunks and not others. The client sees a 500 and has no batch id, so it does not know whether anything was queued.
- Re-sending is safe because the writes are idempotent `$set` upserts, but nothing tells the client to do so.

**Repro:**
- Make `addBulk` throw after `ensureRedis` passed: the error has `status === undefined`, the controller returns 500, and a `queued` batch hash remains.
- Make `hset` throw: same result.

**Fix:** in `enqueueItemSyncBatch`, wrap everything after `ensureRedis()` in a `try/catch`:

```js
catch (err) {
  console.error("item-sync enqueue failed:", err.message);
  await connection.del(key).catch(() => {});
  throw new QueueUnavailableError(
    "Item sync could not be queued (connection lost). Nothing needs to be undone - please sync again."
  );
}
```

The billing program gets the same 503 `{msg, message}` shape it already receives when Redis is down. Optionally, in `sendServerError`, log only `err.message` for 503s instead of the full stack.

**Failing tests:**
- `tests/unit/robustness.test.js` › `3d-4 addBulk failing after the batch hash was written -> 503 'sync again', batch not left 'queued'`
- `tests/unit/robustness.test.js` › `3d-4 hset failing (Redis gone between ping and write) -> 503, not 500`

---

### 3d-5: `/sync-custmast` returns 500 for one bad value and writes nothing (High)

**Evidence:**
- `custMastSchema` (`controllers/cust.controller.js:63-69`) uses `catchall(z.any())`.
- `CustMast.bulkWrite(bulkOps)` (`:1030`) runs in ordered mode (the default), so a single CastError rejects the whole call before anything is written.
- The catch (`:1041`) sends **500 "Internal Server Error"**.
- **Repro:** 1,000 customers where row 900 has `Old_bal: "1,200.00"` returns 500 with 0 docs written.
- The same 500 happens for an object in a string field (`cust_area: {a:1}`) and for an `_id` key in a row (`Cast to ObjectId failed`).
- The billing program cannot tell which row is bad.

**Fix:**
1. Use the same loose number type as in 3d-2 for `Old_bal` in `custMastSchema`.
2. Declare the text fields `cust_name`, `cust_address`, `cust_phone`, `cust_area`, `cust_type` and `cust_gst` as `z.union([z.string(), z.number()]).transform(String).optional()`.
3. Strip `_id`, `createdAt` and `updatedAt` from each row before `$set` (or reject them).
4. As a fallback in the catch: when `error.name` is `CastError`, `ValidationError` or `StrictModeError`, answer `sendError(res, 400, "Validation Failed", { errors: [{ field: error.path, message: error.message }] })`. This is the existing 400 shape.
5. Apply the same `_id` stripping to items (`syncItemMast`). There, an `_id` key would make every attempt of the chunk fail.

**Failing tests:**
- `tests/api/robustness.test.js` › `3d-5 an uncastable Old_bal ('1,200.00') answers 400, not 500`
- `tests/api/robustness.test.js` › `3d-5 an object where a string belongs (cust_area: {}) answers 400, not 500`
- `tests/api/robustness.test.js` › `3d-7 ... sync-custmast _id in row`

---

### 3d-6: Noisy logs on request paths (Low)

These are all the `console.*` calls on request, worker and connection paths. The `remove` and `debug-only` rows are the ones to change.

| file:line | call | per | action |
|---|---|---|---|
| `controllers/cust.controller.js:1447` | `console.log("Compcode : ", token, body)` | every `/delete-all-custmast` | **remove** |
| `controllers/cust.controller.js:1448` | `console.log("Compcode check: ", ...)` | every `/delete-all-custmast` | **remove** |
| `controllers/cust.controller.js:910` | `console.log("Total items sync itemmast:", n)` | every `/sync-itemmast` | **remove or debug-only** (`if (process.env.DEBUG_SYNC)`) |
| `controllers/cust.controller.js:925` | `console.warn("Duplicate item_code ...")` | **every duplicate row**, in a loop (thousands of lines per sync possible) | **replace** with one summary line after the loop (`N duplicate item_codes`); see 3d-8 |
| `controllers/cust.controller.js:937` | `console.warn("N invalid items skipped")` | per sync, one line | keep |
| `config/redis.js:12` | `Redis connected (name)` | per (re)connect | keep |
| `config/redis.js:13` | `Redis connection error (name)` | **every reconnect attempt (every ≤2 s) for each connection** while Redis is down | **log once per outage** (log the first error, then "recovered" on `ready`) |
| `queues/itemSyncQueue.js:29` | `item-sync queue error:` | same errors again, from BullMQ | debug-only or drop (duplicates `redis.js:13`) |
| `workers/itemSyncWorker.js` (no `worker.on("error")`) | BullMQ falls back to `console.error(err)` with full stack (`queue-base.js:95`) | every worker connection error | **add** `worker.on("error", e => console.error("item-sync worker:", e.message))` |
| `workers/itemSyncWorker.js:95` | `Chunk job N completed` | per chunk (9 per 3,600-item sync) | keep, or debug-only |
| `workers/itemSyncWorker.js:63,99` | chunk failed / failed permanently | per failure | keep (with 3d-3, log non-final attempts as a warning) |
| `middleware/respond.js:19` | `${context} error:` with full error | every 4xx/5xx through `sendServerError` | keep; for `status === 503` log `err.message` only (one stack per VB6 retry during an outage) |
| `middleware/billingGuard.js:82` | `[billing-guard] ...` | each mismatched request in log mode | keep (intentional audit trail) |
| `controllers/auth.controller.js:164` | ambiguous login warning | rare | keep |
| `createApp.js:50`, `cust.controller.js:30,187,315,582,716,822,839,1130,1200,1469,1502,1535,1652,1946`, `services/orderService.js:193,282,283` | error logs on 500 paths | on error | keep |

**Failing tests:**
- `tests/api/robustness.test.js` › `3d-6 'Total items sync itemmast' debug line is not logged on every sync`
- `tests/api/robustness.test.js` › `3d-6 debug logs on request paths > /delete-all-custmast does not console.log the comp codes`

Another engineer has an untracked `tests/api/quiet-logs.test.js` that may overlap with this finding.

---

### 3d-7: Remaining 500s on bad input (Medium)

These cases were found by the `3d-7 no 5xx on bad input across routes` table. 45 cases in total; the rest pass.

| route | input | today | cause |
|---|---|---|---|
| `GET /order-reports` | `page=abc`, `limit=abc` | 500 `$skip: nan` | `controllers/cust.controller.js:384-386`: `Math.max(NaN, 1)` is `NaN`, passed to aggregate `$skip` |
| `GET /order-reports` | `page=1e300` | 500 `Cannot represent as a 64-bit integer` | same |
| `POST /create-customer` | `Old_bal:"abc"`, `cust_name:{...}`, `cust_name:[..]`, `cust_phone:{..}` | 500 `CustMast validation failed` | `:328-359`: body fields go straight into `CustMast.create`; `ValidationError` is not mapped |
| `POST /update-order-status` | `ord_no:"abc"`, `{"$gt":0}`, `[1,2]` | 500 `Cast to Number failed for value "NaN"` | `:1160`: `Number(ord_no)` is NaN, and `findOneAndUpdate` throws a CastError |

**Fixes:**
- **Paging:** add one helper and use it at `:198-199, 267-268, 384-385, 1546-1547`:

  ```js
  const intParam = (v, def, max) => {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : def;
  };
  ```

  Use a `max` of 100000 for `page` and the current defaults for `limit`. This also fixes the 200 responses that currently carry `page: null` / `limit: null` / `totalPages: null` for `/allcust`, `/shopdetails` and `/admin/allcust` (Low; the app sees `null`).
- **`/update-order-status`:**

  ```js
  const ordNo = Number(ord_no);
  if (!Number.isSafeInteger(ordNo) || ordNo <= 0) return sendErr(res, 400, "ord_no must be a positive whole number");
  ```

  This uses the same `{msg, message}` error shape the billing program already gets.
- **`/create-customer`:** coerce the text fields with `typeof v === "string" || typeof v === "number" ? String(v) : undefined`, and validate `Old_bal` with `toNum` plus an explicit 400 when it is present and not numeric. In the catch, map `error.name === "ValidationError" || "CastError"` to 400.
- **Low, not tested:** `/pull-ordermast` and `/pull-ordertrxfile` `limit=0` (`:1213`, `:1319`) means "no limit" in MongoDB and bypasses the 5000/10000 cap. `limit=abc` (NaN) behaviour is unverified. Clamp with the same `intParam`.

**Failing tests:** `tests/api/robustness.test.js` › `3d-7 no 5xx on bad input across routes > order-reports page=abc | order-reports page=1e300 | order-reports limit=abc | create-customer Old_bal=abc | create-customer cust_name={} | create-customer cust_name=[] | create-customer cust_phone={} | update-order-status ord_no=abc | update-order-status ord_no={$gt} | update-order-status ord_no=[1,2]` (plus `sync-custmast _id in row`, which is 3d-5).

---

### 3d-8: Duplicate `item_code` rows are queued twice (Low)

**Evidence:** `syncItemMast` detects duplicates (`controllers/cust.controller.js:920-933`), logs one warning per row, and still pushes **both** rows. When the two rows fall in different 400-row chunks, the worker (concurrency 3) can upsert the same key at the same time. The result is a random last write, or an E11000 on the unique index. That fails the whole chunk and triggers the 3d-3 double count.

**Repro:** `D1` at row 0 and row 452 are both queued, and land in chunks 0 and 1.

**Fix:** keep only the last occurrence:

```js
const byKey = new Map();
... byKey.set(key, { ...item, comp_code, item_code });
normalizedItems = [...byKey.values()];
```

Log one summary line. `details.queued` keeps its meaning (rows actually queued).

**Failing test:** `tests/api/robustness.test.js` › `3d-8 duplicate item_code rows are queued once (last row wins), not raced across chunks`

## Notes (no change proposed)

- `item_code` has all whitespace removed (`:920`), so `"AB 1"` and `"AB1"` become the same item. This is existing behaviour; orders read the stored, stripped code.
- `comp_code` and `item_code`/`cust_code` sent as numbers get a 400 from zod. The current VB6 contract sends strings (`vb6-contract.test.js`).
- If `/sync-status` is polled more than 6 h after enqueue while the worker was down, the worker's `hincrby` recreates the batch key without a TTL. With 3d-3 applied, add `EXPIRE` after each write.
