# Release 1.3.0: backend (billing mode, insights, IST order dates) + ezbiz 1.3.0 + whitelist_admin 1.2.0

This is the single release, in order. Every server command is one line. The server runs the backend under pm2 as `easybiz-backend` and `itemSyncWorker`, behind nginx at `https://ezbiz.co.in/ezbizserver`.

| | Value |
|---|---|
| Production now | `2df04ae` |
| This release | backend `main`; ezbiz `main` 1.3.0 (4), redesign merged in `d4a28af`; whitelist_admin `main` 1.2.0 (3), redesign merged in `5c0be53` |
| Node | **≥ 22.12.0** (puppeteer 25) |
| New env variable | `HOST` (step 3). Nothing else is new or renamed since `2df04ae` |
| App signing certificate (SHA-256) | `26ad26ec62d971ec56066561bdb4f87625d34f0d2f768e515b045edfee18fa9d` (unchanged; step 7 checks it) |

## Checklist (details in the numbered steps)

1. Node ≥ 22.12 and a clean `git status` (step 0).
2. Back up the database (step 1).
3. Pull `main`, `npm ci --omit=dev`, install chrome-headless-shell, run `ensure-indexes` (step 2).
4. `HOST=127.0.0.1` only if nothing else reaches port 8080 (step 3).
5. Restart **by name**: `pm2 restart easybiz-backend itemSyncWorker` (step 4).
6. Smoke checks: `/test`, login and an order on a throw-away company, Chrome renderer (step 5).
7. Build the APKs, check the signing certificate, and hand them out: arm64 to almost every rep (step 7).
8. After the deploy: create `TEST01` for the billing integration (step 9). No real company gets module B until that integration is tested.

## What's in this release

### Backend: commits since production `2df04ae`

| Commit | What it does |
|---|---|
| `1312b43` | Billing mode spec |
| `ba39b6b` | Billing mode server: company settings, bill numbering, bills, balances and stock |
| `f7d67ae` | Bills are refused until the company's GST type is set |
| `0e2866f`, `8001803` | Spec clarifications (Stage 2, printing rules) |
| `0b88c54` | Local end-to-end setup and the test-company script |
| `74dc602` | `HOST` setting for the listen address (default 0.0.0.0) |
| `2517ac7` | Puppeteer 25 (needs Node ≥ 22.12) |
| `ea90e6d` | Release prep: `ensure-indexes`, compatibility tests, release docs |
| `4c95345` | Test-company script: copy all masters; passwords from env; restore script logs correctly |
| `61021ee` | Real-data API end-to-end suite (`npm run e2e`) |
| `d3239b4` | Fake ESC/POS printer for end-to-end runs |
| `fdcb068` | One-command end-to-end orchestrator and report |
| `db60def` | Idle connections kept 65 s (no more "can't reach server" after a pause) |
| `e80282d`, `55cdb8a` | End-to-end checks: sample prints, bill PDFs, refused devices |
| `2b88e80` | Test: an invalid customer GSTIN counts as none on bills |
| `489984d` | Local-only test admin script |
| `ff048f3` | End-to-end runs on the emulator by default; admin suite |
| `dbcadc5` | Plain-word errors for admin and login ("This device is already approved for this company.") |
| `d93bfa9`, `d1a2d9c`, `4b0ecf9`, `f5620ac`, `1cf1fde` and this doc | End-to-end report and release doc updates |
| `696eb61` (merge of `feat/insights`) | New `GET /insights` for the app's Insights screen. App-only and additive: it only reads data, and no existing route changes (`INSIGHTS.md`) |
| `d92959b` | New orders store `ord_date` / `ord_time` in IST (before: the UTC date, so orders placed 00:00–05:30 IST got the previous day). Same string formats; old orders unchanged; the billing program needs no change (owner confirmed) |
| merge of `admin-modules` (2026-12-10) | New admin routes `GET /admin/company-modules`, `GET/PUT /admin/company-modules/:comp_code` for the Whitelist Admin Sales & billing screen; `sync-compmast` also records who changed `modules`. Additive: no existing route changes shape (`BILLING_INTEGRATION.md` §7.1) |
| `2b10b3e`, `f41e5a3`, `7127838`, `86564e6`, `0dea356` and this doc | End-to-end runner (cold boot, stuck-phase retry) and docs |

