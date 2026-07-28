# VRAXTAL VAULT — peta codebase durable

Terakhir diverifikasi: **2026-07-22** (koreksi redesign struktural Material 3 v125 + deploy). Dokumen ini adalah indeks kerja lintas sesi. Baca bersama `AGENTS.md`, `CONTEXT.md`, dan `CODE-QUALITY.md` sebelum mengubah Vault.

## Batas dan sumber kebenaran

- Ingatan internal model tidak permanen lintas sesi. Dokumen ini adalah memori durable yang sengaja dibuat untuk menggantikannya.
- **Production adalah baseline backend canonical saat audit ini.** Lokal dan VPS sedang tidak sinkron.
- Folder lokal bukan Git repository (`.git` tidak ada pada 2026-07-13), jadi jangan mengandalkan `git diff`/history sebagai pengaman.
- Mapping: lokal `app/*` → production `/opt/brankas/*`; lokal `deploy/*` → `/opt/brankas/deploy/*`.
- Jangan pernah mengambil/menimpa `data/secrets.json`, `data/brankas.db*`, `data/files`, `data/thumbs`, backup, private key, atau credential tunnel.
- Snapshot source production untuk audit ini diambil read-only ke folder temp lokal, terbatas pada source/config/deploy. Data runtime tidak disalin.

## Kondisi sinkronisasi

**Update 2026-07-13 ~21:00 WIB (Grok):** lokal `app/*` diselaraskan ke production (pull tar, tanpa data).

- `app/lib/*` + `app/routes/*` **sudah ada** di lokal (match prod).
- `public/*` lokal = prod PWA **v43**, vault CSS **?v=44** (rename/pin/logout-all ada).
- Backup pre-merge: `_merge-backup-20260713-205357/` · staging pull: `_prod-pull-20260713-205357/`
- **Deploy bulk tidak dijalankan** setelah merge (prod sudah canonical). Deploy berikutnya hanya untuk **perubahan baru** dari lokal.
- Catatan: edit “mobile” lokal lawas (v28/29) **kalah fitur** vs prod — tidak di-port; prod CSS sudah punya safe-area/dvh lebih lengkap.

## Arsitektur runtime

```text
Cloudflare Tunnel
  -> 127.0.0.1:3002
  -> Express server.js
     -> security headers + JSON + SQLite session
     -> requireAuth + CSRF
     -> routes/auth.js       login/session/password
     -> routes/files.js      list/upload/chunk/media/rename/pin
     -> sprint23.js          trash/bulk/tags/2FA/audit/PWA
     -> SQLite WAL           metadata/session/rate-limit/audit/TOTP replay/FTS/tags
     -> file-crypto.js       AES-256-GCM file seal + range decrypt
     -> public/*             login + vault vanilla JS/CSS/PWA
```

Process production: `brankas.service` menjalankan `node /opt/brankas/server.js` sebagai user `brankas`, listen `127.0.0.1:3002`. Write access systemd dibatasi ke `/opt/brankas/data` dan `/opt/brankas/backups`.

## Backend canonical production

### `server.js` — composition root, 1.446 baris

- 1–31: dependency/import dan pemasangan modul `lib/*`, `routes/*`.
- 33–50: seluruh path runtime; membuat `data/files`, `data/thumbs`, `data/staging`.
- 56–150: metadata/chunk staging, durable `.part.tmp` + `fsync` + atomic rename, post-upload queue.
- 152–188: cleanup staging/decrypt/ZIP temp yang kedaluwarsa.
- 190–332: load/save secrets, hapus plaintext `dataKey`, unlock/migrasi/wrap upgrade, re-wrap saat password berubah.
- 336–404: init SQLite WAL, tabel inti, migrasi `kind`/`pinned`, index, helper audit.
- 421–442: cookie/session/rate-limit/password/notes constants.
- 448–576: IP Cloudflare yang hanya dipercaya dari loopback; rate limit login/TOTP/media berbasis SQLite.
- 578–641: prune audit >90 hari, status backup terakhir, cleanup rate/TOTP, cache disk stats 30 detik.
- 644–689: compression, CSP/security headers, JSON 1 MB, SQLite session store, cookie strict/secure/rolling.
- 691–735: `requireAuth`; ceiling absolut 8 jam dan crypto-lock setelah restart.
- 737–768: Multer ke staging untuk upload biasa, memory storage untuk chunk.
- 770–1.025: queue Sharp/ffmpeg, encrypted derivative thumbnail/preview, HTTP Range dispatcher.
- 1.028–1.186: ping/status/config/storage routes.
- 1.190–1.223: dependency injection ke `routes/auth.js`.
- 1.229–1.300: insert metadata, background hash/thumb, seal staging lalu atomic move ke files.
- 1.303–1.364: dependency injection ke `routes/files.js` dan `sprint23.js`.
- 1.366–1.446: cache policy static, `/vault`, `/`, error handler Multer, loopback listener.

