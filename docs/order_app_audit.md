# ezbiz-order-app — Audit (read-only, 2026-11-23)

Single source of truth for future work. All paths are relative to the project root (the folder that holds `backend/`, `ezbiz/` and `whitelist_admin/`); these docs live in `backend/docs/`. `CC` = `backend/controllers/cust.controller.js`, `AC` = `backend/controllers/auth.controller.js`, `DW` = `backend/controllers/deviceWhitelist.controller.js`. Anything not confirmed in code is marked UNVERIFIED or UNKNOWN. No secret values appear in this file.

---

## 0000. Release state (2026-12-02)

- **On `main`:** all work is merged in backend, ezbiz (1.2.0+3) and whitelist_admin (1.1.0+2). The status of every finding is in `fix_report.md` → "Final status before the release".
- **Billing mode Stages 2–3 (app):** `lib/billing/` (company, bill submitter, payment sheet, `BillDocument`, PDF) and `lib/printing/` (ESC/POS, text layout, image raster, Bluetooth Classic and TCP 9100 transports, test prints).
- **Backend additions:**
  - `config/listen.js` (`HOST`);
  - `scripts/create-test-company.js`, `scripts/ensure-indexes.js`, `scripts/restore-prod-dump.ps1`;
  - Redis service in `docker-compose.yml` (127.0.0.1:6386, local only).
- **Release:** `RELEASE.md`. Local end-to-end test: `LOCAL_E2E.md`. Node ≥ 22.12.0.

## 000. Billing mode, Stage 1: server (branch `feat/billing-mode`, 2026-12-02)

Spec: `billing_mode_spec.md`. Billing-software contract: `BILLING_INTEGRATION.md` §7. Nothing below changes an existing response, except that the app `/login` gains `company`.

- **Models:**
  - `CompMast` gains `modules`, `bill_format`, `bill_fy_separator`, `bill_start_no`, `bill_restart_each_fy`, bank/UPI fields and `settings_updated_at`, plus a unique index on `comp_code`.
  - New `BillTrxMast` (`billtrxmast`) and `BillTrxFile` (`billtrxfile`).
  - Bill counters live in `Counter` as `bill:<comp>:<YY-YY>`.
  - `CustMast` and `ItemMast` gain `last_synced_at`, set by `/sync-custmast` and the item-sync worker.
- **Modules:**
  - `middleware/modules.js` `requireModule`. App order routes (`/orders*`, `/order-reports`) need `O`; all bill routes need `B`. Otherwise 403.
  - No settings → `["O"]`.
  - The billing software's order routes are not module-gated.
- **Services:**
  - `services/companyService.js`: settings, validation, forward-only start number, next-number preview.
  - `services/billService.js`: numbering, create (idempotent by `client_bill_id`; a failed save keeps its number as a cancelled placeholder), balance/stock, status.
  - `utils/billing.js`: financial year (IST), bill number, GSTIN (with check character), tax summary, amount in words.
- **Routes:**
  - App: `POST /bills`, `GET /bills/:id`, `GET /bill-reports`.
  - Billing software: `POST /sync-compmast`, `GET /company-settings`, `GET /pending-bills`, `GET /pull-billmast`, `GET /pull-billtrxfile`, `POST /update-bill-status`.
  - There is no PUT/DELETE on bills.
- **Display fields:**
  - `/allcust` users gain `display_balance` and `/shopdetails` items gain `display_stock`.
  - Bill-module companies only query bills (one indexed aggregate per page); others return the synced value.
- **Script:** `scripts/set-company-settings.js`.

## 00. Changes on branch `fix/critical-audit` (2026-12-01)

These override §0 and everything below. Findings are in `critical_audit.md`.

- **App, server JSON:** never cast server JSON (`as int`, `as double`), and never pass a raw map value into a typed widget parameter. Use `ezbiz/lib/helper/num_parse.dart`.
- **App, lists:**
  - The customer list (`home.dart`) and order history drop responses from an older request (`_requestSeq`).
  - They time out after 20 s, show load errors with retry, and support pull-to-refresh.
  - The badge shows the server `total`.
  - `StockPage` uses `ApiClient`.
- **App, item dialog:**
  - Quantity and Discount change only the Subtotal.
  - A Net Rate edit rounds the Rate to 2 dp before `computeLine`.
  - A line keeps the Net Rate the rep saw (display only; the server recomputes `item_netrate`).
  - Saved lines keep their cess; items added while editing send none.
- **Backend sync:**
  - Number fields go through `utils/numbers.js`: a missing key is kept, `""`/null → 0, digit grouping is stripped, non-numeric values are rejected.
  - The worker counts each chunk once (`chunk_done:<i>`), records a failure only on the final attempt, and reports skipped rows in batch `errors`, which makes the status `completed_with_errors`.
  - An enqueue failure returns 503 and deletes the batch.
  - Duplicate `item_code`: the last row wins.
- **Backend orders:**
  - Edit never sets `trx_disc`.
  - GET /orders/:n, report rows and pull headers return totals rounded to paise.
  - `computed_summary.total_qty` is rounded to 6 dp.
  - The bill column reads "Disc %".
- **Backend input:** paging params use `pageParam` (whole number ≥ 1, capped) on `/order-reports`, `/allcust`, `/shopdetails` and `/admin/allcust`; `ord_no` must be a whole number; create-customer type-checks its fields; `/sync-custmast` strips `_id` and maps cast errors to 400.
- **Backend `/allcust`:** sorts by `cust_name, _id` (new index `comp_code_1_cust_name_1__id_1_ci`).
- **Production note:** `origin/main` (7a4ecaf) is what reps run. The re-open and edit-screen money fixes are on local `main` and this branch only.

## 0. Changes on branch `fix/edit-amount-audit` (2026-11-23), which override the sections below

This section takes precedence over anything below it. Details are in `fix_report.md`; the bug analysis is in `bug_edit_amount.md`.

**Money**
- `backend/utils/money.js` and `ezbiz/lib/helper/money.dart` are the single money formula. It is the app cart formula, computed in integer paise and rounded per line.
- `POST /orders` and `PUT /orders/:n` now **recompute** every line on the server. Client `subtotal`/`trx_total` are ignored.
- Lines are validated: qty > 0, rate ≥ 0, discount and tax 0–100, cess and free ≥ 0. Invalid lines get a 400.
- Cess and free quantity are not charged, as in the original cart.

**Orders**
- Order logic lives in `backend/services/orderService.js`.
- `ord_no` comes from an atomic counter (`models/Counter.js`) with up to 5 retries on a duplicate.
- Optional `client_order_id` makes submits idempotent. A repeat returns the same order's PDF with header `X-Order-Duplicate: 1`. Every response carries `X-Order-No`.
- Create removes the header if the lines fail to save. Update restores the old lines if the new ones fail.
- A 30 s edit lock (`edit_lock*` fields) serialises concurrent PUT/DELETE.

**Billed and cancelled orders** (updated 2026-11-26)
- Status values: `N` pending, `Y` billed, `C` cancelled. `/update-order-status` trims + uppercases and accepts exactly these; any transition is allowed (`Y → N`, `C → N`, …).
- PUT and DELETE on `Y` orders return 409 "Already billed…"; on `C` orders 409 "Cancelled in the billing software". Back to `N` → editable again. The app hides Edit/Delete for both.
- `GET /orders/:n` status: `BILLED`, `CANCELLED` or `PENDING`. Order history has a Cancelled filter chip and badge.
- `order-reports`: `C` orders are listed but never added to `subtotal`; `status=C` is accepted. `pending-orders` returns only `N`.
- Optional `updated_at` on `/update-order-status`: must equal the order's `updatedAt` (ms) or 409, nothing changed.
- PUT ignores `status_flag`.

