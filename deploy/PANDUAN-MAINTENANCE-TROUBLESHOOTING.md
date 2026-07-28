# Panduan Maintenance & Troubleshooting (Lengkap)
## VRAXTAL VAULT Ã‚Â· VPS Ã‚Â· Cloudflare Ã‚Â· Tunnel

> **PDF INDUK (utama â€” pakai ini):**  
> `VRAXTAL-VAULT-PANDUAN-INDUK.pdf`  
> - Laptop: `C:\Users\fahno\brankas\deploy\` dan `Documents\`  
> - VPS: `/opt/brankas/deploy/VRAXTAL-VAULT-PANDUAN-INDUK.pdf`  
>  
> File Markdown ini = **sumber teks / cadangan**. Isi digabung ke PDF induk sebagai **BAB 0â€“11**.

Dokumen ini dibuat supaya **kamu bisa mandiri** tanpa AI.  
Baca **BAB 0 / Bagian 0** dulu. Saat ada masalah, ikuti **BAB 3** (alur diagnosis) â€” jangan loncat acak.

| | |
|--|--|
| **PDF Induk** | `VRAXTAL-VAULT-PANDUAN-INDUK.pdf` |
| **Markdown** | `C:\Users\fahno\brankas\deploy\PANDUAN-MAINTENANCE-TROUBLESHOOTING.md` |
| **VPS** | `/opt/brankas/deploy/` |
| **Update** | Juli 2026 |

---

# CARA PAKAI DOKUMEN INI

1. **Rutin (sehat):** Bagian 1 + Bagian 3  
2. **Rusak / error:** Bagian 2 (pilih gejala) Ã¢â€ â€™ Kit di Bagian 9  
3. **Ganti password / 2FA:** Bagian 6â€“7  
4. **Backup / restore:** Bagian 3 & 3B  
5. **Cloudflare / domain:** Bagian 4  
6. **Yang dilarang:** Bagian 11  

**Aturan emas:**  
- Satu langkah gagal Ã¢â€ â€™ **stop**, baca ulang, jangan loncat.  
- Setelah `restart brankas` atau **reboot VPS** Ã¢â€ â€™ **login ulang** di browser.  
- File `secrets.json` = **nyawa vault**. Jangan dihapus tanpa backup.

---

# BAGIAN 0 â€” Peta sistem (wajib paham)

## 0.1 Apa yang jalan di VPS

| Nama service | Fungsi | Port di dalam VPS | Domain di internet |
|--------------|--------|-------------------|--------------------|
| **brankas** | VRAXTAL VAULT (file pribadi) | `127.0.0.1:3002` | `https://vault.vraxtal.site` |
| **foto-gallery** | Galeri foto | `127.0.0.1:3001` | `https://gallery.vraxtal.site` |
| **cloudflared-inz** | Cloudflare Tunnel (jembatan) | â€” | menghubungkan domain di atas |
| **inz-chatbot** | **SUDAH DIHAPUS** dari VPS | â€” | archive di laptop |

> Port `127.0.0.1` = **hanya bisa diakses dari dalam VPS**, tidak langsung ke internet.  
> Itu disengaja (lebih aman). Publik masuk lewat **tunnel Cloudflare**.

## 0.2 Alur akses vault (ingat ini)

```
HP / Laptop (browser)
        Ã¢â€â€š
        Ã¢â€â€š  HTTPS (internet)
        Ã¢â€“Â¼
   Cloudflare (edge)
        Ã¢â€â€š
        Ã¢â€â€š  Tunnel terenkripsi
        Ã¢â€“Â¼
   cloudflared di VPS   Ã¢â€ Â service: cloudflared-inz
        Ã¢â€â€š
        Ã¢â€â€š  HTTP ke localhost
        Ã¢â€“Â¼
   node server.js       Ã¢â€ Â service: brankas, port 3002
        Ã¢â€â€š
        Ã¢â€“Â¼
   File terenkripsi di /opt/brankas/data/files
```

### Arti praktisnya

| Yang mati | Gejala di browser |
|-----------|-------------------|
| VPS mati / SSH gagal | Timeout total, tidak bisa SSH |
| **cloudflared** mati | 502 / 530 / Error 1033 / "host error" |
| **brankas** mati | Tunnel OK, tapi vault error / blank / 502 |
| Password / 2FA salah | Halaman login muncul, gagal masuk |
| Restart brankas barusan | Login OK tapi file "aneh" Ã¢â€ â€™ **login ulang** |

## 0.3 Folder penting di VPS

| Path | Apa isinya | Tingkat kritis |
|------|------------|----------------|
| `/opt/brankas/` | Kode vault | Tinggi |
| `/opt/brankas/data/secrets.json` | Password hash + **kunci enkripsi file (terbungkus)** | **PALING KRITIS** |
| `/opt/brankas/data/brankas.db` | Database (daftar file, trash, session) | **Kritis** |
| `/opt/brankas/data/files/` | File asli (terenkripsi, header `VXT1`) | **Kritis** |
| `/opt/brankas/data/thumbs/` | Thumbnail | Bisa digenerate ulang |
| `/opt/brankas/backups/` | Backup harian otomatis | Penting |
| `/etc/cloudflared/config.yml` | Routing domain Ã¢â€ â€™ port | Tinggi |
| `/etc/cloudflared/*.json` | Kredensial tunnel | **Kritis (tunnel)** |
| `/etc/systemd/system/brankas.service` | Definisi service vault | Sedang |

