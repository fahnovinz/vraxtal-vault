# Migrasi VRAXTAL VAULT: VPS lama (Host vault) → VPS baru (Biznet Gio, dll.)
#
#   .\deploy\migrate-vps.ps1 -NewVpsIp 1.2.3.4
#   .\deploy\migrate-vps.ps1 -NewVpsIp 1.2.3.4 -SkipCutover
#   .\deploy\migrate-vps.ps1 -NewVpsIp 1.2.3.4 -FinalizeSsh
#   .\deploy\migrate-vps.ps1 -NewVpsIp 1.2.3.4 -BootstrapOnly

param(
  [Parameter(Mandatory = $true)]
  [string]$NewVpsIp,
  [string]$OldSshHost = "vault",
  [string]$NewUser = "root",
  [string]$RemoteDir = "/opt/brankas",
  [string]$PublicHostname = "vault.vraxtal.site",
  [string]$LaptopIp = "",
  [switch]$SkipCutover,
  [switch]$FinalizeSsh,
  [switch]$BootstrapOnly
)

$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$sshKey = Join-Path $env:USERPROFILE ".ssh\id_ed25519"
$pubKeyPath = "$sshKey.pub"

function Write-Step([string]$msg) {
  Write-Host ""
  Write-Host "  $msg" -ForegroundColor Cyan
}

function Ssh-New {
  param([string]$RemoteCommand, [int]$TimeoutSec = 0)
  $args = @(
    "-o", "ConnectTimeout=20",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "IdentitiesOnly=yes",
    "-i", $sshKey,
    "${NewUser}@${NewVpsIp}",
    $RemoteCommand
  )
  & ssh @args
  if ($LASTEXITCODE -ne 0) { throw "SSH new failed (exit $LASTEXITCODE): $RemoteCommand" }
}

function Ssh-Old {
  param([string]$RemoteCommand)
  & ssh -o BatchMode=yes -o ConnectTimeout=20 $OldSshHost $RemoteCommand
  if ($LASTEXITCODE -ne 0) { throw "SSH old failed (exit $LASTEXITCODE): $RemoteCommand" }
}

function Scp-ToNew {
  param([string]$Local, [string]$Remote)
  & scp -o ConnectTimeout=20 -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -i $sshKey $Local "${NewUser}@${NewVpsIp}:$Remote"
  if ($LASTEXITCODE -ne 0) { throw "SCP to new failed: $Local -> $Remote" }
}

Write-Host ""
Write-Host "  ========================================" -ForegroundColor Cyan
Write-Host "  VRAXTAL VAULT — Migrasi VPS" -ForegroundColor Cyan
Write-Host "  Old: $OldSshHost  →  New: ${NewUser}@${NewVpsIp}" -ForegroundColor Cyan
Write-Host "  ========================================" -ForegroundColor Cyan

if (-not (Test-Path $sshKey)) {
  throw "SSH key tidak ada: $sshKey"
}

if (-not $LaptopIp) {
  try {
    $LaptopIp = (Invoke-RestMethod -Uri "https://api.ipify.org" -TimeoutSec 8).ToString().Trim()
    Write-Host "  Laptop public IP: $LaptopIp" -ForegroundColor DarkGray
  } catch {
    Write-Host "  IP laptop tidak terdeteksi — UFW tanpa whitelist khusus" -ForegroundColor DarkYellow
    $LaptopIp = ""
  }
}

Write-Step "[1/8] Tes SSH VPS lama + baru..."
Ssh-Old "echo OLD_OK; hostname; systemctl is-active brankas"
try {
  Ssh-New "echo NEW_OK; hostname; uname -r"
} catch {
  Write-Host ""
  Write-Host "  Gagal SSH ke VPS baru. Pastikan IP benar & pubkey terpasang:" -ForegroundColor Red
  if (Test-Path $pubKeyPath) {
    Write-Host "  $((Get-Content $pubKeyPath -Raw).Trim())" -ForegroundColor Yellow
  }
  Write-Host "  Atau login password sekali lalu: ssh-copy-id -i $pubKeyPath root@$NewVpsIp" -ForegroundColor White
  throw
}

Write-Step "[2/8] Bootstrap OS di VPS baru..."
$bootLocal = Join-Path $here "bootstrap-new-vps.sh"
if (-not (Test-Path $bootLocal)) { throw "Missing $bootLocal" }
Scp-ToNew $bootLocal "/root/bootstrap-new-vps.sh"
$nodeInstaller = Join-Path $here "install-node-runtime.sh"
if (-not (Test-Path $nodeInstaller)) { throw "Missing $nodeInstaller" }
Scp-ToNew $nodeInstaller "/root/install-node-runtime.sh"
Ssh-New "chmod +x /root/bootstrap-new-vps.sh; LAPTOP_IP='$LaptopIp' HOSTNAME_OS='vraxtal.site' bash /root/bootstrap-new-vps.sh"

