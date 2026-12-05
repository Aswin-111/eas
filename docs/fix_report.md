# Fix report: "editing an order changes the amount", plus hardening

**Branches:** `fix/edit-amount-audit` in `backend/`, `ezbiz/` and `whitelist_admin/`. `whitelist_admin` was put under git with a baseline commit. Nothing is pushed or deployed.

**Related docs:**
- `bug_edit_amount.md`: diagnosis.
- `audit_findings.md`: status of every audit item.
- `TESTING.md`: how to run the tests.
- `order_app_audit.md` §0: what changed in the system map.

## Final status before the release (2026-12-02)

Everything below is on `main` in each repo; nothing is pushed or deployed. Release steps: `RELEASE.md`. Billing developer: `BILLING_INTEGRATION.md`.

**Merged and released together:**

| Repo | Commits |
|---|---|
| backend | edit-amount audit, critical audit (up to `2df04ae`, what production runs now), billing mode `1312b43` `ba39b6b` `f7d67ae` `0e2866f` `8001803`, local E2E `0b88c54`, `HOST` `74dc602`, puppeteer 25 `2517ac7`, release readiness (ensure-indexes, compat tests, docs) |
| ezbiz 1.2.0+3 | critical audit `4021fc2` `f690b89` `55f96f2` `6d598e4`, billing app `1034b2e` `a260d0a` `d62576f`, printing `e5a9abc`, stock wholesale `f74b034`, permission decision tested |
| whitelist_admin 1.1.0+2 | earlier fixes `370dbd2` `a61d6bf` `b845090`, findings 3c-17 to 3c-21 `52c7a08` |

**Findings:**

| Finding | Status |
|---|---|
| Edit-amount bug (M1–M12, A1), security S1–S14, P2/P3 (§1–§2) | **Fixed** (run 1) |
| Re-open removes tax again (§3 item 1, 3a-1); edit screen double tax (3a-2) | **Fixed** (`300c8f5`, `fc98af2`), released to reps with APK 1.2.0 |
| Cess, `price_inc` / `gst_type` (§3 items 2–3), rounding (§3 item 4) | **Kept** as owner decisions: cess not charged, prices treated as tax-inclusive, cart rounding kept |
| Review findings: 19 fixed; RM5 (N/Y only) superseded by status C `14b9b93`; RA9 (own-company deletes) | **Fixed** / **kept by design** |
| Critical audit (`critical_audit.md`): blank rows, 3a-3/4/6, 3b-1…4, 3c-1…15, 3d-1…8 | **Fixed** (see §000) |
| 3c-17 to 3c-21 (admin app) | **Fixed** `52c7a08` |
| Stock screen wholesale on re-opened lines | **Fixed** `f74b034` (that cart is still unreachable, 3a-5) |
| npm audit: 10 highs from puppeteer 24 | **Fixed** `2517ac7` (0 vulnerabilities) |
| Port 8080 reachable directly | **Fixed** by `HOST` `74dc602`; set on the server only after the RELEASE.md step 3 pre-check |
| 3a-5 stock-screen cart (dead code), 3c-6 three screens on raw `http` (they have timeouts), 3d-6 Redis reconnect log noise, `trx_disc` left on orders edited before the release (question for the billing developer) | **Open** (low) |
| Debug-key release signing, `com.example.*` ids, root `creds.txt`, secrets in git history | **Open, owner's call**: unchanged by instruction (ids and signing must stay for in-place updates) |
| BLE printers | **Not done**: Bluetooth Classic and Wi-Fi/LAN only |

**Release facts:**
- **Node:** ≥ 22.12.0 (puppeteer 25); `package.json` `engines`.
- **New env variable:** `HOST` only (default `0.0.0.0`).
- **Indexes:** Mongoose builds missing ones at startup (autoIndex is on) but doesn't report failures. Run `scripts/ensure-indexes.js` (idempotent, never drops) as RELEASE.md step 2.
- **Old database:** a database without billing collections or settings starts, orders work, and bills return 403 (no module B), then 409 (GST type missing) (`tests/api/release-compat.test.js`).

## 000. Critical-bug audit (fourth run, 2026-12-01)

Branch `fix/critical-audit` in `backend/` and `ezbiz/`, created from local `main`. `whitelist_admin/` is unchanged. The full findings table is in `critical_audit.md`; evidence and failing tests are in `critical_audit_3a.md` to `critical_audit_3d.md`.

**Blank item list.**
- **Cause:** list rows passed raw server values into typed widget parameters, e.g. `item['item_qty']` into `ShopItemCard`'s `int stock` (`stock.dart:329`). A fractional stock (`2.5`) or a numeric string threw in `build`.
- **Effect:** a release build swaps the row for a blank error box about 100,000 px tall, so everything after the first rows is unreachable.
- **Same pattern:** customer rows (empty name, numeric phone), the order page header (numeric phone), and the order-history and `/shopdetails` paging fields.
- **Fix:** `ezbiz/lib/helper/num_parse.dart` (`asDouble`, `asInt`, `asText`, `qtyText`, `initialOf`), used for every server value the app reads.

**Quantity edit shifts the price.**
- **Cause:** reproduced on `origin/main` (7a4ecaf, the build reps run). Re-opening a cart line removed tax again each time. Item at ₹145, 18% tax, 15% discount, qty 1→2→3→1: rate 122.88 → 104.14 → 88.25 → 74.79.
- **Status:** already fixed on local `main` (300c8f5 for the cart, fc98af2 for the edit screen) but never pushed or released. **Reps need a new APK.**
- **"CASH":** a customer record, not a code path. It is priced by `cust_type`: `W` gets `item_price2` when it is above 0, anything else gets `item_price1`.

**Also fixed (each with a test that failed first):**
- **App:**
  - the dialog Subtotal after a Net Rate edit now matches what is billed;
  - typing Quantity or Discount no longer moves the Net Rate shown;
  - re-editing a saved line keeps its cess; an item added while editing sends no cess, like a new order;
  - customer and order lists drop stale responses (request counter), time out after 20 s, show errors with retry, and support pull-to-refresh;
  - the results badge shows the server total;
  - fractional stock is shown in full;
  - the edit-order Stock field shows catalogue stock;
  - a missing order total shows "—";
  - `StockPage` is on `ApiClient`.