### ezbiz 1.3.0 (4): what reps will notice

**New look** (the redesign the owner approved): a Home dashboard with today's figures, an Insights screen with charts, a new History, an item sheet, swipe to save, and receipt-style cards. Money, printing and the server calls work exactly as in 1.2.0. To bring the old look back, see `ezbiz/docs/redesign/ROLLBACK_UI.md` (merge `d4a28af`).

**Also in this version (the 1.2.0 changes, for reps who never installed 1.2.0):**


- **New Bill** (only for companies with billing switched on):
  - pick a customer, add items, and confirm the "Bills can't be edited after saving" warning;
  - choose Cash, UPI or Credit (part payments allowed);
  - get a numbered bill with old and new balance.
- **Bills list:** see past bills, open, reprint or share them as PDF.
- **Printing:** to Bluetooth or Wi-Fi receipt printers (58 or 80 mm), with your own logo, test prints in Settings, and several copies.
- **Correct totals:** changing quantity no longer changes the rate, and discounts stay when a line is reopened.
- **Wholesale rate** shown (read-only) on items.
- **Clearer messages** when the server can't be reached, and nothing is lost when you retry.
- **While searching items** with the keyboard open, the customer card shrinks to a one-line bar, so the results stay visible. Tap it to see the full card.
- **Payment screen** scrolls above a tall keyboard.

Reps can keep using the old app until they install this one; the server supports both. Printed rates show two decimals (owner decision).

### whitelist_admin 1.2.0 (3): what admins will notice

- **Same look as the ezbiz app**: teal and amber, the EzBiz logo, and an icon-only bottom bar with Companies and Sales & billing. The gear opens Settings (who is signed in, server, version, Sign out).
- **Companies** show "Orders" / "Bills" chips. Tap a company for its **Devices** and its **Sales & billing**.
- **Add device** is a sheet with a **Paste** button. It pulls the ID out of the rep's "Send ID to admin" message.
- **Sales & billing** turns New order and New bill on or off for a company, after a confirm step. It shows who changed it last, and when (IST). Reps see the change after they sign out and sign in again.
- Needs this backend (`/admin/company-modules`). Against an older server the company list still works without chips, and Sales & billing says the server needs an update.
- Rollback to the 1.1.0 look: `whitelist_admin/docs/ROLLBACK_UI.md`.

## 0. Before you start (on the server, in the backend folder)

```
node -v
```

The version must be 22.12.0 or newer. If it isn't, stop: upgrade Node first, because puppeteer 25 will not install.

```
git status --short
```

This must print nothing (no local edits). `.env` is ignored by git.

## 1. Back up the database

```
mongodump --out /root/db-backup-$(date +%F)
```

Check that the folder exists and has an `ezbiz` directory before going on.

## 2. Code, dependencies, Chrome, indexes

```
git fetch && git checkout main && git pull --ff-only
```

```
npm ci --omit=dev
```

```
npx puppeteer browsers install chrome-headless-shell
```

If Chrome later fails to start (step 5 shows `X-Bill-Renderer: pdfkit`), install its system libraries and restart:

```
npx puppeteer browsers install chrome-headless-shell --install-deps
```

```
node scripts/ensure-indexes.js
```

- **What it does:** creates the billing-mode indexes and any other missing ones. It never drops anything and is safe to run again.
- **Expected:** the `Database:` line shows the production database; every collection says "created …" or "all present"; and no `FAILED` line.
- **If a line says FAILED:** usually duplicate `comp_code` rows in `compmasts`. Fix the duplicates and run it again. Mongoose also builds these indexes at startup, but it doesn't report failures.

## 3. Listen on 127.0.0.1 only (`HOST`)

Pre-check: nothing may use port 8080 directly, other than nginx on the same machine.

```
ss -tn state established '( sport = :8080 )'
```

- **Every peer is 127.0.0.1 (or the list is empty):** add `HOST=127.0.0.1` to `.env`.
- **Any other address:** something reaches port 8080 directly, e.g. the billing program bypassing nginx. Leave `HOST` unset (all interfaces, as today) for now, and find that caller first.

