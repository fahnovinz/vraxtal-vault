# Konteks sesi — VRAXTAL VAULT (handoff Grok → Codex)

Dokumen ini = memori kerja. **Baca di awal sesi Codex** supaya tidak kaku / amnesia.

Terakhir diisi: **2026-07-24** (cleanup dan penataan Documents).

### 24 Jul 2026 — cleanup dan penataan Documents
- Enam target codebase regenerable/superseded (dua `node_modules`, snapshot Vault lama, `_prod-pull`, `_prod-src.tgz`, `_merge-backup`) dipindah ke Recycle Bin; total 107,79 MiB dan masih recoverable.
- Snapshot lama terbukti 82/82 hash-identik dengan recovery final sebelum dipindah. Recovery final tetap valid 155 checksum + signature Ed25519.
- Sembilan script perbaikan Windows + 37 file backup dirapikan ke `Documents\System-Maintenance\2026-07-17-system-repair\`; log cleanup ada di subfolder 24 Jul.
- Repo aktif, `app\data`, package lock, credential `.env`, dan seluruh folder personal tetap ada; ACL `.env` dikunci hanya untuk `fahno` + SYSTEM.

### 24 Jul 2026 — snapshot recovery seluruh VPS ke laptop
- Bundle: `Documents\vraxtal-vps-recovery\snapshot-20260724-065748\`; source production Vault/Postbox/Instagram-Telegram sudah diekstrak, plus archive source, runtime Linux, manifest OS/package/unit, dan runbook restore.
- Private state (Cloudflare credential, env, Postbox DB+97 media, Instagram state, Vault secrets+DB kosong) dienkripsi; key disimpan DPAPI CurrentUser dan bisa diekspor lewat `restore\Show-RecoveryKey.ps1`.
- Verifikasi lulus: 155 checksum, decrypt round-trip, tar test, ACL hanya `fahno`+SYSTEM, serta signature SSH Ed25519 valid. Upload Vault lama, backup pra-wipe, host private key, log/cache tidak ikut.
- Staging remote sudah dihapus. Postbox/media/Telegram/tunnel tetap active dan health 200; `brankas` tetap inactive+disabled, port 3002 tertutup.

### 24 Jul 2026 — reliability upload Postbox + resource bot/tunnel
- Root cause timeout: frontend memutus request setelah 20 detik dan mengirim semua pilihan dalam satu multipart; service juga pernah kena `MemoryHigh` throttling. Cloudflared QUIC mencatat banyak no-activity timeout/reconnect.
- `Documents\ig-postbox` + production kini upload satu file/request, timeout 30 menit, batas 95 MiB di client/server, cleanup file gagal, cache JS v7, dan request timeout Node 30 menit; test 18/18, hash lokal=VPS.
- Resource final: Postbox 280M/400M (swap 128M, CPU/IO weight 4000); Telegram bot 192M/288M (swap 64M, weight 500); tunnel HTTP/2 128M/192M (swap 64M, weight 5000).
- Verifikasi: Postbox/media/bot/tunnel active, health 200, restart/OOM/throttle 0; DB `ok` dengan 97 item + 97 media tetap utuh. `brankas` tetap inactive+disabled dan port 3002 tertutup.

### 24 Jul 2026 — wipe payload upload + hentikan Vault
- Snapshot source production tanpa `data/`, backup, `node_modules`, atau credential tersimpan di `Documents\vraxtal-vault-server-snapshots\code-20260724-062947\`; archive + hasil extract terverifikasi 82 file dan hash cocok VPS.
- Isi `data/files`, `data/thumbs`, `data/staging`, serta archive payload backup dihapus; metadata file live + backup DB dibersihkan dan di-`VACUUM`, sementara secrets/auth/source code tidak disentuh.
- Verifikasi akhir: seluruh target + metadata file 0, SQLite `ok`, `brankas` inactive+disabled, port 3002 tertutup, tunnel dan backup timer tetap active; disk VPS 34% terpakai (16 GB free).

### 22 Jul 2026 — koreksi redesign struktural Vault v125
- Feedback user bahwa v124 hanya terasa berubah warna memang valid: shell lama terlalu dominan. v125 mengganti struktur layar dengan app bar, security+storage overview, library heading/count, favorite action, daftar file mobile, fixed bottom nav, dan FAB upload.
- Sidebar lama sekarang drawer lanjutan dan default tertutup melalui preference key v3; seluruh action tetap memakai endpoint/wiring existing, tanpa perubahan crypto/auth/data.
- Audit lokal 23/23 + syntax/smoke/version lulus. Deploy `-SkipNpm` sukses; production v125, hash frontend lokal=VPS, service+tunnel active, NRestarts=0, loopback/publik/assets 200, warning journal 0.
- Laporan lengkap tetap di `deploy/AUDIT-UI-REDESIGN-20260722.md`.

### 22 Jul 2026 — redesign Material 3 Vault v124
- Referensi Compose `Downloads/VAULT_UI_DOCUMENTATION.md` diterjemahkan ke PWA existing: tema Drive blue/Vault emerald, security hero, kartu file + badge AES-256, preview security/catatan, login/TOTP baru, dan panel Server & Enkripsi live.
- PIN default 4 digit, klaim zero-knowledge/LUKS, serta API key palsu sengaja tidak dipakai; auth tetap password + optional TOTP dan tombol Kunci memakai logout resmi.
- Audit lokal sebelum deploy: baseline 21/21, pascapatch 22/22, syntax/DOM/version/smoke HTTP lulus; laporan `deploy/AUDIT-UI-REDESIGN-20260722.md`.
- Deploy `-SkipNpm` sukses; source hash lokal=VPS, `brankas` + tunnel active, NRestarts=0, loopback/publik/assets 200, journal warning kosong.

Training: `CODEX-TRAINED.md` · deep map: `CODEBASE-MAP.md` · skill `~/.codex/skills/vraxtal-vault` · retrain: `.\scripts\train-codex.ps1`

### 21 Jul 2026 (lanjutan) — fix viewer video macet setelah swipe cepat
- Laporan user: play video → swipe ke video berikut tanpa pause → viewer "crash", tidak bisa play lagi sampai refresh.
- Root cause: elemen `<video>` yang sama di-abort (pause + remove src + `load()`) lalu langsung `load()` ulang dalam satu task → pipeline media browser mobile wedged permanen (elemen menolak play sampai elemen diganti = refresh).
- Fix: `openViewer` video kini **mengganti elemen `<video>` dengan clone segar** (`cloneNode(false)` + `replaceChild`) setiap buka; guard/listener dipasang ulang otomatis. Backend sudah bersih (`res.close` destroy decrypt stream). PWA **v119**, test 17/17 (regresi baru A8), deploy OK, loopback/publik 200.

### 21 Jul 2026 — audit/fix full-stack (Cline)
- Audit + fix 13 area (laporan: `deploy/AUDIT-EXEC-20260721.md`). HIGH: async handler auth dibungkus `ah()` + `unhandledRejection` guard (crash loop bcrypt), bulk-ZIP abort kini destroy stream dekripsi (fd/key-lease leak).
- Perf/avail: ffmpeg kill-timeout 120s, error handler guard `headersSent`, `/api/status` 1 query + backup memoized 60s, bulk-zip kena media rate-limit, chunk-cancel ENOENT→409, purge trash per-row, headroom assemble ×2, multi-range→200.
- Frontend/PWA **v118**: loadMore cooldown 15s, error state saat gagal load kind, preload preview dibatalkan saat swipe, request list basi di-AbortController, SW `allSettled` + cache-first aset `?v=`, versi aset index.html/vault.html disamakan (test anti-drift A5).
- Ops: cron backup duplikat dihapus (timer systemd canonical; dulunya double-run tiap 02:00 → "skipped: another run is active"). KEEP_COUNT=1 memang disengaja (disk 25G).
- Test **16/16** (7 regresi baru A1–A7), npm audit 0, deploy `-SkipNpm` OK, loopback/publik 200, NRestarts=0.

### 19 Jul 2026 — audit/fix menyeluruh Codex
- Audit lokal+VPS dieksekusi dan dideploy; laporan: `deploy/AUDIT-EXEC-20260719.md`.
- Runtime Vault Node 24.18.0; cloudflared 2026.7.2; systemd exposure 2.8/3.2; permission source/data/backup diketatkan.
- Auth/session/upload/enkripsi/media race diperbaiki; Multer 2, Archiver 8, better-sqlite3 12; test regresi 6/6 dan npm audit 0.
- Data invariant: DB integrity ok, 825/825 file ada, plaintext 0; 6 orphan encrypted lama tidak dihapus. Backup full baru terverifikasi.

### 19 Jul 2026 — Instagram auto-post (service terpisah)
- Source lokal: `Documents/instagram-auto-post`; production: `/opt/instagram-auto-post`, user `instagram-auto`, tanpa dependency npm; test lokal 13/13.
- Media sementara hanya listen `127.0.0.1:3010`; tunnel rule khusus `/ig-media/<48-hex>.jpg` ditambah sebelum route Vault dan tervalidasi, tanpa mengubah credential tunnel.
- Generator dipindah penuh ke Cloudflare Workers AI Free (`@cf/leonardo/phoenix-1.0`, 1024x1280); tidak ada fallback/panggilan OpenAI.
- Timer 06:00 WIB **enabled/active**; posting uji tanpa caption sukses (`https://www.instagram.com/p/Da-hHlrE57A/`).
- Pasca-deploy: media service, timer, `brankas`, dan `cloudflared-inz` active; Vault loopback 200; source/data/secret Vault tidak disentuh.

