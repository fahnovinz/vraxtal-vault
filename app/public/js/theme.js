/* VRAXTAL VAULT — light/dark theme.
 * Loaded synchronously in <head> (before the stylesheets) so the first paint
 * already uses the right palette. External file: CSP allows script-src 'self' only.
 * Stores only the visual preference ('light' | 'dark') — nothing sensitive. */
(function () {
  'use strict';
  var KEY = 'vraxtal_theme';
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var BAR = { light: '#f6f6f4', dark: '#0e0f11' };

  function stored() {
    try {
      var v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : '';
    } catch (e) {
      return '';
    }
  }

  function resolved() {
    return stored() || (media && media.matches ? 'dark' : 'light');
  }

  function syncToggles(theme) {
    var next = theme === 'dark' ? 'terang' : 'gelap';
    var buttons = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
      buttons[i].setAttribute('aria-label', 'Ganti ke mode ' + next);
      buttons[i].setAttribute('title', 'Mode ' + next);
    }
  }

  function apply(theme) {
    root.setAttribute('data-theme', theme);
    root.style.colorScheme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', BAR[theme]);
    syncToggles(theme);
  }

  apply(resolved());

  if (media) {
    var onSystemChange = function () {
      if (!stored()) apply(resolved());
    };
    if (media.addEventListener) media.addEventListener('change', onSystemChange);
    else if (media.addListener) media.addListener(onSystemChange);
  }

  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-theme-toggle]') : null;
    if (!btn) return;
    var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    try {
      localStorage.setItem(KEY, next);
    } catch (err) { /* private mode: theme still switches for this page */ }
    apply(next);
  });

  document.addEventListener('DOMContentLoaded', function () {
    syncToggles(root.getAttribute('data-theme') || resolved());
  });
})();