**Billing response shape** (2026-11-26)
- Billing routes return exactly main's keys by default (projection hides `item_free`, `item_offer`, `item_netrate`, `item_uom`, `hsn_code`, `client_order_id`, `line_count`, `user_name`; `edit_lock*` always hidden). `?extended=1` on `pull-ordermast`, `pull-ordertrxfile`, `pending-orders` adds them. Billing error bodies carry `msg` + `message`. See `BILLING_INTEGRATION.md`.

**Wholesale rate** (2026-11-26)
- `ItemMast.item_price2` is the wholesale rate (the cart already charges it to `cust_type` `W`). The app shows it read-only as "Wholesale" on the item card (catalogue, edit-order picker, stock) and in the three item dialogs; "—" when 0/missing. Money unchanged.

**Data**
- `OrdTrxfile` gains `item_free`, `item_offer`, `item_netrate`, `item_uom` and `hsn_code`. `GET /orders/:n` items return them as `free`, `offer`, `netrate`, `item_uom` and `hsn_code`.
- `computed_summary` is `{total_qty, subtotal, taxable, tax, discount}`. **tax and discount are rupees**, and taxable + tax = subtotal.
- The bill PDF shows free qty.
- `OrdMast` gains `client_order_id`, `line_count` and indexes for reports, pending orders and pulls.

**Auth**
- There is no JWT fallback secret. `app.js` refuses to start without `JWT_SECRET`, and only HS256 is accepted (`middleware/token.js`).
- Tokens carry a top-level `src` claim (`app`, `billing` or `admin`). Login response bodies are unchanged.
- Login rejects object/array credentials, gives the same 401 for an unknown user and a wrong password, and disambiguates non-unique `user_name` by password and then whitelisted device (409 if still ambiguous). A failed admin password falls through to the user check.
- `middleware/loginLimiter.js`: 30 failures per 15 min per IP + username, on `/login` and `/billing-admin-sec` only.

**Billing guard and tenant checks**
- `middleware/billingGuard.js`, `BILLING_GUARD=log|enforce` (default log), runs on all app (`auth`) and billing routes. Routes are now `appAuth=[auth, appGuard]` and `billing=[billingAuth, billingRouteGuard]`.
- `/deletecompmast` and `/deleteitemmast` always require body `comp_code` to equal the token's.
- `/sync-status` checks the tenant.

**Errors and limits**
- Every error body has both `msg` and `message`.
- In production, 500s return a generic message and never a `stack`.
- Bodies are limited to 2 MB, except 40 MB on `/sync-*`.
- Redis down → `/sync-itemmast` returns a fast 503.
- Regex search is escaped and capped at 100 chars.
- `/admin/compcodes` = CompMast ∪ CustMast.

**App structure and tooling**
- `createApp.js` builds the app; `app.js` starts it. `PORT` defaults to 8080 and `TRUST_PROXY` defaults to 1.
- `docker-compose.yml` adds a localhost-only `redis` service.
- `.env.example` lists every env var.
- `backend/scripts/ezbiz.usermasts.json` and `backend/hash.js` are untracked and gitignored, with local copies kept. They remain in git history.

**ezbiz**
- The edit screen prices catalogue items like the cart (`lib/helper/cart_formulas.dart`).
- All screens use `money.dart`.
- The edit screen sends `free`/`offer`/`item_uom`/`hsn_code`, no longer sends `status_flag`, shows the server total after save, and keeps edits on error.

**whitelist_admin**
- Now under git.
- `ApiService({client})`, `API_BASE_URL` dart-define, 20 s timeouts.
- 401 → login; errors read `message ?? msg`.
- Cleartext traffic is allowed in debug builds only.

**Tests:** see `TESTING.md`.

## 1. Overview

This is a B2B order and billing system for retail and wholesale stores. Each store is a `comp_code`.

- **Sales users** run the `ezbiz` Flutter app. They pick a customer, build a cart from the item catalogue, and place an order. The backend saves the order and returns a PDF bill.
- **Admins** run the `whitelist_admin` Flutter app. They approve devices per company. A device is a per-install UUID the app calls `mac_address`.
- **An external VB6 desktop billing system** (not in this repo) pushes the item, customer and user masters, pulls orders, and marks them billed. It uses the `billingAuth` endpoints.

```
 ezbiz (Flutter, sales)        whitelist_admin (Flutter, admin)       VB6 desktop billing (NOT in repo)
  Bearer JWT + x-mac-address    Bearer JWT (role=admin)               Bearer JWT (any user token)
          \                              |                                   /
           \__________ HTTPS https://ezbiz.co.in/ezbizserver ______________/
                                         |   (reverse proxy prefix /ezbizserver → UNVERIFIED)
                              backend/ (Node/Express, port 8080, routes mounted at "/")
                               |                 |                      |
                            MongoDB         Redis/BullMQ  ──►  workers/itemSyncWorker.js (separate process)
                                             Puppeteer/PDFKit → PDF bill
```

**Both clients hard-code the production host.** Neither points at a local `backend/`.
- `ezbiz/lib/Consts/consts.dart:5` sets `const baseUrl = 'https://ezbiz.co.in/ezbizserver'`. A commented-out Microsoft devtunnels URL is at `:4`.
- `whitelist_admin/lib/services/api_service.dart:16` sets the same URL.

Whether the deployed server runs the code in `backend/` is UNVERIFIED. The contract check below assumes it does.

**Version control:**
- The repo root is **not** a git repo.
- `backend/` and `ezbiz/` each have their own nested `.git`. Both worktrees are clean.
- `whitelist_admin/` has **no VCS at all**.

## 2. Stack

| | backend/ | ezbiz/ | whitelist_admin/ |
|---|---|---|---|
| Language | Node.js, ESM (`backend/package.json:9`) | Dart `^3.7.0` (`ezbiz/pubspec.yaml:22`) | Dart `>=3.0.0 <4.0.0` |
| Framework | express ^4.21.2 | Flutter (lock: flutter >=3.35) | Flutter |
| DB / storage | MongoDB via mongoose ^8.9.6; Redis via ioredis ^5.11.1 + bullmq ^5.79.2 | shared_preferences ^2.5.2 (plain) | shared_preferences ^2.2.2 (plain) |
| Auth | jsonwebtoken ^9.0.2 (HS256, 7d), bcryptjs ^2.4.3 | Bearer JWT + `x-mac-address` header | Bearer JWT |
| State mgmt | n/a | StatefulWidget/setState only | StatefulWidget/setState only |
| Router | single `routes/index.js`, mounted at `/` | none (imperative `Navigator.push`, global `navigatorKey`) | none (imperative) |
| HTTP client | n/a | `http` ^1.3.0, called directly from each page | `http` ^1.2.0 via `ApiService` |
| Validation | zod ^4.3.2 (sync endpoints only) | none | none |
| Other | puppeteer ^24.34, pdfkit ^0.16, cors, dotenv, nodemon (dev) | syncfusion pdfviewer ^28.2, share_plus, path_provider, lottie, screenutil, intl, confetti | cupertino_icons |
| Build | `npm run dev` (nodemon). No start or test script | Gradle KTS, AGP. compileSdk 36, minSdk 28, targetSdk 35 | Gradle KTS, AGP 8.11.1, Kotlin 2.2.20, Flutter-default SDKs |
| App id | n/a | `com.example.ezbiz` (Android + iOS), version 1.0.0+1 | `com.example.whitelist_admin` / iOS `com.example.whitelistAdmin`, version 1.0.0+1 |
| Platforms | n/a | android, ios, web, windows, macos, linux (only Android configured) | same scaffold (only Android touched) |

