# Release: backend (billing mode) + ezbiz 1.2.0 + whitelist_admin

This is the single release, in order. Every server command is one line. The server runs the backend under pm2 as `easybiz-backend` and `itemSyncWorker`, behind nginx at `https://ezbiz.co.in/ezbizserver`.

| | Value |
|---|---|
| Production now | `2df04ae` |
| This release | backend `main` |
| Node | **≥ 22.12.0** (puppeteer 25) |
| New env variable | `HOST` (step 3). Nothing else is new or renamed since `2df04ae` |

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

### ezbiz 1.2.0 (3): what reps will notice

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

Reps can keep using the old app until they install this one; the server supports both.

### whitelist_admin 1.1.0 (2): what admins will notice

- **Company search** keeps up with fast typing, and old results never overwrite newer ones.
- **Lists stay on screen** if a refresh fails; a short message says so.
- **Devices without a name** show "Unnamed device".
- **Errors in plain words**, for example "This device is already approved for this company."

## EzBiz redesign (1.3.0) — waiting for owner approval

- The redesign lives on the ezbiz branch `feat/redesign`. It does not ship with this release.
- It is merged into `main` only after the owner approves, as ONE `--no-ff` merge commit:

```
git checkout main && git merge --no-ff feat/redesign
```

- Record that merge hash in `ezbiz/docs/redesign/ROLLBACK_UI.md`. That file also explains how to bring the old UI back (`git revert -m 1 <merge-hash>`) and how to bring the redesign back again (revert the revert).
- It needs a backend with `GET /insights`. Without it, the Insights screen falls back quietly to the app's own figures.
- Review APKs (project root, outside the repos): `review_builds/ezbiz-1.3.0-redesign-arm64.apk` and `review_builds/ezbiz-1.3.0-redesign-armv7.apk`.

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

## 7. Build and hand out the apps (on the build PC, not the server)

```
cd ezbiz && flutter build apk --release
```

- Output: `build/app/outputs/flutter-apk/app-release.apk`, version 1.2.0 (3).
- It points at production by default (no `--dart-define`).
- It is signed with the same key as before, so it installs over the current app.

```
cd whitelist_admin && flutter build apk --release
```

Output: `build/app/outputs/flutter-apk/app-release.apk`, version 1.1.0 (2).

**Per-ABI APKs (for the 1.3.0 build; 1.2.0 stays universal as above):**

```
cd ezbiz && flutter build apk --release --target-platform android-arm,android-arm64 --android-project-arg=ezbiz-abi-splits=true --android-project-arg=disable-abi-filtering=true
```

- Outputs are in `build/app/outputs/apk/release/`:
  - `app-arm64-v8a-release.apk`: give this to almost every rep. It runs on any phone from the last ~6 years.
  - `app-armeabi-v7a-release.apk`: only for old 32-bit phones. If the arm64 APK says "App not installed" on an old phone, give this one.
- x86_64 is not built or handed out.
- Both APKs have the same versionCode, with no per-ABI offsets (the project's Gradle config does this). So either one installs over the 1.2.0 universal APK, and later universal or per-ABI updates install over them.
- Do NOT use `flutter build apk --split-per-abi`. It adds versionCode offsets (1000/2000).
- After this command, the Flutter tool prints a "Built …app-release.apk" line. That line refers to an older file. Take the APKs from `build/app/outputs/apk/release/`.
- Not sure of a phone's ABI? Check Settings → About phone, or just try arm64 first.

**Handing out:**
- Reps can keep the old APK until they install 1.2.0; the server supports both.
- Billing mode needs 1.2.0, and the billing program must send `modules` with `B` (`BILLING_INTEGRATION.md` §0).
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
