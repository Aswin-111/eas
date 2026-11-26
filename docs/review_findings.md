# Independent review of `fix/edit-amount-audit`

Three fresh subagents, none of which wrote any of the changes, reviewed `git diff main...fix/edit-amount-audit`, read-only:
1. backend money and orders;
2. backend auth, billing guard and sync;
3. both apps.

Each finding needed evidence: file:line, the quoted code, and a concrete failing scenario. Most backend findings were confirmed with throwaway probes against an in-memory Mongo. Each confirmed finding was then fixed with a test that failed first. Line numbers refer to the reviewed commit.

## Backend: money and orders

| ID | Sev | Evidence | Why it fails | Status / test |
|---|---|---|---|---|
| RM1 | High | `utils/money.js:136` `if (!(out.qty > 0)) return { error: … }` | The **old APK** sends `qty: 0` for a free-only line (qty 0, free 5), and main saved it. The branch rejected the whole order with 400 | **Fixed**: qty 0 is accepted as a zero-amount line; negatives are still rejected. `tests/api/review-money.test.js` "RM1" ×3; vector "free-only line qty 0" |
| RM2 | Medium | `services/orderService.js:281` header filter `{ _id, edit_lock: lockId }` with no billed check | If VB6 marked the order billed between the line rewrite and the header update, the billed order was changed (probe: billed at 42, header ended `Y / 210`) | **Fixed**: the filter adds `status_flag: {$ne:"Y"}`; on a miss the old lines are restored and 409 "Already billed" is returned. Test "RM2" |
| RM3 | Medium | `orderService.js:305` `restoreOld()` after `matchedCount !== 1` | Once the 30 s lock expired and device B took over, A's restore wiped B's lines (header 350 / 2 lines, actual line 42) | **Fixed**: lines are restored only while the lock is still ours, checked with `OrdMast.exists({_id, edit_lock})`. Test "RM3" |
| RM4 | Low | `money.js:31` `>= 1e15` RangeError | Rate 1e9 × qty 1e7 passed validation, then crashed with a 500 | **Fixed**: line amount capped at ₹1e11, which returns 400. Test "RM4" + unit boundary |
| RM5 | Low | `cust.controller.js` update-order-status accepts only N/Y | main stored any flag. If VB6 ever sends another letter, it would now get 400 | **Kept** (owner decision from the previous run). Listed in the manual steps: confirm VB6 sends only N/Y |
| RM6 | Low | `orderService.js:156` sets `trx_disc` on create | main didn't. If VB6 bills total − `trx_disc`, discounted orders would bill low | **Fixed**: create no longer sets `trx_disc`, as on main. Edit still sets it, as on main. Test "RM6" |
| RM7 | Low | `setBillRenderer` is exported for tests | Not reachable over HTTP. It is dependency injection, not an `if (isTest)` branch | **Dropped**: no failing scenario. Real PDFKit and HTML paths are now tested directly (`tests/unit/bill.test.js`) |

## Backend: auth, billing guard, sync