### `routes/auth.js` — auth/session, 397 baris

- `GET /api/auth/verify` (39): sesi harus ada dan file key harus unlocked.
- `POST /api/login` (57): login rate limit → bcrypt → TOTP rate/replay check → unwrap data key → regenerate SID → CSRF.
- `POST /api/logout` (145): CSRF bila token ada; lock file key hanya saat sesi terakhir keluar.
- `GET /api/sessions` (199): hitung sesi aktif.
- `POST /api/sessions/logout-all` (226): default mencabut sesi lain, opsi full wipe seluruh sesi dan lock crypto.
- `POST /api/change-password` (308): validasi min 12/max 200 → bcrypt current → re-wrap same data key → bcrypt 14 rounds → clear sessions → regenerate current session.

### `routes/files.js` — file API, 721 baris

- `GET /api/files` (60): filter kind/tag/pinned/search, FTS fallback LIKE, pagination max 100, sort whitelist, pinned selalu didahulukan.
- `POST /api/files/check` (163): duplicate by client hash, fallback exact name+size; max 500 input.
- `PATCH /api/files/:id/rename` (223): UUID, sanitize, update name, sync FTS, audit.
- `PATCH /api/files/:id/pin` (249): UUID, normalize boolean, update/audit.
- `POST /api/files` (260): auth+CSRF+Multer staging, magic-byte sniff, seal+commit, DB insert, background hash/thumb.
- `POST /api/files/chunk` (341): auth+CSRF, UUID/index/size/type checks, durable part write, update meta.
- `GET /api/files/chunk-status/:uploadId` (409): resume map.
- `POST /api/files/assemble` (426): completeness/size checks, streaming assembly, magic sniff plaintext, seal in staging, atomic move, insert/audit.
- `DELETE /api/files/chunk/:uploadId` (580): cancel staging.
- `GET /api/files/:id/download` (587), `/view` (603), `/preview` (618), `/thumb` (655): auth, UUID, media rate limit, safe DB→disk lookup, encrypted Range/derivative flow.
- `PATCH /api/files/:id` (688): notes max 2.000 + FTS sync.
- `DELETE /api/files/:id` (709): soft delete (`deleted_at`), bukan unlink.

### `sprint23.js` — trash/bulk/tags/2FA/audit, 726 baris

- 56–131: migrasi `deleted_at`, `content_hash`, `tags_json`, schema version, relational tags, FTS5 + backfill. Public share sengaja tidak diimplementasikan.
- 142–203: normalize tag (lowercase, unik, max 20 × 32 char) dan FTS sync/remove.
- 205–257: plaintext SHA-256 helper, active/any row, hard-delete metadata + tags + FTS + encrypted file + derivative.
- 259–281: auto-purge trash lebih tua dari 30 hari setiap 6 jam dan 15 detik setelah boot.
- `POST /api/files/:id/trash` (298), restore (308), purge (320), `GET /api/trash` (330), empty (352).
- Bulk trash/restore/purge (371/389/404), max 100 ID unik valid.
- `POST /api/files/bulk-zip` (418): decrypt ke staging temp, nama bentrok diberi suffix, ZIP level 1, cleanup saat end/error/close.
- Tags update/list (518/531): dual-write `tags_json` + indexed `file_tags`, lalu FTS; fallback JSON1/manual bila perlu.
- 2FA status/setup/enable/disable: TOTP enrollment hidup lagi (F1) — setup butuh password, enable consume TOTP + pending secret, disable via step-up password+TOTP. Passkey routes tetap 410. Recovery-generate hidup bila TOTP aktif.
- Audit list (686), service worker no-cache route (716).