## 0.4 Di laptop kamu

| Path | Isi |
|------|-----|
| `C:\Users\fahno\brankas\` | Source vault |
| `C:\Users\fahno\brankas\deploy\` | Script deploy + **panduan ini** |
| `C:\Users\fahno\INZ Chatbot ARCHIVE\` | Backup penuh chatbot (bisa di-redeploy) |
| `C:\Users\fahno\.ssh\` | Kunci SSH ke VPS |

## 0.5 Masuk ke VPS (dari Windows)

1. Buka **PowerShell** di laptop.  
2. Ketik (ganti IP jika provider mengubah):

```powershell
ssh vault
```

3. Kalau pertama kali, tanya `yes/no` Ã¢â€ â€™ ketik `yes`.  
4. Masuk password root (atau pakai SSH key jika sudah diset).  

**Berhasil** = kamu melihat prompt mirip:

```text
root@nama-vps:~#
```

**Gagal SSH?** Ã¢â€ â€™ lihat Bagian 2, Gejala F.

---

# BAGIAN 1 â€” Cek kesehatan harian (5 menit)

Lakukan **1â€“2Ãƒâ€” seminggu** (atau setiap kali ragu).

## Langkah 1 â€” Masuk VPS

```powershell
ssh vault
```

## Langkah 2 â€” Cek 3 service hidup

```bash
systemctl is-active brankas cloudflared-inz foto-gallery
```

**Hasil sehat:**

```text
active
active
active
```

Kalau ada `inactive` / `failed` Ã¢â€ â€™ catat yang mana, lanjut Bagian 2.

## Langkah 3 â€” RAM & beban

```bash
free -h
uptime
```

**Sehat kira-kira:**  
- Available RAM **> 150â€“200 MB**  
- Load average di 1 CPU: ideal **di bawah 1.5** (boleh naik sebentar saat upload)

## Langkah 4 â€” Disk

```bash
df -h /
```

Kolom **Use%** ideal **di bawah 85%**.  
Kalau 90%+ Ã¢â€ â€™ bersihkan (Bagian 8).

## Langkah 5 â€” Vault merespons di dalam VPS

```bash
curl -sS http://127.0.0.1:3002/api/ping
```

**Sehat** (mirip):

```json
{"ok":true,"service":"brankas", ...}
```

Kalau error `Connection refused` Ã¢â€ â€™ brankas mati.

## Langkah 6 â€” Log error terbaru

```bash
journalctl -u brankas -n 50 --no-pager
```

Cari kata: `Error`, `FATAL`, `ENOMEM`, `EACCES`.  
Tidak ada error parah = bagus.

## Langkah 7 (opsional) â€” Script cek otomatis

```bash
bash /opt/brankas/deploy/check-vps.sh
```

Semua baris **`[OK]`** = sistem sehat.

### Tabel "sehat" ringkas

| Cek | Harus |
|-----|--------|
| `brankas` | `active` |
| `cloudflared-inz` | `active` |
| `curl .../api/ping` | JSON `ok: true` |
| Disk | < ~85% |
| RAM available | ideal > 200 MB |
| Browser vault | login + file terbuka |

---

# BAGIAN 2 â€” Troubleshooting (pilih gejala)

## Alur keputusan cepat

```
Vault tidak buka?
Ã¢â€â€š
Ã¢â€Å“Ã¢â€â‚¬ SSH ke VPS gagal?
Ã¢â€â€š     Ã¢â€ â€™ Panel provider / IP berubah / jaringan (Gejala F)
Ã¢â€â€š
Ã¢â€Å“Ã¢â€â‚¬ SSH OK
Ã¢â€â€š   Ã¢â€Å“Ã¢â€â‚¬ cloudflared mati? Ã¢â€ â€™ restart tunnel (Gejala A)
Ã¢â€â€š   Ã¢â€Å“Ã¢â€â‚¬ brankas mati? Ã¢â€ â€™ restart vault (Gejala A + Bagian 3)
Ã¢â€â€š   Ã¢â€Å“Ã¢â€â‚¬ curl localhost:3002 gagal? Ã¢â€ â€™ log brankas
Ã¢â€â€š   Ã¢â€â€Ã¢â€â‚¬ curl OK, domain error? Ã¢â€ â€™ config.yml / DNS Cloudflare
Ã¢â€â€š
Ã¢â€â€Ã¢â€â‚¬ Halaman login muncul
      Ã¢â€Å“Ã¢â€â‚¬ Password/2FA salah? Ã¢â€ â€™ Gejala B
      Ã¢â€Å“Ã¢â€â‚¬ Login OK, file error? Ã¢â€ â€™ Gejala C
      Ã¢â€â€Ã¢â€â‚¬ Upload macet? Ã¢â€ â€™ Gejala D
