# Billing mode — spec

## Spec (owner-approved 2026-12-02)

### Modules
- Each company has `modules`: `["O"]`, `["B"]` or `["O","B"]` in CompMast. No CompMast record or no `modules` → `["O"]` (today's behaviour).
- Order routes require `O`; bill routes require `B`; otherwise 403 with `msg` + `message` (e.g. "Billing is not enabled for this company").
- The app shows "New Order" for `O`, "New Bill" for `B`, both buttons when both.

### Company settings — sent by the billing software
- `POST /sync-compmast` (billingAuth, the token's own company only, same guard rules as the other sync routes) upserts the company's CompMast. Keep existing field names where they exist (`comp_name`, address, phone, email, `comp_gst_num`, `gst_type`, `prefix`, `inv_msgs`, …); add: `modules`, `bill_format` (zero pattern: "", "0", "00", "000", …), `bill_fy_separator` (default "/"), `bill_start_no` (int ≥ 1), `bill_restart_each_fy` (default true), `bank_name`, `bank_acc_no`, `bank_ifsc`, `upi_id`. The old `suffix` field is not used for bills (the year part is automatic).
- `GET /company-settings` (billingAuth) returns the saved settings plus a preview of the next bill number.
- Validation (400 on failure): `gst_type` in N/R/C; `modules` a non-empty subset of {O, B}; prefix and separator only letters, digits, "-" and "/"; for R and C a valid 15-character GSTIN (its first 2 digits are the state code); `bill_start_no` ≥ 1.
- CompMast gets a unique index on `comp_code` (the collection is empty today).
- `scripts/set-company-settings.js` sets the same fields from the command line, for testing until the billing developer adds the sync, and prints the next bill number.

### Bill number
- Financial year = 1 April – 31 March, Asia/Kolkata time, by bill date. Year label `YY-YY` (2026-27 → `26-27`), changing automatically every 1 April.
- `bill_no` = prefix + sequence padded to the length of `bill_format` + `bill_fy_separator` + year label. "" or "0" = no padding. Example: prefix `S-`, format `000`, separator `/` → `S-001/26-27`, … `S-999/26-27`, `S-1000/26-27`.
- The first bill of a year starts at `bill_start_no` if it was set before that year's first bill (to continue an existing bill book), else 1. Each new year restarts at 1 when `bill_restart_each_fy` is true; otherwise it continues.
- Changing `bill_start_no` after bills exist is accepted only if it's greater than the last issued number (jump forward), never backwards, so numbers can't repeat.
- Atomic counter per (company, year). Unique indexes on (comp_code, fin_year, bill_seq) and (comp_code, bill_no).
- No silent gaps: if saving fails after a number was taken, store that number as a cancelled placeholder (status C, reason) so the series stays consecutive. A retry with the same `client_bill_id` returns the same bill and takes no new number.
- A `bill_no` longer than 16 characters is refused with a clear error.

### Bills (new collections `billtrxmast`, `billtrxfile`)
- Lines like orders (same payload, same `money.js` formula, free qty kept), plus: `bill_no`, `bill_seq`, `fin_year`, bill date/time (IST), status (`N` = not yet imported by the billing software, `Y` = imported, `C` = cancelled by the superadmin), `imported_at`, `gst_type` snapshot, company snapshot (name, address, phone, GSTIN, state), customer snapshot (name, address, GSTIN, state), place of supply, tax summary, `trx_disc` (total of line discounts, information only), payment (`pay_mode` CASH/UPI/CREDIT, `amount_received`, `balance_before`, `balance_after`), `client_bill_id`, user code/name.
- Reps can never edit or delete a bill (no PUT/DELETE routes). Only the billing software cancels (status C).
- Tax: R → tax summary by rate (taxable value, CGST, SGST); CGST takes the odd paisa so CGST + SGST equals the rate's tax exactly. If the customer's GSTIN state differs from the company's → IGST instead. A customer without a GSTIN counts as the same state. C and N show no tax; totals are identical in all three.
- Amount in words, Indian style (lakh, crore; rupees and paise), included in the bill data.

### Balance and stock — the billing software stays master
- Customer balance shown in the app = `CustMast.Old_bal` (last synced) + Σ (bill total − amount received) over that customer's bills the billing software hasn't reflected yet: status N, or status Y with `imported_at` later than the customer's last sync. Cancelled bills never count.
- Item stock shown = `ItemMast.item_qty` (last synced) − Σ (qty + free) over bills not yet reflected (same rule, using the item's last sync). Stock may go negative; billing is never blocked by stock.
- Never write `Old_bal` or `item_qty` ourselves; the billing software's next sync replaces them.

### Endpoints
- App (`auth` routes, device-whitelisted, module B): `POST /bills` (order payload + `client_bill_id` + `payment {mode, amount_received}`) → the full bill data as JSON, everything a printer or PDF needs (not a PDF); `GET /bills/:id`; `GET /bill-reports` (history like `order-reports`, scoped to the rep).
- `GET /allcust` and `/shopdetails` gain `display_balance` / `display_stock` (additive).
- Login response gains a `company` object (modules, gst_type, name, address, phone, GSTIN, state, bank/UPI, terms) — additive.
- Billing software (billingAuth, own company, module B): `GET /pending-bills` (status N), `GET /pull-billmast`, `GET /pull-billtrxfile` (same paging rules as the order pulls, including the `last_id` tie-break), `POST /update-bill-status` (`Y` sets `imported_at`, `C` cancels, `N`; optional `updated_at` stale guard). The billing software stores our `bill_no` as its bill number.

### What a printed bill shows (Stages 2–3 lay it out)
Logo (set by the rep on the device) · company name, address, phone · GSTIN (R and C) · title: R "TAX INVOICE", C "BILL OF SUPPLY" with "composition taxable person, not eligible to collect tax on supplies" at the top, N "BILL" · bill no, date and time · customer name, address, GSTIN if any · place of supply (R) · lines: item, HSN (R), qty + free, rate, disc %, amount · totals · R: tax summary by rate at the bottom · amount in words · payment mode and amount received · old balance, this bill, received, new balance · bank/UPI details · terms · "Authorised Signatory". Any number of copies, no "Duplicate" heading. Before saving, the app warns that a bill can't be edited afterwards.

## Clarifications (Stage 2, 2026-12-02)

- **Unknown GST type:** a company whose `gst_type` is not N, R or C cannot save bills. `POST /bills` returns 409 "Company GST type not set — sync company settings first". The login `company.gst_type` is then `null`.
- **`bill_start_no`:** applies in the financial year in which it is saved (see `BILLING_INTEGRATION.md` §7.1).
- **Home buttons:** the New Order / New Bill buttons appear only when the company has `B`. A company with `["O"]` (or a login response without `company`) sees Home exactly as before, and tapping a customer starts an order.
- **Bill lines on the printout:**
  - R: rate without tax and the taxable amount per line, then Taxable value, CGST + SGST (or IGST) and Total. The per-rate tax summary follows.
  - C and N: the tax-inclusive rate and the line total per line, then Total.
  - Totals are identical in all three.
- **Payment step:** the old balance shown is `display_balance` (or the synced balance when absent). New balance = old balance + this bill − received, in exact paise, as the server computes it.

## Clarifications (Stage 3, 2026-12-02)

- **Printing, text mode:** printer fonts only.
  - "₹" prints as "Rs.". Accented Latin letters lose their accents, and typographic quotes and dashes become ASCII.
  - Any other non-ASCII line (e.g. a Malayalam shop name) is **printed as a small image of that line**, not transliterated.
  - Image mode prints the whole bill as a picture from the same bill document.
- **Print button:** without a configured printer, Print opens the printer settings. With one, it asks for copies (1–5, default 1). Every copy is identical, with no "Duplicate" heading.
- **Connections:** Bluetooth Classic (SPP, printers already paired in Android settings) and Wi-Fi/LAN (raw TCP, default port 9100). Bluetooth Low Energy is not supported.

