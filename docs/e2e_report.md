# Automated end-to-end run: report (2026-12-02)

What was built, what ran against the production dump of 2026-12-01, and what still needs a person.

## Status: green

The full run `run-20261202-212928` passed every part:

| Part | Result |
|---|---|
| API suite | 16/16 |
| Phone, main phase (gst N) | 48/48 checks |
| Phone, R phase | 25/25 checks |
| Phone, C phase | 25/25 checks |
| Bill PDFs | 6/6 |
| Fake printer | 14/14 jobs |

It took 9 minutes. Flakiness runs are listed under "Flakiness" below.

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
| Backend `npm test` | 493/493 (34 files) |
| ezbiz `flutter test` | 196/196; `flutter analyze` unchanged at 89 |
| Phone: probe and device approval | pass (login refused, ID read, whitelisted, next run logged in) |
| Phone: flows 1–6 (N, R, C) | **98/98 checks** |
| Bill PDFs from the app's own PDF code | 6/6 (heading, number of the series, TOTAL; R has CGST+SGST; C has the composition line and no tax; N has no GSTIN) |
| Fake printer | 16 unit tests; **14/14 jobs** in the run: test prints at 58/80 mm in text and image mode, plus the real N, R and C bills, each printed after saving and again from history |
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

All flows pass on the USB phone (Android 16). Scrolling the full list of 2181 items takes about 108 s.

**Test fixes on the way to green** (the app itself needed none):
- **Customer tap:** `find.text('CASH')` also matched the search field holding "CASH". The test now matches only a `Text`.
- **Settings screen:** controls high up the screen weren't built while the list was scrolled down. The new `reveal()` scrolls until they exist.
- **Item scroll:** the test was scrolling the page instead of the item list. It now scrolls the list that holds the item cards.
- **Order history:** the order number is 1, so "text containing 1" matched other rows. The test now matches `Order #N` exactly.
- **Edit save:** the test tapped "Save Order" while the item dialog was still closing. It now waits for the dialog to be gone, for the "Save changes?" confirmation, and for the edit page to close. No fixed delays.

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
| backend | `db60def` | **"Can't reach the server" on a bill saved after a pause.** Node closes idle keep-alive connections after 5 s, but the app's HTTP client keeps them for 15 s. A POST sent 5–15 s after the previous request could reuse a socket the server had already closed; the C credit bill failed this way in one run. The server now keeps idle connections for 65 s. In production nginx keeps connections for 75 s, so the race mostly doesn't happen there, but direct callers on port 8080 benefit. A unit test covers it. |
| backend | `e80282d` | The fake printer compared the Settings sample bills (`7/26-27`) with the database. Bills outside the company's series are now not compared; a missing number inside the series still fails. |
| backend | `4c95345` | `restore-prod-dump.ps1` failed whenever its output was redirected to a log: mongorestore writes to stderr, which PowerShell 5.1 turns into an error. Also, `create-test-company.js` gained `--items all`, `--customers all`, `--password-env` and `--skip-masters`, with a unit test. |

No backend money or response-shape issue was found.

## Receipt review (looked at each bill PNG)

**N bill `TEST-001/26-27`, 80 mm text mode**
- Logo, BILL, no GSTIN.
- Line 2 × 100.00 = 200.01.
- Old balance + this bill − received = new balance.

**R bill `TEST-003/26-27`**
- TAX INVOICE, GSTIN, place of supply Kerala (32).
- Taxable 169.50 + CGST 15.26 + SGST 15.25 = 200.01; the odd paisa goes to CGST, as specified.
- The tax summary rows add up.

**C bill `TEST-005/26-27`**
- BILL OF SUPPLY with the composition line directly under it, and no tax lines.

**Sample bills at 58 mm**
- Text mode fits 32 columns, and image mode fills 384 dots.
- Free qty takes three extra lines (see below).

**Observation, not a money issue:** N and C bills print the rate as 100.00 with an amount of 200.01 for qty 2. The stored rate is 84.75 before 18 % tax, which is 100.005 with tax; the amount uses the unrounded value, as the cart formula does everywhere. A customer may ask why 2 × 100.00 = 200.01.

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
| Whole run: API, APK build, 4 phone phases, cleanup | 9 minutes |
| Phone: scroll through all 2181 items | 108 s |

