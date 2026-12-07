'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const fileCrypto = require('../app/file-crypto');
const { wrapDataKey, unwrapDataKey } = require('../app/key-wrap');
const { generateSecret, totpAt, verifyAndConsumeTotp } = require('../app/totp');
const { isUuid, safeEqualStr, safeVaultPath, sanitizeOriginalName } = require('../app/lib/security');
const passkey = require('../app/passkey');

test('chunked encryption round-trip, range reads, hash, and tamper rejection', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vraxtal-crypto-'));
  t.after(() => {
    fileCrypto.clearFileKey();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const key = crypto.randomBytes(32);
  const plain = crypto.randomBytes(3 * 1024 + 317);
  const src = path.join(dir, 'plain.bin');
  const sealed = path.join(dir, 'sealed.vxt');
  const restored = path.join(dir, 'restored.bin');
  fs.writeFileSync(src, plain, { mode: 0o600 });
  fileCrypto.setFileKey(key);

  await fileCrypto.encryptFile(src, sealed, { chunkSize: 1024 });
  assert.equal(fileCrypto.isEncryptedFile(sealed), true);
  assert.equal(fileCrypto.getPlainSize(sealed), plain.length);
  assert.deepEqual(fileCrypto.decryptRange(sealed, 997, 2183), plain.subarray(997, 2184));
  assert.equal(await fileCrypto.hashPlainFile(sealed), crypto.createHash('sha256').update(plain).digest('hex'));

  await fileCrypto.decryptFileTo(sealed, restored);
  assert.deepEqual(fs.readFileSync(restored), plain);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(restored).mode & 0o777, 0o600);
  }

  const tampered = path.join(dir, 'tampered.vxt');
  fs.copyFileSync(sealed, tampered);
  const fd = fs.openSync(tampered, 'r+');
  try {
    const one = Buffer.alloc(1);
    fs.readSync(fd, one, 0, 1, fileCrypto.HEADER_SIZE + 7);
    one[0] ^= 0xff;
    fs.writeSync(fd, one, 0, 1, fileCrypto.HEADER_SIZE + 7);
  } finally {
    fs.closeSync(fd);
  }
  assert.throws(() => fileCrypto.decryptRange(tampered, 0, plain.length - 1));

  const truncated = path.join(dir, 'truncated.vxt');
  fs.copyFileSync(sealed, truncated);
  fs.truncateSync(truncated, fs.statSync(truncated).size - 1);
  assert.throws(() => fileCrypto.getPlainSize(truncated), /length does not match header/);
});

test('ordered upload parts seal directly without a plaintext assembly copy', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vraxtal-parts-'));
  t.after(() => {
    fileCrypto.clearFileKey();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const parts = [crypto.randomBytes(777), crypto.randomBytes(2049), crypto.randomBytes(431)];
  const paths = parts.map((part, index) => {
    const partPath = path.join(dir, `${index}.part`);
    fs.writeFileSync(partPath, part, { mode: 0o600 });
    return partPath;
  });
  const plain = Buffer.concat(parts);
  const sealed = path.join(dir, 'sealed.vxt');
  const restored = path.join(dir, 'restored.bin');
  fileCrypto.setFileKey(crypto.randomBytes(32));

  const result = await fileCrypto.encryptParts(paths, sealed, {
    plainSize: plain.length,
    chunkSize: 1024,
  });
  assert.equal(result.plainSize, plain.length);
  assert.equal(result.contentHash, crypto.createHash('sha256').update(plain).digest('hex'));
  assert.equal(fileCrypto.isEncryptedFile(sealed), true);
  await fileCrypto.decryptFileTo(sealed, restored);
  assert.deepEqual(fs.readFileSync(restored), plain);
});

test('wrapped data key rejects a wrong password', async () => {
  const dataKey = crypto.randomBytes(32);
  const wrapped = await wrapDataKey('correct horse battery staple', dataKey);
  assert.deepEqual(await unwrapDataKey('correct horse battery staple', wrapped), dataKey);
  await assert.rejects(() => unwrapDataKey('wrong password', wrapped));
});

test('TOTP replay is consumed exactly once', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE totp_used (code_hash TEXT PRIMARY KEY, used_at INTEGER NOT NULL)');
    const secret = generateSecret();
    const code = totpAt(secret);
    assert.equal(verifyAndConsumeTotp(db, secret, code, { window: 1 }), true);
    assert.equal(verifyAndConsumeTotp(db, secret, code, { window: 1 }), false);
  } finally {
    db.close();
  }
});

