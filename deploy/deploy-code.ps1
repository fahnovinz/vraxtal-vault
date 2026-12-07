# Deploy code-only VRAXTAL VAULT -> VPS (preserves production data + secrets)
# Usage:
#   cd C:\Users\fahno\Documents\vraxtal-vault
#   .\deploy\deploy-code.ps1
#   .\deploy\deploy-code.ps1 -SkipNpm
#   .\deploy\deploy-code.ps1 -NoRestart

param(
  [string]$SshHost = "vault",
  [string]$RemoteDir = "/opt/brankas",
  [switch]$SkipNpm,
  [switch]$NoRestart
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$appDir = Join-Path $root "app"

if (-not (Test-Path $appDir)) {
  throw "App folder not found: $appDir"
}

Write-Host ""
Write-Host "  VRAXTAL VAULT - deploy-code" -ForegroundColor Cyan
Write-Host "  Local : $root" -ForegroundColor DarkGray
Write-Host "  Remote: ${SshHost}:$RemoteDir" -ForegroundColor DarkGray
Write-Host ""

Write-Host "  [1/5] SSH probe..." -ForegroundColor DarkCyan
$probe = ssh -o BatchMode=yes -o ConnectTimeout=15 $SshHost "echo OK; hostname; systemctl is-active brankas || true"
if ($LASTEXITCODE -ne 0) { throw "SSH failed for host '$SshHost'. Check ~/.ssh/config and key." }
$probe | ForEach-Object { Write-Host "        $_" }

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$temp = Join-Path $env:TEMP ("brankas-code-" + $stamp)
$tarLocal = Join-Path $env:TEMP ("brankas-code-" + $stamp + ".tar.gz")
New-Item -ItemType Directory -Path $temp -Force | Out-Null

try {
  Write-Host "  [2/5] Stage files (no secrets/db/node_modules)..." -ForegroundColor DarkCyan
  Get-ChildItem $appDir -Force | ForEach-Object {
    Copy-Item $_.FullName $temp -Recurse -Force
  }
  Copy-Item (Join-Path $root "package.json") $temp -Force
  $lock = Join-Path $root "package-lock.json"
  if (Test-Path $lock) { Copy-Item $lock $temp -Force }
  Copy-Item (Join-Path $root "deploy") (Join-Path $temp "deploy") -Recurse -Force

  foreach ($rel in @("data", "node_modules")) {
    $p = Join-Path $temp $rel
    if (Test-Path $p) {
      Remove-Item $p -Recurse -Force
      Write-Host "        excluded $rel" -ForegroundColor Yellow
    }
  }
  if (-not (Get-Command tar -ErrorAction SilentlyContinue)) {
    throw "tar not found on PATH"
  }
  if (Test-Path $tarLocal) { Remove-Item $tarLocal -Force }

  Push-Location $temp
  try {
    & tar -czf $tarLocal .
    if ($LASTEXITCODE -ne 0) { throw "tar create failed" }
  } finally {
    Pop-Location
  }

  $archiveEntries = & tar -tzf $tarLocal
  if ($LASTEXITCODE -ne 0) { throw "tar list failed" }
  $unsafe = $archiveEntries | Where-Object {
    $_ -match '^(?:\./)?data(?:/|$)' -or
    $_ -match '^(?:\./)?node_modules(?:/|$)' -or
    $_ -match '(^|/)\.\.(?:/|$)' -or
    $_ -match '^[/\\]'
  }
  if ($unsafe) {
    throw "Unsafe/excluded path found in deploy archive: $($unsafe[0])"
  }

  $remoteTar = "/tmp/brankas-code-$stamp.tar.gz"
  Write-Host "  [3/5] Upload archive (single scp)..." -ForegroundColor DarkCyan
  scp -o BatchMode=yes $tarLocal "${SshHost}:$remoteTar"
  if ($LASTEXITCODE -ne 0) { throw "scp failed" }

  $npmCmd = "echo npm-skipped"
  if (-not $SkipNpm) {
    $npmCmd = "if [ -f package-lock.json ]; then sudo -u brankas env PATH=/opt/node-v24/bin:/usr/local/bin:/usr/bin:/bin /opt/node-v24/bin/npm ci --omit=dev; else sudo -u brankas env PATH=/opt/node-v24/bin:/usr/local/bin:/usr/bin:/bin /opt/node-v24/bin/npm install --omit=dev; fi"
  }

  $restartCmd = "echo restart-skipped"
  if (-not $NoRestart) {
    $restartCmd = "systemctl restart brankas; sleep 1; systemctl is-active brankas; curl -sS -o /dev/null -w http_local:%{http_code} --max-time 5 http://127.0.0.1:3002/ || true; echo; journalctl -u brankas -n 15 --no-pager || true"
  }

  $remoteScript = @"
set -euo pipefail
echo '[4/5] Extract on server...'
mkdir -p '$RemoteDir'
release=`$(mktemp -d /tmp/brankas-release.XXXXXX)
trap 'rm -rf -- "`$release"; rm -f -- "$remoteTar"' EXIT
while IFS= read -r entry; do
  case "`$entry" in
    /*|../*|*/../*|*/..|data|data/*|./data|./data/*|node_modules|node_modules/*|./node_modules|./node_modules/*)
      echo "ERROR: unsafe deploy entry: `$entry" >&2
      exit 1
      ;;
  esac
done < <(tar -tzf '$remoteTar')
tar -xzf '$remoteTar' -C "`$release"
rsync -a --delete --exclude=/data --exclude=/backups --exclude=/node_modules/ \
  "`$release/" '$RemoteDir/'
rm -f '$remoteTar'

# npm needs a short write window; ownership is locked back down immediately below.
chown -R brankas:brankas '$RemoteDir'
chmod +x '$RemoteDir'/deploy/*.sh 2>/dev/null || true
cd '$RemoteDir'
echo '[5/5] deps + service...'
export PATH=/opt/node-v24/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
$npmCmd

# Source is immutable to the nologin app user; only runtime data stays writable.
chown root:brankas '$RemoteDir'
find '$RemoteDir' -mindepth 1 -maxdepth 1 ! -name data ! -name backups \
  -exec chown -R root:brankas {} +
find '$RemoteDir' \( -path '$RemoteDir/data' -o -path '$RemoteDir/backups' -o -path '$RemoteDir/node_modules' \) -prune \
  -o -type d -exec chmod 750 {} + \
  -o -type f -exec chmod 640 {} +
find '$RemoteDir/deploy' -maxdepth 1 -type f -name '*.sh' -exec chmod 750 {} +
chmod 750 '$RemoteDir'

if [ -d '$RemoteDir/node_modules' ]; then
  chown -R root:brankas '$RemoteDir/node_modules'
fi
if [ -d '$RemoteDir/data' ]; then
  chown -R brankas:brankas '$RemoteDir/data'
  find '$RemoteDir/data' -type d -exec chmod 700 {} +
  find '$RemoteDir/data' -type f -exec chmod 600 {} +
fi
if [ -d '$RemoteDir/backups' ]; then
  chown -R root:brankas '$RemoteDir/backups'
  find '$RemoteDir/backups' -type d -exec chmod 750 {} +
  find '$RemoteDir/backups' -type f -exec chmod 640 {} +
fi
if [ -f /var/log/brankas-backup.log ]; then
  chown root:brankas /var/log/brankas-backup.log
  chmod 640 /var/log/brankas-backup.log
fi
$restartCmd
echo DEPLOY_CODE_OK
"@

  Write-Host "  [4-5/5] Remote extract + restart..." -ForegroundColor DarkCyan
  $remoteScript | ssh -o BatchMode=yes $SshHost "bash -s"
  if ($LASTEXITCODE -ne 0) { throw "Remote deploy steps failed" }

  Write-Host ""
  Write-Host "  DONE - code deployed to $RemoteDir" -ForegroundColor Green
  Write-Host "  URL  - https://vault.vraxtal.site" -ForegroundColor Green
  Write-Host ""
}
finally {
  Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path $tarLocal) { Remove-Item $tarLocal -Force -ErrorAction SilentlyContinue }
}
