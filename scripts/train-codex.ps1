# Bootstrap / "latih" Codex untuk VRAXTAL VAULT
# Jalankan: powershell -File .\scripts\train-codex.ps1
$ErrorActionPreference = "Stop"
$Repo = if ($PSScriptRoot) { Split-Path $PSScriptRoot -Parent } else { "C:\Users\fahno\Documents\vraxtal-vault" }
if (-not (Test-Path (Join-Path $Repo "CONTEXT.md"))) {
  $Repo = "C:\Users\fahno\Documents\vraxtal-vault"
}
Set-Location $Repo
Write-Host "Repo: $Repo"
Write-Host "Menjalankan codex exec (training pass)..."

$promptFile = Join-Path $env:TEMP "vraxtal-codex-train-prompt.txt"
@(
  "TRAINING PASS - VRAXTAL VAULT (bukan chat biasa)"
  ""
  "Tujuan: internalisasi konteks agar session berikutnya tidak kaku."
  ""
  "WAJIB (urutan):"
  "1. Baca C:\Users\fahno\.codex\AGENTS.md"
  "2. Baca $Repo\CONTEXT.md  (penting: merge lokal=prod ~21:00)"
  "3. Baca $Repo\CODEBASE-MAP.md (bagian sync + arsitektur)"
  "4. Baca $Repo\AGENTS.md"
  "5. Baca skill C:\Users\fahno\.codex\skills\vraxtal-vault\SKILL.md bila ada"
  "6. Baca $Repo\CODE-QUALITY.md (ringkas)"
  "7. Konfirmasi lokal punya app\lib dan app\routes (dir list)"
  ""
  "Lalu verifikasi production (read-only, 1 batch SSH):"
  "- ssh vault: systemctl is-active brankas cloudflared-inz"
  "- curl HTTP code http://127.0.0.1:3002/"
  "- test -d /opt/brankas/routes && test -d /opt/brankas/lib"
  "- head -20 /opt/brankas/deploy/AUDIT-EXEC-20260713.md bila ada"
  "- JANGAN ubah secrets, DB, files, ufw, systemd"
  ""
  "Fakta sync yang harus diinternalisasi:"
  "- Lokal app/* sudah diselaraskan ke production 13 Jul ~21:00 (Grok). Bukan lagi lokal tertinggal."
  "- PWA v43 di lokal. Deploy bulk untuk perubahan BARU saja."
  "- Folder _merge-backup-* dan _prod-pull-* jangan diedit."
  ""
  "Tulis ulang file $Repo\CODEX-TRAINED.md berisi:"
  "- Tanggal/waktu training (Codex exec)"
  "- Ringkas 10-14 bullet: fakta ops + state sync merge"
  "- Hasil health check (service + HTTP)"
  "- Konfirmasi lokal lib/routes ada"
  "- 3 prompt contoh yang user bisa pakai"
  "- Konfirmasi: Saya akan baca CONTEXT.md + CODEBASE-MAP.md di awal tiap tugas vault"
  ""
  "Gaya: Indonesia santai. Jangan tanya izin. Execute. Selesai setelah file tertulis."
) | Set-Content -Path $promptFile -Encoding utf8

$prompt = Get-Content -Path $promptFile -Raw

# Non-interactive training; full access for SSH read health
& codex exec `
  --cd $Repo `
  --skip-git-repo-check `
  --sandbox danger-full-access `
  --dangerously-bypass-approvals-and-sandbox `
  $prompt

Write-Host ""
Write-Host "Selesai. Cek CODEX-TRAINED.md di repo."
if (Test-Path (Join-Path $Repo "CODEX-TRAINED.md")) {
  Get-Content (Join-Path $Repo "CODEX-TRAINED.md") | Select-Object -First 50
}