## Siapa & apa

- Owner: **fahno** (Windows laptop).
- Produk: **VRAXTAL VAULT** (brankas) — personal encrypted file vault.
- Stack: Node/Express, better-sqlite3, AES-256-GCM at-rest, TOTP, Cloudflare Tunnel.
- Repo lokal: `C:\Users\fahno\Documents\vraxtal-vault`
- Production: Host SSH `vault` → hostname OS `vraxtal.site` → `/opt/brankas` (IP hanya di `~/.ssh/config`)

## Apa yang sudah terjadi (timeline penting)

### Sebelum 13 Jul
- Vault ALL-IN di VPS kecil (~1GB RAM): foto-gallery dimatikan, resource ke brankas.
- Tunnel: `vault.vraxtal.site` → loopback 3002.
- Backup harian cron 02:00.

### 13 Jul — Codex (audit + deploy production)
Codex **sudah** SSH + audit + **deploy kode** ke VPS. Bukan cuma baca-baca.

Bukti di server: `/opt/brankas/deploy/AUDIT-EXEC-20260713.md`

Implementasi (ringkas): TOTP replay fix, upload seal-in-staging, scrypt wrap v2 + auto-upgrade login, media/TOTP rate limit SQLite, rename/pin UI+API, storage analytics, absolute session 8h, backup age warning, ZIP level 1, backup.sh lebih ketat (30 hari, integrity), dll.

