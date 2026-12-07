'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const express = require('express');
const { wrapDataKey } = require('../key-wrap');
const { safeEqualStr, ipNetworkKey: networkFor, clientIpFromRequest, createAuthQueue } = require('./security');

const USERNAME = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const ACCOUNT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const RESERVED_NAMES = new Set(['admin', 'root', 'owner', 'vraxtal', 'brankas']);
const DEVICE_COOKIE = 'brankas.registration';
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const QUOTA_BYTES = 256 * 1024 * 1024;
// Unknown usernames: same per-network budget as a real account (8 / 15 min),
// plus a global cap on the dummy hashing they cost.
const UNKNOWN_LOGIN_MAX = 8;
const UNKNOWN_LOGIN_GLOBAL_MAX = 400;

function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function mountAccounts(app, { dataDir, createVaultApp, getOwnerApp, ownerUsername, secure, bcryptRounds, minPasswordLength }) {
  const origin = new URL(process.env.VAULT_REGISTRATION_ORIGIN || 'https://vault.vraxtal.site');
  const siteKey = process.env.VAULT_TURNSTILE_SITE_KEY || '';
  const turnstileSecret = process.env.VAULT_TURNSTILE_SECRET || '';
  // Public sign-up stays closed unless a bot check is configured. Running open
  // without Turnstile needs an explicit opt-out (tests / private networks only).
  const allowNoCaptcha = process.env.VAULT_REGISTRATION_ALLOW_NO_CAPTCHA === '1';
  const captchaReady = Boolean(siteKey) && Boolean(turnstileSecret);
  const enabled = process.env.VAULT_REGISTRATION === '1' &&
    (captchaReady || (allowNoCaptcha && !siteKey && !turnstileSecret));
  if (process.env.VAULT_REGISTRATION === '1' && !enabled) {
    console.warn(
      'Pendaftaran akun DITUTUP: VAULT_REGISTRATION=1 tapi VAULT_TURNSTILE_SITE_KEY/VAULT_TURNSTILE_SECRET belum lengkap.'
    );
  }
  const turnstile = enabled && Boolean(siteKey);
  const accountCookieName = secure ? '__Host-brankas.account' : 'brankas.account';
  const maxAccounts = 12;
  const base = path.join(dataDir, 'accounts');
  const registryPath = path.join(base, 'registry.db');
  const runtimes = new Map();
  let tenantUploads = 0;
  // Registration and every tenant login share one hashing queue (one vCPU).
  const tenantQueue = createAuthQueue();
  const unknownLogins = new Map();
  let unknownGlobal = { count: 0, windowStart: 0 };
  // Hashed once in the background at startup, so even the first unknown-username
  // request costs exactly one compare, the same as a real account.
  const dummyHash = bcrypt.hash(crypto.randomBytes(18).toString('base64'), bcryptRounds);
  dummyHash.catch(() => {});
  let registry;
  let secret;

  function openRegistry() {
    if (registry) return registry;
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const db = new Database(registryPath);
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 5000');
      db.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE,
          network_hash TEXT NOT NULL UNIQUE,
          device_hash TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS registration_limits (
          key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
      `);
      db.prepare('INSERT OR IGNORE INTO settings VALUES (?, ?)').run('hmac', crypto.randomBytes(32).toString('hex'));
      secret = Buffer.from(db.prepare("SELECT value FROM settings WHERE key = 'hmac'").get().value, 'hex');
      if (secret.length !== 32) throw new Error('Invalid registration HMAC key');
      registry = db;
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  function digest(key, value) {
    return crypto.createHmac('sha256', secret).update(`${key}:${value}`).digest('hex');
  }

  function readDevice(req) {
    const value = /(?:^|;\s*)brankas\.registration=([a-f0-9]{64})\.([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '');
    return value && safeEqualStr(digest('cookie', value[1]), value[2]) ? value[1] : null;
  }

  function registrationIp(req) {
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (!local) return null;
    if (secure) {
      // The production listener is loopback-only, behind this deployment's Cloudflare Tunnel.
      const ip = req.get('CF-Connecting-IP');
      if (!req.secure || !/^[a-f0-9]+-[a-z0-9]+$/i.test(req.get('CF-Ray') || '') || !net.isIP(ip || '')) return null;
      // Fail closed if Cloudflare Pseudo IPv4 is configured to overwrite headers.
      if (net.isIPv4(ip) && Number(ip.split('.')[0]) >= 240) return null;
      return ip;
    }
    return req.socket.remoteAddress;
  }

  function consumeAttempt(db, networkHash, deviceHash) {
    const now = Date.now();
    const read = db.prepare('SELECT count FROM registration_limits WHERE key = ?');
    const increment = db.prepare(`
      INSERT INTO registration_limits VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET count = count + 1
    `);
    return db.transaction(() => {
      db.prepare('DELETE FROM registration_limits WHERE expires_at <= ?').run(now);
      if ((read.get(networkHash)?.count || 0) >= 5 || (read.get(deviceHash)?.count || 0) >= 5 ||
          (read.get('global')?.count || 0) >= 30) return false;
      increment.run(networkHash, now + WINDOW_MS);
      increment.run(deviceHash, now + WINDOW_MS);
      increment.run('global', now + WINDOW_MS);
      return true;
    }).immediate();
  }

  async function verifyTurnstile(token, ip) {
    if (!turnstileSecret) return true;
    if (typeof token !== 'string' || !token.length || token.length > 2048) return false;
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: turnstileSecret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Turnstile unavailable');
    const result = await response.json();
    return result.success === true && result.hostname === origin.hostname && result.action === 'vault_register';
  }

  app.get('/api/registration', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled || !registrationIp(req)) return res.json({ enabled: false });
    if (req.query.start === '1') {
      openRegistry();
      const id = readDevice(req) || crypto.randomBytes(32).toString('hex');
      res.cookie(DEVICE_COOKIE, `${id}.${digest('cookie', id)}`, {
        path: '/api', httpOnly: true, secure, sameSite: 'strict', maxAge: YEAR_MS,
      });
    }
    return res.json({ enabled: true, siteKey, quotaBytes: QUOTA_BYTES });
  });

  app.post('/api/register', express.json({ limit: '4kb', inflate: false }), (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled) return res.status(404).json({ error: 'Pendaftaran belum dibuka.' });
    const ip = registrationIp(req);
    const expectedOrigin = secure ? origin.origin : `${req.protocol}://${req.get('host')}`;
    if (!ip || req.get('Origin') !== expectedOrigin) {
      return res.status(403).json({ error: 'Buka formulir dari halaman Vault.' });
    }

    async function register() {
      const db = openRegistry();
      const device = readDevice(req);
      const network = networkFor(ip);
      if (!device || !network) return res.status(403).json({ error: 'Muat ulang formulir pendaftaran.' });
      const networkHash = digest('network', network);
      const deviceHash = digest('device', device);
      if (tenantQueue.busy || !consumeAttempt(db, networkHash, deviceHash)) {
        return res.status(429).json({ error: 'Pendaftaran sedang dibatasi. Coba lagi nanti.' });
      }
      const { username: raw, password, turnstileToken } = req.body || {};
      const username = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      if (!USERNAME.test(username) || username === ownerUsername || RESERVED_NAMES.has(username)) {
        return res.status(400).json({ error: 'Pilih nama pengguna lain, 3–32 karakter (huruf, angka, _ atau -).' });
      }
      if (typeof password !== 'string' || password.trim().length < minPasswordLength || Buffer.byteLength(password, 'utf8') > 72) {
        return res.status(400).json({ error: `Password minimal ${minPasswordLength} karakter dan maksimal 72 byte.` });
      }

      const taken = db.prepare('SELECT 1 FROM accounts WHERE username = ? OR network_hash = ? OR device_hash = ?');
      const count = db.prepare('SELECT COUNT(*) AS n FROM accounts');
      const conflict = () => res.status(409).json({ error: 'Nama pengguna, jaringan, atau browser ini sudah dipakai mendaftar.' });
      if (taken.get(username, networkHash, deviceHash)) return conflict();
      if (count.get().n >= maxAccounts) return res.status(503).json({ error: 'Kapasitas akun baru sudah penuh.' });
      return tenantQueue.run(() => provisionAccount(db, { username, password, turnstileToken, networkHash, deviceHash, taken, count, conflict }));
    }

    async function provisionAccount(db, { username, password, turnstileToken, networkHash, deviceHash, taken, count, conflict }) {
      const id = crypto.randomUUID();
      const dir = path.join(base, id);
      let directoryCreated = false;
      const key = crypto.randomBytes(32);
      try {
        if (!await verifyTurnstile(turnstileToken, ip)) {
          return res.status(403).json({ error: 'Verifikasi keamanan gagal. Coba lagi.' });
        }
        const passwordHash = await bcrypt.hash(password, bcryptRounds);
        const wrapped = await wrapDataKey(password, key);
        const provision = db.transaction(() => {
          if (taken.get(username, networkHash, deviceHash)) return 'conflict';
          if (count.get().n >= maxAccounts) return 'full';
          fs.mkdirSync(dir, { mode: 0o700 });
          directoryCreated = true;
          const fd = fs.openSync(path.join(dir, 'secrets.json'), 'wx', 0o600);
          try {
            fs.writeFileSync(fd, JSON.stringify({ passwordHash, ...wrapped, sessionSecret: crypto.randomBytes(32).toString('hex') }));
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
          syncDirectory(dir);
          syncDirectory(base);
          db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, ?)').run(id, username, networkHash, deviceHash, Date.now());
          return 'created';
        }).immediate();
        if (provision === 'conflict') return conflict();
        if (provision === 'full') return res.status(503).json({ error: 'Kapasitas akun baru sudah penuh.' });
      } catch (err) {
        if (directoryCreated && !db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(id)) {
          try {
            fs.rmSync(path.join(dir, 'secrets.json'), { force: true });
            fs.rmdirSync(dir);
          } catch (cleanupError) {
            console.warn('registration cleanup failed:', cleanupError.code);
          }
        }
        throw err;
      } finally {
        key.fill(0);
      }
      return res.status(201).json({ ok: true, username, loginUrl: `/drive/${username}/` });
    }
    register().catch((err) => {
      if (err && err.authQueueFull) {
        if (!res.headersSent) res.status(429).json({ error: 'Pendaftaran sedang dibatasi. Coba lagi nanti.' });
        return;
      }
      next(err);
    });
  });

  function findRegisteredAccount(username) {
    if (!fs.existsSync(registryPath)) return null;
    return openRegistry().prepare('SELECT id FROM accounts WHERE username = ?').get(username);
  }

  if (!USERNAME.test(ownerUsername) || findRegisteredAccount(ownerUsername)) {
    throw new Error('VAULT_OWNER_USERNAME is invalid or already registered');
  }

  function rememberAccount(res, username) {
    res.cookie(accountCookieName, username, { path: '/', httpOnly: true, secure, sameSite: 'strict' });
  }

  function getDriveApp(username) {
    if (username === ownerUsername) return getOwnerApp();
    const active = runtimes.get(username);
    if (active) return active;
    const account = findRegisteredAccount(username);
    if (!account || !ACCOUNT_ID.test(account.id)) return null;
    const dir = path.join(base, account.id);
    if (!fs.existsSync(path.join(dir, 'secrets.json'))) throw new Error('Drive credentials missing');
    const tenant = createVaultApp({
      dataDir: dir, username, quotaBytes: QUOTA_BYTES, turnstile, rememberAccount,
      // Waits in the shared tenant queue; a full queue rejects with authQueueFull (-> 429).
      authGate(req, res, handler, { priority = false } = {}) {
        return tenantQueue.run(() => handler(req, res), {
          priority,
          cancelled: () => res.destroyed || res.headersSent,
        });
      },
    });
    runtimes.set(username, tenant);
    return tenant;
  }

  function unknownLoginLimit(ip) {
    const now = Date.now();
    const key = networkFor(ip) || String(ip);
    if (unknownGlobal.windowStart < now - WINDOW_MS) unknownGlobal = { count: 0, windowStart: now };
    let entry = unknownLogins.get(key);
    if (entry && entry.lockedUntil > now) {
      return { ok: false, error: `Terlalu banyak percobaan. Coba lagi dalam ${Math.ceil((entry.lockedUntil - now) / 60000)} menit.` };
    }
    if (!entry || entry.windowStart < now - WINDOW_MS) entry = { count: 0, windowStart: now, lockedUntil: 0 };
    if (unknownGlobal.count >= UNKNOWN_LOGIN_GLOBAL_MAX) {
      return { ok: false, error: 'Terlalu banyak percobaan login global. Coba lagi nanti.' };
    }
    entry.count += 1;
    unknownGlobal.count += 1;
    if (entry.count >= UNKNOWN_LOGIN_MAX) entry.lockedUntil = now + WINDOW_MS;
    if (unknownLogins.size > 10000) {
      for (const [k, v] of unknownLogins) {
        if (v.windowStart < now - WINDOW_MS && v.lockedUntil <= now) unknownLogins.delete(k);
      }
    }
    unknownLogins.set(key, entry);
    return { ok: true };
  }

  // Unknown usernames cost the same bcrypt work as real ones, so response time
  // does not reveal which names exist (the owner's included).
  async function rejectUnknownLogin(req, res) {
    const limit = unknownLoginLimit(clientIpFromRequest(req));
    if (!limit.ok) return res.status(429).json({ error: limit.error });
    const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
    await tenantQueue.run(async () => {
      await bcrypt.compare(password, await dummyHash);
    }, { cancelled: () => res.destroyed });
    return res.status(401).json({ error: 'Nama pengguna atau password salah.' });
  }

  app.post('/api/login', express.json({ limit: '4kb', inflate: false }), (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const value = req.body?.username;
    const username = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!USERNAME.test(username)) return res.status(400).json({ error: 'Isi nama pengguna yang valid.' });
    const drive = getDriveApp(username);
    if (!drive) {
      return rejectUnknownLogin(req, res).catch((err) => {
        if (err && err.authQueueFull) {
          if (!res.headersSent) res.status(429).json({ error: err.message });
          return;
        }
        next(err);
      });
    }
    req.body.username = username;
    return drive(req, res, next);
  });

  app.get('/', (req, res, next) => {
    if (req.query.switch === '1') return next();
    const hint = (req.headers.cookie || '').split(';').map((cookie) => cookie.trim())
      .find((cookie) => cookie.startsWith(`${accountCookieName}=`));
    const username = hint?.slice(accountCookieName.length + 1);
    const drive = username && USERNAME.test(username) && getDriveApp(username);
    // The hint only selects a drive. Its own signed session decides whether to redirect.
    return drive ? drive(req, res, next) : next();
  });

  function dispatchDrive(req, res, next) {
    const { username } = req.params;
    const prefix = `/drive/${username}`;
    const api = req.baseUrl === `/api${prefix}`;
    res.set('Cache-Control', 'private, no-store');
    if (!USERNAME.test(username) || (!api && req.baseUrl !== prefix)) {
      return res.status(404).json({ error: 'Drive tidak ditemukan.' });
    }
    // Keep every authenticated API URL under /api/ even for clients still on an older SW.
    if (api) {
      if (req.path.toLowerCase().replace(/\/$/, '') === '/login') return res.status(404).json({ error: 'Gunakan halaman masuk Vault.' });
      req.url = `/api${req.url}`;
    }
    else if (!['GET', 'HEAD'].includes(req.method) || !['/', '/vault', '/vault.html'].includes(req.path)) {
      return res.status(404).json({ error: 'Halaman tidak ditemukan.' });
    }
    const drive = getDriveApp(username);
    if (!drive) return res.status(404).json({ error: 'Drive tidak ditemukan.' });
    // Bounded across drives, especially for multipart chunk requests buffered in RAM.
    if (username !== ownerUsername && req.method === 'POST' && ['/api/files', '/api/files/chunk'].includes(req.path.toLowerCase().replace(/\/$/, ''))) {
      if (tenantUploads >= 8) return res.status(429).json({ error: 'Server sedang sibuk. Coba lagi.' });
      tenantUploads++;
      res.once('close', () => { tenantUploads--; });
    }
    return drive(req, res, (err) => {
      if (err) return next(err);
      return res.status(404).json({ error: 'Halaman tidak ditemukan.' });
    });
  }
  app.use(['/drive/:username', '/api/drive/:username'], dispatchDrive);

  return { turnstile, rememberAccount };
}

module.exports = { mountAccounts };
