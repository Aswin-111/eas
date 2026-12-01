# Critical audit 3a: money through the real item dialogs

Scope: the item dialog on the three screens, driven at widget level the way a rep uses it
(tap the field, type, tap **Add**, re-open with the edit icon, remove, submit).
- `lib/pages/userdetail.dart` (order cart, `UserDetailsPage`)
- `lib/pages/edit_order_page.dart` (`EditOrderPage`)
- `lib/pages/stock.dart` (`StockPage`)

Reference: the cart's create formula, `lib/helper/money.dart` `computeLine` / `cartTotalPaise`.
After any sequence of edits, a line must equal a fresh add of the same item with the final
qty, rate, discount and free. The unit rate may change only when the rep edits Rate or Net Rate.

Branch audited: `fix/critical-audit` @ 3b6a852. All `file:line` references are to that commit's files. Uncommitted edits to lib/ were in progress during the audit, so rerun the test file after they land. The production build was checked separately
from an extracted copy of `origin/main` @ 7a4ecaf (2026-07-06); the repo was not touched.

Test file: `ezbiz/test/money_ui_random_test.dart`, with the driver in `ezbiz/test/support/money_ui_driver.dart`.
The seed is fixed and printed (`20261201`). To rerun with another seed, use
`--dart-define=MONEY_UI_SEED=n`. To check the harness itself, use
`--dart-define=MONEY_UI_SELFCHECK=true`: the model then forgets qty edits, and the run must
report about 340 violations. It does.
Run with `flutter test test/money_ui_random_test.dart`. It takes about 1m50s on this machine
and gives 5 passed and 7 failed. Each failure is expected and maps to a finding below.

## Answer: does the qty 1→2→3→1 bug reproduce?

**It reproduces on `origin/main` (the production code) but not on `fix/critical-audit`.**

Test item: "1 1/2 MTR TUBE WATER TECH", tax 18 %, item_disc 15 %, price list 145
(wholesale price2 131). The rep adds it, then re-opens it and types qty 2, then 3, then 1.

| step | origin/main R: Rate / line subtotal | origin/main W | this branch R | this branch W |
|---|---|---|---|---|
| add, qty 1 | 122.88 / 123.25 | 111.02 / 111.35 | 122.88 / 123.25 | 111.02 / 111.35 |
| re-open → 2 | **104.14 / 208.90** | **94.08 / 188.72** | 122.88 / 246.50 | 111.02 / 222.71 |
| re-open → 3 | **88.25 / 265.54** | **79.73 / 239.91** | 122.88 / 369.75 | 111.02 / 334.06 |
| re-open → 1 | **74.79 / 75.01** | **67.57 / 67.77** | 122.88 / 123.25 | 111.02 / 111.35 |

On origin/main, every re-open divides the rate by 1.18 again. After three edits the customer
is billed 39 % less. On this branch, the rate and subtotal match a fresh add at every step.
This holds on the cart and on the edit screen, for saved and newly added lines, retail and
wholesale, and for prices 145, 45, 99.5, 1234.56, 18 and 7.2. Cause and fix: **3a-1**.

What a rep will still see on this branch is the **Net Rate field** moving by ±0.01 when they
type a quantity (45.00 → 45.01). This is display only; see **3a-4**.

## What "CASH" means

The string `CASH` (or `cash` / walk-in) does not appear anywhere in `ezbiz/lib` or `backend/`.
"CASH" must be a customer record whose `cust_name` is CASH. The price comes from its `cust_type`:
- `'W'` → `item_price2` when it is > 0, otherwise `item_price1` (`cart_formulas.dart:15-20 catalogueNetRate`;
  `userdetail.dart:441-449 _getItemNetRate`; edit screen `_custType` comes from `order.customer.type`
  = `OrdMast.act_type`).
- anything else (`'R'`, `''`, missing) → `item_price1`. The customer list passes
  `(user['cust_type'] ?? '')` (`HomeWidgets/customer_list.dart:66`), and the backend defaults new
  customers to `"R"`.

