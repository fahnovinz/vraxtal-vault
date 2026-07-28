# Audit lokal redesign UI — 2026-07-22

## Scope

- Referensi: `Downloads/VAULT_UI_DOCUMENTATION.md` (Jetpack Compose).
- Implementasi target: PWA vanilla existing; backend crypto/auth tidak diganti.
- UI diterjemahkan ke Material 3 dark: biru Drive, emerald Vault, kartu membulat, security banner, storage meter, preview detail, dan dialog responsif.

## Keputusan keamanan

- PIN default 4 digit tidak diimplementasikan; login tetap password master + optional TOTP.
- Tidak menampilkan klaim `zero-knowledge` atau `LUKS` karena tidak sesuai runtime aktual.
- Status yang ditampilkan: AES-256-GCM at rest, password-wrapped data key, backup, disk, dan loopback service berdasarkan API nyata.
- Panel server read-only; tidak menerima/menyimpan API key atau credential di browser.
- Tombol **Kunci** memakai endpoint logout resmi dan mengakhiri sesi aktif.

## Fitur yang dipetakan

- Storage card -> `/api/storage` real-time + panel Server & Enkripsi.
- Encryption badge -> kartu file dan preview, sesuai file encryption existing.
- File preview -> viewer foto/video/PDF existing + detail keamanan dan copy catatan.
- Favorites -> fitur pin existing, tetap kompatibel.
- VPS toolkit -> command health/deploy aktual untuk stack Node/systemd, bukan Docker/FastAPI generik.
- Security keypad -> TOTP 6 digit existing tetap dipakai dan mendapat visual Material, tanpa menambah PIN lemah.

## Verifikasi lokal sebelum deploy

- Baseline: 21/21 test lulus sebelum perubahan.
- Pascapatch: 22/22 test lulus, termasuk regresi UI1 baru.
- `node --check`: `vault.js`, `login.js`, `sw.js` lulus.
- HTML: 199 ID unik di `vault.html`, 29 ID unik di `index.html`.
- PWA asset version konsisten di v124; dua CSS baru ikut precache.
- Smoke lokal: `/`, `/api/ping`, CSS Material, dan `vault.js` HTTP 200; `/vault` tanpa sesi tetap 302.
- Tidak ada string UI `zero-knowledge`, `LUKS`, PIN default, atau API key palsu.

## Hasil deploy

- Deploy code-only `deploy-code.ps1 -SkipNpm` berhasil; PWA aktif di v124.
- Hash source frontend lokal sama dengan `/opt/brankas/public/*` setelah extract.
- `brankas` dan `cloudflared-inz` active; `NRestarts=0`; loopback dan public root HTTP 200.
- Asset `material.css?v=124` public HTTP 200; journal warning pascarestart kosong.
- Seal check pascarestart: file `skip=861`, thumb `skip=972`, error `0`; data production tidak disentuh.

## Koreksi v125 — redesign struktural

Keluhan setelah v124 valid: implementasi awal terlalu mempertahankan DOM/layout lama sehingga hasil utamanya terasa seperti recolor. v125 mengganti struktur layar Vault, bukan backend atau format data.

- Header menjadi app bar Vault ringkas dengan identitas keamanan dan aksi Kunci.
- Ringkasan utama kini memakai grid security banner + storage card yang diisi data `/api/status` dan `/api/storage` nyata.
- Library memiliki judul/count dinamis, tombol favorit langsung di kartu, serta state Semua/Favorit yang tersinkron.
- Mobile memakai daftar file horizontal, bottom navigation tetap, dan FAB upload sentral; sidebar lama menjadi drawer lanjutan dan default tertutup melalui preference key baru.
- Route upload, pin/favorit, filter, viewer, logout, server center, dan status tetap memakai wiring/backend existing.
- Asset PWA dinaikkan seragam ke v125 agar shell lama tidak tertahan cache.

### Audit lokal v125 sebelum deploy

- `npm test`: 23/23 lulus, termasuk regresi UI2 yang memeriksa perubahan struktur, storage live, favorit, mobile list, bottom nav, dan FAB.
- `node --check`: `vault.js`, `sw.js`, dan `server.js` lulus.
- `vault.html`: 208 ID unik; brace CSS seimbang 254/254; asset HTML/SW konsisten v125.
- Smoke lokal: root, `/api/ping`, `material.css?v=125`, dan `vault.js?v=125` HTTP 200; shell authenticated tanpa sesi tetap 302 sesuai auth.
- Predeploy production tetap sehat di v124: `brankas`/tunnel active, loopback 200, `NRestarts=0`, dan hash source sesuai baseline v124.
- Tidak ada perubahan pada crypto, auth policy, secrets, DB, file user, atau credential tunnel.

### Hasil deploy v125

- Deploy code-only `deploy-code.ps1 -SkipNpm` berhasil; seal migration hanya skip file terenkripsi (`files=861`, `thumbs=974`, error=0).
- `brankas` dan `cloudflared-inz` active; loopback 200; `NRestarts=0`; journal warning pascarestart 0.
- Production `APP_VERSION=125`; SHA-256 `index.html`, `vault.html`, `material.css`, `vault.js`, dan `sw.js` sama persis dengan lokal.
- Public root, `material.css?v=125`, `vault.js?v=125`, dan `/api/ping` seluruhnya HTTP 200.