## 3. Repo map

```
/ (root, not a git repo)
  BUILD_SUMMARY.md       intended-state context doc (Jul). Partly stale, see §12
  user-login.md          pasted chat log designing /billing-admin-sec. Stale port/prefix, see §12
  ai-context.txt         16 Mar 2026 snapshot of backend/models/OrdMast.js + OrdTrxfile.js (matches current models)
  titanbull-output.txt   console dump of 4 backend models (ItemMast, OrdMast, OrdTrxfile, UserMast), likely from backend/show-files.ps1
  start emulator.txt     PowerShell lines to list and start AVD "Offline_Order_API_35"
  creds.txt              CREDENTIALS, plaintext. NOT git-tracked (root has no repo). See §13
backend/                 (nested git)
  app.js                 Express bootstrap: CORS *, json 40mb, connectDB, routes at "/", GET /test, error handler, port 8080
  routes/index.js        ALL routes
  controllers/           auth.controller.js (login, billingAdminLogin) · cust.controller.js (2520 lines: customers/items/orders/sync/pull/delete + bill HTML/PDF) · deviceWhitelist.controller.js (admin whitelist CRUD)
  middleware/            auth.js (JWT + device whitelist) · billingAuth.js (JWT + comp_code only) · adminAuth.js (JWT role=admin)
  models/                Admin, CompMast, CustMast, ItemMast, OrdMast, OrdTrxfile, UserMast, WhitelistedDevice · addcustdata.js (sample item seeder, `npm run add`)
  config/                db.js (mongoose, exits process on failure) · redis.js (ioredis for BullMQ)
  queues/itemSyncQueue.js   BullMQ queue "item-sync-queue", 400-item chunks, batch status hash in Redis (6h TTL)
  workers/itemSyncWorker.js separate process: ItemMast bulkWrite upserts
  scripts/               seed_usermasts_from_json.js · ezbiz.usermasts.json (PLAINTEXT PASSWORDS, git-tracked)
  hash.js                scratch file (bcrypt demo + mongo-shell insert, credential material, tracked, not runnable)
  docker-compose.yml     mongo:latest only, 127.0.0.1:27018→27017. No redis, no app service
  setupqueue.md (accurate) · setupusersession.md (STALE, not implemented) · show-files.ps1 · qwert (empty)
  bills/, utils/         empty. assets/ is referenced by the bill code but missing
ezbiz/                   (nested git, branch main)
  lib/main.dart          entry. Chooses WelcomePage if prefs `comp_code` is set, else SignUpScreen
  lib/Consts/consts.dart baseUrl, navigatorKey, AuthStorage (token save/clear)
  lib/helper/            device_id.dart (UUIDv4, key device_id_v1) · helper.dart (authHeaders(), clearAuthAndNavigateToLogin) · page_limit.dart · responsive_page_size_mixin.dart
  lib/models/shop_details_response.dart  tolerant /shopdetails parser
  lib/pages/             login, welcome, home, userdetail, order_pdf, create_cus, order_history, order_detail, edit_order_page, stock
  lib/HomeWidgets/, lib/DetailWidgets/, lib/widgets/   UI pieces (drawer, customer list, cart card, checkout bar, logout dialog…)
  lib/testpages/         dead legacy screens (compiled in) + 2 old-code .txt dumps
  docs/manual_test_search_focus.md  manual QA checklist
  test/widget_test.dart  unit tests for computePageLimitForHeight only
whitelist_admin/         (no VCS)
  lib/main.dart          entry, theme, StartupGate (token present → companies, else login)
  lib/services/api_service.dart  base URL, token persistence, all HTTP calls
  lib/screens/           login_screen, compcodes_screen, device_list_screen, device_detail_screen
  lib/models/device.dart, lib/widgets/app_shell.dart
  test/widget_test.dart  one boot smoke test. README.md is the Flutter template
```

## 4. Backend endpoints (`backend/routes/index.js`, all mounted at `/`)

**What each middleware checks:**
- `auth` = JWT, plus `comp_code` in the token, plus an `x-mac-address` header that exists in WhitelistedDevice for that comp_code (`backend/middleware/auth.js:33-57`).
- `billingAuth` = JWT plus `comp_code` only, **with no role check** (`backend/middleware/billingAuth.js:26-38`).
- `adminAuth` = JWT with `user.role === "admin"` (`backend/middleware/adminAuth.js:28-38`).

