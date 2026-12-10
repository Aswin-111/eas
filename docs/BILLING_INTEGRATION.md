# Billing program integration (order server)

For the developer of the billing program. Everything here is optional and backward compatible: a billing program that changes nothing keeps working exactly as before.

All requests send `Authorization: Bearer <token>` except login. Base URL as today.

## 0. Order of calls

On every **Sync** click:

1. **Log in:** `POST /billing-admin-sec` with `comp_code` (§1). On any 401 later, log in again once and retry.
2. **Company settings:** `POST /sync-compmast` (§7.1). This also switches a company to bills (`modules` with `B`).
3. **Masters:** `POST /sync-custmast`, then `POST /sync-itemmast`, then poll `GET /sync-status/:batch_id` until it finishes (§5).
4. **Orders:** `GET /pull-ordermast` or `GET /pull-ordertrxfile`, paging with `last_id` and `updated_since` (§3), optionally `?extended=1` (§4). When the operator bills an order: `POST /update-order-status` with `Y` and `updated_at` (§2).
5. **Bills (module B):** `GET /pull-billmast` / `GET /pull-billtrxfile` (§7.2). Save each bill under our `bill_no`, then `POST /update-bill-status` with `Y`. Use `C` when the superadmin cancels one.
6. **Masters again:** after importing bills, send the updated customer balances and item stock (`sync-custmast` / `sync-itemmast`). From then on the app counts each bill once, inside your figures (§7.2).

**How a company gets bills (module B):** send `"modules": ["O","B"]` (orders and bills) or `["B"]` (bills only) in `POST /sync-compmast`, together with `gst_type` (N, R or C; R and C also need `comp_gst_num`). Reps see the **New Bill** button after their next login. Without `modules` a company has orders only, as today.

## 1. Login: `POST /billing-admin-sec`

Send this installation's `comp_code` with the username and password. Only users of that company are checked, so a username that exists in two companies logs in to the right one. Without `comp_code` the server uses the first matching user, as before.

After installing the update, log in again once so the new token is used.

```
POST /billing-admin-sec
{ "user_name": "billing1", "user_password": "••••••", "comp_code": "C001" }

200
{ "token": "eyJhbGciOi...", "user": { "role": "user", "comp_code": "C001", "user_id": "U9", "user_name": "billing1", "user_type": "A" } }
```

Wrong username, password or `comp_code`: `401 { "msg": "Invalid credentials", "message": "Invalid credentials" }`. Missing username/password: `400`.

## 2. Order status: `POST /update-order-status`

Body: `ord_no`, `status_flag`, optional `updated_at`.

| `status_flag` | Meaning |
|---|---|
| `N` | Pending (default for new orders) |
| `Y` | Billed |
| `C` | Cancelled |

- Uppercase only is stored; the server trims and uppercases what you send. Anything else returns `400`.
- Any change is allowed: `N → Y`, `Y → N`, `N → C`, `C → N`, `Y → C`, and so on.
- While an order is `Y` or `C`, the sales rep can't edit or delete it in the app (the app shows "Already billed" or "Cancelled in the billing software"). To let the rep edit it again, set it back to `N`.
- `GET /pending-orders` returns only `N` orders.

### Stale check: optional `updated_at`

You bill the copy of the order you pulled. If the rep edits the order after your pull, that copy is out of date. To catch this, send the order's `updatedAt` from the pull response (`pull-ordermast` → `data[].updatedAt`, or `pull-ordertrxfile` → `data[].order_mast.updatedAt`) unchanged as `updated_at`.