So a CASH customer normally gets the retail `item_price1` (tax-inclusive) list price.
The random tests rotate R, W and blank-type ("CASH") customers.

## Randomized coverage (seed 20261201)

| test | sessions | distinct items | dialogs opened | violations |
|---|---|---|---|---|
| random cart (userdetail) | 28 | 168 | 279 | 10, all `[dialog-subtotal]` (3a-3) |
| random edit order | 24 | 144 | 238 | 9, all `[dialog-subtotal]` (3a-3) |

The items are production-shaped: `prodItem` + `wire` (int/double mix, mostly price2 = 0,
tax 0/5/12/18/28), with item_disc set to 0–50 (whole numbers and x.5).

The random actions are: add from the catalogue, re-open, cancel, remove, submit/save. Each
dialog gets 0–4 edits: qty (incl. 1.5 / 0.5 / 144), Rate, Net Rate, Discount, Free, sometimes Tax.
Some edits are typed one key at a time, so onChanged fires on every keystroke.

Checks after every action:
- each line's rate, qty, disc, tax and free match what the rep entered;
- the line subtotal equals `computeLine` on those inputs, which is a fresh add;
- the rate is unchanged unless Rate or Net Rate was edited;
- the CheckoutBar total equals the sum of the lines in paise;
- the dialog Rate, qty and disc match the line when re-opened;
- the dialog Subtotal equals what will be billed;
- the POST /orders `order_details` (item_price1/qty/item_disc/item_tax/free/subtotal, no item_price2)
  and the PUT /orders/:n `items` (price/qty/discount/tax/free) carry exactly those values.

A second seed (777) gives the same result: only `[dialog-subtotal]` violations.
**No line, total or request body differed from a fresh add on this branch.**

---

## Findings

### 3a-1 — Critical (production only; fixed on this branch, not released). Re-opening a cart line removes tax again, so editing qty shifts the rate

- **Evidence (origin/main 7a4ecaf):** `lib/pages/userdetail.dart:451-456` `_createControllers`:
  `final netrate = _getItemNetRate(item); final rate = _netRateToRate(netrate, tax);`.
  It is applied to a line that is already in the cart, whose `item_price1` is already
  tax-exclusive (`:351-357` `_getItemNetRate` returns `item_price1`; `:346-349` divides by 1+tax).
  The Net Rate field even shows the tax-exclusive rate (Net=122.88 after the first re-open).
- **This branch:** fixed by 300c8f5 "re-open cart item without removing tax again".
  `lib/helper/cart_formulas.dart:111-117` `cartDialogTexts` re-opens a line that has `subtotal`
  with its saved `item_price1`. Local `main` has it; **`origin/main` is 14 commits behind and does not.**
- **Repro (origin/main):** retail customer, item price1 145, tax 18, item_disc 15 → add (Rate 122.88,
  ₹123.25) → edit icon, qty 2, Add (Rate 104.14, ₹208.90) → qty 3 (88.25, ₹265.54) → qty 1 (74.79, ₹75.01).
  Wholesale with price2 131 behaves the same way: 111.02 → 94.08 → 79.73 → 67.57.
  Shown through the real dialog by a scratch widget test against an extracted copy of origin/main.
  The copy was not committed.
- **Fix:** already written. Release `main`, which contains 300c8f5. No new code is needed.
  A fresh add does not change: the money vectors are unchanged by that commit.
- **Tests (regression guards; they pass here and would fail on origin/main):**
  `repro cart (userdetail) [R]: tax 18, disc 15, qty 1→2→3→1 via re-open keeps rate`,
  `repro cart (userdetail) [W]: …`.

### 3a-2 — Critical (production only; fixed on this branch, not released). The edit screen prices a newly added catalogue item at the tax-inclusive price, so tax is charged twice

- **Evidence (origin/main):** `lib/pages/edit_order_page.dart:335-336` `_getItemRate` returns `item_price1`.
  It is used as the tax-exclusive Rate at `:410` for catalogue items too, and there is no
  wholesale price2. The same file at `:468` loads every saved line with `'free': 0`, so free quantity is lost.