Ops OS yang diubah Codex:
- `brankas.service` + drop-in resource ALL-IN
- cloudflared override mem cap
- mask: udisks2, fwupd, fwupd-refresh

**Tidak diubah:** path app, data files user, UFW policy utama, foto-gallery tetap off.

### 13 Jul — Grok (cek apakah Codex ubah struktur)
Grok audit ulang: struktur folder **tidak dirombak**; yang berubah = **konfig service + kode app + backup**. Service sehat, HTTP 200. secrets wrap v2 on login, files skip=802.

### 13 Jul — Lokal (mobile) — RESOLVED merge
Edit laptop sempat mtime lebih baru tapi **fitur ketinggalan** (PWA v28/29, tanpa rename/pin/logout-all). Production canonical (PWA **v43**, CSS vault **?v=44**).

### 13 Jul — Codex (optimasi VPS lanjutan)
- Backup full-copy dibatasi ke 2 backup sukses terbaru, gzip level 1, dan cron memakai nice/ionice; script lokal + production sudah sinkron.
- Unit boot gagal yang tidak dipakai (`snap.lxd.activate`, `snapd.seeded`, `systemd-networkd-wait-online`) dimask; tidak ada reboot saat eksekusi.
- Cache APT dibersihkan 1,2 GB → 48 KB; disk turun 67% → 61% (free 9,1 GB).
- Sesudah perubahan: `brankas` + `cloudflared-inz` active, lokal/publik HTTP 200, restart 0, failed unit 0.