| Method | Path | routes line | Handler | MW | Request fields | Models | Response |
|---|---|---|---|---|---|---|---|
| GET | `/` | 12 | inline | – | – | – | text |
| GET | `/test` | app.js:25 | inline | – | – | – | "done" |
| POST | `/login` | 16 | AC `login` :11 | – | body `user_name`, `user_password`, `mac_address` (users only) | Admin, UserMast, WhitelistedDevice | `{token,user}`. 400 if no mac_address. 403 `{message,mac_address}` if not whitelisted |
| POST | `/billing-admin-sec` | 17 | AC `billingAdminLogin` :100 | – | body `user_name`, `user_password` | UserMast | `{token,user}` role "user", **no device check** |
| GET | `/users` | 21 | CC `getAllUsers` :118 | adminAuth | – | UserMast (all companies) | `{message,count,data}` |
| GET | `/allcust` | 22 | CC `getAllCust` :138 | auth | query `page`, `limit`, `area`, `name` (unescaped regex) | CustMast | `{users[],areas,total,page,limit,totalPages}` |
| POST | `/shopdetails` | 23 | CC `getAllShopDetails` :201 | auth | body/query `search`, `page`, `limit` (comp_code from token) | ItemMast | `{total,page,limit,totalPages,data}` |
| POST | `/orders` | 24 | CC `orders` :937 | auth | body `customer{code,name,phone,address,area,type}`, `order_details[]{item_code,item_name,qty,item_mrp\|mrp,item_price1\|price,item_tax\|tax,item_disc\|discount,item_cess\|cess,subtotal}`. comp_code/user_id come from the token | OrdMast, OrdTrxfile, CompMast | **PDF bytes** (+ `X-Bill-Renderer`). 500 `{order_saved:true}` if the PDF fails |
| POST | `/create-customer` | 25 | CC `createCustomer` :461 | auth | `cust_name`* , `cust_address`, `cust_phone`, `cust_area`, `cust_type`, `cust_gst`, `Old_bal` | CustMast | 201 `{message,data}` |
| GET | `/order-reports` | 26 | CC `getOrderReports` :510 | auth | query `page`, `limit`, `from`, `to`, `status`, `pending`, `billed` | OrdMast (+lookup custmasts) | `{filters,pagination,subtotal,data}`, scoped to the caller's `user_code` |
| GET | `/orders/:ord_no` | 27-31 | CC `getOrderDetails` :718 | auth | param | OrdMast, OrdTrxfile, CustMast | `{order{...,status:"BILLED"\|"PENDING",customer,totals},items,computed_summary}`, scoped to `user_code` |
| PUT | `/orders/:ord_no` | 32 | CC `updateOrderDetails` :1653 | auth | `customer{}`, `items[]{item_code,item_name,qty,price,mrp,tax,discount,cess}`, `ord_date`, `ord_time`, `status_flag` | OrdMast, OrdTrxfile | `{message,order{ord_no,trx_total,trx_netamount,item_count}}` |
| DELETE | `/orders/:ord_no` | 33 | CC `deleteOrder` :1784 | auth | param | OrdMast, OrdTrxfile | `{message,ord_no,deletedLineItems,deletedOrders}` |
| POST | `/admin/whitelist-device` | 35 | DW `addWhitelistedDevice` :12 | adminAuth | `comp_code`, `mac_address`, `label` (all required) | WhitelistedDevice | 201 `{message,data}`. 409 if duplicate |
| GET | `/admin/whitelisted-devices` | 36 | DW `getWhitelistedDevices` :101 | adminAuth | query `comp_code` (required) | WhitelistedDevice | `{comp_code,count,data}` |
| PATCH | `/admin/whitelisted-devices/:device_id` | 37 | DW `editWhitelistedDevice` :62 | adminAuth | `label` | WhitelistedDevice | `{message,data}` |
| DELETE | `/admin/whitelisted-devices/:device_id` | 38 | DW `removeWhitelistedDevice` :130 | adminAuth | param (Mongo _id) | WhitelistedDevice | `{message}` |
| GET | `/admin/allcust` | 39 | CC `getAllCustAdmin` :1955 | adminAuth | `comp_code?`, `page`, `limit`, `area`, `name` | CustMast | like /allcust |
| GET | `/admin/compcodes` | 40 | CC `getAllCompCodes` :2017 | adminAuth | `search` | **CustMast.distinct** (not CompMast) | `{count,data[]}` |
| GET | `/admin/companies` | 42 | CC `getAllCompanies` :2047 | adminAuth | – | CompMast | `{count,data}` |
| GET | `/admin/company-modules` | (2026-12-10) | AC `listModules` | adminAuth | `search` | CompMast ∪ CustMast (as /admin/compcodes) | `{count,data[{comp_code,comp_name,modules,gst_type_set,modules_updated_at,modules_updated_by,modules_updated_src}]}` |
| GET | `/admin/company-modules/:comp_code` | (2026-12-10) | AC `getModules` | adminAuth | param (trimmed; letters, digits, `-`, `/`; ≤ 32) | CompMast, CustMast, UserMast | `{data:<row>}`; 404 "Company not found"; 400 bad code |
| PUT | `/admin/company-modules/:comp_code` | (2026-12-10) | AC `putModules` | adminAuth | body `{modules}` only (other keys → 400) | CompMast via `saveCompanySettings` + `modules_updated_*` (src `admin`) | `{message:"Saved",data:<row>,warnings[]}`; 404 unknown company (never created) |
| GET | `/sync-status/:batch_id` | 50 | CC `getSyncStatus` :1264 | billingAuth | param (no tenant check) | Redis | batch status |
| POST | `/sync-itemmast` | 51 | CC `syncItemMast` :1171 | billingAuth | array of `{comp_code,item_code,...any}` | ItemMast (queued) | 202 `{message,batch_id,details,status_url}` |
| POST | `/sync-custmast` | 52 | CC `syncCustMast` :1295 | billingAuth | array of `{comp_code,cust_code,...any}` | CustMast | `{message,details}` |
| POST | `/sync-usermast` | 53 | CC `syncUserMast` :1344 | adminAuth | array of `{comp_code,user_id,user_name?,user_password?...}` (hashed unless it starts `$2`) | UserMast | `{message,details}` |
| GET | `/pending-orders` | 58 | CC `getPendingOrders` :1408 | billingAuth | – | OrdMast (whole company, N) | `{message,count,data}` |
| POST | `/update-order-status` | 60 | CC `updateOrderStatus` :1440 | billingAuth | `ord_no`, `status_flag` (any string) | OrdMast | `{message,data}` |
| POST | `/deletecompmast` | 63 | CC `deleteCompMast` :1051 | billingAuth | `comp_code` (**not checked against token**) | CompMast | `{message,deletedCount}` |
| POST | `/deleteitemmast` | 64 | CC `deleteItemMast` :1080 | billingAuth | `comp_code` (**not checked**) | ItemMast | same |
| GET | `/pull-ordermast` | 67 | CC `pullOrderMast` :1488 | billingAuth | `comp_code` (**query overrides token**), `limit`≤5000, `last_id`, `updated_since` | OrdMast+OrdTrxfile | `{data,next_last_id,next_updated_since,count}` |
| GET | `/pull-ordertrxfile` | 68 | CC `pullOrderTrxfile` :1571 | billingAuth | same, limit≤10000 | OrdTrxfile+OrdMast | same |
| POST | `/delete-all-custmast` | 71 | CC :1847 | billingAuth | `comp_code` (must equal token) | CustMast | `{message,comp_code,deletedCount}` |
| POST | `/delete-all-itemmast` | 72 | CC :1883 | billingAuth | same, checked | ItemMast | same |
| POST | `/delete-all-usermast` | 73 | CC :1918 | billingAuth | same, checked | UserMast | same |

Handlers with no route (dead code): `addCustDetails` :274, `addItemDetails` :295, `addCompanies` :313, `addUsers` :390, `deleteUserMast` :1109, `deleteCustMast` :1138.

**Error key inconsistency:** the middlewares return `{msg}`, while the controllers mostly return `{message}`.

## 5. ezbiz app

### Screens (no named routes; all `MaterialPageRoute`)
| Screen | File | Reached from | Guard | Purpose |
|---|---|---|---|---|
| SignUpScreen | `ezbiz/lib/pages/login.dart:12` | start (no comp_code), 401 handler, logout | – | Login and device ID display. Shows a copyable-ID dialog on 403 |
| WelcomePage | `ezbiz/lib/pages/welcome.dart:78` | start if prefs `comp_code` is set; after login | `comp_code` present (not the token) | Landing page. "Order" opens UserDataPage |
| UserDataPage | `ezbiz/lib/pages/home.dart:17` | Welcome | 401→login | Paginated customer list, area filter, search, drawer |
| UserDetailsPage | `ezbiz/lib/pages/userdetail.dart:25` | tap customer (`HomeWidgets/customer_list.dart:60-68`) | – | Catalogue, cart (memory only), item edit dialog, "Generate Bill" → POST /orders → PDF |
| PdfPreviewScreen | `ezbiz/lib/pages/order_pdf.dart:7` | after an order | – | View and share the temp file `order_bill.pdf` |
| CreateCustomerPage | `ezbiz/lib/pages/create_cus.dart:9` | drawer | – | POST /create-customer |
| OrderHistoryPage | `ezbiz/lib/pages/order_history.dart:12` | drawer | – | GET /order-reports with filters and subtotals |
| OrderDetailPage | `ezbiz/lib/pages/order_detail.dart:10` | history card | – | GET/DELETE order. Its inline-edit code is dead (`_isEditMode` is never set true) |
| EditOrderPage | `ezbiz/lib/pages/edit_order_page.dart:22` | detail edit icon | – | Re-edit items → PUT /orders/:ordNo |
| StockPage | `ezbiz/lib/pages/stock.dart:14` | drawer (custType hard-coded "R", `HomeWidgets/app_drawer.dart:163`) | – | Stock browse and local subtotal, no submit |
| TestUserDataPage / TestUserDetailsPage | `ezbiz/lib/testpages/testpage.dart:11`, `testuserdetail.dart:9` | unreachable (`welcome.dart:369` commented out) | – | Legacy screens, compiled in |

**State:** each page's State owns its own data. There is no global store. The cart lives in `_addedItems` in memory, in `userdetail.dart`, `edit_order_page.dart` and `stock.dart`. `DeviceId._cached` is static.

