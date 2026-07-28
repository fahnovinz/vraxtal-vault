# Migrasi VPS — VRAXTAL VAULT

**Dari:** VPS sumber (Host `vault` di `~/.ssh/config` — **jangan** hardcode IP di repo) · Ubuntu 22.04 · ~1 GB RAM / 25 GB disk
**Ke:** Biznet Gio (paket sudah dipilih di Chrome)  
**URL publik (tetap):** `https://vault.vraxtal.site` (Cloudflare Tunnel — IP VPS tidak perlu di DNS)

## Setting order Biznet Gio (yang belum diisi)

Isi form create server seperti ini (paket sudah kamu pilih):

| Field | Nilai yang disarankan |
|-------|------------------------|
| **OS / Image** | **Ubuntu 22.04 LTS** (sama production sekarang) |
| **Region** | Indonesia (Jakarta / terdekat) |
| **Hostname** | `vraxtal.site` atau `vault` |
| **Authentication** | **SSH key** (bukan password doang) — paste pubkey di bawah |
| **Password root** | tetap set (recovery), simpan password manager |
| **Firewall / Security Group** | buka **hanya TCP 22** dari internet (atau restrict ke IP laptop). **Jangan** buka 3002 publik |
| **IPv4** | public IPv4 wajib |
| **Panel / cPanel** | **tidak perlu** |
| **Extra disk / Object Storage** | opsional nanti; app butuh **â‰¥ 40 GB** SSD free (data vault ~6 GB + room grow) |
| **Snapshot** | aktifkan kalau murah — bagus pre-upgrade |

### SSH public key (paste ke Biznet)

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFanNGfjNiQ5R8pU3C4RVFLi04LZJCsNdEqwdvCYuZqn fahno@LAPTOP-8VC66C7M
```

### Minimal spesifikasi vs sekarang

| Resource | Sekarang (dihostingin) | Rekomendasi pindah |
|----------|------------------------|--------------------|
| RAM | ~1 GB (ketat, ALL-IN) | **â‰¥ 2 GB** (lebih enak: 4 GB) |
| vCPU | 1 | â‰¥ 1 (lebih enak: 2) |
| Disk | 25 GB (~12 GB terpakai) | **â‰¥ 40–60 GB** SSD |
| Bandwidth | terbatas? | Biznet: unmetered (plus) |

Jangan pilih lagi 1 GB kalau bisa — Node + sharp + tunnel + OS sudah mepet.

## Alur migrasi (otomatis setelah VPS hidup)

```powershell
cd C:\Users\fahno\Documents\vraxtal-vault

# 1) Setelah VPS baru dapat IP + SSH key sudah terpasang:
.\deploy\migrate-vps.ps1 -NewVpsIp X.X.X.X

# 2) Setelah cutover sukses, update alias SSH permanen:
.\deploy\migrate-vps.ps1 -NewVpsIp X.X.X.X -FinalizeSsh
```

Script akan:

1. Tes SSH ke VPS baru (key `id_ed25519`)
2. Install Node 20, user `brankas`, UFW (22 only + whitelist laptop), swap bila perlu
3. Rsync **code + data** (secrets, DB, files, thumbs) dari VPS lama â†’ baru
4. `npm ci --omit=dev`, systemd `brankas`
5. Salin **credentials Cloudflare Tunnel** (tunnel ID sama â†’ hostname sama)
6. Healthcheck lokal di VPS baru
7. **Cutover:** stop `cloudflared` di lama, start di baru (downtime ~detik–menit)
8. Verifikasi `https://vault.vraxtal.site`

## Snapshot offline (sudah disiapkan di VPS lama)

Lokasi di server lama:

```
/root/vault-migrate-YYYYMMDD_HHMMSS.tgz
```

Isi: `secrets.json`, SQLite backup, `files/`, `thumbs/`, `code.tgz`, unit systemd, `/etc/cloudflared/*`.

Pull ke laptop (opsional, cold copy):

```powershell
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\Documents\vault-migrate-cold" | Out-Null
scp vault:/root/vault-migrate-*.tgz "$env:USERPROFILE\Documents\vault-migrate-cold\"
```

**Jangan** upload bundle ini ke chat / cloud publik (berisi secrets + file vault).

## Yang tidak berubah

- Domain `vault.vraxtal.site` (Cloudflare)
- Tunnel ID (dipindah credentials, bukan bikin tunnel baru)
- Master password / TOTP user
- Layout app `/opt/brankas`

## Setelah sukses

1. Biarkan VPS lama hidup 3–7 hari (rollback), tapi **cloudflared dimatikan** di lama.
2. Update `~/.ssh/config` Host `vault` â†’ IP baru (`-FinalizeSsh`).
3. Baru cancel / non-renew dihostingin.
4. Cron backup di VPS baru: `0 2 * * * ... backup.sh` (script set otomatis).

## Rollback

```powershell
# Di VPS lama:
ssh vault "systemctl start cloudflared-inz brankas"
# Di VPS baru:
ssh root@IP_BARU "systemctl stop cloudflared-inz"
```

URL kembali lewat tunnel lama.

## Checklist cepat

- [ ] Order Biznet: Ubuntu 22.04, SSH key, firewall 22 only
- [ ] Catat IP publik + root password
- [ ] `.\deploy\migrate-vps.ps1 -NewVpsIp ...`
- [ ] Login vault + unduh 1 file + upload 1 file uji
- [ ] `-FinalizeSsh`
- [ ] Tunggu beberapa hari â†’ matikan billing VPS lama