- **Backend:**
  - item-sync chunks are counted once, with failure only on the final attempt; skipped rows are reported in the same MULTI;
  - an enqueue failure returns 503 "sync again" with no orphaned batch;
  - `/sync-custmast` answers 400 instead of 500 for bad values;
  - 500s on bad paging, `ord_no` and create-customer input are gone;
  - for duplicate `item_code` rows in one upload, the last row wins;
  - debug logs removed from hot paths;
  - float-sum totals on legacy orders are rounded on output;
  - `total_qty` has no float noise;
  - the bill column reads "Disc %";
  - `/allcust` breaks ties on `_id`, with a new index.
- **Owner decisions applied:**
  - **Sync numbers:** a missing key keeps the stored value; `""` or null stores 0; digit-grouping commas are stripped (`1,200.00`, `1,20,000`); a comma decimal like `12,50` is rejected.
  - **`trx_disc`:** never set on edit, the same as create.

**Open question for the billing developer:** does the billing program read `OrdMast.trx_disc`?
- New and edited orders no longer carry it.
- Orders edited before this deploy still have the old value; the database was not touched, by instruction. A later edit leaves that old value stale.
- If the program applies it as a bill-level discount on top of line discounts, those orders would be discounted twice.

**Independent re-check:** a fresh reviewer that wrote none of the fixes found no Critical or High issues.
- **Fixed from its report:**
  - O(n²) duplicate removal;
  - catalogue cess sent on edit;
  - a status poll could see "completed" before the error was written;
  - comma decimals read as thousands;
  - `page=abc` on `/allcust`, `/shopdetails` and `/admin/allcust`.
- **Left as notes:**
  - stale `trx_disc` on already-edited orders (see above);
  - `item_qty` in the order body still carries truncated stock (display only; changing it alters the request body);
  - the pulls treat `limit=0` as "no limit", unchanged because the billing program may rely on it.

**Left open:**
- whitelist_admin findings 3c-17 to 3c-21 (stale company search, reload on tap, blank list on reload, raw errors, blank label). `whitelist_admin/test/prod_data_test.dart` (untracked) has 6 failing tests for them. That app's `main` lacks the earlier branch's work, so fixing it needs a decision on which branch to base it on.
- The customer list, order history and create-customer screens still use raw `http`, so they can't be injected. They do have a timeout now; create-customer still has no 401 → login handling.
- The stock screen's unreachable cart code (3a-5).
- Redis reconnect log noise (3d-6).

**Deploy:**
- **Backend deploy needed:** sync fixes, 400s, rounding, `trx_disc`, `/allcust` sort. MongoDB builds the new `comp_code_1_cust_name_1__id_1_ci` index at startup.
- **New APK needed:** the qty-edit and blank-list fixes reach reps only through a new APK.
- **Order:** the APK works with the old and new backend. Deploy the backend first, then roll out the APK.
- **Puppeteer 25 (2026-12-02):** `npm audit --omit=dev` now reports 0 vulnerabilities. After `npm ci` on the server, run `npx puppeteer browsers install chrome-headless-shell` (npm blocks the automatic download). Then create one order and check the response header `X-Bill-Renderer: chrome`; until Chrome is installed, bills fall back to PDFKit. Verified locally: a real order against the local backend returned `X-Bill-Renderer: chrome` and a valid 1-page PDF.

**Tests:**
- backend `npm test` 407/407 (27 files); `npm run test:perf` 10/10.
- ezbiz `flutter test` 140/140; `flutter analyze` 89 issues (baseline, no new); `flutter build apk --release` OK.
- whitelist_admin: unchanged; 31/31 existing tests pass and analyze is clean.

## 00. Billing integration + wholesale rate (third run, 2026-11-26)

Billing developer guide: `BILLING_INTEGRATION.md` (this folder).

**How the billing program uses us.** One `comp_code` per PC; it pulls (`pending-orders`, `pull-ordermast`, `pull-ordertrxfile`) into memory and saves an order only when the operator marks it billed (`Y`). Duplicates in a pull are harmless; skipped or stale orders are not.

| Step | Change | Tests |
|---|---|---|
| 1. Status `C`, `Y → N` | `/update-order-status` accepts exactly `N`/`Y`/`C` (trim + uppercase), any transition; 400 with `msg` + `message` otherwise. `C` = Cancelled: detail label `CANCELLED`, history badge + filter chip, `order-reports` lists `C` but excludes it from `subtotal`, `pending-orders` only `N`. App PUT/DELETE on `C` → 409 "Cancelled in the billing software"; Edit/Delete disabled in the app (as for billed). `Y → N` / `C → N` makes the order editable again | `billing-integration.test.js` §1 (6), `order_detail_test.dart` cancelled |
| 2. Old shape by default | Billing routes project out every field this branch added to the models (`item_free`, `item_offer`, `item_netrate`, `item_uom`, `hsn_code`, `client_order_id`, `line_count`, plus `user_name`, which main never stored on app orders; `edit_lock*` always hidden). `?extended=1` on `pull-ordermast`, `pull-ordertrxfile`, `pending-orders` adds them. All billing error bodies now carry `msg` + `message` (pull/sync-status/delete 400/404s had only `message`) | §2 (6): exact key sets = main for every billing route and `/billing-admin-sec`; `extended=1` superset incl. `item_free` |
| 3. `comp_code` at billing login | Already on the branch (`auth.controller.js` `matchingUsers`) with tests in `review-auth-fixes.test.js` (right company; wrong `comp_code` → 401). No change | existing |
| 4. Stale guard | Optional `updated_at` on `/update-order-status`; the update filter includes `updatedAt` = that value (atomic), so a mismatch → 409 "This order was changed after you pulled it. Pull again before billing." and nothing changes. Value comes from the base pull shape (`updatedAt`). App header-only and line edits both change `updatedAt` (proved) | §4 (4) |
| 5. Wholesale rate | `item_price2` (evidence: `catalogueNetRate` in `cart_formulas.dart`, `_getItemNetRate` in `userdetail.dart`, `_getItemRate` in `stock.dart` all charge `item_price2` to `cust_type == 'W'`). `/shopdetails` already returns full item docs, so no backend change. Shown read-only as "Wholesale: x.xx" on `ShopItemCard` (catalogue, edit-order picker, stock) and as a disabled field next to MRP in the three item dialogs; "—" when 0/missing. Dialog value lives in a separate controller key that `collectCartLine` never reads; money vectors untouched | `wholesale_rate_test.dart` (4): card at 360×640 ×1.3 without overflow, not editable, dash; cart texts/rates identical with or without `item_price2` |
| 6. Paging `limit=1` | No fix needed: a tied dataset (230 orders with a 60-order tie group and groups of 7; 150 lines in groups of 40) walked with `limit=1` and `1000` × `updated_since` / `last_id` / both, both endpoints: 0 skipped, cursor always advances, walk ends. (The 12,345-order dataset stays in `pull-paging.test.js` for limit 1000; at `limit=1` it would need ~12k requests) | §6 (1) |
| 8. Leftovers | Delete endpoints already compared `String(x).trim()`. Added a `[pdf]` startup log line (`describePdfRenderer`) and renamed the Chrome→PDFKit fallback log prefix to `[pdf]` | `tests/unit/pdf-log.test.js` (2) |

