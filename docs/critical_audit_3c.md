# Critical audit 3c: real-data JSON parsing and paginated lists

Scope: the sales app `ezbiz/` (branch `fix/critical-audit`) and the admin app `whitelist_admin/`.
The audit covers every place either app reads server JSON, plus real screens driven with production-shaped data:

- the customer list: 1,600 customers, some with empty or missing names and numeric phones;
- order history: 1,300 orders whose totals mix int and double, plus the subtotal count;
- search combined with paging, refresh, errors and stalled requests.

**Line numbers** refer to `3b6a852`, the HEAD when the audit started. During the audit, the other engineer's in-progress work landed as `4021fc2` ("Parse server numbers tolerantly so list rows never blank"). The "WT" column shows what that commit already fixes, measured by running the same tests against it. It changes `customer_list.dart`, `order_history.dart` (one import line, so +1 from `:4` on), `stock.dart`, `userdetail.dart`, `edit_order_page.dart`, `shop_item.dart` and `shop_details_response.dart`, and adds `helper/num_parse.dart`.

**Not re-reported (already being fixed):**
- `stock.dart` passes raw `item['item_qty']` into `ShopItemCard`'s `int stock`.
- `order_history.dart:230-236` uses `as int`.
- `shop_details_response.dart` uses `as num?`.

**Tests:**
- `ezbiz/test/prod_lists_extra_test.dart`, with helpers in `ezbiz/test/support/prod_lists.dart`. It reuses `prod_data.dart`'s `prodItem`, `wire`, `shopDetailsPage` and `mockApi`.
- `whitelist_admin/test/prod_data_test.dart`, which reuses `support/fake_backend.dart`.

| Suite | `3b6a852` | `4021fc2` (WT) |
|---|---|---|
| ezbiz `prod_lists_extra_test.dart` (21 tests) | 19 fail, 2 pass | 15 fail, 6 pass |
| whitelist_admin `prod_data_test.dart` (9 tests) | 6 fail, 3 pass | (lib unchanged) |

## Key facts behind the severities

1. **A row that throws is not just blank. It is a 100,000 px blank block.**
   - `SliverChildBuilderDelegate` catches the exception and builds an `ErrorWidget`.
   - In a vertical list, `RenderErrorBox` sizes itself to `constraints.constrain(Size(100000, 100000))`.
   - In release builds this is a grey box about 150 phone screens tall, so one bad row makes everything after it practically unreachable.
   - Measured in the 1,600-customer walk: 64 such rows (6.4 M px). The walk could not get past them, reaching 784 of 1,600.
2. **The backend sorts customers with empty or missing names first** (`cust.controller.js:220`, case-insensitive `cust_name`). The rows that crash are therefore the first rows of page 1.
   - The customer sync's zod schema makes `cust_name` optional (`cust.controller.js:67`).
   - Its upsert uses `$set` without validators.
   - So `""` and missing names do occur.
3. **`/allcust` keeps non-string types.**
   - It uses `.lean()` and `cust_phone || "N/A"`, so a phone stored as a number reaches the app as an `int`.
   - `old_bal` arrives as `Old_bal ?? 0`, int or double. The app never reads it, so it carries no risk today.
4. **How each screen gets its HTTP client:**

| Screen | Endpoint | Client | Injectable | Timeout | 401 handling |
|---|---|---|---|---|---|
| `pages/home.dart:154` | GET /allcust | top-level `http.get` | no | none | manual |
| `pages/order_history.dart:214` | GET /order-reports | top-level `http.get` | no | none | manual |
| `pages/create_cus.dart:52` | POST /create-customer | top-level `http.post` | no | none | **none** (shows "Failed to create customer") |
| `pages/stock.dart:114` (HEAD) | POST /shopdetails | top-level `http.post` | no | none | manual (WT moves it to ApiClient) |
| `userdetail.dart`, `edit_order_page.dart`, `order_detail.dart`, login | various | `ApiClient` (`api` param / `.shared`) | yes | 20 s / 60 s | central |
| whitelist_admin `ApiService` | all | injected `http.Client` | yes | 20 s | central |

   - `home.dart` and `order_history.dart` cannot be injected, so the tests drive them through `http.runWithClient` (see `FakeHttp` in `test/support/prod_lists.dart`).
   - That is a test-only workaround. The fix is an `api` parameter like the other pages have.

## Proposed common fix: one tolerant parser

Use a single helper everywhere, with nothing else touching raw JSON. WT has started one as `lib/helper/num_parse.dart`:

- `asDouble(Object?)`: any num → double, numeric strings parsed, null or garbage → 0.
- `asInt`: the same, but returns an int.
- `asText(Object?)`: `toString().trim()`; null → `''`.
- `initialOf(Object?)`: first letter, or `'?'`.
- `qtyText(Object?)`: 12.5 → `12.5`, 25 → `25`.

Add a display variant, `moneyText(Object?)`, which returns `'—'` when the value is null or not numeric. Never cast server values with `as int/double/String`, and never pass `map['x']` (or `map['x'] ?? 0`) straight into a typed parameter.

For lists, use a **request generation token**:

```dart
final gen = ++_gen;
final res = await ...;
if (!mounted || gen != _gen) return; // drop stale responses
```

Increment `_gen` in every refresh, search and filter change.

---

## Findings

### 3c-1: Customer row with empty or missing `cust_name` renders as a 100k-px blank block
- **Severity:** Critical.
- **Where:** `ezbiz/lib/HomeWidgets/customer_list.dart:99`, `user['cust_name'][0]`. `:116`, `Text(user['cust_name'])`, also throws on null.
- **Trigger:**
  - `"cust_name": ""` → `RangeError (index): Valid value range is empty: 0`.
  - Key missing or null → `NoSuchMethodError: '[]' was called on null`.
- **Impact:**
  - The backend sorts these rows first, so the top of the customer list is blank.
  - Every real customer sits millions of pixels down, and the list cannot be scrolled to the end.
- **Fix:** `initialOf(user['cust_name'])`, and `asText(user['cust_name'], fallback: '—')` for the title.
- **Tests:**
  - `customers: row with empty cust_name "" renders`
  - `customers: row with missing cust_name renders`
  - `customers: 1,600 production customers scroll to the end with no blank rows`
- **WT:** fixed (all three pass).

### 3c-2: Customer row with a numeric `cust_phone` (or other non-String field) renders blank
- **Severity:** Critical.
- **Where:** `customer_list.dart:171`, `Text(user['cust_phone'])`. The same pattern appears at `:143` (`cust_address`) and `:187` (`CustTypeBox(custType: user['cust_type'])`, a `String` parameter).
- **Trigger:** `"cust_phone": 9000000005` (an int on the wire) → `type 'int' is not a subtype of type 'String'`.
- **Impact:** the row becomes a 100k-px block. In the test data it is every 5th row, so the list is unusable.
- **Fix:** `asText(...)` for every field, and `asText(user['cust_type'], fallback: 'R')`.
- **Tests:** `customers: row with numeric cust_phone renders the number`, plus the 1,600-customer walk.
- **WT:** fixed.

### 3c-3: Opening a customer whose phone is numeric gives a blank order page
- **Severity:** High.
- **Where:**
  - `ezbiz/lib/pages/userdetail.dart:698-700`: `CustomerInfoCard(custName: userData['cust_name'] ?? '', custAddress: ..., custPhone: userData['cust_phone'] ?? '')`, which are typed `String` parameters.
  - `:656` has the same pattern for the AppBar title: `Text(userData['cust_name'] ?? 'Customer Details')`.
- **Trigger:** `cust_phone: 9000000005` (int) → `_UserDetailsPageState._buildBody` throws `type 'int' is not a subtype of type 'String'`.
- **Impact:** the whole page's build fails, so no order can be taken for that customer.
  - Once 3c-2 is fixed, the row is tappable and this becomes the next crash.
  - The order payload at `:318-323` already uses `.toString()`, so only the UI is affected.
- **Fix:** `asText(widget.userData['cust_phone'])` and the same for name and address. Use `'—'` when empty.
- **Test:** `customer page: numeric cust_phone from /allcust renders the customer card`.
- **WT:** not fixed.

### 3c-4: Customer search, area change or refresh while a page is in flight mixes stale rows and duplicates
- **Severity:** High.
- **Where:** `ezbiz/lib/pages/home.dart:107-120` (`_refreshAndFetchFirstPage`) and `:127-216` (`_fetchPage`).
  - Every response is appended (`_users.addAll`, `:188`) and sets `_page`, whichever request it belongs to.
  - The refresh does not cancel or ignore requests already in flight.
- **Triggers:**
  - Scroll to page 2 (slow), then type "apollo": the unfiltered page 2 is appended to the "apollo" results ("ANNAI BALAJI STORES 102", ...).
  - Type "ap" (slow), then "apollo" (fast): both result sets appear, with 8 duplicates.
  - Area changes and `onCustomerCreated` follow the same path.
- **Fix:** a request generation token, so stale responses are dropped and `_isPageLoading` is cleared only for the current generation.
- **Tests:**
  - `customers: search typed while the next page is in flight never shows stale rows`
  - `customers: out-of-order search responses (ap slow, apollo fast) show only apollo results`
