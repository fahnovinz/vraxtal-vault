'use strict';

// Installed PWA marker for CSS (one-shot, no listeners)
(function markStandalone() {
  try {
    if (
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
      (window.navigator && window.navigator.standalone === true) ||
      (location.search && location.search.indexOf('source=pwa') !== -1)
    ) {
      document.documentElement.classList.add('is-standalone');
    }
  } catch (_) {}
})();

/**
 * True portrait lock on phone:
 * 1) screen.orientation.lock (works best for installed PWA / Android Chrome)
 * 2) CSS counter-rotation fallback so UI stays portrait when OS still rotates
 * The old full-screen "putar HP" popup is no longer the primary behavior.
 */
(function lockPortraitMode() {
  var lockPromise = null;

  function isPhoneLike() {
    try {
      if (window.matchMedia('(pointer: fine) and (min-width: 901px)').matches) return false;
      return (
        window.matchMedia('(max-width: 900px)').matches ||
        window.matchMedia('(pointer: coarse)').matches ||
        Math.min(window.innerWidth, window.innerHeight) <= 520
      );
    } catch (e) {
      return Math.min(window.innerWidth, window.innerHeight) <= 520;
    }
  }

  function isLandscape() {
    return window.innerWidth > window.innerHeight;
  }

  function tryNativeLock() {
    if (!isPhoneLike()) return Promise.resolve(false);
    try {
      var o = screen.orientation || screen.mozOrientation || screen.msOrientation;
      if (o && typeof o.lock === 'function') {
        if (lockPromise) return lockPromise;
        lockPromise = o
          .lock('portrait')
          .then(function () {
            lockPromise = null;
            return true;
          })
          .catch(function () {
            lockPromise = null;
            try {
              return o.lock('portrait-primary').then(
                function () {
                  return true;
                },
                function () {
                  return false;
                }
              );
            } catch (e2) {
              return false;
            }
          });
        return lockPromise;
      }
      if (typeof screen.lockOrientation === 'function') {
        return Promise.resolve(!!screen.lockOrientation('portrait'));
      }
      if (typeof screen.mozLockOrientation === 'function') {
        return Promise.resolve(!!screen.mozLockOrientation('portrait'));
      }
      if (typeof screen.msLockOrientation === 'function') {
        return Promise.resolve(!!screen.msLockOrientation('portrait'));
      }
    } catch (e) { /* ignore */ }
    return Promise.resolve(false);
  }

  function clearCssLock() {
    var root = document.documentElement;
    var body = document.body;
    if (!body) return;
    root.classList.remove('portrait-css-lock');
    body.style.removeProperty('--portrait-w');
    body.style.removeProperty('--portrait-h');
    body.classList.remove('portrait-css-lock-body');
  }

  function applyCssLock() {
    var body = document.body;
    if (!body || !isPhoneLike() || !isLandscape()) {
      clearCssLock();
      return;
    }
    // Viewport is landscape: force body to portrait metrics + rotate into the screen.
    // Result: UI stays portrait-shaped and fills the glass (not a "please rotate" wall).
    var shortSide = window.innerHeight; // physical short edge
    var longSide = window.innerWidth; // physical long edge
    var root = document.documentElement;
    root.classList.add('portrait-css-lock');
    body.classList.add('portrait-css-lock-body');
    body.style.setProperty('--portrait-w', shortSide + 'px');
    body.style.setProperty('--portrait-h', longSide + 'px');
  }

  function sync() {
    tryNativeLock().then(function (locked) {
      // If native lock worked, orientation should flip back to portrait shortly.
      // Still apply CSS lock while landscape so frame never "goes landscape layout".
      if (isPhoneLike() && isLandscape()) applyCssLock();
      else clearCssLock();
      // Hide legacy gate if present
      var gate = document.getElementById('portraitLockGate');
      if (gate) {
        gate.hidden = true;
        gate.setAttribute('aria-hidden', 'true');
      }
      document.documentElement.classList.remove('is-landscape-blocked');
      if (locked) {
        // Native lock ok — clear CSS force if viewport is portrait now
        setTimeout(function () {
          if (!isLandscape()) clearCssLock();
        }, 200);
      }
    });
  }

  function onReady() {
    sync();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady);
  } else {
    onReady();
  }

  window.addEventListener('orientationchange', function () {
    setTimeout(sync, 50);
    setTimeout(sync, 250);
    setTimeout(sync, 600);
  });
  window.addEventListener('resize', function () {
    setTimeout(sync, 50);
  }, { passive: true });
  document.addEventListener(
    'visibilitychange',
    function () {
      if (document.visibilityState === 'visible') sync();
    },
    false
  );
  // Native lock often requires a user gesture (and re-lock after each rotate)
  ['touchstart', 'pointerdown', 'click'].forEach(function (ev) {
    document.addEventListener(
      ev,
      function () {
        tryNativeLock();
        if (isPhoneLike() && isLandscape()) applyCssLock();
      },
      { passive: true, capture: true }
    );
  });
})();

