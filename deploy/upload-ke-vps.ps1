# Upload Brankas ke VPS via SCP
# Contoh: .\deploy\upload-ke-vps.ps1 -VpsIp 123.45.67.89

param(
  [Parameter(Mandatory = $true)]
  [string]$VpsIp,
  [string]$User = "root",
  [string]$RemoteDir = "/opt/brankas"
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$appDir = Join-Path $root "app"

Write-Host ""
Write-Host "  Upload Brankas -> ${User}@${VpsIp}:${RemoteDir}" -ForegroundColor Cyan
Write-Host ""

$temp = Join-Path $env:TEMP ("brankas-upload-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $temp -Force | Out-Null

try {
  Get-ChildItem $appDir -Force | ForEach-Object {
    Copy-Item $_.FullName $temp -Recurse -Force
  }
  Copy-Item (Join-Path $root "package.json") $temp -Force
  Copy-Item (Join-Path $root "deploy") (Join-Path $temp "deploy") -Recurse -Force

  $secretsPath = Join-Path $temp "data\secrets.json"
  if (Test-Path $secretsPath) {
    Remove-Item $secretsPath -Force
    Write-Host "  Dikecualikan: data/secrets.json (buat di VPS)" -ForegroundColor Yellow
  }

  $dbPath = Join-Path $temp "data\brankas.db"
  if (Test-Path $dbPath) {
    Remove-Item $dbPath -Force
    Write-Host "  Dikecualikan: data/brankas.db (data di VPS tidak di-overwrite)" -ForegroundColor Yellow
  }

  ssh "${User}@${VpsIp}" "mkdir -p $RemoteDir"
  scp -r "$temp\*" "${User}@${VpsIp}:${RemoteDir}/"

  Write-Host ""
  Write-Host "  Upload selesai." -ForegroundColor Green
} finally {
  Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue
}