### API calls
Headers come from `authHeaders()` (`ezbiz/lib/helper/helper.dart:19-29`): `Content-Type`, `Authorization: Bearer <auth_token>`, and `x-mac-address: <device_id_v1>`. Login sends only Content-Type. No call has a timeout, retry or idempotency key.

| Method | Path | Caller | Sent | Read |
|---|---|---|---|---|
| POST | /login | `ezbiz/lib/pages/login.dart:551-559` | `user_name`, `user_password`, `mac_address` | `token`, `user.{comp_code,user_id,user_name,user_type}`. On 403: `message`, `mac_address` |
| GET | /allcust | `ezbiz/lib/pages/home.dart:147-153` | `page`, `limit`, `area`, `name` | `users[]`, `areas[]`. 404 → empty list |
| POST | /shopdetails | `userdetail.dart:166`, `edit_order_page.dart:272`, `stock.dart:112` | `comp_code`, `page`, `limit`, `search` | `data\|details\|items`, `totalPages` |
| POST | /orders | `ezbiz/lib/pages/userdetail.dart:272-276` | `comp_code`, `user_id`, `customer{}`, `order_details[]{item_code,item_name,item_uom,hsn_code,item_qty,item_price1,item_mrp,item_tax,item_disc,qty,free,offer,netrate,subtotal}` (`:501-516`) | PDF bytes (`_parsePdfBytes` :311-330) |
| GET | /orders/:ordNo | `ezbiz/lib/pages/order_detail.dart:222-224` | – | `order{…,status,customer,totals}`, `items[]`, `computed_summary` |
| PUT | /orders/:ordNo | `ezbiz/lib/pages/edit_order_page.dart:133-137` | `ord_date`, `ord_time`, `status_flag`, `customer{}`, `items[]{item_code,item_name,qty,mrp,price,tax,discount,cess}` | status code |
| DELETE | /orders/:ordNo | `ezbiz/lib/pages/order_detail.dart:107-110` | – | status code |
| GET | /order-reports | `ezbiz/lib/pages/order_history.dart:145-158` | `page`, `limit`, `from`, `to`, `status` | `pagination`, `subtotal`, `data[]` |
| POST | /create-customer | `ezbiz/lib/pages/create_cus.dart:52-64` | `cust_name`, `cust_phone`, `cust_address`, `cust_area`, `cust_type`, `cust_gst`, `Old_bal` | `message` |
| GET | /allcust?comp_code= | `ezbiz/lib/testpages/testpage.dart:48` (dead) | **no auth headers** | – |

### Local storage (all plain SharedPreferences)
| Key | Contents | Written at | Cleared |
|---|---|---|---|
| `auth_token` | JWT | `login.dart:575` | `consts.dart:33` |
| `comp_code`, `user_id`, `user_name`, `user_type` | profile fields | `login.dart:576-580` | `consts.dart:34-37` |
| `login_response` | the whole login JSON, including the token | `login.dart:581` | `consts.dart:38` |
| `device_id_v1` | UUIDv4 device ID | `device_id.dart:22,36` | never |
| (file) | temp `order_bill.pdf` | `userdetail.dart:332-336` | n/a |

## 6. whitelist_admin app

> 2026-12-10: new admin routes for company modules (`GET/PUT /admin/company-modules`, `controllers/adminCompany.controller.js` = AC, `services/adminCompanyService.js`), see §4. The Whitelist Admin redesign (branch `redesign`) adds a Sales & billing screen that uses them.

### Pages
| Page | File | Guard | Purpose |
|---|---|---|---|
| StartupGate | `whitelist_admin/lib/main.dart:174-208` | token string present (not validated) | Routes to companies or login |
| LoginScreen | `whitelist_admin/lib/screens/login_screen.dart` | – | `user_name`/`user_password` → /login |
| CompCodesScreen | `whitelist_admin/lib/screens/compcodes_screen.dart` | – | List and search comp_codes, logout |
| DeviceListScreen | `whitelist_admin/lib/screens/device_list_screen.dart` | – | Device grid for one comp_code, "Add device" dialog (`:50-139`). The "Active" badge is hard-coded (`:300`) |
| DeviceDetailScreen | `whitelist_admin/lib/screens/device_detail_screen.dart` | – | Device details and delete (revoke) |

**Login:** `POST /login` with no `mac_address`. The backend admin branch returns first, so admins are not device-gated. Only Admin-collection accounts get `role:"admin"`. A UserMast user would get 400 for the missing `mac_address`. The token is stored in SharedPreferences key `admin_token` (`api_service.dart:18`). A 401 does not log the user out.

### API calls (`whitelist_admin/lib/services/api_service.dart`; headers `Content-Type` + `Authorization: Bearer`)
| Method | Path | Defined | Called from | Sent | Read |
|---|---|---|---|---|---|
| POST | /login | :60-76 | `login_screen.dart:37` | `user_name`, `user_password` | `token` |
| GET | /admin/compcodes | :81-92 | `compcodes_screen.dart:44` | `search` | `data[]` |
| GET | /admin/whitelisted-devices | :97-106 | `device_list_screen.dart:39` | `comp_code` | `data[]{_id,comp_code,mac_address,label,added_by,createdAt}` |
| POST | /admin/whitelist-device | :108-124 | `device_list_screen.dart:105` | `comp_code`, `mac_address`, `label` | `data` |
| PATCH | /admin/whitelisted-devices/{id} | :126-137 | **never called** | `label` | `data` |
| DELETE | /admin/whitelisted-devices/{id} | :139-145 | `device_detail_screen.dart:57` | – | `message` |

**What it can change:** it can create and delete WhitelistedDevice rows and read every comp_code. It cannot change companies or users.

**Build:** release is signed with the debug key (`whitelist_admin/android/app/build.gradle.kts:37`). `usesCleartextTraffic="true"` is set (`AndroidManifest.xml:8`). The macOS build lacks the network.client entitlement. No APK, keystore or key.properties exists.

## 7. Contract check (clients vs `backend/`)

| Client call | Backend | Method/path | Fields | Notes |
|---|---|---|---|---|
| ezbiz POST /login | routes:16 | ✅ | ✅ | |
| ezbiz GET /allcust | routes:22 | ✅ | ✅ | |
| ezbiz POST /shopdetails | routes:23 | ✅ | ⚠️ | Client `comp_code` is ignored; the server uses the token (CC:203). Harmless |
| ezbiz POST /orders | routes:24 | ✅ | ⚠️ **mismatch** | The server never reads `free`, `offer`, `netrate`, `item_uom`, `hsn_code` (grep finds no `free`/`offer`/`netrate` in CC), so **free-goods qty is silently dropped**. Client `comp_code`/`user_id` are ignored; the token is used (CC:941-942). The server trusts client `subtotal` |
| ezbiz GET /orders/:ordNo | routes:27 | ✅ | ✅ | `order.totals`, `status` returned (CC ~:825-830) |
| ezbiz PUT /orders/:ordNo | routes:32 | ✅ | ✅ | Client sends `status_flag`, which lets a user flip billed/pending |
| ezbiz DELETE /orders/:ordNo | routes:33 | ✅ | ✅ | |
| ezbiz GET /order-reports | routes:26 | ✅ | ✅ | |
| ezbiz POST /create-customer | routes:25 | ✅ | ✅ | |
| ezbiz GET /allcust (testpage, no headers) | routes:22 | ✅ | ❌ | Would always 401. Dead code |
| admin POST /login | routes:16 | ✅ | ✅ | Admin branch, no mac_address |
| admin GET /admin/compcodes | routes:40 | ✅ | ✅ | Built from CustMast distinct, so a company with no customers is invisible to the admin app |
| admin GET /admin/whitelisted-devices | routes:36 | ✅ | ✅ | |
| admin POST /admin/whitelist-device | routes:35 | ✅ | ✅ | Singular vs plural paths do match the backend |
| admin PATCH /admin/whitelisted-devices/:id | routes:37 | ✅ | ✅ | Client never calls it |
| admin DELETE /admin/whitelisted-devices/:id | routes:38 | ✅ | ✅ | |
| (both) error body | middlewares | – | ⚠️ | Middlewares send `{msg}`. The admin app reads `message` (`api_service.dart:51-53`), so 401/403 errors show a generic text |