- **Repro (origin/main):** edit an order → Add Items → item price1 145, tax 18, disc 15 → dialog shows Rate 145.00,
  Net 171.10. The line is ₹145.44, against ₹123.25 for the same item added in the cart (+18 %).
- **This branch:** fixed by fc98af2. `cart_formulas.dart:77-84 editInitialRate` prices catalogue items exactly
  like the cart (net → rate, price2 for W), and `_mapOrderItemToEditable` keeps `free`.
- **Fix:** release `main`.
- **Tests (regression guards, pass here):** `repro edit order [R]: tax 18, disc 15, qty 1→2→3→1 on saved and newly added lines`, `repro edit order [W]: …`.

### 3a-3 — Medium. After a Net Rate edit, the dialog Subtotal is not what the cart bills

- **Evidence:** `lib/pages/userdetail.dart:525-537` `_recalculateFromNetRate` computes the Subtotal from the
  **unrounded** `rate = netrate / (1 + tax/100)` (`:531-533`). It then writes `rate.toStringAsFixed(2)`
  into the Rate field (`:535`), and **Add** bills that 2-dp rate through `collectCartLine` (`cart_formulas.dart:137-158`).
  The same code is at `lib/pages/edit_order_page.dart:434-446` and `lib/pages/stock.dart:401-413`.
  The handler is wired at `userdetail.dart:1047-1050` and `edit_order_page.dart:1062-1065`.
- **Repro:** item price 100, tax 28, disc 0 → open → Quantity `10` → Net Rate `100`. The dialog shows Subtotal **1000.00**.
  Tap Add: the cart line, CheckoutBar and POST all say **1000.06** (Rate 78.13). In the random runs the gap grows with qty:
  qty 48 → dialog 20693.76 against billed 20693.71 (seed 20261201, `E0/R#10`). In 19 of 517 dialogs the rep was shown
  an amount different from the one billed.
- **Fix (minimal):** in `_recalculateFromNetRate` (all three files), round the rate first and reuse the reference formula:
  `final rate = double.parse((netrate / (1 + tax / 100)).toStringAsFixed(2));`
  `final subtotal = computeLine(qty: quantity, rate: rate, tax: tax, disc: discount).total;`
  This changes only the preview text. What Add saves and sends is unchanged, so the money vectors stay byte-identical.
- **Failing tests:** `cart: Subtotal shown after a Net Rate edit is what the cart bills`,
  `edit order: Subtotal shown after a Net Rate edit is what the cart bills`,
  `random cart: 28 sessions × 6 items, every line = fresh add`,
  `random edit order: 24 sessions × 6 items, every line = fresh add`.

### 3a-4 — Low (display). Typing Quantity or Discount moves the Net Rate field; re-open and the edit screen show a different Net Rate from the catalogue card

This is the closest thing on this branch to "editing qty shifts the rate". Money is not affected.
- **Evidence:** the Quantity, Discount and Tax `onChanged` handlers all call `_recalculateFromRate`
  (`userdetail.dart:1018-1022`, `:1007-1010`, `:996-999`). It overwrites Net Rate with
  `round2(rate) × (1 + tax)` (`:511-523`, write at `:521`). The same pattern is at
  `edit_order_page.dart:420-431` (Quantity at `:1033-1037`).
  On re-open, `cart_formulas.dart:115-117` shows the saved `netrate`, which `collectCartLine` stored as
  `rate × (1+tax)` (`:155`). The edit screen opens catalogue items with that value too
  (`edit_order_page.dart:451-453`).
- **Repro:** item price 45 (tax 18, Rate 38.14). The cart dialog opens with Net Rate 45.00. Typing qty `2` changes it
  to **45.01**, and re-open shows 45.01. On the edit screen it opens with 45.01, while the catalogue card says 45.0.
  This happens for about 15 % of whole-rupee prices at 18 % tax (2, 6, 10, 14, 18, 45, 49, 53, …). The Rate field and the
  amount billed never change. `trace` output of the repro tests: `R p1=45 qty=2: Rate=38.14 Net=45.01`.