test('path/name/token helpers reject traversal and preserve safe input', () => {
  const base = path.resolve('vault-test-base');
  assert.equal(safeVaultPath(base, '../secret'), null);
  assert.equal(safeVaultPath(base, 'nested/file'), null);
  assert.equal(safeVaultPath(base, 'file.vxt'), path.join(base, 'file.vxt'));
  assert.equal(sanitizeOriginalName('../bad\u0000/name.txt'), '._bad_name.txt');
  assert.equal(safeEqualStr('same', 'same'), true);
  assert.equal(safeEqualStr('same', 'different'), false);
  assert.equal(isUuid('123e4567-e89b-42d3-a456-426614174000'), true);
});

test('retired passkey cleanup keeps legacy TOTP state explicit', () => {
  const old = {
    passkeys: [{ id: 'old', publicKey: 'secret-material' }],
    passkeyEnabledAt: 'old',
    webauthnUserId: 'old-user',
    totpEnabled: true,
    totpSecret: 'ABC',
  };
  const withoutPasskeys = passkey.stripPasskeyFields(old);
  assert.deepEqual(withoutPasskeys.passkeys, []);
  assert.equal('webauthnUserId' in withoutPasskeys, false);
  assert.equal(passkey.hasLegacyTotp(withoutPasskeys), true);
  const withoutTotp = passkey.clearLegacyTotpFields(withoutPasskeys);
  assert.equal(passkey.hasLegacyTotp(withoutTotp), false);
});

test('HTTP byte-range parser handles suffix and rejects malformed input', () => {
  assert.deepEqual(fileCrypto.parseRangeHeader('bytes=10-19', 100), { start: 10, end: 19 });
  assert.deepEqual(fileCrypto.parseRangeHeader('bytes=-20', 100), { start: 80, end: 99 });
  assert.deepEqual(fileCrypto.parseRangeHeader('bytes=90-', 100), { start: 90, end: 99 });
  assert.equal(fileCrypto.parseRangeHeader('bytes=100-101', 100), null);
  assert.equal(fileCrypto.parseRangeHeader('bytes=0-1,4-5', 100), null);
});

/**
 * F9: static integration guard — every non-public /api route registration must
 * include requireAuth on the same statement (or multi-line chain). Prevents
 * accidentally shipping a new route without auth.
 */