**Failing-first:** 13 of the 17 new backend tests failed on the previous code; the 4 that passed cover unchanged behaviour (`Y → N` edit, matching/absent `updated_at`, paging).

**Known limits**
- ~~A re-opened cart line shows Wholesale "—"~~ Fixed (pre-merge): the cart line carries `item_price2` (display only; `orderDetailsPayload` strips it, so the POST body is unchanged), and saved-order lines on the edit screen take it from the already-loaded catalogue by `item_code`, else "—". The stock screen's re-opened lines still show "—". Test: `wholesale_rate_test.dart` add → re-open → same value as the card, payload keys unchanged.
- Docs now live in `backend/docs/` (versioned).
- Old APK: shows a cancelled order as "C" in history and leaves Edit/Delete enabled on the detail screen; the server still returns the 409.
- A status change also bumps `updatedAt`, so the billing program must use the value from its latest pull.

**Totals:** backend `npm test` 315/315 (20 files); `npm run test:perf` 10/10; ezbiz `flutter test` 96/96 (+5 incl. one file added; 99/99 after the pre-merge re-open fix); `flutter analyze` 89 issues (unchanged, 0 new).

## 0. Pre-deploy pass (second run, 2026-11-23)

### A. Dependencies (backend `npm audit --omit=dev`)

| | Critical | High | Moderate | Total |
|---|---|---|---|---|
| Before | 2 | 13 | 1 | 16 |
| After | **0** | **10** | 2 | 12 |

**Applied, all same-major:**
- `npm audit fix` (no `--force`): mongoose 8.24.10, express 4.22.3, zod 4.6.7, puppeteer 24.43.1, body-parser, proxy-addr, ip-address, js-yaml.
- `overrides: { qs: ^6.17.1 }`.

The suite passed after each step.

**Left: 10 highs, all from one chain**, `puppeteer → @puppeteer/browsers → (proxy-agent → pac-proxy-agent → get-uri → basic-ftp; extract-zip)`, plus `puppeteer-core → chromium-bidi → zod@3`.
- **Only fix:** the puppeteer 25 major bump (`fixAvailable: puppeteer@25.18.1`). There is no same-major patch: `extract-zip` has no fixed version, `basic-ftp` needs a v6 major, and chromium-bidi pins zod 3.
- **Reachability: not reached at runtime.**
  - basic-ftp, get-uri, pac-proxy-agent, proxy-agent and extract-zip are used by `@puppeteer/browsers` only to **download and unzip** browsers, at install time or via `npx puppeteer browsers install`.
  - Our code only calls `puppeteer.launch({ headless: "shell", executablePath })` on an already installed binary (`controllers/cust.controller.js`, `getBrowser`). We never call `install()` and pass no proxy.
  - chromium-bidi (and its zod 3) is only used for the WebDriver BiDi protocol. We launch Chrome with the default CDP protocol; there's no `protocol:` option anywhere (grep).
- **Upgrade effort:** about 1–2 h. Bump to puppeteer 25, reinstall the Chrome build on the VPS, and smoke-test both PDF renderers (the bill unit tests cover HTML and PDFKit; Chrome needs a manual run).
- **The two moderates** (express/qs ranges) are flagged by range only; the patched qs 6.17.1 is installed.

**Deploy note:** puppeteer moved from 24.34 to 24.43, so a different Chrome build is expected. npm on this machine blocks puppeteer's postinstall download. On the server run `npx puppeteer browsers install chrome-headless-shell` after `npm ci`; until then bills fall back to PDFKit automatically.

**`flutter pub outdated`** (report only, nothing upgraded):
- **ezbiz:** http 1.3.0 → 1.6.0, shared_preferences 2.5.2 → 2.5.6, path_provider 2.1.5 → 2.1.6 (all in range); intl 0.19 → 0.20, share_plus 10 → 13, syncfusion 28 → 35, flutter_lints 5 → 6 (major or out of range).
- **whitelist_admin:** shared_preferences 2.5.5 → 2.5.6, flutter_lints 3 → 6.

### B. Owner-approved: re-opening a cart item (APPLIED)

**Root cause.** The order cart's item dialog always ran `item_price1` through the tax-inclusive → rate conversion, even for a line already in the cart, whose `item_price1` is already the ex-tax rate. So every re-open removed tax again: ₹118 → ₹100.00 → ₹84.75 …

**Fix.**
- The dialog logic moved to pure functions `cartDialogTexts` / `collectCartLine` (`ezbiz/lib/helper/cart_formulas.dart`), which `userdetail.dart` now uses.
- A line already in the cart re-opens with its saved rate and net rate.
- The edit-order screen already did this (`editInitialRate`) and is covered by the same test.

**Tests:** `ezbiz/test/cart_reopen_test.dart` (8). These failed before the fix, e.g. "Expected 118.0, Actual 100.0".
- Re-open and close ×3: every line and the order total unchanged (retail and wholesale).
- Re-open, change qty: equal to a fresh add with that qty.
- Free qty, offer and discount kept.
- The edit screen is stable.

**Vectors:** 5 cases added to the shared money vectors (33 now, both copies, both SHA constants updated): 4 re-open amounts and the free-only qty-0 line.

A widget-level test of the cart dialog was not added. The dialog builds its controllers directly from `cartDialogTexts`, which is unit-tested.

### C. Read-only data checks for the owner