## Receipt PNGs

**Full green run:** `_e2e_data\run-20261202-212928\printer\`, 14 jobs, all pass.

| Jobs | What |
|---|---|
| 001–004 | 58 mm: ruler, logo, sample bill N in text mode, sample bill N in image mode |
| 005–008 | 80 mm: the same four |
| 009–010 | N bill `TEST-001/26-27`, printed and reprinted |
| 011–012 | R bill `TEST-003/26-27`, printed and reprinted |
| 013–014 | C bill `TEST-005/26-27`, printed and reprinted |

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
- **whitelist_admin on the phone** (§5): not done in either session (time).

## Flakiness

After the full green run, the phone suite ran twice more (`-Only phone`):

| Run | Result |
|---|---|
| `run-20261202-213854` | **green**: 98/98, PDFs 6/6, printer 14/14 |
| `run-20261202-214849` | **1 check failed**: flow 1 stopped at the test's 8-minute scroll cap with 1308 of 2181 rows seen. Every other check passed (97/98), and so did PDFs 6/6 and printer 14/14 |

**Not fixed yet** (hard stop). In every other run the same scroll took 107–109 s; here it took more than 480 s, after four back-to-back runs on the phone. Likely causes:
- the phone throttling under heat;
- the catalogue getting slower as it holds more rows, which a rep with a long list would also feel.

Next steps:
- **Settle the cause:** time the scroll per 100 rows, and watch `dumpsys thermalservice` during the run.
- **Change the test's stop rule:** stop when the app has no more pages to load, not after a time cap. Never lower the row count.

## Dropping the restored database

The restored production data stays in local Mongo for re-runs. To drop it:

```powershell
docker exec ezbiz_mongodb mongosh ezbiz --quiet --eval "db.dropDatabase()"
```

## Session 3 (2026-12-03): emulator, slow scroll, GSTIN, admin

**Target:** from now on the Android emulator (AVD `Offline_Order_API_35`).
- `e2e-run.ps1` uses it by default: it starts the emulator headless if none is running, waits for boot, and shuts it down only if it started it.
- A phone is used only with `-Device <adb serial>`.
- Every adb call now passes `-s <serial>`, so a connected phone is never touched by accident.

### Slow scroll: verdict

The phone slowed down; the app does not. On the emulator (debug build), time per 100 rows across all 2181 items stays flat and even falls:

| Measure | Start of list | End of list |
|---|---|---|
| Time per 100 rows | 3.7 s | 2.1 s |
| Average frame build | 32 ms (first 300 rows, includes warm-up) | 12 ms (last 300 rows) |

- **Page loads:** each takes about 0.4 s of spinner.
- **Conclusion:** the phone's single 8-minute run, after four back-to-back runs, was the phone (heat). Nothing in the app changed for speed.
- **Code notes:** each page copies the list (two reference copies per page, O(n)), which measures as negligible. The list is a lazy `ListView.builder`.
- **New stop rule:** stop when the list is at its end and the app starts no further page load (its spinner never appears); a 20-minute cap only guards against a hang.
- **Recorded on every run** in `phone-main.json → item_scroll`: time per 100 rows, page load times and frame build times.

### Customer GSTINs

Real customers (1575, test companies excluded):

| `cust_gst` | Customers |
|---|---|
| Valid GSTIN | 870 |
| Empty string | 630 |
| Malformed: 15 characters, wrong format or check character | 70 |
| Malformed: shorter typos (13–14 characters) | 5 |

There are **no 3-character placeholder codes**; that earlier note was wrong.

**Backend** (already correct; now covered by a test, `2b88e80`):
- A customer GSTIN that isn't valid counts as none: the bill shows `customer.gstin` as "".
- Place of supply is the company's state, and tax is CGST+SGST, never IGST.
- The test covers a wrong check character, a short typo and 3-character codes.

**App** (`35e294b`): the bill (screen, print and PDF) prints a customer GSTIN only when it has the GSTIN shape, so a bad value in an older or foreign bill never prints.

### Item tax outside 0–40 %

Only one item: **item code 821** (company 110111), tax 185. Probably meant to be 18.5.

### Keep-alive

Already as asked: `keepAliveTimeout` 65 s, `headersTimeout` 66 s; the test checks headersTimeout > keepAliveTimeout (`db60def`).

### Bugs found on the emulator

**Fixed: empty-cart message overflow** (`4ac0e4f`).
- The message under "Your cart is empty" overflowed when the space left was short, e.g. with the keyboard open.
- The emulator run logged a 3.3 px RenderFlex overflow at `userdetail.dart:944`.
- It now scrolls. A widget test at the emulator's screen size fails before the fix and passes after.

**Open: page header on a tall keyboard.**
- With a keyboard taller than about 328 dp on a 780 dp screen, the cart page's header (customer card + search) no longer fits above it, and that page Column overflows too.
- It's a layout decision (for example, hide the customer card while typing), so I didn't change it.

### whitelist_admin on the emulator

New suite `whitelist_admin/integration_test/admin_e2e_test.dart`, run by `e2e-run.ps1 -Only admin` and in the full run. It uses a local-only test admin E2EADMIN:
- `scripts/create-test-admin.js` refuses any non-local MONGO_URI and only touches admins it created.
- The admin is removed at cleanup.

The flow:
1. A wrong password shows a friendly message.
2. Log in.
3. Company search: type, clear, type again.
4. Open TEST01; every device on the server is listed.
5. Approve (add) a test device, checked on the server.
6. A duplicate add shows a friendly message and saves nothing.
7. Revoke (delete) it, checked on the server.

The production default URL is unchanged (`API_BASE_URL` dart-define, plain HTTP in debug builds only).

### Session 3 results

**Full run on the emulator:** `run-20261203-162925`.

| Part | Result |
|---|---|
| API suite | 16/16 |
| Phone, main phase (gst N) | 48/48 checks |
| Phone, R phase | 25/25 checks |
| Phone, C phase | 25/25 checks |
| Bill PDFs | 6/6 |
| Fake printer | 14/14 jobs |
| whitelist_admin | **not green** |
| Cleanup | all done: emulator shut down, TEST01 and E2EADMIN removed |

- **Item scroll on this run:** first 100 rows 2.3 s, last 100 rows 1.8 s, still flat.
- **Earlier emulator run** (`run-20261203-161015`): one flake. The C phase couldn't tap Login because the emulator's keyboard covered it. Fixed in the test (ezbiz `46c7d55` and later): it closes the keyboard and scrolls the button into view before tapping, as a rep would.
- **whitelist_admin:** the wrong-password step passed ("Invalid credentials", a friendly message). The correct login then didn't go through. The screenshot shows the password field still holding the 30-character wrong password, so the test's second text entry never replaced it. The server answered correctly. This is a test-side problem, not yet fixed (hard stop). Next step: clear the field explicitly before typing again, and confirm the field's value before tapping Sign in.
- **Flakiness:** the two extra phone runs on the emulator were not done this session (hard stop).

## Session 4 (2026-12-03): keyboard layout, admin green

### Order page with a tall keyboard (decided by the owner)

**Change** (ezbiz `918ff26`): while the item search has focus and the keyboard is open, the customer card collapses to a one-line bar (`CustomerBar`) with the customer's name.
- Tapping the bar expands the full card; the full card returns when the keyboard closes.
- The edit-order page, which has the same card and search, behaves the same way.
- No change to data, flow or order contents.

**Widget tests** (`test/small_screen_layout_test.dart`, 360×640 dp, keyboards 260 / 328 / 400 dp):
- **Order page:** the search box, the first result and the customer's name stay visible, with no overflow. Tapping the bar expands the card, and closing the keyboard restores it. With the keyboard open but the search not focused, the full card stays.
- **Edit order** (catalogue search focused): the same checks.

**Other screens at the same sizes:**

| Screen | Result |
|---|---|
| Login | no overflow |
| Printer settings | no overflow |
| Cart with items (no text field there, so no keyboard) | no overflow |
| **Bill payment sheet** | overflowed by 66 px with the amount field focused and a 328 dp keyboard. Now it scrolls (`5dab3c6`) and "Save Bill" stays reachable; the test fails without the fix |

### whitelist_admin

**Green:** 9/9 checks in `-Only admin` (`run-20261203-171027`). Three test-side causes were fixed (whitelist_admin `1298aa3`, `f92f4f8`), with no app change:
1. **Re-entered fields:** a re-typed field kept its old value. The test now focuses, clears, types, and confirms the field's value.
2. **Taps during a page slide:** taps now wait until transitions have settled.
3. **App-wide SnackBar:** the duplicate-device SnackBar outlived its page and covered "Delete device". Taps now wait until no SnackBar is showing.

**Wording note for the owner:** the duplicate message says "This device is already whitelisted for this comp_code". It's friendly enough to pass, but "comp_code" is internal wording.

### Runs

**Full run 1** (`run-20261203-165558`):
- API 16/16; phone 48 + 25 + 25; PDFs 6/6; printer 14/14.
- Admin 8/9: the SnackBar issue, fixed afterwards and confirmed green in the admin-only run.

**Not done (hard stop):** a full run with every fix together, and the two extra full runs for flakiness.

## Session 5 (2026-12-04): final verification

**Plain wording:** admin and login errors no longer show internal names (`dbcadc5`, whitelist_admin `84d783d`).
- The duplicate device message is now "This device is already approved for this company."
- Others: "Company is required.", "Company, device ID and label are all required.", "Device not specified.", "Device ID is required." (login), "Sign-in failed. Please try again." (admin app).
- Status codes and response fields are unchanged, and billing-software messages are untouched.
- The admin suite now checks the exact duplicate message.

**Three green full runs in a row** on the emulator, with every fix in:

| Run | API | Phone N/R/C | PDFs | Printer | Admin |
|---|---|---|---|---|---|
| `run-20261204-153823` | 16/16 | 48 + 25 + 25 | 6/6 | 14/14 | 9/9 |
| `run-20261204-155229` | 16/16 | 48 + 25 + 25 | 6/6 | 14/14 | 9/9 |
| `run-20261204-160157` | 16/16 | 48 + 25 + 25 | 6/6 | 14/14 | 9/9 |

**Before the count of three:**
- One run stopped at once because Docker Desktop wasn't running after a restart (clear message in `docker.log`). Starting Docker fixed it, and the restored data was intact.
- One run's admin check counted device rows before the list had loaded. The test now waits for the rows (whitelist_admin `33b136c`), and the count started again.

**Release check:**

| Check | Result |
|---|---|
| Backend `npm test` | 496/496 |
| ezbiz | `flutter test` 207/207; `flutter analyze` 89 (baseline, no new issues) |
| whitelist_admin | `flutter test` 40/40; analyze clean |
| ezbiz release APK | 1.2.0+3, 68.8 MB, built |
| whitelist_admin release APK | 1.1.0+2, 46.9 MB, built |

Both APKs build without R8 missing-class messages and point at the production URL by default.

The backend suite fails when run while the APKs build (in-memory Mongo start-up times out under load). Run alone, it passes.

**Screenshots:** `current_ui_screenshots/` in the project root (outside every repo), from the last run.
- 50 screens: login, device approval, orders, edit order, printer settings, N/R/C bills, history and whitelist_admin.
- `receipts/`: 14 receipt images.
- They show item and customer names from the restored production data, so keep the folder local.

## Session 6 (2026-12-05): redesign 1.3.0 review build

Same suite, run against the redesign (ezbiz `feat/redesign` at `60ad1a5`, version 1.3.0+4) and the backend `main` with `GET /insights` merged.

**Three green full runs in a row on the final commit** (emulator, cold boot):

| Run | API | Phone N/R/C | PDFs | Printer | Admin |
|---|---|---|---|---|---|
| `run-20261205-151441` | 16/16 | 51 + 27 + 27 | 6/6 | 14/14 | 9/9 |
| `run-20261205-152614` | 16/16 | 51 + 27 + 27 | 6/6 | 14/14 | 9/9 |
| `run-20261205-153634` | 16/16 | 51 + 27 + 27 | 6/6 | 14/14 | 9/9 |

The phone checks grew from 48 + 25 + 25: the swipe-to-save warning check on each bill, and the "Order #N placed" snackbar check.

Earlier the same day: three green runs on `69d4e24` (`032358`, `033439`, `034527`). Then the text-scale pass found two overflows (fixed in `60ad1a5`), so the count restarted. Runs on `60ad1a5`: `041800` green, `115035` emulator died (broken quick-boot snapshot), `120404` green, `122051` phase C stuck (below). The three runs above came after the fixes.

**Catalogue scroll (all 2,181 items), first / last 100 rows:**

| Run | First 100 | Last 100 |
|---|---|---|
| Baseline (old UI, 2026-12-03) | 3.7 s | 2.1 s |
| `run-20261205-041800` | 2.18 s | 1.35 s |
| `run-20261205-151441` | 1.72 s | 1.51 s |
| `run-20261205-152614` | 2.08 s | 1.05 s |
| `run-20261205-153634` | 1.67 s | 0.92 s |

Two runs in between (`120404`: 5.36 / 1.43 s, `122051`: 5.82 / 3.27 s) were slow throughout, with frame build times about 3x higher (71–77 ms against 15–30 ms per 300 rows) on unchanged scroll code. The laptop's battery was at 9 % at the time, so the CPU was probably throttled. The runs above are on the same code.

**Text scale 1.3 at 360 x 640 dp, animations off** (`run-20261205-041053`): phase main 51/51, no overflow errors. Screenshots: `redesign_screens/stage-7-text130-360x640/` (36). The pass found two real overflows in the cart view with the keyboard open (`userdetail.dart`). They were fixed in `60ad1a5`, and a widget test now covers them (`test/small_screen_layout_test.dart`). Phases R and C were not run in that setup: the emulator crashed at that size and font scale. The bill screens they use are covered by the 1.3 widget tests. The emulator settings were reset afterwards.

**Contrast:** `test/contrast_test.dart` checks 246 text/background pairs against WCAG (4.5:1, or 3:1 for large text). All pass, none skipped. The lowest values: 3.13 (Today card paise, large text) and 4.50 (quiet text on the splash gradient's last stop).

**Reduce motion:** with animations off, the stills show at once (no fade, pulse or ring), the spinner is a still ring, and the splash skips its animation. Widget tests cover each slot, and the 1.3 run above had animations off.

**Changes to the E2E setup this release:**
- AVD RAM 2 → 4 GB and heap 256 → 512 MB.
- Packages resolved offline (`--no-pub`), so a pub.dev outage can't break a run.
- The emulator always cold-boots (`-no-snapshot`). A broken quick-boot snapshot made one boot take 8 minutes and then killed the emulator.
- A phone phase is retried once if the emulator's adb link drops.
- A phone phase is retried once if no report appears within 20 minutes (`-PhaseTimeoutMin`). In `122051` the test stayed on the native splash: `convertFlutterSurfaceToImage()` never returned, before the app had even started.
- Retries are logged; none were needed in the three runs above.

## Release 1.3.0 (2026-12-05): ezbiz `main` after the redesign merge

Two green full runs in a row on ezbiz `main` (redesign merge `d4a28af`, 1.3.0+4) and backend `main` (`/insights`, IST order dates `d92959b`):

| Run | API | Phone N/R/C | PDFs | Printer | Admin | Scroll first / last 100 |
|---|---|---|---|---|---|---|
| `run-20261205-181819` | 16/16 | 51 + 27 + 27 | 6/6 | 14/14 | 9/9 | 2.21 s / 1.39 s |
| `run-20261205-182947` | 16/16 | 51 + 27 + 27 | 6/6 | 14/14 | 9/9 | 1.72 s / 1.09 s |

Before the merge, `run-20261205-173800` (feat/redesign with the IST fix) was green after one retry: `flutter drive` stalled for 20 minutes before the app started in phase C, and the watchdog stopped it and the retry passed.