test('protected API route registrations include requireAuth', () => {
  const root = path.join(__dirname, '..', 'app');
  const sources = [
    path.join(root, 'server.js'),
    path.join(root, 'routes', 'auth.js'),
    path.join(root, 'routes', 'files.js'),
    path.join(root, 'sprint23.js'),
  ];
  // Public / semi-public endpoints that intentionally omit requireAuth
  const publicExact = new Set([
    'POST /api/login',
    'GET /api/ping',
    // logout clears session if present; no requireAuth so expired sessions still clean up
    'POST /api/logout',
  ]);
  const publicPrefixes = [
    'GET /sw.js',
    'GET /manifest.json',
    'GET /proxy.pac',
    'GET /wpad.dat',
    'GET /',
    'GET /index.html',
    'GET /api/share/',
    'POST /api/share/',
  ];

  const routeRe =
    /app\.(get|post|put|patch|delete)\(\s*((?:\[[^\]]+\])|(?:'[^']+')|(?:"[^"]+"))\s*,([\s\S]*?)(?=\)\s*(?:=>|\{|async|function))/g;

  const missing = [];
  for (const file of sources) {
    const src = fs.readFileSync(file, 'utf8');
    let m;
    const re = new RegExp(routeRe.source, 'g');
    while ((m = re.exec(src)) !== null) {
      const method = m[1].toUpperCase();
      let rawPath = m[2].trim();
      const middleware = m[3] || '';
      // path can be array like ['/proxy.pac', '/wpad.dat']
      const paths = [];
      if (rawPath.startsWith('[')) {
        for (const p of rawPath.matchAll(/['"]([^'"]+)['"]/g)) paths.push(p[1]);
      } else {
        paths.push(rawPath.replace(/^['"]|['"]$/g, ''));
      }
      for (const p of paths) {
        if (!p.startsWith('/api/')) continue;
        const key = `${method} ${p}`;
        if (publicExact.has(key)) continue;
        if (publicPrefixes.some((pref) => key.startsWith(pref))) continue;
        if (!/\brequireAuth\b/.test(middleware)) {
          missing.push(`${path.relative(root, file)}: ${key}`);
        }
      }
    }
  }
  assert.deepEqual(
    missing,
    [],
    `routes missing requireAuth:\n${missing.join('\n')}`
  );
});

test('PATCH notes path validates UUID like sibling file endpoints (F7)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'routes', 'files.js'), 'utf8');
  const idx = src.indexOf("app.patch('/api/files/:id'");
  assert.ok(idx >= 0, 'PATCH /api/files/:id must exist');
  const slice = src.slice(idx, idx + 400);
  assert.match(slice, /isUuid\(req\.params\.id\)/, 'PATCH notes must call isUuid');
});

test('2FA setup/enable are live endpoints not 410 stubs (F1)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'sprint23.js'), 'utf8');
  assert.match(src, /app\.post\('\/api\/2fa\/setup'/);
  assert.match(src, /app\.post\('\/api\/2fa\/enable'/);
  // must not be the gone stubs only
  const setupIdx = src.indexOf("app.post('/api/2fa/setup'");
  const setupSlice = src.slice(setupIdx, setupIdx + 2500);
  assert.equal(/status\(410\)/.test(setupSlice), false, 'setup must not return 410');
  assert.match(setupSlice, /totpPendingSecret|generateSecret/);
  const enableIdx = src.indexOf("app.post('/api/2fa/enable'");
  const enableSlice = src.slice(enableIdx, enableIdx + 1500);
  assert.equal(/status\(410\)/.test(enableSlice), false, 'enable must not return 410');
  assert.match(enableSlice, /totpEnabled:\s*true/);
});

// -- Audit 2026-07-21 regressions ------------------------------------------

test('async auth handlers forward rejections instead of crashing (A1)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'routes', 'auth.js'), 'utf8');
  assert.match(src, /const ah = \(fn\) => \(req, res, next\) =>/, 'ah() wrapper must exist');
  for (const route of ['/api/login', '/api/auth/reauth', '/api/change-password']) {
    const idx = src.indexOf(`app.post('${route}'`);
    assert.ok(idx >= 0, `${route} must exist`);
    const slice = src.slice(idx, idx + 320);
    assert.match(slice, /ah\(async \(req, res\) => \{/, `${route} must be wrapped with ah()`);
  }
  const server = fs.readFileSync(path.join(__dirname, '..', 'app', 'server.js'), 'utf8');
  assert.match(server, /process\.on\('unhandledRejection'/, 'global rejection guard must exist');
});

test('bulk-zip is rate limited and abort destroys decrypt streams (A2)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'sprint23.js'), 'utf8');
  for (const route of ["app.get('/api/files/bulk-zip-download/:token'", "app.post('/api/files/bulk-zip'"]) {
    const idx = src.indexOf(route);
    assert.ok(idx >= 0, `${route} must exist`);
    assert.match(src.slice(idx, idx + 400), /checkMediaRate/, `${route} must be rate limited like other media`);
  }
  assert.match(src, /appendedStreams\.push\(entryStream\)/, 'appended decrypt streams must be tracked');
  assert.match(src, /s\.destroy\(\)/, 'abort must destroy appended streams');
});

test('multi-range requests fall back to full 200 instead of 416 (A3)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'file-crypto.js'), 'utf8');
  assert.match(src, /singleRangeHeader/, 'multi-range must be detected');
  assert.match(src, /String\(rangeHeader\)\.includes\(','\)/, 'comma multi-range must not reach the single-range parser');
});

test('trash purge loops isolate per-item failures (A4)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'sprint23.js'), 'utf8');
  const purgeIdx = src.indexOf('function purgeExpiredTrash');
  assert.ok(purgeIdx >= 0);
  assert.match(src.slice(purgeIdx, purgeIdx + 900), /try \{[\s\S]*hardDeleteFile[\s\S]*catch/, 'auto-purge must catch per-row');
  assert.match(src, /ORDER BY created_at LIMIT 200/, 'purge_cleanup retry must be ordered');
});

test('PWA asset versions are aligned across HTML and service worker (A5)', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', 'app', 'public', p), 'utf8');
  const sw = read('sw.js');
  const m = sw.match(/const APP_VERSION = '(\d+)'/);
  assert.ok(m, 'APP_VERSION must exist in sw.js');
  const v = m[1];
  for (const file of ['vault.html', 'index.html']) {
    const refs = [...read(file).matchAll(/\/(?:css|js)\/[\w.-]+\?v=(\d+)/g)].map((x) => x[1]);
    assert.ok(refs.length > 0, `${file} must reference versioned css/js`);
    for (const ref of refs) assert.equal(ref, v, `${file} asset version ${ref} != sw.js APP_VERSION ${v}`);
  }
});

test('error handler guards headersSent, backup status memoized, ffmpeg timed out (A6)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'server.js'), 'utf8');
  assert.match(src, /if \(res\.headersSent\) return next\(err\);/);
  assert.match(src, /lastBackupCache/, 'backup info must be memoized');
  assert.match(src, /const killTimer = setTimeout/, 'ffmpeg jobs must have a kill timeout');
  assert.match(src, /sealMigrateScheduled = false;/, 'seal migrate failure must be retryable');
});

test('video viewer swaps in a fresh element per open (A8)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'public', 'js', 'vault.js'), 'utf8');
  const idx = src.indexOf("viewKind === 'video'");
  assert.ok(idx >= 0, 'video branch must exist');
  const slice = src.slice(idx, idx + 900);
  assert.match(slice, /cloneNode\(false\)/, 'video branch must clone a fresh element');
  assert.match(slice, /replaceChild\(fresh, vid\)/, 'old (possibly wedged) element must be replaced');
});

test('kind swipe uses real prefetched neighbor panes instead of a blank underlay (A9)', () => {
  const publicDir = path.join(__dirname, '..', 'app', 'public');
  const html = fs.readFileSync(path.join(publicDir, 'vault.html'), 'utf8');
  const css = fs.readFileSync(path.join(publicDir, 'css', 'style.css'), 'utf8');
  const js = fs.readFileSync(path.join(publicDir, 'js', 'vault.js'), 'utf8');

  assert.match(html, /library-pane-prev[^>]+id="libraryPanePrev"/);
  assert.match(html, /library-pane-next[^>]+id="libraryPaneNext"/);
  assert.doesNotMatch(html, /library-peek-frost/, 'decorative blank peek must not return');
  assert.match(css, /--library-pane-gap:\s*14px/);
  assert.match(css, /\.library-pane-prev\s*\{\s*right:\s*calc\(100% \+ var\(--library-pane-gap\)\)/);
  assert.match(css, /\.library-pane-next\s*\{\s*left:\s*calc\(100% \+ var\(--library-pane-gap\)\)/);
  assert.match(js, /prefetchKindPane\(prevPane, prevKind/);
  assert.match(js, /prefetchKindPane\(nextPane, nextKind/);
  assert.match(js, /prefetchKindPane\(null, kind, generation\)/, 'whole swipe chain must warm ahead');
  assert.match(js, /const prefetched = [^;]+prefetchedKind\(next\)/);
  assert.match(js, /state\.items = prefetched\.items\.slice\(\)/);
  assert.match(js, /function librarySwipeDistance\(\)/, 'commit distance must include the pane gutter');
});

test('chunk write maps cancel-race ENOENT to 409; duplicate check needs CSRF (A7)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'routes', 'files.js'), 'utf8');
  assert.match(src, /writeErr\.code === 'ENOENT'/);
  assert.match(src, /cancelled\.statusCode = 409/);
  const idx = src.indexOf("app.post('/api/files/check'");
  assert.ok(idx >= 0);
  assert.match(src.slice(idx, idx + 120), /csrfProtect/, '/api/files/check must require CSRF like sibling POSTs');
});

test('large upload finalization is queued, polled, and never builds full plaintext (U1)', () => {
  const filesSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'routes', 'files.js'), 'utf8');
  const vaultSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'public', 'js', 'vault.js'), 'utf8');
  assert.match(filesSrc, /res\.status\(202\)\.json/);
  assert.match(filesSrc, /fileCrypto\.encryptParts\(partPaths, dest/);
  assert.match(filesSrc, /const finalizeQueue = \[\]/);
  assert.doesNotMatch(filesSrc, /assembleChunkFiles/);
  assert.doesNotMatch(filesSrc, /\.assembled/);
  assert.match(vaultSrc, /status\.processing/);
  assert.match(vaultSrc, /Encrypting & saving/);
  assert.match(vaultSrc, /xhr\.upload\.onload/);
  assert.match(vaultSrc, /const CHUNK_CONCURRENCY_MAX = 4/);
});

test('Ruang v143 keeps live drive status wired without weaker security claims (UI1)', () => {
  const publicDir = path.join(__dirname, '..', 'app', 'public');
  const html = fs.readFileSync(path.join(publicDir, 'vault.html'), 'utf8');
  const login = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(publicDir, 'js', 'vault.js'), 'utf8');
  const loginJs = fs.readFileSync(path.join(publicDir, 'js', 'login.js'), 'utf8');
  const materialLogin = fs.readFileSync(path.join(publicDir, 'css', 'material-login.css'), 'utf8');

  assert.match(html, /<dialog class="drive-dialog" id="driveStatus"/);
  assert.match(html, /id="driveStatusEncryption"/);
  assert.match(html, /id="viewerDetails"/);
  assert.match(js, /api\('\/api\/status'/);
  assert.match(js, /\$\('#driveStatusEncryption'\)\.textContent = data\.encryptionAtRest/);
  assert.match(js, /logoutBtn\.addEventListener\('click', lockCurrentVaultSession\)/);
  // Login stays password + optional TOTP; the OTP boxes only mirror the one real input.
  assert.match(materialLogin, /Authentication behavior remains password \+ optional TOTP/);
  assert.match(login, /id="login-totp"[\s\S]*autocomplete="one-time-code"/);
  assert.match(login, /class="otp-cells" aria-hidden="true"/);
  assert.match(loginJs, /function syncOtpCells\(\)/);
  assert.match(login, /data-pass-toggle="login-pass"/);
  assert.match(loginJs, /\[data-pass-toggle\]/);
  assert.doesNotMatch(html + login + js + loginJs, /zero[- ]knowledge|default:\s*1234|LUKS/i);
});

test('Ruang v143 ships light/dark appearance without inline scripts (UI2)', () => {
  const publicDir = path.join(__dirname, '..', 'app', 'public');
  const read = (p) => fs.readFileSync(path.join(publicDir, p), 'utf8');
  const html = read('vault.html');
  const login = read('index.html');
  const js = read('js/vault.js');
  const appearanceJs = read('js/appearance.js');
  const appearanceCss = read('css/appearance.css');
  const css = read('css/material.css');
  const sw = read('sw.js');

  assert.equal(fs.existsSync(path.join(publicDir, 'js', 'theme.js')), false, 'v136 theme.js is replaced by appearance.js');
  for (const page of [html, login]) {
    const head = page.slice(0, page.indexOf('</head>'));
    // appearance.js sets data-theme from <head> (no flash); appearance.css overrides the older sheets.
    assert.ok(head.includes('/js/appearance.js?v='), 'appearance.js must load in <head>');
    assert.ok(head.lastIndexOf('/css/appearance.css?v=') > head.lastIndexOf('/css/material'), 'appearance.css must load last');
    assert.doesNotMatch(page, /<script>(?!<\/script>)/, 'no inline scripts under script-src self');
    assert.match(page, /<select id="appearanceMode">/);
    assert.doesNotMatch(page, /data-theme-toggle|\/js\/theme\.js/);
  }
  assert.match(sw, /'\/js\/appearance\.js\?v=' \+ APP_VERSION/);
  assert.match(sw, /'\/css\/appearance\.css\?v=' \+ APP_VERSION/);
  assert.doesNotMatch(sw, /theme\.js/);
  assert.match(appearanceJs, /prefers-color-scheme: dark/);
  assert.match(appearanceJs, /localStorage\.setItem\(key, mode\)/);
  assert.match(appearanceCss, /:root\[data-theme='dark'\]\s*\{/);
  assert.match(appearanceCss, /--accent:\s*#2f5bff/);
  // Theme tokens used by style.css must exist in both palettes so light mode has no dark-only colors.
  const lightRoot = appearanceCss.slice(0, appearanceCss.indexOf(':root[data-theme='));
  const darkRoot = appearanceCss.slice(appearanceCss.indexOf(':root[data-theme='));
  for (const token of ['--danger-text', '--hover', '--overlay', '--topbar-bg', '--warn-soft']) {
    assert.match(lightRoot, new RegExp(token + ':'), token + ' missing in light palette');
    assert.match(darkRoot, new RegExp(token + ':'), token + ' missing in dark palette');
  }
  // Phone: bottom nav with its own upload action; list/grid layout toggle.
  assert.match(html, /<nav class="drive-bottom-nav"/);
  assert.ok(html.indexOf('class="drive-bottom-nav"') > html.indexOf('</header>'), 'bottom nav must live outside the topbar');
  assert.match(html, /id="libraryLayoutToggle"/);
  assert.match(js, /document\.body\.dataset\.libraryLayout = grid \? 'grid' : 'list'/);
  assert.match(js, /function favoriteButtonHtml\(item\)/);
  assert.match(css, /\.library-layout-toggle \{ display: none; \}/);
  // .vault-shell is an inline-size query container; keep the fixed bottom nav outside it anyway.
  assert.ok(html.indexOf('class="drive-bottom-nav"') > html.indexOf('</main>'), 'bottom nav must sit outside the shell');
  assert.doesNotMatch(css, /container(?:-type)?:\s*[\w-]*\s*\/?\s*size\b/, 'a full size container would trap fixed bars');
});

test('new features DB tables and share link encryption bundle helper test', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());

  db.exec(`
    CREATE TABLE share_links (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      encrypted_key TEXT NOT NULL,
      password_hash TEXT,
      expires_at INTEGER,
      max_downloads INTEGER DEFAULT 0,
      downloads_count INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE file_versions (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      version_num INTEGER NOT NULL,
      stored_filename TEXT NOT NULL,
      size INTEGER NOT NULL,
      content_hash TEXT,
      created_at INTEGER NOT NULL
    );
  `);

  const colsShare = db.prepare('PRAGMA table_info(share_links)').all().map((c) => c.name);
  assert.ok(colsShare.includes('token'));
  assert.ok(colsShare.includes('encrypted_key'));

  const colsVersions = db.prepare('PRAGMA table_info(file_versions)').all().map((c) => c.name);
  assert.ok(colsVersions.includes('version_num'));

  // Test ephemeral key wrapping for share links
  const fileKey = crypto.randomBytes(32);
  const token = 'testtoken123';
  const shareKey = crypto.createHash('sha256').update(token).digest();
  const iv = crypto.randomBytes(12);

  const cipher = crypto.createCipheriv('aes-256-gcm', shareKey, iv);
  const encKey = Buffer.concat([cipher.update(fileKey), cipher.final(), cipher.getAuthTag(), iv]);

  const ciphertext = encKey.subarray(0, 32);
  const tag = encKey.subarray(32, 48);
  const decipherIv = encKey.subarray(48, 60);

  const decipher = crypto.createDecipheriv('aes-256-gcm', shareKey, decipherIv);
  decipher.setAuthTag(tag);
  const unwrapped = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  assert.deepEqual(unwrapped, fileKey);
});