- **`backend/scripts/check-tax-settings.js`:**
  - Per company: `comp_code`, `comp_name`, `price_inc`, `gst_type`, item count, cess items (count + 5 examples), orders in the last N days (default 90) containing cess items.
  - A statement: *"Current money formula treats item master prices as TAX-INCLUSIVE … Cess is never charged."*
  - Per company, whether that matches `price_inc` ("yes" only when `price_inc === true`).
- **`backend/scripts/check-order-totals.js`** gains **"POSSIBLE re-open discounts"**: `comp_code`, `ord_no`, `item_code`, stored price, item price, which price field matched, estimated shortfall.
  - **Detection note:** the spec said "stored price ≈ item price ÷ (1 + tax%)". That is the *correct* rate for every line, so it would flag everything. The re-open bug stores ≈ price ÷ (1 + tax%)², and that is what the script matches, within ₹0.01. Lines that are also within ₹0.01 of the correct rate are excluded.
- **Tests:** `tests/unit/check-scripts.test.js` (5) covers seeded data and checks that every collection is byte-identical after each run.
- **How to run against production read-only:** `TESTING.md` → "Read-only data checks against production".

### D. VB6 pulling

How base (`main`) and the branch handle each request style:

| Request style | Base (`main`) | Branch |
|---|---|---|
| `updated_since` only | `updatedAt > ts`, sorted by updatedAt then _id. Skips the rest of a timestamp group that is cut at a page boundary | Same filter and sort. A full page is **extended to finish the boundary timestamp group**, so it may exceed `limit` by one group |
| `last_id` only | `_id > last_id`, sorted by _id | Same |
| both | `last_id` ignored, so it behaves like `updated_since` only and skips the same rows | Tie-breaker: `updatedAt > ts` OR (`= ts` AND `_id > last_id`). Pages stay at most `limit` |
| neither | Always the first `limit` rows (never advances) | Same |

Results on 12,345 orders and 3,210 lines, with tie groups at page boundaries and limit 1000 (`tests/api/vb6-pull-styles.test.js`, base handlers copied verbatim in `tests/fixtures/base-pull-handlers.js`):

| Endpoint | Style | Base skips / dups | Branch skips / dups | Verdict |
|---|---|---|---|---|
| /pull-ordermast | updated_since | **1824** / 0 | **0** / 0 | **better** |
| /pull-ordermast | last_id | 0 / 0 | 0 / 0 | same |
| /pull-ordermast | both | **1824** / 0 | **0** / 0 | **better** |
| /pull-ordermast | neither | first page only (identical) | identical | same |
| /pull-ordertrxfile | updated_since | **700** / 0 | **0** / 0 | **better** |
| /pull-ordertrxfile | last_id | 0 / 0 | 0 / 0 | same |
| /pull-ordertrxfile | both | **700** / 0 | **0** / 0 | **better** |
| /pull-ordertrxfile | neither | first page only (identical) | identical | same |

**Request change for the VB6 maintainer** (optional now; the branch no longer skips either way):
- On every page after the first, send both values from the previous response: `GET /pull-ordermast?updated_since=<next_updated_since>&last_id=<next_last_id>&limit=N` (the same for `/pull-ordertrxfile`).
- Keep `next_updated_since` exactly as returned. Stop when `count` is 0.
- This keeps pages at most `limit`.

If VB6 stops paging when `count < limit`, it still works, because a page is only extended when it was already full. If VB6 assumes `count ≤ limit` exactly, it must tolerate a larger page in the `updated_since`-only style. Confirm with the maintainer.

### E. Independent review

Three fresh reviewers produced 24 findings: `review_findings.md`.
- **Fixed with a failing-first test: 19.** These include:
  - RM1 High: the old APK's qty-0 free-only lines were rejected.
  - RM2/RM3: a VB6 bill or an expired edit lock landing mid-edit.
  - RA1 High: the login limiter could be made to exhaust memory.
  - RA3: VB6 locked out by a duplicate username.
  - RP1/RP2: a stale Retry, and a cart draft restored into another company.
- **Dropped or kept by design: 5.**
  - RA2 (trust proxy, specified) and RM7 (DI export) were dropped.
  - RM5 (N/Y only) and RA9 (own-company deletes) are owner decisions, kept and listed in the manual steps.
  - RP4 was resolved by B.

### F. Controller coverage
- The 6 dead handlers were deleted after a grep proved nothing references them. The bill HTML builder and the PDFKit fallback are tested without Chrome (`tests/unit/bill.test.js`: escaping incl. `'`, Malayalam, free qty, every amount equal to `money.js`, valid PDF, totals in uncompressed PDF text, Chrome-failure → PDFKit).
- `generatePdfKitBill` takes an optional `{ compress = true }`; the production default is unchanged.
- **Controllers: 86.6% lines / 73.9% branches** (target ≥ 80% lines ✔; was 52.9%). Middleware 97.3%; services 90.5%; `money.js` 100%.

### G. Optional
Stryker mutation testing and the emulator E2E smoke were **skipped**: the time budget was used up by the review fixes.

## 1. The edit-amount bug

**Root causes.** Details and file:line references are in `bug_edit_amount.md`.
1. **The server's edit path rounded differently from the app cart.** The cart uses `toStringAsFixed(2)`; the server used `round2` with `+EPSILON`. Saving an order unchanged moved every half-paisa line up ₹0.01, for example 1.365 → 1.37 instead of 1.36.
2. **The edit screen priced catalogue items wrongly.** It treated the tax-inclusive price list as the ex-tax rate, so tax was applied twice, and it ignored wholesale `item_price2` (`edit_order_page.dart:335-337`).
3. **Data was lost on edit.** Free qty, offer remark, net rate, UOM and HSN were dropped because the server never stored them.
4. **Display bugs and unsafe status handling.**
   - The detail screen's "Tax" and "Discount" were sums of percentages.
   - Edit re-sent `status_flag`, so it could flip a billed order.
   - The server's update charged cess, which the cart never did. This was latent.

**Fix.**
- **One money formula, two ports:** `backend/utils/money.js` and `ezbiz/lib/helper/money.dart`.
  - Both reproduce exactly what the cart billed at creation, in integer paise, rounded per line and then summed.
  - Both are checked against `money-vectors.json`: 28 cases, with an identical copy in each repo and a SHA-256 check in each suite.
