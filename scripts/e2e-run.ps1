<#
.SYNOPSIS
  Automated end-to-end run: real data, the USB phone, captured printer output.

.EXAMPLE
  .\backend\scripts\e2e-run.ps1                      # everything, reusing the local DB
  .\backend\scripts\e2e-run.ps1 -Restore C:\dumps\ezbiz-dump-2026-12-01.tgz
  .\backend\scripts\e2e-run.ps1 -Only api            # api | phone | print | admin
  .\backend\scripts\e2e-run.ps1 -KeepCompany         # leave TEST01 for a look afterwards
  .\backend\scripts\e2e-run.ps1 -Device <adb serial>  # a USB phone instead of the emulator

  Target: the Android emulator (AVD -Avd, default Offline_Order_API_35). If no
  emulator is running it is started headless and shut down at the end; one
  that was already running is left running. A phone only with -Device.

  Local only: Mongo 127.0.0.1:27018 and Redis 127.0.0.1:6386 (docker compose),
  the backend on 127.0.0.1:8080, the fake printer on 127.0.0.1:9101. The phone
  reaches both through `adb reverse` (phone 8080 -> 8080, phone 9100 -> 9101; the
  laptop's 9100 is often taken by Dart DevTools).

  Results: _e2e_data\run-<timestamp>\ (run.log, backend.log, api.log,
  phone-*.log, screens\, printer\ (job-NNN.bin/png/json), pdfs\, summary.json).
  Passwords are generated per run and never printed or saved.
#>
param(
  [string]$Restore,
  [ValidateSet('all', 'api', 'phone', 'print', 'admin')][string]$Only = 'all',
  [switch]$KeepCompany,
  # A phone is used only when named here (adb serial); otherwise the emulator.
  [string]$Device,
  [string]$Avd = 'Offline_Order_API_35',
  # A phone phase with no report after this many minutes is stopped and
  # retried once (the longest phase, main, takes about 7 minutes).
  [int]$PhaseTimeoutMin = 20
)
$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$backend = Join-Path $root 'backend'
$ezbiz = Join-Path $root 'ezbiz'
$admin = Join-Path $root 'whitelist_admin'
$run = Join-Path $root ("_e2e_data\run-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Force $run | Out-Null
$runLog = Join-Path $run 'run.log'

$COMP = 'TEST01'
$FROM = '110111'
$API_DEVICE = 'e2e-api-device'
$GSTIN_KL = '32AAPFU0939F1Z4' # checksum-valid local test GSTIN (Kerala), not a real registration
$APP_ID = 'com.example.ezbiz'

$results = [ordered]@{}
$procs = @{}
$phoneTouched = $false
$phoneBefore = @{}

function Log([string]$msg) {
  $line = "$(Get-Date -Format 'HH:mm:ss') $msg"
  Write-Host $line
  Add-Content -Path $runLog -Value $line -Encoding utf8
}
function Step([string]$name) { Log "==== $name" }
function Fail([string]$msg) { throw "E2E: $msg" }
function NewPassword { $b = New-Object byte[] 18; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b).Replace('+', 'A').Replace('/', 'B').TrimEnd('=') }

# Runs a native command; output goes to $logFile (and its last lines to the console on failure).
function Native([string]$logFile, [string]$exe, [string[]]$argv, [string]$cwd = $backend, [switch]$AllowFail) {
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Push-Location $cwd
  try {
    & $exe @argv 2>&1 | ForEach-Object { "$_" } | Where-Object { $_ -notmatch '^[VDIWE]/' -or $_ -match '^I/flutter' } | Add-Content -Path $logFile -Encoding utf8
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
    $ErrorActionPreference = $old
  }
  if ($code -ne 0 -and -not $AllowFail) {
    Get-Content $logFile -Tail 15 | ForEach-Object { Write-Host "  | $_" }
    Fail "$exe $($argv[0]) failed (exit $code), see $logFile"
  }
  return $code
}

function Invoke-Adb([string[]]$argv) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $pre = if ($script:serial -and $argv[0] -ne 'devices') { @('-s', $script:serial) } else { @() }
  $out = (& adb.exe @($pre + $argv) 2>&1 | ForEach-Object { "$_" }) -join "`n"
  $ErrorActionPreference = $old
  return $out.Trim()
}

