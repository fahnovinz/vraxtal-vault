# AUDIT-EXEC 2026-07-21 — Full-Stack Audit + Fix (Cline)

Audit menyeluruh: source lokal, dependency, auth/session, upload/chunk, crypto,
media/ffmpeg, ZIP, trash/purge, frontend/PWA, systemd/timer/cron, dan invariant
VPS. Isi secret, nama file user, dan credential tunnel tidak disalin.

## Prod pre-check

| Item | Hasil |
|------|-------|
| brankas / cloudflared-inz | active, restart 0 |
| RAM / disk | 296/957 MB, 67% (7.7G free) |
| HTTP loopback / publik | 200 (10 ms) / 200 |
| Journal err+warn 48 jam | bersih |
| Test lokal / npm audit | 9/9 pass / 0 vuln |
| Backup 02:00 | sukses (4.2G, integrity ok) |

## Temuan ops

| ID | Masalah | Aksi |
|----|---------|------|
| O1 | Backup terjadwal ganda: cron root 02:00 **dan** `brankas-backup.timer` 02:00 → tiap hari salah satu "skipped: another run is active" (noise, race tidak perlu) | Entri cron dihapus; timer systemd (Persistent + journal) jadi satu-satunya scheduler. Cron kosong terverifikasi, next run 22 Jul 02:00 UTC |
| O2 | `KEEP_COUNT=1` di unit backup | **Bukan bug** — disengaja (disk 25G hanya muat ~1 generasi 4.2G). Tidak diubah |
| O3 | Bug `df -P --output` di backup.sh (gagal 20 Jul 14:47) | Sudah diperbaiki sesi Taka; script prod==lokal, backup 21 Jul sukses. Tidak ada aksi |

## Fix kode (dideploy, PWA v118)

### HIGH
| ID | Masalah | Fix | File |
|----|---------|-----|------|
| A1 | Handler async auth tanpa catch — rejection bcrypt (hash korup) = crash proses tiap login (Express 4 tidak menangkap rejected promise) | Wrapper `ah()` di 3 handler auth + 7 handler async sprint23; safety net `process.on('unhandledRejection')` | `routes/auth.js`, `sprint23.js`, `server.js` |
| A2 | Bulk-ZIP abort membocorkan stream dekripsi (fd + key lease selamanya; `waitForIdle` macet) — abort berulang = fd exhaustion | Stream yang di-append dilacak & di-destroy saat abort; loop berhenti bila `aborted` | `sprint23.js` |

### MED
| ID | Masalah | Fix | File |
|----|---------|-----|------|
| A3 | ffmpeg tanpa timeout → satu video malformed menghentikan media queue (konkurensi 1) permanen | Kill-timeout 120 dtk (`SIGKILL`) di `runFfmpeg`, 5 dtk di probe `hasFfmpeg` | `server.js` |
| A4 | Error handler menulis respons tanpa cek `headersSent` → `ERR_HTTP_HEADERS_SENT` saat error mid-stream | Delegasi `next(err)` bila header terkirim | `server.js` |
| A5 | `/api/status` membaca SEMUA MANIFEST backup sync per request + 6× `COUNT(*)` terpisah | Memoize 60 dtk; 1 query `SUM(CASE…)` | `server.js` |
| A6 | `/api/files/bulk-zip-download` & legacy `bulk-zip` tanpa rate limit (parity download/view) | `checkMediaRate` di-inject ke sprint23 + dipasang di dua route | `server.js`, `sprint23.js` |
| A7 | Race chunk-write vs cancel: ENOENT jadi 500 palsu / part yatim | ENOENT saat `writeChunkPart` → 409 "dibatalkan" | `routes/files.js` |
| A8 | Auto-purge trash: 1 row gagal menghentikan seluruh batch 6 jam | try/catch per-row; retry `purge_cleanup` pakai `ORDER BY created_at` | `sprint23.js` |
| A9 | `hardDeleteFile`: row DB terhapus sebelum unlink → crash window = ciphertext orphan permanen | Path di-antrekan ke `purge_cleanup` SEBELUM tx hapus (sukses unlink menghapus antrean) | `sprint23.js` |
| A10 | Frontend: gagal `loadMore` → retry storm tiap scroll; gagal `setKind` → skeleton LOADING permanen; preload preview tidak pernah dibatalkan saat swipe cepat | Cooldown 15 dtk; error state + tombol retry; preload dibatalkan (`state.photoPreload`) | `public/js/vault.js` |
| A11 | SW: `cache.addAll` all-or-nothing diam-diam gagal total; drift versi aset `index.html` v103 vs SW v117; network-first untuk aset immutable `?v=` | `allSettled` per-aset; semua versi disamakan **v118** (+ test anti-drift A5); cache-first untuk aset berversi | `public/sw.js`, `index.html`, `vault.html` |

