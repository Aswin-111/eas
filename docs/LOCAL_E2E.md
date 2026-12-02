# Local end-to-end test: real phone + printer against the laptop backend

This guide tests the whole app (orders, billing, printing) on a real Android phone over Wi-Fi, against the backend running on this laptop. Nothing touches the production server.

Run all commands in **PowerShell** from the project root (the folder that holds `backend\` and `ezbiz\`) unless a step says otherwise.

You will need:
- **The laptop's Wi-Fi IP:** run `ipconfig` and take the "IPv4 Address" under your Wi-Fi adapter, e.g. `192.168.1.23`.
- **A production dump folder (optional):** a `mongodump` folder downloaded from the server's `/root/db-backup-*`.
- **The phone's device ID:** the app shows it on the first login attempt (step 6).

## 1. Start the local services

```powershell
docker compose -f backend\docker-compose.yml up -d
docker compose -f backend\docker-compose.yml ps
```

- **MongoDB:** container `ezbiz_mongodb`, on `127.0.0.1:27018` (volume `backend_mongodb_data`).
- **Redis:** container `ezbiz_order_redis`, on `127.0.0.1:6386`.
  - It is only needed for item sync, and it has no volume.
  - It uses 6386 because other projects' Redis containers already use 6379, 6380 and 6383 on this laptop. Don't use `ezbiz-redis` (6379); it belongs to another project.

Both are bound to 127.0.0.1, so only the backend (not the phone) talks to them.

**Backend settings.** Set these in your shell when you start the backend (step 4); `.env` values never override them. That way your `backend\.env`, which points at 27017, stays as it is:

| Variable | Local value |
|---|---|
| `MONGO_URI` | `mongodb://127.0.0.1:27018/ezbiz` |
| `REDIS_URL` | `redis://127.0.0.1:6386` |
| `JWT_SECRET` | Any local value of 16+ characters. Your `.env` already has one. To make a new one: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Never reuse the production secret |
| `PORT` | `8080` (default) |
| `HOST` | leave unset: the default `0.0.0.0` listens on all interfaces, so the phone can reach it. Production behind nginx sets `127.0.0.1` |
| `BILLING_GUARD` | `log` (default) |
| `NODE_ENV` | leave unset (detailed errors locally) |

## 2. (Optional) Restore a production dump

```powershell
.\backend\scripts\restore-prod-dump.ps1 C:\path\to\db-backup-2026-12-01
```

- **What it does:** copies the dump into the `ezbiz_mongodb` container and runs `mongorestore --drop --nsInclude 'ezbiz.*'` there. It replaces the local `ezbiz` collections.
- **Safety:** it refuses to run unless the target is the local `ezbiz_mongodb` container on 127.0.0.1:27018.
- **Accepted folders:** the dump folder (containing `ezbiz\`) or the `ezbiz` folder itself. Gzipped dumps are detected.
- **Without a dump:** you need some company with items and customers in the local database to copy from in step 3.

## 3. Create the test company TEST01

```powershell
cd backend
$env:MONGO_URI = "mongodb://127.0.0.1:27018/ezbiz"
node scripts/create-test-company.js --from <real comp_code, e.g. 110111> --to TEST01 --items 300 --customers 30 `
  --user TESTBILL --password <choose one> --gst N --modules O,B --prefix TEST- --format 000
```

- **Copies:** 300 items and 30 customers from `--from` (customer balances set to 0).
- **Creates:**
  - the rep `TESTBILL` (password stored as a bcrypt hash and never printed);
  - the company settings, through the same code as the billing software's `POST /sync-compmast`.
- **Prints:** the database it used and the next bill number (`TEST-001/26-27`).
- **Re-running:** refreshes TEST01. It refuses a `--to` company that has real data (unless `--force`) and only ever writes TEST01's documents.

You will add the phone's device ID in step 6.

## 4. Run the backend

```powershell
cd backend
$env:MONGO_URI = "mongodb://127.0.0.1:27018/ezbiz"
$env:REDIS_URL = "redis://127.0.0.1:6386"
npm run dev
```

Expect `Server is running on 0.0.0.0:8080` and `MongoDB connected`. The server listens on all interfaces (`HOST` unset), so the phone can reach `http://<laptop IP>:8080`.

- Another project's container (`cdl-local-nginx-1`) also maps port 8080. Keep it stopped, or set `$env:PORT = "8081"` and use 8081 everywhere below.
- **Item sync (optional):** in a second window with the same `$env:` lines, run `node workers/itemSyncWorker.js`.

**Windows Firewall:** run this once, in PowerShell **as Administrator**. It allows port 8080 from **Private** networks only:

```powershell
New-NetFirewallRule -DisplayName "ezbiz local backend 8080 (Private)" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private
Get-NetConnectionProfile   # your Wi-Fi must show NetworkCategory : Private
# If it shows Public: Set-NetConnectionProfile -InterfaceAlias "Wi-Fi" -NetworkCategory Private
```

To remove the rule later: `Remove-NetFirewallRule -DisplayName "ezbiz local backend 8080 (Private)"`.

**Check from the phone:** open `http://<laptop IP>:8080/` in its browser. It should say "Welcome to the API".

## 5. Build and install the debug APK

```powershell
cd ezbiz
flutter build apk --debug --dart-define=API_BASE_URL=http://<laptop IP>:8080
adb install -r build\app\outputs\flutter-apk\app-debug.apk
```

- Debug builds allow plain HTTP to the laptop; release builds don't.
- Without `adb`, copy `app-debug.apk` to the phone and open it.
- Phone and laptop must be on the same Wi-Fi.

## 6. Log in as TESTBILL

1. Log in with `TESTBILL` and your password. The first attempt is refused because the device is not approved yet. The message shows the phone's **device ID**.
2. Whitelist it by re-running step 3 with `--device <that ID>` added. Your other options can stay as they were.
3. Log in again. Home shows **New Order** and **New Bill** buttons (modules O,B).

## 7. Check orders

1. Tap **New Order**, pick a customer, add items (change qty, discount, free qty) and tap **Generate Bill**. The order PDF opens.
2. Check **Order History** in the menu: open the order, edit it, save it and check the total.

## 8. Check billing as N, then R, then C

Bills use the company's GST type at the moment they are saved. Switch it between runs with the server still running (no app re-login needed):

```powershell
cd backend; $env:MONGO_URI = "mongodb://127.0.0.1:27018/ezbiz"
node scripts/set-company-settings.js --comp TEST01 --gst_type N
node scripts/set-company-settings.js --comp TEST01 --gst_type R --comp_gst_num 27AAPFU0939F1ZV
node scripts/set-company-settings.js --comp TEST01 --gst_type C --comp_gst_num 27AAPFU0939F1ZV
```

For each type:
1. Tap **New Bill** and pick a customer.
2. Add items and tap **Save Bill**. Confirm "Bills can't be edited after saving".
3. Choose Cash, UPI or Credit, including a part payment.
4. On the result screen check the title:
   - N: **BILL**, no GSTIN or tax.
   - R: **TAX INVOICE**, GSTIN, HSN, CGST/SGST and the tax summary.
   - C: **BILL OF SUPPLY**, with the composition line.
5. Also check the amount in words, the old/new balance, and **Share PDF**.

Then check:
- **Bills** in the menu: status "Saved", reprint and share.
- The customer's balance on Home: it rises by bill total − received.
- Item stock in the catalogue: it falls by qty + free.
- **R with IGST:** give a customer a GSTIN from another state, e.g. `29AAGCB7383J1Z4`. In mongosh: `db.custmasts.updateOne({comp_code:"TEST01", cust_code:"<code>"}, {$set:{cust_gst:"29AAGCB7383J1Z4"}})`. Then bill them and check for IGST.

To try modules O only or B only, re-run step 3 with `--modules O` or `--modules B`, then log out and back in on the phone.

## 9. Set up the printer

Follow `ezbiz/docs/printer_testing.md`: pair, pick, width ruler, characters per line, logo, text or image mode, cut, sample bills, then a real bill with 2 copies.

## 10. Clean up

```powershell
cd backend; $env:MONGO_URI = "mongodb://127.0.0.1:27018/ezbiz"
node scripts/create-test-company.js --remove --to TEST01
docker compose -f docker-compose.yml stop
```

`--remove` deletes everything for TEST01 (items, customers, users, devices, orders, bills, counters, company record) and nothing else. It refuses a company it did not create unless `--force`.

The same script works against the server later (`MONGO_URI` from the server's environment). Use a unique `--to`, and always check the "Database:" line it prints before trusting the result.
