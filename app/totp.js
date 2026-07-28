'use strict';

/**
 * Minimal TOTP (RFC 6238) - no native deps.
 * SHA-1, 30s step, 6 digits.
 */

const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const cleaned = String(str || '')
    .toUpperCase()
    .replace(/=+$/g, '')
    .replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function hotp(secretBuf, counter) {
  const buf = Buffer.alloc(8);
  // 64-bit big-endian counter
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter & 0xffffffff, 4);
  const hmac = crypto.createHmac('sha1', secretBuf).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1e6).padStart(6, '0');
}

function generateSecret(bytes = 20) {
  return base32Encode(crypto.randomBytes(bytes));
}

function totpAt(secretBase32, timeMs = Date.now(), step = 30) {
  const secret = base32Decode(secretBase32);
  const counter = Math.floor(timeMs / 1000 / step);
  return hotp(secret, counter);
}

/**
 * @param {string} secretBase32
 * @param {string} token
 * @param {{ window?: number, step?: number }} [opts]
 */
function verifyTotp(secretBase32, token, opts = {}) {
  const window = opts.window != null ? opts.window : 1;
  const step = opts.step != null ? opts.step : 30;
  const code = String(token || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return false;
  const now = Date.now();
  for (let w = -window; w <= window; w++) {
    if (totpAt(secretBase32, now + w * step * 1000, step) === code) return true;
  }
  return false;
}

/**
 * VULN-01: hash TOTP code bound to secret so replay within ±window is rejected.
 * @returns {string} hex sha256
 */
function totpCodeHash(secretBase32, code) {
  return crypto
    .createHash('sha256')
    .update(String(secretBase32 || ''))
    .update('|')
    .update(String(code || '').replace(/\s/g, ''))
    .digest('hex');
}

/**
 * Verify TOTP and mark code as used in SQLite (replay prevention).
 * @param {object} db - better-sqlite3
 * @param {string} secretBase32
 * @param {string} token
 * @param {{ window?: number, step?: number, ttlMs?: number }} [opts]
 * @returns {boolean}
 */
function verifyAndConsumeTotp(db, secretBase32, token, opts = {}) {
  const window = opts.window != null ? opts.window : 1;
  const step = opts.step != null ? opts.step : 30;
  const ttlMs = opts.ttlMs != null ? opts.ttlMs : (window * 2 + 1) * step * 1000 + 5000;
  const code = String(token || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return false;
  if (!verifyTotp(secretBase32, code, { window, step })) return false;

  const hash = totpCodeHash(secretBase32, code);
  const now = Date.now();
  try {
    // prune expired first
    db.prepare('DELETE FROM totp_used WHERE used_at < ?').run(now - ttlMs);
    const existing = db.prepare('SELECT used_at FROM totp_used WHERE code_hash = ?').get(hash);
    if (existing) return false;
    db.prepare('INSERT INTO totp_used (code_hash, used_at) VALUES (?, ?)').run(hash, now);
    return true;
  } catch (err) {
    // unique constraint race = already used
    if (err && (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || err.code === 'SQLITE_CONSTRAINT_UNIQUE')) {
      return false;
    }
    console.warn('totp consume failed:', err.message);
    // fail closed if we cannot record (prevents open replay on DB errors)
    return false;
  }
}

function otpauthUrl({ secret, issuer = 'VRAXTAL VAULT', account = 'owner' }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret: String(secret).replace(/=+$/g, ''),
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

module.exports = {
  generateSecret,
  verifyTotp,
  verifyAndConsumeTotp,
  totpCodeHash,
  totpAt,
  otpauthUrl,
  base32Encode,
  base32Decode,
};