function WaitHttp([string]$url, [string]$expect, [int]$seconds = 60) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 $url
      if ($r.Content -match $expect) { return }
    } catch {}
    Start-Sleep -Milliseconds 500
  }
  Fail "$url did not answer within ${seconds}s"
}

function TestCompany([string[]]$extra) {
  Native (Join-Path $run 'company.log') 'node' (@('scripts/create-test-company.js', '--to', $COMP, '--gst', 'N', '--modules', 'O,B', '--prefix', 'TEST-', '--format', '000') + $extra) | Out-Null
}

# One APK for every phase, kept installed between phases (--keep-app-running;
# otherwise `flutter drive` uninstalls the app at the end, which resets its
# device ID). The test picks its phase from the server (login refused /
# the company's gst_type).
function BuildPhoneApk {
  $defs = @(
    '--dart-define=API_BASE_URL=http://127.0.0.1:8080',
    '--dart-define=E2E_USER=TESTBILL',
    "--dart-define=E2E_PASSWORD=$($env:E2E_PW_BILL)"
  )
  # Packages come from the local pub cache only (one offline `pub get`, then
  # --no-pub everywhere): a pub.dev outage can't break a run.
  Log 'resolving packages offline (log: phone-pub.log)'
  Native (Join-Path $run 'phone-pub.log') 'flutter' @('pub', 'get', '--offline') $ezbiz | Out-Null
  Log 'building the debug APK with the E2E suite (log: phone-build.log)'
  Native (Join-Path $run 'phone-build.log') 'flutter' (@('build', 'apk', '--debug', '--no-pub', '--target', 'integration_test/e2e_test.dart') + $defs) $ezbiz | Out-Null
  $script:apk = Join-Path $ezbiz 'build\app\outputs\flutter-apk\app-debug.apk'
}

# flutter drive with a watchdog: if no report appears within $PhaseTimeoutMin
# minutes, the drive process tree is stopped and "<log>.timeout" is written.
function Invoke-Drive([string]$log, [string[]]$driveArgs, [string]$json) {
  $dog = Start-Job -ArgumentList $script:serial, $json, $log, $PhaseTimeoutMin -ScriptBlock {
    param($serial, $json, $log, $min)
    $end = (Get-Date).AddMinutes($min)
    while ((Get-Date) -lt $end) { if (Test-Path $json) { return }; Start-Sleep -Seconds 5 }
    if (Test-Path $json) { return }
    Set-Content -Path "$log.timeout" -Value "no report after $min min" -Encoding utf8
    Get-CimInstance Win32_Process -Filter "Name='dart.exe'" |
      Where-Object { $_.CommandLine -match 'flutter_tools\.snapshot"?\s+drive\s' -and $_.CommandLine -match [regex]::Escape($serial) } |
      ForEach-Object { & taskkill.exe /T /F /PID $_.ProcessId | Out-Null }
  }
  try { return (Native $log 'flutter' $driveArgs $ezbiz -AllowFail) }
  finally { Stop-Job $dog -ErrorAction SilentlyContinue; Remove-Job $dog -Force -ErrorAction SilentlyContinue }
}