/** Block long-press Select/Copy + Save image on login chrome (fields stay editable). */
(function blockNativeMenus() {
  const isEditable = function (t) {
    if (!t) return false;
    const tag = (t.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (t.isContentEditable) return true;
    return !!(t.closest && t.closest('input, textarea, select, [contenteditable="true"]'));
  };
  const block = function (e) {
    if (isEditable(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    return false;
  };
  document.addEventListener('contextmenu', block, true);
  document.addEventListener('selectstart', block, true);
  document.addEventListener('dragstart', block, true);
  document.addEventListener(
    'mousedown',
    function (e) {
      if (e.button === 2 && !isEditable(e.target)) e.preventDefault();
    },
    true
  );
})();

const loginForm = document.getElementById('login-form');
const loginPass = document.getElementById('login-pass');
const loginUser = document.getElementById('login-user');
const usernamePattern = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const currentDrive = /^\/drive\/([a-z0-9_-]+)\/?$/.exec(location.pathname);
const currentDrivePrefix = currentDrive ? '/drive/' + currentDrive[1] : '';
let pendingUsername = '';
if (currentDrive && loginUser) {
  loginUser.value = currentDrive[1];
  loginUser.readOnly = true;
  document.getElementById('switch-account').hidden = false;
}
const loginTotp = document.getElementById('login-totp');
const loginRecovery = document.getElementById('login-recovery');
const loginRecoveryWrap = document.getElementById('loginRecoveryWrap');
const useRecoveryToggle = document.getElementById('useRecoveryToggle');
const loginTotpLabel = document.getElementById('loginTotpLabel');
const totpModal = document.getElementById('totpModal');
const totpForm = document.getElementById('totp-form');
const totpModalErr = document.getElementById('totpModalErr');
const totpCancel = document.getElementById('totpCancel');
const totpSubmit = document.getElementById('totpSubmit');
const totpBackdrop = document.getElementById('totpBackdrop');
const passkeyBtn = document.getElementById('passkeyBtn');
const passkeyPanel = document.getElementById('passkeyPanel');
const totpCodePanel = document.getElementById('totpCodePanel');
const passkeyHint = document.getElementById('passkeyHint');
const loginError = document.getElementById('login-error');
const loginBtn = document.getElementById('login-btn');

/** Password held only until MFA completes (not written to storage). */
let pendingPassword = '';
let pendingPasskeyOptions = null;
/** 'totp' only — passkey MFA removed */
let mfaMode = 'totp';
let useRecoveryMode = false;

/* ---- WebAuthn helpers (no external browser package) ---- */
function b64urlToBuf(s) {
  const str = String(s || '');
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}
function bufToB64url(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function publicKeyCredentialToJSON(cred) {
  if (!cred) return null;
  const out = {
    id: cred.id,
    rawId: bufToB64url(cred.rawId),
    type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults
      ? cred.getClientExtensionResults()
      : {},
    response: {},
  };
  if (cred.authenticatorAttachment) {
    out.authenticatorAttachment = cred.authenticatorAttachment;
  }
  const r = cred.response;
  if (r.attestationObject) {
    out.response = {
      clientDataJSON: bufToB64url(r.clientDataJSON),
      attestationObject: bufToB64url(r.attestationObject),
    };
    if (typeof r.getTransports === 'function') {
      try {
        out.response.transports = r.getTransports();
      } catch (_) {}
    }
  } else {
    out.response = {
      clientDataJSON: bufToB64url(r.clientDataJSON),
      authenticatorData: bufToB64url(r.authenticatorData),
      signature: bufToB64url(r.signature),
      userHandle: r.userHandle ? bufToB64url(r.userHandle) : null,
    };
  }
  return out;
}
/** Prefer fingerprint/Face ID over slow hybrid (Google caBLE / QR). */
function prioritizeTransportsClient(transports) {
  if (!Array.isArray(transports) || !transports.length) return ['internal'];
  const rank = { internal: 0, hybrid: 2, usb: 3, nfc: 4, ble: 5 };
  const seen = {};
  return transports
    .filter(function (t) {
      if (!t || seen[t]) return false;
      seen[t] = true;
      return true;
    })
    .slice()
    .sort(function (a, b) {
      return (rank[a] != null ? rank[a] : 9) - (rank[b] != null ? rank[b] : 9);
    });
}
function isPhoneLikeUa() {
  try {
    if (window.matchMedia('(pointer: fine) and (min-width: 901px)').matches) return false;
    return (
      window.matchMedia('(max-width: 900px)').matches ||
      window.matchMedia('(pointer: coarse)').matches ||
      Math.min(window.innerWidth, window.innerHeight) <= 520
    );
  } catch (_) {
    return Math.min(window.innerWidth || 0, window.innerHeight || 0) <= 520;
  }
}
function prepGetOptions(optionsJSON) {
  const o = Object.assign({}, optionsJSON || {});
  o.challenge = b64urlToBuf(o.challenge);
  // Force platform UI first (Chrome/Android Google Password Manager)
  if (!Array.isArray(o.hints) || !o.hints.length) {
    o.hints = ['client-device'];
  } else if (o.hints.indexOf('client-device') === -1) {
    o.hints = ['client-device'].concat(o.hints);
  }
  if (typeof o.timeout !== 'number' || o.timeout < 15000) {
    o.timeout = 60000;
  }
  if (Array.isArray(o.allowCredentials)) {
    const phone = isPhoneLikeUa();
    o.allowCredentials = o.allowCredentials.map(function (c) {
      var transports = prioritizeTransportsClient(c.transports);
      // On phone: only internal — skip hybrid discovery that stalls Google sheet
      if (phone) transports = ['internal'];
      return Object.assign({}, c, {
        id: b64urlToBuf(c.id),
        transports: transports,
      });
    });
  }
  return o;
}
function webauthnSupported() {
  return !!(
    window.PublicKeyCredential &&
    navigator.credentials &&
    typeof navigator.credentials.get === 'function'
  );
}

/** Abort in-flight WebAuthn so a retry does not stack Google prompts. */
let passkeyAbort = null;
function abortPasskeyPrompt() {
  if (passkeyAbort) {
    try {
      passkeyAbort.abort();
    } catch (_) {}
    passkeyAbort = null;
  }
}

// Warm platform authenticator detection so first get() is snappier on mobile
(function warmWebAuthn() {
  try {
    if (
      window.PublicKeyCredential &&
      typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function'
    ) {
      PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(function () {});
    }
    if (
      window.PublicKeyCredential &&
      typeof PublicKeyCredential.isConditionalMediationAvailable === 'function'
    ) {
      PublicKeyCredential.isConditionalMediationAvailable().catch(function () {});
    }
  } catch (_) {}
})();

function syncCodeActionsLayout() {
  const actions = document.getElementById('codeActions');
  if (!actions) return;
  const showVerify = totpSubmit && !totpSubmit.hidden;
  actions.classList.toggle('is-dual', !!showVerify);
}

function setMfaMode(mode) {
  // Passkey removed — only TOTP / recovery UI remains for legacy 2FA
  mfaMode = 'totp';
  if (passkeyPanel) passkeyPanel.hidden = true;
  if (passkeyBtn) passkeyBtn.hidden = true;
  if (totpCodePanel) totpCodePanel.hidden = useRecoveryMode;
  if (loginRecoveryWrap) loginRecoveryWrap.hidden = !useRecoveryMode;
  if (totpSubmit) totpSubmit.hidden = false;
  if (loginTotpLabel) {
    loginTotpLabel.textContent = useRecoveryMode ? 'Masukkan recovery code' : 'Masukkan kode TOTP 6 digit';
  }
  if (passkeyHint) {
    if (useRecoveryMode) {
      passkeyHint.hidden = false;
      passkeyHint.textContent = 'Masukkan recovery code yang disimpan offline.';
    } else {
      passkeyHint.hidden = true;
    }
  }
  if (useRecoveryToggle) {
    useRecoveryToggle.textContent = useRecoveryMode
      ? 'Kembali ke kode 6 digit'
      : 'Pakai recovery code';
  }
  syncCodeActionsLayout();
}

function setRecoveryMode(on) {
  useRecoveryMode = !!on;
  setMfaMode(mfaMode);
  if (useRecoveryMode && loginRecovery) {
    loginRecovery.value = '';
    try {
      loginRecovery.focus({ preventScroll: true });
    } catch (_) {
      loginRecovery.focus();
    }
  } else if (loginTotp) {
    loginTotp.value = '';
    syncOtpCells();
    try {
      loginTotp.focus({ preventScroll: true });
    } catch (_) {
      loginTotp.focus();
    }
  }
}

if (useRecoveryToggle) {
  useRecoveryToggle.addEventListener('click', function () {
    setRecoveryMode(!useRecoveryMode);
  });
}

function fetchWithTimeout(url, options, timeoutMs) {
  options = Object.assign({}, options || {});
  let timer = null;
  if (!options.signal) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      options.signal = AbortSignal.timeout(timeoutMs);
    } else if (typeof AbortController !== 'undefined') {
      const controller = new AbortController();
      options.signal = controller.signal;
      timer = setTimeout(function () { controller.abort(); }, timeoutMs);
    }
  }
  return fetch(url, options).then(
    function (response) {
      if (timer) clearTimeout(timer);
      return response;
    },
    function (error) {
      if (timer) clearTimeout(timer);
      throw error;
    }
  );
}

// Show reason after idle auto-logout
try {
  const reason = sessionStorage.getItem('vraxtal_logout_reason' + currentDrivePrefix);
  if (reason) {
    sessionStorage.removeItem('vraxtal_logout_reason' + currentDrivePrefix);
    // deferred until DOM helpers exist - set after setStatus defined below
    window.__vraxtalLogoutReason = reason;
  }
} catch (e) { /* ignore */ }

function setStatus(msg, kind) {
  if (!loginError) return;
  loginError.textContent = msg || '';
  loginError.classList.remove('granted', 'error');
  if (kind) loginError.classList.add(kind);
}

function setLoading(on, label) {
  if (!loginBtn) return;
  loginBtn.disabled = !!on;
  if (label) loginBtn.textContent = label;
}

if (window.__vraxtalLogoutReason) {
  setStatus(String(window.__vraxtalLogoutReason).toUpperCase(), 'error');
  window.__vraxtalLogoutReason = null;
}

function setTotpErr(msg) {
  if (!totpModalErr) return;
  if (msg) {
    totpModalErr.textContent = msg;
    totpModalErr.hidden = false;
  } else {
    totpModalErr.textContent = '';
    totpModalErr.hidden = true;
  }
}

/** Keep popup inside visual viewport (above soft keyboard on mobile). */
function syncCodeModalViewport() {
  if (!totpModal || totpModal.hasAttribute('hidden')) return;
  const vv = window.visualViewport;
  if (!vv) {
    totpModal.style.top = '0';
    totpModal.style.left = '0';
    totpModal.style.width = '';
    totpModal.style.height = '';
    totpModal.style.setProperty('--vv-pad-top', '12px');
    return;
  }
  // Pin modal layer to the *visible* screen (excludes keyboard)
  const top = Math.max(0, vv.offsetTop || 0);
  const left = Math.max(0, vv.offsetLeft || 0);
  const height = Math.max(200, vv.height || window.innerHeight);
  const width = Math.max(200, vv.width || window.innerWidth);
  totpModal.style.top = top + 'px';
  totpModal.style.left = left + 'px';
  totpModal.style.width = width + 'px';
  totpModal.style.height = height + 'px';
  totpModal.style.right = 'auto';
  totpModal.style.bottom = 'auto';
  // Sit panel in upper portion of free space (~18% from top of visible area)
  const pad = Math.max(10, Math.round(height * 0.12));
  totpModal.style.setProperty('--vv-pad-top', pad + 'px');
}

function bindCodeModalViewport() {
  if (bindCodeModalViewport._on) return;
  const on = function () {
    syncCodeModalViewport();
  };
  bindCodeModalViewport._on = on;
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', on);
    window.visualViewport.addEventListener('scroll', on);
  }
  window.addEventListener('resize', on);
  window.addEventListener('orientationchange', on);
}

function unbindCodeModalViewport() {
  const on = bindCodeModalViewport._on;
  if (!on) return;
  if (window.visualViewport) {
    window.visualViewport.removeEventListener('resize', on);
    window.visualViewport.removeEventListener('scroll', on);
  }
  window.removeEventListener('resize', on);
  window.removeEventListener('orientationchange', on);
  bindCodeModalViewport._on = null;
  if (totpModal) {
    totpModal.style.top = '';
    totpModal.style.left = '';
    totpModal.style.width = '';
    totpModal.style.height = '';
    totpModal.style.right = '';
    totpModal.style.bottom = '';
    totpModal.style.removeProperty('--vv-pad-top');
  }
}

function openTotpModal(opts) {
  opts = opts || {};
  if (!totpModal) return;
  setTotpErr(opts.error || '');
  if (loginTotp) loginTotp.value = '';
  syncOtpCells();
  if (loginRecovery) loginRecovery.value = '';
  pendingPasskeyOptions = null;
  setRecoveryMode(false);
  setMfaMode('totp');
  try {
    document.body.dataset.scrollY = String(window.scrollY || 0);
  } catch (_) {}
  totpModal.removeAttribute('hidden');
  totpModal.setAttribute('aria-hidden', 'false');
  document.body.classList.add('code-modal-open');
  if (totpSubmit) {
    totpSubmit.disabled = false;
    totpSubmit.textContent = 'Verifikasi';
  }
  if (passkeyBtn) {
    passkeyBtn.hidden = true;
    passkeyBtn.disabled = true;
  }
  syncCodeActionsLayout();
  bindCodeModalViewport();
  syncCodeModalViewport();
  setTimeout(function () {
    if (loginTotp) {
      try {
        loginTotp.focus({ preventScroll: true });
      } catch (_) {
        loginTotp.focus();
      }
    }
  }, 40);
  setTimeout(syncCodeModalViewport, 120);
  setTimeout(syncCodeModalViewport, 320);
}

function closeTotpModal() {
  if (!totpModal) return;
  abortPasskeyPrompt();
  totpModal.setAttribute('hidden', '');
  totpModal.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('code-modal-open');
  unbindCodeModalViewport();
  try {
    const y = parseInt(document.body.dataset.scrollY || '0', 10);
    delete document.body.dataset.scrollY;
    window.scrollTo(0, y);
  } catch (_) {}
  setTotpErr('');
  if (loginTotp) loginTotp.value = '';
  syncOtpCells();
  pendingPassword = '';
  pendingPasskeyOptions = null;
}

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

async function doLogin(password, totp, recoveryCode, passkeyResponse) {
  const body = { username: pendingUsername, password: password };
  if (totp) body.totp = totp;
  if (recoveryCode) body.recoveryCode = recoveryCode;
  if (passkeyResponse) body.passkeyResponse = passkeyResponse;

  const res = await fetchWithTimeout(
    '/api/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    },
    45000
  );
  let data = {};
  try {
    data = await res.json();
  } catch (_) {}
  return { res: res, data: data };
}

async function runPasskeyLogin() {
  if (!pendingPassword) {
    closeTotpModal();
    setStatus('SESSION EXPIRED - RE-ENTER KEY', 'error');
    return;
  }
  if (!webauthnSupported()) {
    setTotpErr('PASSKEY NOT SUPPORTED — USE RECOVERY');
    return;
  }
  if (!pendingPasskeyOptions) {
    setTotpErr('NO CHALLENGE — RETRY LOGIN');
    return;
  }
  // Cancel previous prompt (double-tap / auto + manual)
  abortPasskeyPrompt();
  let controller = null;
  if (typeof AbortController !== 'undefined') {
    controller = new AbortController();
    passkeyAbort = controller;
  }
  if (passkeyBtn) {
    passkeyBtn.disabled = true;
    passkeyBtn.textContent = 'OPENING PASSKEY…';
  }
  setTotpErr('');
  try {
    const getOpts = {
      publicKey: prepGetOptions(pendingPasskeyOptions),
      mediation: 'required',
    };
    if (controller) getOpts.signal = controller.signal;
    const cred = await navigator.credentials.get(getOpts);
    if (passkeyAbort === controller) passkeyAbort = null;
    if (!cred) {
      setTotpErr('Verifikasi dibatalkan');
      if (passkeyBtn) {
        passkeyBtn.disabled = false;
        passkeyBtn.textContent = 'USE FINGERPRINT';
      }
      return;
    }
    if (passkeyBtn) passkeyBtn.textContent = 'VERIFYING…';
    const assertion = publicKeyCredentialToJSON(cred);
    const result = await doLogin(pendingPassword, '', '', assertion);
    const res = result.res;
    const data = result.data;

    if (res.status === 429) {
      setTotpErr(data.error || 'LOCKOUT');
      if (passkeyBtn) {
        passkeyBtn.disabled = false;
        passkeyBtn.textContent = 'USE FINGERPRINT';
      }
      return;
    }
    if (data.needPasskey && !data.ok) {
      if (data.passkeyOptions) pendingPasskeyOptions = data.passkeyOptions;
      setTotpErr(data.error || 'PASSKEY FAILED');
      if (passkeyBtn) {
        passkeyBtn.disabled = false;
        passkeyBtn.textContent = 'USE FINGERPRINT';
      }
      return;
    }
    if (!res.ok || !data.ok) {
      closeTotpModal();
      setStatus('WRONG CREDENTIALS', 'error');
      setLoading(false, 'Buka Vault');
      return;
    }
    if (totpModal) {
      totpModal.setAttribute('hidden', '');
      document.body.classList.remove('code-modal-open');
    }
    await onAccessGranted(data);
  } catch (err) {
    if (passkeyAbort === controller) passkeyAbort = null;
    const name = err && err.name ? err.name : '';
    // User cancelled or aborted previous prompt — keep CTA ready
    if (name === 'AbortError') {
      if (passkeyBtn) {
        passkeyBtn.disabled = false;
        passkeyBtn.textContent = 'USE FINGERPRINT';
      }
      return;
    }
    if (name === 'NotAllowedError') {
      setTotpErr('TAP USE FINGERPRINT TO RETRY');
    } else if (name === 'InvalidStateError') {
      setTotpErr('PASSKEY STATE ERROR');
    } else if (name === 'SecurityError') {
      setTotpErr('PASSKEY BLOCKED — CHECK HTTPS / DOMAIN');
    } else {
      setTotpErr('PASSKEY ERROR — TAP TO RETRY');
    }
    if (passkeyBtn) {
      passkeyBtn.disabled = false;
      passkeyBtn.textContent = 'USE FINGERPRINT';
    }
  }
}

async function onAccessGranted(data) {
  setStatus('Akses diberikan', 'granted');
  setLoading(true, 'OPENING...');
  if (data.csrfToken) {
    try {
      sessionStorage.setItem('vraxtal_csrf', data.csrfToken);
    } catch (_) {}
  }
  pendingPassword = '';
  await sleep(400);
  // Activate any waiting SW only after auth — never mid-typing on login
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        // Quiet update check; apply on next navigation, not via reload here
        if (typeof reg.update === 'function') {
          reg.update().catch(function () {});
        }
      }
    }
  } catch (_) {}
  // Full URL + cache-buster — avoids SW serving stale /vault shell
  window.location.href = data.vaultUrl + '?t=' + Date.now();
}