- **The server computes and the app only displays.** Create and update recompute every line through `services/orderService.js` and validate inputs (400 on bad lines). Old-app payloads produce identical totals.
- **Dropped fields are stored and returned:** `item_free`, `item_offer`, `item_netrate`, `item_uom`, `hsn_code`. An old-app PUT that omits them keeps the stored values. The PDF shows free qty.
- **The edit screen prices catalogue items exactly like the cart** (`ezbiz/lib/helper/cart_formulas.dart`), shows the server total after save, and keeps edits on error.
- **Billed orders are locked:** PUT and DELETE return 409, and PUT ignores `status_flag`.
- **The detail summary is in rupees,** and `taxable + tax = subtotal`.
- **Read-only checker for existing data:** `backend/scripts/check-order-totals.js` (see §7).

**Before/after.**

| Cart | Created bill | Saved unchanged, before | Saved unchanged, after |
|---|---|---|---|
| A: 8 lines (5/12/18/28% tax, 10% and 2.5% discounts, qty 1.5, 10+2 free, rep rate 99.99) | ₹1,719.25 | **₹1,719.28** | ₹1,719.25 |
| B: 1.30@5% ×1, 1.65@5% ×2, 1.30@5% ×3 | ₹8.91 | **₹8.94** | ₹8.91 |
| C: 150@28% with 12% cess ×1 | ₹192.00 | **₹210.00** | ₹192.00 |
| Edit screen adds ₹118 (incl. 18%) item ×3, retail / wholesale (₹112) | cart ₹354.00 / ₹336.02 | **₹417.72 / ₹417.72** | ₹354.00 / ₹336.02 |

## 2. Fixes

`AC` = `auth.controller.js`; `CC` = `cust.controller.js`.

### Backend

| Finding | Files | Test(s) | Status |
|---|---|---|---|
| Edit re-rounding (M1) | `utils/money.js`, `services/orderService.js`, CC | `edit-amount.test.js` (a)(b); `money.test.js` | Fixed |
| Client subtotal trusted (M2) | `orderService.js`, `money.js` `normaliseLine` | `money.test.js` validation, edit-amount | Fixed |
| Cess charged only on edit (M3) | `money.js` | edit-amount "cess" | Fixed (not charged) |
| Free/offer/netrate/uom/hsn dropped (M4) | `models/OrdTrxfile.js`, `orderService.js`, CC | edit-amount "free…" ×2 | Fixed |
| Detail tax/discount as % sums (M5) | `orderService.summariseStoredLines`, CC | edit-amount (d) | Fixed |
| Billed orders editable, status flip (M6) | `orderService.js` | edit-amount "billed" ×2; lifecycle | Fixed |
| `/update-order-status` accepts any value (M7) | CC | `orders-concurrency.test.js` status flags | Fixed |
| `ord_no` race (M8) | `models/Counter.js`, `orderService.js` | 25 parallel creates | Fixed |
| No atomicity (M9) | `orderService.js` (compensation + edit lock taken before reading lines) | compensation ×2, parallel PUTs | Fixed |
| Duplicate orders on retry (M10) | `OrdMast.client_order_id` (partial unique index), `orderService.js` | same id ×5 in parallel → 1 order | Fixed |
| JWT fallback secret (S1) | `config/jwt.js`, `middleware/token.js`, `app.js` | `auth.test.js` old-secret 401, alg:none | Fixed |
| `billingAuth` no role / cross-tenant (S2, S4, S6) | `middleware/billingGuard.js`, `routes/index.js` | `billing-guard.test.js` (log/enforce matrix) | Mitigated (`log`), blocked under `enforce` |
| Cross-tenant deletes (S3) | CC `ownCompCodeForDelete` | billing-guard delete tests | Fixed |
| Secrets tracked in git (S5) | `.gitignore`, `git rm --cached` | — | Untracked; **history still has them** |
| Login injection, enumeration, ambiguity (S7, S8) | AC | `auth.test.js` | Fixed |
| Failed-login limiter (S11) | `middleware/loginLimiter.js` | `security.test.js` | Fixed |
| Regex, error leaks, Zod, escapeHtml, sync-status, body size (S9, S10, S12-14, M12) | CC, `createApp.js`, `middleware/respond.js` | `security.test.js`, `security-helpers.test.js` | Fixed |
| Redis down hangs `/sync-itemmast` (P3) | `config/redis.js`, `queues/itemSyncQueue.js` | `redis-failfast.test.js` | Fixed |
| Report subtotals as float sums (M11) | CC | lifecycle | Fixed |
| Order-reports `$lookup` before paging (perf) | CC `getOrderReports` | `perf.test.js` | Fixed |
| `updated_since` paging skipped equal timestamps | CC pull handlers (optional `last_id` tie-breaker) | `pull-paging.test.js` | Fixed (backward compatible) |
| Missing indexes (P2) | `models/OrdMast.js`, `OrdTrxfile.js`, `CustMast.js`, `ItemMast.js` | `perf.test.js` explain | Fixed |
| `/update-order-status` 500 on every call. Introduced mid-branch by me, caught by the new tests | CC | lifecycle / status flags | Fixed before merge |

### ezbiz

| Finding | Files | Test(s) | Status |
|---|---|---|---|
| Edit-screen catalogue pricing (A1) | `lib/helper/cart_formulas.dart`, `edit_order_page.dart` | `test/edit_amount_test.dart` | Fixed |
| Money maths in 3 screens | `lib/helper/money.dart` → `userdetail.dart`, `edit_order_page.dart`, `stock.dart` | `test/money_test.dart` (vectors + 1,000 seeded carts) | Fixed |
| No timeouts, no central 401 on order calls | `lib/services/api_client.dart` | `test/api_client_test.dart` | Fixed for /orders, /shopdetails, /login (other endpoints: §4) |
| Double-tap, duplicate orders, cart lost | `lib/services/order_submitter.dart`, `userdetail.dart` | `api_client_test.dart` OrderSubmitter group | Fixed |
| Billed orders editable in UI; null crashes on detail | `order_detail.dart`, `customer_list.dart` | `test/order_detail_test.dart` | Fixed |
| Network/5xx shown as "wrong password" | `login.dart` | — (no widget test, §4) | Fixed |
| Startup guard checked `comp_code`, not the token | `main.dart` | — | Fixed |
| Token stored twice (`login_response`) | `login.dart` | — | Fixed |
| Cleartext traffic in release | `AndroidManifest.xml` (main → debug) | — | Fixed |
| Dead test screens shipped; release logging | `lib/testpages/` removed; `kDebugMode` guards | analyze | Fixed |

