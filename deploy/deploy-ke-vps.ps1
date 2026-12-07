
# NOTE (2026-07-13): prefer Host `vault` + deploy-code.ps1 for updates.
# Example: .\deploy\deploy-code.ps1
# Full first-time install still: .\deploy\deploy-ke-vps.ps1 -VpsIp <VPS_IP> -Hostname vault.vraxtal.site -SkipInstall
# Deploy lengkap Brankas ke VPS
# Contoh: .\deploy\deploy-ke-vps.ps1 -VpsIp YOUR_VPS_IP -Hostname brankas.vraxtal.site -SetupTunnel

param(
  [Parameter(Mandatory = $true)]
  [string]$VpsIp,
  [string]$User = "root",
  [string]$RemoteDir = "/opt/brankas",
  [string]$Hostname = "brankas.vraxtal.site",
  [switch]$SetupTunnel,
  [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"
$here = $PSScriptRoot

Write-Host ""
Write-Host "  ========================================" -ForegroundColor Cyan
Write-Host "  Brankas - Deploy ke VPS" -ForegroundColor Cyan
Write-Host "  Target: ${User}@${VpsIp}" -ForegroundColor Cyan
Write-Host "  ========================================" -ForegroundColor Cyan
Write-Host ""

Write-Host "  [1/4] Tes koneksi SSH..." -ForegroundColor DarkCyan
$sshOpts = @(
  "-o", "ConnectTimeout=15",
  "-o", "StrictHostKeyChecking=accept-new",
  "-o", "BatchMode=yes"
)
ssh @sshOpts "${User}@${VpsIp}" "echo OK"
if ($LASTEXITCODE -ne 0) {
  Write-Host ""
  Write-Host "  Gagal SSH. Pastikan key sudah di VPS." -ForegroundColor Red
  exit 1
}

Write-Host "  [2/4] Upload file aplikasi..." -ForegroundColor DarkCyan
& (Join-Path $here "upload-ke-vps.ps1") -VpsIp $VpsIp -User $User -RemoteDir $RemoteDir

if (-not $SkipInstall) {
  Write-Host "  [3/4] Install di VPS (Node, systemd)..." -ForegroundColor DarkCyan
  ssh "${User}@${VpsIp}" "cd $RemoteDir && chmod +x deploy/*.sh && sudo bash deploy/install-vps.sh"
  if ($LASTEXITCODE -ne 0) {
    Write-Host "  Install gagal." -ForegroundColor Red
    exit 1
  }
} else {
  Write-Host "  [3/4] Install dilewati (-SkipInstall)" -ForegroundColor DarkYellow
}

if ($SetupTunnel) {
  if (-not $Hostname) {
    Write-Host "  Hostname wajib untuk -SetupTunnel" -ForegroundColor Red
    exit 1
  }
  Write-Host "  [4/4] Setup Cloudflare Tunnel ($Hostname)..." -ForegroundColor DarkCyan
  ssh -t "${User}@${VpsIp}" "cd $RemoteDir && sudo BRANKAS_HOSTNAME=$Hostname bash deploy/setup-tunnel.sh"
} else {
  Write-Host "  [4/4] Tunnel dilewati." -ForegroundColor DarkYellow
  Write-Host "        ssh ${User}@${VpsIp}" -ForegroundColor White
  Write-Host "        cd $RemoteDir && sudo BRANKAS_HOSTNAME=$Hostname bash deploy/setup-tunnel.sh" -ForegroundColor White
}

Write-Host ""
Write-Host "  ========================================" -ForegroundColor Green
Write-Host "  DEPLOY SELESAI" -ForegroundColor Green
Write-Host "  ========================================" -ForegroundColor Green
Write-Host ""
Write-Host "  Langkah penting di VPS:" -ForegroundColor Cyan
Write-Host "    sudo bash $RemoteDir/deploy/setup-secrets-vps.sh" -ForegroundColor White
Write-Host ""
Write-Host "  Cek status:" -ForegroundColor Cyan
Write-Host "    ssh ${User}@${VpsIp} 'bash $RemoteDir/deploy/check-vps.sh'" -ForegroundColor White
if ($Hostname) {
  Write-Host "  URL: https://$Hostname" -ForegroundColor Cyan
}
Write-Host ""
