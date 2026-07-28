# AUDIT-EXEC 2026-07-20 — Full-Stack Audit Report (Taka)

Sumber: `VRAXTAL-VAULT-Audit-Report-20260720.pdf`  
Scope eksekusi: temuan F1–F10 (F11/F12 info only, no code change).

## Prod pre-check

| Item | Hasil |
|------|--------|
| `totpEnabled` | `false` (tidak ada secret) — login single-factor sebelum fix |
| `KEEP_COUNT` | default 1 di production |
| Disk | ~7.9G free; 1 backup ~4.1G |
| TOTP status | enrollment 410 (mati) |

## Tindakan

| ID | Severity | Aksi | File utama |
|----|----------|------|------------|
| **F1** | Medium | Re-enable `POST /api/2fa/setup` + `/enable`; UI setup di vault; setup butuh password; enable consume TOTP; recovery-generate hidup bila TOTP on | `app/sprint23.js`, `app/public/vault.html`, `app/public/js/vault.js` |
| **F2** | Medium | IP produksi diganti placeholder / `ssh vault` di docs & script shareable | `README.md`, `deploy/MIGRATE-VPS.md`, `deploy/PANDUAN-*.md`, `deploy/build-panduan-pdf.js`, `deploy/migrate-vps.ps1`, `AGENTS.md`, `CONTEXT.md` |
| **F3** | Medium | Global login cap 400, TOTP global 100 (env-overridable); clear global on success; emergency `clear-auth-lockout.sh` | `app/server.js`, `deploy/clear-auth-lockout.sh` |
| **F4** | Medium | `KEEP_COUNT` default **2**; note off-site di BACKUP.md | `deploy/backup.sh`, `deploy/BACKUP.md` |
| **F5** | Low | bcrypt rounds **14** di setup-secrets | `deploy/setup-secrets-vps.sh` |
| **F6** | Low | Password master via **stdin** (bukan env) | `deploy/setup-secrets-vps.sh` |
| **F7** | Low | `isUuid` guard di `PATCH /api/files/:id` | `app/routes/files.js` |
| **F8** | Info | Hapus dead `createRequireAuth` / `createMediaRateLimiter` | `app/lib/security.js` |
| **F9** | Info | Test static: requireAuth di rute API + F1/F7 guards | `test/audit-regression.test.js` |
| **F10** | Info | Refresh hash table CODEBASE-MAP | `CODEBASE-MAP.md` |
| F11 | Info | IV 64-bit efektif — **skip** (skala aman) | — |
| F12 | Info | GPG Node checksum — **skip** (opsional) | — |

## Verifikasi lokal

```
node --test test/audit-regression.test.js
# 9/9 pass
```

## Deploy

```powershell
cd C:\Users\fahno\Documents\vraxtal-vault
.\deploy\deploy-code.ps1
```

Post-deploy:

```bash
systemctl is-active brankas cloudflared-inz
curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3002/
# clear-auth-lockout.sh executable + KEEP_COUNT=2 di backup.sh
```

## Catatan operator

1. **2FA:** buka vault → Keamanan login → Setup 2FA → password → salin secret ke authenticator → enable dengan kode 6 digit.
2. **Lockout darurat:** `ssh vault 'bash /opt/brankas/deploy/clear-auth-lockout.sh'`
3. **Backup:** default 2 generasi (~8G peak). Kalau disk sempit: `KEEP_COUNT=1`. Tetap salin periodik off-VPS.
4. **Jangan** jalankan `setup-secrets-vps.sh` di production existing (akan ganti key wrap).
