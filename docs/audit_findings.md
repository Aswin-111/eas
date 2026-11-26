# Audit findings: status after `fix/edit-amount-audit`

This starts from `order_app_audit.md` §13: every item was re-checked against the code, and new findings from this round were added. `CC` = `backend/controllers/cust.controller.js`. "Test" names the test that failed before the fix and passes after it.

Scope note: the Phase 3 plan asked for four separate audit subagents. To stay within the time budget, the checks were done instead by:
- the security subagent, for the backend security items;
- the main agent, for money and data integrity;
- the test and perf subagent, for performance;
- the app subagents, for the two apps.

The independent re-audit by a fresh subagent was **not run** (see `fix_report.md` §4).

## Backend: security

| # | Finding (evidence before the fix) | Sev | Status | Fix / test |
|---|---|---|---|---|
| S1 | JWT secret fell back to a hard-coded literal. `process.env.JWT_SECRET \|\| "<literal>"` appeared at 6 sites (AC:33/83/130, adminAuth.js:30, auth.js:33, billingAuth.js:26), and `JWT_SECRET` was missing from `.env` | Critical | **Fixed** | `config/jwt.js` + `middleware/token.js` (HS256 only). `app.js` exits without the secret. `tests/api/auth.test.js` ("old fallback secret → 401") |
| S2 | `billingAuth` had no role check (billingAuth.js:31-36) | Critical | **Mitigated** (log), fixable (enforce) | `src` claim + `middleware/billingGuard.js`. `BILLING_GUARD=enforce` → 403. `tests/api/billing-guard.test.js` (13 scenarios × 2 modes) |
| S3 | Cross-tenant deletes: CC:1053 `const compCode = req.body.comp_code` | Critical | **Fixed** | Body must equal the token's comp_code, always. Billing-guard tests |
| S4 | Cross-tenant pulls and sync writes: CC:1490 `req.query.comp_code \|\| req.comp_code`; CC:1194, CC:1314 | Critical | **Mitigated** (log), fixed under enforce | billingGuard covers query, body, array elements, `items[]` |
| S5 | Plaintext passwords tracked in git (`scripts/ezbiz.usermasts.json`, `hash.js`) | Critical | **Partly fixed** | `git rm --cached` + `.gitignore`. **History still contains them**, so rotate those passwords (manual step) |
| S6 | `/billing-admin-sec` bypasses the device whitelist (AC:98-131) | High | **Mitigated** (log), blocked under enforce | `src:billing` tokens on app routes are flagged/blocked |
| S7 | NoSQL operator injection and user enumeration at login (AC:16, 41, 108) | Medium | **Fixed** | Credentials must be strings; same 401 for both failures. Auth tests |
| S8 | Ambiguous login by non-unique `user_name`; Admin shadowing | Medium | **Fixed** | Password checked against every match, then filtered by whitelisted device; 409 if still ambiguous. Auth tests |
| S9 | Unescaped regex (CC:157, CC:1975) | Medium | **Fixed** | `escapeRegex` + 100-char cap. `tests/api/security.test.js` |
| S10 | Error/stack leaks (CC:1256 `stack: error.stack`; `error.message` everywhere) | Medium | **Fixed** | No stack anywhere. In production 500s are generic (`sendServerError`, `devError`). Security tests |
| S11 | No brute-force protection | Medium | **Fixed** (login only, as specified) | `middleware/loginLimiter.js`: 30 failures / 15 min, IP + username |
| S12 | 40 MB body on every route (app.js:17) | Medium | **Fixed** | 2 MB, except 40 MB on `/sync-*` (`createApp.js`) |
| S13 | `escapeHtml` didn't escape `'` (CC:2075-2080) | Low | **Fixed** | `security-helpers.test.js` |
| S14 | `/sync-status` had no tenant check (CC:1264) | Low | **Fixed** | Batch comp_codes checked |
| S15 | Puppeteer `--no-sandbox` (CC:2282) | Low | **Open** | Needed by the current VPS Chrome setup (see the code comment). Input is HTML-escaped |
| S16 | CORS `origin: "*"` (app.js:11) | Low | **Open (by design)** | Bearer tokens, no cookies. Restricting origins could break the apps and VB6 |
| S17 | `/sync-usermast` (adminAuth) has no comp_code guard | Low | Open | Admin tokens carry no comp_code. Admin-only route |

## Backend: money and data integrity

| # | Finding | Sev | Status | Fix / test |
|---|---|---|---|---|
| M1 | **Edit-amount bug:** update re-rounded with `round2` (CC:24-27, :1696) vs the cart's `toStringAsFixed`; saving unchanged added ₹0.01 per half-paisa line | High | **Fixed** | `utils/money.js` used by create and update. `tests/api/edit-amount.test.js` (a)(b) |
| M2 | Create trusted client `subtotal` (CC:962-965, :1007) | High | **Fixed** | Server recomputes; validation gives 400. `tests/unit/money.test.js`, edit-amount tests |
| M3 | Update charged cess; create never did (CC:1695) | High (latent) | **Fixed** (cess not charged) | Edit-amount "cess" test. Charging cess **needs owner approval** |
| M4 | `free`/`offer`/`netrate`/`item_uom`/`hsn_code` dropped (no fields in OrdTrxfile) | High | **Fixed** | New optional fields; an old-app PUT keeps the stored free qty. Edit-amount tests |
| M5 | Detail summary summed tax/discount percentages (CC:807-808) | Medium | **Fixed** | Rupee amounts + `taxable`. Edit-amount (d) |
| M6 | Edit could flip `status_flag`; billed orders editable/deletable (CC:1736, :1801) | High | **Fixed** | 409 + `status_flag` ignored. Billed tests |
| M7 | `/update-order-status` accepted any string (CC:1461) | Medium | **Fixed** | N/Y only. Lifecycle test |
| M8 | `ord_no` race → 500 (CC:956-960) | High | **Fixed** | Atomic counter + retry. `tests/api/orders-concurrency.test.js` |
| M9 | No atomicity on create (CC:1012-1013) or update (CC:1744-1747) | High | **Fixed** | Compensation + edit lock. Concurrency tests |
| M10 | Duplicate orders on retry | High | **Fixed** (server) | `client_order_id` idempotency. Concurrency tests; app side in the ezbiz report |
| M11 | Report subtotals were float `$sum`s (CC:675) | Low | **Fixed** | Rounded to paise |
| M12 | Zod 4 `error.errors` (CC:29) | Medium | **Fixed** | `.issues` supported. Security tests |
| M13 | Worker double-counts retried chunks (`workers/itemSyncWorker.js:78,84`) | Low | **Open** | Not changed in this round |
| M14 | `CompMast.price_inc` / `gst_type` ignored by order maths | — | **Needs owner approval** | Would change customer bills |
| M15 | **New:** the order cart (`ezbiz/lib/pages/userdetail.dart:455-456`) removes tax a second time when an item already in the cart is re-opened | High | **Needs owner approval** | Changes bills at creation. Example carts in `fix_report.md` §3 |

## Backend: performance and reliability

| # | Finding | Sev | Status |
|---|---|---|---|
| P1 | Chromium per order | — | **Not an issue**: a shared browser was already in place (CC `getBrowser`), with PDFKit fallback |
| P2 | Missing indexes for reports, pulls and pending orders | Medium | **Fixed** (`models/OrdMast.js`, `models/OrdTrxfile.js`). See perf results in `fix_report.md` §5 |
| P3 | `/sync-itemmast` hung with Redis down (`config/redis.js:8-10`) | Medium | **Fixed**: lazy producer connection, `enableOfflineQueue:false` → 503. `tests/unit/redis-failfast.test.js` |
| P4 | `config/db.js` calls `process.exit(1)` on the first connect failure | Low | **Open**: unchanged (pm2 restarts it) |

## Apps

| # | Finding | Sev | Status |
|---|---|---|---|
| A1 | Edit screen priced catalogue items ex-tax and ignored `item_price2` (`edit_order_page.dart:335-337`) | High | **Fixed**: `lib/helper/cart_formulas.dart`. `test/edit_amount_test.dart` |
| A2 | No 401 handling on POST/PUT/DELETE `/orders` and `/create-customer`; no timeouts; double-tap; cart lost; "wrong password" for network errors; startup guard on `comp_code`; null crashes; release logging; token stored twice; cleartext in release; dead test screens | High–Low | See the ezbiz section of `fix_report.md` (done by the app subagent) |
| A3 | whitelist_admin ignored 401, read only `message`, had cleartext in release, had no VCS | Medium | **Fixed** (commit `370dbd2` in whitelist_admin) |
| A4 | Debug-key release signing, `com.example.*` ids | High | **Open (report only)**: changing them forces reinstall and re-whitelisting |
