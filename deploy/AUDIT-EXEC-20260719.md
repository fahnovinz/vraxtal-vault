# Audit eksekusi VRAXTAL VAULT — 19 Juli 2026

Audit mencakup source lokal, dependency, auth/session, upload/enkripsi/media,
backup/deploy, permission Linux, systemd, runtime, paket OS, tunnel, dan invariant
data produksi. Isi secret, nama file user, credential tunnel, dan private key tidak
disalin ke laporan.

## Hasil akhir

- Lokal dan `/opt/brankas` diselaraskan lewat deploy code-only. Arsip deploy
  menolak `data/`, `node_modules/`, path absolut, dan path traversal.
- Runtime Vault pindah dari Node 20 EOL ke Node 24.18.0 LTS terisolasi di
  `/opt/node-v24`; checksum distribusi diverifikasi sebelum instalasi.
- `cloudflared` naik 2026.6.1 → 2026.7.2 dengan SHA-256 asset resmi yang dipatok.
  Precheck DNS, UDP/QUIC, TCP/HTTP2, dan Cloudflare API lulus.
- Kernel Ubuntu dipasang 5.15.0-186 menggantikan 5.15.0-185 dan diaktifkan lewat
  reboot terkontrol pada akhir audit.
- `npm audit --omit=dev`: 0 vulnerability. Dependency WebAuthn/QR mati dihapus;
  Multer 2.2.0, Archiver 8.0.0, dan better-sqlite3 12.11.1 dipasang.

## Bug/celah yang diperbaiki

### Auth dan session

- `/api/auth/verify` kini melewati guard auth + absolute-session yang sama.
- Logout menghancurkan session dahulu, baru menghitung session aktif dan mengunci
  data key; race “0 session tetapi key masih di RAM” ditutup.
- Login dan ganti-password fail-closed bila session regeneration/store gagal;
  session ID lama tidak dipakai. Logout terautentikasi selalu wajib CSRF.
- Reauth, ganti password, dan disable MFA mendapat rate-limit password/TOTP.
- Bucket global login/TOTP menahan spoofed per-IP dari proses lokal. Alamat
  Cloudflare divalidasi parser IP Node, bukan regex longgar.
- Password request dibatasi 200 karakter. Prompt TOTP kosong setelah password
  benar tidak lagi dihitung sebagai password failure.

### Secret dan enkripsi file

- Penulisan `secrets.json` atomic: temporary unik `0600`, file fsync, rename,
  lalu directory fsync. JSON rusak menggagalkan startup secara jelas.
- Boot tidak lagi menulis/menghapus field passkey/recovery otomatis; perubahan
  secret hanya dari aksi settings terautentikasi.
- Header file terenkripsi memvalidasi ukuran aman dan panjang fisik eksak.
- Seal menangani short read/write, fsync sebelum publish, dan menolak commit
  upload yang belum terenkripsi bila logout beradu dengan upload.
- Decrypt memvalidasi ciphertext/tag pendek, membuka file sekali per stream,
  dan plaintext temp selalu `0600`; hash async memakai stream yang sama.
- Thumbnail/preview/video tidak dapat memublikasikan plaintext ketika key hilang;
  temp `.sealed` dibersihkan bila render/rename gagal. stderr ffmpeg dibatasi.

### Upload, route, dan browser

- Temporary chunk/metadata memakai nama acak + atomic rename sehingga upload
  paralel/retry tidak saling menimpa.
- Cancel upload dipersist `cancelled` dan diperiksa lagi setelah write/di dalam
  lock; request in-flight tidak dapat menghidupkan staging kembali.
- Extension internal dibatasi alfanumerik 10 karakter; rename kosong ditolak;
  pencarian dibatasi 256 karakter; thumbnail tidak melayani row trash.
- `/vault` dan `/vault.html` dijaga auth sebelum static middleware. `/api/ping`
  tidak lagi membocorkan locked/unlocked atau uptime.
- Error 5xx tidak mengirim pesan internal mentah. ZIP ticket dibatasi 256 entry.

### Operasional, backup, dan performa

- Source production: root:brankas (`0750` directory, `0640` file). `data/` tetap
  brankas-only (`0700`/`0600`); backup root:brankas (`0750`/`0640`). Deploy
  berikutnya mempertahankan invariant ini.
- Backup memakai `flock`, `umask`, SQLite online backup, artifact wajib, checksum
  generate+verify, tar listing, manifest sukses, permission ketat, dan preflight
  kapasitas satu full archive + reserve 512 MiB.
- Backup `20260718_234509` lulus `integrity_check=ok`, checksum, dan tar listing.
  Backup sukses lama dipangkas setelah verifikasi sesuai `KEEP_COUNT=1`.
- Tuning 1 vCPU/1 GB: heap 640 MiB, UV workers 4, media/post-upload 1, chunk 6 MiB,
  MemoryHigh 720 MiB, MemoryMax 880 MiB.
- Hardening systemd: no-new-privileges, empty capabilities, private device/tmp,
  protect kernel/clock/home/system/proc, namespace/address-family restriction,
  UMask, serta limit task/fd/process. Exposure turun dari 8.3 → 2.8 (Vault) dan
  9.6 → 3.2 (tunnel).
- Post-reboot `logrotate.service` sempat gagal karena hook rotasi fail2ban berjalan
  sebelum socket fail2ban siap. Drop-in ordering `After=fail2ban.service` dipasang;
  rerun logrotate selesai `status=0/SUCCESS` dan failed unit kembali 0.

## Verifikasi data produksi

- SQLite `quick_check=ok`, `integrity_check=ok`.
- 825 row DB; 825 file referensi ada; missing 0; nama path invalid 0.
- Plaintext vault file 0; header/ukuran fisik/logis invalid 0.
- Thumbnail 920; plaintext thumbnail 0.
- Ada 6 file encrypted orphan lama (35,858,615 byte), tidak direferensikan DB.
  File sengaja tidak dipindah/dihapus karena aturan perlindungan data user.

## Test dan health

- Semua JavaScript lolos `node --check`.
- Test regresi 6/6: crypto round-trip/range/tamper/truncate, key-wrap wrong password,
  TOTP replay, path/token sanitization, passkey cleanup, HTTP Range parser.
- PowerShell deploy/migration yang disentuh lolos parser; shell deploy production
  lolos `bash -n`.
- Public guard: `/vault.html` redirect login, API auth/file 401,
  `/data/secrets.json` 404, `/api/ping` hanya `{ok,service}`.
- Target akhir: `brankas` active, `cloudflared-inz` active, restart count 0,
  loopback HTTP 200, public HTTPS 200.

## Sengaja tidak diubah

- Enam orphan encrypted tidak dihapus tanpa keputusan owner.
- `/proxy.pac` tetap public karena dipakai perangkat tanpa session; alamat proxy
  PJS di dalam PAC tetap informasi publik.
- Foto gallery tetap disabled/masked dan tidak dinyalakan.
- UFW, fail2ban, credential Cloudflare, private key, DB/file user, dan isi secrets
  tidak diubah oleh audit.