```

---

## Gejala A â€” Browser: timeout / 502 / 530 / Error 1033 / "host error"

Artinya: masalah di **jaringan, VPS, tunnel, atau app**, **bukan** password.

### Langkah A1 â€” Cek VPS hidup

Di PowerShell laptop:

```powershell
ssh vault
```

| Hasil | Artinya | Lanjut |
|-------|---------|--------|
| Masuk | VPS hidup | A2 |
| Timeout / no route | VPS mati / IP salah / firewall | Panel provider |
| Permission denied | Password/key salah | Reset key di provider |

### Langkah A2 â€” Cek tunnel

```bash
systemctl status cloudflared-inz --no-pager
```

Cari baris: **`Active: active (running)`**.

Kalau **tidak active**:

```bash
systemctl restart cloudflared-inz
sleep 2
systemctl status cloudflared-inz --no-pager
journalctl -u cloudflared-inz -n 40 --no-pager
```

Log sehat biasanya ada koneksi ke Cloudflare, tidak spam error terus.

### Langkah A3 â€” Cek vault di dalam VPS (tanpa internet)

```bash
systemctl status brankas --no-pager
curl -sS http://127.0.0.1:3002/api/ping
```

| Ping lokal | Tunnel | Kesimpulan |
|------------|--------|------------|
| OK | Mati | Perbaiki **tunnel** saja |
| Gagal | Hidup | Perbaiki **brankas** |
| Gagal | Mati | Perbaiki **keduanya** (Kit B) |
| OK | Hidup | Cek **DNS / config.yml** (A4â€“A5) |

### Langkah A4 â€” Cek config tunnel

```bash
cat /etc/cloudflared/config.yml
```

**Harus mirip ini** (setelah chatbot dihapus):

```yaml
tunnel: YOUR-TUNNEL-UUID
credentials-file: /etc/cloudflared/YOUR-TUNNEL-UUID.json

ingress:
  - hostname: vault.vraxtal.site
    service: http://127.0.0.1:3002
  - hostname: gallery.vraxtal.site
    service: http://127.0.0.1:3001
  - service: http_status:404
```

**Wajib:**

1. `vault.vraxtal.site` Ã¢â€ â€™ port **3002**  
2. `gallery.vraxtal.site` Ã¢â€ â€™ port **3001**  
3. Baris **terakhir** = catch-all `http_status:404`  
4. File credentials JSON **ada** di path yang disebut  

Kalau kamu ubah file:

```bash
systemctl restart cloudflared-inz
systemctl status cloudflared-inz --no-pager
```

### Langkah A5 â€” Cloudflare Dashboard (kalau masih error)

1. Login [https://dash.cloudflare.com](https://dash.cloudflare.com)  
2. **Zero Trust** Ã¢â€ â€™ **Networks** Ã¢â€ â€™ **Tunnels**  
3. Tunnel harus status **Healthy** (hijau)  
4. Buka tab **Public Hostname** â€” harus ada `vault.vraxtal.site` & `gallery.vraxtal.site`  
5. Di **DNS** domain `vraxtal.site`:  
   - `vault` dan `gallery` biasanya **CNAME** ke `....cfargotunnel.com`  
   - **Proxy status: Proxied** (awan oranye)  
   - Bukan A-record ke IP VPS yang salah  

### Langkah A6 â€” Restart stack penuh (aman)

```bash
systemctl restart brankas
systemctl restart cloudflared-inz
systemctl is-active brankas cloudflared-inz
curl -sS http://127.0.0.1:3002/api/ping; echo
```

Lalu di browser: buka `https://vault.vraxtal.site` Ã¢â€ â€™ **login ulang**.

---

## Gejala B â€” Login muncul, "WRONG CREDENTIALS" / gagal login

### Langkah B1 â€” Dasar

1. Cek Caps Lock / layout keyboard.  
2. Pastikan password benar (password manager).  
3. Kalau **2FA aktif**: setelah password, isi popup **VRAXTAL AUTHORIZATION** dengan 6 digit (**VRAXTAL CODE**).  
4. Waktu HP harus akurat (TOTP sensitif Ã‚Â±30 detik) Ã¢â€ â€™ set jam otomatis.

### Langkah B2 â€” Rate limit / terkunci sementara

```bash
journalctl -u brankas --since "1 hour ago" --no-pager | grep -i login
```

Tunggu **~15 menit**, atau bersihkan rate limit (hati-hati, hanya di server kamu):

```bash
cd /opt/brankas
sudo -u brankas node -e "
const Database=require('better-sqlite3');
const db=new Database('data/brankas.db');
db.prepare(\"DELETE FROM rate_limits WHERE key LIKE 'login:%'\").run();
console.log('rate limits cleared');
"
```

Coba login lagi.

### Langkah B3 â€” 2FA authenticator hilang

Lihat **Bagian 7** (darurat nonaktifkan 2FA lewat root).

### Langkah B4 â€” Lupa password total

Lihat **Bagian 6**.  
Ingat: tanpa password lama **dan** tanpa backup `secrets.json` yang cocok, file terenkripsi **tidak bisa dibuka**.

---

## Gejala C â€” Login berhasil, vault kosong / file error / "terkunci"

### Penyebab paling umum

Service di-restart / VPS di-reboot Ã¢â€ â€™ **kunci enkripsi hilang dari RAM**.  
File **tidak hilang**. Cookie session lama bisa "aneh".

### Solusi 95% kasus

1. Di browser: **Logout** (jika ada).  
2. Hard refresh: `Ctrl+Shift+R` (Windows) / clear site data untuk vault.  
3. Buka lagi `https://vault.vraxtal.site`  
4. **Login ulang** (password + 2FA jika aktif).  