### 13 Jul — Codex (deep codebase study, tanpa deploy)
- Dibuat `CODEBASE-MAP.md` (arsitektur/route/DB/crypto/hash baseline production).
- Temuan: lokal tertinggal (`routes/`/`lib/` hilang). Jangan deploy bulk dari lokal lawas.

### 13 Jul ~21:00 — Grok (merge lokal ← production, **tanpa deploy**)
- Backup lokal: `_merge-backup-20260713-205357/`
- Pull source prod (1× tar, tanpa data/secrets/db) → `_prod-pull-20260713-205357/`
- Disalin ke `app/`: `server.js`, crypto/session/totp/sprint23, **`lib/*`**, **`routes/*`**, **`public/*`** (PWA v43), `package.json` + lock root.
- Hash file kritis lokal **MATCH** snapshot prod.
- **Tidak deploy** ke VPS (prod sudah jadi sumber kebenaran; deploy sekarang = noop/risk overwrite deploy-only files).
- `app/data/` lokal tidak disentuh.

### 14 Jul — Prep migrasi VPS (Biznet Gio)
- User pilih paket di Chrome (Biznet Gio VPS murah ID).
- Snapshot offline di VPS lama: `/root/vault-migrate-20260714_152426.tgz` (~3.3G; secrets+DB+files+tunnel+code).
- Data live: `data` ~3.5G, ~826 file; production tetap **active / HTTP 200**.
- Script baru lokal: `deploy/migrate-vps.ps1`, `deploy/bootstrap-new-vps.sh`, `deploy/MIGRATE-VPS.md`.
- **Butuh dari user:** IP VPS baru + SSH key sudah terpasang → jalankan `.\deploy\migrate-vps.ps1 -NewVpsIp IP -FinalizeSsh`.
- Jangan matikan dihostingin sebelum cutover sukses + soak 3–7 hari.

