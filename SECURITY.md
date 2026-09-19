# Security Policy

## Reporting a vulnerability

If you find a security issue in VRAXTAL VAULT, please **do not open a public GitHub issue**.

Prefer one of:

- GitHub Security Advisories on this repository (private report)
- Contact the maintainer via their GitHub profile: [fahnovinz](https://github.com/fahnovinz)

Include steps to reproduce, impact, and (if possible) a suggested fix. We will aim to respond promptly.

## What this project protects

- **At rest:** file payloads are encrypted (AES-256-GCM); the data key is wrapped with a key derived from the master password (scrypt).
- **In transit:** production is intended to sit behind HTTPS (e.g. Cloudflare Tunnel) with the app bound to `127.0.0.1` only.
- **Auth:** master password (bcrypt); optional TOTP legacy; session cookies with CSRF protection on mutating routes.

## What you must never commit

| Path / pattern | Why |
|----------------|-----|
| `app/data/secrets.json` | Password hash, session secret, wrapped encryption key |
| `app/data/brankas.db*` | Live DB (metadata, sessions) |
| `app/data/files/**` | User encrypted blobs |
| Cloudflare tunnel credentials / `*.pem` / private keys | Access to production |

`app/data/secrets.example.json` is a **shape reference only** — its placeholders are not valid credentials. Create real secrets with:

- `sudo bash deploy/setup-secrets-vps.sh` on your server, or
- `npm run init:secrets` for a local development instance (writes mode `0600`).

Both generate a fresh data key, so running either against a directory that already holds uploads makes those files unreadable. Back up `secrets.json` before regenerating.

## Hardening checklist (self-host)

1. Strong master password (unique, long).
2. App listens on loopback only; expose via reverse proxy or tunnel with TLS.
3. Keep Node and OS packages updated.
4. Restrict SSH (keys, rate limit / firewall).
5. Regular encrypted backups of `secrets.json`, DB, and `data/files` (see `deploy/BACKUP.md`).
6. Keep dependencies patched — `npm audit --omit=dev` runs on every CI build.