### Kalau masih error setelah login baru

```bash
systemctl status brankas --no-pager
journalctl -u brankas -n 80 --no-pager
ls -la /opt/brankas/data/secrets.json
```

Cek secrets punya kunci terbungkus:

```bash
cd /opt/brankas
sudo -u brankas node -e "
const s=require('./data/secrets.json');
console.log('wrapped', !!s.dataKeyWrapped, 'plainDataKey', !!s.dataKey);
"
```

**Sehat:** `wrapped true`, `plainDataKey false`.

Cek sample file benar-benar terenkripsi:

```bash
python3 - <<'PY'
import os
d='/opt/brankas/data/files'
for n in sorted(os.listdir(d))[:5]:
  p=os.path.join(d,n)
  if os.path.isfile(p):
    print(n, open(p,'rb').read(4))
PY
```

| Hasil 4 byte | Arti |
|--------------|------|
| `b'VXT1'` | Normal (terenkripsi) |
| Bukan VXT1 | File lama / rusak / bukan format vault |

**Tidak ada `dataKeyWrapped`** Ã¢â€ â€™ **kritis**: restore `secrets.json` dari backup yang cocok dengan era file itu.

---

## Gejala D â€” Upload macet / HP ngehang / progress stuck

VPS ~**1 GB RAM / 1 CPU**. Upload banyak foto berat = normal agak lambat.

### Langkah D1 â€” Jangan multi-tab

Tutup tab vault lain. Satu tab upload saja.

### Langkah D2 â€” Cek resource saat upload

```bash
free -h
top -b -n 1 | head -20
df -h /
```

Disk penuh = upload pasti gagal.

### Langkah D3 â€” Lihat log live

```bash
journalctl -u brankas -f
```

Upload lagi di HP, lihat error muncul.  
Stop log: `Ctrl+C`.

### Langkah D4 â€” Restart vault

```bash
systemctl restart brankas
curl -sS http://127.0.0.1:3002/api/ping
```

Login ulang Ã¢â€ â€™ upload **batch kecil** (20â€“30 file), bukan 100 sekaligus.

### Langkah D5 â€” Masih macet?

- Coba WiFi lain / matikan VPN.  
- Coba desktop browser.  
- Pastikan file tidak melewati limit (default env ~500 MB per file).  
- Cek `journalctl -u brankas -n 100` untuk `ENOMEM` (kehabisan RAM).

---

## Gejala E â€” Gallery error, vault OK

```bash
systemctl status foto-gallery --no-pager
curl -sS -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3001/
systemctl restart foto-gallery
```

Gallery dibatasi RAM (supaya tidak makan vault).  
Kalau sering mati karena OOM:

```bash
systemctl cat foto-gallery
# lihat MemoryMax di drop-in
# naikkan HATI-HATI (VPS cuma ~1GB)
systemctl edit foto-gallery
systemctl daemon-reload
systemctl restart foto-gallery
```

---

## Gejala F â€” Tidak bisa SSH ke VPS

1. Cek internet laptop.  
2. Coba ping (kadang provider blok ICMP â€” gagal ping belum tentu mati):

```powershell
ping <VPS_IP>
```

3. Login **panel provider VPS** (tempat beli VPS):  
   - Status server **Running**?  
   - IP masih `<VPS_IP>`?  
   - Buka **VNC / Console** dari panel (bypass SSH).  
4. Di console web: login root Ã¢â€ â€™ cek service (Bagian 1).  
5. Kalau IP berubah: update catatan di dokumen ini + DNS jika perlu (tunnel biasanya **tidak** tergantung IP publik).

---

## Gejala G â€” "Permission denied" / vault crash setelah chown salah

```bash
chown -R brankas:brankas /opt/brankas/data
chmod 700 /opt/brankas/data
chmod 600 /opt/brankas/data/secrets.json
systemctl restart brankas
curl -sS http://127.0.0.1:3002/api/ping
```

---

# BAGIAN 3 â€” Maintenance vault (rutin)

## 3.1 Restart vault (aman)

```bash
systemctl restart brankas
systemctl status brankas --no-pager
curl -sS http://127.0.0.1:3002/api/ping
```

**Setelah ini selalu: login ulang di browser.**

## 3.2 Lihat log live

```bash
journalctl -u brankas -f
# Ctrl+C berhenti
```

Hanya log 1 jam terakhir:

```bash
journalctl -u brankas --since "1 hour ago" --no-pager
```

## 3.3 Cek RAM service vault

```bash
systemctl show brankas -p MemoryCurrent -p MemoryMax -p MemoryHigh
ps aux | grep 'server.js' | grep -v grep
```

Limit kira-kira (setup saat ini):

| Service | MemoryHigh | MemoryMax |
|---------|------------|-----------|
| brankas | 560M | 750M |
| foto-gallery | ~80M | ~112M |
| cloudflared | â€” | ~128M |

## 3.4 Update kode vault dari laptop

**JANGAN timpa:**  
`data/secrets.json`, `data/brankas.db*`, `data/files/`, `data/thumbs/` (kecuali sadar restore).

### Cara aman (ringkas)