### whitelist_admin

| Finding | Files | Test(s) | Status |
|---|---|---|---|
| Ignored 401; read only `message`; no timeouts; not injectable | `lib/services/api_service.dart`, `lib/main.dart` | `test/api_service_test.dart` (17), `test/screens_test.dart` (9) | Fixed |
| Cleartext in release | manifests | — | Fixed |
| `setState` after dispose | `device_detail_screen.dart` and others | screens test (verified failing before) | Fixed |

## 3. Needs owner approval (money changes NOT applied)

Each of these would change what a customer pays at creation for the same cart, so each needs the owner's decision.

**1. ✅ APPROVED AND APPLIED in the second run (§0 B).** Previously: the cart removed tax a second time when an item already in the cart was re-opened. (`ezbiz/lib/pages/userdetail.dart:455-456`). The dialog treats the stored ex-tax rate as a tax-inclusive price.

| Item (price list incl. tax) | Bill today if the rep re-opens the item and saves | Correct bill |
|---|---|---|
| ₹118 @18% ×1 | ₹100.00 | ₹118.00 |
| ₹105 @5% ×3 | ₹300.01 | ₹315.00 |
| ₹56 @12% ×10 | ₹499.97 | ₹560.00 |

**2. Charging cess.** Today cess is stored but never charged.

| Line | Bill today | With cess |
|---|---|---|
| 150 @28% + 12% cess ×1 | ₹192.00 | ₹210.00 |
| 78.13 @28% + 60% cess ×5 | ₹500.03 | ₹734.42 |
| 1000 @28% + 22% cess ×2 | ₹2,560.00 | ₹3,000.00 |

**3. `CompMast.price_inc` / `gst_type`.** These are ignored today: every company is treated as having tax-inclusive price lists. If `price_inc=false` means prices exclude tax, the cart should not divide tax out:

| Item | Bill today | If prices excluded tax |
|---|---|---|
| ₹118 @18% ×1 | ₹118.00 | ₹139.24 |
| ₹105 @5% ×3 | ₹315.00 | ₹330.75 |
| ₹56 @12% ×10 | ₹560.00 | ₹627.20 |

**4. Rounding.** The cart rounds the exact binary value, so 1.365 → 1.36. Switching to "half-up on the decimal" would change about 1 line in 10 by ₹0.01. Kept as is.

## 4. Not fixed / deferred

- **Process:**
  - The Phase 3 plan for four separate audit subagents, and the Phase 4 independent re-audit by a fresh subagent, were **not run**. The work was split by area instead (`audit_findings.md`).
  - The E2E smoke test (5f) and Stryker mutation testing (5g) were skipped for time.
- **Report-only by instruction:** debug-key release signing and `com.example.*` ids, root `creds.txt`, and rewriting git history for the two untracked secret files.
- **Backend:**
  - Puppeteer `--no-sandbox` and open CORS are kept by design.
  - The item-sync worker double-counts retried chunks (`workers/itemSyncWorker.js:78,84`).
  - `config/db.js` exits on the first connect failure.
  - Order-reports `$lookup` still reads the company's customers for each page; this is within budget at test scale.
  - If the 30 s edit lock expires mid-update, the update restores its own snapshot and returns 409. This is untested.
  - `updated_since` alone (no `last_id`) keeps the old skip behaviour, so the VB6 client must send `last_id` too.
- **ezbiz:**
  - `/create-customer`, `/allcust`, `/order-reports` and stock are not yet on `ApiClient` (no timeout or central 401 there).
  - No widget tests yet for login messages, the draft-restore dialog, or a null `cust_type` page open (the fix is a one-line coalesce).
- **whitelist_admin:** the edit-label UI doesn't exist (the API is unused), and 403 is treated as an error, not a logout.
- **Contract changes (status codes, not shapes):**
  - `/login` and `/billing-admin-sec` return 401 (was 404) for an unknown user, and 400 for empty credentials.
  - New 409s: ambiguous login, billed order, order being edited.
  - New 429 from the limiter, and 403 under `BILLING_GUARD=enforce`.
  - The old APK will show the detail screen's rupee tax with a "%" suffix until it is updated.

**Added in run 2:**
- `getOrderReports` omits `cust_name` when the customer isn't in CustMast; it should fall back to `act_name`. This is pre-existing and doesn't affect money.
- The `client_order_id` lookup still plans through `comp_code_1_ord_no_1` rather than the partial index (perf explain). It's fast at the tested volume.
- No widget test for the cart re-open dialog; the logic is unit-tested.
- Stryker and E2E were skipped (G).
- puppeteer 25 upgrade (A).
- `/login` with the same username and password in two companies, where both have the device whitelisted, gets 409 (main logged in to the first match). See manual step 14.

## 5. Test suites

| Suite | Before branch | After run 1 | **After run 2 (final)** |
|---|---|---|---|
| backend unit + API (`npm test`) | 0 (no suite) | 215 | **296** (18 files) |
| backend perf (`npm run test:perf`) | 0 | 10 | **10** |
| ezbiz `flutter test` | 12 | 69 | **91** |
| whitelist_admin `flutter test` | 1 | 28 | **31** |
| ezbiz `flutter analyze` | 118 (108 info, 10 warnings) | 89 | **89** (81 info, 8 warnings, all pre-existing; 0 errors) |
| whitelist_admin `flutter analyze` | 0 | 0 | **0** |

**Final verification of run 2 (H), all green 3 times in a row:**
- backend `npm test`: 296/296 ×3.
- `npm run test:perf`: 10/10 ×3 on an idle machine (order-reports all-dates p95 was 142–236 ms against the 300 ms budget, so headroom is thin).
- ezbiz `flutter test`: 91/91 ×3.
- whitelist_admin `flutter test`: 31/31 ×3.
- `flutter build apk --debug` succeeds for both apps.

One perf assertion was updated, with justification: an `updated_since`-only pull page may now hold more than `limit` rows, by design (§0 D).

