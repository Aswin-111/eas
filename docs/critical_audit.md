# Critical-bug audit (2026-12-01)

Branch `fix/critical-audit` in `backend/` and `ezbiz/`, created from local `main`. `whitelist_admin/` is unchanged.

Details, evidence and failing tests for each finding are in the four section files:
- `critical_audit_3a.md`: money through the app screens
- `critical_audit_3b.md`: money across the server
- `critical_audit_3c.md`: real-data parsing and lists, in both apps
- `critical_audit_3d.md`: backend robustness

Line numbers in those files are against the starting HEAD.

## The two reported bugs

**1. Item list: the first rows show, the rest are blank.**
- **Cause:** list rows passed raw JSON values straight into typed widget parameters.
- **Example:** `stock.dart:329` passed `item['item_qty']` (dynamic) into `ShopItemCard`'s `int stock`. For a fractional quantity (`2.5`, from items sold by MTR or KG) or a quantity sent as a string, building the row threw `type 'double' is not a subtype of type 'int'`.
- **Effect:** in a release build a row that throws is replaced by Flutter's error box, which is blank and about 100,000 px tall (3c). Every row after it is pushed far out of reach, so the user sees the first rows and then blank space.
- **Same pattern elsewhere:**
  - the customer list: `cust_name[0]` on an empty name, and a numeric phone passed to `Text`;
  - `CustomerInfoCard` on the order page;
  - `as int` on the order-history pagination fields;
  - `as num?` on the `/shopdetails` paging fields.
- **Fix:** one tolerant parser, `ezbiz/lib/helper/num_parse.dart`, used for every numeric or text field the app reads from the server.
- **Test:** `test/prod_list_test.dart` scrolls 2,500 production-shaped items to the end on the catalogue (retail and wholesale customers), the edit-order picker and stock, plus a set of messy rows. It fails on any error widget.

**2. Editing the quantity shifts the price.**
- **Cause:** reproduced on `origin/main` (7a4ecaf, the code reps are running). Each re-open of a cart line ran the stored ex-tax rate through the tax-inclusive → ex-tax conversion again.
- **Example:** retail item at ₹145, 18% tax, 15% discount. Over qty 1→2→3→1 the rate drops 122.88 → 104.14 → 88.25 → 74.79, and the line ends 39% short.
- **Status:** already fixed on local `main` (300c8f5, the owner-approved re-open fix) but never released. On this branch the line stays equal to a fresh add, on the cart and the edit-order screen, for retail and wholesale customers.
- **Stock screen:** its item dialog can't be opened (no add button), so there is nothing to reproduce there.
- **"CASH":** this appears nowhere in the code. It is a customer record named CASH, priced by its `cust_type`:
  - `W` gets `item_price2` when it is above 0, else `item_price1`;
  - anything else (`R`, blank, missing) gets `item_price1`, the retail tax-inclusive price list.

## Findings and status

| id | Severity | Finding | Status |
|---|---|---|---|
| 1 | Critical | Blank rows: dynamic values passed into typed parameters | Fixed (`num_parse.dart`) |
| 3a-1 | Critical (prod) | Re-open removes tax again | Fixed on `main` (300c8f5); **needs a new APK** |
| 3a-2 | Critical (prod) | Edit screen charges tax twice on a newly added item | Fixed on `main` (fc98af2); **needs a new APK** |
| 3a-3 | Medium | After a Net Rate edit, the dialog Subtotal differs from what is billed | Fixed |
| 3a-4 | Low | Typing Quantity or Discount moves the Net Rate shown (45.00 → 45.01) | Fixed |
| 3a-5 | Low | Stock screen cart and dialog are dead code with latent money bugs | Open (unreachable) |
| 3a-6 | Low | Re-editing a saved line drops its cess in the PUT | Fixed |
| 3b-1 | Low/Med | Edit sets `trx_disc`; create doesn't | Fixed: never set (owner decision). Open question for the billing developer |
| 3b-2 | Low | `total_qty` float noise | Fixed |
| 3b-3 | Low–Med | Legacy float-sum header totals | Fixed (rounded to paise on output) |
| 3b-4 | Low | Bill column "Disc" holds a percent | Fixed ("Disc %") |
| 3c-1, 3c-2 | Critical | Customer row blank on an empty name or numeric phone | Fixed |
| 3c-3 | High | Order page blank for a numeric phone | Fixed |
| 3c-4, 3c-5 | High | Stale responses mixed into customer and order lists | Fixed (request counter) |
| 3c-6 | High | No timeout on raw `http` lists; screens not injectable | Partly fixed: 20 s timeout added; still raw `http` |
| 3c-7, 3c-8 | High/Med | Load errors shown as an empty list | Fixed |
| 3c-9 | Medium | Results badge shows loaded rows, not the total | Fixed |
| 3c-10 | Medium | Fractional stock truncated | Fixed |
| 3c-11, 3c-12 | Low | No pull-to-refresh on short or empty lists | Fixed |
| 3c-13 | Low | Missing total shows ₹0 | Fixed ("—") |
| 3c-14 | Low | Edit-order Stock field shows the ordered qty | Fixed |
| 3c-15 | Medium | `/allcust` pages a non-unique sort key | Fixed (`_id` tie-break + index); not reproducible locally |
| 3c-16 | Low | Debug-only skipped page fetch | Open (note only) |
| 3c-17 to 3c-21 | Med/Low | whitelist_admin: stale search, reloads, blank list, raw errors, blank label | **Open**: `whitelist_admin/test/prod_data_test.dart` (untracked) has 6 failing tests |
| 3d-1 | Medium | `""` stored as null | Fixed: `""`/null → 0, missing key keeps the value, thousands separators parsed (owner decision) |
| 3d-2 | High | Uncastable numbers silently dropped | Fixed: reported in batch errors |
| 3d-3 | High | Retried chunks double-counted | Fixed |
| 3d-4 | Medium | Redis drop during enqueue → 500 and orphan batch | Fixed (503 "sync again") |
| 3d-5 | High | `/sync-custmast` 500 on one bad value | Fixed (400) |
| 3d-6 | Low | Noisy logs | Partly fixed: debug lines removed, worker `error` handler added; Redis reconnect noise still open |
| 3d-7 | Medium | 500s on bad paging, `ord_no` or create-customer input | Fixed |
| 3d-8 | Low | Duplicate `item_code` queued twice | Fixed (last row wins) |

An independent re-check of the changed areas, by a fresh reviewer who wrote none of the fixes, is recorded in `fix_report.md` §000.