// PWA shell + install prompt (Android Chrome) / iOS tip
(function setupPwa() {
  const DISMISS_KEY = 'vraxtal_pwa_install_dismiss_v1';

  function isStandalone() {
    try {
      return (
        (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
        (window.navigator && window.navigator.standalone === true) ||
        document.documentElement.classList.contains('is-standalone')
      );
    } catch (e) {
      return false;
    }
  }

  function isIos() {
    const ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function wasDismissed() {
    try {
      return localStorage.getItem(DISMISS_KEY) === '1';
    } catch (e) {
      return false;
    }
  }

  function markDismissed() {
    try {
      localStorage.setItem(DISMISS_KEY, '1');
    } catch (e) { /* ignore */ }
  }

  function showBanner(mode, deferredPrompt) {
    const bar = document.getElementById('pwaInstall');
    const btn = document.getElementById('pwaInstallBtn');
    const dismiss = document.getElementById('pwaInstallDismiss');
    const title = document.getElementById('pwaInstallTitle');
    const hint = document.getElementById('pwaInstallHint');
    if (!bar || !btn || !dismiss) return;
    if (isStandalone() || wasDismissed()) return;

    if (mode === 'ios') {
      if (title) title.textContent = 'Add to Home Screen';
      if (hint) hint.textContent = 'Safari → Share → Add to Home Screen';
      btn.hidden = true;
    } else {
      if (title) title.textContent = 'Install VAULT';
      if (hint) hint.textContent = 'Pasang di HP biar buka seperti aplikasi';
      btn.hidden = false;
    }
    bar.hidden = false;

    dismiss.onclick = function () {
      bar.hidden = true;
      markDismissed();
    };

    if (mode === 'android' && deferredPrompt) {
      btn.onclick = function () {
        bar.hidden = true;
        deferredPrompt.prompt();
        Promise.resolve(deferredPrompt.userChoice)
          .then(function () {
            markDismissed();
          })
          .catch(function () {});
      };
    }
  }

  // Register SW only. Do NOT skipWaiting + reload on the login shell:
  // Chrome (esp. installed PWA) checks for SW updates on open/foreground and
  // that used to wipe the password mid-type via location.reload().
  // New SW activates after successful login (see onAccessGranted) or next cold start.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {});
  }

  if (isStandalone()) return;

  // Android/Chrome install event
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    showBanner('android', e);
  });

  // iOS: no beforeinstallprompt — show Share tip after short delay
  if (isIos() && !isStandalone() && !wasDismissed()) {
    setTimeout(function () {
      showBanner('ios', null);
    }, 1800);
  }
})();

