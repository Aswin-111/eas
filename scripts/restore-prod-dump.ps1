<#
.SYNOPSIS
  Restores a production mongodump folder into the LOCAL mongo container only.

.EXAMPLE
  .\scripts\restore-prod-dump.ps1 C:\Users\me\Downloads\db-backup-2026-12-01

  The folder is what mongodump wrote (it contains an "ezbiz" folder), or the
  "ezbiz" folder itself. Gzipped dumps (*.bson.gz) are detected.
  Restores with --drop, and only the ezbiz.* collections.
#>
param([Parameter(Mandatory = $true)][string]$DumpPath)
$ErrorActionPreference = 'Stop'

$compose = Join-Path $PSScriptRoot '..\docker-compose.yml'
$cid = (docker compose -f $compose ps -q mongodb | Out-String).Trim()
if (-not $cid) {
  throw "The local mongo container is not running. Start it first: docker compose -f backend\docker-compose.yml up -d"
}
# Refuse anything that is not the local compose container on 127.0.0.1:27018.
$name = (docker inspect --format '{{.Name}}' $cid | Out-String).Trim().TrimStart('/')
$ports = (docker port $cid 27017 | Out-String)
if ($name -ne 'ezbiz_mongodb' -or $ports -notmatch '127\.0\.0\.1:27018') {
  throw "Refusing: the target is not the local ezbiz_mongodb container on 127.0.0.1:27018 (found '$name', ports '$($ports.Trim())')."
}

$src = (Resolve-Path $DumpPath).Path
$isParent = Test-Path (Join-Path $src 'ezbiz')
$isDbFolder = @(Get-ChildItem $src -Filter '*.bson*' -File).Count -gt 0
if (-not $isParent -and -not $isDbFolder) {
  throw "No mongodump data found in '$src' (expected an 'ezbiz' folder or *.bson files)."
}
$gzip = @(Get-ChildItem $src -Recurse -Filter '*.bson.gz' -File).Count -gt 0

$stage = '/tmp/ezbiz-restore'
docker exec $cid rm -rf $stage | Out-Null
docker exec $cid mkdir -p "$stage/ezbiz" | Out-Null
if ($isParent) {
  docker cp "$src\ezbiz\." "${cid}:$stage/ezbiz/"
} else {
  docker cp "$src\." "${cid}:$stage/ezbiz/"
}
if ($LASTEXITCODE -ne 0) { throw "Copying the dump into the container failed." }

$restoreArgs = @('exec', $cid, 'mongorestore', '--drop', '--nsInclude', 'ezbiz.*')
if ($gzip) { $restoreArgs += '--gzip' }
$restoreArgs += $stage
Write-Host "Restoring into the local container $name (127.0.0.1:27018), database ezbiz ..."
# mongorestore logs to stderr; with -ErrorAction Stop that becomes a
# terminating error as soon as the output is redirected (e.g. to a log).
$ErrorActionPreference = 'Continue'
& docker @restoreArgs 2>&1 | ForEach-Object { "$_" }
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
docker exec $cid rm -rf $stage | Out-Null
if ($code -ne 0) { throw "mongorestore failed (exit $code)." }
Write-Host "Done. Point the backend at mongodb://127.0.0.1:27018/ezbiz"