### Helper security/format

- `lib/security.js`: UUID validator; filename sanitizer; constant-time padded compare; safe basename path; CSRF factory; serialized secrets lock. (F8: dead helpers `createRequireAuth`/in-memory media limiter dihapus — production pakai `requireAuth` di `server.js` + media rate SQLite.)
- `lib/classify.js`: MIME+extension allowlist untuk document/photo/video; magic sniff JPEG/PNG/GIF/WebP/PDF/ZIP/ftyp/WebM/AVI/text; dilakukan pada plaintext staging sebelum seal.
- `lib/file-tags.js`: tabel `file_tags(file_id, tag)` PK gabungan, index tag/file, one-time backfill, transactional replace, aggregate count.
- `sqlite-session-store.js`: tabel `sessions`, TTL, cleanup 15 menit, `length`, `destroyOthers`.
- `totp.js`: RFC 6238 SHA-1, 30 detik, 6 digit, window default ±1. `verifyAndConsumeTotp` menyimpan SHA-256(secret|code) di `totp_used`, prune TTL, fail-closed saat DB error.

## Crypto invariants

### File at rest — `file-crypto.js`

- AES-256-GCM per chunk, default plaintext chunk 1 MiB.
- Header VXT1 tepat 32 byte: magic 0–3, version byte 4, chunkSize uint32 LE 8–11, plainSize uint64 LE 12–19, nonce 12 byte 20–31.
- Setiap chunk: ciphertext sepanjang plaintext chunk + tag 16 byte.
- IV: delapan byte awal file nonce + `uint32BE(chunkIndex)`.
- Key 32 byte hanya di memory process setelah login; `clearFileKey()` zero-fill sebelum melepas buffer.
- Range terenkripsi didecrypt hanya pada chunk yang dibutuhkan; respons per range dicap 16 MiB. Full download yield per 1 MiB.
- Upload canonical: tulis plaintext di staging → sniff → seal → atomic rename ke `data/files`; DB lalu background plaintext hash + derivative.
- Legacy plaintext masih bisa dibaca dan akan diseal oleh migrasi background 15 detik setelah unlock.

### Key wrap — `key-wrap.js`

- Data key dibungkus AES-256-GCM menggunakan key dari scrypt password.
- Blob: version 1 byte + IV 12 + tag 16 + ciphertext 32, base64; salt terpisah hex minimum 16 byte.
- v1: scrypt N=16.384, r=8, p=1, maxmem 64 MiB.
- v2 canonical: N=65.536, r=8, p=1, maxmem 256 MiB; login auto-upgrade v1→v2 ketika password tersedia.
- Jangan pernah persist plaintext `dataKey`; ubah password dengan re-wrap data key yang sama, bukan re-encrypt seluruh file.

## Database

SQLite `data/brankas.db`, WAL. Tabel yang diketahui:

- `files`: id, filename internal, original_name, mime_type, size, kind, notes, created_at; migrasi menambah deleted_at, content_hash, tags_json, pinned.
- `sessions`: sid, JSON session, expired epoch ms.
- `rate_limits`: key namespace (`login:`, `totp:`, `media:`), count/window/lock.
- `audit_log`: timestamp, IP, action, detail max 500 saat insert, optional file_id; retensi 90 hari.
- `totp_used`: code_hash PK + used_at untuk anti-replay.
- `file_tags`: PK `(file_id, tag)` dan index lookup.
- `schema_version`: migrasi best-effort saat mount Sprint 2/3.
- `files_fts`: FTS5 external helper berisi id/name/notes/tags; bukan source of truth.

Index penting: kind, created desc, kind+created, name+size, pinned+created, deleted_at, content_hash, audit ts, TOTP used_at, tag dan file_id.

## Frontend production

### Login

- `public/index.html` + `css/login.css` + `js/login.js`.
- JS: standalone/zoom guard; status/loading; modal TOTP yang mengikuti `visualViewport`; verify existing session; login password lalu modal TOTP saat `needTotp`.
- Endpoint hanya `/api/auth/verify` dan `/api/login`.

### Vault