if (loginForm) {
  loginForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    const username = loginUser.value.trim().toLowerCase();
    if (!usernamePattern.test(username)) {
      setStatus('Isi nama pengguna yang valid.', 'error');
      loginUser.focus();
      return;
    }
    pendingUsername = username;
    const pass = (loginPass && loginPass.value) || '';
    setStatus('Memverifikasi password...', null);
    setLoading(true, 'AUTHENTICATING...');

    const phaseTimer = setTimeout(function () {
      setStatus('DECRYPTING CHANNEL...', null);
    }, 450);

    try {
      const result = await doLogin(pass, '');
      const res = result.res;
      const data = result.data;

      clearTimeout(phaseTimer);

      if (res.status === 429) {
        setStatus(data.error || 'LOCKOUT - TRY AGAIN LATER', 'error');
        setLoading(false, 'Buka Vault');
        return;
      }

      // Password OK -> legacy TOTP second factor only (passkey removed)
      if (data.needTotp && !data.ok) {
        pendingPassword = pass;
        setStatus('SECOND FACTOR REQUIRED', null);
        setLoading(false, 'Buka Vault');
        openTotpModal({
          needTotp: true,
          error: data.error === 'Kode 2FA salah' ? 'INVALID' : '',
        });
        return;
      }

      if (!res.ok || !data.ok) {
        setStatus('Nama pengguna atau password salah.', 'error');
        if (loginPass) {
          loginPass.value = '';
          loginPass.focus();
        }
        closeTotpModal();
        setLoading(false, 'Buka Vault');
        return;
      }

      await onAccessGranted(data);
    } catch (err) {
      clearTimeout(phaseTimer);
      setStatus('CHANNEL ERROR - RETRY', 'error');
      setLoading(false, 'Buka Vault');
    }
  });
}