- **WT:** not fixed.

### 3c-5: Order history refresh or status filter while a page is in flight duplicates or mixes orders
- **Severity:** High.
- **Where:** `ezbiz/lib/pages/order_history.dart:175-196` (`_refresh` clears the list but not in-flight requests) and `:207-253` (`_fetchPage` appends and sets `_page` from any response).
- **Triggers:**
  - Next page in flight, then tap Refresh (or pull): the list becomes `89995..89991, 90000, 89999, ...`. The stale page 2 is shown first, then page 2 is fetched again, giving 65 rows for 60 orders.
  - Next page of "All" in flight, then tap "Billed": 3 non-billed orders appear in the Billed list.
- **Fix:** a generation token. Also take `_page` from the request, not from `pagination.page` of a possibly stale response.
- **Tests:**
  - `orders: refresh while the next page is in flight leaves no duplicates or reordering`
  - `orders: status filter change while a page is in flight shows only the new filter`
- **WT:** not fixed.

### 3c-6: Raw `http` calls have no timeout and cannot be injected, so a stalled request spins forever
- **Severity:** High.
- **Where:** `home.dart:154`, `order_history.dart:214`, `create_cus.dart:52`. Also `stock.dart:114` at HEAD; WT moves it to `ApiClient`.
- **Trigger:** a request that never answers (captive portal, dead connection):
  - The initial load shows `ListLoading` forever.
  - A stalled next page leaves `_isPageLoading == true` forever, so `_fetchNextPage` never runs again and the list cannot reach its end.
  - Pull-to-refresh on order history awaits the hung future, so its spinner never stops.
- **Also:** `create_cus.dart` treats 401 as a generic error ("Exception: Failed to create customer") and never routes to login.
- **Fix:** give `UserDataPage`, `OrderHistoryPage` and `CreateCustomerPage` an `ApiClient? api` parameter, like `UserDetailsPage`. Use `_api.get/post`, which gives the 20 s timeout, `ApiException` and central 401 handling. Show `kCantReachServer` with a Retry button.
- **Tests:**
  - `customers: a stalled /allcust request times out and leaves the screen usable`
  - `orders: a stalled /order-reports request times out`
  - No test for `create_cus` (not injectable, and not a list).
- **WT:** not fixed.

### 3c-7: Customer page-1 failure renders an empty list with no message or retry
- **Severity:** High (a blank list).
- **Where:** `home.dart:208-212`. A non-200 status throws, `catch` only `print`s in debug, and the list shows "0 Results" with nothing in it. Network errors (`ClientException`) take the same path.
- **Trigger:** `/allcust` → 500, or any socket error.
- **Impact:**
  - The rep sees "no customers" with no way to retry except typing in search.
  - A failure on a later page leaves `_hasMore` true but is silent.
- **Fix:** keep the error in state and show an error row with Retry. Keep already-loaded rows when a later page fails.
- **Test:** `customers: page-1 server error shows an error with retry, not an empty list`.
- **WT:** not fixed.

### 3c-8: Order history shows an error as "No matching orders"
- **Severity:** Medium.
- **Where:** `order_history.dart:245-250`, where a non-200 status shows only a snackbar with the raw body (`"Failed: 500 - {...}"`). Then `:870-899` renders the empty state "No matching orders / Change the status or date filters".
- **Trigger:** `/order-reports` → 500, or a network error.
- **Impact:** wrong data: the rep is told they have no orders.
- **Fix:** an error state with Retry, distinct from the empty state, and no raw body in the UI.
- **Test:** `orders: a server error is shown as an error, not "No matching orders"`.
- **WT:** not fixed.

### 3c-9: The "N Results" badge shows loaded rows, not the server total
- **Severity:** Medium.
- **Where:** `home.dart:47` (`_filteredResultsCount => _users.length`), displayed at `:302`.
- **Trigger:** 1,600 customers. The badge shows "8 Results" and grows as the user scrolls. `/allcust` already returns `total`.
- **Fix:** store `asInt(jsonData['total'], fallback: _users.length)` from the current generation's page 1 and display that.
- **Test:** `customers: results badge shows the server total, not the loaded count`.
- **WT:** not fixed.

### 3c-10: Fractional and negative-fractional stock is truncated in the catalogue
- **Severity:** Medium (wrong stock shown).
- **Where:**
  - `userdetail.dart:250` and `edit_order_page.dart:335` normalise `'item_qty': _asInt(item['item_qty'])`, which truncates.
  - `userdetail.dart:795` and `edit_order_page.dart:779` use `final int stock = _asInt(...)`, and `ShopItemCard.stock` is an `int` at HEAD.
  - `cart_formulas.dart:123,147` (`_toInt`) and `edit_order_page.dart:455,542` have the same problem in the item dialog.
