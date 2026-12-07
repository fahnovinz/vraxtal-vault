'use strict';

/**
 * ARCH-01: path / token / CSRF helpers (pure utilities)
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');

function isUuid(s) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(s || '')
  );
}

function sanitizeOriginalName(name) {
  let s = String(name || 'file');
  s = s.replace(/\0/g, '');
  s = s.replace(/[\x00-\x1f\x7f]/g, '');
  s = s.replace(/[\\/]/g, '_');
  s = s.replace(/\.\.+/g, '.');
  s = s.trim() || 'file';
  if (s.length > 255) {
    const ext = path.extname(s).slice(0, 32);
    s = s.slice(0, 255 - ext.length) + ext;
  }
  return s;
}

/** Constant-time string compare with length padding (SEC-08). */
function safeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  const max = Math.max(sa.length, sb.length, 1);
  const ba = Buffer.alloc(max);
  const bb = Buffer.alloc(max);
  Buffer.from(sa, 'utf8').copy(ba);
  Buffer.from(sb, 'utf8').copy(bb);
  const lenOk = sa.length === sb.length ? 1 : 0;
  try {
    const bodyOk = crypto.timingSafeEqual(ba, bb) ? 1 : 0;
    return (bodyOk & lenOk) === 1;
  } catch {
    return false;
  }
}

function safeVaultPath(baseDir, name) {
  const base = path.resolve(baseDir);
  const raw = String(name || '');
  if (!raw || raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) {
    return null;
  }
  const resolved = path.resolve(base, path.basename(raw));
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    return null;
  }
  return resolved;
}

function createCsrf(getSessionToken, setSessionToken) {
  function generateCsrfToken(req) {
    if (!req.session) return '';
    if (!req.session.csrfToken) {
      req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    }
    return req.session.csrfToken;
  }

  function csrfProtect(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }
    const token = req.headers['x-csrf-token'] || (req.body && req.body._csrf);
    if (!token || !req.session || !safeEqualStr(token, req.session.csrfToken)) {
      return res.status(403).json({ error: 'CSRF validation failed' });
    }
    return next();
  }

  return { generateCsrfToken, csrfProtect };
}

function createSecretsLock() {
  let chain = Promise.resolve();
  return function withSecretsLock(fn) {
    const run = chain.then(() => fn());
    chain = run.catch(() => {});
    return run;
  };
}

// F8: removed unused createRequireAuth / createMediaRateLimiter — production uses
// server.js requireAuth (session + crypto-lock + absolute ceiling) and SQLite media rate limits.

/**
 * Rate-limit identity for an IP: IPv4 as-is, IPv6 collapsed to its /64.
 * One host usually owns a whole /64, so keying on the full IPv6 address lets a
 * single machine rotate through unlimited "IPs" and dodge per-IP limits.
 */
function ipNetworkKey(ip) {
  const value = String(ip || '');
  if (net.isIPv4(value)) return `4:${value}`;
  if (!net.isIPv6(value) || value.includes('%')) return null;
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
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

/** Client IP. CF-Connecting-IP is trusted only from the local cloudflared hop (SEC-10). */
function clientIpFromRequest(req) {
  const remote = req.socket.remoteAddress || '';
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (isLocal) {
    const cf = req.headers['cf-connecting-ip'];
    if (cf && req.headers['cf-ray']) {
      const ip = String(cf).trim();
      if (net.isIP(ip)) return ip;
    }
  }
  return remote || 'unknown';
}

/**
 * Serialize password hashing (one vCPU) without rejecting concurrent users.
 * Waiters queue instead of getting 429; priority waiters (signed-in or trusted
 * device) go first and have their own capacity, so anonymous floods cannot
 * starve the owner. Over capacity or after maxWaitMs the caller gets 429.
 */
function createAuthQueue({ maxWaiting = 4, maxPriorityWaiting = 4, maxWaitMs = 20000 } = {}) {
  const high = [];
  const normal = [];
  let running = false;

  function pump() {
    if (running) return;
    const next = high.shift() || normal.shift();
    if (!next) return;
    clearTimeout(next.timer);
    if (next.cancelled && next.cancelled()) {
      next.resolve(undefined);
      pump();
      return;
    }
    running = true;
    Promise.resolve()
      .then(next.task)
      .then(next.resolve, next.reject)
      .finally(() => {
        running = false;
        pump();
      });
  }

  function busyError() {
    return Object.assign(new Error('Server sedang memverifikasi login lain. Coba lagi sebentar.'), {
      statusCode: 429,
      authQueueFull: true,
    });
  }

  return {
    get busy() {
      return running || high.length > 0 || normal.length > 0;
    },
    get size() {
      return (running ? 1 : 0) + high.length + normal.length;
    },
    run(task, { priority = false, cancelled = null } = {}) {
      return new Promise((resolve, reject) => {
        const list = priority ? high : normal;
        const cap = priority ? maxPriorityWaiting : maxWaiting;
        if (running && list.length >= cap) return reject(busyError());
        const entry = { task, resolve, reject, cancelled, timer: null };
        entry.timer = setTimeout(() => {
          const index = list.indexOf(entry);
          if (index >= 0) {
            list.splice(index, 1);
            reject(busyError());
          }
        }, maxWaitMs);
        entry.timer.unref?.();
        list.push(entry);
        pump();
      });
    },
  };
}

/**
 * Signed long-lived marker set after a full successful login. It never
 * authenticates anything by itself; it only lets the owner's own browser skip
 * the global (distributed) lockout and jump the auth queue.
 */
function createTrustedDevice({ cookieName, secure, getKey, scope }) {
  const pattern = new RegExp(`(?:^|;\\s*)${cookieName.replace(/[.]/g, '\\.')}=([a-f0-9]{64})\\.([a-f0-9]{64})(?:;|$)`);
  function sign(id) {
    const key = getKey();
    if (!key) return null;
    return crypto.createHmac('sha256', key).update(`trusted-device:${scope}:${id}`).digest('hex');
  }
  return {
    read(req) {
      const match = pattern.exec(req.headers.cookie || '');
      if (!match) return null;
      const expected = sign(match[1]);
      return expected && safeEqualStr(expected, match[2]) ? match[1] : null;
    },
    issue(req, res) {
      const id = this.read(req) || crypto.randomBytes(32).toString('hex');
      const mac = sign(id);
      if (!mac) return null;
      res.cookie(cookieName, `${id}.${mac}`, {
        path: '/',
        httpOnly: true,
        secure,
        sameSite: 'strict',
        maxAge: 365 * 24 * 60 * 60 * 1000,
      });
      return id;
    },
  };
}

module.exports = {
  isUuid,
  sanitizeOriginalName,
  safeEqualStr,
  safeVaultPath,
  createCsrf,
  createSecretsLock,
  ipNetworkKey,
  clientIpFromRequest,
  createAuthQueue,
  createTrustedDevice,
};