if (totpForm) {
  totpForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    let totpCode = '';
    let recoveryCode = '';
    if (useRecoveryMode) {
      recoveryCode = ((loginRecovery && loginRecovery.value) || '').trim();
      if (recoveryCode.length < 10) {
        setTotpErr('ENTER RECOVERY CODE');
        if (loginRecovery) loginRecovery.focus();
        return;
      }
    } else {
      totpCode = ((loginTotp && loginTotp.value) || '').replace(/\s/g, '');
      if (!/^\d{6}$/.test(totpCode)) {
        setTotpErr('ENTER 6-DIGIT CODE');
        if (loginTotp) loginTotp.focus();
        return;
      }
    }
    if (!pendingPassword) {
      closeTotpModal();
      setStatus('SESSION EXPIRED - RE-ENTER KEY', 'error');
      return;
    }

    setTotpErr('');
    if (totpSubmit) {
      totpSubmit.disabled = true;
      totpSubmit.textContent = 'Memverifikasi...';
    }

    try {
      const result = await doLogin(pendingPassword, totpCode, recoveryCode);
      const res = result.res;
      const data = result.data;

      if (res.status === 429) {
        setTotpErr(data.error || 'LOCKOUT');
        if (totpSubmit) {
          totpSubmit.disabled = false;
          totpSubmit.textContent = 'Verifikasi';
        }
        return;
      }

      if ((data.needTotp || data.needPasskey) && !data.ok) {
        if (data.passkeyOptions) pendingPasskeyOptions = data.passkeyOptions;
        setTotpErr(
          data.error && /recovery/i.test(data.error)
            ? 'INVALID RECOVERY CODE'
            : data.error === 'Kode 2FA salah' || data.error === 'Kode 2FA wajib'
              ? 'INVALID CODE'
              : data.error || 'INVALID CODE'
        );
        if (useRecoveryMode && loginRecovery) {
          loginRecovery.value = '';
          loginRecovery.focus();
        } else if (loginTotp) {
          loginTotp.value = '';
          syncOtpCells();
          loginTotp.focus();
        }
        if (totpSubmit) {
          totpSubmit.disabled = false;
          totpSubmit.textContent = 'Verifikasi';
        }
        return;
      }

      if (!res.ok || !data.ok) {
        closeTotpModal();
        setStatus('WRONG CREDENTIALS', 'error');
        setLoading(false, 'Buka Vault');
        if (loginPass) {
          loginPass.value = '';
          loginPass.focus();
        }
        return;
      }

      if (totpModal) {
        totpModal.setAttribute('hidden', '');
        document.body.classList.remove('code-modal-open');
      }
      await onAccessGranted(data);
    } catch (err) {
      setTotpErr('CHANNEL ERROR');
      if (totpSubmit) {
        totpSubmit.disabled = false;
        totpSubmit.textContent = 'Verifikasi';
      }
    }
  });
}

