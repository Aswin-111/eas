# Bug: "editing an order changes the amount"

User report: *"the app has an error when editing — the amount is different."*
Reproduced on 2026-11-23 with automated tests:
- `backend/tests/api/edit-amount.test.js` builds requests exactly as the app does.
- `ezbiz/test/edit_amount_test.dart` checks the app-side pricing.

`CC` means `backend/controllers/cust.controller.js`. Line numbers are from before the fix.

## Which readings reproduce

| Reading | Real? | Evidence |
|---|---|---|
| (a) Open an order in Edit, save with no changes → saved total differs | **Yes** | Test `(a) PUT built from GET with no changes…`. In an 8-line cart, 3 lines moved by +₹0.01 each; the total went from 1,719.25 to 1,719.28 |
| (b) The edit screen's total before saving differs from what the server saves | **Yes** | Test `(b) the total the edit screen shows…`. The screen shows 1,719.25; the server saves 1,719.28 |
| (b′) An item added on the edit screen costs more than the same item in the order cart | **Yes (largest effect)** | `ezbiz/test/edit_amount_test.dart`. Retail ₹118 item (incl. 18% tax) ×3: cart ₹354.00, edit ₹417.72 |
| (c) Changing qty/rate/discount on the edit screen throws, shows an error or crashes | **Not reproduced** | No null or cast path is hit when the server returns a full order. `order_detail.dart:755` can crash only if `totals` is missing, and the server always sends it. That case is covered by the app fixes |
| (d) Detail, History and PDF disagree on totals | **Partly** | The totals agree (all come from stored `trx_total`). But the Detail "Tax" and "Discount" rows show the **sum of per-line percentages**, labelled as amounts: 90% for the test cart |

## Root causes

1. **The update path rounds differently from create.**
   - Create stores the app cart's subtotal. The cart rounds with Dart `toStringAsFixed(2)`, which is exact decimal rounding of the double: `ezbiz/lib/pages/userdetail.dart:493-516`:
     `final subtotal = (subtotalTarget + (subtotalTarget * tax / 100)) * quantity; … 'subtotal': double.parse(subtotal.toStringAsFixed(2))`
   - Update recomputes with `round2`, which adds `Number.EPSILON` before rounding: CC:24-27 `Math.round((num + Number.EPSILON) * 100) / 100`, and CC:1696 `const lineTotal = round2((discountedBase + lineTax + lineCess) * qty);`
   - So every line that lands on a half paisa moves up by one paisa on save. Example: rate 1.30 at 5% tax gives 1.365. The cart shows 1.36; the server's update gives 1.37.
2. **The edit screen prices catalogue items as tax-exclusive.**
   - Item master prices are tax-inclusive. The order cart divides the tax out: `userdetail.dart:346-358` (`_netRateToRate`, `_getItemNetRate`).
   - The edit screen uses `item_price1` directly as the ex-tax rate and then adds tax again: `ezbiz/lib/pages/edit_order_page.dart:335-337` `double _getItemRate(Map<String, dynamic> item) { return _asDouble(item['item_price1']); }`
   - The edit screen also ignores wholesale `item_price2`.
   - `stock.dart:171-179` does the same (display only; it doesn't affect bills).
3. **Free quantity is lost on every edit.**
   - The app sends `free` at create (`userdetail.dart:514`). `OrdTrxfile` has no field for it, so the server never stores it (CC:992-1010).
   - The edit screen reloads every line with `'free': 0` (`edit_order_page.dart:468`).
   - `offer` (offer remark text), `netrate` (tax-inclusive unit rate), `item_uom` and `hsn_code` are also dropped.
4. **Cess (latent).**
   - The cart never charges cess, and create never receives it, because `_collectUpdatedItem` has no cess field.
   - Update adds cess: CC:1695 `const lineCess = (discountedBase * cess) / 100;`
   - Any line carrying a cess value would gain cess on edit. In the test this was +₹18.03 on one 28% item. App-created orders store cess 0 today, so this doesn't trigger yet.
5. **Detail summary maths:** CC:807-808 `acc.tax += Number(item.item_tax || 0); acc.discount += Number(item.item_disc || 0);` sums percentages. The app then labels them `"$tax%"` (`order_detail.dart:544-545`).
6. **Edit can flip billed status.**
   - The app sends `status_flag` (`edit_order_page.dart:104-105`).
   - The server applies it: CC:1736 `status_flag: status_flag ?? existingOrder.status_flag`.
   - Nothing stops editing or deleting billed (`Y`) orders (CC:1671-1679, CC:1801-1811).
7. **Ruled out:**
   - The PDF prints stored values only (CC:2118-2142), so it can't disagree with stored totals.
   - History shows stored `trx_total`.
   - The detail-path null crashes (`order_detail.dart:755`, `:231`) need malformed responses.

## Example carts (before → after the fix)

| Cart | Created bill | Saved unchanged (before fix) | Saved unchanged (after fix) |
|---|---|---|---|
| A: 8 lines (test cart: 5/12/18/28% tax, 10% and 2.5% discounts, qty 1.5, 10+2 free, rep rate 99.99) | ₹1,719.25 | **₹1,719.28** | ₹1,719.25 |
| B: 3 lines that land on half paise: 1.30@5% ×1, 1.65@5% ×2, 1.30@5% ×3 | ₹1.36 + ₹3.46 + ₹4.09 = ₹8.91 | **₹8.94** (1.37 + 3.47 + 4.10) | ₹8.91 |
| C: one cess line, rate 150 @28%, cess 12%, qty 1 | ₹192.00 | **₹210.00** | ₹192.00 |

Adding a catalogue item on the edit screen (₹118 incl. 18% tax, qty 3):

| | Order cart | Edit screen (before fix) | Edit screen (after fix) |
|---|---|---|---|
| Retail (`item_price1` 118) | ₹354.00 | **₹417.72** | ₹354.00 |
| Wholesale (`item_price2` 112) | ₹336.02 | **₹417.72** | ₹336.02 |

## Fix (Phase 2)

There is now one money formula with two ports, checked against shared test vectors:
- `backend/utils/money.js` and `ezbiz/lib/helper/money.dart`.
- Both reproduce exactly what the cart billed at creation: integer paise, rounded per line with toFixed(2) semantics, then summed.

The server recomputes and stores every line. Free quantity and the other dropped fields are stored and returned. The edit screen prices catalogue items the way the cart does. The detail summary returns rupee amounts. Billed orders are locked (409). See `fix_report.md`.