- Equal to the server's current value (to the millisecond): the status is changed.
- Different: `409` and nothing changes. Pull the order again, then bill.
- Not sent: no check, the status is changed (today's behaviour).

Any rep edit (header or lines) changes `updatedAt`. Note that a status change also changes `updatedAt`.

```
POST /update-order-status
{ "ord_no": 1042, "status_flag": "Y", "updated_at": "2026-11-26T09:14:03.512Z" }

200
{ "message": "Order status updated successfully", "data": { "ord_no": 1042, "new_status": "Y" } }

409  (the rep changed the order after the pull)
{ "msg": "This order was changed after you pulled it. Pull again before billing.",
  "message": "This order was changed after you pulled it. Pull again before billing." }
```

## 3. Pulling orders: `GET /pull-ordermast`, `GET /pull-ordertrxfile`

Query: `limit`, `last_id`, `updated_since`, optional `extended=1`.

- Send **both** `last_id` and `updated_since` on every page after the first, copied unchanged from the previous response's `next_last_id` and `next_updated_since`. With both, no order is skipped even when many orders share one timestamp, and a page never exceeds `limit`.
- With `updated_since` alone a page can be a little larger than `limit` (it finishes a group of orders with the same timestamp). With `last_id` alone you only get new records, not edited ones.
- A page shorter than `limit` (or `count` = 0) means there is nothing more for now.
- A larger `limit` is safe and much faster than `limit=1`: use about `500`. Maximum: 5000 for `pull-ordermast`, 10000 for `pull-ordertrxfile`.
- Seeing the same order twice is possible and harmless (save only when the operator bills it).

Response keys: `data`, `next_last_id`, `next_updated_since`, `count`. `pull-ordermast` rows carry their lines in `trx_files`; `pull-ordertrxfile` rows carry their header in `order_mast`.

## 4. New fields: `extended=1`

Without `extended=1` every billing response has exactly the fields it had before this update. Add `extended=1` to `pull-ordermast`, `pull-ordertrxfile` or `pending-orders` to also get:

**Order lines** (`pull-ordertrxfile` rows, `pull-ordermast` → `trx_files[]`):

| Field | Type | Meaning |
|---|---|---|
| `item_free` | number | Free quantity, given at no charge, on top of `item_qty`. `0` when none. |
| `item_offer` | text | The rep's offer remark. `""` when none. |
| `item_netrate` | number | Tax-inclusive unit rate the app showed: `item_price × (1 + item_tax/100)`, 2 decimals. Missing on lines saved before this update. |
| `item_uom` | text | Unit of measure from the item master. `""` when none. |
| `hsn_code` | text | HSN code from the item master. `""` when none. |

**Order header** (`pull-ordermast` rows, `pull-ordertrxfile` → `order_mast`, `pending-orders` rows):

| Field | Type | Meaning |
|---|---|---|
| `user_name` | text | The rep's user name (new orders only). |
| `line_count` | number | Number of lines in the order. |
| `client_order_id` | text | The app's retry key for this order (orders from the new app only). Informational. |

Example (`limit=1` to keep it short):

```
GET /pull-ordertrxfile?updated_since=2026-11-26T09:00:00.000Z&last_id=674562a1c3e1f0a9b2d4e811&limit=1&extended=1

200
{
  "data": [{
    "_id": "674562a1c3e1f0a9b2d4e812", "comp_code": "C001", "ord_no": 1042, "line_no": 1,
    "ord_date": "2026-11-26", "item_code": "I1", "item_name": "Item 1",
    "item_qty": 10, "item_mrp": 130, "item_price": 100, "item_tax": 18, "item_disc": 0, "item_cess": 0,
    "trx_total": 1180, "status_flag": "N",
    "item_free": 2, "item_offer": "10+2", "item_netrate": 118, "item_uom": "PCS", "hsn_code": "3004",
    "createdAt": "2026-11-26T09:14:03.401Z", "updatedAt": "2026-11-26T09:14:03.401Z", "__v": 0,
    "order_mast": {
      "_id": "674562a1c3e1f0a9b2d4e80f", "comp_code": "C001", "ord_no": 1042, "ord_date": "2026-11-26", "ord_time": "14:44:03",
      "act_code": "1001", "act_name": "Cust", "act_phone": "", "act_address": "", "act_area": "", "act_type": "R",
      "trx_total": 1180, "trx_netamount": 1180, "status_flag": "N", "user_code": "U1",
      "user_name": "rep1", "line_count": 1, "client_order_id": "0f9c…",
      "createdAt": "2026-11-26T09:14:03.380Z", "updatedAt": "2026-11-26T09:14:03.512Z", "__v": 0
    }
  }],
  "next_last_id": "674562a1c3e1f0a9b2d4e812",
  "next_updated_since": "2026-11-26T09:14:03.401Z",
  "count": 1
}
```

## 5. Masters: customers and items

**`POST /sync-custmast`**: a JSON array of customers. Each row needs `comp_code` (your own) and `cust_code`; other fields are optional (`cust_name`, `cust_address`, `cust_phone`, `cust_area`, `cust_type` R/W, `cust_gst`, `Old_bal`).
- Response: `200 { message, details: { matched, modified, upserted } }`.
- A value of the wrong type (e.g. `Old_bal: "abc"`) returns 400, and nothing is written.

**`POST /sync-itemmast`**: a JSON array of items. Each row needs `comp_code` and `item_code`; other fields are optional (`item_name`, `item_qty`, `item_price1` … `item_price5`, `item_mrp`, `item_tax`, `item_disc`, `item_cess`, `item_uom`, `hsn_code`, …).
- The rows are queued, and a worker saves them in chunks of 400.
- Response: `202 { message, batch_id, details: { received, queued, invalid, total_chunks }, status_url }`.
- If the same `item_code` appears twice, the last row wins.

**`GET /sync-status/:batch_id`**: `{ batch_id, status, total_chunks, completed_chunks, failed_chunks, progress_pct, total_items, matched, modified, upserted, errors, created_at, updated_at }`.
- `status` moves from `queued` to `processing` to `completed`.
- `completed_with_errors` means some rows or chunks failed. `errors` lists them; fix those rows and sync again.

**Number fields in both syncs:**
- A field you leave out keeps its saved value.
- An empty string or `null` means "no value" and is saved as 0.
- Thousands separators are accepted: `"1,200.00"` becomes 1200 and `"1,20,000"` becomes 120000.
- Anything else that is not a number (e.g. `"12,50"`, `"₹45"`) is refused: a 400 for customers, an entry in `errors` for items.

**503 on `sync-itemmast`:** the queue is briefly unavailable. Nothing was queued; stop and ask the user to sync again (re-sending is safe, rows are upserts).

**Wholesale rate:** The app shows each item's **`item_price2`** as the read-only "Wholesale" rate, next to MRP (`item_mrp`) and the retail rate (`item_price1`). Wholesale customers (`cust_type` `W`) are charged `item_price2` when it is above 0. Send it in every item row; `0` or missing shows "—" in the app.

## 6. Errors

Every error body has `message` and the same text in `msg`. Show `message`.

| Status | When | Endpoints |
|---|---|---|
| 400 | Missing or invalid input (`status_flag` not N/Y/C, bad `updated_since`, `last_id` or `updated_at`, missing `comp_code`, validation failed) | all |
| 401 | Missing, expired or invalid token, or wrong login. Log in again (once) and retry | all (`/billing-admin-sec`: wrong login) |
| 403 | `comp_code` in the body or query is not this installation's company | sync, delete and pull endpoints |
| 404 | Order or sync batch not found; nothing to delete | `update-order-status`, `sync-status`, `deletecompmast`, `deleteitemmast` |
| 409 | Stale order (`updated_at` differs) | `update-order-status` |
| 429 | Too many failed logins; wait and retry | `/billing-admin-sec` |
| 503 | Item sync queue temporarily unavailable. Stop and ask the user to sync again | `sync-itemmast` |

## 7. Billing mode (bills made in the app)

Full rules: `billing_mode_spec.md`. Everything below is new; the order endpoints above are unchanged.

### 7.1 Company settings: `POST /sync-compmast`

Send your own company's settings as one JSON object. The server only accepts your own company (`comp_code` in the body must be this installation's company, or left out). Fields you leave out keep their saved value.