if (totpCancel) {
  totpCancel.addEventListener('click', function () {
    closeTotpModal();
    setStatus('', null);
    setLoading(false, 'Buka Vault');
    if (loginPass) loginPass.focus();
  });
}

if (totpBackdrop) {
  totpBackdrop.addEventListener('click', function () {
    if (totpCancel) totpCancel.click();
  });
}

document.addEventListener('keydown', function (e) {
  if (e.key !== 'Escape') return;
  if (totpModal && !totpModal.hasAttribute('hidden')) {
    if (totpCancel) totpCancel.click();
  }
});

/** Mirror the one real TOTP input into six visual boxes. */
function syncOtpCells() {
  const otpCells = document.querySelectorAll('.otp-cell');
  if (!loginTotp || !otpCells.length) return;
  const v = loginTotp.value;
  const focused = document.activeElement === loginTotp;
  const active = Math.min(v.length, otpCells.length - 1);
  otpCells.forEach(function (cell, i) {
    cell.textContent = v[i] || '';
    cell.classList.toggle('is-filled', i < v.length);
    cell.classList.toggle('is-active', focused && i === active);
  });
}

// Auto-format: digits only
if (loginTotp) {
  loginTotp.addEventListener('input', function () {
    const v = loginTotp.value.replace(/\D/g, '').slice(0, 6);
    if (loginTotp.value !== v) loginTotp.value = v;
    setTotpErr('');
    syncOtpCells();
  });
  loginTotp.addEventListener('focus', syncOtpCells);
  loginTotp.addEventListener('blur', syncOtpCells);
}

