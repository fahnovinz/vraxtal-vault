'use strict';

/**
 * Wrap/unwrap file encryption key (dataKey) with a key derived from the login password.
 * At rest: only dataKeyWrapped + salt live on disk - never plaintext dataKey.
 *
 * v1: scrypt N=16384 (legacy)
 * v2: scrypt N=65536 (SEC-A / OWASP 2023) — new wraps always use v2
 */

const crypto = require('crypto');

const WRAP_VERSION = 2;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;

/** scrypt params by wrap version */
function scryptParams(version) {
  if (version === 1) {
    return { N: 16384, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024 };
  }
  // v2 default
  return { N: 65536, r: SCRYPT_R, p: SCRYPT_P, maxmem: 256 * 1024 * 1024 };
}

function scryptAsync(password, salt, version) {
  const p = scryptParams(version);
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      SCRYPT_KEYLEN,
      { N: p.N, r: p.r, p: p.p, maxmem: p.maxmem },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
}

/**
 * @param {string} password
 * @param {Buffer} dataKey32 - 32-byte file key
 * @param {Buffer} [salt] - 16+ bytes; generated if omitted
 * @returns {Promise<{ dataKeyWrapped: string, dataKeyWrapSalt: string, dataKeyWrapVersion: number }>}
 */
async function wrapDataKey(password, dataKey32, salt) {
  if (!Buffer.isBuffer(dataKey32) || dataKey32.length !== 32) {
    throw new Error('dataKey must be 32 bytes');
  }
  const version = WRAP_VERSION;
  const saltBuf = salt && Buffer.isBuffer(salt) ? salt : crypto.randomBytes(16);
  const wrapKey = await scryptAsync(String(password), saltBuf, version);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', wrapKey, iv);
  const enc = Buffer.concat([cipher.update(dataKey32), cipher.final()]);
  const tag = cipher.getAuthTag();
  // blob = version(1) || iv(12) || tag(16) || ciphertext(32)
  const blob = Buffer.concat([Buffer.from([version]), iv, tag, enc]);
  return {
    dataKeyWrapped: blob.toString('base64'),
    dataKeyWrapSalt: saltBuf.toString('hex'),
    dataKeyWrapVersion: version,
  };
}

/**
 * @param {string} password
 * @param {{ dataKeyWrapped: string, dataKeyWrapSalt: string }} wrapMeta
 * @returns {Promise<Buffer>} 32-byte dataKey
 */
async function unwrapDataKey(password, wrapMeta) {
  const salt = Buffer.from(String(wrapMeta.dataKeyWrapSalt || ''), 'hex');
  const blob = Buffer.from(String(wrapMeta.dataKeyWrapped || ''), 'base64');
  if (salt.length < 16) throw new Error('Invalid wrap salt');
  if (blob.length < 1 + 12 + 16 + 32) throw new Error('Invalid wrap blob');

  const version = blob[0];
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported wrap version ${version}`);
  }

  const iv = blob.subarray(1, 13);
  const tag = blob.subarray(13, 29);
  const enc = blob.subarray(29);

  const wrapKey = await scryptAsync(String(password), salt, version);
  const decipher = crypto.createDecipheriv('aes-256-gcm', wrapKey, iv);
  decipher.setAuthTag(tag);
  const dataKey = Buffer.concat([decipher.update(enc), decipher.final()]);
  if (dataKey.length !== 32) throw new Error('Unwrapped key length invalid');
  return dataKey;
}

/**
 * True if wrap blob is still v1 (should re-wrap on next password change / optional login upgrade).
 */
function needsWrapUpgrade(secrets) {
  if (!hasWrappedKey(secrets)) return false;
  try {
    const blob = Buffer.from(String(secrets.dataKeyWrapped || ''), 'base64');
    return blob.length > 0 && blob[0] === 1;
  } catch {
    return false;
  }
}

function hasWrappedKey(secrets) {
  return Boolean(
    secrets &&
      secrets.dataKeyWrapped &&
      secrets.dataKeyWrapSalt &&
      String(secrets.dataKeyWrapped).length > 20
  );
}

function hasLegacyPlainDataKey(secrets) {
  return Boolean(secrets && secrets.dataKey && String(secrets.dataKey).length >= 64);
}

module.exports = {
  wrapDataKey,
  unwrapDataKey,
  hasWrappedKey,
  hasLegacyPlainDataKey,
  needsWrapUpgrade,
  WRAP_VERSION,
};