1. Di laptop, upload hanya file kode yang berubah (`server.js`, `public/`, dll.) ke `/opt/brankas/`.  
2. Script bantu:  
   - `C:\Users\fahno\brankas\deploy\upload-ke-vps.ps1`  
   - `C:\Users\fahno\brankas\deploy\deploy-ke-vps.ps1`  
3. Di VPS:

```bash
chown -R brankas:brankas /opt/brankas
chmod 600 /opt/brankas/data/secrets.json
cd /opt/brankas && sudo -u brankas npm install --omit=dev
systemctl restart brankas
curl -sS http://127.0.0.1:3002/api/ping
```

4. Login ulang di browser, smoke-test: list file + 1 upload kecil.

## 3.5 Backup (WAJIB)

### Yang HARUS di-backup

| Path | Kenapa |
|------|--------|
| `secrets.json` | Tanpa ini file **VXT1 tidak bisa dibuka** |
| `brankas.db` (+ wal/shm jika ada) | Indeks file, trash, session |
| `files/` | Isi vault |
| `thumbs/` | Opsional (bisa regenerate) |
| `/etc/cloudflared/` | Config + credentials tunnel |

### Backup otomatis (cron jam 02:00)

Cek:

```bash
crontab -l
```

Harus ada kira-kira:

```cron
0 2 * * * /opt/brankas/deploy/backup.sh >> /var/log/brankas-backup.log 2>&1
```

Kalau belum ada:

```bash
chmod +x /opt/brankas/deploy/backup.sh
mkdir -p /opt/brankas/backups
crontab -e
# tambah baris cron di atas, simpan
```

Cek hasil:

```bash
tail -50 /var/log/brankas-backup.log
ls -lah /opt/brankas/backups/
```

Backup harian: simpan **2 snapshot sukses terbaru** (`KEEP_COUNT=2` di `backup.sh`); yang lebih lama dihapus otomatis. Salin juga periodik off-site (lihat BACKUP.md).

### Backup manual ke laptop (sangat disarankan sebulan sekali)

Di **PowerShell laptop**:

```powershell
$Vps  = "vault"
$Dest = "C:\Users\fahno\Documents\vault-backup-$(Get-Date -Format yyyyMMdd)"
New-Item -ItemType Directory -Path $Dest -Force

# kritis & kecil
scp "${Vps}:/opt/brankas/data/secrets.json" "$Dest\"
scp "${Vps}:/opt/brankas/data/brankas.db*" "$Dest\"

# files besar: tar dulu di VPS
ssh $Vps "tar -czf /tmp/vault-files.tgz -C /opt/brankas/data files thumbs 2>/dev/null; ls -lh /tmp/vault-files.tgz"
scp "${Vps}:/tmp/vault-files.tgz" "$Dest\"

# tunnel config
ssh $Vps "tar -czf /tmp/cloudflared-backup.tgz -C /etc cloudflared"
scp "${Vps}:/tmp/cloudflared-backup.tgz" "$Dest\"
```

Simpan di folder aman + catat **password vault** di password manager.  
Ideal: salin ke drive eksternal / cloud **terenkripsi**.

---

# BAGIAN 3B â€” Restore (saat bencana)

## Restore vault dari backup di VPS (`/opt/brankas/backups/STAMP/`)

1. **Stop** vault:

```bash
systemctl stop brankas
```

2. **Backup dulu** data rusak (jaga-jaga):

```bash
mv /opt/brankas/data /opt/brankas/data.broken-$(date +%Y%m%d)
mkdir -p /opt/brankas/data
```

3. Pilih folder backup (contoh):

```bash
ls /opt/brankas/backups/
# misal: 20260710_020001
export B=/opt/brankas/backups/20260710_020001
```

4. Restore:

```bash
cp -a "$B/secrets.json" /opt/brankas/data/
cp -a "$B/brankas.db" /opt/brankas/data/
tar -xzf "$B/files.tar.gz" -C /opt/brankas/data/
chown -R brankas:brankas /opt/brankas/data
chmod 600 /opt/brankas/data/secrets.json
chmod 700 /opt/brankas/data
```

5. Start:

```bash
systemctl start brankas
curl -sS http://127.0.0.1:3002/api/ping
```

6. Login di browser dengan **password yang cocok** dengan `secrets.json` itu.

## Restore dari laptop (scp)

Balik arah: upload `secrets.json`, `brankas.db`, `files.tar.gz` ke VPS, lalu langkah 1â€“6 mirip di atas.

**Aturan:** `secrets.json` + `files/` harus **pasangan dari waktu yang sama**.  
Campur secrets baru + file lama = file tidak terbuka.

---

# BAGIAN 4 â€” Cloudflare Tunnel (detail)

## 4.1 Service yang dipakai

Nama unit: **`cloudflared-inz`**  
(Config: `/etc/cloudflared/config.yml`)

```bash
systemctl status cloudflared-inz --no-pager
systemctl restart cloudflared-inz
journalctl -u cloudflared-inz -n 50 --no-pager
```

## 4.2 Apa yang dikerjakan tunnel

- Membuka **outbound** koneksi ke Cloudflare (tidak perlu buka port 80/443 di firewall).  
- Menerima traffic `vault.vraxtal.site` Ã¢â€ â€™ teruskan ke `127.0.0.1:3002`.  
- Menerima traffic `gallery.vraxtal.site` Ã¢â€ â€™ `127.0.0.1:3001`.  

## 4.3 Setelah edit config.yml