- **Fix (minimal, display only):** in the Quantity and Discount handlers, recompute only the Subtotal (a
  `_recalculateSubtotal` that leaves `netrate` alone). Keep `_recalculateFromRate` for the Rate and Tax fields.
  Optionally, open the edit-screen catalogue dialog with `catalogueNetRate(item, _custType)` as Net Rate text,
  the way `cartDialogTexts` does. Rate, line and payload are unchanged, and so are the money vectors.
  Showing the original 45.00 on re-open would need the line to carry the displayed net rate; that key is not
  read by the backend (`normaliseLine` ignores `netrate`), but it is optional.
- **Failing tests:** `cart: typing Quantity does not change the Net Rate shown`,
  `edit order: typing Quantity does not change the Net Rate shown`.

### 3a-5 — Low (dead code with latent money bugs). The stock screen's cart and item dialog cannot be reached, and its "Total" is not a money amount

- **Evidence:** `lib/pages/stock.dart:333` renders `ShopItemCard(showAddButton: false)`, and `build()` (`:752-782`)
  renders only the list and `_totalBar()`. `_subtotalBar`, `_buildCartView` and `_showItemDialog` are never shown,
  so there is no repro through the UI. If the cart were re-enabled as written:
  - `_createControllers` (`:365-384`) uses the catalogue `item_price1`, which is tax-inclusive, as the tax-exclusive
    Rate. That charges tax twice, the same bug as 3a-2.
  - it re-prices a re-opened line from `_getItemRate`.
  - `_collectUpdatedItem` uses `int.tryParse` for qty and free (`:438-439`), so `1.5` becomes 0 and `2.0` becomes 0.
  - the discount text is a raw `toString()`.
  - The visible "Total: ₹" (`:649-655 _calculateVisibleTotal`) adds up the **unit prices** of whatever pages are loaded.
    It changes as you scroll and is not a stock value or an order amount.
- **Fix:** delete the unreachable cart and dialog code from `stock.dart`. If it is ever needed, build it on
  `cartDialogTexts` / `collectCartLine`. Relabel the bar or remove it (for example "Σ price of N loaded items").
  This has no effect on any order amount.
- **Test (documents the state, passes):** `stock: no add button, its item dialog cannot be opened`.

### 3a-6 — Low (data, money-neutral in the app). Re-editing a saved order line drops its cess

- **Evidence:** `edit_order_page.dart:520` keeps `cess` on loaded lines, but `_collectUpdatedItem` (`:524-555`) builds a new map
  without `cess` or `item_cess`. The PUT then sends `"cess": item["item_cess"] ?? item["cess"] ?? 0` → **0** (`:143`).
  Lines that were not edited keep their cess.
  `money.dart` and `money.js` do not charge cess, so the app total is unchanged. But `item_cess` is
  stored on `OrdTrxfile` and handed to desktop billing (`BILLING_INTEGRATION.md:104`), so what reaches billing can change.
- **Repro:** edit an order whose line has cess 2 → edit icon → qty 2 → Add → Save Order. The PUT has `cess: 0`.
- **Fix:** in `_collectUpdatedItem`, carry `'cess': item['cess'] ?? item['item_cess'] ?? 0` (and `line_no`).
  This does not touch a cart fresh add or the money vectors.
- **Failing test:** `edit order: re-editing a saved line keeps its cess in the PUT body`.

---

## Not findings: verified correct on this branch

- Re-opening never changes Rate, qty, discount or free. Typing qty, discount or free never changes Rate.
- After any sequence of Rate, Net Rate, Discount, Free, Tax, Cancel or Remove, every line equals a fresh add
  with the final inputs.
- CheckoutBar total = Σ line paise. POST and PUT bodies carry exactly the line values; POST never carries `item_price2`.
- Wholesale (price2 > 0 and price2 = 0 fallback) and blank-type customers are priced like retail, except for the
  price list they use.
- `test/fixtures/money-vectors.json` was not touched. None of the fixes above changes `computeLine`,
  `cartInitialRate`, `cartDialogTexts` for a fresh add, or `collectCartLine`.