## 4. Restart (by name only)

```
pm2 restart easybiz-backend itemSyncWorker
```

Never use `pm2 restart all` (other apps run on this server), and never `--update-env`.

```
pm2 logs easybiz-backend --lines 30 --nostream
```

Expect `Server is running on 127.0.0.1:8080` (or `0.0.0.0:8080`), `[pdf] bills render with Chrome …` and `MongoDB connected`.

## 5. Smoke checks

```
curl -s https://ezbiz.co.in/ezbizserver/test
```

This should print `done`.

Use a throw-away company for the login and the order, so no real data is touched. Copy `<comp_code>` from a real company:

```
node scripts/create-test-company.js --from <comp_code> --to SMOKE01 --items 5 --customers 2 --user SMOKEUSER --password <pw> --device smoke-device --gst N --modules O,B
```

```
curl -s -X POST https://ezbiz.co.in/ezbizserver/login -H 'Content-Type: application/json' -d '{"user_name":"SMOKEUSER","user_password":"<pw>","mac_address":"smoke-device"}'
```

This returns `{"token":"…","user":{…},"company":{…}}`. Copy the token.

```
curl -s -D - -o /tmp/smoke.pdf -X POST https://ezbiz.co.in/ezbizserver/orders -H 'Authorization: Bearer <token>' -H 'x-mac-address: smoke-device' -H 'Content-Type: application/json' -d '{"customer":{"code":"1","name":"Smoke"},"order_details":[{"item_code":"S1","item_name":"Smoke test","item_price1":1,"qty":1}]}' | grep -i -E 'HTTP/|x-bill-renderer'
```

Expect `200` and `X-Bill-Renderer: chrome`; `head -c 5 /tmp/smoke.pdf` prints `%PDF-`. If it shows `pdfkit`, bills still work (PDFKit fallback), but run the `--install-deps` command from step 2 and restart.

Company modules from Whitelist Admin (admin routes). Sign in with your Whitelist Admin username and password:

```
curl -s -X POST https://ezbiz.co.in/ezbizserver/login -H 'Content-Type: application/json' -d '{"user_name":"<admin user>","user_password":"<admin pw>"}'
```

Copy the token (its `user.role` is `admin`).

```
curl -s -X PUT https://ezbiz.co.in/ezbizserver/admin/company-modules/SMOKE01 -H 'Authorization: Bearer <admin token>' -H 'Content-Type: application/json' -d '{"modules":["O"]}'
```

Expect `{"message":"Saved","data":{"comp_code":"SMOKE01","modules":["O"],…,"modules_updated_src":"admin"},"warnings":[…]}`.

```
curl -s https://ezbiz.co.in/ezbizserver/admin/company-modules/SMOKE01 -H 'Authorization: Bearer <admin token>'
```

Expect `"modules":["O"]`. SMOKE01 is removed in the next command, so nothing needs undoing.

```
node scripts/create-test-company.js --remove --to SMOKE01
```

```
rm -f /tmp/smoke.pdf
```

## 6. Rollback (if anything is wrong)

```
git checkout 2df04ae
```

```
npm ci --omit=dev
```

```
pm2 restart easybiz-backend itemSyncWorker
```

If you set `HOST` in step 3, you may leave it: `2df04ae` ignores it and listens on all interfaces.

**The old code is safe with the new data:**
- It never reads the new collections (`billtrxmast`, `billtrxfile`) or the `bill:*` counters.
- It ignores the new CompMast fields (`modules`, `bill_*`, `bank_*`, `upi_id`) and `last_synced_at` on customers and items.
- The new indexes only speed up queries; the unique `comp_code` index on `compmasts` doesn't affect it, since the old code never writes CompMast.
- Old-APK and billing-program requests keep working as before.

Bills made during the release window stay in the database for when the release is retried.

## 7. Build, check and hand out the apps (on the build PC, not the server)

Build both apps from `main`. The ezbiz build makes one APK per ABI:

```
cd ezbiz && flutter build apk --release --target-platform android-arm,android-arm64 --android-project-arg=ezbiz-abi-splits=true --android-project-arg=disable-abi-filtering=true
```