```bash
# cek sintaks sederhana
cat /etc/cloudflared/config.yml
systemctl restart cloudflared-inz
systemctl is-active cloudflared-inz
```

## 4.4 Credentials hilang / tunnel "unhealthy"

Butuh file JSON credentials (UUID tunnel).  
Backup biasanya di:

- VPS: `/etc/cloudflared/*.json`  
- Laptop archive: `INZ Chatbot ARCHIVE\vps-production\cloudflared\`  

Restore:

```bash
# contoh: salin dari backup yang kamu punya
# pastikan path di config.yml cocok dengan nama file
ls -la /etc/cloudflared/
systemctl restart cloudflared-inz
```

Kalau credentials benar-benar hilang total: buat tunnel baru di Cloudflare Zero Trust + update DNS CNAME + `config.yml` (prosedur panjang; butuh akun Cloudflare).

## 4.5 JANGAN

| Jangan | Kenapa |
|--------|--------|
| Hapus credentials JSON | Tunnel mati permanen sampai restore |
| Matikan tunnel karena gallery error | Vault ikut offline |
| Buka port 3001/3002 ke 0.0.0.0 | Melemahkan keamanan |
| Ubah hostname tanpa update DNS | Domain 404/1033 |

## 4.6 Backup tunnel ke laptop

```powershell
$Vps = "vault"
$Dest = "C:\Users\fahno\Documents\cloudflared-backup"
New-Item -ItemType Directory -Path $Dest -Force
ssh $Vps "tar -czf /tmp/cf.tgz -C /etc cloudflared"
scp "${Vps}:/tmp/cf.tgz" "$Dest\"
```

---

# BAGIAN 5 â€” Enkripsi vault (supaya tidak panik)

## 5.1 Dua kunci berbeda

| Nama | Fungsi | Disimpan di |
|------|--------|-------------|
| **Password login** | Masuk UI | Hash di `secrets.json` |
| **dataKey** | Enkripsi/dekripsi file | **Dibungkus password** Ã¢â€ â€™ `dataKeyWrapped` |

### Konsekuensi

| Aksi | Efek ke file |
|------|----------------|
| Ganti password lewat UI | dataKey di-bungkus ulang; **file tidak di-encrypt ulang** |
| Restart service / reboot | dataKey hilang dari RAM Ã¢â€ â€™ **login lagi** |
| Hilang `secrets.json` | File `VXT1` **tidak bisa dibuka** |
| `setup-secrets` baru di vault berisi data | Login baru, **file lama tidak cocok** |

## 5.2 Cek secrets sehat

```bash
sudo -u brankas node -e "
const s=JSON.parse(require('fs').readFileSync('/opt/brankas/data/secrets.json','utf8'));
console.log(Object.keys(s).sort().join(', '));
console.log('hasWrapped', !!s.dataKeyWrapped);
console.log('hasPlainDataKey', !!s.dataKey);
"
```

Harus: **`hasWrapped true`**, **`hasPlainDataKey false`**.

## 5.3 Permission aman

```bash
chown brankas:brankas /opt/brankas/data/secrets.json
chmod 600 /opt/brankas/data/secrets.json
chmod 700 /opt/brankas/data
```

## 5.4 Magic header file

File di disk = terenkripsi. 4 byte pertama = `VXT1`.  
Kalau kamu buka dengan Notepad di server = sampah biner Ã¢â€ â€™ **normal**, bukan rusak.

---

# BAGIAN 6 â€” Ganti / reset password vault

## 6A â€” Dari UI (paling aman)

1. Login vault.  
2. Sidebar Ã¢â€ â€™ **Change key** (atau menu ganti password).  
3. Isi password lama + password baru.  
4. Simpan.  
5. Logout Ã¢â€ â€™ login dengan password baru.  

Ini juga **re-wrap** kunci file otomatis.

## 6B â€” Lupa password

| Situasi | Bisa? |
|---------|-------|
| Masih ingat password, UI error | Perbaiki service, login normal |
| Lupa password, punya backup `secrets` + ingat password era itu | Restore secrets, login |
| Lupa password **total**, hanya secrets wrapped di server | **Tidak ada backdoor** â€” file tetap terenkripsi |

### Setup secrets baru (`setup-secrets-vps.sh`) â€” HATI-HATI

```bash
# HANYA jika vault kosong ATAU kamu siap kehilangan akses file lama
# ATAU setelah restore sepasang secrets+files dari backup
```

Script ini membuat secrets **baru**.  
**Jangan** dijalankan di vault berisi data tanpa restore backup.

---

# BAGIAN 7 â€” 2FA (TOTP)

## 7.1 Aktifkan

1. Login vault.  
2. Sidebar Ã¢â€ â€™ **Two-factor / 2FA**.  
3. Scan QR dengan Google Authenticator / Aegis / dll.  
4. Konfirmasi kode 6 digit Ã¢â€ â€™ enable.  
5. Simpan backup codes jika ditampilkan.

## 7.2 Login dengan 2FA

1. Password  
2. Popup **VRAXTAL AUTHORIZATION**  
3. Field **VRAXTAL CODE** Ã¢â€ â€™ 6 digit  
4. **VERIFY**

## 7.3 Nonaktifkan lewat UI

Sidebar Ã¢â€ â€™ 2FA Ã¢â€ â€™ disable (butuh password + kode saat ini).

## 7.4 Darurat: authenticator hilang (akses root)

```bash
# 1) Backup dulu!
cp -a /opt/brankas/data/secrets.json /root/secrets.json.bak-$(date +%Y%m%d)

