# Testing ezbiz-order-app (Windows)

No test talks to production or real data:
- **backend:** an in-memory MongoDB (`mongodb-memory-server`), a stubbed PDF renderer, and a mocked or unreachable Redis. `tests/setup.js` fails any attempt to reach `ezbiz.co.in`.
- **Flutter apps:** `MockClient` and mock SharedPreferences. Creating a real `HttpClient` throws.

Run all commands in **PowerShell** or **Git Bash** from the project root (the folder that holds `backend/` and `ezbiz/`).

## Backend (`backend/`)

| What | Command | Covers |
|---|---|---|
| Unit + API | `cd backend; npm test` | Money vectors and property tests (`tests/unit/money.test.js`); validation; auth/JWT/`src`; `BILLING_GUARD` matrix; login limiter; regex escaping; error body shape; order create/edit/delete, the edit-amount bug (`tests/api/edit-amount.test.js`), billed lock, idempotency, concurrency, IDOR, VB6 contract key sets, pull paging; read-only totals checker; Redis fail-fast |
| One file | `npx vitest run tests/api/edit-amount.test.js` | |
| Performance | `npm run test:perf` | Seeds 3 companies × 10k items / 3k customers / 20k orders; asserts index use via `explain()` (no COLLSCAN) and p95 latency budgets; prints actual timings |
| Coverage | `npm run test:coverage` | v8 coverage of `utils/`, `middleware/`, `controllers/`, `queues/` |
| Fixed property-test seed | `$env:FC_SEED=12345; npm test` (PowerShell) or `FC_SEED=12345 npm test` (bash) | Re-runs a failing fast-check case |
| Mutation (optional) | `npx stryker run` (not installed by default) | `utils/money.js` only |

The first run downloads a MongoDB binary for `mongodb-memory-server` (one time, about 600 MB, cached under `%USERPROFILE%\.cache`).

## Read-only data checks against production

Both scripts only read. Each is tested to leave every collection byte-identical (`tests/unit/check-scripts.test.js`, `tests/unit/check-order-totals.test.js`). Use a **read-only connection** anyway.

1. Create a read-only Mongo user once, as a DB admin in `mongosh`:
   `db.getSiblingDB("ezbiz").createUser({ user: "ezbiz_ro", pwd: passwordPrompt(), roles: [{ role: "read", db: "ezbiz" }] })`
2. On the server, from `backend/`, point `MONGO_URI` at that user for this shell only. Never paste the password into a file that gets committed.
   - PowerShell: `$env:MONGO_URI = "mongodb://ezbiz_ro:<password>@127.0.0.1:27017/ezbiz?authSource=ezbiz"`
   - bash: `MONGO_URI='mongodb://ezbiz_ro:<password>@127.0.0.1:27017/ezbiz?authSource=ezbiz'`
3. Run:
   - `node scripts/check-tax-settings.js` (or `--days 30`). It prints one line saying how the money formula treats prices, then a table per company: `price_inc`, `gst_type`, item count, cess items and up to 5 example codes, recent orders containing cess items, and whether the formula matches `price_inc`.
   - `node scripts/check-order-totals.js [--comp C001] [--csv > totals.csv]`. It lists:
     1. orders whose stored totals don't match their lines recomputed with `utils/money.js`;
     2. **"POSSIBLE re-open discounts"**: lines whose stored rate ≈ item price ÷ (1 + tax%)², which is what the old cart bug produced, with the estimated shortfall. These are only "possible", because item prices may have changed since the order.

The scripts connect with `readPreference: secondaryPreferred` and `autoIndex: false`, so they never build indexes.

## Flutter apps

| App | Command | Covers |
|---|---|---|
| ezbiz | `cd ezbiz; flutter test` | `money.dart` on the shared vectors + 1,000 seeded random carts; cart vs edit-screen pricing (`test/edit_amount_test.dart`); page-size maths; ApiClient / screens (see `test/`) |
| ezbiz lint | `cd ezbiz; flutter analyze` | Baseline before this work: 118 issues (108 info, 10 warnings). Must not grow |
| whitelist_admin | `cd whitelist_admin; flutter test` | ApiService (login, `msg`/`message`, 401 → logout, timeouts), companies, device add/delete, StartupGate |
| whitelist_admin lint | `cd whitelist_admin; flutter analyze` | Baseline 0 issues |

## E2E smoke (optional, local only)

Not automated in this round (see `fix_report.md` §5). To run by hand against a local backend:
1. `cd backend; docker compose up -d`, then start the API with `MONGO_URI=mongodb://127.0.0.1:27018/ezbiz_e2e`.
2. Start the emulator (`start emulator.txt`).
3. `cd ezbiz; flutter run --dart-define=API_BASE_URL=http://10.0.2.2:8080` (debug builds allow cleartext).
4. Drop the `ezbiz_e2e` database afterwards.

## Adding a money test vector

The two money ports must stay identical: `backend/utils/money.js` and `ezbiz/lib/helper/money.dart`.
1. Add the case to the `cases` array in `backend/tests/fixtures/generate-money-vectors.mjs`. Each line is `L(rate, tax, disc, qty, cess, free)`. Expected values come from the original app cart expression, which is the billing reference.
2. `cd backend; node tests/fixtures/generate-money-vectors.mjs`
3. Copy `backend/tests/fixtures/money-vectors.json` to `ezbiz/test/fixtures/money-vectors.json`.
4. Compute the SHA-256 with LF line endings: `node -e "const c=require('fs').readFileSync('tests/fixtures/money-vectors.json','utf8').replace(/\r\n/g,'\n');console.log(require('crypto').createHash('sha256').update(c).digest('hex'))"`.
5. Paste it into `VECTORS_SHA256` in `backend/tests/unit/money.test.js` **and** `vectorsSha256` in `ezbiz/test/money_test.dart`.
6. Run both suites. A copy that drifts fails the SHA test in that suite.

## Rules for new tests
- Flaky counts as failing. No retries, fixed sleeps, `.skip`, or weakened assertions.
- No test-only branches in production code. Inject dependencies instead: `setBillRenderer`, `createLoginLimiter({ now })`, `ApiService({client})`, `ApiClient(client)`.
- A test that exposes a money change must document it, not change the create formula. See the money rule in `fix_report.md`.