| Field | Type | Meaning |
|---|---|---|
| `modules` | list | `["O"]` orders, `["B"]` bills, `["O","B"]` both. Not set → orders only |
| `gst_type` | text | `R` regular (tax invoice), `C` composition (bill of supply), `N` not registered |
| `comp_gst_num` | text | 15-character GSTIN; required and checked for `R` and `C`. Its first 2 digits are the state |
| `comp_name`, `comp_address_one`, `comp_address_two`, `comp_phone`, `comp_email` | text | Printed on the bill |
| `prefix` | text | Bill number prefix, e.g. `S-` (letters, digits, `-`, `/`) |
| `bill_format` | text | Zero pattern for the number: `""` or `"0"` no padding, `"000"` → 001 |
| `bill_fy_separator` | text | Between number and year, default `/` |
| `bill_start_no` | number | Where numbering starts this year (to continue a bill book). After bills exist it may only jump forward. Re-sending the saved value changes nothing |
| `bill_restart_each_fy` | true/false | Default `true`: numbering restarts at 1 every 1 April |
| `bank_name`, `bank_acc_no`, `bank_ifsc`, `upi_id` | text | Printed on the bill |
| `inv_msgs` | text | Terms printed on the bill |

The bill number is `prefix + number + separator + year`, where the year is the financial year (1 April – 31 March, India time) as `YY-YY`. A bill number may be at most 16 characters.