function Invoke-PhonePhase([string]$phase) {
  $env:E2E_OUT = $run
  $env:E2E_PHASE = $phase
  $log = Join-Path $run "phone-$phase.log"
  Log "phone phase $phase (log: phone-$phase.log)"
  Invoke-Adb @('shell', 'am', 'force-stop', $APP_ID) | Out-Null # keeps the app's data (device ID)
  $driveArgs = @('drive', '-d', $script:serial, '--no-pub', '--driver', 'test_driver/integration_test.dart', '--target', 'integration_test/e2e_test.dart', '--use-application-binary', $script:apk, '--keep-app-running')
  $json = Join-Path $run "phone-$phase.json"
  $code = Invoke-Drive $log $driveArgs $json
  # The emulator's adb link sometimes drops right at the start of a phase
  # ("Service has disappeared", no report written, no app crash in logcat),
  # and the test sometimes never starts (stuck on the native splash before
  # app.main(), watchdog stops it). Retry such a phase once; the retry is
  # logged and kept in its own log.
  $hung = Test-Path "$log.timeout"
  if (-not (Test-Path $json) -and ($hung -or (Select-String -Path $log -Pattern 'Service has disappeared' -Quiet))) {
    $why = if ($hung) { "no report after $PhaseTimeoutMin min (stuck), stopped" } else { 'driver lost the app (adb link dropped)' }
    Log "  phase $phase`: $why; retrying once (log: phone-$phase-retry.log)"
    $script:results["phone-$phase-retried"] = $true
    $log = Join-Path $run "phone-$phase-retry.log"
    Invoke-Adb @('shell', 'am', 'force-stop', $APP_ID) | Out-Null
    $code = Invoke-Drive $log $driveArgs $json
  }
  $report = if (Test-Path $json) { Get-Content $json -Raw | ConvertFrom-Json } else { $null }
  if ($report -and $phase -ne 'probe' -and $report.approved -eq $false) {
    $script:results["phone-$phase"] = [ordered]@{ exit = $code; checks = 0; failed = 1; failures = @("device $($report.device_id) not approved (app reinstalled?)") }
    Log "  phase $phase`: login refused, device not approved"
  } elseif ($report -and $report.checks) {
    $failed = @($report.checks | Where-Object { -not $_.ok })
    $script:results["phone-$phase"] = [ordered]@{ exit = $code; checks = @($report.checks).Count; failed = $failed.Count; failures = @($failed | ForEach-Object { "[$($_.flow)] $($_.name): $($_.detail)" }) }
    foreach ($f in $failed) { Log "  FAIL [$($f.flow)] $($f.name)" }
    Log "  phase $phase`: $(@($report.checks).Count - $failed.Count)/$(@($report.checks).Count) checks passed (exit $code)"
  } elseif ($phase -ne 'probe') {
    $script:results["phone-$phase"] = [ordered]@{ exit = $code; checks = 0; failed = 1; failures = @('no report (see log)') }
    Log "  phase $phase`: no report (exit $code)"
  }
  return $report
}

function AdbDevices { @((Invoke-Adb @('devices')) -split "`n" | Where-Object { $_ -match "`tdevice$" } | ForEach-Object { ($_ -split "`t")[0] }) }

# The emulator by default (started headless when none is running); a phone
# only with -Device.
function Select-Device {
  if ($script:serial) { return }
  if ($Device) {
    if ((AdbDevices) -notcontains $Device) { Fail "device $Device is not in 'adb devices'" }
    $script:serial = $Device
    Log "  target: $Device (-Device)"
    return
  }
  $emu = @(AdbDevices | Where-Object { $_ -like 'emulator-*' })
  if ($emu.Count -eq 0) {
    $exe = Join-Path $env:LOCALAPPDATA 'Android\Sdk\emulator\emulator.exe'
    if (-not (Test-Path $exe)) { Fail "emulator not found at $exe" }
    Log "  starting emulator $Avd (headless)"
    $script:emuProc = Start-Process -FilePath $exe -ArgumentList @('-avd', $Avd, '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot') -PassThru -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $run 'emulator.log') -RedirectStandardError (Join-Path $run 'emulator.err.log')
    $end = (Get-Date).AddSeconds(300)
    while (($emu = @(AdbDevices | Where-Object { $_ -like 'emulator-*' })).Count -eq 0) {
      if ((Get-Date) -gt $end -or $script:emuProc.HasExited) { Fail 'emulator did not appear in adb devices (emulator.err.log)' }
      Start-Sleep 2
    }
  }
  $script:serial = $emu[0]
  $end = (Get-Date).AddSeconds(300)
  while ((Invoke-Adb @('shell', 'getprop', 'sys.boot_completed')) -ne '1') {
    if ((Get-Date) -gt $end) { Fail "emulator $($script:serial) did not finish booting" }
    Start-Sleep 2
  }
  $how = if ($script:emuProc) { 'started by this run' } else { 'already running' }
  Log "  target: $($script:serial) (emulator, $how)"
}

function RestorePhone {
  if (-not $script:phoneTouched) { return }
  foreach ($k in $script:phoneBefore.Keys) {
    $v = $script:phoneBefore[$k]
    if ($v -and $v -ne 'null') { Invoke-Adb @('shell', 'settings', 'put', 'global', $k, $v) | Out-Null }
  }
  if ($script:phoneBefore['stay_on_while_plugged_in'] -eq '0') { Invoke-Adb @('shell', 'svc', 'power', 'stayon', 'false') | Out-Null }
  Invoke-Adb @('reverse', '--remove-all') | Out-Null
  Invoke-Adb @('uninstall', $APP_ID) | Out-Null
  Log 'phone settings restored, adb reverse removed, debug app uninstalled'
}

