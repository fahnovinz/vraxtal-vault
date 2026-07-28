# Standar kualitas kode — VRAXTAL VAULT

Codex: ikuti ini **ketat**. User membandingkan output coding dengan Grok; gap biasanya karena terburu / tidak baca konteks / refactor berlebih.

## Prinsip

1. **Baca dulu, baru tulis** — file target + pemanggil/terpanggil.
2. **Diff sekecil mungkin** — hanya yang diminta.
3. **Ikuti pola repo** — jangan impor gaya framework lain.
4. **Self-review** sebelum “selesai”.
5. **Execute** — jangan menumpuk opsi tanpa memilih.

## Stack & lokasi

| Area | Path lokal | Catatan |
|------|------------|---------|
| Server entry | `app/server.js` | Produksi = root `/opt/brankas/server.js` |
| Crypto / keys | `file-crypto.js`, `key-wrap.js`, `totp.js` | Hati-hati; jangan “improve” crypto spekulatif |
| Session | `sqlite-session-store.js` | |
| Fitur besar | `sprint23.js`, `routes/`, `lib/` | Cek dulu apakah logic sudah ada di sini |
| UI vault | `app/public/js/vault.js`, `css/style.css`, `vault.html` | Mobile penting |
| Login | `public/js/login.js`, `css/login.css`, `index.html` | |
| SW | `public/sw.js` | Naikkan cache version jika asset kritis berubah |

## Pola yang dihormati

- Express + session + (mungkin) TOTP gate — **jangan bypass**.
- File at-rest encrypted — upload/download lewat helper existing, bukan `fs` mentah ke `data/files` tanpa seal.
- JSON error konsisten dengan endpoint tetangga.
- UI vanilla JS (bukan React/Vue) kecuali user minta migrasi.
- CSS: extend class yang ada; hindari `!important` spamming; cek viewport HP.

## Checklist sebelum commit/deploy mental

- [ ] Tidak menyentuh `secrets.json` / DB schema merusak tanpa migrasi
- [ ] Auth pada route baru (sama ketatnya dengan route sejenis)
- [ ] Tidak ada secret di log / response
- [ ] UI tidak rusak di layar sempit (kalau sentuh frontend)
- [ ] Tidak menambah `package.json` dependency tanpa perlu
- [ ] Tidak format/reindent 500 baris tak terkait
- [ ] Ada cara verifikasi (curl endpoint / klik UI / ssh health)

## Kalau tugas ambigu

Pilih interpretasi **paling aman untuk data production** + paling kecil diff-nya, kerjakan, sebut asumsi 1 kalimat di laporan.

## Prompt coding bagus (user → Codex)

```
Baca CODE-QUALITY.md + file terkait dulu.
Tugas: [spesifik].
Constraints: diff minimal, jangan refactor lain, jangan dependency baru.
Selesai: self-review + ringkas diff + cara test.
```

## Prompt coding jelek (hindari)

```
perbaiki vault dong biar bagus
```
→ terlalu luas; Codex akan melebarkan scope dan kelihatan “jelek/berantakan”.
