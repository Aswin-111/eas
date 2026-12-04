# Insights: `GET /insights`

The app's Insights screen calls this route. Only the app uses it: the billing program doesn't call it and nothing it uses has changed. The route only reads data. It doesn't change orders, bills or their fields.

## Request

```
GET /insights?from=2026-11-06&to=2026-12-05
Authorization: Bearer <app token>
x-mac-address: <device id>
```

- Auth works like `GET /order-reports`: the app token plus a whitelisted device (`auth` + `appGuard`). Without them you get a 401.
- Module guard: the company needs module `O` or `B`. Orders are counted only with `O` and bills only with `B`, because those are the modules `/order-reports` and `/bill-reports` need. A company with orders only gets zero for every bill figure, not a 403.
- `from` / `to` are IST calendar dates (`YYYY-MM-DD`) and both are included. Both are optional: if `to` is missing it is today in IST, and if `from` is missing it is 29 days before `to`, so the default is 30 days. An invalid date, `from` after `to`, or a range of more than 366 days gets a 400 with `{ "message": "..." }`.
- Older servers don't have this route and return 404. The app then falls back to its own figures.

## What is counted

- **Visibility** is the same as the list routes: the rep's own `comp_code` + `user_code`. For bills, placeholder bill numbers (`placeholder: true`) are also left out.
- **Day:** each order or bill belongs to the IST (UTC+05:30) calendar day of its stored `createdAt`. `ord_date` / `bill_date` are not used. A day runs from 18:30Z the day before to 18:29:59.999Z.
- **Cancelled** orders (`status_flag` C) and bills (`status` C) are left out of every figure.
- **Amounts** are integer paise taken from stored values. An order uses `Math.round(trx_netamount * 100)`. A bill uses `total_paise`, with `received_paise` for collected. Orders and in-app bills are separate documents (a bill is never made from an order), so sales = orders + bills and nothing is counted twice.
- **Top items:** the 5 items with the highest value in the range, ordered by value. The value is the sum of `Math.round(trx_total * 100)` over the order lines (`ordtrxfiles`, joined on `comp_code` + `ord_no`) and bill lines (`billtrxfile`, joined on `comp_code` + `bill_id`) of the documents counted. `qty` is the sum of `item_qty`.
- **Payment mix:** the bills in the range, grouped by `pay_mode` (CASH / UPI / CREDIT), with the sum of `total_paise` and the count for each.

## Response

```json
{
  "range":    { "from": "2026-11-06", "to": "2026-12-05", "days": 30 },
  "previous": { "from": "2026-10-07", "to": "2026-11-05", "days": 30 },
  "totals": { "sales_paise": 0, "orders_paise": 0, "orders_count": 0, "bills_paise": 0,
              "bills_count": 0, "collected_paise": 0, "avg_bill_paise": 0 },
  "previous_totals": { "...": "same keys" },
  "daily": [ { "date": "2026-11-06", "sales_paise": 0, "orders_paise": 0, "bills_paise": 0,
               "orders_count": 0, "bills_count": 0, "collected_paise": 0 } ],
  "previous_daily": [ "...one per day of previous" ],
  "months": [ { "month": "2026-07", "sales_paise": 0, "orders_paise": 0, "bills_paise": 0, "mtd": false } ],
  "top_items": [ { "item_code": "821", "item_name": "…", "value_paise": 0, "qty": 0 } ],
  "payment_mix": { "cash_paise": 0, "upi_paise": 0, "credit_paise": 0,
                   "cash_count": 0, "upi_count": 0, "credit_count": 0 }
}
```

- `previous` has the same length as `range` and ends the day before `from`.
- `daily` / `previous_daily` have one entry per day, oldest first. Days with no sales are filled with zeros.
- `months` covers the 6 calendar months (IST) ending with the month of `to`, oldest first. The last month counts only up to `to` and has `mtd: true`.
- `avg_bill_paise` = `round(bills_paise / bills_count)`, or 0 when there are no bills.

## Indexes

The route uses indexes that already exist, so it adds no new ones. The orders and bills queries use `{ comp_code: 1, user_code: 1, createdAt: -1 }` on `ordmasts` and `billtrxmast`. The order lines join uses `{ comp_code: 1, ord_no: 1, line_no: 1 }` on `ordtrxfiles`, and the bill lines join uses `{ bill_id: 1, line_no: 1 }` on `billtrxfile`. `scripts/ensure-indexes.js` creates all of them.

Code: `services/insightsService.js`, `controllers/insights.controller.js`. Tests: `tests/api/insights.test.js`.