**When `bill_start_no` applies.** It applies in the financial year in which you save it:
- Saved before that year's first bill: the first bill gets that number.
- Saved after bills exist this year: it must be higher than the last bill number issued, and numbering jumps forward to it.
- Saved in March for next year's bill book: it does not carry into April. Numbering still restarts at 1 (or continues, if `bill_restart_each_fy` is false). To start a new year at a given number, save it after 1 April, before that year's first bill.

**`gst_type` must be set.** Until you send `gst_type` N, R or C, the app cannot save bills (`POST /bills` returns 409 "Company GST type not set — sync company settings first").

```
POST /sync-compmast
{ "modules": ["O","B"], "gst_type": "R", "comp_gst_num": "27AAPFU0939F1ZV", "comp_name": "Shop",
  "prefix": "S-", "bill_format": "000", "bill_fy_separator": "/", "bill_start_no": 451 }

200
{ "message": "Company settings saved", "data": { "comp_code": "C001", "modules": ["O","B"], "gst_type": "R", "state_code": "27", … },
  "next_bill_no": "S-451/26-27" }
```

`GET /company-settings` returns the same `data` and `next_bill_no` (a preview; no number is used).

**`modules` can also be set from Whitelist Admin.** The admin can now turn orders and bills on or off for a company in the Whitelist Admin app (Sales & billing). The billing software and Whitelist Admin write the same setting, and the last write wins. So:
- send `modules` only when the operator deliberately changes it in the billing software;
- leave `modules` out of routine `sync-compmast` calls (fields you leave out keep their saved value), otherwise you undo the admin's change.

The server records who changed `modules` last and from where (Whitelist Admin or the billing software). A `sync-compmast` that sends the same `modules` value as saved is not counted as a change. The response of `sync-compmast` is unchanged.

### 7.2 Importing bills