**Called but missing:** none. **Method/path mismatches:** none. **Field mismatches:** 2 real ones (POST /orders drops `free`/`offer`/`netrate`; `msg` vs `message` error key), plus 1 dead-code call.

**Backend endpoints no client in this repo calls:**
- `/`, `/test`, `/billing-admin-sec`, `/users`, `/admin/allcust`, `/admin/companies`
- all `billingAuth` routes: `sync-*`, `sync-status`, `pending-orders`, `update-order-status`, `deletecompmast`, `deleteitemmast`, `pull-*`, `delete-all-*`
- `/sync-usermast`

The `billingAuth` routes are presumably for the external VB6 client (routes:66 comment); UNVERIFIED that `/billing-admin-sec` is the VB6 login.

## 8. Data models (`backend/models/`; no refs or populate, joins by `comp_code` + code)
| Model | Key fields | Indexes / notes |
|---|---|---|
| Admin | `username`, `password` (bcrypt) | unique username. No creation tooling (UNKNOWN how admins are created) |
| CompMast | comp_code, comp_name, address 1/2, phone, email, comp_gst_num, `price_inc` (Bool), gst_type, prefix, suffix, inv_msgs, fin_year | **no index; comp_code not unique**. `price_inc`/`gst_type` are ignored by the order maths |
| CustMast | comp_code, cust_code, cust_name, address, phone, area, cust_type (default "R"), cust_gst, `Old_bal` | unique {comp_code,cust_code}; {comp_code,cust_name} |
| ItemMast | comp_code, item_code, item_name, item_qty, item_price1..5, item_mrp, item_cost, item_netcost, item_tax, item_disc, item_cess, hsn_code, item_uom | unique {comp_code,item_code} |
| OrdMast | comp_code, ord_no (Number), ord_date/ord_time (String), act_code/name/address/phone/area/type, trx_disc, trx_total, trx_netamount, status_flag (N/Y), user_code, user_name, lat_long, system_name | unique {comp_code,ord_no} |
| OrdTrxfile | comp_code, ord_no, line_no, item_code/name, item_qty, item_mrp, item_price, item_tax, item_disc, item_cess, trx_total, status_flag | unique {comp_code,ord_no,line_no}. No free-qty field |
| UserMast | comp_code, user_id, user_name, user_password (bcrypt), user_type | unique {comp_code,user_id}. **user_name is not unique**, yet login looks up by user_name only |
| WhitelistedDevice | comp_code, mac_address (per-install UUID), label, added_by, timestamps | unique {comp_code,mac_address} |

There are no migrations. Seeds:
- `backend/scripts/seed_usermasts_from_json.js`
- `backend/models/addcustdata.js` (hard-coded localhost:27017)

## 9. Auth & whitelist, end to end

- **Whitelist meaning:** an allow-list of **device IDs per company** (`comp_code` + `mac_address`). The "MAC" is a random UUIDv4 the ezbiz app generates and stores as `device_id_v1` (`ezbiz/lib/helper/device_id.dart:20-41`). It is not bound to a user: any user of that comp_code can use any whitelisted ID.
- **Issued:**
  - `/login` (AC:11) checks Admin first by username. An admin token is `{role:"admin",admin_id,username}`, carries no comp_code, and is never device-checked (AC:16-35).
  - Otherwise it runs `UserMast.findOne({user_name})` (AC:41), then bcrypt, then requires `mac_address` and a WhitelistedDevice match (AC:54-70). The user token is `{role:"user",comp_code,user_id,user_name,user_type}`.
  - `/billing-admin-sec` (AC:100) issues the same user token **without any device check**.
  - All tokens: 7d, HS256. The secret is `process.env.JWT_SECRET || <hard-coded literal>` (AC:33,83,130). There is no refresh, logout or revocation.
- **Enforced:**
  - At login (AC:60-70).
  - On every `auth` route (`backend/middleware/auth.js:42-57`). This re-checks the `x-mac-address` header against the live whitelist, so deleting a device revokes access immediately. That only holds for clients that send the header honestly.
- **Not enforced:** `billingAuth` routes, `adminAuth` routes, `/billing-admin-sec`.
- **Bypass:** a token from `/billing-admin-sec`, plus any whitelisted device ID for that comp_code in the header, passes `auth`, because the device ID is not bound into the JWT. `billingAuth` routes need no device at all.
- **Roles:** `admin` (Admin collection) and `user`. `user_type` is never used for authorization.

## 10. Flows

**Login (ezbiz):**
1. `ezbiz/lib/main.dart:9-21` sends the user to SignUpScreen if `comp_code` is unset.
2. The user can view and copy the device ID before logging in.
3. `login.dart:551` sends POST /login.
4. AC:11 → AC:60-70 checks the whitelist.
5. On 200: save the prefs keys (`login.dart:575-581`), then pushReplacement to WelcomePage.
6. On 403: show the "Device not approved" dialog with the ID (`login.dart:649-761`).
7. Any other status shows "Username or password incorrect", even for 5xx (`login.dart:601-608`).

**Whitelist add/remove → effect:**
1. Admin login (`whitelist_admin/lib/screens/login_screen.dart:37`).
2. Companies list (`/admin/compcodes`), then devices list.
3. Add: POST /admin/whitelist-device (DW:12) creates the row. The next ezbiz login with that UUID succeeds.
4. Delete: DELETE /admin/whitelisted-devices/:id (DW:130). The next `auth` request from that device gets 401 (`backend/middleware/auth.js:53-57`). ezbiz's `clearAuthAndNavigateToLogin()` (`helper.dart:45-51`) then sends it to login, but only on the calls that handle 401 (see risks).

**Place order:**
1. UserDataPage, then pick a customer, which opens UserDetailsPage.
2. POST /shopdetails loads the catalogue.
3. Add items. The client computes rate, netrate and subtotal (`userdetail.dart:346-365, 423-449, 493-516`).
4. "Generate Bill" sends POST /orders (`userdetail.dart:272`).
5. CC `orders` :937:
   - comp/user come from the token.
   - `ord_no = max+1` (CC:956-960, racy).
   - `totalAmount = Σ item.subtotal` (CC:962-965).
   - OrdMast.save, then OrdTrxfile.insertMany, with no transaction (CC:1012-1013).
   - Generates the PDF (Puppeteer, falling back to PDFKit, CC:2068+).
   - Returns the PDF.
6. The client writes the temp PDF and opens PdfPreviewScreen. The cart is cleared only on success (`userdetail.dart:291-293`).

**Order status:**
- "N" (pending) is set at create (CC:989).
- VB6 pulls via `/pull-ordermast` and `/pull-ordertrxfile`, then sets "Y" via POST /update-order-status (CC:1440, any string accepted).
- The app shows BILLED/PENDING (CC getOrderDetails).
- The app user can also change `status_flag` via PUT /orders (CC:1736), and can edit or delete billed orders (no guard, CC:1801-1822).