### LOW (diperbaiki sekalian)
- `fileFilter` Multer: error polos → 500 + noise log; kini 400 (`server.js`)
- Seal-migrate gagal tidak pernah di-retry sampai logout-all; flag direset di catch (`server.js`)
- Headroom assemble `size` → `size*2` (parts+assembled koeksistensi) (`routes/files.js`)
- `/api/files/check` tanpa CSRF (parity sibling POST) (`routes/files.js`)
- Multi-range `bytes=0-1,5-9` → 416; kini fallback 200 sesuai RFC 7233 (`file-crypto.js`)
- `trash/empty` + `bulk-purge`: isolasi per-item + field `failed` di respons (`sprint23.js`)
- `drainUploadQueue()` tanpa `.catch`; `loadVaultStats` tanpa dedupe in-flight; request list basi kini di-`AbortController` (bukan cuma dibuang responsnya); lightbox `<img>` dilepas saat tutup (`public/js/vault.js`)

### Sengaja tidak diubah (didokumentasikan)
- `postUploadQueue` tanpa cap — laju dibatasi rate-limit upload + disk; butuh keputusan desain coalesce/drop
- Update FTS/tags belum satu transaksi — `syncFts` swallow error dan sembuh sendiri di write berikutnya; risiko inkonsistensi hanya kosmetik pencarian
- `getDirSizeBytes` walk sinkron — sudah di-cache 30 dtk; skala saat ini (~850 file) cepat
- Reset pagination setelah aksi file (rename/pin/trash) — refactor lebih besar, dijadwalkan terpisah
- Offset pagination bisa skip saat data server bergeser antar-halaman — butuh anchor `before=` di API (backend+frontend)
- Format crypto, dependency, arsitektur: tidak disentuh (sesuai aturan)

## Verifikasi

- `node --check` seluruh JS: lolos (lokal + production)
- **Test 16/16 pass** (9 lama + 7 regresi baru A1–A7), `npm audit`: 0 vuln
- Deploy code-only `-SkipNpm`: `DEPLOY_CODE_OK`, restart bersih
- Pasca-deploy: `brankas` + `cloudflared-inz` active, NRestarts=0, MemoryCurrent ~73 MB
- HTTP: loopback 200 (30 ms), publik 200 (238 ms), `/vault` 302, `/api/files` 401
- Journal pasca-restart bersih; marker kode baru terverifikasi di `/opt/brankas`

## Addendum (sore) — fix viewer video macet setelah swipe cepat

- **Gejala:** play video → swipe ke video berikut tanpa pause → viewer macet; tidak bisa play video lagi sampai refresh halaman.
- **Root cause:** elemen `<video>` yang sama di-abort (`pause` + remove `src` + `load()`) lalu langsung `load()` ulang dalam satu task sinkron. Di browser mobile ini bisa mewedging pipeline media secara permanen pada elemen tsb (refresh = elemen baru = pulih). Backend sudah bersih: `res.once('close', …)` menghancurkan decrypt stream saat client abort (`file-crypto.js`), jadi tidak ada leak server-side.
- **Fix:** setiap buka video, `openViewer` menukar elemen `<video>` dengan clone segar (`cloneNode(false)` + `replaceChild`) sehingga pipeline yang macet dibuang; guard/listener/atribut dipasang ulang otomatis oleh kode yang sudah ada.
- **Versi:** PWA **v119** (sw.js + vault.html + index.html diselaraskan). Test **17/17** (regresi baru A8). Deploy `-SkipNpm` OK; loopback/publik 200; NRestarts=0.

## Catatan deploy

- Deploy pertama gagal karena dibunuh timeout lokal di tengah jalan (tidak ada perubahan yang ter-apply; aman). Deploy ulang background sukses.
- `_patch*.js` sementara sudah dihapus; `server.js` EOL dinormalisasi penuh ke CRLF (sebelumnya campur 7 baris LF).
