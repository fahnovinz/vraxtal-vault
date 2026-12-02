'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const express = require('express');
const { wrapDataKey } = require('../key-wrap');
const { safeEqualStr } = require('./security');

const USERNAME = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const ACCOUNT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const RESERVED_NAMES = new Set(['admin', 'root', 'owner', 'vraxtal', 'brankas']);
const DEVICE_COOKIE = 'brankas.registration';
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const QUOTA_BYTES = 256 * 1024 * 1024;

function networkFor(ip) {
  if (net.isIPv4(ip)) return `4:${ip}`;
  if (!net.isIPv6(ip) || ip.includes('%')) return null;
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const [left, right] = canonical.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const words = right === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  if (words.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    const hex = words.slice(6).map((word) => word.padStart(4, '0')).join('');
    return `4:${hex.match(/../g).map((byte) => parseInt(byte, 16)).join('.')}`;
  }
  return `6:${words.slice(0, 4).join(':')}/64`;
}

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
  const enabled = process.env.VAULT_REGISTRATION === '1' && Boolean(siteKey) === Boolean(turnstileSecret);
  const turnstile = enabled && Boolean(siteKey);
  const accountCookieName = secure ? '__Host-brankas.account' : 'brankas.account';
  const maxAccounts = 12;
  const base = path.join(dataDir, 'accounts');
  const registryPath = path.join(base, 'registry.db');
  const runtimes = new Map();
  let creating = false;
  let tenantUploads = 0;
  let tenantAuthBusy = false;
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

  app.post('/api/register', express.json({ limit: '4kb' }), (req, res, next) => {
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
      if (creating || tenantAuthBusy || !consumeAttempt(db, networkHash, deviceHash)) {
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

      creating = true;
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
        creating = false;
      }
      return res.status(201).json({ ok: true, username, loginUrl: `/drive/${username}/` });
    }
    register().catch(next);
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
      async authGate(req, res, handler) {
        if (creating || tenantAuthBusy) return res.status(429).json({ error: 'Server sedang memverifikasi akun lain. Coba lagi.' });
        tenantAuthBusy = true;
        try {
          return await handler(req, res);
        } finally {
          tenantAuthBusy = false;
        }
      },
    });
    runtimes.set(username, tenant);
    return tenant;
  }

  app.post('/api/login', express.json({ limit: '4kb' }), (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const value = req.body?.username;
    const username = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!USERNAME.test(username)) return res.status(400).json({ error: 'Isi nama pengguna yang valid.' });
    const drive = getDriveApp(username);
    if (!drive) return res.status(401).json({ error: 'Nama pengguna atau password salah.' });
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