**Edit order:**
1. EditOrderPage sends PUT /orders/:ordNo.
2. The server recomputes line totals from **client** price/tax/discount/cess using a different formula from create (CC:1685-1722).
3. It deletes, then re-inserts, the lines with no transaction (CC:1744-1747).

**Payments:** none exist. There is also no stock decrement, no SMS/OTP and no push.

## 11. Config, env, build, run

**Backend env var names** (in `backend/.env`, untracked; values not shown):
- `MONGO_URI`: `backend/config/db.js:9`
- `REDIS_URL`: `backend/config/redis.js:8`
- `ITEM_SYNC_CONCURRENCY`: `backend/workers/itemSyncWorker.js:22`

**Used but absent from .env:**
- `JWT_SECRET`: AC:33/83/130, `backend/middleware/adminAuth.js:30`, `backend/middleware/auth.js:33`, `backend/middleware/billingAuth.js:26`
- `PUPPETEER_EXECUTABLE_PATH` / `CHROME_PATH`: CC:2265

The port is hard-coded to 8080 (`backend/app.js:7`).

**Apps:**
- No env, flavors or dart-define. The base URLs are `const` (see §1).
- Release signing is `signingConfigs.getByName("debug")`:
  - `ezbiz/android/app/build.gradle.kts:37`
  - `whitelist_admin/android/app/build.gradle.kts:37`
- No keystore, `key.properties` or `google-services.json` exists anywhere. They are gitignored in `android/.gitignore`.
- Permissions: INTERNET only. Both apps set `usesCleartextTraffic="true"`. allowBackup is false.
- The 22 Nov changes in both `android/` dirs are only Gradle caches (`android/.gradle/`) and `build/` output. No source or config file changed. ezbiz lib was last committed `7a4ecaf Fix user session via device id`.

**Run locally (UNVERIFIED, nothing was run):**
- **backend:**
  1. `npm install`.
  2. `docker compose up -d` (Mongo on host port **27018**, so point `MONGO_URI` at 127.0.0.1:27018).
  3. Start Redis separately (it is not in compose).
  4. Set `JWT_SECRET`.
  5. `npm run dev` (nodemon app.js, :8080).
  6. `node workers/itemSyncWorker.js` in a second terminal.
  7. Seed: `node scripts/seed_usermasts_from_json.js <file>`. Admins must be inserted by hand. Whitelist a device before any user login.
- **ezbiz / whitelist_admin:**
  1. Start the emulator per `start emulator.txt` (AVD `Offline_Order_API_35`).
  2. `flutter run`.
  3. To hit a local backend, edit the const base URL. For example, `http://10.0.2.2:8080` would need the cleartext setting, which is already on.

## 12. Docs-vs-code mismatches

| Doc claim | Code reality |
|---|---|
| BUILD_SUMMARY:48-55 says `/sync-itemmast`, `/sync-custmast`, `/pending-orders`, `/update-order-status`, `/pull-*`, `/delete-all-*` are "(auth)" | They use **billingAuth** (JWT only, no device check, no role) (routes:50-73) |
| BUILD_SUMMARY:81 says `GET /sync-status/:batch_id (auth)` | billingAuth (routes:50) |
| BUILD_SUMMARY route list | Omits `/billing-admin-sec`, `/admin/allcust`, `/admin/compcodes`, `/admin/companies`, `/deletecompmast`, `/deleteitemmast`, and the `billingAuth` middleware itself |
| BUILD_SUMMARY:10-13 "Project shape" lists backend and ezbiz only | `whitelist_admin/` exists and is the only whitelist UI |
| BUILD_SUMMARY:163 "Admin routes unaffected" + whitelist "binary allow-list"; user-login.md:104 says billing-admin-sec tokens "work interchangeably" | True, and therefore `/billing-admin-sec` is a device-whitelist bypass (AC:98-131) |
| BUILD_SUMMARY:279-281: `x-mac-address` "wired centrally into the shared HTTP client/service layer" | ezbiz has no service layer. Each page calls `authHeaders()` (`ezbiz/lib/helper/helper.dart:19-29`) |
| BUILD_SUMMARY:286-289: revoked device → global 401 handler → login | Only some calls handle 401. POST/PUT/DELETE /orders and POST /create-customer do not (`userdetail.dart:278-284`, `edit_order_page.dart:139-148`, `order_detail.dart:112-122`, `create_cus.dart:67-81`) |
| BUILD_SUMMARY:173 refers to `admin_whitelist_endpoints.md` | Not found in the repo |
| BUILD_SUMMARY open items 1, 2, 5, plus doc for item 3 | Done in code: `device_id.dart` exists; `responsive_page_size_mixin.dart` exists; `test/widget_test.dart` tests the page-limit maths; `docs/manual_test_search_focus.md` exists. Whether the manual test was performed is UNKNOWN |
| BUILD_SUMMARY:87-90: Redis on the VPS, worker under pm2 | UNVERIFIED. No pm2/ecosystem config in the repo, no Redis in docker-compose |
| BUILD_SUMMARY:193-199: `npm audit fix` done | UNVERIFIED (audit not run) |
| user-login.md:114: `http://localhost:5000/api/billing-admin-sec` | The port is 8080 (`backend/app.js:7`). There is no `/api` prefix (`app.use("/", …)`, app.js:23). Prod is `https://ezbiz.co.in/ezbizserver` |
| user-login.md:20: "user_id is what's used as the unique key" | Login still looks up by non-unique `user_name` (AC:41, AC:108) |
| `backend/setupusersession.md` (UserSession, sessionManager, jti, /my-sessions, /logout, session_limit) | **None of it exists**. It was replaced by WhitelistedDevice (`backend/models/WhitelistedDevice.js:3`) |
| `backend/setupqueue.md` | Accurate (chunk 400, 3 attempts, 6h TTL, 202 shape) |
| `ai-context.txt` OrdMast/OrdTrxfile | Matches the current models |

## 13. Risks & findings (evidence only; no fixes applied)

### Critical
1. **JWT secret falls back to a hard-coded dictionary-word literal, and `JWT_SECRET` is missing from `backend/.env`.** If prod doesn't set it (UNVERIFIED), anyone can forge `{user:{role:"admin"}}` and get full admin.
   - Code: `process.env.JWT_SECRET || "<literal>"`
   - Sites: AC:33, AC:83, AC:130; `backend/middleware/adminAuth.js:30`; `backend/middleware/auth.js:33`; `backend/middleware/billingAuth.js:26`.
2. **`billingAuth` has no role check.** Any sales-user token can call the sync, pull, status and delete endpoints. `backend/middleware/billingAuth.js:31-36` only checks `if (!req.comp_code)`.
3. **Cross-tenant data access through billingAuth routes:**
   - Reads: CC:1490 `String(req.query.comp_code || req.comp_code || "")` (pull-ordermast; same at CC:1573).
   - Deletes: CC:1053 `const compCode = req.body.comp_code;` then CC:1061 `CompMast.deleteMany({ comp_code: compCode })` (same pattern for ItemMast at CC:1082/1090).
   - Writes: CC:1194 `item.comp_code ?? req.comp_code` and CC:1314 `comp_code: String(cust.comp_code)`. Any company can overwrite another company's prices and customers.