if ($BootstrapOnly) {
  Write-Host ""
  Write-Host "  Bootstrap only — selesai." -ForegroundColor Green
  exit 0
}

Write-Step "[3/8] Freeze DB singkat di VPS lama + transfer ke VPS baru..."
# Consistent SQLite + secrets on old
Ssh-Old "systemctl stop brankas; sleep 1; (sqlite3 /opt/brankas/data/brankas.db "".backup '/tmp/brankas-migrate.db'"" || cp -a /opt/brankas/data/brankas.db /tmp/brankas-migrate.db); cp -a /opt/brankas/data/secrets.json /tmp/secrets-migrate.json; systemctl start brankas; systemctl is-active brankas; curl -sS -o /dev/null -w 'old_http=%{http_code}\n' http://127.0.0.1:3002/"

$tmpDir = Join-Path $env:TEMP ("vault-migrate-" + (Get-Date -Format "yyyyMMddHHmmss"))
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
$localDb = Join-Path $tmpDir "brankas.db"
$localSecrets = Join-Path $tmpDir "secrets.json"
& scp -o BatchMode=yes -o ConnectTimeout=30 "${OldSshHost}:/tmp/brankas-migrate.db" $localDb
if ($LASTEXITCODE -ne 0) { throw "Gagal pull DB dari VPS lama" }
& scp -o BatchMode=yes -o ConnectTimeout=30 "${OldSshHost}:/tmp/secrets-migrate.json" $localSecrets
if ($LASTEXITCODE -ne 0) { throw "Gagal pull secrets dari VPS lama" }

Write-Host "  Streaming /opt/brankas (code+files, exclude node_modules)..." -ForegroundColor DarkGray
# tar stream: old -> laptop stdout -> new
$tarCmd = "ssh -o BatchMode=yes -o ConnectTimeout=30 $OldSshHost `"tar -C /opt/brankas --exclude=node_modules --exclude=backups --exclude=data/staging -cf - .`" | ssh -o ConnectTimeout=30 -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -i `"$sshKey`" ${NewUser}@${NewVpsIp} `"mkdir -p $RemoteDir && tar -C $RemoteDir -xf -`""
cmd.exe /c $tarCmd
if ($LASTEXITCODE -ne 0) { throw "Tar stream gagal (exit $LASTEXITCODE)" }

Write-Host "  Overlay DB + secrets konsisten + cloudflared creds..." -ForegroundColor DarkGray
Ssh-New "mkdir -p $RemoteDir/data /etc/cloudflared"
Scp-ToNew $localDb "$RemoteDir/data/brankas.db"
Scp-ToNew $localSecrets "$RemoteDir/data/secrets.json"

$cfCmd = "ssh -o BatchMode=yes -o ConnectTimeout=30 $OldSshHost `"tar -C /etc/cloudflared -cf - .`" | ssh -o ConnectTimeout=30 -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -i `"$sshKey`" ${NewUser}@${NewVpsIp} `"mkdir -p /etc/cloudflared && tar -C /etc/cloudflared -xf - && chmod 600 /etc/cloudflared/* 2>/dev/null; true`""
cmd.exe /c $cfCmd
if ($LASTEXITCODE -ne 0) { throw "Transfer cloudflared gagal" }

# Wipe local secrets ASAP
Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue

Write-Step "[4/8] npm install + permission di VPS baru..."
# Pipe bash script to avoid PowerShell $ expansion hell
$npmScript = @'
set -euo pipefail
APP=/opt/brankas
chown -R brankas:brankas "$APP"
mkdir -p "$APP/backups"
chmod 700 "$APP/data" "$APP/data/files" "$APP/data/thumbs" "$APP/data/staging" 2>/dev/null || true
chmod 600 "$APP/data/secrets.json"
rm -f "$APP/data/brankas.db-wal" "$APP/data/brankas.db-shm"
cd "$APP"
sudo -u brankas env PATH=/opt/node-v24/bin:/usr/local/bin:/usr/bin:/bin \
  /opt/node-v24/bin/npm ci --omit=dev
chown root:brankas "$APP"
find "$APP" -mindepth 1 -maxdepth 1 ! -name data ! -name backups \
  -exec chown -R root:brankas {} +
