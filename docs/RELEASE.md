# Release: backend (billing mode) + ezbiz 1.2.0 + whitelist_admin

This is the single release, in order. Every server command is one line. The server runs the backend under pm2 as `easybiz-backend` and `itemSyncWorker`, behind nginx at `https://ezbiz.co.in/ezbizserver`.

| | Value |
|---|---|
| Production now | `2df04ae` |
| This release | backend `main` |
| Node | **≥ 22.12.0** (puppeteer 25) |
| New env variable | `HOST` (step 3). Nothing else is new or renamed since `2df04ae` |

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
