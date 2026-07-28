'use strict';

/**
 * ARCH-01: path / token / CSRF helpers (pure utilities)
 */
const fs = require('fs');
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

module.exports = {
  isUuid,
  sanitizeOriginalName,
  safeEqualStr,
  safeVaultPath,
  createCsrf,
  createSecretsLock,
};