- `public/vault.html` adalah seluruh shell DOM: app bar, overview security+storage, library heading, sidebar/drawer lanjutan, filter, upload dock/progress, grid/doc list, mobile bottom-nav/FAB, lightbox, panel Server & Enkripsi, password/confirm/TOTP/audit/shortcut/duplicate modal.
- `public/js/vault.js` state utama di awal file: items, pagination, kind/query/tag/sort, trash, selection, current viewer, config, density, CSRF/activity.
- Blok fungsi production: API/auth/idle 33–164; format/select 165–267; media guards/viewer 268–574; storage/list/tags 575–782; sidebar 783–886; render 887–1.146; rename/pin 1.147–1.197; progress/upload 1.198–1.653; confirm/delete/restore/tags 1.654–1.835; filter/stats/density/zoom 1.836–1.979; seluruh event binding 1.980–2.929.
- Upload kecil memakai XHR multipart; upload besar memakai chunk resume, retry, worker concurrency, aggregate progress, duplicate preflight.
- Viewer mendukung photo/video/PDF, prev/next, keyboard/swipe, download, metadata, notes/tags; media right-click/drag guard hanya UX, bukan security boundary.
- `public/css/style.css` memegang layout/gesture baseline; `material.css` v125 mengubah struktur responsif Material 3 untuk overview, kartu/list mobile, bottom-nav/FAB, preview, drawer, dan server center. Login memakai `login.css` + `material-login.css`.
- `public/sw.js`: APP_VERSION 125; precache static shell termasuk dua layer Material; API dan navigation tidak dicache; static asset network-first lalu cache fallback.

## Ops dan deploy

- `deploy/deploy-code.ps1`: stage `app/*` + root package + deploy, hapus secret/DB/node_modules/files dari staging, satu tar+SCP, extract/chown, optional npm, restart+loopback health+journal.
- Risiko penting: karena lokal backend tertinggal dan tidak punya `routes/`/`lib/`, menjalankan deploy sekarang dapat menggabungkan file lama dengan file production yang tertinggal (tar extract tidak menghapus file remote), menghasilkan kombinasi sulit diprediksi. Merge/sync dulu.
- `deploy/backup.sh`: atomic SQLite backup bila CLI ada, integrity check, copy secret 0600, archive encrypted files gzip-1, checksum + tar smoke test, manifest, keep 2 backup sukses terbaru dengan guard realpath/nama.
- Cron production: 02:00 harian, nice/ionice. Jangan menjalankan manual tanpa kebutuhan karena archive multi-GB.
- `brankas.service`: Node heap 640 MiB, media/post-upload concurrency 1, chunk 6 MiB, MemoryHigh 720 MiB, MemoryMax 880 MiB, Nice -15, OOMScoreAdjust -800.
- Tunnel capped 80/120 MiB; gallery tetap masked/off.

## Baseline hash source (lokal post-audit 2026-07-21)

SHA-256 prefix 16 digit; pakai untuk deteksi drift cepat, bukan security attestation. Setelah deploy, samakan dengan file di `/opt/brankas`.

| Path (lokal `app/` / `deploy/`) | Lines | SHA-256 prefix |
|---|---:|---|
| `server.js` | 1890 | `8d3be4fb305ea2bf` |
| `routes/auth.js` | 591 | `9df0b7bf14f36d6e` |
| `routes/files.js` | 1287 | `6c1ad82d71382d96` |
| `lib/security.js` | 104 | `579d05180f631c91` |
| `lib/classify.js` | 273 | `cc4708380993c41a` |
| `lib/file-tags.js` | 106 | `afafabce9ce43f5d` |
| `file-crypto.js` | 786 | `9d5c5c351714f0c8` |
| `key-wrap.js` | 128 | `c0d0e92d085ed266` |
| `totp.js` | 165 | `96ae06606506c2f7` |
| `passkey.js` | 57 | `1f863cd8fea0b35b` |
| `sqlite-session-store.js` | 200 | `0e4e710fadbaad94` |
| `sprint23.js` | 1179 | `395c423c4ca3f661` |
| `public/index.html` | 202 | `bf12861e19c3c906` |
| `public/vault.html` | 743 | `958d9bc8be2ed36a` |
| `public/js/login.js` | 1078 | `1ae2d58040041a07` |
| `public/js/vault.js` | 6407 | `f9c370d1101e8d69` |
| `public/css/login.css` | 883 | `65e97c49e759ab7d` |
| `public/css/material-login.css` | 245 | `0f594e76d67cdf0d` |
| `public/css/style.css` | 1956 | `f19086c10c29cffc` |
| `public/css/material.css` | 746 | `abd872c09f7201d3` |
| `public/sw.js` | 179 | `7e1b6e7322384a67` |
| `public/manifest.json` | 63 | `14fb1508662aeb01` |
| `deploy/backup.sh` | 180 | `28931b27446aab88` |
| `deploy/setup-secrets-vps.sh` | 124 | `f5dd13cde180fd38` |
| `deploy/clear-auth-lockout.sh` | 39 | `8fd5e9382f5600cd` |
| `test/audit-regression.test.js` | 443 | `4cbab6a2fc4823aa` |