- **Trigger:** `item_qty: 12.5` → "Stock: 12"; `-2.25` → "Stock: -2".
- **WT:** still fails. The card now takes a `num` and the render uses `asDouble`, but the normalisation at `:250` and `:335` still truncates first.
- **Fix:** normalise with `asDouble`, display with `qtyText`, and keep the dialog's `'stock'` text as `qtyText`.
- **Test:** `catalogue: fractional stock 12.5 / -2.25 is shown as is, not truncated`.

### 3c-11: The customer list has no pull-to-refresh
- **Severity:** Low.
- **Where:** `home.dart:314-345`. There is no `RefreshIndicator`. The only ways to reload are search, area or the create-customer callback.
- **Fix:** wrap `CustomerList` in a `RefreshIndicator(onRefresh: _refreshAndFetchFirstPage)`. Keep the old rows visible until page 1 arrives, together with 3c-4.
- **Test:** `customers: pull-to-refresh reloads page 1 without blanking or duplicating`.
- **WT:** not fixed.

### 3c-12: Order history cannot be pulled to refresh when it is empty
- **Severity:** Low.
- **Where:** `order_history.dart:870-899`. The empty state is a non-scrollable `Center`, so the `RefreshIndicator` never fires. After an error (3c-8) the only recovery is the AppBar icon.
- **Fix:** render the empty and error states inside a `ListView(physics: AlwaysScrollableScrollPhysics())`.
- **Test:** `orders: pull-to-refresh works on an empty result`.
- **WT:** not fixed.

### 3c-13: An order with a missing total shows "₹0"
- **Severity:** Low.
- **Where:** `order_history.dart:488-489` (`o["trx_total"] ?? 0`, then `_formatMoney` → "₹0"). The same `?? 0` pattern sits behind the subtotal at `:234-235`.
- **Trigger:** `trx_total` or `trx_netamount` absent or null.
- **Fix:** `moneyText(o['trx_total'])`, which returns `'—'` for null or garbage.
- **Test:** `orders: an order with no trx_total shows — instead of ₹0`.
- **WT:** `asDouble(null)` → `0` still shows ₹0, so not fixed.

### 3c-14: On the edit-order page, an existing line's "Stock" field shows the ordered quantity
- **Severity:** Low (wrong data).
- **Where:** `edit_order_page.dart:505`, where `_mapOrderItemToEditable` sets `'item_qty': qty`. Order lines carry no stock.
- **Trigger:** a line with qty 3 for an item whose catalogue stock is 120 → the dialog shows Stock "3".
- **Fix:** take the stock from the loaded catalogue item when available, else show `'—'`.
- **Test:** `edit-order: existing line dialog shows catalogue stock, not the ordered qty`.
- **WT:** not fixed.

### 3c-15 (backend): `/allcust` pages a non-unique sort key
- **Severity:** Medium (latent).
- **Where:** `backend/controllers/cust.controller.js:220`, `.sort({ cust_name: 1 }).skip().limit()`. Also `:1571` (`/admin/allcust`).
- **Problem:**
  - Names are not unique, and many are `""` or missing.
  - MongoDB does not guarantee a stable order among equal keys across separate skip/limit queries; the docs say to add a unique field.
  - A plan change or an in-memory sort can then duplicate or skip customers across pages.
  - The app's fake server breaks ties deterministically, so no Flutter test can expose this.
- **Fix:** `.sort({ cust_name: 1, _id: 1 })`, and add `_id` to the collated `comp_code_1_cust_name_1_ci` index.
- **Test:** a backend test that pages 1,600 customers with duplicate and empty names and checks the union equals the set (not written; outside the files this audit may create).