**Run-2 coverage:** controllers 86.6% lines / 73.9% branches; middleware 97.3%; services 90.5%; `utils/money.js` 100% / 100%; `money.dart` 100% lines. The run-1 coverage table below is kept for history.

**Coverage:**

| Area | Lines | Branches | Target |
|---|---|---|---|
| `utils/money.js` | **100%** | **100%** | 100% |
| `ezbiz/lib/helper/money.dart` | **100%** (41/41) | (lcov records lines only) | 100% |
| `backend/middleware/` | 95.4% | 87.1% | ≥ 80% ✔ |
| `backend/services/` (order logic) | 89.1% | 77.4% | — |
| `backend/controllers/` | **52.9%** | 64.6% | ≥ 80%: **missed** |

Why controllers missed the target: `cust.controller.js` is about 2,400 lines. Roughly half of it is:
- the bill HTML builder and PDFKit/Chrome rendering, which are stubbed in tests by design;
- 6 dead, unrouted handlers (`addCustDetails`, `addItemDetails`, `addCompanies`, `addUsers`, `deleteUserMast`, `deleteCustMast`).

Every routed order, auth and tenant path is exercised.

**npm audit `--omit=dev`:** 16 vulnerabilities remain (2 critical, 13 high, 1 moderate), all in transitive dependencies (express/body-parser, puppeteer → basic-ftp/ip-address, zod and others). `npm audit fix` without `--force` is available. It was not run, to avoid lockfile churn at the end of the run; it's in the manual steps below.

**Debug APKs:** `flutter build apk --debug` succeeds for both apps. whitelist_admin's first attempt failed on an invalid `--` inside an XML comment that this branch had added to the debug manifest. That was fixed in `a61d6bf`.

**Performance** (seeded 3 companies × 10k items, 3k customers each, 20k orders / 100k lines; p95 over 30 warm requests):

| Endpoint | p95 ms | Budget |
|---|---|---|
| GET /allcust (page / name search / area) | 31 / 46 / 31 | 250 |
| POST /shopdetails (page / search) | 18 / 57 | 250 |
| POST /orders (PDF stubbed) | 44 | 300 |
| GET /orders/:ord_no | 14 | 250 |
| GET /order-reports (30 days / all) | 161 / 179 (was 250 before the createdAt index) | 300 |
| GET /pull-ordermast limit=1000 | 230 | 1000 |
| GET /pull-ordertrxfile limit=1000 | 58 | 1000 |

**explain():** no COLLSCAN on any hot query.
- `/allcust` name search is an IXSCAN on comp_code with a regex filter; an unanchored case-insensitive regex cannot seek.
- The `client_order_id` lookup now matches the partial index (`$type: "string"`).

Real-Chrome PDF timing was not measured.

**Final verification (3 runs in a row each):**
- backend `npm test`: 215/215 ×3.
- ezbiz `flutter test`: 69/69 ×3.
- whitelist_admin `flutter test`: 28/28 ×3.
- backend `npm run test:perf`: 10/10 on 3 isolated runs.

**Flaky runs:** 0 in the main suites. One perf latency assertion failed in a run made **while both Flutter APK builds were compiling on the same machine** (CPU contention). The same suite then passed on 3 isolated runs. Treat perf budgets as valid only on an otherwise idle machine.

## 6. New env vars (backend; names in `backend/.env.example`)

| Var | Default | Notes |
|---|---|---|
| `JWT_SECRET` | **required** | The server refuses to start without it (min 16 chars). A random one was appended to the local `backend/.env` |
| `BILLING_GUARD` | `log` | `log` or `enforce` |
| `LOGIN_FAIL_LIMIT` | `30` | Failed logins per window per IP + username |
| `LOGIN_FAIL_WINDOW_MIN` | `15` | |
| `TRUST_PROXY` | `1` | Express `trust proxy` hops |
| `PORT` | `8080` | Was hard-coded 8080 |
| `NODE_ENV` | — | `production` → generic 500 messages |

**Apps:** optional `--dart-define=API_BASE_URL=...`. The default is the production URL, so release builds are unchanged.

## 7. Manual steps for you, in order

1. **Back up the production database.**
2. **Baseline the existing data (read-only).** On the server, from `backend/`, with prod `MONGO_URI` in the environment, run `node scripts/check-order-totals.js --csv > before-deploy.csv`. This lists orders whose stored totals don't match their lines, typically +₹0.01 lines saved by the old edit path. It never writes. Decide case by case; the script does not fix anything.
3. **Set env vars on the server:**
   - `JWT_SECRET`: if production already has one, **keep the same value**, or every user and the VB6 program must log in again.
   - `NODE_ENV=production`, `BILLING_GUARD=log`, and `TRUST_PROXY` to match the proxy hops (usually 1).
4. **Deploy the backend.** Run `npm ci` and restart both the API and `workers/itemSyncWorker.js` under pm2. Mongoose builds the new indexes at startup; on large collections, build them first in a quiet hour. Check `redis-cli ping`.
5. **Rotate passwords:** the 4 users in `backend/scripts/ezbiz.usermasts.json`, the sample in `backend/hash.js`, and the credentials in root `creds.txt`. Optionally purge the two files from git history (`git filter-repo`) and force-push. That step is yours: it rewrites history.
6. **Tell the VB6 maintainer:**
   - When paging pulls by `updated_since`, also send `last_id=<next_last_id>`.
   - Login now returns 401 (not 404) for an unknown user.
7. **Watch `[billing-guard]` log lines for about 2 weeks.** Switch to `BILLING_GUARD=enforce` when:
   - all lines are expected (VB6 uses `/billing-admin-sec` tokens for its own company only);
   - no app token appears on billing routes;
   - at least 7 days have passed since deploy, so every token carries `src`. Older tokens are rejected under enforce.
