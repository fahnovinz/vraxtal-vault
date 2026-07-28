# VRAXTAL VAULT — Codebase Audit Package

**Generated:** 2026-07-19 19:11:53 +07:00  
**Package:** VRAXTAL-VAULT-codebase-audit-20260719-1911.zip  
**Purpose:** Source review for internal team audit only  
**Contains:** Application source, public assets, deploy scripts, tests, documentation  
**Does NOT contain:** secrets, credentials, live databases, user files, node_modules

## Excluded (secrets / runtime / heavy)

| Path / pattern | Reason |
|----------------|--------|
| `**/secrets.json` | Password hash, session secret, wrapped encryption key |
| `**/brankas.db*` | Live SQLite DB (metadata, sessions) |
| `**/data/files/**` | User encrypted files |
| `**/data/thumbs/**` | Thumbnails |
| `**/data/staging/**` | Upload staging |
| `**/backups/**` | Backup snapshots |
| `**/node_modules/**` | Dependencies (install via `npm ci`) |
| `**/*.pem`, `**/*credentials*`, `**/.env*`, `**/tunnel.json` | Tunnel/TLS/env secrets |
| `.codex/`, `_prod-pull*`, `_merge-backup*` | Local agent/prod pull artifacts |

## Included

- `app/` — server, crypto, auth/files routes, public UI, lib
- `deploy/` — install/deploy/backup scripts & ops docs (no live tunnel credentials)
- `test/` — unit/regression tests
- `scripts/` — helper scripts if present
- Root docs: README, CONTEXT, CODEBASE-MAP, AGENTS, audit notes
- `package.json` + `package-lock.json`
- `app/data/secrets.example.json` (placeholder shape only)

## How auditors run locally

```bash
cd vraxtal-vault
npm ci
# Entry: app/server.js (local) · production: node /opt/brankas/server.js
# Copy secrets.example.json → data/secrets.json only after reading setup-secrets-vps.sh
# Do NOT use production secrets in shared audit workstations
```

## Security notes for auditors

1. Production uses password-wrapped AES-256-GCM dataKey (`dataKeyWrapped` / scrypt wrap).
2. Session idle timeout default 5 minutes (`SESSION_MAX_AGE_MS`); absolute session caps may apply.
3. Origin is localhost-only on VPS; public access via Cloudflare Tunnel (`vault.vraxtal.site`).
4. Do not commit a real `secrets.json` into any shared repo or chat.
5. Prefer the public GitHub repository for source review; never share a live `secrets.json` or user `data/files`.

## File inventory

See `AUDIT-FILELIST.txt` in this package (relative paths, sorted).

## Contact

Package prepared for VRAXTAL VAULT internal audit. Handle as confidential source.
