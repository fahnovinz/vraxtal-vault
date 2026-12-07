'use strict';

(function () {
  const root = document.documentElement;
  const key = 'vraxtal_appearance';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const modes = ['system', 'light', 'dark'];
  let mode = 'system';
  try {
    const saved = localStorage.getItem(key);
    if (modes.includes(saved)) mode = saved;
  } catch { /* Storage can be disabled. */ }

  function pickers() {
    return document.querySelectorAll('#appearanceMode,[data-theme-picker]');
  }

  function apply() {
    const dark = mode === 'dark' || (mode === 'system' && system.matches);
    root.dataset.theme = dark ? 'dark' : 'light';
    document.body?.classList.toggle('theme-light', !dark);
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.content = dark ? '#0a0e1a' : '#f8f7f4';
    const colorScheme = document.querySelector('meta[name="color-scheme"]');
    if (colorScheme) colorScheme.content = root.dataset.theme;
    pickers().forEach(picker => { picker.value = mode; });
  }

  apply();
  system.addEventListener('change', apply);
  window.addEventListener('storage', function (event) {
    if (event.key !== key && event.key !== null) return;
    mode = modes.includes(event.newValue) ? event.newValue : 'system';
    apply();
  });
  document.addEventListener('DOMContentLoaded', function () {
    apply();
    pickers().forEach(function (picker) {
      picker.addEventListener('change', function () {
        mode = picker.value;
        try { localStorage.setItem(key, mode); } catch { /* Apply in this tab. */ }
        apply();
      });
    });

    const visibility = document.querySelector('#loginPasswordVisibility');
    if (visibility) {
      const password = document.querySelector('#login-pass');
      const warning = document.querySelector('#capsLockWarning');
      const updateCapsLock = event => { warning.hidden = !event.getModifierState('CapsLock'); };
      password.addEventListener('keydown', updateCapsLock);
      password.addEventListener('keyup', updateCapsLock);
      password.addEventListener('blur', () => { warning.hidden = true; });
      visibility.addEventListener('click', function () {
        const show = password.type === 'password';
        password.type = show ? 'text' : 'password';
        visibility.setAttribute('aria-pressed', String(show));
        visibility.setAttribute('aria-label', show ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi');
        visibility.querySelector('use').setAttribute('href', '/icons/lucide.svg?v=149#' + (show ? 'eye-off' : 'eye'));
        password.focus({ preventScroll: true });
      });
    }

    const otp = document.querySelector('#login-totp');
    if (otp) {
      const cells = document.querySelectorAll('.totp-cells span');
      const paintOtp = () => {
        const active = Math.min(otp.selectionStart ?? otp.value.length, cells.length - 1);
        cells.forEach((cell, index) => {
          cell.textContent = otp.value[index] || '';
          cell.classList.toggle('is-current', index === active);
        });
      };
      otp.addEventListener('input', () => {
        otp.value = otp.value.replace(/\D/g, '').slice(0, 6);
        paintOtp();
      });
      otp.addEventListener('paste', event => {
        const code = event.clipboardData?.getData('text').replace(/\D/g, '');
        if (!code || code.length < 6) return;
        event.preventDefault();
        otp.value = code.slice(0, 6);
        otp.dispatchEvent(new Event('input', { bubbles: true }));
      });
      otp.addEventListener('vraxtal:otp-reset', paintOtp);
      ['focus','click','keyup','select'].forEach(type => otp.addEventListener(type, paintOtp));
      const overlay = document.querySelector('#totpModal');
      const stage = document.querySelector('.stage');
      new MutationObserver(() => {
        stage.inert = !overlay.hidden;
        paintOtp();
        if (overlay.hidden && (overlay.contains(document.activeElement) || document.activeElement === document.body)) {
          document.querySelector('#login-btn').focus({ preventScroll: true });
        }
      })
        .observe(overlay, { attributeFilter: ['hidden'] });
    }
  });
})();
