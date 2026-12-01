# Critical audit 3b: money consistency across the backend

**Branch:** `fix/critical-audit` (working tree at `22ebf7b` plus another engineer's uncommitted `routes/index.js` change). The audit is read-only. The only new files are `tests/api/money-consistency.test.js` and this document. Line numbers refer to the working tree on 2026-12-01.

**Reference formula:** `utils/money.js`, the app cart formula. Each line is rounded with `toFixed(2)`, converted to integer paise, and lines are summed in paise. Cess and free quantity are never charged.

**Run it:** `npx vitest run tests/api/money-consistency.test.js`
- The seed is fixed at `20261201` and is logged. Override it with `MONEY_SEED=<n>`.
- Redis/queue is mocked as in `billing-integration.test.js`. MongoDB is the in-memory server.
- Result: **12 passed, 4 failed**. Each failing test is a finding, listed below. Seeds 1, 42, 777 and 99991 give the same pass/fail split.

## What was checked

24 random carts were generated, with 1–8 lines each:
- Prices: whole numbers (80, 150, 1000, …) and 1–2 dp values (12.5, 1.3, 84.75, 99.99, random x.yy).
- Tax: 0/5/12/18/28 %.
- Discount: 0–50 %, including 2.5, 12.5, 33.33 and random 2 dp values.
- Quantity: whole numbers and fractions (0.1, 0.25, 0.3, 1.2, 1.5, 2.25, 12.5).
- Free quantity: 0–5.
- Cess: 0/0.65/1/3/12/22/60 %. It is sent but never charged.

Request bodies match what the app sends:
- Create: `collectCartLine`, plus `item_cess`.
- Edit: `edit_order_page.dart` built from GET. Every third re-save uses the old-APK shape with no `free`/`offer`/`uom`/`hsn`.

Some orders were then set to `Y` and some to `C`. Every comparison is exact: `Object.is` on the double, so float noise such as 3.3000000000000003 counts as a mismatch, not just a 1-paisa difference.

| Surface | Result | Test |
|---|---|---|
| utils/money.js line total vs the app-cart `subtotal` (Dart `toStringAsFixed(2)`) | agree | 0 |
| POST /orders → `OrdMast.trx_total` / `trx_netamount`; OrdTrxfile `trx_total`, qty, price, tax, disc, cess, free, `item_netrate`; Σ lines = header in paise | agree | 1 |
| PDF renderer input (`stubPdf` `ordMast` / `trxItems`) | agree | 2 |
| `generateHTMLBill`: every printed qty / MRP / rate / tax / disc / subtotal, the Total and Net; Σ printed subtotals = printed Total | agree (but see **3b-4**) | 3 |
| PDFKit fallback (`compress:false`): line subtotals and total are printed | agree | 3b |
| GET /orders/:n: totals, items (total, price, qty, tax, discount, cess, free, netrate), `computed_summary` (subtotal = trx_total, taxable, tax, discount, taxable + tax = subtotal in paise, Σ items = total) | agree (but see **3b-2**, and **3b-3** for legacy orders) | 4 |
| GET /order-reports: rows; `subtotal` = paise sum of non-C orders; filters pending / billed / `C` / `N,C` / `Y,N` | agree | 5 |
| GET /pull-ordermast, default and `extended=1`: header, `trx_files`, Σ = header, `item_free` hidden or shown | agree (but see **3b-1**) | 6 |
| GET /pull-ordertrxfile, default and `extended=1`: lines and embedded `order_mast` | agree | 7 |
| GET /pending-orders, default and `extended=1`: only N, totals | agree | 8 |
| PUT unchanged re-save (current app and old APK): every line money field is byte-identical, GET money is identical, all surfaces re-checked | agree (but see **3b-1**) | 9 |
| PUT with edited carts (qty / discount / price / free changed, lines removed and added): all surfaces re-checked against the reference | agree | 10 |
| Create path vs edit path for the same cart | **disagree: 3b-1** | 11 |

**Conclusion:** for orders created or edited on this branch, every amount a customer or the billing program sees agrees with the reference to the paisa, as the same double:
- bill (HTML and PDFKit), stored values, detail screen, reports, pulls, pending list;
- create and edit (unchanged or changed).

The findings are:
- 3b-1: one header field that differs between the create and edit paths.
- 3b-2: one non-money float sum in the detail summary.
- 3b-3: float-noise headers on legacy (pre-fix) orders.
- 3b-4: a misleading bill column label.

---

## Findings

### 3b-1: The same cart gives different header money depending on create vs edit (`trx_disc`)

- **Severity:** Low. It becomes **Medium if the billing program (VB6) reads `trx_disc`**; RM6 already called out "if VB6 bills total − trx_disc, discounted orders would bill low".
- **Evidence:**
  - `services/orderService.js:161`: create deliberately leaves `trx_disc` unset (RM6). Comment: "trx_disc is not set on create (same as main; VB6 reads this header)".
  - `services/orderService.js:303`: update always sets `trx_disc: fromPaise(order.disc_paise)`, the ex-tax rupee discount.
  - `controllers/cust.controller.js:162-168`: the default (base-shaped) billing projection does not hide `trx_disc`. So `/pull-ordermast`, `/pull-ordertrxfile` (`order_mast`) and `/pending-orders` return a header with `trx_disc` for edited orders and without it for created ones.
- **Effect:**
  - Re-saving an order **unchanged** in the app adds `trx_disc` (for example 111.09) to the header the billing program pulls.
  - A brand-new order with the identical cart has none.
  - `trx_total` and `trx_netamount` are identical, so the customer amount is not affected on our side. The billing program, however, receives two different header shapes and values for the same cart. The default pull returns 2 distinct header key sets.
- **Repro:**
  1. POST a cart with any discounted line.
  2. GET /orders/:n and PUT the same items back.
  3. POST the same cart again as a new order.
  4. `OrdMast.trx_disc` is a number on the first order and `undefined` on the second. `/pull-ordermast` shows the difference.
- **Proposed minimal fix** (no change to what a customer pays, because `trx_total` / `trx_netamount` are untouched): make both paths write the same header.
  - Recommended: delete line 303 (`trx_disc: …`) from `updateLocked`'s `$set`, so edits behave like create (RM6's chosen behaviour).
  - Orders already edited keep their stored `trx_disc`. If the VB6 developer confirms VB6 ignores `trx_disc`, that is harmless.
  - If VB6 *does* use it, do the opposite: set the same value on create. Confirm with the billing developer first.