# 2) Edit JSON: set totpEnabled=false, hapus/kosongkan totpSecret
#    Pakai editor yang kamu bisa (nano/vi) â€” jaga koma JSON valid
nano /opt/brankas/data/secrets.json

# 3) Permission + restart
chown brankas:brankas /opt/brankas/data/secrets.json
chmod 600 /opt/brankas/data/secrets.json
systemctl restart brankas
```

Login tanpa 2FA Ã¢â€ â€™ setup 2FA lagi.

**Tip:** validasi JSON sebelum restart:

```bash
python3 -m json.tool /opt/brankas/data/secrets.json > /dev/null && echo JSON_OK
```

---

# BAGIAN 8 â€” Maintenance VPS umum

## 8.1 Update sistem (bulanan)

```bash
apt update
apt upgrade -y
```

Kalau ada update kernel, reboot:

```bash
reboot
```

Setelah online (tunggu 1â€“2 menit), SSH lagi:

```bash
systemctl is-active brankas cloudflared-inz foto-gallery
curl -sS http://127.0.0.1:3002/api/ping
```

Login vault lagi.

## 8.2 RAM penuh / lambat

```bash
free -h
ps aux --sort=-%mem | head -15
```

Tindakan aman berurutan:

```bash
systemctl restart brankas
systemctl restart foto-gallery
# bersihkan page cache (aman; butuh root)
sync; echo 1 > /proc/sys/vm/drop_caches
free -h
```

## 8.3 Disk penuh

```bash
df -h /
du -sh /opt/brankas/data/* /opt/brankas/backups 2>/dev/null
journalctl --disk-usage
journalctl --vacuum-size=50M
```

Hapus backup vault **lama** (sisakan 1â€“2 terbaru):

```bash
ls -lt /opt/brankas/backups/
# hapus folder stamp yang tua, contoh:
# rm -rf /opt/brankas/backups/20260601_020001
```

## 8.4 Reboot bersih

```bash
systemctl reboot
```

Checklist setelah reboot:

1. `systemctl is-active brankas cloudflared-inz foto-gallery`  
2. `curl` ping vault  
3. Browser: login vault + buka 1 file  

## 8.5 Cek firewall (opsional)

Port publik ideal: **22** (SSH), **tidak** perlu 3001/3002 terbuka.

```bash
ss -tlnp | grep -E '3001|3002|22'
```

Vault harus listen **`127.0.0.1:3002`**, bukan `0.0.0.0:3002`.

---

# BAGIAN 9 â€” Kit perintah siap salin

## Kit A â€” Diagnosis 60 detik

```bash
systemctl is-active brankas cloudflared-inz foto-gallery
curl -sS http://127.0.0.1:3002/api/ping; echo
free -h | head -2
df -h / | tail -1
journalctl -u brankas -n 20 --no-pager
journalctl -u cloudflared-inz -n 15 --no-pager
```

## Kit B â€” Restart stack vault + tunnel

```bash
systemctl restart brankas
systemctl restart cloudflared-inz
systemctl is-active brankas cloudflared-inz
curl -sS http://127.0.0.1:3002/api/ping; echo
```

Ã¢â€ â€™ **Login ulang** di browser.

## Kit C â€” Restart penuh VPS

```bash
reboot
```

## Kit D â€” Perbaiki permission data

```bash
chown -R brankas:brankas /opt/brankas/data
chmod 700 /opt/brankas/data
chmod 600 /opt/brankas/data/secrets.json
chmod 750 /opt/brankas
systemctl restart brankas
curl -sS http://127.0.0.1:3002/api/ping; echo
```

## Kit E â€” Health script

```bash
bash /opt/brankas/deploy/check-vps.sh
```

## Kit F â€” Backup manual sekarang

```bash
/opt/brankas/deploy/backup.sh
ls -lah /opt/brankas/backups/ | tail -5
```

## Kit G â€” Dari laptop: tarik secrets + DB

```powershell
$Vps = "vault"
$Dest = "C:\Users\fahno\Documents\vault-emergency-$(Get-Date -Format yyyyMMdd-HHmm)"
New-Item -ItemType Directory -Path $Dest -Force
scp "${Vps}:/opt/brankas/data/secrets.json" "$Dest\"
scp "${Vps}:/opt/brankas/data/brankas.db" "$Dest\"
```

---

# BAGIAN 10 â€” Cheat sheet domain & port

| Domain | Service systemd | Port lokal |
|--------|-----------------|------------|
| `vault.vraxtal.site` | `brankas` | `127.0.0.1:3002` |
| `gallery.vraxtal.site` | `foto-gallery` | `127.0.0.1:3001` |
| `chat.vraxtal.site` | *(dihapus; archive laptop)* | â€” |

| Item | Nilai / lokasi |
|------|----------------|
| IP VPS (contoh) | `<VPS_IP>` |
| User SSH | `root` |
| App dir | `/opt/brankas` |
| Tunnel config | `/etc/cloudflared/config.yml` |
| Backup cron | `0 2 * * *` Ã¢â€ â€™ `backup.sh` |

---

# BAGIAN 11 â€” Daftar JANGAN

1. **Jangan hapus** `/opt/brankas/data/secrets.json` tanpa backup offline.  
2. **Jangan** jalankan `setup-secrets-vps.sh` di vault berisi data.  
3. **Jangan** matikan `cloudflared-inz` "cuma coba-coba" (vault + gallery ikut mati).  
4. **Jangan** buka firewall port 3001/3002 ke internet.  
5. **Jangan** commit secrets / credentials ke GitHub.  
6. **Jangan** timpa `data/files` dari folder laptop kosong.  
7. **Jangan** panik hapus file `VXT1` â€” itu format normal terenkripsi.  
8. **Jangan** campur `secrets.json` backup A dengan folder `files` backup B.  
9. **Jangan** `rm -rf /opt/brankas` â€” itu menghapus data.  
10. **Jangan** force-upgrade Node sembarangan tanpa uji `curl /api/ping` dulu.

---

# BAGIAN 12 â€” Checklist bulanan (cetak / centang)

- [ ] Kit A (diagnosis 60 detik) lulus  
- [ ] Login vault + buka 1 foto + 1 dokumen  
- [ ] Cek `ls /opt/brankas/backups/` ada backup baru  
- [ ] Salin `secrets.json` + DB (minimal) ke laptop/drive aman  
- [ ] `df -h /` di bawah 85%  
- [ ] `apt update && apt upgrade` (jika perlu)  
- [ ] Password vault masih di password manager  
- [ ] 2FA authenticator masih di HP (dan backup)  
- [ ] Cloudflare tunnel status **Healthy**  
- [ ] Baca ulang Bagian 11 (JANGAN)

---

# BAGIAN 13 â€” Aset offline & dokumen terkait

| Aset | Lokasi |
|------|--------|
| Source vault | `C:\Users\fahno\brankas\` |
| Panduan ini | `brankas\deploy\PANDUAN-MAINTENANCE-TROUBLESHOOTING.md` |
| Backup script | `brankas\deploy\backup.sh` + `BACKUP.md` |
| Service unit | `brankas\deploy\brankas.service` |
| Check VPS | `brankas\deploy\check-vps.sh` |
| Archive INZ Chatbot | `C:\Users\fahno\INZ Chatbot ARCHIVE\` |
| Redeploy INZ | `INZ Chatbot ARCHIVE\REDEPLOY.md` |
| Auth INZ | `INZ Chatbot ARCHIVE\AUTHORIZATION.md` |
| Tunnel backup di archive | `INZ Chatbot ARCHIVE\vps-production\cloudflared\` |

---

# BAGIAN 14 â€” Error message Ã¢â€ â€™ arti (kamus cepat)

| Pesan / gejala | Arti kasar | Langkah pertama |
|----------------|------------|-----------------|
| Browser 502 / 530 / 1033 | Origin/tunnel bermasalah | Kit A Ã¢â€ â€™ restart tunnel/brankas |
| Connection refused di curl :3002 | brankas mati | `systemctl restart brankas` |
| WRONG CREDENTIALS | Password/2FA/rate limit | Bagian 2B |
| Login OK, preview gagal | Kunci belum di-unlock / secrets mismatch | Login ulang; cek wrapped |
| `ENOMEM` / killed process | RAM habis | Restart; batch upload kecil |
| Disk 100% | Tidak bisa tulis file | Bagian 8.3 |
| SSH timeout | VPS/jaringan/IP | Panel provider + Gejala F |
| `active (failed)` systemd | Service crash loop | `journalctl -u NAMA -n 50` |
| JSON parse error secrets | secrets rusak saat edit | Restore dari backup |

---

# BAGIAN 15 â€” Catatan teknis singkat

| Topik | Detail |
|-------|--------|
| Enkripsi at-rest | AES-256-GCM chunked, magic `VXT1` |
| Key wrap | scrypt(password) membuka `dataKeyWrapped` |
| Session | SQLite store, cookie `brankas.sid` |
| Backup cron | 02:00, simpan ~7 hari di `/opt/brankas/backups` |
| VPS | ~1 GB RAM, 1 vCPU â€” upload massal berat = normal |
| Node heap vault | `NODE_OPTIONS=--max-old-space-size=448` |

---

# BAGIAN 16 â€” Kalau pindah VPS / ganti IP / ganti domain

1. Backup penuh vault + `/etc/cloudflared` (Bagian 3).  
2. Install Node, buat user `brankas`, salin `/opt/brankas`.  
3. Pasang unit systemd (`brankas.service`), `daemon-reload`, enable.  
4. Pasang cloudflared + credentials + `config.yml`.  
5. Pastikan port hanya `127.0.0.1`.  
6. DNS Cloudflare: CNAME hostname ke tunnel yang sama (atau tunnel baru).  
7. Kit A + login uji.  
8. **Update IP di dokumen ini** dan di script PowerShell deploy.

Tunnel Cloudflare biasanya **tidak butuh IP publik statis** â€” selama VPS bisa outbound ke Cloudflare, domain tetap jalan.

---

*Dokumen setup VRAXTAL VAULT â€” Juli 2026.  
Kalau IP / domain / tunnel ID berubah, edit Bagian 0, 4, dan 10 di file ini.*

