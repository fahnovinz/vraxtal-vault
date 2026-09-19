# Changelog

All notable changes to VRAXTAL VAULT are documented here.
This file starts at 2.2.1; earlier history lives in the git log and in
`deploy/AUDIT-EXEC-*.md`.

## [Unreleased]

## [2.2.1] — 2026-09-19

### Added
- **CI** (`.github/workflows/ci.yml`): tests on Node 22 and 24, a syntax check
  over every JS file, a boot smoke test that the app answers on
  `127.0.0.1:3002`, a job that fails if runtime secrets or vault data are ever
  committed, and a production-dependency audit
- `npm run init:secrets` — generates a valid local `app/data/secrets.json`
  without needing root or a VPS
- `CONTRIBUTING.md`, including the security invariants a change must preserve
- `CODE_OF_CONDUCT.md`, issue templates, a pull request template with a
  security checklist, and `.github/dependabot.yml`

### Security
- **`npm audit` goes from 6 vulnerabilities (3 high, 3 moderate) to 0.** All of
  these sat on paths the vault actually exercises:
  - `multer` 2.2.0 → 2.4.0 — four high-severity advisories on the upload path
    (DoS via crafted multipart field names, file-descriptor leak on aborted
    uploads, file-size-limit bypass via an async `fileFilter` race, DoS via
    oversized array index)
  - `sharp` 0.33.5 → 0.35.4 — inherited libvips (CVE-2026-33327/33328/35590/35591)
    and libheif CVEs, reachable through thumbnail generation of uploaded photos
  - `express` 4.22.2 → 4.22.3 with `qs` 6.16.0 and `body-parser` 1.20.8 —
    array-limit bypass and DoS via attacker-controlled `isBuffer`
  - `brace-expansion` (transitive, via `archiver`) — two DoS advisories
- Verified after upgrading: the full test suite, a server boot, and an
  end-to-end login → CSRF → upload → thumbnail → download round trip whose
  download is byte-identical to the original.

### Fixed
- `app/data/secrets.example.json` documented a `dataKeyWrapped` object with
  `salt` / `iv` / `ciphertext` / `tag` fields. `app/key-wrap.js` reads
  `dataKeyWrapped` as a single base64 blob plus a separate `dataKeyWrapSalt`,
  so anyone following the README's `cp` instruction produced a file the app
  could never unwrap. The example now matches what the code actually reads.

### Changed
- `engines.node` widened from `>=24.0.0 <25` to `>=22.0.0`. The suite and a
  full server boot were verified on Node 22, and the upper bound blocked every
  future release from installing.