- **Failing test:** `11. [3b-1] create path vs edit path for the same cart store identical OrdMast/OrdTrxfile money (and pull identical headers)`

### 3b-2: `computed_summary.total_qty` is a float sum (shown verbatim as "Total Items")

- **Severity:** Low. It is a quantity, not money, but it sits in the money summary and is visible to the rep.
- **Evidence:**
  - `services/orderService.js:362`: `total_qty += qty;` adds doubles.
  - `ezbiz/lib/pages/order_detail.dart:528` prints `summary["total_qty"]?.toString()` unformatted.
- **Effect:** quantities 1.1 kg + 2.2 kg give `total_qty: 3.3000000000000003`, and the detail screen shows "Total Items 3.3000000000000003". Amounts are unaffected, because line money is computed per line.
- **Repro:** POST a cart with two lines of qty 1.1 and 2.2, then GET /orders/:n. `computed_summary.total_qty` is 3.3000000000000003.
- **Proposed minimal fix:** in `summariseStoredLines`, return `total_qty: Number(total_qty.toFixed(6))`, or sum `Math.round(qty * 1e6)` and divide at the end. No money changes.
- **Failing test:** `12. [3b-2] GET computed_summary.total_qty is the exact decimal sum of the line quantities`. The deterministic part is the 1.1 + 2.2 cart; the random part passes for the default seed.

### 3b-3: Legacy orders (created on main before the fix) return a float-sum header, so totals ≠ computed_summary in the same response

- **Severity:** Low–Medium. It is visible on the detail screen for every un-edited pre-fix order whose line subtotals don't add up exactly in binary. Customer amounts are not changed: the paise value is the same.
- **Evidence:**
  - Main's create (`git show f7c64e5:controllers/cust.controller.js:962-965`) stored `trx_total = order_details.reduce((sum, item) => sum + Number(item.subtotal || 0), 0)`, a double sum. For example, subtotals 1.10 + 2.20 are stored as `3.3000000000000003`.
  - `controllers/cust.controller.js:686-687` (GET /orders/:n `totals`) returns `Number(order.trx_total)` raw.
  - `computed_summary.subtotal` (`orderService.summariseStoredLines`) is the paise sum, 3.3. So the same response says 3.3000000000000003 and 3.3.
  - The app prints the raw value: `ezbiz/lib/pages/order_detail.dart:792` `"₹${…["totals"]["trx_total"]}"` shows "₹3.3000000000000003". The summary card two widgets away shows "₹3.30".
  - `/order-reports` rows (the aggregate passes `trx_total` through unchanged) and `/pull-ordermast` / `/pull-ordertrxfile` / `/pending-orders` also return it raw. The report **subtotal** is correct, because it is re-rounded at `cust.controller.js:556`.
  - Related: for legacy lines without `item_netrate`, GET's `netrate` fallback (`cust.controller.js:704-707`) is unrounded `price × (1 + tax/100)`, for example 84.75 @18 % gives 100.005. New lines store the paise-rounded `item_netrate`.
  - `scripts/check-order-totals.js` compares in paise, so it does not report these orders.