### 15 Jul — Telegram saham bot (terpisah dari Vault)
- Source lokal: `Documents/telegram-saham-bot`; production: `/opt/telegram-saham-bot`.
- Unit `telegram-saham-bot.service`, user `telegram-saham`, bot `@vrontex_bot`; token hanya di `.env` mode 0600 (tidak dicatat di sini).
- Runtime Node v22 terisolasi di `/opt/node-v22` + `yahoo-finance2` v4; `/usr/bin/node` Vault tidak diubah. Limit bot: MemoryHigh 120M / MemoryMax 160M, Nice 10, OOMScoreAdjust 500.
- Pasca-deploy: bot active, market smoke `BBCA.JK` sukses; `brankas` + `cloudflared-inz` active dan HTTP lokal/publik 200.
- Bot sengaja mode publik; respons utama serta description/short description Telegram memakai branding `by @vraxtal` (link ke profil owner).
- Perintah bot bisa tanpa slash (`harga BBCA`, `analisis BBCA`, `banding ...`, `watch`, `watchlist`, `bantuan`); sintaks `/command` dan ticker polos tetap kompatibel.
- Output analisis menampilkan action teknikal konservatif `BUY`/`HOLD`/`SELL` beserta alasan; sinyal wajib konfirmasi tren SMA, momentum MACD/RSI, dan skor, sementara sinyal campuran atau RSI ekstrem menjadi `HOLD`.
- Integrasi GoAPI dicoba lalu di-rollback penuh atas permintaan user karena hasilnya tetap delayed dan respons tidak memberi jam intraday. Source lokal+production kembali Yahoo-only; seluruh variabel/key GoAPI di `.env` production sudah dihapus, mode `.env` tetap 0600.
- Pasca-rollback: 16/16 test lolos, smoke `BBCA.JK` Yahoo sukses (feed menyatakan delay 10 menit), `telegram-saham-bot` active/restart 0; fitur action BUY/HOLD/SELL dan command tanpa slash tetap ada.
- AI OpenRouter sudah aktif dengan model `google/gemma-4-26b-a4b-it:free`; pakai `ai BBCA` atau `/ai BBCA`. Key hanya tersimpan di `.env` production mode 0600 dan nilainya tidak dicatat di dokumen/repo.
- Insight AI hanya menjelaskan data teknikal Yahoo dan tidak boleh mengubah action rule-based. User mendapat 3 request AI awal/hari; setelah itu kode otorisasi dari `.env` mencabut batas internal secara persisten untuk Telegram user ID tersebut. Cap global 40 sudah dihapus, jadi user terotorisasi berhenti hanya saat limit OpenRouter kena.
- State hitungan/otorisasi disimpan atomic mode 0600 di `data/ai-access.json`; kode tidak masuk source, state, log, atau dokumen. Pasca-deploy: 22/22 test + smoke alur 3→lock→authorize→unlimited lolos, bot active/restart 0; Vault + tunnel active dan HTTP lokal/publik 200.
- Bot kini juga menjadi chatbot umum: kalimat bebas otomatis ke Gemma, sementara ticker polos tetap ke analisis; ticker satu kata yang tidak ditemukan fallback ke chat. Alias `chat`/`tanya`, slash `/chat`, dan reset konteks `reset chat`/`/resetai` aktif.
- Konteks chat hanya di RAM, terpisah per chat+user, maksimal 4 pasang pesan/30 menit dan 500 percakapan. Chat dan insight saham memakai kuota/otorisasi AI yang sama. Pasca-deploy: 27/27 test + live general-chat smoke lolos; bot active/restart 0, Vault+tunnel active, HTTP lokal/publik 200.
- Format respons AI dituning ke teks polos: prompt melarang Markdown/tabel dan output normalizer mengubah bullet `*`/`-` menjadi `•` serta membersihkan bold, heading `#`, backtick, quote, dan spasi berlebih. Berlaku untuk chat umum + insight saham; 27/27 test dan live formatting smoke mencatat 0 marker Markdown. Bot active/restart 0, Vault HTTP lokal/publik 200.
- Natural stock intent diperbaiki setelah screenshot error: `Analisis saham bbca`, `tolong cek harga saham BBRI hari ini`, filler ticker, dan `bandingkan BBCA dengan BBRI` kini diekstrak sebelum validasi. Footer slug model di respons chat/insight dihapus agar lebih natural. 30/30 test + live smoke persis `Analisis saham bbca` → `BBCA.JK` + market data sukses; bot active/restart 0, Vault HTTP lokal/publik 200.
- Sambutan `/start` dipisahkan dari `HELP_TEXT`: welcome baru ringkas tanpa contoh format, hanya menjelaskan kemampuan bot dan mengarahkan ke menu; `/help`/menu tetap menyimpan panduan lengkap. Smoke production memastikan welcome tanpa `<code>`, bot active/restart 0, Vault HTTP lokal/publik 200.
- Proteksi kode otorisasi: setelah kuota AI awal habis, dua kode salah mendapat sisa percobaan dan kesalahan ketiga mengunci seluruh respons bot untuk Telegram user ID itu selama 10 menit. Lock, percobaan gagal, serta waktu kedaluwarsa persisten di `data/ai-access.json`, tetap berlaku setelah restart, lalu dibersihkan otomatis. Pasca-deploy: 32/32 test lokal + 5/5 smoke staging VPS lolos; bot active/restart 0, Vault+tunnel active, HTTP lokal/publik 200; `.env` tidak diubah dan tetap 0600.