### 3c-16: In debug builds, `_fetchNextPage` can be silently skipped (note)
- **Severity:** Low (debug only).
- **Where:** `home.dart:319-326` calls `_fetchNextPage` from a `ScrollNotification`, and `_fetchPage` then calls `setState` synchronously (`:129`).
- **Problem:** a notification dispatched during layout (offset correction, seen around 3c-1's 100k blocks) makes `setState` assert "Build scheduled during frame". The `catch` at `:211` swallows it and that page request is skipped. Release builds do not assert.
- **Fix:** trigger paging from a `ScrollController` listener, or defer with `addPostFrameCallback`.
- **Test:** no test of its own. It was observed in the walk log (`Error fetching page 11: Build scheduled during frame.`).

### 3c-17 (admin): Company search shows the results of an older query
- **Severity:** Medium.
- **Where:** `whitelist_admin/lib/screens/compcodes_screen.dart:38-55`. `_load` has no generation guard, so the last response to arrive wins.
- **Trigger:** type "1" (slow response), then "11" (fast). The list ends up showing all codes containing "1" ("Company 100000", "Company 012", ...).
- **Fix:** a generation token in `_load`.
- **Test:** `CompCodesScreen out-of-order search responses (1 slow, 11 fast) show only the 11 results`.

### 3c-18 (admin): Tapping or moving the cursor in the search box reloads the list
- **Severity:** Low.
- **Where:** `compcodes_screen.dart:30-36`. `_searchCtrl.addListener` fires on selection and focus changes, not only on text changes.
- **Trigger:** tapping the search box sends a second identical `/admin/compcodes` request, and the list is replaced by a spinner (3c-19).
- **Fix:** use the field's `onChanged`, or compare against the last searched text before calling `_load`.
- **Test:** `CompCodesScreen tapping the search box does not reload the list`.

### 3c-19 (admin): Any reload blanks the list
- **Severity:** Low.
- **Where:** `compcodes_screen.dart:39-41,109-111` and `device_list_screen.dart:34-36,205-207`. `_loading = true` swaps the whole list for a centred spinner, even during pull-to-refresh. A failed refresh then replaces good data with the error view.
- **Fix:** show the full-screen spinner only when the list is empty; otherwise keep the rows and rely on the `RefreshIndicator`. On error, keep the rows and show a snackbar.
- **Test:** `CompCodesScreen pull-to-refresh keeps the list on screen while reloading`.

### 3c-20 (admin): Response-shape drift surfaces as raw Dart errors
- **Severity:** Low.
- **Where:** `whitelist_admin/lib/services/api_service.dart:173`, `:187-188`, `:206` and `:218`. `data['data'] as List?`, `e as Map<String, dynamic>` and `data['data'] as Map<String, dynamic>` run outside `_send`'s error mapping.
- **Trigger:** a 200 whose body is a JSON array, a `null` row, or a 200 or 201 without `data`. The screen then shows text such as `type 'String' is not a subtype of type 'int' of 'index'`.
- **Fix:** type-check the shape (`data is Map`, `row is Map`) and throw `ApiException(res.statusCode, "Unexpected response from server.")`.
- **Tests:**
  - `a 200 whose body is not an object throws ApiException, not a raw TypeError`
  - `a device list with a null row throws ApiException, not a raw cast error`

### 3c-21 (admin): A device saved without a label shows a blank title
- **Severity:** Low.
- **Where:** `whitelist_admin/lib/screens/device_list_screen.dart:310-311`. The schema default is `label: ""` (`models/WhitelistedDevice.js`). The same applies to the detail screen title (`device_detail_screen.dart:115`).
- **Fix:** display `label.isEmpty ? '—' : label`, or "Unnamed device".
- **Test:** `DeviceListScreen device saved without a label shows a placeholder, not a blank title`.

---

## Checked and OK

- **Order history, 1,300 orders:** int/double totals, `₹#,##0.##` formatting, subtotal count over non-cancelled orders, and paging to the last order with no duplicates all work at HEAD. Test: `orders: 1,300 production orders scroll to the end; subtotal count and totals` (passes).
- **Customer search paging:** "stores 1", about 700 matches, pages to the end in server order with no duplicates. Test: `customers: search pages through every match with no duplicates` (passes).
- **1,600-customer walk (WT):** once 3c-1 and 3c-2 are fixed, the walk reaches all 1,600 with no duplicates or gaps.
- **`order_detail.dart`:** every customer and item field uses `?.toString() ?? "-"`, and the summary uses `fixed2`. Covered by the existing `order_detail_test.dart`.
- **`login.dart`:** the user fields are stored with `?.toString()`.
- **Admin:** 300 company codes (numeric-looking strings) and 120 production device rows render in full. `Device.fromJson` is null-tolerant, and `_formatCreatedAt` falls back to `'—'` or the raw value.
- **`old_bal`:** never read by either app.

## Test notes

- **Text scaling:** the tests scale text by 0.55. The test font draws glyphs 1 em wide, which would otherwise overflow `home.dart:281` ("All Customers  N Results") and `order_history.dart:734`. Those overflows are test artefacts and are not reported.
- **Phone size:** 390×844, giving 8 customers or 5 orders per page.
- **Blank rows:** detected through `ErrorWidget` and its `IndexedSemantics` index, plus captured `FlutterError`s. Walks step past `ErrorWidget` rows so paging can still be measured.
