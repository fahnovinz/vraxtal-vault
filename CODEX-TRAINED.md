# CODEX Training — VRAXTAL VAULT

Training pass dieksekusi Codex pada **2026-07-13 21:06:28 WIB (UTC+07:00)**. Dokumen ops, konteks merge, peta codebase, skill Vault, dan standar kualitas sudah dibaca ulang sesuai urutan.

## Fakta ops dan state sync

- Production diakses lewat **`ssh vault`** sebagai root; koneksi harus hemat dan command remote dibatch.
- Repo lokal ada di `C:\Users\fahno\Documents\vraxtal-vault`; app production memakai layout flat di **`/opt/brankas`**, bukan `/opt/brankas/app`.
- Mapping utama adalah `app/*` → `/opt/brankas/*` dan `deploy/*` → `/opt/brankas/deploy/*`.
- `brankas.service` menjalankan `node /opt/brankas/server.js` sebagai user `brankas`, listen hanya di `127.0.0.1:3002`.
- URL publik adalah **https://vault.vraxtal.site** melalui `cloudflared-inz.service`.
- Deploy perubahan baru dilakukan dari root repo dengan `./deploy/deploy-code.ps1` (PowerShell: `.\deploy\deploy-code.ps1`).
- `data/secrets.json`, `data/brankas.db*`, `data/files/`, `data/thumbs/`, key, dan credential tunnel tidak boleh ditimpa atau disentuh tanpa instruksi eksplisit.
- Foto gallery tetap off; jangan menyalakan `foto-gallery.service` kecuali user meminta.
- **Baseline 13 Jul sekitar 21:00:** Grok sudah menyelaraskan source lokal `app/*` dengan production memakai pull tanpa data; lokal bukan lagi versi tertinggal.
- Source lokal sudah modular dengan `app/lib/*` dan `app/routes/*`; fitur production seperti rename, pin, dan logout-all sudah ikut tersinkron.
- Frontend lokal memakai PWA **v43** (`APP_VERSION = '43'`) dan baseline vault CSS **`?v=44`**.
- `_merge-backup-20260713-205357/` dan `_prod-pull-*` adalah artefak backup/staging yang tidak boleh diedit; deploy bulk berikutnya hanya untuk perubahan baru, dan hash dicek dulu bila ada dugaan drift.

## Hasil health check production

Verifikasi dilakukan read-only melalui SSH; tidak ada perubahan pada secret, DB, file user, UFW, atau systemd.

| Cek | Hasil |
|---|---|
| `brankas.service` | **active** |
| `cloudflared-inz.service` | **active** |
| `http://127.0.0.1:3002/` | **HTTP 200** |
| `/opt/brankas/routes` | **ada** |
| `/opt/brankas/lib` | **ada** |
| `/opt/brankas/deploy/AUDIT-EXEC-20260713.md` | **ada dan terbaca**; item awal VULN/SEC/PERF berstatus Done |

## Konfirmasi struktur lokal

- `app/lib` ada: `classify.js`, `file-tags.js`, `security.js`.
- `app/routes` ada: `auth.js`, `files.js`.
- `app/public/sw.js` mengonfirmasi `APP_VERSION = '43'`.

## Contoh prompt user

1. `Baca CONTEXT.md + CODEBASE-MAP.md. Cek status vault dalam satu batch SSH, read-only, lalu laporkan service dan HTTP.`
2. `Baca AGENTS.md + CODE-QUALITY.md dan file terkait. Kerjakan [fitur] dengan diff minimal, deploy pakai deploy-code.ps1, lalu health check.`
3. `Lokal sudah sync production sejak 13 Jul ~21:00 dan PWA v43. Perbaiki [masalah mobile] tanpa menyentuh secrets/DB/files; self-review lalu deploy.`

**Konfirmasi: Saya akan baca CONTEXT.md + CODEBASE-MAP.md di awal tiap tugas vault.**