4. **Plaintext passwords committed to git:** `backend/scripts/ezbiz.usermasts.json` lines 8, 25, 42, 59 (4 user records, tracked per `git ls-files`). `backend/hash.js:56` (sample password) and `:71-79` (user doc with bcrypt hash) are also tracked.

### High
5. **Device-whitelist bypass:** `/billing-admin-sec` (routes:17, AC:98-131) issues a user token with no device check. The device ID is not bound to the token (`backend/middleware/auth.js:42-51`).
6. **Order money trusted from the client:**
   - Create: CC:962-965 `sum + Number(item.subtotal || 0)`, CC:1003 `item_price: Number(item.item_price1 ?? item.price ?? 0)`, CC:1007.
   - No ItemMast price lookup and no sign/range checks.
   - The client lets the user edit rate, tax % and discount % (`ezbiz/lib/pages/userdetail.dart:451-487`) and sends them (`:501-516`).
   - Update recomputes, but from client price/tax/discount (CC:1686-1696).
7. **Order loss or corruption:**
   - The ord_no race gives E11000 → 500 (CC:956-960).
   - No transaction on create (CC:1012-1013) or update (CC:1744-1747).
   - On the client, a lost response leaves a full cart and invites a re-submit, which creates a duplicate order (no idempotency key; no re-entrancy guard, `userdetail.dart:242-252`).
   - A 401 on POST /orders throws a generic error (`userdetail.dart:278-284`). The cart is memory-only.
8. **Billed orders can be changed by the app user:**
   - PUT accepts `status_flag` (CC:1736).
   - No status guard on edit or delete (CC:1663, CC:1801-1822).
   - `/update-order-status` accepts any string from any user (CC:1455-1461).
9. **Free-goods quantity dropped:** the app sends `free`/`offer`/`netrate` (`ezbiz/lib/pages/userdetail.dart:501-516`). The backend never reads them (no match in CC), and OrdTrxfile has no field for them.
10. **Both release APKs are signed with the debug key and use placeholder ids:** `ezbiz/android/app/build.gradle.kts:24,37`; `whitelist_admin/android/app/build.gradle.kts:24,37`.
11. **`creds.txt` (root) holds plaintext credentials:**
    - A username/password pair.
    - A `bcryptjs` hashing one-liner embedding a plaintext password.
    - A commented user/admin document snippet (username, password, createdAt, updatedAt).
    - One further unclassified line.

    The root is not a git repo and `creds.txt` sits outside both nested repos, so it is **not git-tracked**. It is still a plaintext secret on disk.

### Medium
12. **NoSQL operator injection and enumeration at login:** AC:16 `Admin.findOne({ username: user_name })`, AC:41, AC:108. An object like `{"$ne":null}` is accepted. 404 vs 401 responses enable account enumeration.
13. **Login is ambiguous across companies:** `user_name` is not unique (`backend/models/UserMast.js`; index only {comp_code,user_id}). An Admin username shadows a user with the same name (AC:16 runs first).
14. **Unescaped regex (ReDoS/injection):** CC:157 `cust_name: { $regex: name, $options: "i" }`; also CC:1975.
15. **No rate limiting and a 40 MB body limit:** `backend/app.js:17`. 7-day tokens cannot be revoked.
16. **Error details leaked:** `error.message` is returned everywhere; CC:1256 also returns `stack: error.stack`.
17. **`formatZodError` uses `error.errors`** (CC:29). Zod 4 uses `.issues` (UNVERIFIED for 4.3.2), so validation errors may become 500s.
18. **Redis dependency is fragile:** `maxRetriesPerRequest:null` (`backend/config/redis.js:8-10`) makes `/sync-itemmast` hang while Redis is down. Redis is not in compose.
19. **Tokens in plain SharedPreferences:** ezbiz stores the token twice (`login.dart:575,581`); admin at `whitelist_admin/lib/services/api_service.dart:30`. Both apps set `usesCleartextTraffic="true"` (`ezbiz/android/app/src/main/AndroidManifest.xml:7`, `whitelist_admin/android/app/src/main/AndroidManifest.xml:8`).
20. **ezbiz startup guard checks `comp_code`, not the token** (`ezbiz/lib/main.dart:14-18`). There is no token expiry handling.
21. **Client crash risks:**
    - `order_detail.dart:755` `_orderData!["order"]["totals"]["trx_total"]`.
    - `customer_list.dart:66` passes a null `cust_type` into a required String.
    - Unsafe casts at `order_history.dart:229-235` and `order_detail.dart:231`.
22. **Release logging of customer and order data:** `edit_order_page.dart:229` debugPrint of the order JSON; `order_history.dart:217` print.
23. **Money as double with line-level rounding:**
    - Create trusts client-rounded subtotals.
    - Update uses `round2` (CC:24-27).
    - `CompMast.price_inc`/`gst_type` are ignored.
    - `getOrderDetails` "tax" sums per-line tax **percentages** (CC:807).
    - Cess is ignored on the client but included on server update.

### Low
24. CORS is fully open: `backend/app.js:11` `origin: "*"` (Bearer tokens, so lower impact).
25. Puppeteer runs with `--no-sandbox` (CC:2282). `escapeHtml` does not escape `'` (CC:2075-2080).
26. `/sync-status/:batch_id` has no tenant check (CC:1264-1272). The worker double-counts retried chunks (`backend/workers/itemSyncWorker.js:78,84`).
27. `/admin/compcodes` comes from `CustMast.distinct` (CC:2021), so companies with no customers can't be whitelisted via the UI.
28. The dead ezbiz test screens ship in the app (`ezbiz/lib/testpages/testpage.dart:48`, no auth headers).
29. Login maps every non-200/403 status to "Username or password incorrect" (`ezbiz/lib/pages/login.dart:601-608`). The admin app reads `message` but the middlewares send `msg`.
30. Dependencies (manifest versions only, no audit run):
    - backend: bcryptjs 2.x (72-byte truncation); `backend/hash.js` requires the undeclared `bcrypt`.
    - ezbiz: locked at early-2025 minimums (http 1.3.0, share_plus 10.1.4, syncfusion 28.2.x; the Syncfusion licence status is UNVERIFIED).
31. `whitelist_admin/` has no version control. Tests cover only the page-size maths (ezbiz) and app boot (admin).

**IDOR summary:** on `auth` routes, user A **cannot** read or modify user B's orders, because the handlers filter by `user_code` (CC:544, CC:734, CC:1674, CC:1804). Through `billingAuth` routes, any user can read every order in their own company, and via `?comp_code=` every other company's orders as well.

## 14. Gaps / UNKNOWNs and what to read next
- **Prod deployment:** whether `https://ezbiz.co.in/ezbizserver` runs this `backend/` code, whether prod sets `JWT_SECRET`, the reverse-proxy config, and whether pm2 and Redis are running. Nothing in the repo answers this; check the VPS.
- **The VB6 desktop client** is not in the repo. Which login it uses (`/login` vs `/billing-admin-sec`) and which `billingAuth` endpoints it calls are UNVERIFIED.
- **Admin account creation** (no tooling): UNKNOWN.
- **ezbiz item-edit dialog** (`ezbiz/lib/pages/userdetail.dart` ~:880-1120): whether rate/tax/discount fields are read-only was not read.
- **CC bill/PDF section** (CC:2068-2519): only skimmed for template/escaping; field-level bill content not documented.
- **Zod 4 `error.errors` behaviour** (CC:29): needs a runtime check.
- **Dependency vulnerability status:** run `npm audit` / `flutter pub outdated` (not done; read-only audit).
- **`ezbiz/.vscode/settings.json`** (tracked): contents not checked.