- Outputs are in `build/app/outputs/apk/release/`: `app-arm64-v8a-release.apk` and `app-armeabi-v7a-release.apk`, both version 1.3.0 (4).
- They point at production by default (no `--dart-define`).
- Ignore the "Built …app-release.apk" line the Flutter tool prints. It refers to an older file.
- Do NOT use `flutter build apk --split-per-abi`. It adds versionCode offsets (1000/2000), and a later universal APK would then not install over it.
- x86_64 is not built or handed out.

```
cd whitelist_admin && flutter build apk --release
```

Output: `build/app/outputs/flutter-apk/app-release.apk`, version 1.2.0 (3).

**Check the signing certificate (stop if it differs).** Many reps already have the app, so every APK must be signed with the same certificate, or it won't install over theirs. Run this for each APK (`apksigner` is in the Android SDK `build-tools` folder):

```
apksigner verify --print-certs <apk>
```

The `certificate SHA-256 digest` line must be exactly:

```
26ad26ec62d971ec56066561bdb4f87625d34f0d2f768e515b045edfee18fa9d
```

If it shows anything else, **stop. Do not hand the APK out.** Find out which key signed it, and build again with the usual one. The signing setup stays unchanged (owner decision).

Copy the release files to `release_builds/1.3.0/` (project root, outside the repos): `ezbiz-1.3.0-arm64.apk`, `ezbiz-1.3.0-armv7.apk`; and `whitelist_admin-1.2.0.apk` to `release_builds/whitelist_admin-1.2.0/`.

**Which APK to give a rep:**
- **`ezbiz-1.3.0-arm64.apk`**: almost every rep. It runs on any phone from the last ~6 years.
- **`ezbiz-1.3.0-armv7.apk`**: only if the arm64 APK says "App not installed" (old 32-bit phones).
- Not sure? Try arm64 first, or check Settings → About phone.
- Both have the same versionCode (4), so either installs over 1.2.0 or the old app, and later updates install over them.
- `whitelist_admin-1.2.0.apk` is for admins only, never for reps. It installs over 1.1.0.

**Handing out:**
- Reps can keep the old APK until they install 1.3.0; the server supports both.
- Billing mode needs 1.3.0, and the billing program must send `modules` with `B` (`BILLING_INTEGRATION.md` §0).
- Printer setup: `ezbiz/docs/printer_testing.md`.

## 8. Watch for a week, then enforce

```
pm2 logs easybiz-backend --lines 5000 --nostream | grep billing-guard
```

Each `[billing-guard]` line shows a billing route called with the wrong token type or for another company. Expected: none, or only lines you can explain.

After at least 7 days with no unexpected lines, set `BILLING_GUARD=enforce` in `.env` and run:

```
pm2 restart easybiz-backend
```

Those requests then get 403 instead of a log line. To undo, set `BILLING_GUARD=log` and restart.

## 9. After the deploy: TEST01 for the billing integration

The owner tests his billing program against a test company before any real company uses bills.

1. Create TEST01 on production from one of the owner's companies. Run this on the server, in the backend folder. Billing modules O and B are on; GST type N to start:

   ```
   node scripts/create-test-company.js --from <owner comp_code> --to TEST01 --items all --customers all --user <user> --password-env TEST01_PW --gst N --modules O,B
   ```

   Set `TEST01_PW` in the shell first, so the password stays out of the shell history and the logs. The script only writes TEST01 documents and never prints the database URI or the password.
2. The owner signs in to the ezbiz app on his phone as that user. The app shows "waiting for approval" with the device ID. **Approve that device in whitelist_admin** (company TEST01).
3. He points his billing program at TEST01 and tests: orders, bills, the R and C GST types (change them with `node scripts/set-company-settings.js --comp TEST01 --gst_type R`, or `C` plus `--comp_gst_num`), pulls and status updates (`BILLING_INTEGRATION.md`).
4. **Never give a real company module B until his integration has been tested on TEST01.** Until then, real companies stay on module O only.
5. When he's done: `node scripts/create-test-company.js --remove --to TEST01`.