### 16 Jul — Model picker Telegram
- Picker preset lama (Ngobrol harian/Mikir/Ngebut/dll.) diganti satu picker model asli per keluarga, terfilter sesuai plan API key.
- Picker menandai `Auto` atau model manual aktif dengan centang; katalog owner duplikat dihapus.
- Deploy hanya `src/{bot,keyboards,models}.js`; 36/36 test + syntax check lolos. Bot, Vault, dan tunnel active; HTTP Vault lokal/publik 200.

### 15 Jul — Redesign sidebar Vault
- Sidebar `public/vault.html` + `css/style.css` dirapikan: ikon konsisten, tombol action/security proporsional, lebar desktop 272px, dan layout tetap penuh `100dvh` tanpa scroll internal.
- Breakpoint tinggi pendek tetap dipertahankan; pada layar ≤560px label section dan ikon sekunder dipadatkan agar semua kontrol tetap muat.
- Follow-up proporsi: judul sidebar 15px, Actions dipadatkan, dan kartu Storage diperbesar; PWA/cache Vault kini **v96**. Deploy code-only `-SkipNpm` sukses; `brankas` + `cloudflared-inz` active dan HTTP loopback/publik 200.

### 15 Jul — Performa scroll mobile
- Scroll/idle dan infinite-load di `vault.js` ditrottle; pengukuran tinggi dokumen tidak lagi dilakukan pada setiap event mentah, dan tombol Top kini menggulir window yang benar.
- Perangkat touch mematikan blur sticky + shimmer berat; kartu off-screen memakai `content-visibility` progresif agar paint/layout lebih ringan.
- PWA/cache naik **v97**. Deploy code-only sukses; health awal sempat race saat restart, lalu terverifikasi `brankas` + tunnel active dan HTTP loopback/publik 200.

### 19 Jul — Instagram auto-post per jam
- App terpisah ada di lokal `Documents\instagram-auto-post` dan production `/opt/instagram-auto-post`; tidak memakai atau mengubah data Vault.
- Generator pindah ke Cloudflare `@cf/black-forest-labs/flux-2-klein-4b` agar 24 gambar 1024x1280/hari tetap di bawah alokasi gratis 10.000 neurons.
- Timer sekarang memakai jam kalender dan posting tepat tiap menit `00` WIB; posting pertama sukses 19 Jul 21:04 WIB tanpa caption.
- Production: timer/media/Vault/tunnel active, media + Vault HTTP 200; 13/13 test lokal lolos.

### 20 Jul — Vault↔IG bridge dihapus
- Bridge vault `kind=ig` / antrian shared (`ig-queue`, export decrypt, bulk Antri IG) **dihapus** dari VRAXTAL VAULT.
- Posting Instagram pakai app terpisah (postbox / instagram-auto-post), bukan lewat vault.

## Preferensi user

- Bahasa Indo santai.
- Suka agent yang **langsung kerja**, bukan kaku minta permission terus.
- Full host access sudah di `~/.codex/config.toml` (`danger-full-access`).
- Jangan spam SSH; batch commands; PowerShell = pakai pipe script, bukan bash heredoc.
- Jangan sentuh secrets/DB/files tanpa perintah eksplisit.
- Laporan akhir: apa diubah + status brankas + URL.

## Saat user bilang singkat

| Ucapan user | Arti kerja |
|-------------|------------|
| cek vault / status | health service + HTTP + journal singkat |
| deploy | `deploy-code.ps1` dari repo lokal |
| audit | cek VPS + laporkan; **ubah** hanya jika diminta fix |
| optimasi HP / mobile | edit `app/public/*`, test, deploy |
| jangan rusak data | skip secrets/db/files; deploy code only |

## Perintah siap pakai

```powershell
ssh vault "systemctl is-active brankas cloudflared-inz; curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3002/"
cd C:\Users\fahno\Documents\vraxtal-vault; .\deploy\deploy-code.ps1
```

## File terkait

- Global ops: `C:\Users\fahno\.codex\AGENTS.md`
- Deep code map: `CODEBASE-MAP.md`
- Quickstart: `CODEX-QUICKSTART.md`
- Audit log server: `/opt/brankas/deploy/AUDIT-EXEC-20260713.md`