- **Repro:** insert a main-shaped order (header `trx_total = 1.1 + 2.2`, lines 1.10 and 2.20), then GET /orders/:n. `totals.trx_total` is 3.3000000000000003 and `computed_summary.subtotal` is 3.3. The test does exactly this.
- **Proposed minimal fix:** return paise-normalised values on the app-facing reads. This does not change what anyone pays, because `toPaise` of the stored value is unchanged.
  - `getOrderDetails`: `trx_total: fromPaise(toPaise(order.trx_total || 0))`, and the same for `trx_netamount`.
  - `getOrderReports`: map `data` rows the same way.
  - Optionally round the `netrate` fallback with `fromPaise(toPaise(...))`.
  - Leave the billing pulls raw unless the VB6 developer wants them normalised (they return exactly what main returned).
  - An unchanged re-save already rewrites the header in paise.
  - To size it in production, run a read-only count of orders where `fromPaise(toPaise(trx_total)) !== trx_total`. It can be added to `check-order-totals.js`.
- **Failing test:** `13. [3b-3] a legacy order (main stored trx_total as a float sum) is returned with the paise total everywhere`

### 3b-4: The bill prints the discount **percent** under the header "Disc", next to rupee columns

- **Severity:** Low. The amount is correct, but the printed figure is easy to misread on the customer's bill.
- **Evidence:**
  - HTML bill: `controllers/cust.controller.js:1732` prints `money(item.item_disc)`, the stored percent, for example `12.50`, under `<th class="num">Disc</th>` (`:1830`). Tax is correctly headed `Tax %` (`:1829`).
  - PDFKit fallback: label `"Disc"` (`:2041`), value `money(item.item_disc)` (`:2077`).
- **Effect:** a line "Rate 80.00 | Tax % 18.00 | Disc 10.00 | Subtotal 84.96" reads as "₹10 off". It is actually 10 % (₹8.00 ex-tax, ₹9.44 incl. tax). The bill shows no discount amount anywhere.
- **Repro:** generate any bill with a discounted line and read the column header.
- **Proposed minimal fix:** change the header to `Disc %` in both renderers (`:1830` and `:2041`; the 30 pt PDFKit column already fits "Tax %"). No money changes.
- **Failing test:** `14. [3b-4] the bill labels the discount column as a percentage (it prints item_disc %, not rupees)`

---

## Checked and consistent (no finding)

- **Rounding of line totals:** the cart, `money.js`, the stored values, the printed bill and the PUT path give the same paise for every random line, including half-paisa traps such as 1.30 @5 % = 1.365 → 1.36. The edit path no longer re-rounds (the M1 fix holds).
- **Cess and free quantity:** stored, returned and pulled, and never charged on any path, including edits that change `free`.
- **The old APK re-save**, which omits `free` / `offer` / `uom` / `hsn`, keeps the stored values and the money.
- **`order-reports` subtotal:** Mongo double `$sum` followed by `Math.round(x*100)` (`cust.controller.js:556`) equals the paise sum of the listed non-C rows. Cancelled orders are excluded for every filter combination. This is exact at production magnitudes; precision would only be lost near ₹9×10¹³.
- **`taxable + tax = subtotal`:** this holds in paise. Adding the two rupee doubles in floating point can differ from `subtotal` in the last bit, for example 0.1 + 0.2. The app formats each to 2 dp separately, so nothing visible differs. Informational only.

## Out of scope but noted

- `ezbiz/lib/pages/order_detail.dart:792/797` prints `trx_total` / `trx_netamount` unformatted ("₹21.5", not "₹21.50"). The summary card and the PDF use 2 dp. This is app display only, and it makes 3b-3 visible.
- `item_cess` is handed to the billing program in every pull while `trx_total` excludes it. If VB6 recomputes lines including cess, its totals will differ. This is a known owner decision (`fix_report.md` §3.2) and needs confirming with the billing developer.
- `/pull-ordermast` `trx_files` are not sorted by `line_no` (natural order). This is not money.
