# Contributing to VRAXTAL VAULT

Thanks for taking a look. This is a vault: it holds people's documents, photos
and video. Changes are held to a higher bar than in a typical side project, and
most of that bar is about **not weakening the security model by accident**.

## Local setup

**Requirements:** Node.js 22+ (production runs 24.x), plus build tools for
`better-sqlite3` and `sharp` — `build-essential` and Python on Linux, Visual
Studio Build Tools on Windows.

```bash
git clone https://github.com/fahnovinz/vraxtal-vault.git
cd vraxtal-vault
npm ci

npm run init:secrets    # creates a real local app/data/secrets.json
npm start               # → http://127.0.0.1:3002
npm test
```

`npm run init:secrets` is for development only. It generates a **new data key**,
so never point it at a directory holding real uploads — those files become
unreadable. On a server use `sudo bash deploy/setup-secrets-vps.sh` instead.

`app/data/secrets.example.json` documents the file's shape. Its placeholders are
not valid credentials; copying it will not get you logged in.

## Before you open a pull request

1. `npm test` passes.
2. `node --check` passes on every file you touched (CI checks all of them).
3. The app still boots and serves `http://127.0.0.1:3002` (CI smoke-tests this).
4. The diff contains **no** secrets, real VPS IPs, tunnel IDs, or user files.
5. One concern per PR — a security fix and a UI change do not belong together.

## Things that must stay true

These are load-bearing. If a change touches one, say so explicitly in the PR:

| Invariant | Why |
|-----------|-----|
| The app binds to `127.0.0.1` only | TLS and access control live at the tunnel/proxy edge |
| File payloads are encrypted at rest (AES-256-GCM) | The whole point of the product |
| The data key stays password-wrapped and locked until login | A stolen disk must not be enough |
| CSRF protection on every mutating route | Session cookies are otherwise exploitable |
| Paths from user input go through `safeVaultPath` / `isUuid` | Directory traversal |
| Filenames go through `sanitizeOriginalName` | Traversal and control characters |
| Secret comparisons use `safeEqualStr` | Timing attacks |
| `BCRYPT_ROUNDS` matches across `app/server.js`, `deploy/setup-secrets-vps.sh` and `scripts/init-secrets.js` | A mismatch silently weakens new hashes |

Lowering a KDF cost, widening an upload allow-list, or relaxing a check counts
as a security change even when it looks like a tidy-up.

## Reporting a vulnerability

Do **not** open a public issue — see [SECURITY.md](SECURITY.md).

## Code style

- `'use strict'` at the top of every module; CommonJS throughout.
- Keep route handlers thin; shared logic belongs in `app/lib/`.
- Comment the *why*. `CODEBASE-MAP.md` and `CONTEXT.md` carry the longer history.
- Existing comments carry audit finding IDs (`SEC-08`, `ARCH-01`, `F5`) — keep
  them when you move code, they are the trail back to the reasoning.

## Repository map

| Path | What |
|------|------|
| `app/server.js` | Entry point, session/auth middleware, crypto lock |
| `app/routes/` | `auth.js`, `files.js` |
| `app/lib/` | `security.js`, `classify.js`, `file-tags.js` |
| `app/public/` | PWA front end |
| `deploy/` | VPS install, systemd, backup, tunnel helpers |
| `scripts/` | Local developer helpers |
| `test/` | `node:test` regression suite |
