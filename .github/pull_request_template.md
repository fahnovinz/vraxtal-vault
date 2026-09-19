## What this changes

## Why

## How it was verified

- [ ] `npm test` passes
- [ ] The app boots and serves `http://127.0.0.1:3002`
- [ ] Manually exercised the affected flow (upload / download / login / …)

## Security checklist

- [ ] No secrets, real VPS IPs, tunnel IDs, or user files in the diff
- [ ] App still binds to `127.0.0.1` only
- [ ] Encryption at rest and the password-wrapped data key are unchanged, or the change is described above
- [ ] CSRF protection still covers every mutating route
- [ ] User-supplied paths and filenames still go through `safeVaultPath` / `isUuid` / `sanitizeOriginalName`

## Related issues
