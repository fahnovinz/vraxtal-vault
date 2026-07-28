# Backup & restore — VRAXTAL VAULT

## What must be backed up

| Path | Why |
|------|-----|
| `data/brankas.db` (+ WAL) | File index / metadata |
| `data/files/` | User documents, photos, videos |
| `data/secrets.json` | Password hash + **session secret** |

`thumbs/` and `staging/` can be regenerated.

## Automated daily backup

```bash
sudo chmod +x /opt/brankas/deploy/backup.sh
sudo mkdir -p /opt/brankas/backups
# cron as root:
sudo crontab -e
# add:
0 2 * * * /usr/bin/nice -n 10 /usr/bin/ionice -c2 -n7 /opt/brankas/deploy/backup.sh >> /var/log/brankas-backup.log 2>&1
```

Retention: **`KEEP_COUNT=2`** (default, F4 audit) — two successful generations kept; older timestamp folders under `backups/` are pruned automatically. Override with `KEEP_COUNT=1` if disk is tight (~4 GB per full archive on this vault).

**Off-site (recommended):** copy a verified backup folder off the VPS monthly (or after major changes). Example:

```bash
# on laptop (SSH Host vault) — pull latest stamp only
ssh vault 'ls -1t /opt/brankas/backups | head -1'
# scp -r vault:/opt/brankas/backups/<STAMP> D:\vraxtal-backups\
```

Vault file blobs are already encrypted-at-rest; still protect `secrets.json` (age/GPG) before any untrusted cloud upload.

**Emergency lockout clear (F3):** `bash /opt/brankas/deploy/clear-auth-lockout.sh`

## Restore

1. Stop service: `sudo systemctl stop brankas`
2. Restore `brankas.db` and `files/` into `/opt/brankas/data/`
3. Restore `secrets.json` with mode `600`, owner `brankas:brankas`
4. Start: `sudo systemctl start brankas`

Without matching `secrets.json`, sessions break and password hash is lost (you must re-run setup-secrets — **files remain** but login hash is new).