### Audit 2026-07-21 notes (A1–A11, Cline)

| ID | Status |
|----|--------|
| A1 | `ah()` wrapper async auth+sprint23; `unhandledRejection` guard |
| A2 | Bulk-ZIP abort destroy decrypt streams (fd/key-lease leak) |
| A3 | ffmpeg kill-timeout 120s + probe 5s |
| A4 | Error handler `headersSent` guard |
| A5 | `/api/status` single-scan + backup info memoized 60s |
| A6 | Media rate-limit pada bulk-zip routes |
| A7 | Chunk-write cancel-race ENOENT → 409 |
| A8 | Trash purge per-row isolation; retry `ORDER BY created_at` |
| A9 | Pre-queue `purge_cleanup` sebelum tx delete (crash-safe) |
| A10 | Frontend: loadMore cooldown, error state kind, cancel preload |
| A11 | SW v118 `allSettled` + cache-first `?v=`; versi aset diselaraskan |
| O1 | Cron backup duplikat dihapus (timer systemd canonical) |
| Laporan | `deploy/AUDIT-EXEC-20260721.md`; test 16/16 |

### Audit 2026-07-20 notes (F1–F10)

| ID | Status |
|----|--------|
| F1 | TOTP setup/enable re-enabled in app |
| F2 | Production IP removed from shareable docs/scripts |
| F3 | Global login/TOTP caps raised; `clear-auth-lockout.sh`; success clears global |
| F4 | `KEEP_COUNT` default 2 + off-site note in BACKUP.md |
| F5 | setup-secrets bcrypt 14 |
| F6 | password via stdin not env |
| F7 | PATCH notes `isUuid` |
| F8 | dead security helpers removed |
| F9 | route requireAuth static tests |
| F10 | this hash table refreshed |
| F11/F12 | no code change (info only) |

## Routing cepat untuk perubahan berikutnya

- Login/password/session/logout-all: `routes/auth.js` + `server.js` session constants + login/vault JS.
- Upload/resume/duplicate/rename/pin/media: `routes/files.js` + staging helpers in `server.js` + `vault.js`.
- Trash/bulk/tags/2FA/audit: `sprint23.js`; tags juga `lib/file-tags.js`; TOTP juga `totp.js`.
- File type validation: `lib/classify.js` dan Multer config.
- Crypto/wrap: `file-crypto.js`, `key-wrap.js`, unlock/rewrap in `server.js`; jangan ubah format spekulatif.
- UI layout/mobile: merge production `public/*` ke lokal dulu, lalu edit `vault.html`, `vault.js`, `style.css`, dan bump semua asset/SW version konsisten.
- Deploy/infra: `deploy/deploy-code.ps1`, production unit/drop-ins, `backup.sh`; jangan memakai script legacy ber-IP untuk update biasa.

## Checklist sebelum patch/deploy berikutnya

1. Baca bagian terkait di dokumen ini, lalu tetap buka file target + caller/callee aktual; line/hash bisa drift.
2. Ambil hash/versi production file target dalam satu koneksi SSH.
3. Merge production canonical ke lokal secara sadar; jangan overwrite edit mobile lokal atau security fixes VPS.
4. `node --check` seluruh JS yang disentuh; cek pasangan frontend endpoint–backend route dan asset cache version.
5. Deploy hanya code; pastikan archive tidak berisi data/secrets/DB/files/thumbs.
6. Setelah deploy: `brankas` + `cloudflared-inz` active, HTTP loopback 200, journal jika gagal, lalu cek URL publik.