| ID | Sev | Evidence | Why it fails | Status / test |
|---|---|---|---|---|
| RA1 | High | `middleware/loginLimiter.js:143` key `` `${req.ip}|${name}` `` | A 2 MB `user_name` kept for 15 min per failed login. 100 requests held 213 MB, so about 1,000 would crash the API (no account needed) | **Fixed**: the key is ip + sha256(name)[0:32]; hard cap of 50,000 keys, oldest evicted; user_name/password over 200 chars → 400 before any DB query. `tests/unit/login-limiter.test.js`, `tests/api/review-auth-fixes.test.js` "RA1" |
| RA2 | Medium | `createApp.js:20` `trust proxy = TRUST_PROXY ?? 1` | If port 8080 is reachable directly, a spoofed `X-Forwarded-For` rotates the limiter key | **Dropped as by design** (trust proxy was specified). Mitigated in deployment: bind or firewall 8080 to localhost, and have nginx use `$proxy_add_x_forwarded_for` (manual step) |
| RA3 | Medium | `controllers/auth.controller.js:150` `if (matches.length > 1) return 409` | The same username and password in two companies locked VB6 out of `/billing-admin-sec`; main logged in to the first match | **Fixed**: optional body `comp_code` on both logins. `/billing-admin-sec` without it goes back to main's first-match (natural order) and logs one line. `/login` keeps 409 after device filtering (owner decision). Tests "RA3" ×5 |
| RA4 | Low-Med | `createApp.js:8` exact-case `BIG_BODY_PATHS.has(req.path)` | `/Sync-ItemMast/` with a 4 MB body got 413 (main allowed 40 MB) | **Fixed**: path is lowercased and trailing slashes are stripped before the size choice. Test "RA4" |
| RA5 | Low | `middleware/billingGuard.js:30` unbounded recursion + `JSON.stringify` | A deeply nested `comp_code` gave a 500 even in log mode | **Fixed**: depth limit 4, non-scalar values become a fixed marker, try/catch. Log mode = normal handler status; enforce mode = 403. Tests "RA5" ×4 |
| RA6 | Low | limiter key vs `credential()` | A numeric `user_name` got double the attempts | **Fixed**: shared `utils/credential.js`. Test "alternating 1234 and '1234' hits 429" |
| RA7 | Low | `auth.controller.js:88-100` | An admin name with a wrong password ran 2 bcrypt checks, an unknown name 1, so admin usernames could be found by timing | **Fixed**: 2 bcrypt compares in every failure case (was 1/2/1). Test counts compares |
| RA8 | Low | `queues/itemSyncQueue.js:36` once-listeners never removed | Listeners leak while Redis is down | **Fixed**: listeners removed in `finally`. Test "repeated failed checks do not pile up listeners" (old code grew 3 → 22) |
| RA9 | Info | `/deletecompmast`, `/deleteitemmast` always check the company | The only check that changes VB6 behaviour in log mode | **Kept**, intended. Manual step: confirm VB6 sends its own comp_code in the same format |

## Apps

| ID | Sev | Evidence | Why it fails | Status / test |
|---|---|---|---|---|
| RP1 | Medium | `ezbiz/lib/pages/userdetail.dart` Retry SnackBar → `_placeOrderAndGetPdf` with no `mounted` check | Retry tapped after leaving the page threw setState-after-dispose, or resubmitted a discarded cart | **Fixed** (ezbiz `0ab1b75`): early return when unmounted; the Retry SnackBar is hidden on dispose. Widget test "Retry SnackBar is hidden when the cart page is popped" |
| RP2 | Medium | `order_submitter.dart` CartDraft matched only on `custCode` | A draft from company X / user A could be restored into company Y / user B on a shared phone | **Fixed**: the draft stores comp_code + user_id; `CartDraft.loadFor` needs all three to match; explicit logout clears it; the 401 path keeps it. 6 tests in `test/review_fixes_test.dart` |
| RP3 | Low | `order_submitter.dart:68` id reset before the PDF is saved | A failed PDF save, then Retry, created a duplicate order | **Fixed**: the id is reset only by `markCompleted()`, after the PDF is saved and the cart cleared. Test "client_order_id is kept until markCompleted" |
| RP4 | Low | `ezbiz/test/edit_amount_test.dart` compares two functions that share code | The test could not fail while the cart used its own private maths | **Fixed by B**: the cart now uses `cart_formulas.cartDialogTexts`, and `test/cart_reopen_test.dart` exercises the real dialog logic |
| RP5 | Low | `test/order_detail_test.dart:76` only asserts `%` is absent | Would pass even if the summary never rendered | **Fixed**: the test now also asserts ₹1.50 / ₹2.00 / ₹0.00 are shown |
| RP6 | Info | `order_detail.dart:553` `"₹$tax"` | Showed "₹12.3" | **Fixed**: two decimals (display only). Covered by the RP5 test |
| RP7 | Low | `whitelist_admin/lib/services/api_service.dart` `_send` | A TLS `HandshakeException` showed raw exception text | **Fixed** (whitelist_admin `b845090`): Socket/Handshake errors give a friendly message; any other error gives a generic one (debug log only). 3 tests |
| RP8 | Info | `edit_order_page.dart:158` catch-all | Every error was shown as "Can't reach the server", hiding real bugs | **Fixed**: the network message only for ApiException; otherwise a generic message (debug log only). 2 tests on `editSaveErrorMessage` |

## Other finding from the coverage work
- `getOrderReports`: when the customer isn't in CustMast, `cust_name` is missing from the row instead of falling back to `act_name`. This is pre-existing behaviour and doesn't affect money. **Not fixed**; listed in `fix_report.md` §4.
