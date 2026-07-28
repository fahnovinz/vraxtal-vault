'use strict';

/**
 * Compatibility helpers for retired WebAuthn/passkey data.
 *
 * Passkey routes were removed, but old secrets.json files can still contain
 * passkey/TOTP fields. Keep the cleanup and MFA-detection helpers dependency
 * free so those files remain safely migratable.
 */

const PASSKEY_FEATURE_ENABLED = false;

function listPasskeys() {
  return [];
}

function hasPasskeys() {
  return false;
}

function hasLegacyTotp(secrets) {
  return Boolean(secrets && secrets.totpEnabled && secrets.totpSecret);
}

function mfaEnabled(secrets) {
  return hasLegacyTotp(secrets);
}

function stripPasskeyFields(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const next = { ...obj };
  next.passkeys = [];
  delete next.passkeyEnabledAt;
  delete next.webauthnUserId;
  return next;
}

function clearLegacyTotpFields(obj) {
  const next = { ...(obj || {}) };
  next.totpEnabled = false;
  delete next.totpSecret;
  delete next.totpPendingSecret;
  delete next.totpPendingAt;
  delete next.totpEnabledAt;
  return next;
}

module.exports = {
  PASSKEY_FEATURE_ENABLED,
  listPasskeys,
  hasPasskeys,
  hasLegacyTotp,
  mfaEnabled,
  stripPasskeyFields,
  clearLegacyTotpFields,
};