| Endpoint | What it does |
|---|---|
| `GET /pending-bills` | Bills with status `N` (not imported yet): `{ message, count, data }` |
| `GET /pull-billmast` | Bill headers with their lines in `items`. Paging exactly as the order pulls: `limit`, `last_id`, `updated_since` (send both from `next_last_id` / `next_updated_since`) |
| `GET /pull-billtrxfile` | Bill lines with their header in `bill_mast`; same paging |
| `POST /update-bill-status` | `{ bill_no, status_flag, updated_at? }`. `Y` = imported (we record `imported_at`), `N` = not imported, `C` = cancelled (optional `reason`). With `updated_at` (the bill's `updatedAt` from the pull) a changed bill returns 409 |

Use our `bill_no` as your bill number. Reps can never edit or delete a bill; only you cancel one (`C`). A header with `placeholder: true` and status `C` is a number that was taken but whose bill could not be saved; it keeps the series without gaps and cannot change status. Save it as a cancelled bill.

**Balances and stock stay yours.** We never write `Old_bal` or `item_qty`. The app shows `Old_bal` plus bills you haven't reflected yet, and stock minus them. After you import bills (`Y`), send `sync-custmast` / `sync-itemmast` as usual: from then on the app counts each bill once, in your figures.

Bill header (main fields):

| Field | Meaning |
|---|---|
| `bill_no`, `bill_seq`, `fin_year` | `S-451/26-27`, 451, `26-27` |
| `bill_date`, `bill_time` | India time |
| `status`, `imported_at` | `N` / `Y` / `C`; when you marked it `Y` |
| `gst_type`, `company`, `customer`, `place_of_supply`, `inter_state` | Snapshots at bill time |
| `trx_total` (= `trx_netamount`), `total_paise` | Bill total (rupees; exact paise) |
| `tax_summary` | `R`: per rate `taxable`, `cgst`, `sgst` (or `igst` when inter-state). `C`/`N`: no rates |
| `trx_disc` | Total of line discounts (information only, already inside the line amounts) |
| `pay_mode`, `amount_received`, `balance_before`, `balance_after` | `CASH`/`UPI`/`CREDIT` |
| `amount_in_words` | e.g. "Rupees Two Hundred Thirty Six Only" |
| `user_code`, `user_name`, `client_bill_id` | Rep and the app's retry key |

Bill lines have the order line fields (`item_code`, `item_name`, `item_qty`, `item_free`, `item_mrp`, `item_price` (rate without tax), `item_tax`, `item_disc`, `item_cess`, `item_netrate`, `item_uom`, `hsn_code`, `trx_total`) plus `taxable`, `tax_amount`, `bill_no`, `line_no`, `status`.

```
GET /pull-billmast?updated_since=2026-12-01T00:00:00.000Z&last_id=6750…a1&limit=1

200
{ "data": [{ "_id": "6750…b2", "comp_code": "C001", "bill_no": "S-451/26-27", "bill_seq": 451, "fin_year": "26-27",
    "bill_date": "2026-12-02", "bill_time": "11:05:42", "status": "N", "imported_at": null, "gst_type": "R",
    "customer": { "code": "1001", "name": "Cust", "gstin": "", "state_code": "27", "state_name": "Maharashtra" },
    "trx_total": 236, "total_paise": 23600,
    "tax_summary": { "kind": "CGST_SGST", "rates": [{ "rate": 18, "taxable": 200, "cgst": 18, "sgst": 18, … }], … },
    "pay_mode": "UPI", "amount_received": 100, "balance_before": 500, "balance_after": 636,
    "amount_in_words": "Rupees Two Hundred Thirty Six Only", "updatedAt": "2026-12-02T05:35:42.120Z", …,
    "items": [{ "line_no": 1, "item_code": "I1", "item_qty": 2, "item_free": 1, "item_price": 100, "item_tax": 18, "trx_total": 236, … }] }],
  "next_last_id": "6750…b2", "next_updated_since": "2026-12-02T05:35:42.120Z", "count": 1 }

POST /update-bill-status
{ "bill_no": "S-451/26-27", "status_flag": "Y", "updated_at": "2026-12-02T05:35:42.120Z" }

200
{ "message": "Bill status updated successfully",
  "data": { "bill_no": "S-451/26-27", "new_status": "Y", "imported_at": "2026-12-02T06:00:00.000Z", "updatedAt": "…" } }
```

### 7.3 Errors (billing mode)

| Status | When |
|---|---|
| 400 | Invalid settings (`gst_type`, `modules`, prefix/separator characters, GSTIN, `bill_start_no` going backwards or below 1, next bill number over 16 characters); invalid status or `last_id`/`updated_since`/`updated_at` |
| 403 | Billing is not enabled for this company (`modules` without `B`), or another company's settings |
| 404 | Bill not found for this company |
| 409 | Stale bill (`updated_at` differs); the bill is a placeholder |
