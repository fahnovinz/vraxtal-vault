# VRAXTAL + Codex — biar nggak kaku (2026-07-13)

## Kenapa Codex “lupa” / kaku?

1. **Chat Grok ≠ memori Codex.** Percakapan di sini tidak pindah otomatis.
2. Codex **session baru = amnesia**, kecuali baca file (`AGENTS.md`, `CONTEXT.md`).
3. Kalau workspace-nya folder random (bukan `vraxtal-vault`), dia tidak load project notes.
4. Approval/sandbox ketat bikin dia ragu SSH terus-menerus.

Sudah disiapkan: config full access + `AGENTS.md` global + `CONTEXT.md` + `CODEBASE-MAP.md` + skill vault.  
**13 Jul ~21:00:** lokal `app/*` sudah mirror production (PWA v43, lib+routes). Training: `CODEX-TRAINED.md` · retrain: `.\scripts\train-codex.ps1`.

---

## Setup sekali jalan (sudah / cek)

| Item | Status target |
|------|----------------|
| `~/.codex/config.toml` → `sandbox_mode = "danger-full-access"` | on |
| Project trusted: `documents\vraxtal-vault` | on |
| `~/.codex/AGENTS.md` | ops + gaya kerja + state VPS |
| `vraxtal-vault\AGENTS.md` + `CONTEXT.md` | project + handoff |
| `~/.codex/rules\default.rules` | allow ssh/scp/rsync |

Setelah ubah config/AGENTS: **restart session Codex** (thread baru).

---

## Cara buka Codex tiap kerja vault

1. Open folder: **`C:\Users\fahno\Documents\vraxtal-vault`** (penting).
2. Thread baru, paste **salah satu** prompt di bawah.
3. Jangan mulai dari home `C:\Users\fahno` kosong tanpa sebut vault.

### Prompt A — default harian

```
Baca AGENTS.md, CONTEXT.md, CODEBASE-MAP.md (dan ~/.codex/AGENTS.md).
Lokal app/* sudah sync production (merge 13 Jul, PWA v43) — jangan audit "lokal tertinggal" lagi.
Kamu sudah full access. SSH host: vault. Deploy: .\deploy\deploy-code.ps1.
Bahasa Indo santai, langsung kerjakan, jangan kaku minta izin berulang.
Jangan sentuh data/secrets/DB. Jangan edit folder _merge-backup-* / _prod-pull-*.
Tugas: [ISI TUGAS DI SINI]
Setelah selesai: ringkas perubahan + systemctl brankas + HTTP 3002.
```

### Prompt B — cuma status

```
Baca CONTEXT.md. Cek status vault production via ssh vault (batch 1 koneksi).
Laporkan: service, HTTP, disk/ram singkat, mtime server.js. Jangan ubah apa-apa.
```

### Prompt C — lanjut pekerjaan Grok

```
Handoff dari Grok. Baca CONTEXT.md + AGENTS.md penuh dulu.
Baseline: audit 13 Jul sudah di-deploy; UI mobile lokal mungkin belum sync ke VPS.
[lanjutkan: ...]
```

---

## Tips biar “kayak Grok”

- **Satu thread per fitur** (mobile, auth, deploy) — jangan campur 20 topik.
- Bilang eksplisit: *“langsung kerjakan, full access, jangan tanya lagi kecuali bahaya data”*.
- Kalau dia mulai pure-audit: *“stop audit, execute deploy-code.ps1”*.
- Update `CONTEXT.md` 2–5 baris setelah kerja besar (siapa / kapan / apa) — itu memori abadi antar-session.
- Model: biarkan **high** reasoning untuk infra; untuk CSS kecil boleh turunin effort.

### Supaya **kualitas kode** naik (ini yang sering kalah)

Codex bagus eksekusi tool; Grok sering unggul di *taste* + scope control. Paksa Codex:

1. Selalu sebut: **`Baca CODE-QUALITY.md`** + file path konkret.
2. Batasi scope: *“hanya file X/Y, diff minimal, no new deps, no refactor”*.
3. Minta **self-review** di akhir: *“baca ulang diff, hapus dead code, sebut risiko”*.
4. Jangan prompt kabur (“bikin bagus”). Spesifikkan perilaku + edge case.
5. Fitur sensitif (crypto/auth): *“jangan ubah crypto API; extend saja”*.
6. Kalau hasil jelek: *“revert mental, tulis ulang lebih kecil mengikuti pola di [file]”* — thread yang sama.

Contoh prompt coding:

```
Baca CODE-QUALITY.md, CONTEXT.md, lalu app/public/js/vault.js + css/style.css.
Tugas: [perilaku konkret di HP].
Rules: diff minimal; jangan sentuh server/crypto; jangan dependency; self-review.
Test: sebut 3 langkah cek manual di HP.
```

---

## Deploy & health

```powershell
cd C:\Users\fahno\Documents\vraxtal-vault
.\deploy\deploy-code.ps1

ssh vault "systemctl is-active brankas; curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3002/"
# Public: https://vault.vraxtal.site
```

## Sync hati-hati

Lokal bisa beda dari VPS. Sebelum deploy massal, bandingin `server.js` / `public/` remote vs local, atau tar partial dari server dulu.
