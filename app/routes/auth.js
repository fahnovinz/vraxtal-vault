'use strict';

const crypto = require('crypto');
const passkey = require('../passkey');
const { createAuthQueue } = require('../lib/security');

/**
 * ARCH-01 - Authentication & session routes
 * login / logout / change-password / verify
 * Auth: password (+ optional legacy TOTP). Passkey/WebAuthn removed.
 */
function mountAuthRoutes(app, ctx) {
  const {
    requireAuth,
    csrfProtect,
    getClientIp,
    audit,
    db,
    getSecrets,
    setSecrets,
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
    sessionCookieName = 'brankas.sid',
    sessionCookieOptions = { path: '/', httpOnly: true, sameSite: 'strict' },
    maxPasswordBytes = Infinity,
    authGate,
    trustedDevice,
    username,
    rememberAccount,
    checkLoginRate,
    recordLoginFail,
    clearLoginFails,
    checkTotpRate,
    recordTotpFail,
    clearTotpFails,
    setSealMigrateScheduled,
    stampSessionAuth,
    maybeClearVaultKeyAfterSessionEnd,
  } = ctx;

  function applySessionAuth(req) {
    if (typeof stampSessionAuth === 'function') {
      stampSessionAuth(req);
      return;
    }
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

  // Must match sprint23 recovery normalize/hash (VX-####-####-####-####)
  function normalizeRecoveryCode(value) {
    const compact = String(value || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z2-9]/g, '');
    if (!compact.startsWith('VX') || compact.length !== 18) return '';
    const body = compact.slice(2);
    return `VX-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12)}`;
  }

  function recoveryHash(code) {
    const norm = normalizeRecoveryCode(code);
    if (!norm) return '';
    return crypto.createHash('sha256').update(norm).digest('hex');
  }

  // Express 4 does not catch rejected promises from async handlers — a
  // rejection (e.g. bcrypt on a corrupt stored hash) would crash the process.
  // Password hashing is serialized (one vCPU), but concurrent requests now wait
  // in a queue instead of getting 429. Signed-in sessions and the owner's
  // trusted device go first, so a flood of bad guesses cannot starve the owner.
  const authQueue = authGate ? null : createAuthQueue();

  function readTrustedDevice(req) {
    try {
      return trustedDevice ? trustedDevice.read(req) : null;
    } catch {
      return null;
    }
  }

  const ah = (fn) => (req, res, next) => {
    const priority = Boolean(readTrustedDevice(req)) || req.session?.user === username;
    const run = () => {
      if (authGate) return authGate(req, res, fn, { priority });
      return authQueue.run(() => fn(req, res, next), {
        priority,
        cancelled: () => res.destroyed || res.headersSent,
      });
    };
    return Promise.resolve()
      .then(run)
      .catch((err) => {
        if (err && err.authQueueFull) {
          if (!res.headersSent) res.status(429).json({ error: err.message });
          return;
        }
        next(err);
      });
  };

  /**
   * Consume one unused recovery code (single use, under the secrets lock).
   * Returns { ok: true, secrets } or { ok: false, status, error }.
   */
  async function consumeRecoveryCode(ip, secrets, raw, auditPrefix) {
    const hash = recoveryHash(raw);
    if (!hash) return { ok: false, status: 401, error: 'Format recovery code tidak valid' };
    const codes = Array.isArray(secrets.recoveryCodes) ? secrets.recoveryCodes : [];
    if (!codes.some((entry) => entry && !entry.usedAt && entry.hash === hash)) {
      audit(ip, `${auditPrefix}_recovery_fail`, '');
      return { ok: false, status: 401, error: 'Recovery code salah atau sudah dipakai', counted: true };
    }
    try {
      let updated;
      await withSecretsLock(async () => {
        const cur = getSecrets() || {};
        if (cur !== secrets) {
          throw Object.assign(new Error('Pengaturan login berubah. Coba lagi.'), { statusCode: 409 });
        }
        const curCodes = Array.isArray(cur.recoveryCodes) ? cur.recoveryCodes : [];
        const still = curCodes.findIndex((entry) => entry && !entry.usedAt && entry.hash === hash);
        if (still < 0) {
          throw Object.assign(new Error('Recovery code sudah dipakai'), { statusCode: 401 });
        }
        const usedAt = new Date().toISOString();
        updated = {
          ...cur,
          recoveryCodes: curCodes.map((entry, i) => (i === still ? { ...entry, usedAt } : entry)),
        };
        saveSecrets(updated);
        setSecrets(updated);
      });
      audit(ip, `${auditPrefix}_recovery_ok`, '');
      return { ok: true, secrets: updated };
    } catch (err) {
      return { ok: false, status: Number(err.statusCode) || 500, error: err.message || 'Gagal memakai recovery code' };
    }
  }

  app.get('/api/auth/verify', requireAuth, (_req, res) => {
    return res.json({ ok: true, user: _req.session.user, encryptionUnlocked: true });
  });

  app.post('/api/login', ah(async (req, res) => {
    if (req.body?.username !== username) {
      return res.status(401).json({ error: 'Nama pengguna atau password salah.' });
    }
    const ip = getClientIp(req);
    const deviceId = readTrustedDevice(req);
    const rateOpts = deviceId ? { deviceId } : {};
    const rate = checkLoginRate(ip, rateOpts);
    if (!rate.ok) {
      return res.status(429).json({ error: rate.error });
    }

    let secrets = getSecrets();
    const { password, totp, recoveryCode } = req.body || {};
    if (!secrets?.passwordHash) {
      return res.status(503).json({
        error: 'Server belum dikonfigurasi. Jalankan setup-secrets-vps.sh',
      });
    }
    if (!password || typeof password !== 'string') {
      return res.status(400).json({ error: 'Password wajib diisi' });
    }
    if (password.length > 200 || Buffer.byteLength(password, 'utf8') > maxPasswordBytes) {
      recordLoginFail(ip, rateOpts);
      return res.status(400).json({ error: 'Password terlalu panjang' });
    }
    const ok = await bcrypt.compare(password, secrets.passwordHash);
    if (!ok) {
      recordLoginFail(ip, rateOpts);
      return res.status(401).json({ error: 'Nama pengguna atau password salah.' });
    }

    let usedRecovery = false;
    let usedTotp = false;
    // Passkey MFA removed — only legacy TOTP (if still enabled) can require a second factor
    const wantTotp = passkey.hasLegacyTotp(secrets);

    if (wantTotp) {
      const mfaRate = typeof checkTotpRate === 'function' ? checkTotpRate(ip) : { ok: true };
      if (!mfaRate.ok) {
        return res.status(429).json({
          error: mfaRate.error,
          needTotp: true,
        });
      }
      const code = String(totp || '').trim();
      // A recovery code typed into the 2FA field is accepted too.
      const recoveryRaw = String(recoveryCode || '').trim() || (recoveryHash(code) ? code : '');

      if (recoveryRaw) {
        const used = await consumeRecoveryCode(ip, secrets, recoveryRaw, 'login');
        if (!used.ok) {
          recordLoginFail(ip, rateOpts);
          if (used.counted && typeof recordTotpFail === 'function') recordTotpFail(ip);
          return res.status(used.status).json({ error: used.error, needTotp: true });
        }
        secrets = used.secrets;
        usedRecovery = true;
        if (typeof clearTotpFails === 'function') clearTotpFails(ip);
      } else {
        if (!code) {
          audit(ip, 'login_need_2fa', 'empty_totp');
          return res.status(401).json({
            error: 'Kode 2FA wajib',
            needTotp: true,
          });
        }
        let totpOk = false;
        if (typeof verifyAndConsumeTotp === 'function' && db) {
          totpOk = verifyAndConsumeTotp(db, secrets.totpSecret, code, { window: 1 });
        } else {
          totpOk = verifyTotp(secrets.totpSecret, code, { window: 1 });
        }
        if (!totpOk) {
          recordLoginFail(ip, rateOpts);
          if (typeof recordTotpFail === 'function') recordTotpFail(ip);
          audit(ip, 'login_2fa_fail', '');
          return res.status(401).json({ error: 'Kode 2FA salah', needTotp: true });
        }
        usedTotp = true;
        if (typeof clearTotpFails === 'function') clearTotpFails(ip);
      }
    }

    try {
      const unlocked = await withSecretsLock(async () => {
        if (getSecrets() !== secrets) return false;
        await unlockVaultWithPassword(password);
        return true;
      });
      if (!unlocked) return res.status(409).json({ error: 'Pengaturan login berubah. Coba masuk lagi.' });
    } catch (err) {
      console.error('unlock vault failed:', err.message);
      recordLoginFail(ip, rateOpts);
      audit(ip, 'login_unlock_fail', err.message.slice(0, 100));
      return res.status(500).json({
        error: 'Gagal membuka kunci enkripsi vault. Cek secrets / password.',
      });
    }

    clearLoginFails(ip, rateOpts);

    const finishLogin = () => {
      applySessionAuth(req);
      generateCsrfToken(req);
      let how = 'password+unwrap';
      if (usedRecovery) how = 'password+recovery+unwrap';
      else if (usedTotp) how = 'password+2fa+unwrap';
      audit(ip, 'login_ok', how);
      rememberAccount(res, username);
      // Mark this browser as the owner's: it may later bypass the global lockout.
      try {
        if (trustedDevice) trustedDevice.issue(req, res);
      } catch (err) {
        console.warn('trusted device cookie:', err.message);
      }
      res.json({
        ok: true,
        vaultUrl: `/drive/${username}/vault`,
        csrfToken: req.session.csrfToken,
        encryptionUnlocked: true,
      });
    };
    if (typeof req.session.regenerate === 'function') {
      req.session.regenerate((err) => {
        if (err) {
          console.warn('session regenerate failed:', err.message);
          if (typeof maybeClearVaultKeyAfterSessionEnd === 'function') {
            maybeClearVaultKeyAfterSessionEnd();
          }
          return res.status(500).json({ error: 'Gagal membuat sesi baru. Coba login lagi.' });
        }
        finishLogin();
      });
    } else {
      finishLogin();
    }
  }));

  /** Step-up auth for destructive actions (purge). Refreshes session.reauthAt. */
  app.post('/api/auth/reauth', requireAuth, csrfProtect, ah(async (req, res) => {
    const ip = getClientIp(req);
    const deviceId = readTrustedDevice(req);
    const rateOpts = deviceId ? { deviceId } : {};
    const rate = checkLoginRate(ip, rateOpts);
    if (!rate.ok) return res.status(429).json({ error: rate.error, reauthRequired: true });
    let secrets = getSecrets();
    const { password, totp } = req.body || {};
    if (!secrets?.passwordHash) {
      return res.status(503).json({ error: 'Server belum dikonfigurasi' });
    }
    if (!password || typeof password !== 'string') {
      return res.status(400).json({ error: 'Password wajib diisi' });
    }
    if (password.length > 200) {
      recordLoginFail(ip, rateOpts);
      return res.status(400).json({ error: 'Password terlalu panjang', reauthRequired: true });
    }
    const ok = await verifyVaultPassword(password, secrets);
    if (!ok) {
      recordLoginFail(ip, rateOpts);
      audit(ip, 'reauth_fail', 'bad_password');
      return res.status(401).json({ error: 'Password salah', reauthRequired: true });
    }

    const wantTotp = passkey.hasLegacyTotp(secrets);
    let how = 'password';

    if (wantTotp) {
      const mfaRate = checkTotpRate(ip);
      if (!mfaRate.ok) {
        return res.status(429).json({
          error: mfaRate.error,
          needTotp: true,
          reauthRequired: true,
        });
      }
      const code = String(totp || '').trim();
      const recoveryRaw = String((req.body || {}).recoveryCode || '').trim() || (recoveryHash(code) ? code : '');
      if (!code && !recoveryRaw) {
        return res.status(401).json({
          error: 'Kode 2FA wajib',
          needTotp: true,
          reauthRequired: true,
        });
      }
      if (recoveryRaw) {
        // Lost authenticator: a recovery code works here too (single use).
        const used = await consumeRecoveryCode(ip, secrets, recoveryRaw, 'reauth');
        if (!used.ok) {
          recordLoginFail(ip, rateOpts);
          if (used.counted) recordTotpFail(ip);
          return res.status(used.status).json({ error: used.error, needTotp: true, reauthRequired: true });
        }
        secrets = used.secrets;
        how = 'password+recovery';
      } else {
        let totpOk = false;
        if (typeof verifyAndConsumeTotp === 'function' && db) {
          totpOk = verifyAndConsumeTotp(db, secrets.totpSecret, code, { window: 1 });
        } else {
          totpOk = verifyTotp(secrets.totpSecret, code, { window: 1 });
        }
        if (!totpOk) {
          recordLoginFail(ip, rateOpts);
          recordTotpFail(ip);
          audit(ip, 'reauth_fail', 'bad_totp');
          return res.status(401).json({
            error: 'Kode 2FA salah',
            needTotp: true,
            reauthRequired: true,
          });
        }
        how = 'password+2fa';
      }
      clearTotpFails(ip);
    }

    if (getSecrets() !== secrets) return res.status(409).json({ error: 'Pengaturan login berubah. Coba lagi.' });
    if (req.session) {
      req.session.reauthAt = Date.now();
    }
    clearLoginFails(ip, rateOpts);
    audit(ip, 'reauth_ok', how);
    res.json({ ok: true, csrfToken: generateCsrfToken(req) });
  }));

  app.post(
    '/api/logout',
    (req, res, next) => {
      if (req.session?.user) return csrfProtect(req, res, next);
      return next();
    },
    (req, res) => {
      const ip = getClientIp(req);
      if (req.session?.user !== username) {
        res.clearCookie(sessionCookieName, sessionCookieOptions);
        return res.json({ ok: true });
      }
      audit(ip, 'logout', '');

      const generation = req.session.keyGeneration;
      const finish = () => {
        if (typeof maybeClearVaultKeyAfterSessionEnd === 'function') {
          maybeClearVaultKeyAfterSessionEnd(generation);
        }
        res.clearCookie(sessionCookieName, sessionCookieOptions);
        res.json({ ok: true });
      };
      return req.session.destroy((err) => {
        if (err) return res.status(500).json({ error: 'Gagal mengakhiri sesi' });
        return finish();
      });
    }
  );

  /**
   * Active session info (owner-only vault: all rows in session store).
   */
  app.get('/api/sessions', requireAuth, (req, res) => {
    const reply = (activeCount) => {
      res.json({
        ok: true,
        activeCount: Number(activeCount) || 0,
        currentSession: true,
      });
    };
    try {
      if (typeof sessionStore.length === 'function') {
        sessionStore.length((err, n) => {
          if (err) return reply(1);
          reply(n);
        });
      } else {
        reply(1);
      }
    } catch {
      reply(1);
    }
  });

  /**
   * Logout all sessions.
   * Body: { keepCurrent?: boolean } — default true (other devices only; this tab stays signed in).
   * keepCurrent: false → full sign-out everywhere (including this device) + lock vault crypto.
   */
  app.post('/api/sessions/logout-all', requireAuth, csrfProtect, (req, res) => {
    const ip = getClientIp(req);
    const keepCurrent = req.body == null || req.body.keepCurrent !== false;
    const sid = req.sessionID;

    if (keepCurrent) {
      if (!sid || typeof sessionStore.destroyOthers !== 'function') {
        return res.status(500).json({ error: 'Session store tidak mendukung logout massal' });
      }
      sessionStore.destroyOthers(sid, (err, revoked) => {
        if (err) {
          console.error('destroyOthers failed:', err.message);
          return res.status(500).json({ error: 'Gagal mencabut sesi lain' });
        }
        generateCsrfToken(req);
        const n = Number(revoked) || 0;
        audit(ip, 'logout_all_others', `revoked=${n}`);
        return res.json({
          ok: true,
          keepCurrent: true,
          revoked: n,
          activeCount: 1,
          csrfToken: req.session.csrfToken,
          message:
            n > 0
              ? `${n} sesi lain dicabut. Perangkat ini tetap login.`
              : 'Tidak ada sesi lain. Hanya sesi ini yang aktif.',
        });
      });
      return;
    }

    // Full wipe: all devices including this one
    const finishFull = () => {
      try {
        fileCrypto.clearFileKey();
      } catch {
        /* ignore */
      }
      if (typeof setSealMigrateScheduled === 'function') {
        setSealMigrateScheduled(false);
      }
      const clearCookieAndReply = () => {
        res.clearCookie(sessionCookieName, sessionCookieOptions);
        res.json({
          ok: true,
          keepCurrent: false,
          revoked: -1,
          activeCount: 0,
          message: 'Semua sesi diakhiri. Silakan login lagi.',
        });
      };
      if (req.session) {
        req.session.destroy(() => clearCookieAndReply());
      } else {
        clearCookieAndReply();
      }
    };

    audit(ip, 'logout_all', 'full');
    try {
      if (typeof sessionStore.clear === 'function') {
        sessionStore.clear((err) => {
          if (err) {
            console.error('sessionStore.clear:', err.message);
            fileCrypto.clearFileKey();
            res.clearCookie(sessionCookieName, sessionCookieOptions);
            return res.status(500).json({ error: 'Gagal mencabut semua sesi' });
          }
          finishFull();
        });
      } else {
        finishFull();
      }
    } catch (e) {
      console.error('logout-all full failed:', e.message);
      finishFull();
    }
  });

  app.post('/api/change-password', requireAuth, csrfProtect, ah(async (req, res) => {
    const { currentPassword, newPassword, confirmPassword } = req.body || {};
    const secrets = getSecrets();
    const ip = getClientIp(req);
    const deviceId = readTrustedDevice(req);
    const rateOpts = deviceId ? { deviceId } : {};
    const rate = checkLoginRate(ip, rateOpts);
    if (!rate.ok) return res.status(429).json({ error: rate.error });

    if (!secrets?.passwordHash) {
      return res.status(503).json({ error: 'Server belum dikonfigurasi' });
    }
    if (!currentPassword || typeof currentPassword !== 'string') {
      return res.status(400).json({ error: 'Password lama wajib diisi' });
    }
    if (currentPassword.length > 200) {
      recordLoginFail(ip, rateOpts);
      return res.status(400).json({ error: 'Password lama terlalu panjang' });
    }
    if (!newPassword || typeof newPassword !== 'string') {
      return res.status(400).json({ error: 'Password baru wajib diisi' });
    }
    if (newPassword.length < MIN_PASSWORD_LEN) {
      return res.status(400).json({
        error: `Password baru minimal ${MIN_PASSWORD_LEN} karakter`,
        minLength: MIN_PASSWORD_LEN,
        softWarning: newPassword.length < 16,
      });
    }
    if (newPassword.length > 200 || Buffer.byteLength(newPassword, 'utf8') > maxPasswordBytes) {
      return res.status(400).json({ error: 'Password baru terlalu panjang' });
    }
    if (confirmPassword != null && newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'Konfirmasi password tidak cocok' });
    }
    if (newPassword === currentPassword) {
      return res.status(400).json({ error: 'Password baru harus berbeda dari password lama' });
    }

    const ok = await bcrypt.compare(currentPassword, secrets.passwordHash);
    if (!ok) {
      recordLoginFail(ip, rateOpts);
      return res.status(401).json({ error: 'Password lama salah' });
    }

    let wrapFields = {};
    try {
      wrapFields = await rewrapDataKeyWithNewPassword(currentPassword, newPassword, secrets);
    } catch (err) {
      console.error('rewrap dataKey failed:', err.message);
      return res.status(500).json({ error: 'Gagal membungkus ulang kunci enkripsi file' });
    }

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    try {
      const saved = await withSecretsLock(() => {
        const current = getSecrets();
        if (current !== secrets) return false;
        const now = new Date().toISOString();
        const next = stripPlainDataKey({
          ...current,
          ...wrapFields,
          passwordHash,
          passwordUpdatedAt: now,
          dataKeyWrappedAt: now,
        });
        saveSecrets(next);
        setSecrets(next);
        return true;
      });
      if (!saved) return res.status(409).json({ error: 'Pengaturan login berubah. Ulangi penggantian password.' });
    } catch (err) {
      console.error('Gagal menyimpan secrets.json:', err);
      return res.status(500).json({ error: 'Gagal menyimpan password baru' });
    }

    try {
      await new Promise((resolve, reject) => {
        sessionStore.clear((err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      console.error('sessionStore.clear after password change:', err.message);
      fileCrypto.clearFileKey();
      res.clearCookie(sessionCookieName, sessionCookieOptions);
      return res.status(500).json({
        error: 'Password berubah, tapi sesi lama gagal dicabut. Login ulang.',
      });
    }
    clearLoginFails(ip, rateOpts);
    audit(ip, 'password_change', 'ok+rewrap');

    const finishPasswordChange = () => {
      applySessionAuth(req);
      generateCsrfToken(req);
      res.json({
        ok: true,
        message: 'Password berhasil diubah',
        csrfToken: req.session.csrfToken,
      });
    };

    if (typeof req.session.regenerate === 'function') {
      req.session.regenerate((err) => {
        if (err) {
          console.warn('session regenerate after password change:', err.message);
          fileCrypto.clearFileKey();
          res.clearCookie(sessionCookieName, sessionCookieOptions);
          return res.status(500).json({
            error: 'Password berhasil diubah tapi gagal membuat sesi baru. Login ulang.',
          });
        }
        finishPasswordChange();
      });
    } else {
      finishPasswordChange();
    }
  }));
}

module.exports = { mountAuthRoutes };
