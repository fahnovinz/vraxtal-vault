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

  function apply() {
    const dark = mode === 'dark' || (mode === 'system' && system.matches);
    root.dataset.theme = dark ? 'dark' : 'light';
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.content = dark ? '#121316' : '#f6f6f4';
    const colorScheme = document.querySelector('meta[name="color-scheme"]');
    if (colorScheme) colorScheme.content = dark ? 'dark' : 'light';
    const picker = document.querySelector('#appearanceMode');
    if (picker) picker.value = mode;
  }

  apply();
  system.addEventListener('change', apply);
  window.addEventListener('storage', function (event) {
    if (event.key !== key && event.key !== null) return;
    mode = modes.includes(event.newValue) ? event.newValue : 'system';
    apply();
  });
  document.addEventListener('DOMContentLoaded', function () {
    const picker = document.querySelector('#appearanceMode');
    if (picker) {
      picker.value = mode;
      picker.addEventListener('change', function () {
        mode = picker.value;
        try { localStorage.setItem(key, mode); } catch { /* Apply in this tab. */ }
        apply();
      });
    }
  });
})();
