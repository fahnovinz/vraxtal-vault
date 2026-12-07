'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const sharp = require('sharp');
const compression = require('compression');
const { v4: uuidv4 } = require('uuid');
const SqliteSessionStore = require('./sqlite-session-store');
const { mountSprint23 } = require('./sprint23');
const { verifyTotp, verifyAndConsumeTotp } = require('./totp');
const { createFileCrypto } = require('./file-crypto');
const keyWrap = require('./key-wrap');
// ARCH-01 modules
const {
  isUuid,
  sanitizeOriginalName,
  safeEqualStr,
  safeVaultPath,
  createCsrf,
  createSecretsLock,
  ipNetworkKey,
  clientIpFromRequest,
  createTrustedDevice,
} = require('./lib/security');
const { PHOTO_TYPES, VIDEO_TYPES, classifyFile, isAllowed, sniffFileMagic } = require('./lib/classify');
const { mountAuthRoutes } = require('./routes/auth');
const { mountFilesRoutes } = require('./routes/files');
const { mountAccounts } = require('./lib/accounts');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3002);
const IS_PROD = process.env.NODE_ENV === 'production';
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1' || process.env.BRANKAS_HTTPS === '1' || IS_PROD;
const BCRYPT_ROUNDS = 14; // keep in sync with setup-secrets-vps.sh
const MIN_PASSWORD_LEN = 12;

