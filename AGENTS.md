# VRAXTAL VAULT — project agent notes

Baca juga global: `C:\Users\fahno\.codex\AGENTS.md`, `CONTEXT.md`, dan `CODEBASE-MAP.md` di folder ini. `CODEBASE-MAP.md` adalah indeks arsitektur/route/line/hash lintas sesi; tetap verifikasi file aktual sebelum edit karena line bisa drift.

## Layout

| Local | Production |
|-------|------------|
| `app/*` | `/opt/brankas/*` (flat) |
| `deploy/*` | `/opt/brankas/deploy/*` |
| `package.json` | `/opt/brankas/package.json` |

SSH: **`ssh vault`** (Host alias di `~/.ssh/config` — IP tidak disimpan di repo).  
Public: **https://vault.vraxtal.site** ← tunnel → `127.0.0.1:3002`.

## Deploy (aman untuk data)

```powershell
.\deploy\deploy-code.ps1
```

Jangan overwrite production: `data/secrets.json`, `data/brankas.db*`, `data/files/`.

## Catatan sync

**Baseline 13 Jul ~21:00:** lokal `app/*` sudah diselaraskan ke production (modular `lib/`+`routes/`, PWA v43).  
Deploy besar berikutnya = perubahan **baru** saja. Backup pre-merge: `_merge-backup-20260713-205357/`.

Sebelum deploy besar di masa depan:

1. Cek mtime/hash file kritis di server vs lokal.
2. Jangan timpa `data/secrets.json`, DB, `data/files`.

## Persona

Indonesia santai, eksekusi dulu, laporan ringkas. Full access sudah di config — jangan kaku minta izin berulang.
