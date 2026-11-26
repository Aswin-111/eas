# Billing program integration (order server)

For the developer of the billing program. Everything here is optional and backward compatible: a billing program that changes nothing keeps working exactly as before.

All requests send `Authorization: Bearer <token>` except login. Base URL as today.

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

## 5. Wholesale rate in item sync

`POST /sync-itemmast` (unchanged). The app shows each item's **`item_price2`** as the read-only "Wholesale" rate, next to MRP (`item_mrp`) and the retail rate (`item_price1`). Wholesale customers (`cust_type` `W`) are charged `item_price2` when it is above 0. Send it in every item row; `0` or missing shows "—" in the app.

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