// Show / hide password (eye button next to the field)
document.querySelectorAll('[data-pass-toggle]').forEach(function (btn) {
  const input = document.getElementById(btn.getAttribute('data-pass-toggle'));
  if (!input) return;
  btn.addEventListener('click', function () {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', show ? 'true' : 'false');
    btn.setAttribute('aria-label', show ? 'Sembunyikan password' : 'Tampilkan password');
    try {
      input.focus({ preventScroll: true });
    } catch (_) {
      input.focus();
    }
  });
});

async function setupRegistration() {
  if (currentDrive) return;
  const showRegister = document.getElementById('show-register');
  const form = document.getElementById('register-form');
  const username = document.getElementById('register-user');
  const password = document.getElementById('register-pass');
  const confirm = document.getElementById('register-confirm');
  const challenge = document.getElementById('register-challenge');
  const submit = document.getElementById('register-submit');
  const message = document.getElementById('register-status');
  const title = document.getElementById('signInTitle');
  const policy = await fetchWithTimeout('/api/registration', {}, 8000).then((res) => res.json());
  if (!policy.enabled) return;
  showRegister.hidden = false;
  document.getElementById('register-policy').textContent = 'Satu akun per jaringan. Kuota drive ' +
    Math.round(policy.quotaBytes / (1024 * 1024)) + ' MB.';

  let widget;
  let token = '';
  function setMessage(value, kind = '') {
    message.textContent = value;
    message.className = 'status' + (kind ? ' ' + kind : '');
  }
  function showLogin() {
    form.reset();
    form.hidden = true;
    loginForm.hidden = false;
    showRegister.hidden = false;
    title.textContent = 'Masuk ke Vault';
    if (widget !== undefined) window.turnstile.reset(widget);
    token = '';
  }
  document.getElementById('show-login').addEventListener('click', () => {
    if (submit.disabled) return;
    showLogin();
    showRegister.focus();
  });
  showRegister.addEventListener('click', async () => {
    if (loginBtn.disabled) return;
    loginPass.value = '';
    loginForm.hidden = true;
    showRegister.hidden = true;
    form.hidden = false;
    title.textContent = 'Buat akun Vault';
    setMessage('');
    submit.disabled = true;
    username.focus();
    try {
      const ready = await fetchWithTimeout('/api/registration?start=1', {}, 8000).then((res) => res.json());
      if (!ready.enabled) throw new Error('Pendaftaran belum tersedia.');
      if (policy.siteKey && widget === undefined) {
        if (!window.turnstile) await new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
          const timer = setTimeout(() => {
            script.remove();
            reject(new Error('Verifikasi keamanan gagal dimuat.'));
          }, 10000);
          script.onload = () => { clearTimeout(timer); resolve(); };
          script.onerror = () => { clearTimeout(timer); script.remove(); reject(new Error('Verifikasi keamanan gagal dimuat.')); };
          document.head.appendChild(script);
        });
        await new Promise((resolve) => window.turnstile.ready(resolve));
        widget = window.turnstile.render(challenge, {
          sitekey: policy.siteKey, action: 'vault_register', size: 'flexible',
          callback: (value) => { token = value; },
          'expired-callback': () => { token = ''; },
          'error-callback': () => { token = ''; setMessage('Verifikasi keamanan gagal. Coba lagi.', 'error'); },
        });
      }
    } catch (err) {
      setMessage(err.message || 'Formulir belum bisa dimuat.', 'error');
    } finally {
      submit.disabled = false;
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    if (password.value !== confirm.value) return setMessage('Konfirmasi password tidak cocok.', 'error');
    if (new TextEncoder().encode(password.value).length > 72) return setMessage('Password maksimal 72 byte.', 'error');
    if (policy.siteKey && !token) return setMessage('Selesaikan verifikasi keamanan dulu.', 'error');
    submit.disabled = true;
    setMessage('Membuat akun dan drive…');
    try {
      const response = await fetchWithTimeout('/api/register', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.value, password: password.value, turnstileToken: token }),
      }, 20000);
      const data = await response.json();
      if (!response.ok) return setMessage(data.error || 'Akun belum berhasil dibuat.', 'error');
      showLogin();
      loginUser.value = data.username;
      setStatus('Akun dan drive siap. Masuk dengan password baru.', 'granted');
      loginPass.focus();
    } catch (_) {
      setMessage('Koneksi terputus. Coba masuk dulu sebelum mengulang pendaftaran.', 'error');
    } finally {
      submit.disabled = false;
      if (!form.hidden && widget !== undefined) window.turnstile.reset(widget);
      token = '';
    }
  });
}

setupRegistration().catch(() => {});
