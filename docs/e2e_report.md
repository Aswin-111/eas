# Automated end-to-end run: report (2026-12-02)

What was built, what ran against the production dump of 2026-12-01, and what still needs a person.

## How to run

From the project root, in PowerShell:

```powershell
.\backend\scripts\e2e-run.ps1                    # everything, reusing the local DB
.\backend\scripts\e2e-run.ps1 -Restore <dump.tgz> # restore a dump first
.\backend\scripts\e2e-run.ps1 -Only api           # api | phone | print | admin
.\backend\scripts\e2e-run.ps1 -KeepCompany        # keep TEST01 afterwards
```

Results go to `_e2e_data\run-<timestamp>\`:
- `run.log` and `summary.json`;
- `api.log` and `api-results.json`;
- `phone-*.log` and `phone-*.json`;
- `screens\`, `printer\job-NNN.bin/png/json`, `pdfs\`.

`_e2e_data` is outside every repository.

### What the script does

1. Starts the compose services: Mongo 27018 and Redis 6386.
2. With `-Restore`, restores the dump.
3. Creates TEST01 from 110111 with all items (2181) and all customers (487).
   - Users TESTAPI and TESTBILL get new passwords every run, passed through environment variables and never printed.
4. Starts the backend on :8080 with the default `HOST`.
5. Starts the fake printer on :9101.
6. Runs the API suite.
7. Runs the phone suite over USB:
   - sets `adb reverse` (phone 8080 → 8080, phone 9100 → 9101), keeps the screen on, turns animations off and grants the Bluetooth permissions;
   - builds one debug APK;
   - **probe:** logs in as TESTBILL, reads the device ID from the "not approved" screen, and whitelists it on TEST01 (no bypass);
   - **main** (gst N), then **R**, then **C**: switches `gst_type` between runs with `set-company-settings.js`.
8. Pulls the bill PDFs, collects the printer results and cleans up:
   - removes TEST01 and stops the backend and printer;
   - restores the phone's animation and stay-awake settings, removes `adb reverse` and uninstalls the debug app.

**Why port 9101:** on this laptop port 9100 is taken by VS Code's Dart DevTools, so the fake printer listens on 9101. The app still prints to `127.0.0.1:9100` on the phone.

**Why the APK isn't rebuilt between phases:** a rebuilt APK is reinstalled, and `flutter drive` uninstalls the app when it finishes unless `--keep-app-running` is passed. Either one resets the app's device ID (`device_id_v1`). So the script builds one APK, reuses it for every phase, and the test reads its phase from the server.

## Results

| Suite | Result |
|---|---|
| API on real data (`npm run e2e`, 5 files) | **16/16 pass**, also inside the orchestrator |
| Backend `npm test` | 490/490 (34 files) |
| ezbiz `flutter test` | 196/196; `flutter analyze` unchanged at 89 |
| Phone: probe and device approval | pass (login refused, ID read, whitelisted, next run logged in) |
| Phone: flows 1–6 | **not green yet**: the last run's failures were two test bugs, fixed after that run and not yet re-run (see below) |
| Fake printer | 14 unit tests pass; 32 app-generated jobs decode cleanly; the 2 jobs the phone printed in the last run pass |
| whitelist_admin on the phone (§5) | not done (no time left) |

### API suite (against TEST01, all pass)

**Items**
- 2181/2181 rows over 110 pages of 20.
- No duplicates or gaps.
- Every price parses: 1895 whole numbers, 286 with decimals.

**Orders**
- Test item: 18 % tax, 15 % discount, CASH customer. Totals equal `money.js`.
- Qty 1 → 2 → 3 → 1 returns to the original totals.
- Saving with no change keeps every amount.
- Re-opened lines keep their 15 % discount.

**Billing-software endpoints**
- Paging with `updated_since` + `last_id` over equal timestamps has no misses or repeats (11 line tie groups and 1 header tie group).
- The default response keys are unchanged; `?extended=1` adds the new fields.
- Status changes N→Y→C and Y→N work.
- A stale `updated_at` gets 409.

**Billing mode (N, R, C)**
- Each type: a cash bill, then a credit bill with a part payment.
- Numbers start at `TEST-001/26-27` and run consecutively.
- 20 parallel bills are unique and consecutive, with no placeholders.
- No GST type set gives 409.
- R: CGST+SGST for a same-state customer, IGST for another state. The test GSTIN is `32AAPFU0939F1Z4`, checksum-valid and local only.
- C: no tax lines.
- `display_balance` and `display_stock` move by the right amounts.

**Order PDF**
- `X-Bill-Renderer: chrome`, the PDF parses, and its text contains the order number and the amount.
- The order template prints amounts without "₹".

**Real data, read-only** (`check-order-totals`)
- 1262 real orders, 0 with wrong totals.
- 81 lines may have been re-opened (110111: 52, 12880: 29). This is the known open question from `fix_report.md`.

### Phone suite (`ezbiz/integration_test/e2e_test.dart`)

**Last run:** probe and approval passed, two test prints reached the fake printer, and the R/C switches worked. The flows failed on two problems in the test itself, not the app:
1. **Customer tap:** `find.text('CASH')` also matched the search field holding "CASH", so the test tapped the field instead of the customer row. Now it matches only a `Text`.
2. **Settings screen:** controls high up the screen (paper width) weren't built while the list was scrolled down. The new `reveal()` scrolls until they exist.

Both fixes are committed (ezbiz `ef6559f`) but haven't run on the phone yet. **Next step:** one `.\backend\scripts\e2e-run.ps1` run, then fix whatever it shows.

**What each flow checks, against `money.dart` first and then the server:**
1. **Item list:** scroll to the last item; rows seen = server total, no duplicates, every row has a name and a rate, and wholesale is shown as text.
2. **Cart:** qty 1→2→3→1, totals on screen and on the server.
3. **Edit order:** saving with no change keeps every amount; the discount is kept on re-open; qty 2 gives the new totals.
4. **Bills N:**
   - the "can't edit" warning, bill number format, heading, and total;
   - balance = old + bill − received, matching the payment sheet;
   - credit bill with part payment; consecutive numbers;
   - history shows "Saved"; reopen and reprint;
   - PDF from the app's own PDF code, pulled with adb and checked with `pdftotext`.
5. **Bills R and C:** the same checks; R has CGST/SGST, C has the composition line and no tax.
6. **Printing over TCP:**
   - the logo is set through the app's own settings code (`DeviceBillSettings.saveLogo`);
   - test prints (ruler, logo, sample bill N) at 58 mm and 80 mm, in text and image mode;
   - every real bill is printed.

## Bugs fixed

| Repo | Commit | Fix |
|---|---|---|
| ezbiz | `07cca11` | The Settings "Sample bill R" printed CGST 18.01 on 200 @ 18 %, so its tax rows came to 1 paisa more than the total. Its "Cut" test printed 46-character lines on 32-column paper. In image mode, logos lost their greys (now dithered at print size, as in text mode). Three unit tests cover these. |
| backend | `4c95345` | `restore-prod-dump.ps1` failed whenever its output was redirected to a log: mongorestore writes to stderr, which PowerShell 5.1 turns into an error. Also, `create-test-company.js` gained `--items all`, `--customers all`, `--password-env` and `--skip-masters`, with a unit test. |

No backend money or response-shape issue was found.

## Fake printer findings not changed

- **Duplicate "Received" line:** every bill prints "Received" twice, after "Paid by" and in the balance lines. `billing_mode_spec.md` asks for exactly this, so I left it.
- **Free qty on 58 mm:** "2 + 1 free" doesn't fit the Qty column, so that item's line takes three extra lines.
- **Width of logo-only jobs:** the decoder can't tell the paper width of a job that is only a logo, so it uses `--paper`. Job 002 of the last run was sent at 58 mm and rendered at 80 mm.

## Timings (local, laptop under load)

| What | Time |
|---|---|
| Full item pull, page size 20 (as the app) | 2.1 s (3.7–6.7 s on a busier run) |
| Full item pull, page size 500 | 0.4 s |
| Order list (page of 10) | 38 ms |
| Order create with Chrome PDF | 350 ms |
| 20 parallel bills | 288 ms |
| `check-order-totals` over all real data | 2.6 s |
| Whole run: API, APK build, 4 phone phases, cleanup | about 9 minutes |

## Receipt PNGs

**Last run:** `_e2e_data\run-20261202-203906\printer\`
- `job-001.png`: 58 mm width ruler. It fits 32 columns and the partial-cut mark is there.
- `job-002.png`: logo test (raster). The logo is sharp.

**Validation set from the printer build:** 32 jobs written by the app's own code, decoded in the scratchpad (not kept):
- N, R and C sample bills at 58 and 80 mm, in text and image mode, with a logo;
- every test print;
- a 2-copy IGST bill;
- a Malayalam company name.

All decode with no unknown commands.

## Data notes

- **Odd tax rate:** one 110111 item has `item_tax` 185, probably meant to be 18.5; it comes from the billing software's data.
- **Placeholder GSTINs:** every real customer's `cust_gst` holds a 3-character placeholder, never a valid GSTIN.

## Still needs a person

- **Bluetooth printing on a real printer:** pairing, permissions dialog, paper and cut. Use `ezbiz/docs/printer_testing.md`.
- **Real paper:** print darkness, ₹ in text mode (prints "Rs."), Malayalam and Hindi in image mode.
- **System UI the suite doesn't drive:** the Share sheet, the gallery picker for the logo and Bluetooth pairing.
- **whitelist_admin on the phone** (§5).

## Dropping the restored database

The restored production data stays in local Mongo for re-runs. To drop it:

```powershell
docker exec ezbiz_mongodb mongosh ezbiz --quiet --eval "db.dropDatabase()"
```