function createVaultApp({ dataDir: DATA_DIR, username, quotaBytes = 0, turnstile, authGate, rememberAccount }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  const fileCrypto = createFileCrypto();
  const FILES_DIR = path.join(DATA_DIR, 'files');
  const THUMB_DIR = path.join(DATA_DIR, 'thumbs');
  const STAGING_DIR = path.join(DATA_DIR, 'staging');
  const SECRETS_PATH = path.join(DATA_DIR, 'secrets.json');
  const DB_PATH = path.join(DATA_DIR, 'brankas.db');
  const sessionCookieName = quotaBytes ? `${COOKIE_SECURE ? '__Host-' : ''}brankas.drive.${username}.sid` : 'brankas.sid';
  const sessionCookieOptions = { path: '/', httpOnly: true, secure: COOKIE_SECURE, sameSite: 'strict' };
  const trustedDevice = createTrustedDevice({
    cookieName: `${COOKIE_SECURE ? '__Host-' : ''}brankas.${quotaBytes ? `drive.${username}.` : ''}trusted`,
    secure: COOKIE_SECURE,
    getKey: () => secrets?.sessionSecret,
    scope: username,
  });
  const prefix = `/drive/${username}`;
  const loginUrl = `${prefix}/`;
  const configuredMaxFileSize = Number(process.env.MAX_FILE_SIZE || 500 * 1024 * 1024);
  const MAX_FILE_SIZE = quotaBytes ? Math.min(quotaBytes, configuredMaxFileSize) : configuredMaxFileSize;
  const MAX_FILES_PER_REQUEST = Number(process.env.MAX_FILES_PER_REQUEST || 100);
  const directUploadMaxBytes = Math.min((quotaBytes ? 6 : 32) * 1024 * 1024, MAX_FILE_SIZE);
  // Larger chunks = fewer HTTP round-trips through Cloudflare Tunnel (smoother net graph)
  const MAX_CHUNK_SIZE = Number(process.env.MAX_CHUNK_SIZE || 6 * 1024 * 1024); // 6 MB per chunk
  const STAGING_TTL_MS = 24 * 60 * 60 * 1000;
  // Loose decrypt/zip temps can be huge — prune much sooner than full upload dirs
  const STAGING_TEMP_TTL_MS = Number(process.env.STAGING_TEMP_TTL_MS || 2 * 60 * 60 * 1000);
  // Destructive ops (purge) need recent password/login within this window
  const REAUTH_MAX_AGE_MS = Number(process.env.REAUTH_MAX_AGE_MS || 15 * 60 * 1000);

  for (const dir of [DATA_DIR, FILES_DIR, THUMB_DIR, STAGING_DIR]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* ignore on non-posix */
    }
  }

  const { generateCsrfToken, csrfProtect } = createCsrf();
  const withSecretsLock = createSecretsLock();
  // SEC-C: media rate limit is SQLite-backed (checkMediaRateDb defined after db init)

  function stagingPath(uploadId) {
    return path.join(STAGING_DIR, uploadId);
  }

  function readStagingMeta(uploadId) {
    const p = path.join(stagingPath(uploadId), 'meta.json');
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  }

  function listReceivedChunks(uploadId) {
    const dir = stagingPath(uploadId);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((n) => /^\d+\.part$/.test(n))
      .map((n) => parseInt(n, 10))
      .filter((n) => !Number.isNaN(n))
      .sort((a, b) => a - b);
  }

  /**
   * Async chunk write (no fsync). Sync multi-MB writeFile blocked the event loop
   * under parallel uploads → Cloudflare origin RST. Atomic rename keeps .tmp out
   * of listReceivedChunks until complete.
   */
  async function writeChunkPart(dir, index, buffer) {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const finalPath = path.join(dir, `${index}.part`);
    const tmpPath = path.join(
      dir,
      `${index}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.part.tmp`
    );
    try {
      await fs.promises.writeFile(tmpPath, buffer, { flag: 'wx', mode: 0o600 });
      await fs.promises.rename(tmpPath, finalPath);
    } finally {
      try {
        await fs.promises.unlink(tmpPath);
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;
      }
    }
    // yield so other concurrent chunk requests get the event loop on 1 vCPU
    await new Promise((r) => setImmediate(r));
  }

  /**
   * Low-priority post-upload work (seal / hash / thumb).
   * Yields between jobs so concurrent chunk uploads keep the event loop free
   * - prevents the sawtooth network pattern (burst then long idle while encrypting).
   */
  const postUploadQueue = [];
  let postUploadActive = 0;
  const POST_UPLOAD_CONCURRENCY = Math.max(1, Number(process.env.POST_UPLOAD_CONCURRENCY || 1));

  function enqueuePostUpload(fn) {
    postUploadQueue.push(fn);
    pumpPostUpload();
  }

  function pumpPostUpload() {
    while (postUploadActive < POST_UPLOAD_CONCURRENCY && postUploadQueue.length > 0) {
      const job = postUploadQueue.shift();
      postUploadActive += 1;
      Promise.resolve()
        .then(() => job())
        .catch((err) => console.warn('post-upload job:', err && err.message ? err.message : err))
        .finally(() => {
          postUploadActive -= 1;
          // brief yield so inbound HTTP (next chunks) get CPU time on 1 vCPU
          setTimeout(pumpPostUpload, 30);
        });
    }
  }

  function rmStaging(uploadId) {
    const dir = stagingPath(uploadId);
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmdirSync(dir);
    } catch {
      /* ignore */
    }
  }

  // Bersihkan staging usang (upload putus / ditinggal) + temp decrypt/zip
  setInterval(() => {
    try {
      if (!fs.existsSync(STAGING_DIR)) return;
      const now = Date.now();
      for (const name of fs.readdirSync(STAGING_DIR)) {
        const full = path.join(STAGING_DIR, name);
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          if (now - st.mtimeMs > STAGING_TTL_MS) rmStaging(name);
          continue;
        }
        // loose temps: dec-*, zip-*, *.assembled, *.tmp — short TTL (perf + disk)
        if (
          isUuid(path.parse(name).name) ||
          /^(dec-|zip-)/.test(name) ||
          name.endsWith('.assembled') ||
          name.endsWith('.tmp') ||
          name.endsWith('.bin') ||
          name.endsWith('.sealed')
        ) {
          if (now - st.mtimeMs > STAGING_TEMP_TTL_MS) {
            try {
              fs.unlinkSync(full);
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch (err) {
      console.warn('Staging cleanup:', err.message);
    }
  }, 30 * 60 * 1000).unref?.();

  function loadSecrets() {
    if (!fs.existsSync(SECRETS_PATH)) return null;
    try {
      return JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8'));
    } catch (err) {
      throw new Error(`secrets.json tidak valid atau tidak terbaca: ${err.message}`);
    }
  }

  function saveSecrets(next) {
    const dir = path.dirname(SECRETS_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(
      dir,
      `.secrets.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`
    );
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(next, null, 2), 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, SECRETS_PATH);
      fs.chmodSync(SECRETS_PATH, 0o600);
      try {
        const dirFd = fs.openSync(dir, 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        /* directory fsync is not available on every platform */
      }
    } catch (err) {
      if (fd != null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore cleanup error */
        }
      }
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore cleanup error */
      }
      throw err;
    }
  }

  function stripPlainDataKey(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const out = { ...obj };
    delete out.dataKey;
    return out;
  }

  function saveSecretsAndReload(next) {
    // Never persist plaintext dataKey once wrapping is in use (or after migration)
    const toSave = stripPlainDataKey(next);
    if (keyWrap.hasWrappedKey(toSave) || keyWrap.hasWrappedKey(secrets)) {
      delete toSave.dataKey;
    }
    saveSecrets(toSave);
    secrets = toSave;
    // keep in-memory file key (unlocked session) - do not clear on 2FA/settings save
    return secrets;
  }

  let sealMigrateScheduled = false;
  function scheduleSealMigrate() {
    if (sealMigrateScheduled || !fileCrypto.hasFileKey()) return;
    sealMigrateScheduled = true;
    // Defer well after login redirect so /vault + assets load first (1 vCPU)
    setTimeout(() => {
      (async () => {
        try {
          // yield event loop before heavy disk walk
          await new Promise((r) => setImmediate(r));
          console.log('Sealing existing vault files (at-rest encryption migrate)...');
          const a = await fileCrypto.migrateDirectory(FILES_DIR);
          await new Promise((r) => setImmediate(r));
          const b = await fileCrypto.migrateDirectory(THUMB_DIR);
          console.log(
            `Seal migrate done: files sealed=${a.sealed} skip=${a.skipped} err=${a.errors}; thumbs sealed=${b.sealed} skip=${b.skipped} err=${b.errors}`
          );
        } catch (err) {
          console.warn('Seal migrate error:', err.message);
          // Allow the next login to re-schedule a failed/partial migrate —
          // otherwise remaining legacy plaintext files never get sealed.
          sealMigrateScheduled = false;
        }
      })();
    }, 15000).unref?.();
  }

  /**
   * Unlock file crypto with login password (key-wrap).
   * - Wrapped key on disk -> unwrap into memory only
   * - Legacy plaintext dataKey -> wrap with password, delete plain from disk
   * - No key yet -> generate, wrap, save
   */
  async function unlockVaultWithPassword(password) {
    if (!secrets) secrets = loadSecrets();
    if (!secrets) throw new Error('secrets.json missing');

    let dataKeyBuf;

    if (keyWrap.hasWrappedKey(secrets)) {
      dataKeyBuf = await keyWrap.unwrapDataKey(password, secrets);
    } else if (keyWrap.hasLegacyPlainDataKey(secrets)) {
      dataKeyBuf = fileCrypto.keyFromDataKeyHex(secrets.dataKey);
      const wrapped = await keyWrap.wrapDataKey(password, dataKeyBuf);
      const next = {
        ...secrets,
        ...wrapped,
        dataKeyWrappedAt: new Date().toISOString(),
      };
      delete next.dataKey;
      saveSecrets(next);
      secrets = next;
      console.log('Migrated plaintext dataKey -> password-wrapped (at rest)');
    } else {
      dataKeyBuf = crypto.randomBytes(32);
      const wrapped = await keyWrap.wrapDataKey(password, dataKeyBuf);
      const next = {
        ...secrets,
        ...wrapped,
        dataKeyCreatedAt: new Date().toISOString(),
        dataKeyWrappedAt: new Date().toISOString(),
      };
      delete next.dataKey;
      saveSecrets(next);
      secrets = next;
      console.log('Created new dataKey (password-wrapped)');
    }

    // SEC-A: silently upgrade wrap from v1→v2 while password is known
    if (keyWrap.needsWrapUpgrade && keyWrap.needsWrapUpgrade(secrets)) {
      try {
        const upgraded = await keyWrap.wrapDataKey(password, dataKeyBuf);
        const next = stripPlainDataKey({
          ...secrets,
          ...upgraded,
          dataKeyWrappedAt: new Date().toISOString(),
          dataKeyWrapUpgradedAt: new Date().toISOString(),
        });
        saveSecrets(next);
        secrets = next;
        console.log('Upgraded dataKey wrap scrypt N=65536 (v2)');
      } catch (err) {
        console.warn('wrap upgrade deferred:', err.message);
      }
    }

    fileCrypto.setFileKey(dataKeyBuf);
    dataKeyBuf.fill(0);
    if (!quotaBytes) scheduleSealMigrate();
    return true;
  }

  async function verifyVaultPassword(password, snapshot) {
    if (!(await bcrypt.compare(password, snapshot?.passwordHash || ''))) return false;
    if (!keyWrap.hasWrappedKey(snapshot)) return true;
    try {
      const key = await keyWrap.unwrapDataKey(password, snapshot);
      key.fill(0);
      return true;
    } catch {
      return false;
    }
  }

  async function rewrapDataKeyWithNewPassword(currentPassword, newPassword, snapshot) {
    const dataKeyBuf = keyWrap.hasWrappedKey(snapshot)
      ? await keyWrap.unwrapDataKey(currentPassword, snapshot)
      : fileCrypto.getFileKeyCopy();
    if (!dataKeyBuf) throw new Error('No file encryption key to re-wrap');
    try {
      return await keyWrap.wrapDataKey(newPassword, dataKeyBuf);
    } finally {
      dataKeyBuf.fill(0);
    }
  }


  function initDb() {
    const db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    db.pragma('secure_delete = FAST');
    db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'document',
        notes TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        window_start INTEGER NOT NULL,
        locked_until INTEGER
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL DEFAULT (datetime('now')),
        ip TEXT,
        action TEXT NOT NULL,
        detail TEXT DEFAULT '',
        file_id TEXT
      );

      CREATE TABLE IF NOT EXISTS totp_used (
        code_hash TEXT PRIMARY KEY,
        used_at INTEGER NOT NULL
      );
    `);

    // migrate older DBs without kind column
    const cols = db.prepare('PRAGMA table_info(files)').all().map((c) => c.name);
    if (!cols.includes('kind')) {
      db.exec(`ALTER TABLE files ADD COLUMN kind TEXT NOT NULL DEFAULT 'document'`);
    }
    if (!cols.includes('seal_version')) {
      db.exec('ALTER TABLE files ADD COLUMN seal_version INTEGER');
    }
    if (!cols.includes('pinned')) {
      db.exec(`ALTER TABLE files ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
    }

    // PERF-04 indexes
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_files_kind ON files(kind);
      CREATE INDEX IF NOT EXISTS idx_files_created ON files(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_files_kind_created ON files(kind, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_files_name_size ON files(original_name, size);
      CREATE INDEX IF NOT EXISTS idx_files_pinned ON files(pinned, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);
      CREATE INDEX IF NOT EXISTS idx_totp_used_at ON totp_used(used_at);
    `);

    return db;
  }

  function audit(ip, action, detail, fileId) {
    try {
      db.prepare(
        `INSERT INTO audit_log (ip, action, detail, file_id) VALUES (?, ?, ?, ?)`
      ).run(String(ip || '').slice(0, 64), action, String(detail || '').slice(0, 500), fileId || null);
    } catch (err) {
      console.warn('audit log failed:', err.message);
    }
  }

  let secrets = loadSecrets();
  const db = initDb();
  /** Populated when Sprint 2/3 routes are mounted (FTS, hash, tags helpers). */
  let sprintHelpers = null;

  // Retired passkey fields are ignored, not rewritten during boot. Secrets are
  // only mutated by an explicit authenticated settings action.

  // File key is NOT loaded at boot - unlocked only after successful login (key-wrap).
  if (secrets && keyWrap.hasLegacyPlainDataKey(secrets) && !keyWrap.hasWrappedKey(secrets)) {
    console.warn(
      'PERINGATAN: dataKey masih plain di secrets.json - akan di-wrap otomatis saat login berikutnya'
    );
  }
  if (secrets && keyWrap.hasWrappedKey(secrets)) {
    console.log('File encryption: password-wrapped dataKey (locked until login)');
  }

  // SEC-15: short sliding idle session (default 5 minutes - auto-logout if away)
  const SESSION_MAX_AGE_MS = Number(process.env.SESSION_MAX_AGE_MS || 5 * 60 * 1000);
  // FITUR-10: absolute max session age even if user stays active (default 8h)
  const SESSION_ABSOLUTE_MS = Number(
    process.env.SESSION_ABSOLUTE_MS || 8 * 60 * 60 * 1000
  );
  const LOGIN_MAX_ATTEMPTS = 8;
  // F3: high global cap — per-IP remains the real brute-force control; global is a safety net
  // only (distributed multi-IP lockout of the owner is the trade-off we raised against).
  const LOGIN_GLOBAL_MAX_ATTEMPTS = Number(process.env.LOGIN_GLOBAL_MAX_ATTEMPTS || 400);
  const LOGIN_WINDOW_MS = 15 * 60 * 1000;
  const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
  // SEC-D: stricter TOTP attempts after password OK
  const TOTP_MAX_ATTEMPTS = 5;
  const TOTP_GLOBAL_MAX_ATTEMPTS = Number(process.env.TOTP_GLOBAL_MAX_ATTEMPTS || 100);
  const TOTP_WINDOW_MS = 10 * 60 * 1000;
  const TOTP_LOCKOUT_MS = 15 * 60 * 1000;
  const NOTES_MAX_LEN = 2000; // SEC-08
  const BACKUPS_DIR = path.join(__dirname, 'backups');

  function getClientIp(req) {
    // SEC-10: only trust CF headers when request is from local cloudflared
    return clientIpFromRequest(req);
  }

  // Rate-limit buckets: IPv6 collapses to /64 so one host cannot rotate addresses.
  function rateIp(ip) {
    return ipNetworkKey(ip) || String(ip || 'unknown');
  }

  function deviceBucket(deviceId) {
    return `login:device:${crypto.createHash('sha256').update(String(deviceId)).digest('hex').slice(0, 32)}`;
  }

  // SEC-04: persistent rate limits in SQLite
  function checkRateLimit(key, windowMs, maxAttempts, label) {
    const now = Date.now();
    const row = db.prepare('SELECT * FROM rate_limits WHERE key = ?').get(key);
    if (!row) return { ok: true };
    if (row.locked_until && row.locked_until > now) {
      const mins = Math.ceil((row.locked_until - now) / 60000);
      return { ok: false, error: `${label} Coba lagi dalam ${mins} menit.` };
    }
    if (row.window_start < now - windowMs) {
      db.prepare('DELETE FROM rate_limits WHERE key = ?').run(key);
      return { ok: true };
    }
    if (row.count >= maxAttempts) return { ok: false, error: `${label} Coba lagi nanti.` };
    return { ok: true };
  }

  function recordRateLimitFail(key, windowMs, maxAttempts, lockoutMs) {
    const now = Date.now();
    const row = db.prepare('SELECT * FROM rate_limits WHERE key = ?').get(key);
    if (!row || row.window_start < now - windowMs) {
      db.prepare(
        `INSERT INTO rate_limits (key, count, window_start, locked_until) VALUES (?, 1, ?, NULL)
         ON CONFLICT(key) DO UPDATE SET count=1, window_start=excluded.window_start, locked_until=NULL`
      ).run(key, now);
      return;
    }
    const count = row.count + 1;
    const locked = count >= maxAttempts ? now + lockoutMs : null;
    db.prepare('UPDATE rate_limits SET count = ?, locked_until = ? WHERE key = ?').run(
      count,
      locked,
      key
    );
  }

  /**
   * opts.deviceId: verified trusted-device id (signed cookie from an earlier full
   * login). Such a browser is checked against its own bucket instead of the
   * global one, so a distributed flood cannot lock the owner out.
   */
  function checkLoginRate(ip, opts = {}) {
    const perIp = checkRateLimit(
      `login:${rateIp(ip)}`,
      LOGIN_WINDOW_MS,
      LOGIN_MAX_ATTEMPTS,
      'Terlalu banyak percobaan.'
    );
    if (!perIp.ok) return perIp;
    if (opts.deviceId) {
      return checkRateLimit(
        deviceBucket(opts.deviceId),
        LOGIN_WINDOW_MS,
        LOGIN_MAX_ATTEMPTS,
        'Terlalu banyak percobaan.'
      );
    }
    return checkRateLimit(
      'login:global',
      LOGIN_WINDOW_MS,
      LOGIN_GLOBAL_MAX_ATTEMPTS,
      'Terlalu banyak percobaan login global.'
    );
  }

  function recordLoginFail(ip, opts = {}) {
    recordRateLimitFail(`login:${rateIp(ip)}`, LOGIN_WINDOW_MS, LOGIN_MAX_ATTEMPTS, LOGIN_LOCKOUT_MS);
    if (opts.deviceId) {
      recordRateLimitFail(deviceBucket(opts.deviceId), LOGIN_WINDOW_MS, LOGIN_MAX_ATTEMPTS, LOGIN_LOCKOUT_MS);
    }
    recordRateLimitFail(
      'login:global',
      LOGIN_WINDOW_MS,
      LOGIN_GLOBAL_MAX_ATTEMPTS,
      LOGIN_LOCKOUT_MS
    );
  }

  function clearLoginFails(ip, opts = {}) {
    db.prepare('DELETE FROM rate_limits WHERE key = ?').run(`login:${rateIp(ip)}`);
    if (opts.deviceId) db.prepare('DELETE FROM rate_limits WHERE key = ?').run(deviceBucket(opts.deviceId));
    // Successful auth also eases global bucket so a real owner is not stuck after noisy probes
    db.prepare('DELETE FROM rate_limits WHERE key = ?').run('login:global');
  }

  function checkTotpRate(ip) {
    const perIp = checkRateLimit(
      `totp:${rateIp(ip)}`,
      TOTP_WINDOW_MS,
      TOTP_MAX_ATTEMPTS,
      'Terlalu banyak percobaan 2FA.'
    );
    if (!perIp.ok) return perIp;
    return checkRateLimit(
      'totp:global',
      TOTP_WINDOW_MS,
      TOTP_GLOBAL_MAX_ATTEMPTS,
      'Terlalu banyak percobaan 2FA global.'
    );
  }

  function recordTotpFail(ip) {
    recordRateLimitFail(`totp:${rateIp(ip)}`, TOTP_WINDOW_MS, TOTP_MAX_ATTEMPTS, TOTP_LOCKOUT_MS);
    recordRateLimitFail(
      'totp:global',
      TOTP_WINDOW_MS,
      TOTP_GLOBAL_MAX_ATTEMPTS,
      TOTP_LOCKOUT_MS
    );
  }

  function clearTotpFails(ip) {
    db.prepare('DELETE FROM rate_limits WHERE key = ?').run(`totp:${rateIp(ip)}`);
    db.prepare('DELETE FROM rate_limits WHERE key = ?').run('totp:global');
  }

  /** SEC-C: media rate limit in SQLite (survives restart).
   * Progressive video fires many Range GETs — count those under a higher bucket so
   * swipe-to-next-video does not 429 and hang the player mid-session.
   */
  function checkMediaRateDb(req, res) {
    const sid = (req.sessionID || req.session?.id || getClientIp(req) || 'anon').toString();
    const isRange = !!(req.headers && req.headers.range);
    // Range streaming (video scrub/buffer) vs thumbs/full downloads
    const key = isRange ? `media-range:${sid}` : `media:${sid}`;
    const limit = isRange
      ? Number(process.env.MEDIA_RANGE_RATE_LIMIT || 5000)
      : Number(process.env.MEDIA_RATE_LIMIT || 800);
    const windowMs = 60 * 1000;
    const now = Date.now();
    try {
      const row = db.prepare('SELECT * FROM rate_limits WHERE key = ?').get(key);
      if (!row || row.window_start < now - windowMs) {
        db.prepare(
          `INSERT INTO rate_limits (key, count, window_start, locked_until) VALUES (?, 1, ?, NULL)
           ON CONFLICT(key) DO UPDATE SET count=1, window_start=excluded.window_start, locked_until=NULL`
        ).run(key, now);
        return true;
      }
      const count = row.count + 1;
      db.prepare('UPDATE rate_limits SET count = ? WHERE key = ?').run(count, key);
      if (count > limit) {
        res.status(429).json({ error: 'Terlalu banyak unduhan/preview. Coba lagi sebentar.' });
        return false;
      }
      return true;
    } catch (err) {
      console.warn('media rate:', err.message);
      // fail-closed: avoid unlimited media when rate DB is broken
      try {
        res.status(503).json({ error: 'Rate limit unavailable' });
      } catch {
        /* ignore */
      }
      return false;
    }
  }

  /** CODE-B: prune audit_log older than 90 days */
  function pruneAuditLog() {
    try {
      const info = db
        .prepare(`DELETE FROM audit_log WHERE ts < datetime('now', '-90 days')`)
        .run();
      if (info.changes > 0) {
        console.log(`Audit log pruned: ${info.changes} row(s) older than 90 days`);
      }
    } catch (err) {
      console.warn('audit prune:', err.message);
    }
  }

  let lastBackupCache = { at: 0, data: null };
  function getLastBackupInfo() {
    // /api/status polls this; reading every MANIFEST synchronously per request
    // blocks the 1-vCPU event loop, so memoize for 60s (backup runs daily).
    const now = Date.now();
    if (lastBackupCache.at && now - lastBackupCache.at < 60_000) {
      return lastBackupCache.data;
    }
    const data = readLastBackupInfo();
    lastBackupCache = { at: now, data };
    return data;
  }

  function readLastBackupInfo() {
    try {
      if (!fs.existsSync(BACKUPS_DIR)) return null;
      const dirs = fs
        .readdirSync(BACKUPS_DIR, { withFileTypes: true })
        .filter((d) => {
          if (!d.isDirectory() || !/^20\d{6}_\d{6}$/.test(d.name)) return false;
          const manifest = path.join(BACKUPS_DIR, d.name, 'MANIFEST.txt');
          try {
            return fs.readFileSync(manifest, 'utf8').includes('integrity_ok=yes');
          } catch {
            return false;
          }
        })
        .map((d) => d.name)
        .sort()
        .reverse();
      if (!dirs.length) return null;
      const latest = dirs[0];
      const full = path.join(BACKUPS_DIR, latest);
      const st = fs.statSync(full);
      const ageHours = (Date.now() - st.mtimeMs) / 3600000;
      return {
        timestamp: latest,
        mtime: st.mtime.toISOString(),
        ageHours: Math.round(ageHours * 10) / 10,
        warning: ageHours > 48,
      };
    } catch {
      return null;
    }
  }

  setInterval(() => {
    try {
      const cutoff = Date.now() - LOGIN_WINDOW_MS * 2;
      db.prepare(
        'DELETE FROM rate_limits WHERE window_start < ? AND (locked_until IS NULL OR locked_until < ?)'
      ).run(cutoff, Date.now());
      db.prepare('DELETE FROM totp_used WHERE used_at < ?').run(Date.now() - 120 * 1000);
    } catch {
      /* ignore */
    }
  }, 5 * 60 * 1000).unref?.();

  setInterval(pruneAuditLog, 6 * 60 * 60 * 1000).unref?.();
  setTimeout(pruneAuditLog, 20000).unref?.();

  // PERF-03: cache disk + vault dir stats (30s)
  let diskStatsCache = { at: 0, data: null };
  let vaultDiskCache = { at: 0, data: null };
  const STORAGE_CACHE_MS = 30_000;

  function getDiskStatsCached(targetPath) {
    const now = Date.now();
    if (diskStatsCache.data && now - diskStatsCache.at < STORAGE_CACHE_MS) {
      return diskStatsCache.data;
    }
    const data = getDiskStats(targetPath);
    diskStatsCache = { at: now, data };
    return data;
  }

  /** Invalidate storage caches after upload/delete so sidebar stays honest. */
  function invalidateStorageCaches() {
    diskStatsCache = { at: 0, data: null };
    vaultDiskCache = { at: 0, data: null };
  }

  app.use(compression());
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    // SEC-07
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
    if (COOKIE_SECURE) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    const challenge = turnstile && req.path === '/' ? ' https://challenges.cloudflare.com' : '';
    res.setHeader('Content-Security-Policy',
      `default-src 'self'; script-src 'self'${challenge}; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self'${challenge}; frame-ancestors 'self'; base-uri 'self'; form-action 'self'`);
    next();
  });

  app.use(express.json({ limit: '1mb', inflate: false }));

  const sessionStore = new SqliteSessionStore({ db, username, ttlMs: SESSION_MAX_AGE_MS });
  if (!secrets?.sessionSecret) {
    // MINOR-02: without a stable sessionSecret, every process restart invalidates all cookies
    console.warn(
      'PERINGATAN: sessionSecret hilang di secrets.json — session TIDAK stabil across restart (user harus login ulang setiap restart service)'
    );
  }

  app.use(
    session({
      name: sessionCookieName,
      secret: secrets?.sessionSecret || crypto.randomBytes(32).toString('hex'),
      resave: false,
      saveUninitialized: false,
      store: sessionStore,
      rolling: true, // sliding expiry on activity
      cookie: { ...sessionCookieOptions, maxAge: SESSION_MAX_AGE_MS },
    })
  );

  function stampSessionAuth(req) {
    if (!req.session) return;
    const now = Date.now();
    req.session.user = username;
    req.session.authAt = now;
    req.session.reauthAt = now;
    try {
      if (fileCrypto.hasFileKey() && typeof fileCrypto.getKeyGeneration === 'function') {
        req.session.keyGeneration = fileCrypto.getKeyGeneration();
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Step-up for destructive ops (purge). Login stamps reauthAt/authAt;
   * POST /api/auth/reauth refreshes reauthAt after password (+TOTP) check.
   */
  function requireRecentAuth(req, res, next) {
    if (!req.session?.user) {
      return res.status(401).json({ error: 'Belum login', unauthorized: true });
    }
    const authAt = Number(req.session.authAt || 0);
    const reauthAt = Number(req.session.reauthAt || 0);
    const freshest = Math.max(authAt, reauthAt);
    if (!freshest || Date.now() - freshest > REAUTH_MAX_AGE_MS) {
      return res.status(401).json({
        error: 'Konfirmasi password diperlukan untuk aksi ini',
        reauthRequired: true,
      });
    }
    return next();
  }

  function maybeClearVaultKeyAfterSessionEnd(generation) {
    const gen =
      generation ||
      (typeof fileCrypto.getKeyGeneration === 'function' ? fileCrypto.getKeyGeneration() : null);
    const clear = () => {
      try {
        if (typeof fileCrypto.clearFileKey === 'function') {
          const cleared = fileCrypto.clearFileKey(gen || undefined);
          if (cleared) sealMigrateScheduled = false;
        }
      } catch {
        /* ignore */
      }
    };
    if (gen && sessionStore && typeof sessionStore.countActiveForGeneration === 'function') {
      sessionStore.countActiveForGeneration(gen, SESSION_ABSOLUTE_MS, (err, n) => {
        if (!err && Number(n) === 0) clear();
      });
      return;
    }
    if (sessionStore && typeof sessionStore.length === 'function') {
      sessionStore.length((err, n) => {
        // length includes remaining sessions; 0 means we were last
        if (!err && Number(n) === 0) clear();
      });
      return;
    }
    clear();
  }

  function requireAuth(req, res, next) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (req.session?.user !== username) {
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({ error: 'Belum login' });
      }
      return res.redirect(req.baseUrl ? loginUrl : '/');
    }
    // FITUR-10: absolute session ceiling — destroy THIS session only.
    // Do NOT clear process-global data key if another valid session still holds it.
    if (SESSION_ABSOLUTE_MS > 0 && req.session.authAt) {
      const age = Date.now() - Number(req.session.authAt);
      if (age > SESSION_ABSOLUTE_MS) {
        const gen = req.session.keyGeneration || null;
        const finish = () => {
          if (req.path.startsWith('/api/')) {
            return res.status(401).json({
              error: 'Sesi berakhir — login ulang',
              expired: true,
              unauthorized: true,
            });
          }
        return res.redirect(req.baseUrl ? loginUrl : '/');
        };
        const afterDestroy = () => {
          maybeClearVaultKeyAfterSessionEnd(gen);
          finish();
        };
        if (req.session && typeof req.session.destroy === 'function') {
          return req.session.destroy(() => afterDestroy());
        }
        return afterDestroy();
      }
    }
    // Session valid but vault crypto locked (e.g. after process restart) -> re-login
    if (!fileCrypto.hasFileKey() || req.session.keyGeneration !== fileCrypto.getKeyGeneration()) {
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({
          error: 'Vault terkunci - login ulang',
          vaultLocked: true,
          unauthorized: true,
        });
      }
      return res.redirect(req.baseUrl ? loginUrl : '/');
    }
    return next();
  }

  setInterval(() => {
    if (fileCrypto.hasFileKey()) maybeClearVaultKeyAfterSessionEnd();
  }, 60000).unref();

  // VULN-02: write uploads to staging first; seal then move into FILES_DIR
  const storage = multer.diskStorage({
    destination: STAGING_DIR,
    filename(_req, file, cb) {
      const ext = path.extname(file.originalname).toLowerCase() || '';
      const safeExt = /^\.[a-z0-9]{1,10}$/i.test(ext) ? ext : '';
      cb(null, `${uuidv4()}${safeExt}`);
    },
  });

  const upload = multer({
    storage,
    limits: {
      fileSize: quotaBytes ? directUploadMaxBytes : MAX_FILE_SIZE,
      files: MAX_FILES_PER_REQUEST,
      fields: 20,
      parts: MAX_FILES_PER_REQUEST + 20,
    },
    fileFilter(_req, file, cb) {
      if (isAllowed(file.mimetype, file.originalname)) return cb(null, true);
      // User error (unsupported type) — respond 400, not a logged 500
      const err = new Error('Format tidak didukung. Hanya dokumen, foto, dan video.');
      err.statusCode = 400;
      cb(err);
    },
  });

  // Memory storage: body fields sudah lengkap saat handler jalan (lebih andal)
  const uploadChunk = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_CHUNK_SIZE + 64 * 1024,
      files: 1,
      fields: 20,
    },
  });

  const THUMB_SIZE = 280;
  const PREVIEW_SIZE = 1280;
  const THUMB_QUALITY = 72;
  const PREVIEW_QUALITY = 78;
  // VPS 1 vCPU: limit concurrent sharp/ffmpeg so event loop + API stay responsive
  const MEDIA_CONCURRENCY = Math.max(1, Number(process.env.MEDIA_CONCURRENCY || 1));
  const mediaQueue = [];
  let mediaActive = 0;

  function runMediaJob(fn) {
    return new Promise((resolve, reject) => {
      mediaQueue.push({ fn, resolve, reject });
      pumpMediaQueue();
    });
  }

  function pumpMediaQueue() {
    while (mediaActive < MEDIA_CONCURRENCY && mediaQueue.length > 0) {
      const job = mediaQueue.shift();
      mediaActive += 1;
      Promise.resolve()
        .then(() => job.fn())
        .then(job.resolve, job.reject)
        .finally(() => {
          mediaActive -= 1;
          pumpMediaQueue();
        });
    }
  }

  function fileReady(p) {
    try {
      return fs.existsSync(p) && fs.statSync(p).size > 0;
    } catch {
      return false;
    }
  }

  /** Resize cache: thumb (grid) & preview (lightbox) - jangan kirim original penuh. */
  async function ensureImageDerivative(srcPath, outPath, maxEdge, quality) {
    if (fileReady(outPath) && fileCrypto.isEncryptedFile(outPath)) return outPath;
    if (!fileCrypto.hasFileKey()) throw new Error('vault key unavailable');

    return runMediaJob(async () => {
      if (fileReady(outPath) && fileCrypto.isEncryptedFile(outPath)) return outPath;

      let plainSrc = srcPath;
      let decHandle = null;
      try {
        if (fileCrypto.hasFileKey() && fileCrypto.isEncryptedFile(srcPath)) {
          decHandle = await fileCrypto.openDecryptedTemp(srcPath, STAGING_DIR);
          plainSrc = decHandle.path;
        }

        const tmp = `${outPath}.${process.pid}.${Date.now()}.tmp.jpg`;
        const sealed = `${tmp}.sealed`;
        try {
          await sharp(plainSrc, {
            failOn: 'none',
            sequentialRead: true,
            // VPS ~1GB: cap decode size (was unlimited + 40MP — OOM risk)
            limitInputPixels: 25 * 1024 * 1024,
          })
            .rotate()
            .resize(maxEdge, maxEdge, {
              fit: 'inside',
              withoutEnlargement: true,
              fastShrinkOnLoad: true,
            })
            .jpeg({ quality, chromaSubsampling: '4:2:0', mozjpeg: false })
            .toFile(tmp);

          // Never publish a plaintext derivative if logout races this media job.
          if (!fileCrypto.hasFileKey()) {
            throw new Error('vault key unavailable while sealing image derivative');
          }
          await fileCrypto.encryptFile(tmp, sealed);
          try {
            fs.unlinkSync(tmp);
          } catch {
            /* ignore */
          }
          fs.renameSync(sealed, outPath);
        } catch (err) {
          try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
          } catch {
            /* ignore */
          }
          try {
            if (fs.existsSync(sealed)) fs.unlinkSync(sealed);
          } catch {
            /* ignore */
          }
          throw err;
        }
        return outPath;
      } finally {
        if (decHandle && decHandle.cleanup && decHandle.unlink) decHandle.unlink();
      }
    });
  }

  function thumbPathFor(id) {
    if (!isUuid(id)) return null;
    return path.join(THUMB_DIR, `${id}.jpg`);
  }

  function previewPathFor(id) {
    if (!isUuid(id)) return null;
    return path.join(THUMB_DIR, `${id}_p.jpg`);
  }

  function vaultFilePath(filename) {
    return safeVaultPath(FILES_DIR, filename);
  }

  let ffmpegAvailable = null;
  function hasFfmpeg() {
    if (ffmpegAvailable != null) return Promise.resolve(ffmpegAvailable);
    return new Promise((resolve) => {
      const p = spawn('ffmpeg', ['-version'], { stdio: 'ignore' });
      const killTimer = setTimeout(() => {
        try { p.kill('SIGKILL'); } catch { /* ignore */ }
      }, 5000);
      p.on('error', () => {
        clearTimeout(killTimer);
        ffmpegAvailable = false;
        resolve(false);
      });
      p.on('close', (code) => {
        clearTimeout(killTimer);
        ffmpegAvailable = code === 0;
        resolve(ffmpegAvailable);
      });
    });
  }

  /** Ambil 1 frame dari video -> JPEG thumb grid. */
  function extractVideoFrame(srcPath, outPath) {
    return runMediaJob(async () => {
      if (!(await hasFfmpeg())) {
        throw new Error('ffmpeg tidak tersedia');
      }
      if (fileReady(outPath) && fileCrypto.isEncryptedFile(outPath)) return outPath;

      let plainSrc = srcPath;
      let decHandle = null;
      const tmp = `${outPath}.${process.pid}.${Date.now()}.tmp.jpg`;
      const sealed = `${tmp}.sealed`;

      function runFfmpeg(args) {
        return new Promise((resolve, reject) => {
          const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
          let err = '';
          p.stderr.on('data', (d) => {
            if (err.length < 32768) err += d.toString().slice(0, 32768 - err.length);
          });
          // A hung ffmpeg (malformed input) must not stall the whole media queue
          const killTimer = setTimeout(() => {
            try { p.kill('SIGKILL'); } catch { /* ignore */ }
          }, 120000);
          p.on('error', (spawnErr) => {
            clearTimeout(killTimer);
            reject(spawnErr);
          });
          p.on('close', (code) => {
            clearTimeout(killTimer);
            if (code !== 0 || !fileReady(tmp)) {
              reject(new Error(err || 'ffmpeg gagal'));
              return;
            }
            resolve();
          });
        });
      }

      try {
        if (fileCrypto.hasFileKey() && fileCrypto.isEncryptedFile(srcPath)) {
          decHandle = await fileCrypto.openDecryptedTemp(srcPath, STAGING_DIR);
          plainSrc = decHandle.path;
        }

        const vf = `scale=${THUMB_SIZE}:${THUMB_SIZE}:force_original_aspect_ratio=decrease`;
        try {
          await runFfmpeg([
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            '1',
            '-i',
            plainSrc,
            '-frames:v',
            '1',
            '-vf',
            vf,
            '-q:v',
            '5',
            '-y',
            tmp,
          ]);
        } catch {
          await runFfmpeg([
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            '0',
            '-i',
            plainSrc,
            '-frames:v',
            '1',
            '-vf',
            vf,
            '-q:v',
            '5',
            '-y',
            tmp,
          ]);
        }

        if (!fileCrypto.hasFileKey()) {
          throw new Error('vault key unavailable while sealing video derivative');
        }
        await fileCrypto.encryptFile(tmp, sealed);
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* ignore */
        }
        fs.renameSync(sealed, outPath);
        return outPath;
      } finally {
        if (decHandle && decHandle.cleanup && decHandle.unlink) decHandle.unlink();
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          /* ignore */
        }
        try {
          if (fs.existsSync(sealed)) fs.unlinkSync(sealed);
        } catch {
          /* ignore */
        }
      }
    });
  }

  async function ensureThumb(id, kind, srcPath, mimeType, originalName) {
    const out = thumbPathFor(id);
    if (fileReady(out) && fileCrypto.isEncryptedFile(out)) {
      return out;
    }
    if (!fileCrypto.hasFileKey()) throw new Error('vault key unavailable');
    if (kind === 'photo') {
      return ensureImageDerivative(srcPath, out, THUMB_SIZE, THUMB_QUALITY);
    }
    if (kind === 'video') {
      return extractVideoFrame(srcPath, out);
    }
    throw new Error('thumb tidak didukung untuk kind ' + kind);
  }

  /** Stream file with HTTP Range - decrypts at-rest files transparently. */
  function sendFileWithRange(req, res, filePath, mimeType, opts = {}) {
    const inline = mimeType === 'application/pdf' || PHOTO_TYPES.has(mimeType) || VIDEO_TYPES.has(mimeType);
    return fileCrypto.sendEncryptedWithRange(req, res, filePath, inline ? mimeType : 'application/octet-stream', {
      ...opts,
      disposition: inline ? opts.disposition : 'attachment',
      cache: 'private, no-store',
    });
  }

  /** Seal plaintext vault file after upload (in place). */
  async function sealVaultFile(filePath) {
    if (!fileCrypto.hasFileKey()) throw new Error('vault key unavailable');
    if (!fs.existsSync(filePath)) return;
    if (fileCrypto.isEncryptedFile(filePath)) return;
    await fileCrypto.encryptFileInPlace(filePath);
  }

  // -- Public API ----------------------------------------------

  app.get('/api/ping', (_req, res) => {
    res.json({
      ok: true,
      service: 'brankas',
    });
  });

  function roundPct1(n) {
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(100, Math.round(n * 10) / 10);
  }

  /**
   * Disk stats aligned with GNU `df` user view:
   * - free = bavail (non-root usable)
   * - used = total blocks − bfree
   * - usable capacity for % = used + free  (df Use% = used / (used+avail))
   * - totalDisplay = usable so free + used = total (bar tidak "aneh")
   */
  function getDiskStats(targetPath) {
    try {
      if (typeof fs.statfsSync === 'function') {
        const s = fs.statfsSync(targetPath);
        const bsize = Number(s.bsize || s.frsize || 4096);
        const totalRaw = Number(s.blocks) * bsize;
        const bfreeBytes = Number(s.bfree) * bsize;
        const free = Number(s.bavail != null ? s.bavail : s.bfree) * bsize;
        const used = Math.max(0, totalRaw - bfreeBytes);
        const reserved = Math.max(0, bfreeBytes - free);
        const usable = Math.max(0, used + free); // = totalRaw - reserved
        const total = usable > 0 ? usable : totalRaw;
        return {
          total,
          totalRaw,
          free,
          used,
          reserved,
          usable,
          usedPct: roundPct1(total > 0 ? (used / total) * 100 : 0),
          freePct: roundPct1(total > 0 ? (free / total) * 100 : 0),
          ok: true,
        };
      }
    } catch (err) {
      console.warn('statfs failed:', err.message);
    }
    // Fallback: df -B1
    try {
      const { execFileSync } = require('child_process');
      const out = execFileSync('df', ['-B1', '--output=size,used,avail,target', targetPath], {
        encoding: 'utf8',
      });
      const line = out.trim().split('\n').pop();
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 3) {
        const totalRaw = parseInt(parts[0], 10);
        const used = parseInt(parts[1], 10);
        const free = parseInt(parts[2], 10);
        if ([totalRaw, used, free].every((n) => Number.isFinite(n))) {
          const usable = Math.max(0, used + free);
          const total = usable > 0 ? usable : totalRaw;
          const reserved = Math.max(0, totalRaw - usable);
          return {
            total,
            totalRaw,
            free,
            used,
            reserved,
            usable,
            usedPct: roundPct1(total > 0 ? (used / total) * 100 : 0),
            freePct: roundPct1(total > 0 ? (free / total) * 100 : 0),
            ok: true,
          };
        }
      }
    } catch (err) {
      console.warn('df fallback failed:', err.message);
    }
    return {
      total: 0,
      totalRaw: 0,
      free: 0,
      used: 0,
      reserved: 0,
      usable: 0,
      usedPct: 0,
      freePct: 0,
      ok: false,
    };
  }

  /** Recursive directory size in bytes (files only; follows nothing special). */
  function getDirSizeBytes(dirPath, { maxEntries = 200_000 } = {}) {
    let total = 0;
    let entries = 0;
    const stack = [dirPath];
    while (stack.length) {
      const current = stack.pop();
      let names;
      try {
        names = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of names) {
        if (entries++ > maxEntries) return total;
        const full = path.join(current, ent.name);
        try {
          if (ent.isDirectory()) {
            stack.push(full);
          } else if (ent.isFile()) {
            total += fs.statSync(full).size;
          } else if (ent.isSymbolicLink?.()) {
            // skip links
          }
        } catch {
          // race: deleted mid-walk
        }
      }
    }
    return total;
  }

  function getDbFileBytes() {
    let n = 0;
    for (const p of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
      try {
        if (fs.existsSync(p)) n += fs.statSync(p).size;
      } catch {
        /* ignore */
      }
    }
    return n;
  }

  /**
   * Actual vault footprint on disk (not just SUM(size) plaintext in SQLite).
   * Includes sealed files, thumbs, staging uploads, and SQLite DB.
   */
  function getVaultDiskUsage(force = false) {
    const now = Date.now();
    if (!force && vaultDiskCache.data && now - vaultDiskCache.at < STORAGE_CACHE_MS) {
      return vaultDiskCache.data;
    }

    let plainBytes = 0;
    let trashPlainBytes = 0;
    let activeCount = 0;
    let trashCount = 0;
    try {
      const active = db
        .prepare(
          `SELECT COALESCE(SUM(size),0) AS bytes, COUNT(*) AS n FROM files WHERE deleted_at IS NULL`
        )
        .get();
      const trash = db
        .prepare(
          `SELECT COALESCE(SUM(size),0) AS bytes, COUNT(*) AS n FROM files WHERE deleted_at IS NOT NULL`
        )
        .get();
      plainBytes = Number(active?.bytes || 0);
      trashPlainBytes = Number(trash?.bytes || 0);
      activeCount = Number(active?.n || 0);
      trashCount = Number(trash?.n || 0);
    } catch {
      /* ignore */
    }

    const filesBytes = getDirSizeBytes(FILES_DIR);
    const thumbsBytes = getDirSizeBytes(THUMB_DIR);
    const stagingBytes = getDirSizeBytes(STAGING_DIR);
    const dbBytes = getDbFileBytes();
    // Prefer walk of data root components (avoids double-count if layout changes)
    const total = filesBytes + thumbsBytes + stagingBytes + dbBytes;

    const data = {
      total,
      filesBytes,
      thumbsBytes,
      stagingBytes,
      dbBytes,
      plainBytes,
      trashPlainBytes,
      activeCount,
      trashCount,
    };
    vaultDiskCache = { at: now, data };
    return data;
  }

  /** @deprecated name kept for call sites — now real disk usage of vault data. */
  function getVaultUsedBytes() {
    return getVaultDiskUsage().total;
  }

  function getQuotaUsage() {
    return db.prepare(`
      SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS count FROM (
        SELECT size FROM files
        UNION ALL SELECT size FROM file_versions
      )
    `).get();
  }

  // SEC-03: status requires auth (no public file counts leak)
  app.get('/api/status', requireAuth, (_req, res) => {
    // One scan instead of 6 separate COUNT(*) queries — this endpoint is polled.
    const countRow = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS total,
           COALESCE(SUM(CASE WHEN deleted_at IS NULL AND kind = 'photo' THEN 1 ELSE 0 END), 0) AS photos,
           COALESCE(SUM(CASE WHEN deleted_at IS NULL AND kind = 'video' THEN 1 ELSE 0 END), 0) AS videos,
           COALESCE(SUM(CASE WHEN deleted_at IS NULL AND kind = 'document' THEN 1 ELSE 0 END), 0) AS documents,
           COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS trash,
           COALESCE(SUM(CASE WHEN deleted_at IS NULL AND pinned = 1 THEN 1 ELSE 0 END), 0) AS pinned
         FROM files`
      )
      .get();
    const { total, photos, videos, documents, trash, pinned } = countRow;
    const backup = getLastBackupInfo();
    res.json({
      configured: Boolean(secrets?.passwordHash),
      totpEnabled: Boolean(secrets?.totpEnabled && secrets?.totpSecret),
      passkeyEnabled: false,
      mfaMode:
        secrets?.totpEnabled && secrets?.totpSecret
          ? 'totp'
          : 'none',
      encryptionAtRest: keyWrap.hasWrappedKey(secrets) || keyWrap.hasLegacyPlainDataKey(secrets) || fileCrypto.hasFileKey(),
      encryptionUnlocked: fileCrypto.hasFileKey(),
      keyWrap: keyWrap.hasWrappedKey(secrets),
      counts: { total, photos, videos, documents, trash, pinned },
      lastBackupAt: backup?.mtime || null,
      lastBackupStamp: backup?.timestamp || null,
      backupAgeHours: backup?.ageHours != null ? backup.ageHours : null,
      backupWarning: backup ? backup.warning : true,
      sessionAbsoluteMs: SESSION_ABSOLUTE_MS,
    });
  });

  /** SEC-01: expose CSRF token after login */
  app.get('/api/csrf', requireAuth, (req, res) => {
    res.json({ token: generateCsrfToken(req) });
  });

  /** Client config (chunk size, limits) */
  app.get('/api/config', requireAuth, (_req, res) => {
    res.json({
      maxFileSize: MAX_FILE_SIZE,
      maxChunkSize: MAX_CHUNK_SIZE,
      // Prefer full max chunk so fewer RTT rounds through Cloudflare tunnel
      recommendedChunkSize: MAX_CHUNK_SIZE,
      // Single-shot multipart for medium files (CF free body limit ~100MB)
      directUploadMaxBytes,
      maxFilesPerRequest: MAX_FILES_PER_REQUEST,
      notesMaxLen: NOTES_MAX_LEN,
      sessionMaxAgeMs: SESSION_MAX_AGE_MS,
      idleLogoutMs: SESSION_MAX_AGE_MS,
      sessionAbsoluteMs: SESSION_ABSOLUTE_MS,
    });
  });

  /** Kapasitas disk server + pemakaian vault (auth). */
  app.get('/api/storage', requireAuth, (_req, res) => {
    const vault = getVaultDiskUsage();
    const quotaUsed = quotaBytes && getQuotaUsage().bytes;
    const disk = quotaBytes ? {
      ok: true, total: quotaBytes, totalRaw: quotaBytes, used: quotaUsed,
      free: Math.max(0, quotaBytes - quotaUsed),
      usedPct: roundPct1(quotaUsed / quotaBytes * 100),
      freePct: roundPct1((quotaBytes - quotaUsed) / quotaBytes * 100),
    } : getDiskStatsCached(DATA_DIR);
    const free = disk.free;
    const total = disk.total;
    const usedPct = disk.usedPct != null ? disk.usedPct : 0;
    const freePct = disk.freePct != null ? disk.freePct : 0;
    const vaultUsed = vault.total;

    // FITUR-09: breakdown by kind + top largest files (logical plain size from DB)
    let byKind = [];
    let topFiles = [];
    try {
      byKind = db
        .prepare(
          `SELECT kind, COUNT(*) AS count, COALESCE(SUM(size),0) AS bytes
           FROM files WHERE deleted_at IS NULL GROUP BY kind`
        )
        .all();
      topFiles = db
        .prepare(
          `SELECT id, original_name AS name, size, kind
           FROM files WHERE deleted_at IS NULL ORDER BY size DESC LIMIT 10`
        )
        .all();
    } catch {
      /* ignore */
    }

    const vaultSharePct =
      total > 0 ? roundPct1((vaultUsed / total) * 100) : 0;

    res.json({
      ok: disk.ok,
      ...(quotaBytes ? { quotaBytes } : {}),
      vaultUsed,
      vault: {
        total: vaultUsed,
        files: vault.filesBytes,
        thumbs: vault.thumbsBytes,
        staging: vault.stagingBytes,
        db: vault.dbBytes,
        plain: vault.plainBytes,
        trashPlain: vault.trashPlainBytes,
        activeCount: vault.activeCount,
        trashCount: vault.trashCount,
        sharePct: vaultSharePct,
      },
      disk: {
        total,
        totalRaw: disk.totalRaw,
        used: disk.used,
        free,
        reserved: disk.reserved || 0,
        usable: disk.usable != null ? disk.usable : total,
        usedPct,
        freePct,
      },
      byKind,
      topFiles,
      // alias praktis untuk UI
      free,
      total,
      maxFileSize: MAX_FILE_SIZE,
    });
  });


  // ARCH-01 modular routes
  mountAuthRoutes(app, {
    requireAuth,
    csrfProtect,
    getClientIp,
    audit,
    db,
    getSecrets: () => secrets,
    setSecrets: (next) => {
      secrets = next;
    },
    bcrypt,
    BCRYPT_ROUNDS,
    MIN_PASSWORD_LEN,
    verifyTotp,
    verifyAndConsumeTotp,
    unlockVaultWithPassword,
    rewrapDataKeyWithNewPassword,
    verifyVaultPassword,
    stripPlainDataKey,
    saveSecrets,
    withSecretsLock,
    generateCsrfToken,
    fileCrypto,
    sessionStore,
    sessionCookieName,
    sessionCookieOptions,
    authGate,
    trustedDevice,
    username,
    rememberAccount,
    ...(quotaBytes ? { maxPasswordBytes: 72 } : {}),
    checkLoginRate,
    recordLoginFail,
    clearLoginFails,
    checkTotpRate,
    recordTotpFail,
    clearTotpFails,
    stampSessionAuth,
    setSealMigrateScheduled: (v) => {
      sealMigrateScheduled = v;
    },
    maybeClearVaultKeyAfterSessionEnd,
  });

  /**
   * Register file after it is already in FILES_DIR (prefer sealed at rest).
   * opts.alreadySealed: skip seal step (VULN-02 sealed in staging before move)
   * opts.contentHash: skip expensive background re-hash when assemble already hashed plaintext
   * opts.uploadKey: optional idempotency key (column may be migrated by files routes)
   */
  function insertFileRecord({
    id,
    filename,
    originalName,
    mimeType,
    size,
    kind,
    alreadySealed,
    contentHash: knownHash,
    uploadKey,
  }) {
    const safeName = sanitizeOriginalName(originalName);
    const srcPath = vaultFilePath(filename);
    if (!srcPath) {
      console.warn('insertFileRecord: invalid filename', filename);
      return;
    }
    const initialHash =
      typeof knownHash === 'string' && /^[a-f0-9]{64}$/i.test(knownHash) ? knownHash.toLowerCase() : null;
    // Do NOT hash sync here - blocks Node event loop during multi-upload (freezes all clients)
    db.prepare(
      `INSERT INTO files (id, filename, original_name, mime_type, size, kind, notes, content_hash, tags_json, pinned, seal_version)
       VALUES (@id, @filename, @original_name, @mime_type, @size, @kind, @notes, @content_hash, @tags_json, 0, @seal_version)`
    ).run({
      id,
      filename,
      original_name: safeName,
      mime_type: mimeType,
      size,
      kind,
      notes: '',
      content_hash: initialHash,
      tags_json: '[]',
      seal_version: alreadySealed ? fileCrypto.VERSION : null,
    });
    if (uploadKey) {
      try {
        db.prepare(
          'UPDATE files SET upload_key = ? WHERE id = ? AND (upload_key IS NULL OR upload_key = ?)'
        ).run(String(uploadKey), id, String(uploadKey));
      } catch {
        /* column may not exist yet on very old DB — files route migrates it */
      }
    }
    if (sprintHelpers && sprintHelpers.syncFts) {
      sprintHelpers.syncFts(id, safeName, '', []);
    }
    invalidateStorageCaches();

    // Background: seal only if needed, then hash (if missing) + thumbs
    enqueuePostUpload(async () => {
      try {
        if (!alreadySealed && fileCrypto.hasFileKey() && fs.existsSync(srcPath)) {
          await sealVaultFile(srcPath);
        }
      } catch (err) {
        console.warn('seal upload failed:', safeName, err.message);
      }
      try {
        if (fs.existsSync(srcPath) && !initialHash) {
          let contentHash = null;
          if (fileCrypto.hasFileKey() && typeof fileCrypto.hashPlainFile === 'function') {
            contentHash = await fileCrypto.hashPlainFile(srcPath);
          } else if (fileCrypto.hasFileKey()) {
            contentHash = fileCrypto.hashPlainFileSync(srcPath);
          } else if (sprintHelpers && sprintHelpers.hashFileSync) {
            contentHash = sprintHelpers.hashFileSync(srcPath);
          }
          if (contentHash) {
            db.prepare(`UPDATE files SET content_hash = ? WHERE id = ?`).run(contentHash, id);
          }
        }
      } catch (err) {
        console.warn('content_hash bg:', err.message);
      }
      if (kind === 'photo' || kind === 'video') {
        try {
          await ensureThumb(id, kind, srcPath, mimeType, safeName);
        } catch (err) {
          console.warn('Thumb gagal:', safeName, err.message);
        }
      }
      // seal/thumb change on-disk footprint
      invalidateStorageCaches();
    });
  }

  /** Seal staging path then atomic rename into FILES_DIR (VULN-02). */
  async function sealAndCommitUpload(stagingPath, destPath) {
    if (!stagingPath || !destPath) throw new Error('invalid paths');
    if (!fs.existsSync(stagingPath)) throw new Error('staging file missing');
    if (!fileCrypto.hasFileKey()) throw new Error('vault key unavailable');
    await fileCrypto.encryptFile(stagingPath, destPath);
    fs.unlinkSync(stagingPath);
    return true;
  }


  const { requireQuota } = mountFilesRoutes(app, {
    requireAuth,
    csrfProtect,
    getClientIp,
    audit,
    db,
    isUuid,
    sanitizeOriginalName,
    isAllowed,
    sniffFileMagic,
    vaultFilePath,
    FILES_DIR,
    STAGING_DIR,
    MAX_FILE_SIZE,
    MAX_FILES_PER_REQUEST,
    MAX_CHUNK_SIZE,
    quotaBytes,
    directUploadMaxBytes,
    getQuotaUsage,
    STAGING_TTL_MS,
    NOTES_MAX_LEN,
    upload,
    uploadChunk,
    stagingPath,
    readStagingMeta,
    listReceivedChunks,
    writeChunkPart,
    rmStaging,
    insertFileRecord,
    getSprintHelpers: () => sprintHelpers,
    fileCrypto,
    ensureThumb,
    ensureImageDerivative,
    sendFileWithRange,
    previewPathFor,
    PREVIEW_SIZE,
    PREVIEW_QUALITY,
    checkMediaRate: checkMediaRateDb,
    sealAndCommitUpload,
  });

  sprintHelpers = mountSprint23(app, {
    db,
    requireQuota,
    requireAuth,
    csrfProtect,
    requireRecentAuth,
    getClientIp,
    audit,
    FILES_DIR,
    THUMB_DIR,
    isUuid,
    sanitizeOriginalName,
    getSecrets: () => secrets,
    username,
    verifyVaultPassword,
    updateSecrets: (snapshot, mutator) => {
      return withSecretsLock(() => {
        if (snapshot !== secrets) {
          throw Object.assign(new Error('Pengaturan login berubah. Coba lagi.'), { statusCode: 409 });
        }
        const next = mutator({ ...(secrets || {}) });
        saveSecretsAndReload(next);
        return next;
      });
    },
    sendFileWithRange,
    thumbPathFor,
    previewPathFor,
    generateCsrfToken,
    ROOT,
    fileCrypto,
    STAGING_DIR,
    safeVaultPath,
    vaultFilePath,
    invalidateStorageCaches,
    trustedDevice,
    checkLoginRate,
    recordLoginFail,
    clearLoginFails,
    checkTotpRate,
    recordTotpFail,
    clearTotpFails,
    checkMediaRate: checkMediaRateDb,
  });

  // -- Static & pages ------------------------------------------

  app.use((req, res, next) => {
    // HTML no-store; asset ber-query (?v=) aman di-cache
    if (req.path === '/' || req.path.endsWith('.html') || req.path === '/vault') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
    next();
  });

  // PAC for PJS internal hosts (phone/PC selective proxy). Public file; only reveals proxy IP:port.
  app.get(['/proxy.pac', '/wpad.dat'], (_req, res) => {
    res.setHeader('Content-Type', 'application/x-ns-proxy-autoconfig; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.sendFile(path.join(ROOT, 'public', 'proxy.pac'));
  });

  app.get('/vault', requireAuth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.baseUrl) return res.redirect(`${prefix}/vault`);
    res.sendFile(path.join(ROOT, 'public', 'vault.html'));
  });

  // Keep the raw shell behind the same auth guard as the canonical /vault route.
  app.get('/vault.html', requireAuth, (_req, res) => res.redirect(`${prefix}/vault`));

  app.get('/', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // Only auto-enter vault when session + crypto key both ready
    if (req.query.switch !== '1' && req.session?.user === username && fileCrypto.hasFileKey() &&
        req.session.keyGeneration === fileCrypto.getKeyGeneration()) {
      return res.redirect(`${prefix}/vault`);
    }
    return res.sendFile(path.join(ROOT, 'public', 'index.html'));
  });

  app.get('/index.html', (_req, res) => res.redirect('/'));

  app.use(
    express.static(path.join(ROOT, 'public'), {
      index: false,
      etag: true,
      maxAge: IS_PROD ? '7d' : 0,
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-store');
        } else if (filePath.endsWith('.pac')) {
          res.setHeader('Content-Type', 'application/x-ns-proxy-autoconfig; charset=utf-8');
          res.setHeader('Cache-Control', 'public, max-age=300');
        } else if (/\.(css|js)$/.test(filePath)) {
          // Versi di query string (?v=) - cache agresif di edge/browser
          res.setHeader('Cache-Control', IS_PROD ? 'public, max-age=604800, immutable' : 'no-cache');
        } else if (/[\\/]branding[\\/]/.test(filePath) || /\.(png|webp|ico|jpg|jpeg)$/i.test(filePath)) {
          // branding: short cache - always use ?v= on logo URLs when assets change
          res.setHeader('Cache-Control', IS_PROD ? 'public, max-age=3600' : 'no-cache');
        }
      },
    })
  );

  app.use((err, _req, res, next) => {
    // Response already partially streamed — delegate to the default handler
    // instead of crashing on ERR_HTTP_HEADERS_SENT.
    if (res.headersSent) return next(err);
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          error: `File terlalu besar (maks ${Math.round(MAX_FILE_SIZE / (1024 * 1024))} MB)`,
        });
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({
          error: `Terlalu banyak file sekaligus (maks ${MAX_FILES_PER_REQUEST} per request)`,
        });
      }
      if (err.code === 'LIMIT_PART_COUNT') {
        return res.status(400).json({
          error: `Terlalu banyak bagian upload (maks ${MAX_FILES_PER_REQUEST} file)`,
        });
      }
      return res.status(400).json({ error: err.message || err.code || 'Upload gagal' });
    }
    if (err) {
      const status = Number(err.statusCode || err.status);
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        return res.status(status).json({ error: err.message || 'Permintaan tidak valid' });
      }
      console.error('unhandled request error:', err.message || err);
      return res.status(500).json({ error: 'Server error' });
    }
    res.status(500).json({ error: 'Server error' });
  });

  return app;
}

// Last-resort crash guard: log rejected promises instead of dying
// (Node >=15 defaults to --unhandled-rejections=throw). Routes should still
// catch locally — this only prevents a full process outage on a missed one.
process.on('unhandledRejection', (err) => {
  console.error('unhandled promise rejection:', err && err.message ? err.message : err);
});

function createServerApp(dataDir = path.join(ROOT, 'data')) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  const ownerUsername = (process.env.VAULT_OWNER_USERNAME || 'owner').trim().toLowerCase();
  const { turnstile, rememberAccount } = mountAccounts(app, {
    dataDir, createVaultApp, secure: COOKIE_SECURE, bcryptRounds: BCRYPT_ROUNDS,
    minPasswordLength: MIN_PASSWORD_LEN, ownerUsername, getOwnerApp: () => ownerApp,
  });
  const ownerApp = createVaultApp({ dataDir, username: ownerUsername, turnstile, rememberAccount });
  app.use(ownerApp);
  app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error('account request error:', err.message);
    res.status(status).json({ error: status === 500 ? 'Server error' : 'Permintaan tidak valid.' });
  });
  return app;
}

if (require.main === module) createServerApp().listen(PORT, '127.0.0.1', () => {
  console.log(`Brankas (file vault) di http://127.0.0.1:${PORT}`);
});

module.exports = { createServerApp };