8. **Rebuild and distribute both APKs** (`flutter build apk --release`). Application ids and signing are unchanged. They are still **debug-signed**, so build on the same machine as before or installs won't update in place.
9. **Decide the §3 items** (cart re-edit, cess, `price_inc`).
10. ~~Patch dependencies~~: done in the second run (§0 A). After deploying, run `npx puppeteer browsers install chrome-headless-shell` on the server, then create one test order and check the response header `X-Bill-Renderer: chrome`. Plan the puppeteer 25 upgrade (clears the remaining 10 highs; not reachable at runtime).
11. **Before deploying**, run the read-only checks (see `TESTING.md`): `node scripts/check-tax-settings.js` (to decide cess and `price_inc`) and `node scripts/check-order-totals.js`. The second one now also lists POSSIBLE re-open discounts from the old cart bug.
12. **Confirm with the VB6 maintainer** (third run: hand over `BILLING_INTEGRATION.md`):
    - it sends only `N`/`Y`/`C` to `/update-order-status`;
    - it sends its own `comp_code`, in the same format, to `/deletecompmast` and `/deleteitemmast`;
    - it can handle an `updated_since`-only pull page larger than `limit` (or switch to sending `last_id` too, §0 D);
    - if two companies share a billing username, it may send an optional `comp_code` in the `/billing-admin-sec` body (without it, the first match is used, as on main).
13. **Network:** make sure port 8080 is reachable only from the reverse proxy (bind or firewall it to localhost), and that nginx sets `X-Forwarded-For` with `$proxy_add_x_forwarded_for`. The login limiter trusts one proxy hop (review RA2).
14. **Run the one-off duplicate-username check** before deploying: in `mongosh` (read-only), `db.usermasts.aggregate([{$group:{_id:"$user_name",n:{$sum:1},comps:{$addToSet:"$comp_code"}}},{$match:{n:{$gt:1}}}])`. On `/login`, users listed there with the same password in two companies get 409 unless only one company has their device whitelisted.

## 8. Fixes found by the end-to-end runs (2026-12-02 to 2026-12-04)

Details are in `e2e_report.md`. None of these changes what a customer pays, and none changes the billing software's response shape.

| Repo | Commit | Fix |
|---|---|---|
| backend | `db60def` | Idle connections are kept 65 s (`headersTimeout` 66 s). A bill saved 5–15 s after the previous request no longer fails with "Can't reach the server". |
| backend | `4c95345` | The restore script no longer fails when its output is logged. The test-company script can copy all masters and reads passwords from env. |
| backend | `2b88e80` | Test: an invalid customer GSTIN counts as none (not printed; no IGST). The behaviour was already right. |
| backend | `dbcadc5` | Admin and login errors in plain words: "This device is already approved for this company.", "Company is required.", "Device ID is required." Status codes and fields are unchanged; billing-software messages are untouched. |
| ezbiz | `07cca11` | Settings test prints: the sample tax invoice is no longer 1 paisa off, the cut test fits 58 mm, and image-mode logos keep their greys. |
| ezbiz | `4ac0e4f` | The empty-cart message scrolls instead of overflowing. |
| ezbiz | `35e294b` | The bill prints a customer GSTIN only when it has the GSTIN shape. |
| ezbiz | `918ff26` | While searching with the keyboard open, the customer card collapses to a one-line bar (order and edit pages). |
| ezbiz | `5dab3c6` | The payment sheet scrolls above a tall keyboard. |
| whitelist_admin | `84d783d` | Sign-in failure in plain words. |

**Still open for the owner:**
- ~~**Printed rate on N/C bills:**~~ **Closed (2026-12-05):** the owner decided the printed rate stays at two decimals (for example 2 × 100.00 = 200.01 when the stored rate is unrounded). No change.
- **Item code 821** (110111) has tax 185, probably meant to be 18.5.

## 9. Redesign 1.3.0 (ezbiz `feat/redesign`, not merged; waiting for the owner)

UI only: money logic, API calls, printing bytes, `device_id_v1`, app id and signing are unchanged. The old UI is kept on `ui/legacy` / tag `ui-legacy-v1.2.0` (`ezbiz/docs/redesign/ROLLBACK_UI.md`).

| Repo | What |
|---|---|
| backend | `GET /insights` (new, app-only, additive; merged with `696eb61`). Tests cover orders-only, bills-only and both-module companies; another company's data never appears. |
| backend | E2E runs: offline packages, cold boot, one retry when the adb link drops or a phase is stuck for 20 minutes. |
| ezbiz | New look (tokens, components, Home dashboard, Insights, History, item sheet, swipe to save, receipt card). |
| ezbiz | No videos anywhere: illustration slots use stills with light code motion; reduce motion shows the still only. |
| ezbiz | Text/background contrast meets WCAG (246 pairs tested); seven token colours darkened slightly. |
| ezbiz | Per-ABI APKs keep one versionCode (opt-in Gradle splits; see RELEASE.md step 7). |
| ezbiz | Two cart-view overflows at text scale 1.3 with the keyboard open (360 x 640 dp), fixed with a widget test. |

**Still open for the owner:**
- **Item 821's tax of 185**: unchanged from section 8. (The printed-rate item is closed: two decimals, owner decision.)

## 10. Order date and time in IST (2026-12-05)

The owner confirmed the billing program needs no change.

- **Bug:** new orders stored `ord_date` as the UTC date and `ord_time` in the server's time zone (UTC in production). Orders placed 00:00–05:30 IST got the previous day's date and a time 5½ h behind.
- **Fix:** `services/orderService.js` now uses the same IST helper as bills (`istDateTime`). The strings keep their format (`YYYY-MM-DD`, `HH:MM:SS`), so the response shapes are unchanged. `createdAt` / `updatedAt` are unchanged. Order lines take the master's date.
- **Other date sources checked:** bills already used IST (date, time and the FY label, with its 1 April boundary). `/insights` groups by `createdAt` in IST. The order PDF prints the stored strings. The app only sends `ord_date`/`ord_time` back on an edit, and those are the server's own stored values. The app's history filter uses phone-local (IST) dates, which now match.
- **Tests:** `tests/api/order-date-ist.test.js` covers orders at 23:59, 00:01, 05:29 and 05:31 IST, with the server in UTC and in Asia/Kolkata. It checks the master, the lines, `GET /orders/:no`, `/pull-ordermast` and the `/order-reports` date filter. The bill FY-boundary test also checks `bill_time`.
- **Old records:** left unchanged. In the local copy of the 2026-12-01 dump, 1 of 1,262 orders has an `ord_date` that differs from the IST date of its `createdAt`, and it matches the UTC date.
- **E2E** (`run-20261205-173800`): API 16/16, phone 51 + 27 + 27, PDFs 6/6, admin 9/9, printer 14/14. In phase C, `flutter drive` stalled for 20 minutes before the app started (the same start-up stall as `122051`); the watchdog stopped it and the retry passed.
