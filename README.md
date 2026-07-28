# VRAXTAL VAULT

**Self-hosted personal vault** for documents, photos, and videos — encrypted at rest, loopback-only app, public access via Cloudflare Tunnel (or any reverse proxy).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-24.x-brightgreen.svg)](package.json)

> Live demo instance (maintainer): [vault.vraxtal.site](https://vault.vraxtal.site) — private; not a shared sandbox.

## Features

- Master-password login (bcrypt) + session cookies + CSRF on mutating APIs
- Password-wrapped AES-256-GCM file encryption (scrypt key wrap)
- Upload: drag-and-drop, multi-file, chunked large uploads
- Filters: All · Documents · Photos · Videos
- Photo thumbnails + in-browser video preview
- Download, rename, pin, tags, analytics hooks
- Max **500 MB** per file (configurable)
- Listens on **`127.0.0.1` only** — put TLS/tunnel in front
- Deploy scripts for Ubuntu VPS + systemd + backup helpers

### Supported formats

| Kind | Examples |
|------|----------|
| **Documents** | PDF, Word, Excel, PPT, ODT, TXT, CSV, ZIP, RAR, 7z |
| **Photos** | JPG, PNG, WebP, GIF, HEIC, AVIF, BMP |
| **Video** | MP4, MOV, WebM, MKV, AVI, M4V |

## Quick start (local)

**Requirements:** Node.js **24.x**, build tools for `better-sqlite3` / `sharp` (on Windows: Visual Studio Build Tools; on Linux: `build-essential` + Python).

```bash
git clone https://github.com/fahnovinz/vraxtal-vault.git
cd vraxtal-vault
npm ci
```

Create secrets (first run needs a real `secrets.json` — use the VPS helper or craft from the example):

```bash
# Shape only — do NOT use placeholders in production
cp app/data/secrets.example.json app/data/secrets.json
# Then run deploy/setup-secrets-vps.sh on a server, or generate bcrypt + wrap yourself
```

```bash
npm start
# → http://127.0.0.1:3002
```

```bash
npm test
```

## Project layout

```
vraxtal-vault/
├── app/                 # Application (maps flat to /opt/brankas on production)
│   ├── server.js        # Entry
│   ├── routes/          # auth, files
│   ├── lib/             # security, classify, tags
│   ├── public/          # UI (PWA)
│   └── data/            # secrets.example only in git — runtime data is local
├── deploy/              # install, backup, systemd, tunnel helpers
├── test/                # node:test regression suite
└── package.json
```

| Local path | Typical production path |
|------------|-------------------------|
| `app/*` | `/opt/brankas/*` (flat — not `/opt/brankas/app`) |
| `deploy/*` | `/opt/brankas/deploy/*` |

## Production deploy (outline)

1. Provision Ubuntu 22.04+ VPS, Node 24, user `brankas`.
2. Install unit from `deploy/brankas.service` → `node /opt/brankas/server.js` on `127.0.0.1:3002`.
3. Create secrets: `sudo bash /opt/brankas/deploy/setup-secrets-vps.sh`
4. Put Cloudflare Tunnel (or nginx/Caddy + TLS) in front of port 3002.
5. Code updates from a Windows/dev machine:

```powershell
# Prefer an SSH Host alias in ~/.ssh/config (never commit real VPS IPs)
.\deploy\deploy-code.ps1
```

More detail: `deploy/MIGRATE-VPS.md`, `deploy/BACKUP.md`, `deploy/PANDUAN-MAINTENANCE-TROUBLESHOOTING.md`.

## Security

See **[SECURITY.md](SECURITY.md)** for reporting and hardening notes.

**Never commit:**

- `app/data/secrets.json`
- `app/data/brankas.db*`
- `app/data/files/`, thumbs, staging
- Tunnel credentials, private keys, `.env`

## License

[MIT](LICENSE) © 2026 fahnovinz / VRAXTAL

## Contributing

Issues and PRs welcome. Please:

1. Do not include production secrets, real tunnel IDs, or user files in patches.
2. Keep the app loopback-only by default.
3. Run `npm test` before opening a PR.