try {
  $env:MONGO_URI = 'mongodb://127.0.0.1:27018/ezbiz'
  $env:REDIS_URL = 'redis://127.0.0.1:6386'
  Remove-Item Env:HOST -ErrorAction SilentlyContinue
  $env:E2E_PW_API = NewPassword
  $env:E2E_PW_BILL = NewPassword
  Log "run folder: $run (only: $Only)"

  # ---- 1. local services
  Step '1. docker compose (mongo 27018, redis 6386)'
  Native (Join-Path $run 'docker.log') 'docker' @('compose', '-f', (Join-Path $backend 'docker-compose.yml'), 'up', '-d') | Out-Null
  $end = (Get-Date).AddSeconds(60)
  while ($true) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $ping = (& docker exec ezbiz_mongodb mongosh --quiet --eval 'db.runCommand({ping:1}).ok' 2>&1 | Out-String).Trim()
    $ErrorActionPreference = $old
    if ($ping -eq '1') { break }
    if ((Get-Date) -gt $end) { Fail 'mongo did not come up' }
    Start-Sleep 1
  }

  # ---- 2. restore
  if ($Restore) {
    Step "2. restore $Restore"
    $tmp = Join-Path $root ('_e2e_data\dump-' + (Get-Date -Format 'yyyyMMddHHmmss'))
    New-Item -ItemType Directory -Force $tmp | Out-Null
    Native (Join-Path $run 'restore.log') 'tar' @('-xzf', (Resolve-Path $Restore).Path, '-C', $tmp) | Out-Null
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    & (Join-Path $PSScriptRoot 'restore-prod-dump.ps1') $tmp *>> (Join-Path $run 'restore.log')
    $ErrorActionPreference = $old
    Remove-Item -Recurse -Force $tmp
    Log '  restored (extracted copy deleted)'
  } else {
    Step '2. reuse the local database'
  }

  # ---- 3. TEST01
  Step "3. create $COMP from $FROM (all items and customers; users TESTAPI, TESTBILL)"
  TestCompany @('--from', $FROM, '--items', 'all', '--customers', 'all', '--user', 'TESTAPI', '--password-env', 'E2E_PW_API', '--device', $API_DEVICE)
  TestCompany @('--from', $FROM, '--skip-masters', '--user', 'TESTBILL', '--password-env', 'E2E_PW_BILL')
  Get-Content (Join-Path $run 'company.log') | Select-Object -Last 4 | ForEach-Object { Log "  $_" }

  # ---- 4. backend
  Step '4. backend on :8080'
  $holder = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($holder) {
    $cdl = (& docker ps --filter 'name=cdl-local-nginx-1' --filter 'publish=8080' -q | Out-String).Trim()
    if ($cdl) {
      Log '  port 8080 held by cdl-local-nginx-1: stopping it'
      & docker stop cdl-local-nginx-1 | Out-Null
      Start-Sleep 2
    } else {
      $pname = (Get-Process -Id $holder.OwningProcess -ErrorAction SilentlyContinue).ProcessName
      Fail "port 8080 is in use by '$pname' (pid $($holder.OwningProcess)). Stop it and run again."
    }
  }
  $procs.backend = Start-Process -FilePath 'node' -ArgumentList 'app.js' -WorkingDirectory $backend -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $run 'backend.log') -RedirectStandardError (Join-Path $run 'backend.err.log')
  WaitHttp 'http://127.0.0.1:8080/test' 'done' 60
  Log "  backend up (pid $($procs.backend.Id))"

  # ---- 5. fake printer
  if ($Only -in 'all', 'phone', 'print') {
    Step '5. fake printer on :9101'
    $holder = Get-NetTCPConnection -LocalPort 9101 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($holder) { Fail "port 9101 is in use (pid $($holder.OwningProcess))" }
    $procs.printer = Start-Process -FilePath 'node' -ArgumentList @('e2e/printer/server.js', '--port', '9101', '--out', "`"$(Join-Path $run 'printer')`"", '--paper', '80', '--db', '--comp', $COMP) `
      -WorkingDirectory $backend -PassThru -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $run 'printer.log') -RedirectStandardError (Join-Path $run 'printer.err.log')
    Start-Sleep 2
    if ($procs.printer.HasExited) { Fail 'fake printer did not start (printer.err.log)' }
  }

  # ---- 6. API suite
  if ($Only -in 'all', 'api') {
    Step '6. API suite (npm run e2e)'
    $env:E2E_PASSWORD = $env:E2E_PW_API
    $env:E2E_COMP = $COMP
    $env:E2E_OUT = $run
    $code = Native (Join-Path $run 'api.log') 'npm.cmd' @('run', 'e2e') -AllowFail
    $sum = Select-String -Path (Join-Path $run 'api.log') -Pattern 'Tests\s+.*(passed|failed)' | Select-Object -Last 1
    $results.api = [ordered]@{ exit = $code; summary = if ($sum) { ($sum.Line -replace '\x1b\[[0-9;]*m', '').Trim() } else { 'no summary' } }
    Log "  API: $($results.api.summary) (exit $code)"
    Remove-Item Env:E2E_PASSWORD
  }

  # ---- 7. phone
  if ($Only -in 'all', 'phone', 'print') {
    Step '7. device (emulator unless -Device)'
    Select-Device
    foreach ($pkg in @($APP_ID, 'com.example.whitelist_admin')) {
      $info = Invoke-Adb @('shell', 'dumpsys', 'package', $pkg)
      if ($info -match 'versionName=' -and $info -notmatch 'DEBUGGABLE') {
        Fail "$pkg is installed as a RELEASE build on the phone. A debug install would remove it and its device ID; uninstall it yourself first if that is OK."
      }
    }
    foreach ($k in 'window_animation_scale', 'transition_animation_scale', 'animator_duration_scale', 'stay_on_while_plugged_in') {
      $phoneBefore[$k] = Invoke-Adb @('shell', 'settings', 'get', 'global', $k)
    }
    $phoneTouched = $true
    Invoke-Adb @('reverse', 'tcp:8080', 'tcp:8080') | Out-Null
    Invoke-Adb @('reverse', 'tcp:9100', 'tcp:9101') | Out-Null
    foreach ($k in 'window_animation_scale', 'transition_animation_scale', 'animator_duration_scale') { Invoke-Adb @('shell', 'settings', 'put', 'global', $k, '0') | Out-Null }
    Invoke-Adb @('shell', 'svc', 'power', 'stayon', 'usb') | Out-Null
    Invoke-Adb @('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP') | Out-Null

    BuildPhoneApk
    # A fresh install each run (new device ID): log in, read the refused
    # screen's ID, whitelist it on TEST01. No bypass.
    Invoke-Adb @('uninstall', $APP_ID) | Out-Null
    $probe = Invoke-PhonePhase 'probe'
    if (-not $probe) { Fail 'probe run produced no report (phone-probe.log)' }
    foreach ($perm in 'android.permission.BLUETOOTH_CONNECT', 'android.permission.BLUETOOTH_SCAN') {
      Invoke-Adb @('shell', 'pm', 'grant', $APP_ID, $perm) | Out-Null
    }
    if (-not $probe.approved) {
      if (-not $probe.device_id) { Fail 'probe: login refused but no device ID reported' }
      Log "  device not approved; whitelisting device $($probe.device_id)"
      TestCompany @('--from', $FROM, '--skip-masters', '--user', 'TESTBILL', '--password-env', 'E2E_PW_BILL', '--device', $probe.device_id)
    }

    $flowsFile = "/sdcard/Android/data/$APP_ID/files/e2e-flows.txt"
    if ($Only -eq 'print') { Invoke-Adb @('shell', "mkdir -p /sdcard/Android/data/$APP_ID/files && echo 6,4 > $flowsFile") | Out-Null } else { Invoke-Adb @('shell', 'rm', '-f', $flowsFile) | Out-Null }
    Invoke-PhonePhase 'main' | Out-Null
    Native (Join-Path $run 'company.log') 'node' @('scripts/set-company-settings.js', '--comp', $COMP, '--gst_type', 'R', '--comp_gst_num', $GSTIN_KL) | Out-Null
    Invoke-PhonePhase 'R' | Out-Null
    Native (Join-Path $run 'company.log') 'node' @('scripts/set-company-settings.js', '--comp', $COMP, '--gst_type', 'C', '--comp_gst_num', $GSTIN_KL) | Out-Null
    Invoke-PhonePhase 'C' | Out-Null

    # Bill PDFs made by the app's own PDF code: pull and check their text.
    $pdfDir = Join-Path $run 'pdfs'
    New-Item -ItemType Directory -Force $pdfDir | Out-Null
    Invoke-Adb @('pull', "/sdcard/Android/data/$APP_ID/files/e2e/.", $pdfDir) | Out-Null
    Invoke-Adb @('shell', 'rm', '-rf', "/sdcard/Android/data/$APP_ID/files/e2e") | Out-Null
    $pdftotext = (Get-Command pdftotext -ErrorAction SilentlyContinue).Source
    if (-not $pdftotext -and (Test-Path 'C:\Program Files\Git\mingw64\bin\pdftotext.exe')) { $pdftotext = 'C:\Program Files\Git\mingw64\bin\pdftotext.exe' }
    $pdfChecks = @()
    foreach ($pdf in Get-ChildItem $pdfDir -Filter '*.pdf') {
      $gst = ($pdf.BaseName -split '_')[1]
      $title = @{ N = 'BILL'; R = 'TAX INVOICE'; C = 'BILL OF SUPPLY' }[$gst]
      if (-not $pdftotext) { $pdfChecks += [ordered]@{ file = $pdf.Name; ok = $false; detail = 'pdftotext not found' }; continue }
      $text = (& $pdftotext -layout $pdf.FullName - 2>$null | Out-String)
      # Heading, a bill number of the series and the TOTAL line with an amount.
      $ok = ($text -cmatch "(?m)^\s*$([regex]::Escape($title))\s*$") -and ($text -match 'TEST-\d{3}/\d\d-\d\d') -and ($text -cmatch '(?m)^TOTAL\s+\S*\d+\.\d\d')
      if ($gst -eq 'C') { $ok = $ok -and ($text -match '(?i)composition') -and ($text -cnotmatch 'CGST|SGST|IGST') }
      if ($gst -eq 'R') { $ok = $ok -and ($text -cmatch 'CGST') -and ($text -cmatch 'SGST') }
      if ($gst -eq 'N') { $ok = $ok -and ($text -cnotmatch 'GSTIN|CGST|SGST|IGST') }
      $pdfChecks += [ordered]@{ file = $pdf.Name; ok = $ok; heading = $title }
    }
    $results.pdfs = $pdfChecks
    Log "  PDFs: $(@($pdfChecks | Where-Object { $_.ok }).Count)/$($pdfChecks.Count) pass"
  }

  # ---- 7b. whitelist_admin on the device
  if ($Only -in 'all', 'admin') {
    Step '7b. whitelist_admin (local test admin E2EADMIN)'
    Select-Device
    $info = Invoke-Adb @('shell', 'dumpsys', 'package', 'com.example.whitelist_admin')
    if ($info -match 'versionName=' -and $info -notmatch 'DEBUGGABLE') {
      Fail 'com.example.whitelist_admin is installed as a RELEASE build on the device; uninstall it yourself first if that is OK.'
    }
    Invoke-Adb @('reverse', 'tcp:8080', 'tcp:8080') | Out-Null
    $script:phoneTouched = $true
    $env:E2E_PW_ADMIN = NewPassword
    Native (Join-Path $run 'company.log') 'node' @('scripts/create-test-admin.js', '--user', 'E2EADMIN', '--password-env', 'E2E_PW_ADMIN') | Out-Null
    $script:adminCreated = $true
    $env:E2E_OUT = $run
    $env:E2E_PHASE = 'admin'
    Log 'admin suite (log: phone-admin.log)'
    $code = Native (Join-Path $run 'phone-admin.log') 'flutter' @('drive', '-d', $script:serial, '--no-pub', '--driver', 'test_driver/integration_test.dart', '--target', 'integration_test/admin_e2e_test.dart',
      '--dart-define=API_BASE_URL=http://127.0.0.1:8080', '--dart-define=E2E_ADMIN=E2EADMIN', "--dart-define=E2E_ADMIN_PASSWORD=$($env:E2E_PW_ADMIN)", "--dart-define=E2E_COMP=$COMP",
      '--dart-define=E2E_APP_USER=TESTAPI', "--dart-define=E2E_APP_PASSWORD=$($env:E2E_PW_API)", "--dart-define=E2E_APP_DEVICE=$API_DEVICE") $admin -AllowFail
    $json = Join-Path $run 'phone-admin.json'
    $report = if (Test-Path $json) { Get-Content $json -Raw | ConvertFrom-Json } else { $null }
    $checks = if ($report) { @($report.checks) } else { @() }
    $failed = @($checks | Where-Object { -not $_.ok })
    if (-not $checks.Count) { $failed = @([pscustomobject]@{ flow = 'admin'; name = 'no report'; detail = 'see phone-admin.log' }) }
    $results.admin = [ordered]@{ exit = $code; checks = $checks.Count; failed = $failed.Count; failures = @($failed | ForEach-Object { "$($_.name): $($_.detail)" }) }
    foreach ($f in $failed) { Log "  FAIL [admin] $($f.name)" }
    Log "  admin: $($checks.Count - $failed.Count)/$($checks.Count) checks passed (exit $code)"
  }

  # ---- 8. printer results
  if ($procs.printer) {
    Step '8. fake printer results'
    New-Item -ItemType File -Force (Join-Path $run 'printer\STOP') | Out-Null
    $procs.printer.WaitForExit(15000) | Out-Null
    $sumFile = Join-Path $run 'printer\summary.json'
    if (Test-Path $sumFile) {
      $ps = Get-Content $sumFile -Raw | ConvertFrom-Json
      $jobs = @($ps.jobs)
      $bad = @($jobs | Where-Object { $_.verdict -ne 'PASS' })
      $results.printer = [ordered]@{ jobs = $jobs.Count; failed = $bad.Count; failures = @($bad | ForEach-Object { "job $($_.job): $($_.verdict) $($_.problems -join '; ')" }) }
      Log "  printer: $($jobs.Count - $bad.Count)/$($jobs.Count) jobs pass"
    } else {
      $results.printer = [ordered]@{ jobs = 0; failed = 1; failures = @('no summary.json') }
    }
  }
} catch {
  Log "ERROR: $($_.Exception.Message)"
  $results.error = $_.Exception.Message
} finally {
  Step 'cleanup'
  try { RestorePhone } catch { Log "  phone restore failed: $($_.Exception.Message)" }
  if ($script:emuProc -and -not $script:emuProc.HasExited) {
    Invoke-Adb @('emu', 'kill') | Out-Null
    if (-not $script:emuProc.WaitForExit(60000)) { Stop-Process -Id $script:emuProc.Id -Force -ErrorAction SilentlyContinue }
    Log '  emulator shut down (started by this run)'
  }
  foreach ($k in @('printer', 'backend')) {
    $p = $procs[$k]
    if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; Log "  stopped $k" }
  }
  if (-not $KeepCompany) {
    try { Native (Join-Path $run 'company.log') 'node' @('scripts/create-test-company.js', '--remove', '--to', $COMP) -AllowFail | Out-Null; Log "  removed $COMP" } catch { Log "  remove $COMP failed: $($_.Exception.Message)" }
  } else {
    Log "  kept $COMP (-KeepCompany)"
  }
  if ($script:adminCreated) {
    try { Native (Join-Path $run 'company.log') 'node' @('scripts/create-test-admin.js', '--remove', '--user', 'E2EADMIN') -AllowFail | Out-Null; Log '  removed test admin E2EADMIN' } catch { Log "  remove test admin failed: $($_.Exception.Message)" }
  }
  Remove-Item Env:E2E_PW_API, Env:E2E_PW_BILL, Env:E2E_PW_ADMIN -ErrorAction SilentlyContinue
  $results | ConvertTo-Json -Depth 6 | Set-Content -Path (Join-Path $run 'summary.json') -Encoding utf8
  Log "summary: $(Join-Path $run 'summary.json')"
}
$failedAny = $results.error -or ($results.Values | Where-Object { $_ -is [System.Collections.IDictionary] -and (($_.failed -gt 0) -or ($_.exit -and $_.exit -ne 0)) })
if ($failedAny) { exit 1 } else { exit 0 }