find "$APP" \( -path "$APP/data" -o -path "$APP/backups" -o -path "$APP/node_modules" \) -prune \
  -o -type d -exec chmod 750 {} + \
  -o -type f -exec chmod 640 {} +
find "$APP/deploy" -maxdepth 1 -type f -name '*.sh' -exec chmod 750 {} +
chmod 750 "$APP"
chown -R root:brankas "$APP/node_modules" "$APP/backups"
find "$APP/backups" -type d -exec chmod 750 {} +
find "$APP/backups" -type f -exec chmod 640 {} +
chown -R brankas:brankas "$APP/data"
find "$APP/data" -type d -exec chmod 700 {} +
find "$APP/data" -type f -exec chmod 600 {} +
echo npm_ok
'@
$npmScript | & ssh -o ConnectTimeout=30 -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -i $sshKey "${NewUser}@${NewVpsIp}" "bash -s"
if ($LASTEXITCODE -ne 0) { throw "npm install di VPS baru gagal" }

Write-Step "[5/8] systemd brankas..."
$svcLocal = Join-Path $here "brankas.service"
Scp-ToNew $svcLocal "/etc/systemd/system/brankas.service"
$svcScript = @'
set -euo pipefail
RAM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
mkdir -p /etc/systemd/system/brankas.service.d
if [ "$RAM_MB" -ge 3500 ]; then
  MH=2800M; MM=3400M; NODE_HEAP=2048
elif [ "$RAM_MB" -ge 1800 ]; then
  MH=1400M; MM=1700M; NODE_HEAP=1024
else
  MH=720M; MM=880M; NODE_HEAP=640
fi
cat > /etc/systemd/system/brankas.service.d/vault-priority.conf <<EOF
[Service]
MemoryAccounting=yes
CPUAccounting=yes
IOAccounting=yes
MemoryHigh=$MH
MemoryMax=$MM
MemorySwapMax=512M
CPUWeight=10000
IOWeight=10000
TasksMax=256
LimitNOFILE=65536
LimitNPROC=512
Nice=-15
OOMScoreAdjust=-800
Environment=NODE_ENV=production
Environment=PORT=3002
Environment=NODE_OPTIONS=--max-old-space-size=$NODE_HEAP
Environment=UV_THREADPOOL_SIZE=4
Environment=MEDIA_CONCURRENCY=1
Environment=POST_UPLOAD_CONCURRENCY=1
Environment=MAX_CHUNK_SIZE=6291456
ReadWritePaths=/opt/brankas/data /opt/brankas/backups
EOF
systemctl daemon-reload
systemctl enable brankas
systemctl restart brankas
sleep 3
systemctl is-active brankas
curl -sS -o /dev/null -w "local_http=%{http_code}\n" http://127.0.0.1:3002/ || true
echo "ram_mb=$RAM_MB heap=$NODE_HEAP mem_max=$MM"
'@
$svcScript | & ssh -o ConnectTimeout=30 -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -i $sshKey "${NewUser}@${NewVpsIp}" "bash -s"
if ($LASTEXITCODE -ne 0) { throw "systemd brankas setup gagal" }

Write-Step "[6/8] cloudflared unit + cron backup..."
$cfHardeningLocal = Join-Path $here "cloudflared-hardening.conf"
if (-not (Test-Path $cfHardeningLocal)) { throw "Missing $cfHardeningLocal" }
Scp-ToNew $cfHardeningLocal "/tmp/cloudflared-hardening.conf"
$cfUnit = @'
set -euo pipefail
cat > /etc/systemd/system/cloudflared-inz.service <<'EOF'
[Unit]
Description=Cloudflare Tunnel (VRAXTAL VAULT)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/cloudflared tunnel --config /etc/cloudflared/config.yml run
Restart=on-failure
RestartSec=5
MemoryHigh=80M
MemoryMax=120M
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
install -d -m 0755 /etc/systemd/system/cloudflared-inz.service.d
install -m 0644 /tmp/cloudflared-hardening.conf \
  /etc/systemd/system/cloudflared-inz.service.d/hardening.conf
rm -f /tmp/cloudflared-hardening.conf
systemctl daemon-reload
systemctl enable cloudflared-inz
chmod +x /opt/brankas/deploy/*.sh 2>/dev/null || true
(crontab -l 2>/dev/null | grep -v brankas/deploy/backup.sh || true; echo '0 2 * * * /usr/bin/nice -n 10 /usr/bin/ionice -c2 -n7 /opt/brankas/deploy/backup.sh >> /var/log/brankas-backup.log 2>&1') | crontab -
echo "config:"; cat /etc/cloudflared/config.yml 2>/dev/null || echo 'MISSING config.yml'
'@
$cfUnit | & ssh -o ConnectTimeout=30 -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -i $sshKey "${NewUser}@${NewVpsIp}" "bash -s"
if ($LASTEXITCODE -ne 0) { throw "cloudflared unit setup gagal" }

if ($SkipCutover) {
  Write-Host ""
  Write-Host "  Skip cutover — app di VPS baru OK, tunnel masih di VPS lama." -ForegroundColor Yellow
  Write-Host "  Publik: https://$PublicHostname (masih lama)" -ForegroundColor Yellow
} else {
  Write-Step "[7/8] CUTOVER tunnel (start baru dulu, stop lama)..."
  Ssh-New "systemctl start cloudflared-inz; sleep 3; systemctl is-active cloudflared-inz; journalctl -u cloudflared-inz -n 15 --no-pager || true"
  Start-Sleep -Seconds 4
  try {
    $r = Invoke-WebRequest -Uri "https://$PublicHostname/" -UseBasicParsing -TimeoutSec 40
    Write-Host "  Public pre-stop-old: HTTP $($r.StatusCode)" -ForegroundColor Green
  } catch {
    Write-Host "  Public pre-check: $($_.Exception.Message)" -ForegroundColor DarkYellow
  }
  Ssh-Old "systemctl stop cloudflared-inz; systemctl disable cloudflared-inz; echo old_tunnel_stopped"
  Start-Sleep -Seconds 3
  try {
    $r2 = Invoke-WebRequest -Uri "https://$PublicHostname/" -UseBasicParsing -TimeoutSec 40
    Write-Host "  Public after cutover: HTTP $($r2.StatusCode)" -ForegroundColor Green
  } catch {
    Write-Host "  WARNING public check gagal: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "  Rollback: ssh $OldSshHost `"systemctl enable --now cloudflared-inz`"" -ForegroundColor Yellow
    Write-Host "            ssh ${NewUser}@${NewVpsIp} `"systemctl stop cloudflared-inz`"" -ForegroundColor Yellow
  }
}

Write-Step "[8/8] Ringkasan VPS baru..."
Ssh-New "systemctl is-active brankas cloudflared-inz 2>/dev/null; free -h | head -2; df -h /; curl -sS -o /dev/null -w 'local=%{http_code}\n' http://127.0.0.1:3002/"

if ($FinalizeSsh) {
  # F2: resolve previous Host vault IP at runtime — never commit a real VPS IP
  $OldVpsIp = ""
  try {
    $g = & ssh -G $OldSshHost 2>$null
    $line = $g | Where-Object { $_ -match '^hostname\s+' } | Select-Object -First 1
    if ($line) { $OldVpsIp = ($line -replace '^hostname\s+', '').Trim() }
  } catch {}
  if (-not $OldVpsIp) { $OldVpsIp = "OLD_VPS_IP_UNKNOWN" }
  $cfg = Join-Path $env:USERPROFILE ".ssh\config"
  $backup = "$cfg.bak-pre-migrate-$(Get-Date -Format 'yyyyMMddHHmmss')"
  if (Test-Path $cfg) { Copy-Item $cfg $backup -Force }
  $newCfg = @"
# VRAXTAL VAULT / brankas — updated by migrate-vps.ps1 $(Get-Date -Format o)
# Prefer Host vault. Old VPS: vault-old

Host vault
  HostName $NewVpsIp
  User root
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  ServerAliveInterval 30
  ServerAliveCountMax 4
  ConnectTimeout 15

Host vault-old
  HostName $OldVpsIp
  User root
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  ServerAliveInterval 30
  ConnectTimeout 15

Host $NewVpsIp
  User root
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  ServerAliveInterval 30
  ConnectTimeout 15

"@
  Set-Content -Path $cfg -Value $newCfg -Encoding UTF8
  Write-Host "  SSH config → vault=$NewVpsIp (backup: $backup)" -ForegroundColor Green
}

Write-Host ""
Write-Host "  ========================================" -ForegroundColor Green
Write-Host "  MIGRASI SELESAI" -ForegroundColor Green
Write-Host "  ========================================" -ForegroundColor Green
Write-Host "  URL: https://$PublicHostname" -ForegroundColor Cyan
Write-Host "  Cek: ssh ${NewUser}@${NewVpsIp} 'bash $RemoteDir/deploy/check-vps.sh'" -ForegroundColor White
Write-Host "  Jangan matikan VPS lama 3–7 hari (rollback)." -ForegroundColor Yellow
Write-Host ""

