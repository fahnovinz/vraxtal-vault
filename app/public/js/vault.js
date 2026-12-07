'use strict';

(function () {
  const { icon, fileIcon, fileName, interpretType, trapFocus } = window.VaultUi;
  const drive = /^\/drive\/([a-z0-9_-]+)\/vault\/?$/.exec(location.pathname);
  const drivePrefix = drive ? '/drive/' + drive[1] : '';
  const loginUrl = drivePrefix + '/';
  const apiUrl = (route) => '/api' + drivePrefix + route.slice(4);

  /** True for fields where selection/paste must still work. */
  function isEditableTarget(t) {
    if (!t) return false;
    const tag = (t.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (t.isContentEditable) return true;
    if (typeof t.closest === 'function' && t.closest('input, textarea, select, [contenteditable="true"]')) {
      return true;
    }
    return false;
  }

  // Block long-press "Select all / Copy" + image save menus on all non-editable UI.
  function blockNativeTextMenu(e) {
    if (isEditableTarget(e.target)) return;
    if (e.type === 'contextmenu' && e.target.closest('.media-card,.doc-card')) return;
    e.preventDefault();
    e.stopPropagation();
    return false;
  }
  document.addEventListener('contextmenu', blockNativeTextMenu, true);
  document.addEventListener('selectstart', blockNativeTextMenu, true);
  document.addEventListener(
    'dragstart',
    function (e) {
      if (isEditableTarget(e.target)) return;
      e.preventDefault();
    },
    true
  );

  function storageGet(areaName, key, fallback) {
    try {
      const area = window[areaName];
      const value = area && area.getItem(key);
      return value == null ? fallback : value;
    } catch (e) {
      return fallback;
    }
  }

  function storageSet(areaName, key, value) {
    try {
      const area = window[areaName];
      if (area) area.setItem(key, value);
      return true;
    } catch (e) {
      return false;
    }
  }

  function storageRemove(areaName, key) {
    try {
      const area = window[areaName];
      if (area) area.removeItem(key);
    } catch (e) { /* storage can be disabled */ }
  }

  const state = {
    kind: 'all',
    items: [],
    query: '',
    current: null,
    csrfToken: '',
    total: 0,
    offset: 0,
    limit: 50,
    sort: storageGet('localStorage', 'vraxtal_sort', 'newest'),
    pinnedOnly: false,
    smartFilter: '',
    hasMore: false,
    loadingMore: false,
    loadMoreBlockedUntil: 0,
    photoPreload: null,
    listAbort: null,
    selectMode: false,
    selected: {},
    selectionAnchor: null,
    inspectorId: null,
    tagFilter: '',
    allTags: [],
    loadGen: 0,
    uploading: false,
    uploadQueue: [],
    queueDraining: false,
    uploadPaused: false,
    uploadCancelled: false,
    uploadWaiters: [],
    activeXhrs: [],
    activeUploadIds: {},
    actionItem: null,
    config: {
      maxFileSize: 500 * 1024 * 1024,
      maxChunkSize: 8 * 1024 * 1024,
      recommendedChunkSize: 8 * 1024 * 1024,
      directUploadMaxBytes: 32 * 1024 * 1024,
      maxFilesPerRequest: 100,
      notesMaxLen: 2000,
    },
    counts: { total: 0, photos: 0, videos: 0, documents: 0, trash: 0 },
    // Viewer: bump on each open so stale video events never fight the next item
    viewerSeq: 0,
    viewerOpener: null,
    videoCleanup: null,
    // Auto-logout after idle (default 5 min; server session matches)
    idleLogoutMs: 5 * 60 * 1000,
    lastActivityAt: Date.now(),
    idleTimer: null,
  };

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  function makeRequestError(message, status, retryAfterMs) {
    const err = new Error(message || 'Request gagal');
    err.status = Number(status) || 0;
    err.retryAfterMs = Math.max(0, Number(retryAfterMs) || 0);
    return err;
  }

  function parseRetryAfter(value) {
    if (!value) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(value);
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
  }

  function createTimeoutSignal(ms, externalSignal) {
    const timeout = Math.max(1, Number(ms) || 20000);
    if (externalSignal && externalSignal.aborted) {
      return { signal: externalSignal, cancel: function () {} };
    }
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      if (!externalSignal) return { signal: AbortSignal.timeout(timeout), cancel: function () {} };
      if (typeof AbortSignal.any === 'function') {
        return { signal: AbortSignal.any([externalSignal, AbortSignal.timeout(timeout)]), cancel: function () {} };
      }
    }
    if (typeof AbortController !== 'undefined') {
      const controller = new AbortController();
      const abort = function () { controller.abort(); };
      const timer = setTimeout(abort, timeout);
      if (externalSignal) externalSignal.addEventListener('abort', abort, { once: true });
      return {
        signal: controller.signal,
        cancel: function () {
          clearTimeout(timer);
          if (externalSignal) externalSignal.removeEventListener('abort', abort);
        },
      };
    }
    return { signal: null, cancel: function () {} };
  }

  function toast(msg, type, undo) {
    const el = $('#toast');
    if (!el) return;
    $('#toastText').textContent = msg;
    const button = $('#toastUndo');
    button.hidden = !undo;
    button.onclick = undo ? function () { button.hidden = true; undo(); } : null;
    el.className = 'toast show' + (type ? ' ' + type : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () {
      el.className = 'toast';
      button.hidden = true;
      button.onclick = null;
    }, undo ? 7000 : 3200);
  }

  function api(path, opts) {
    opts = opts || {};
    const method = (opts.method || 'GET').toUpperCase();
    const headers = Object.assign({}, opts.headers || {});
    if (method !== 'GET' && method !== 'HEAD' && state.csrfToken) {
      headers['X-CSRF-Token'] = state.csrfToken;
    }
    const timed = createTimeoutSignal(opts.timeout || 20000, opts.signal);
    const init = {
      method: method,
      credentials: 'same-origin',
      headers: headers,
    };
    if (timed.signal) init.signal = timed.signal;
    if (opts.body instanceof FormData) {
      init.body = opts.body;
    } else if (opts.body != null) {
      init.headers['Content-Type'] = 'application/json';
      init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }
    return fetch(apiUrl(path), init).then(function (res) {
      if (res.status === 401) {
        if (!state.locking) { state.locking = true; clearPrivateUi(); }
        window.location.replace(loginUrl);
        return Promise.reject(makeRequestError('Unauthorized', 401));
      }
      if (res.ok && !state.locking) state.idleLastVerifiedAt = Date.now();
      // bulk zip returns binary (don't parse as JSON)
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.indexOf('application/zip') !== -1) {
        if (!res.ok) {
          throw makeRequestError('Download gagal', res.status, parseRetryAfter(res.headers.get('retry-after')));
        }
        return res.blob().then(function (blob) {
          return { ok: true, blob: blob };
        });
      }
      return res
        .json()
        .catch(function (err) {
          if (timed.signal && timed.signal.aborted) throw err;
          return {};
        })
        .then(function (data) {
          if (!res.ok) {
            const err = makeRequestError(
              data.error || 'Request gagal',
              res.status,
              parseRetryAfter(res.headers.get('retry-after'))
            );
            err.data = data;
            throw err;
          }
          if (data.csrfToken) state.csrfToken = data.csrfToken;
          return data;
        });
    }).catch(function (err) {
      if (timed.signal && timed.signal.aborted && !(opts.signal && opts.signal.aborted)) {
        throw makeRequestError('Request timeout', 0);
      }
      throw err;
    }).finally(timed.cancel);
  }

  function ensureCsrf() {
    return api('/api/csrf', { timeout: 10000 }).then(function (data) {
      if (data && data.token) state.csrfToken = data.token;
      return state.csrfToken;
    });
  }

  function markActivity() {
    if (!$('#idleWarning')?.open) state.lastActivityAt = Date.now();
  }

  function forceLogout(reason) {
    if (state.locking) return;
    state.locking = true;
    clearPrivateUi();
    try {
      if (state.idleTimer) {
        clearInterval(state.idleTimer);
        state.idleTimer = null;
      }
    } catch (e) { /* ignore */ }
    // Best-effort server logout (may already be expired)
    api('/api/logout', { method: 'POST', timeout: 5000 })
      .catch(function () {})
      .then(function () {
        try {
          sessionStorage.setItem(
            'vraxtal_logout_reason' + drivePrefix,
            reason || 'Sesi berakhir. Masuk kembali untuk membuka Vault.'
          );
        } catch (e2) { /* ignore */ }
        window.location.replace(loginUrl);
      });
  }

  function idleMs() {
    return Date.now() - (state.lastActivityAt || 0);
  }

  function checkIdleLogout() {
    if (state.locking) return;
    if (state.uploading) { markActivity(); return; }
    const last = Math.min(state.lastActivityAt, state.idleLastVerifiedAt || state.lastActivityAt);
    const remaining = last + state.idleLogoutMs - Date.now();
    if (remaining <= 0) {
      forceLogout('Sesi terkunci karena tidak ada aktivitas.');
    } else if (remaining <= 30000 && document.visibilityState === 'visible') {
      const dialog = $('#idleWarning');
      $('#idleSeconds').textContent = Math.ceil(remaining / 1000);
      if (!dialog.open) dialog.showModal();
    }
  }

  function startIdleWatch() {
    markActivity();
    const bump = function () {
      markActivity();
    };
    ['pointerdown', 'keydown', 'touchstart', 'click'].forEach(function (ev) {
      document.addEventListener(ev, bump, { passive: true, capture: true });
    });
    // Scroll/mousemove can fire dozens of times per frame. A short throttle keeps
    // idle tracking accurate without adding work to every rendered scroll frame.
    let activityTimer = 0;
    const bumpMotion = function () {
      if (activityTimer) return;
      markActivity();
      activityTimer = window.setTimeout(function () {
        activityTimer = 0;
      }, 250);
    };
    window.addEventListener('scroll', bumpMotion, { passive: true });
    document.addEventListener('mousemove', bumpMotion, { passive: true, capture: true });
    document.addEventListener(
      'visibilitychange',
      function () {
        if (document.visibilityState === 'visible') {
          checkIdleLogout();
        }
      },
      { passive: true }
    );
    window.addEventListener(
      'focus',
      function () {
        checkIdleLogout();
      },
      { passive: true }
    );
    const warning = $('#idleWarning');
    warning.addEventListener('cancel', event => event.preventDefault());
    const stay = $('#staySignedIn');
    stay.addEventListener('click', function () {
      stay.disabled = true;
      api('/api/auth/verify', { timeout: 5000 }).then(function () {
        warning.close();
        markActivity();
      }).catch(function () { toast('Gagal memperpanjang sesi. Coba lagi.'); })
        .finally(function () { stay.disabled = false; });
    });
    if (state.idleTimer) clearInterval(state.idleTimer);
    state.idleTimer = setInterval(checkIdleLogout, 1000);
  }

  function formatSize(n) {
    const bytes = Number(n);
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return Math.round(bytes) + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    const exponent = Math.min(units.length, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / 1024 ** exponent).toLocaleString('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' ' + units[exponent - 1];
  }

  const dateFormat = new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  const relativeDate = new Intl.RelativeTimeFormat('id-ID', { numeric: 'auto' });

  function formatDate(iso, relative = false) {
    if (!iso) return '—';
    const date = new Date(/^\d{4}-\d{2}-\d{2} /.test(iso) ? iso.replace(' ', 'T') + 'Z' : iso);
    if (!Number.isFinite(date.getTime())) return iso;
    const minutes = Math.floor((Date.now() - date.getTime()) / 60000);
    if (relative && minutes >= 0) {
      if (minutes === 0) return 'Baru saja';
      if (minutes < 60) return relativeDate.format(-minutes, 'minute');
      if (minutes < 1440) return relativeDate.format(-Math.floor(minutes / 60), 'hour');
      if (minutes < 2880) return 'Kemarin';
    }
    return dateFormat.format(date);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function kindLabel(k) {
    return ({ photo: 'Foto', video: 'Video', document: 'Dokumen' })[k] || k;
  }

  function itemMediaKind(item) {
    if (!item) return null;
    if (item.mediaKind === 'photo' || item.mediaKind === 'video') return item.mediaKind;
    if (item.kind === 'photo' || item.kind === 'video') return item.kind;
    return null;
  }

  function isPdf(item) {
    if (!item) return false;
    const m = (item.mimeType || '').toLowerCase();
    const n = (item.name || '').toLowerCase();
    return m === 'application/pdf' || n.endsWith('.pdf');
  }

  function pickFiles() {
    const input = $('#fileInput');
    if (input) input.click();
  }

  function selectedIds() {
    return Object.keys(state.selected).filter(function (id) {
      return state.selected[id];
    });
  }

  function updateBulkBar() {
    const bar = $('#bulkBar');
    const count = selectedIds().length;
    const inTrash = state.kind === 'trash';
    const toggle = $('#librarySelectToggle');
    toggle.setAttribute('aria-pressed', String(state.selectMode));
    toggle.textContent = state.selectMode ? 'Selesai' : 'Pilih';
    if (!bar) return;
    // Selection is active whenever any card is selected (long-press multi-select)
    if (count === 0) {
      bar.setAttribute('hidden', '');
      return;
    }
    bar.removeAttribute('hidden');
    const c = $('#bulkCount');
    if (c) c.textContent = count + ' dipilih';
    const dl = $('#bulkDownload');
    const restore = $('#bulkRestore');
    const trash = $('#bulkTrash');
    const purge = $('#bulkPurge');
    if (dl) dl.hidden = inTrash;
    if (restore) restore.hidden = !inTrash;
    if (trash) trash.hidden = inTrash;
    if (purge) purge.hidden = !inTrash;
    $('#bulkTags').hidden = inTrash;
    $('#bulkMove').hidden = inTrash;
  }

  function setSelectMode(on) {
    const next = !!on;
    const was = state.selectMode;
    state.selectMode = next;
    if (!next) { state.selected = {}; state.selectionAnchor = null; }
    document.body.classList.toggle('select-mode', state.selectMode);
    updateBulkBar();
    // Full re-render when entering/leaving so checkmarks show/hide
    if (was !== next) render();
    else if (!next) render();
  }

  function ensureSelectMode() {
    if (state.selectMode) return;
    state.selectMode = true;
    document.body.classList.add('select-mode');
  }

  function toggleSelect(id, opts) {
    opts = opts || {};
    if (!id) return;
    const entering = !state.selectMode;
    if (state.selected[id]) delete state.selected[id];
    else {
      ensureSelectMode();
      state.selected[id] = true;
    }

    const count = selectedIds().length;
    if (count === 0) {
      setSelectMode(false);
      return;
    }

    document.body.classList.add('select-mode');
    state.selectMode = true;
    updateBulkBar();

    if (entering || opts.forceRender) {
      render();
      return;
    }
    // update DOM class without full re-render
    $$('[data-id="' + id + '"]').forEach(function (el) {
      if (el.classList.contains('media-card') || el.classList.contains('doc-card')) {
        el.classList.toggle('is-selected', !!state.selected[id]);
        const check = el.querySelector('.select-check');
        if (check) {
          check.classList.toggle('on', !!state.selected[id]);
          check.setAttribute('aria-pressed', String(Boolean(state.selected[id])));
        }
      }
    });
  }

  /** Long-press a card to start/toggle multi-select (replaces Select mode button). */
  function selectByLongPress(id) {
    if (!id) return;
    const entering = !state.selectMode;
    if (entering) {
      state.selectMode = true;
      state.selected = {};
      state.selected[id] = true;
      document.body.classList.add('select-mode');
      updateBulkBar();
      render();
    } else {
      toggleSelect(id);
    }
    try {
      if (navigator.vibrate) navigator.vibrate(14);
    } catch (e) { /* ignore */ }
    // Suppress the synthetic click/open that follows a long-press
    state._suppressCardOpen = true;
    clearTimeout(selectByLongPress._t);
    selectByLongPress._t = setTimeout(function () {
      state._suppressCardOpen = false;
    }, 450);
  }

  // -- Viewer ------------------------------------------------

  let viewerHistoryId = null;
  let viewerBackPending = false;

  function setViewerLoading(on) {
    const el = $('#viewerLoading');
    if (!el) return;
    if (on) el.removeAttribute('hidden');
    else el.setAttribute('hidden', '');
  }

  /** True if target is (or sits under) an image/video we never want browser "Save/Download" on. */
  function isProtectedMediaTarget(t) {
    if (!t) return false;
    const tag = t.tagName;
    if (tag === 'IMG' || tag === 'VIDEO' || tag === 'PICTURE' || tag === 'SOURCE' || tag === 'CANVAS') {
      return true;
    }
    if (typeof t.closest !== 'function') return false;
    return !!(
      t.closest('img, video, picture, canvas') ||
      t.closest('.media-thumb') ||
      t.closest('.viewer-stage') ||
      t.closest('#lightboxContent') ||
      t.closest('.logo-mark') ||
      t.closest('.seal') ||
      t.closest('.sidebar-brand')
    );
  }

  /** Block browser long-press / right-click save - download only via app button */
  function guardMediaElement(el) {
    if (!el || el._vraxtalGuard) return;
    el._vraxtalGuard = true;
    el.setAttribute('draggable', 'false');
    el.setAttribute('oncontextmenu', 'return false');
    const block = function (e) {
      e.preventDefault();
      e.stopPropagation();
      return false;
    };
    el.addEventListener('contextmenu', block, true);
    el.addEventListener('dragstart', block, true);
  }

  function installMediaDownloadGuards() {
    if (document.documentElement._vraxtalMediaGuard) return;
    document.documentElement._vraxtalMediaGuard = true;

    guardMediaElement($('#lightboxImg'));
    guardMediaElement($('#lightboxVideo'));
    const stage = $('#viewerStage');
    if (stage) guardMediaElement(stage);

    // Extra media hardening (early page-level guards already block most callouts).
    const blockIfMedia = function (e) {
      if (isProtectedMediaTarget(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }
    };
    document.addEventListener('contextmenu', blockIfMedia, true);
    document.addEventListener('dragstart', blockIfMedia, true);
    document.addEventListener('selectstart', blockIfMedia, true);
    document.addEventListener(
      'mousedown',
      function (e) {
        if (e.button === 2 && !isEditableTarget(e.target)) {
          e.preventDefault();
        }
      },
      true
    );
  }

  /** Abort in-flight video network + drop listeners (critical when swiping mid-play). */
  function hardResetVideo(vid) {
    if (!vid) return;
    if (typeof state.videoCleanup === 'function') {
      try {
        state.videoCleanup();
      } catch (e) { /* ignore */ }
      state.videoCleanup = null;
    }
    try {
      vid.pause();
    } catch (e) { /* ignore */ }
    try {
      vid.removeAttribute('src');
      vid.removeAttribute('poster');
      while (vid.firstChild) vid.removeChild(vid.firstChild);
      // none = stop browser from keeping old buffer / range requests alive
      vid.preload = 'none';
      vid.load();
    } catch (e) { /* ignore */ }
  }

  /** Cancel an in-flight hi-res preview preload (fast swiping leaves them running). */
  function cancelPhotoPreload() {
    const p = state.photoPreload;
    state.photoPreload = null;
    if (!p) return;
    try {
      p.onload = null;
      p.onerror = null;
      p.src = 'data:,'; // swapping src aborts the pending fetch in modern browsers
    } catch (e) { /* ignore */ }
  }

  function hideAllViewers() {
    const img = $('#lightboxImg');
    const vid = $('#lightboxVideo');
    const pdf = $('#lightboxPdf');
    const doc = $('#lightboxDoc');
    const audio = $('#lightboxAudio');
    if (audio?.hasAttribute('src')) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      audio.classList.add('hidden');
    }
    if (img) {
      cancelPhotoPreload();
      img.classList.add('hidden');
      img.classList.remove('is-blur', 'is-sharp', 'is-zoomed');
      img.removeAttribute('src'); // release decoded preview bytes
    }
    if (vid) {
      vid.classList.add('hidden');
      hardResetVideo(vid);
    }
    if (pdf?.hasAttribute('src')) {
      // Removing the loaded frame avoids adding an about:blank navigation.
      const blank = pdf.cloneNode(false);
      blank.removeAttribute('src');
      blank.classList.add('hidden');
      pdf.replaceWith(blank);
    }
    if (doc) doc.classList.add('hidden');
  }

  function canBrowseMedia(item) {
    const mk = itemMediaKind(item);
    return item && (mk === 'photo' || mk === 'video') && !isPdf(item);
  }

  function updateLightboxNav(item) {
    const list = item ? state.items : [];
    const index = list.findIndex(function (entry) { return entry.id === item.id; });
    const showNav = list.length > 1 && index >= 0;
    $('#lightboxNav').hidden = !showNav;
    $('#lightboxPos').textContent = showNav ? (index + 1) + ' / ' + list.length : '';
  }

  function navigateViewer(delta) {
    if (!state.current) return;
    const list = state.items;
    if (list.length < 2) return;
    let idx = -1;
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === state.current.id) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return;
    // wrap around
    const nextIdx = (idx + delta + list.length) % list.length;
    openViewer(list[nextIdx]);
  }

  function openViewerDetails() {
    const item = state.current;
    if (!item) return;

    $('#viewerDetailsName').textContent = item.name;
    $('#viewerDetailsSize').textContent = formatSize(item.size);
    $('#viewerDetailsDate').textContent = formatDate(item.createdAt);

    const tagsEl = $('#lightboxTags');
    const tags = item.tags || [];
    tagsEl.hidden = tags.length === 0;
    tagsEl.innerHTML = tags.map(function (tag) {
      const label = escapeHtml(tag);
      return '<button type="button" class="tag-chip" data-action="filter-tag" data-tag="' + label + '">' + label + '</button>';
    }).join('');

    const note = String(item.notes || '').trim();
    $('#viewerNoteCard').hidden = !note;
    $('#viewerNoteText').textContent = note;
    $('#viewerNoteStatus').textContent = '';
    $('#viewerDetails').showModal();
  }

  function openViewer(item, opener) {
    if (!item || viewerBackPending) return;
    if (state.selectMode) {
      toggleSelect(item.id);
      return;
    }

    const lb = $('#lightbox');
    if (!lb) return;
    const opening = !lb.classList.contains('is-open');
    if (opening) {
      state.viewerOpener = opener || document.activeElement;
      if (!history.state?.vaultPreview) {
        try {
          history.pushState({ ...history.state, vaultPreview: true }, '');
        } catch (err) { /* browser can restrict history changes */ }
      }
    }
    viewerHistoryId = item.id;
    state.current = item;
    $('#viewerDetails').close();

    // Reset any in-progress finger-drag transform on the stage
    const stage = $('#viewerStage');
    if (stage) {
      stage.classList.remove('is-finger-drag', 'is-finger-snap');
      stage.style.transform = '';
      stage.style.opacity = '';
    }

    hideAllViewers();
    setViewerLoading(true);

    const name = $('#lightboxName');
    name.textContent = item.name;
    name.title = item.name;
    updateLightboxNav(item);

    const viewKind = item.deletedAt ? '' : itemMediaKind(item) || item.kind;
    const pdfFile = !item.deletedAt && isPdf(item);
    const zoom = $('#lightboxZoom');
    zoom.hidden = viewKind !== 'photo' || Boolean(item.deletedAt);
    zoom.setAttribute('aria-pressed', 'false');
    zoom.setAttribute('aria-label', 'Perbesar gambar');
    zoom.querySelector('use').setAttribute('href', '/icons/lucide.svg?v=149#zoom-in');
    $('#lightboxDownload').hidden = Boolean(item.deletedAt);
    $('#lightboxDocDownload').hidden = Boolean(item.deletedAt);
    if (viewKind === 'photo') {
      const img = $('#lightboxImg');
      guardMediaElement(img);
      img.alt = item.name;
      img.setAttribute('draggable', 'false');
      const thumbUrl = apiUrl('/api/files/' + item.id + '/thumb');
      const previewUrl = apiUrl('/api/files/' + item.id + '/preview');
      img.classList.remove('hidden');
      img.classList.add('is-blur');
      img.src = thumbUrl;
      cancelPhotoPreload();
      const hi = new Image();
      state.photoPreload = hi;
      hi.decoding = 'async';
      hi.onload = function () {
        if (!state.current || state.current.id !== item.id) return;
        img.src = previewUrl;
        img.classList.remove('is-blur');
        img.classList.add('is-sharp');
        setViewerLoading(false);
      };
      hi.onerror = function () {
        if (!state.current || state.current.id !== item.id) return;
        img.src = apiUrl('/api/files/' + item.id + '/view');
        img.classList.remove('is-blur');
        img.classList.add('is-sharp');
        setViewerLoading(false);
      };
      hi.src = previewUrl;
    } else if (viewKind === 'video') {
      let vid = $('#lightboxVideo');
      const seq = ++state.viewerSeq;
      // Swap in a fresh element on every open: pausing a playing video then
      // immediately re-loading the SAME <video> (abort + load in one task)
      // can wedge the mobile media pipeline — the element then refuses to
      // play anything until a page refresh. A clean clone avoids it.
      if (vid && vid.parentNode) {
        const fresh = vid.cloneNode(false);
        vid.parentNode.replaceChild(fresh, vid);
        vid = fresh;
      }
      guardMediaElement(vid);
      vid.setAttribute('draggable', 'false');
      try {
        vid.setAttribute('controlsList', 'nodownload noremoteplayback');
        vid.disablePictureInPicture = true;
        vid.playsInline = true;
      } catch (e) { /* ignore */ }
      // Force stage-sized box immediately (CSS width/height 100% + object-fit).
      // Without this, mobile browsers shrink <video> to poster thumb (~280px)
      // until play → "tiny before play / big after play" bug.
      vid.style.width = '100%';
      vid.style.height = '100%';
      vid.style.maxWidth = '100%';
      vid.style.maxHeight = '100%';
      vid.style.objectFit = 'contain';
      vid.style.background = '#000';
      vid.classList.remove('hidden');
      // Poster = grid thumb (instant). metadata only until user hits play —
      // preload=auto was saturating CF tunnel + media rate limit when swiping.
      try {
        vid.poster = apiUrl('/api/files/' + item.id + '/thumb');
      } catch (e) { /* ignore */ }
      // metadata until play — avoids saturating tunnel when swiping;
      // once user hits play, bump preload=auto for deeper buffer (less stutter)
      vid.preload = 'metadata';

      const cleanup = function () {
        vid.removeEventListener('loadedmetadata', onReady);
        vid.removeEventListener('loadeddata', onReady);
        vid.removeEventListener('canplay', onReady);
        vid.removeEventListener('error', onErr);
        vid.removeEventListener('play', onPlayBoost);
        if (state.videoCleanup === cleanup) state.videoCleanup = null;
      };
      const onPlayBoost = function () {
        if (seq !== state.viewerSeq) return;
        try {
          vid.preload = 'auto';
        } catch (e) { /* ignore */ }
      };
      const onReady = function () {
        if (seq !== state.viewerSeq) return;
        // Keep full-stage sizing after metadata (some browsers reset layout)
        vid.style.width = '100%';
        vid.style.height = '100%';
        vid.style.objectFit = 'contain';
        setViewerLoading(false);
        // keep play listener for buffer boost; drop load listeners only
        vid.removeEventListener('loadedmetadata', onReady);
        vid.removeEventListener('loadeddata', onReady);
        vid.removeEventListener('canplay', onReady);
        vid.removeEventListener('error', onErr);
      };
      const onErr = function () {
        if (seq !== state.viewerSeq) return;
        setViewerLoading(false);
        toast('Gagal memuat video');
        cleanup();
      };
      state.videoCleanup = cleanup;
      vid.addEventListener('loadedmetadata', onReady);
      vid.addEventListener('loadeddata', onReady);
      vid.addEventListener('canplay', onReady);
      vid.addEventListener('error', onErr);
      vid.addEventListener('play', onPlayBoost);
      vid.src = apiUrl('/api/files/' + item.id + '/view');
      try {
        vid.load();
      } catch (e) { /* ignore */ }
      // Poster paints immediately — don't leave spinner over a ready-looking frame
      setViewerLoading(false);
      setTimeout(function () {
        if (seq === state.viewerSeq && state.current && state.current.id === item.id) {
          setViewerLoading(false);
        }
      }, 8000);
    } else if (interpretType(item) === 'audio' && !item.deletedAt) {
      const audio = $('#lightboxAudio');
      audio.classList.remove('hidden');
      audio.src = apiUrl('/api/files/' + item.id + '/view');
      setViewerLoading(false);
    } else if (pdfFile) {
      const pdf = $('#lightboxPdf');
      pdf.classList.remove('hidden');
      pdf.src = apiUrl('/api/files/' + item.id + '/view#toolbar=1');
      setViewerLoading(false);
    } else {
      // other documents - offer download
      const doc = $('#lightboxDoc');
      if (doc) doc.classList.remove('hidden');
      setViewerLoading(false);
    }

    lb.classList.add('is-open');
    lb.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    if (opening) $('#lightboxClose').focus({ preventScroll: true });
  }

  function closeViewer() {
    if (!state.current || viewerBackPending) return;
    if (history.state?.vaultPreview) {
      viewerBackPending = true;
      history.back();
    }
    dismissViewer();
  }

  function syncViewerHistory(event) {
    viewerBackPending = false;
    if (!event.state?.vaultPreview) {
      if (state.current) dismissViewer();
      return;
    }
    if (!state.current && !state.selectMode) {
      const item = state.items.find(function (entry) { return entry.id === viewerHistoryId; });
      if (item) openViewer(item);
    }
  }

  function dismissViewer() {
    const lb = $('#lightbox');
    if (!lb) return;
    if (state.current) {
      if ($('#actionModal').classList.contains('is-open')) closeActionSheet();
      if ($('#confirmModal').classList.contains('is-open')) $('#confirmCancel').click();
      if ($('#reauthModal').classList.contains('is-open')) $('#reauthCancel').click();
      clearTimeout($('#viewerStage')._navT);
    }
    $('#viewerDetails').close();
    if (state.viewerOpener?.isConnected) state.viewerOpener.focus({ preventScroll: true });
    if (lb.contains(document.activeElement)) document.activeElement.blur();
    hideAllViewers();
    setViewerLoading(false);
    $('#lightboxNav').hidden = true;
    $('#viewerDetailsName').textContent = '';
    $('#viewerNoteText').textContent = '';
    $('#lightboxName').textContent = '';
    lb.classList.remove('is-open');
    lb.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    state.current = null;
    state.viewerOpener = null;
  }

  // -- Load / render -----------------------------------------

  const auxRequests = { storage: null, tags: null, status: null };

  function renderStorageAvailability(data) {
    const free = data?.free ?? data?.disk?.free;
    const total = data?.total ?? data?.disk?.total;
    const available = Boolean(data?.ok && Number.isFinite(free) && free >= 0);
    const showTrack = available && Number.isFinite(total) && total > 0;
    const label = available ? formatSize(free) : 'Tidak tersedia';
    const value = $('#storageAvailable');
    if (value.textContent !== label) value.textContent = label;
    $('#storageTrack').hidden = !showTrack;
    const used = showTrack ? Math.max(0, total - free) : 0;
    const percent = showTrack ? Math.min(100, used / total * 100) : 0;
    $('#storageFill').style.width = percent + '%';
    $('#driveStatusCapacity').textContent = showTrack ? formatSize(used) + ' / ' + formatSize(total) : '—';
    $('#driveStatusFree').textContent = label;
    const progress = $('#driveStatusUsage');
    progress.hidden = !showTrack;
    progress.value = percent;
    const groups = Array.isArray(data?.byKind) ? data.byKind : null;
    for (const [kind, id] of [['photo', '#driveStatusPhotos'], ['video', '#driveStatusVideos'], ['document', '#driveStatusDocs']]) {
      const bytes = groups?.find(function (group) { return group.kind === kind; })?.bytes;
      $(id).textContent = groups ? formatSize(bytes || 0) : '—';
    }
  }

  function loadStorage(force) {
    if (auxRequests.storage && !force) return auxRequests.storage;
    const request = api('/api/storage', { timeout: 10000 })
      .then(function (data) {
        if (auxRequests.storage === request) renderStorageAvailability(data);
      })
      .catch(function () {
        if (auxRequests.storage === request) renderStorageAvailability(null);
      })
      .finally(function () {
        if (auxRequests.storage === request) auxRequests.storage = null;
      });
    auxRequests.storage = request;
    return request;
  }

  function isAbortErr(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  function fileListPath(kind, offset) {
    const params = new URLSearchParams();
    if (kind && kind !== 'all') params.set('kind', kind);
    if (state.query) params.set('q', state.query);
    if (state.pinnedOnly) params.set('pinned', '1');
    if (state.tagFilter) params.set('tag', state.tagFilter);
    if (state.smartFilter === 'recent') params.set('smart', 'recent');
    params.set('limit', String(state.limit));
    params.set('offset', String(offset || 0));
    params.set('sort', state.sort || 'newest');
    return '/api/files?' + params.toString();
  }

  function loadFiles(append) {
    const gen = ++state.loadGen;
    if (!append) {
      invalidateKindPaneCache();
      $('#recentFiles').hidden = true;
      state.offset = 0;
      state.items = [];
      state.hasMore = false;
      state.loadMoreBlockedUntil = 0;
      // A newer non-append load supersedes any in-flight one — cancel its
      // network too, not just its response (a generation guard alone still uses server resources).
      if (state.listAbort) {
        try { state.listAbort.abort(); } catch (e) { /* ignore */ }
      }
      state.listAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
    }
    const listOpts = state.listAbort ? { signal: state.listAbort.signal } : undefined;
    const requestOffset = state.offset;

    if (state.kind === 'trash') {
      const params = new URLSearchParams();
      params.set('limit', String(state.limit));
      params.set('offset', String(requestOffset));
      return api('/api/trash?' + params.toString(), listOpts).then(function (data) {
        if (gen !== state.loadGen) return; // stale response
        const rawItems = data.items || [];
        const known = {};
        if (append) state.items.forEach(function (item) { known[item.id] = true; });
        const items = append
          ? rawItems.filter(function (item) { return item && !known[item.id]; })
          : rawItems;
        if (append) state.items = state.items.concat(items);
        else state.items = items;
        state.total = data.total != null ? data.total : state.items.length;
        state.offset = requestOffset + rawItems.length;
        state.hasMore = state.offset < state.total && rawItems.length > 0;
        updateMeta();
        render(append, items);
        const tb = $('#trashBar');
        if (tb) {
          if (state.total > 0) tb.removeAttribute('hidden');
          else tb.setAttribute('hidden', '');
        }
      }).catch(function (err) {
        if (gen !== state.loadGen || isAbortErr(err)) return;
        throw err;
      });
    }

    const tb = $('#trashBar');
    if (tb) tb.setAttribute('hidden', '');

    return api(fileListPath(state.kind, requestOffset), listOpts).then(function (data) {
      if (gen !== state.loadGen) return; // stale response (tab/search race)
      const rawItems = data.items || [];
      const known = {};
      if (append) state.items.forEach(function (item) { known[item.id] = true; });
      const items = append
        ? rawItems.filter(function (item) { return item && !known[item.id]; })
        : rawItems;
      if (append) state.items = state.items.concat(items);
      else state.items = items;
      state.total = data.total != null ? data.total : state.items.length;
      state.offset = requestOffset + rawItems.length;
      state.hasMore = state.offset < state.total && rawItems.length > 0;
      if (!append) {
        const key = kindPaneKey(state.kind);
        kindPaneCache[key] = {
          key: key,
          items: state.items.slice(),
          total: state.total,
          promise: null,
        };
      }
      updateMeta();
      render(append, items);
      if (!append) queueLibraryPeeks();
    }).catch(function (err) {
      if (gen !== state.loadGen || isAbortErr(err)) return;
      throw err;
    });
  }

  function loadTagCloud(force) {
    if (auxRequests.tags && !force) return auxRequests.tags;
    const request = api('/api/tags', { timeout: 10000 })
      .then(function (data) {
        state.allTags = data.tags || [];
        renderTagFilter();
      })
      .catch(function () {
        /* optional */
      })
      .then(function (value) {
        if (auxRequests.tags === request) auxRequests.tags = null;
        return value;
      });
    auxRequests.tags = request;
    return request;
  }

  function renderTagFilter() {
    let bar = $('#tagFilterBar');
    if (!bar) {
      const toolbar = $('.toolbar');
      if (!toolbar || !toolbar.parentNode) return;
      bar = document.createElement('div');
      bar.id = 'tagFilterBar';
      bar.className = 'tag-filter-bar';
      toolbar.parentNode.insertBefore(bar, toolbar.nextSibling);
    }
    const catalog = $('#tagsCatalog');
    catalog.innerHTML = state.allTags.length ? state.allTags.map(function (entry) {
      const tag = escapeHtml(entry.tag);
      return '<button type="button" class="tag-chip" data-tag="' + tag + '">' + tag + ' · ' + Number(entry.count || 0) + '</button>';
    }).join('') : '<p>Belum ada tag. Tambahkan tag dari aksi file.</p>';
    if (state.kind === 'trash' || !state.allTags.length) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    bar.hidden = false;
    const chips = state.allTags
      .slice(0, 4)
      .map(function (t) {
        const active = state.tagFilter === t.tag ? ' is-active' : '';
        return (
          '<button type="button" class="tag-chip' +
          active +
          '" data-action="filter-tag" data-tag="' +
          escapeHtml(t.tag) +
          '">' +
          escapeHtml(t.tag) +
          ' · ' +
          Number(t.count).toLocaleString('id-ID') +
          '</button>'
        );
      })
      .join('');
    const clear =
      state.tagFilter
        ? '<button type="button" class="tag-chip is-active" data-action="clear-tag" aria-label="Hapus filter tag">' + icon('x') + ' ' +
          escapeHtml(state.tagFilter) +
          '</button>'
        : '';
    bar.innerHTML = clear + chips;
  }

  function setTagFilter(tag) {
    state.tagFilter = tag || '';
    renderTagFilter();
    loadFiles().catch(function (e) {
      toast(e.message);
    });
  }

  function syncSearchUi() {
    const input = $('#searchInput');
    const clear = $('#searchClear');
    if (input && input.value !== state.query) input.value = state.query;
    if (clear) clear.hidden = !state.query;
  }

  function searchFiles(query) {
    state.query = String(query || '').trim().slice(0, 160);
    if (state.kind === 'trash' && state.query) state.kind = 'all';
    syncKindUi();
    syncSearchUi();
    return loadFiles().catch(function (err) {
      if (err && err.name !== 'AbortError') toast(err.message);
    });
  }

  function syncSmartUi() {
    $$('.smart-chip').forEach(function (btn) {
      const value = btn.getAttribute('data-smart');
      const active = value === 'pinned' ? state.pinnedOnly : state.smartFilter === value;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const bottomAll = $('[data-bottom-kind="all"]');
    if (bottomAll) bottomAll.classList.toggle('is-active', state.kind === 'all' && !state.pinnedOnly);
  }

  function setSmartFilter(value) {
    if (state.kind === 'trash') state.kind = 'all';
    if (value === 'pinned') {
      state.pinnedOnly = !state.pinnedOnly;
    } else if (value === 'recent' || value === 'largest') {
      state.smartFilter = state.smartFilter === value ? '' : value;
      if (state.smartFilter === 'recent') state.sort = 'newest';
      if (state.smartFilter === 'largest') state.sort = 'largest';
      syncSortUi();
    }
    syncKindUi();
    syncSmartUi();
    loadFiles().catch(function (err) { toast(err.message); });
  }

  function tagsHtml(tags) {
    if (!tags || !tags.length) return '';
    return (
      '<div class="card-tags">' +
      tags
        .slice(0, 4)
        .map(function (t) {
          return '<span class="tag-chip">' + escapeHtml(t) + '</span>';
        })
        .join('') +
      (tags.length > 4 ? '<span class="tag-chip">+' + (tags.length - 4) + '</span>' : '') +
      '</div>'
    );
  }

  function loadMore() {
    if (!state.hasMore || state.loadingMore) return Promise.resolve();
    // After a failure, cool down instead of hammering the API on every scroll tick
    if (state.loadMoreBlockedUntil && Date.now() < state.loadMoreBlockedUntil) {
      return Promise.resolve();
    }
    state.loadingMore = true;
    return loadFiles(true)
      .catch(function (err) {
        if (!isAbortErr(err)) {
          state.loadMoreBlockedUntil = Date.now() + 15000;
          toast(err.message);
        }
      })
      .then(function () {
        state.loadingMore = false;
      });
  }

  function updateMeta() {
    const n = state.total != null ? state.total : state.items.length;
    const map = {
      all: 'file',
      document: 'dokumen',
      photo: 'foto',
      video: 'video',
      trash: 'file di sampah',
    };
    let t = n + ' ' + (map[state.kind] || 'file');
    if (state.query || state.tagFilter) t += ' · hasil filter';
    if (state.pinnedOnly) t += ' · favorit';
    if (state.items.length < n) t += ' · ' + state.items.length + ' dimuat';
    const el = $('#metaCount');
    if (el) el.textContent = t;
    const top = $('#metaCountTop');
    if (top) top.textContent = t;
  }

  const SIDEBAR_PREF_KEY = 'vraxtal_sidebar_desk_v3';

  function isDesktopSidebar() {
    return window.matchMedia && window.matchMedia('(min-width: 1280px)').matches;
  }

  /**
   * Left-edge strip for swipe-to-open sidebar (mobile).
   * Finger-follow drag starts here; mid-screen horizontal is for kind switch.
   * Skips the OS back-gesture band at the far left.
   */
  function getSidebarOpenZoneX() {
    const w = window.innerWidth || 360;
    // ~10–18px: leave for system edge-back
    const min = Math.max(10, Math.min(18, Math.round(w * 0.03)));
    // ~72–110px: open-zone (slightly wider now that drag follows the finger)
    const max = Math.max(72, Math.min(110, Math.round(w * 0.22)));
    return { min: min, max: max };
  }

  function isInSidebarOpenZoneX(x) {
    const z = getSidebarOpenZoneX();
    return x > z.min && x <= z.max;
  }

  function prefersReducedMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
      return false;
    }
  }

  function clampNum(n, a, b) {
    return Math.max(a, Math.min(b, n));
  }

  function sidebarPixelWidth() {
    const sb = $('#sidebar');
    if (sb && sb.offsetWidth) return sb.offsetWidth;
    return Math.min(288, Math.round((window.innerWidth || 360) * 0.86));
  }

  function saveSidebarPref(open) {
    if (!isDesktopSidebar()) return;
    try {
      localStorage.setItem(SIDEBAR_PREF_KEY, open ? 'open' : 'closed');
    } catch (e) { /* ignore */ }
  }

  function readSidebarPref() {
    try {
      const v = localStorage.getItem(SIDEBAR_PREF_KEY);
      if (v === 'closed') return false;
      if (v === 'open') return true;
    } catch (e) { /* ignore */ }
    return true;
  }

  function openSidebar() {
    const sb = $('#sidebar');
    const bd = $('#sidebarBackdrop');
    const toggle = $('#sidebarToggle');
    if (!sb) return;
    sb.classList.add('is-open');
    document.body.classList.add('sidebar-open');
    if (isDesktopSidebar()) {
      document.body.classList.add('sidebar-desk-open');
      if (bd) {
        bd.setAttribute('hidden', '');
        bd.setAttribute('aria-hidden', 'true');
      }
      saveSidebarPref(true);
    } else {
      document.body.classList.remove('sidebar-desk-open');
      if (bd) {
        bd.removeAttribute('hidden');
        bd.setAttribute('aria-hidden', 'false');
      }
    }
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'true');
      toggle.setAttribute('aria-label', 'Tutup navigasi');
      toggle.setAttribute('title', 'Tutup navigasi');
    }
  }

  function closeSidebar() {
    const sb = $('#sidebar');
    const bd = $('#sidebarBackdrop');
    const toggle = $('#sidebarToggle');
    if (!sb) return;
    sb.classList.remove('is-open');
    document.body.classList.remove('sidebar-open');
    document.body.classList.remove('sidebar-desk-open');
    if (bd) {
      bd.setAttribute('hidden', '');
      bd.setAttribute('aria-hidden', 'true');
    }
    if (isDesktopSidebar()) saveSidebarPref(false);
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-label', 'Buka navigasi');
      toggle.setAttribute('title', 'Buka navigasi');
    }
  }

  function toggleSidebar() {
    const sb = $('#sidebar');
    if (!sb) return;
    if (sb.classList.contains('is-open')) closeSidebar();
    else openSidebar();
  }

  function applySidebarForViewport() {
    if (isDesktopSidebar()) {
      if (readSidebarPref()) openSidebar();
      else closeSidebar();
    } else {
      // mobile: always start closed
      closeSidebar();
    }
  }

  /** Error state when a kind switch fails — avoids a stuck "LOADING…" skeleton. */
  function renderLoadError(err) {
    const grid = $('#mediaGrid');
    const list = $('#docList');
    const html =
      '<div class="empty-state">' +
      '<h2>GAGAL MEMUAT</h2>' +
      '<p>' + escapeHtml((err && err.message) || 'Periksa koneksi lalu coba lagi.') + '</p>' +
      '<button type="button" class="btn-primary" data-action="retry-load">Coba lagi</button>' +
      '</div>';
    if (grid && !grid.classList.contains('hidden')) {
      grid.setAttribute('role', 'group');
      grid.innerHTML = html;
    } else if (list) {
      list.classList.remove('hidden');
      list.innerHTML = html;
    }
  }

  function emptyHtml() {
    const titles = {
      all: 'Koleksi masih kosong',
      document: 'Belum ada dokumen',
      photo: 'Belum ada foto',
      video: 'Belum ada video',
      trash: 'Sampah kosong',
    };
    const descs = {
      all: 'Unggah foto, video, atau dokumen untuk memulai.',
      document: 'PDF, Word, Excel, PPT, ZIP, dan file teks didukung.',
      photo: 'JPG, PNG, WebP, HEIC, dan format gambar lainnya didukung.',
      video: 'MP4, MOV, WebM, MKV, dan format video lainnya didukung.',
      trash: 'File yang dibuang tersedia di sini selama 30 hari.',
    };
    const uploadBtn =
      state.kind === 'trash'
        ? ''
        : '<button type="button" class="btn-primary" data-action="upload">Unggah file</button>';
    if (state.query || state.pinnedOnly || state.tagFilter || state.smartFilter) {
      return (
        '<div class="empty-state">' +
        icon('search') +
        '<h2>Tidak ada hasil</h2>' +
        '<p>Coba kata kunci lain atau hapus filter aktif.</p>' +
        '<button type="button" class="btn-secondary" data-action="clear-filters">Hapus filter</button>' +
        '</div>'
      );
    }
    return (
      '<div class="empty-state">' +
      icon(state.kind === 'trash' ? 'trash-2' : 'folder-open') +
      '<h2>' +
      titles[state.kind] +
      '</h2>' +
      '<p>' +
      descs[state.kind] +
      '</p>' +
      uploadBtn +
      '</div>'
    );
  }

  function iconMore() { return icon('ellipsis'); }
  function iconPin() { return icon('star', 'pin-icon'); }
  function iconFavorite() { return icon('star'); }

  function favoriteButtonHtml(item) {
    return (
      '<button type="button" class="card-favorite-btn' +
      (item.pinned ? ' is-active' : '') +
      '" data-action="pin" data-id="' +
      item.id +
      '" aria-label="' +
      (item.pinned ? 'Hapus dari favorit' : 'Tambah ke favorit') +
      '" title="' +
      (item.pinned ? 'Hapus dari favorit' : 'Tambah ke favorit') +
      '">' +
      iconFavorite(Boolean(item.pinned)) +
      '</button>'
    );
  }

  function pinBadgeHtml() {
    return (
      '<span class="pin-badge" title="Pinned" aria-label="Pinned">' +
      iconPin() +
      '</span>'
    );
  }

  function checkHtml(item) {
    const selected = Boolean(state.selected[item.id]);
    return '<button type="button" class="select-check' + (selected ? ' on' : '') +
      '" data-id="' + escapeHtml(item.id) + '" data-action="select" aria-pressed="' + selected +
      '" aria-label="Pilih ' + escapeHtml(item.name) + '">' + icon('check') + '</button>';
  }

  function appendRenderedItems(items) {
    if (!items?.length) return;
    if (document.body.dataset.libraryLayout === 'list') {
      $('#docList').insertAdjacentHTML('beforeend', docsHtml(items));
    } else {
      const grid = $('#mediaGrid');
      grid.insertAdjacentHTML('beforeend', mediaHtml(items));
      bindThumbLoads(grid);
    }
  }

  function render(append, newItems) {
    const grid = $('#mediaGrid');
    const list = $('#docList');
    updateBulkBar();
    if (append) {
      appendRenderedItems(newItems || []);
      return;
    }
    unobserveThumbs(grid);
    const focused = document.activeElement;
    const focusId = focused?.dataset.id;
    const focusAction = focused?.dataset.action;
    renderRecentFiles();
    const inList = document.body.dataset.libraryLayout === 'list' && state.items.length > 0;
    grid.classList.toggle('hidden', inList);
    list.classList.toggle('hidden', !inList);
    if (inList) {
      grid.innerHTML = '';
      list.innerHTML = docsHtml(state.items);
    } else {
      list.innerHTML = '';
      grid.innerHTML = state.items.length ? mediaHtml(state.items) : emptyHtml();
      grid.setAttribute('role', state.items.length ? 'list' : 'group');
      bindThumbLoads(grid);
    }
    if (focusId && focusAction) {
      const selector = 'button[data-action="' + CSS.escape(focusAction) + '"][data-id="' + CSS.escape(focusId) + '"]';
      $(selector, inList ? list : grid)?.focus({ preventScroll: true });
    }
    if (state.inspectorId) {
      const item = itemById(state.inspectorId);
      if (item) renderInspector(item);
      else closeInspector();
    }
  }

  function mediaHtml(items, eagerLimit) {
    const eagerCount = Math.max(0, Number(eagerLimit) || 0);
    return items
      .map(function (item, index) {
        const mk = itemMediaKind(item) || item.kind;
        const useThumb = mk === 'photo' || mk === 'video';
        const thumb = useThumb
          ? '<img ' + (eagerCount ? 'src' : 'data-thumb-src') + '="' + apiUrl('/api/files/' + item.id + '/thumb') +
            '" alt="" loading="' +
            (index < eagerCount ? 'eager' : 'lazy') +
            '" decoding="async" draggable="false" width="280" height="280" data-fallback="icon">'
          : fileIcon(item);
        const play = mk === 'video' ? '<div class="play-badge">' + icon('play') + '</div>' : '';
        const loadingClass = useThumb ? ' is-loading' : '';
        const sel = state.selected[item.id] ? ' is-selected' : '';
        const pinMark = item.pinned ? pinBadgeHtml() : '';
        return (
          '<article role="listitem" class="media-card' +
          sel +
          (item.pinned ? ' is-pinned' : '') +
          '" data-id="' +
          item.id +
          '">' +
          checkHtml(item) +
          pinMark +
          '<button type="button" class="media-open" data-action="open" data-id="' +
          item.id +
          '"><span class="sr-only">Buka </span>' +
          '<div class="media-thumb' +
          loadingClass +
          '" data-kind="' +
          item.kind +
          '">' +
          thumb +
          play +
          '</div>' +
          '<div class="media-info">' +
          '<div class="media-name">' +
          fileName(item.name, state.query, escapeHtml) +
          '</div>' +
          '<div class="media-meta">' +
          kindLabel(item.kind) +
          ' · ' +
          formatSize(item.size) +
          (item.deletedAt ? ' · ' + formatDate(item.deletedAt) : '') +
          '</div>' +
          tagsHtml(item.tags) +
          '</div></button>' +
          '<div class="media-actions">' + favoriteButtonHtml(item) +
          '<button type="button" class="card-actions-btn" data-action="actions" data-id="' +
          item.id +
          '" title="Aksi file" aria-label="Aksi untuk ' +
          escapeHtml(item.name) +
          '">' +
          iconMore() +
          '</button></div></article>'
        );
      })
      .join('');
  }

  const thumbnailObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(function (entries, observer) {
    entries.forEach(function (entry) {
      const img = entry.target;
      if (!img.isConnected || entry.isIntersecting) observer.unobserve(img);
      if (!img.isConnected || !entry.isIntersecting) return;
      img.src = img.dataset.thumbSrc;
      delete img.dataset.thumbSrc;
    });
  }, { rootMargin: '180px' }) : null;

  function unobserveThumbs(root) {
    if (thumbnailObserver) $$('img[data-thumb-src]', root).forEach(img => thumbnailObserver.unobserve(img));
  }

  function bindThumbLoads(root) {
    if (!root) return;
    const imgs = root.querySelectorAll('.media-thumb img');
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (img._vraxtalThumbBound) continue;
      img._vraxtalThumbBound = true;
      const wrap = img.closest('.media-thumb');
      const mark = function () {
        img.classList.add('is-loaded');
        if (wrap) {
          wrap.classList.remove('is-loading');
          wrap.classList.add('is-loaded');
        }
      };
      const showFallbackIcon = function () {
        if (!wrap) return;
        wrap.classList.remove('is-loading');
        const kind = wrap.getAttribute('data-kind') || 'video';
        const item = itemById(wrap.closest('[data-id]')?.dataset.id) || { kind: kind };
        const play = kind === 'video' ? '<div class="play-badge">' + icon('play') + '</div>' : '';
        wrap.innerHTML = fileIcon(item) + play;
      };
      if (img.dataset.thumbSrc) {
        img.addEventListener('load', mark, { once: true });
        img.addEventListener('error', showFallbackIcon, { once: true });
        if (thumbnailObserver) thumbnailObserver.observe(img);
        else { img.src = img.dataset.thumbSrc; delete img.dataset.thumbSrc; }
      } else if (img.complete && img.naturalWidth > 0) {
        mark();
      } else if (img.complete && img.naturalWidth === 0) {
        showFallbackIcon();
      } else {
        img.addEventListener('load', mark, { once: true });
        img.addEventListener('error', showFallbackIcon, { once: true });
      }
    }
  }

  function docsHtml(items) {
    return items
      .map(function (item) {
        const sel = state.selected[item.id] ? ' is-selected' : '';
        const pinMark = item.pinned ? pinBadgeHtml() : '';
        return (
          '<div role="listitem" class="doc-card' +
          sel +
          (item.pinned ? ' is-pinned' : '') +
          '" data-id="' +
          item.id +
          '">' +
          checkHtml(item) +
          pinMark +
          '<div class="doc-icon" aria-hidden="true">' +
          fileIcon(item) +
          '</div>' +
          '<div class="doc-info-wrap"><button type="button" class="doc-info" data-action="open" data-id="' +
          item.id +
          '" aria-label="Buka ' + escapeHtml(item.name) + '">' +
          '<span class="media-name">' + fileName(item.name, state.query, escapeHtml) +
          '</span></button><span class="file-inline-meta">' + formatSize(item.size) + ' · ' +
          formatDate(item.deletedAt || item.createdAt, true) + '</span></div>' +
          (tagsHtml(item.tags) || '<span class="card-tags" aria-hidden="true">—</span>') +
          '<span class="file-size">' + formatSize(item.size) + '</span>' +
          '<span class="file-date" title="' + escapeHtml(formatDate(item.deletedAt || item.createdAt)) + '">' + formatDate(item.deletedAt || item.createdAt, true) + '</span>' +
          '<div class="doc-actions">' +
          favoriteButtonHtml(item) +
          '<button type="button" class="card-actions-btn card-actions-btn--inline" data-action="actions" data-id="' +
          item.id +
          '" title="Aksi file" aria-label="Aksi untuk ' +
          escapeHtml(item.name) +
          '">' +
          iconMore() +
          '</button>' +
          '</div></div>'
        );
      })
      .join('');
  }

  function renderRecentFiles() {
    const section = $('#recentFiles');
    const visible = state.kind === 'all' && state.sort === 'newest' && !state.query && !state.tagFilter &&
      !state.smartFilter && !state.pinnedOnly && !state.selectMode && state.items.length > 0;
    section.hidden = !visible;
    const recent = $('#recentFileList');
    recent.innerHTML = visible ? state.items.slice(0, 3).map(function (item) {
      const kind = itemMediaKind(item) || 'document';
      const thumbnail = kind === 'document' ? '' : '<img src="' + apiUrl('/api/files/' + item.id + '/thumb') +
        '" alt="" width="280" height="280" decoding="async" loading="lazy" draggable="false">';
      return '<button type="button" class="recent-file" data-action="open" data-id="' + item.id + '">' +
        '<span class="recent-mark" data-file-kind="' + kind + '">' + fileIcon(item) + thumbnail + '</span>' +
        '<span class="recent-file-name">' + fileName(item.name, state.query, escapeHtml) + '</span>' +
        '<span class="recent-file-meta">' + formatDate(item.createdAt) + '</span></button>';
    }).join('') : '';
    $$('img', recent).forEach(function (img) {
      if (img.complete && !img.naturalWidth) img.hidden = true;
      else img.addEventListener('error', function () { img.hidden = true; }, { once: true });
    });
  }


  function renameFile(id) {
    const item = itemById(id);
    if (!item || item.renaming || item.deletedAt) return;
    const dialog = $('#renameDialog');
    const form = $('#renameForm');
    const input = $('#renameInput');
    input.value = item.name;
    dialog.showModal();
    input.select();
    form.onsubmit = function (event) {
      if (event.submitter?.formMethod === 'dialog') return;
      event.preventDefault();
      const name = input.value.trim();
      dialog.close();
      if (!name || name === item.name) return;
      const previous = item.name;
      item.name = name;
      item.renaming = true;
      render();
      ensureCsrf().then(function () {
        return api('/api/files/' + id + '/rename', { method: 'PATCH', body: { name: name }, timeout: 10000 });
      }).then(function (data) {
        item.name = data.name || name;
        toast('Nama file diperbarui', 'success');
        return loadFiles().catch(function (err) { toast(err.message); });
      }).catch(function (err) {
        item.name = previous;
        render();
        toast(err.message || 'Gagal mengganti nama');
      }).finally(function () { item.renaming = false; });
    };
    dialog.onclose = function () { input.value = ''; form.onsubmit = null; };
  }

  function togglePin(id) {
    const item = state.items.find(function (i) {
      return i.id === id;
    });
    if (!item) return;
    const pinned = !item.pinned;
    return ensureCsrf()
      .then(function () {
        return api('/api/files/' + id + '/pin', {
          method: 'PATCH',
          body: { pinned: pinned },
          timeout: 10000,
        });
      })
      .then(function () {
        toast(pinned ? 'Ditambahkan ke Favorit' : 'Dihapus dari Favorit', 'success');
        return loadFiles();
      })
      .catch(function (err) {
        toast(err.message || 'Pin gagal');
      });
  }

  function itemById(id) {
    return state.items.find(function (item) { return item.id === id; }) || null;
  }

  function parseTagsInput(value) {
    const seen = {};
    return String(value || '')
      .split(/[,;#]+/)
      .map(function (tag) { return tag.trim().toLowerCase().slice(0, 32); })
      .filter(function (tag) {
        if (!tag || seen[tag]) return false;
        seen[tag] = true;
        return true;
      })
      .slice(0, 20);
  }

  function closeActionSheet() {
    closeModal($('#actionModal'));
    const notes = $('#actionNotes');
    const tags = $('#actionTags');
    const error = $('#actionError');
    if (notes) notes.value = '';
    if (tags) tags.value = '';
    if (error) {
      error.hidden = true;
      error.textContent = '';
    }
    state.actionItem = null;
  }

  function openActionSheet(item, position) {
    if (!item) return;
    state.actionItem = item;
    const inTrash = state.kind === 'trash' || !!item.deletedAt;
    const name = $('#actionFileName');
    const meta = $('#actionFileMeta');
    const notes = $('#actionNotes');
    const tags = $('#actionTags');
    const pin = $('#actionPin');
    const rename = $('#actionRename');
    const trash = $('#actionTrash');
    const restore = $('#actionRestore');
    const save = $('#actionSave');
    $('#actionInfo').hidden = Boolean(state.current);
    $('#actionDownload').hidden = inTrash;
    if (name) {
      name.textContent = item.name || 'Tanpa nama';
      name.title = name.textContent;
    }
    if (meta) {
      meta.textContent =
        kindLabel(item.kind) +
        ' · ' +
        formatSize(Number(item.size) || 0) +
        (item.deletedAt ? ' · di Sampah' : '');
    }
    if (notes) {
      notes.value = item.notes || '';
      notes.maxLength = Number(state.config.notesMaxLen) || 2000;
      notes.disabled = inTrash;
    }
    if (tags) {
      tags.value = (item.tags || []).join(', ');
      tags.disabled = inTrash;
    }
    if (pin) {
      pin.textContent = item.pinned ? 'Hapus dari Favorit' : 'Favoritkan';
      pin.hidden = inTrash;
    }
    if (rename) rename.hidden = inTrash;
    if (trash) {
      trash.hidden = inTrash && state.kind !== 'trash';
      trash.textContent = inTrash ? 'Hapus permanen' : 'Ke Sampah';
    }
    if (restore) restore.hidden = !inTrash;
    if (save) save.hidden = inTrash;
    const overlay = $('#actionModal');
    overlay.classList.toggle('is-context', Boolean(position));
    const menu = $('.action-sheet', overlay);
    menu.style.left = '';
    menu.style.top = '';
    openModal(overlay);
    if (position) {
      overlay._opener = position.opener;
      menu.style.left = Math.max(8, Math.min(position.x, innerWidth - menu.offsetWidth - 8)) + 'px';
      menu.style.top = Math.max(8, Math.min(position.y, innerHeight - menu.offsetHeight - 8)) + 'px';
    }
    $('#actionClose').focus({ preventScroll: true });
  }

  function saveActionDetails() {
    const item = state.actionItem;
    if (!item || state.kind === 'trash') return;
    const notes = String((($('#actionNotes') || {}).value || '')).slice(
      0,
      Number(state.config.notesMaxLen) || 2000
    );
    const tags = parseTagsInput((($('#actionTags') || {}).value || ''));
    const button = $('#actionSave');
    if (button) {
      button.disabled = true;
      button.textContent = 'Menyimpan…';
    }
    const previousTags = item.tags;
    item.tags = tags;
    render();
    Promise.allSettled([
      api('/api/files/' + item.id, { method: 'PATCH', body: { notes: notes } }),
      api('/api/files/' + item.id + '/tags', { method: 'PATCH', body: { tags: tags } }),
    ])
      .then(function ([notesResult, tagResult]) {
        if (notesResult.status === 'fulfilled') item.notes = notes;
        item.tags = tagResult.status === 'fulfilled' ? (tagResult.value.tags || tags) : previousTags;
        if (notesResult.status === 'rejected' || tagResult.status === 'rejected') {
          render();
          loadTagCloud(true);
          throw notesResult.reason || tagResult.reason;
        }
        if (state.current && state.current.id === item.id) {
          state.current.notes = notes;
          state.current.tags = item.tags;
        }
        closeActionSheet();
        render();
        loadTagCloud(true);
        toast('Info file disimpan', 'success');
      })
      .catch(function (err) {
        const error = $('#actionError');
        if (error) {
          error.textContent = err.message || 'Gagal menyimpan detail';
          error.hidden = false;
        } else toast(err.message);
      })
      .then(function () {
        if (button) {
          button.disabled = false;
          button.textContent = 'Simpan';
        }
      });
  }

  // -- Upload ------------------------------------------------


  function bindUploadDrop() {
    const overlay = $('#dropZone');
    let depth = 0;
    const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files');
    const reset = () => { overlay.hidden = true; depth = 0; };
    window.addEventListener('dragenter', function (event) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth += 1;
      if (!document.querySelector('dialog[open],.modal-backdrop.is-open,.lightbox.is-open')) overlay.hidden = false;
    });
    window.addEventListener('dragover', function (event) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = overlay.hidden ? 'none' : 'copy';
    });
    window.addEventListener('dragleave', function (event) {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) reset();
    });
    window.addEventListener('drop', function (event) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (!overlay.hidden && !state.locking) enqueueUploadFiles(event.dataTransfer.files);
      reset();
    });
    window.addEventListener('blur', reset);
    const progress = $('#uploadProgress');
    const minimize = $('#uploadMinimize');
    minimize.addEventListener('click', function () {
      const collapsed = progress.classList.toggle('is-minimized');
      minimize.setAttribute('aria-pressed', String(collapsed));
      minimize.setAttribute('aria-label', collapsed ? 'Buka progres unggah' : 'Ciutkan progres unggah');
    });
  }

  function uploadRow(file) {
    const row = document.createElement('li');
    const name = document.createElement('span');
    const status = document.createElement('span');
    const retry = document.createElement('button');
    name.textContent = file.name;
    name.title = file.name;
    status.textContent = 'Menyiapkan';
    retry.type = 'button';
    retry.className = 'btn-secondary';
    retry.textContent = 'Coba lagi';
    retry.hidden = true;
    retry.addEventListener('click', function () {
      row.remove();
      enqueueUploadFiles([file]);
    });
    row.append(name, status, retry);
    return { row, status, retry };
  }

  function setProgress(pct, opts) {
    opts = opts || {};
    const box = $('#uploadProgress');
    const fill = $('#progressFill');
    const bar = $('#progressBar');
    const fileEl = $('#progressText');
    const pctEl = $('#progressPct');
    const countEl = $('#progressCount');
    const labelEl = $('#progressLabel');
    const n = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));

    clearTimeout(progressHideTimer);
    if (box) {
      box.hidden = false;
      box.classList.toggle('is-finished', Boolean(opts.done));
    }
    if (fill) fill.style.width = n + '%';
    if (bar) bar.setAttribute('aria-valuenow', String(n));
    if (pctEl) pctEl.textContent = n + '%';

    if (labelEl) {
      if (opts.done) labelEl.textContent = 'Selesai';
      else if (opts.failed && !opts.file) labelEl.textContent = 'Gagal';
      else labelEl.textContent = 'Mengunggah';
    }

    if (fileEl) {
      if (opts.file) fileEl.textContent = opts.file;
      else if (opts.text) fileEl.textContent = opts.text;
      else if (opts.done) fileEl.textContent = opts.text || 'Unggah selesai';
    }
    if (countEl) {
      if (opts.current != null && opts.total != null) {
        countEl.textContent = opts.current + ' / ' + opts.total;
      } else if (opts.countText) {
        countEl.textContent = opts.countText;
      } else {
        countEl.textContent = '';
      }
    }
  }

  let progressHideTimer;
  function hideProgressSoon() {
    clearTimeout(progressHideTimer);
    progressHideTimer = setTimeout(function () {
      $('#uploadFiles').replaceChildren();
      const box = $('#uploadProgress');
      if (box) box.setAttribute('hidden', '');
      const fill = $('#progressFill');
      if (fill) fill.style.width = '0%';
      const pctEl = $('#progressPct');
      if (pctEl) pctEl.textContent = '0%';
      const countEl = $('#progressCount');
      if (countEl) countEl.textContent = '';
      const fileEl = $('#progressText');
      if (fileEl) fileEl.textContent = '';
      document.body.classList.remove('uploading');
    }, 1100);
  }

  // Adaptive upload: fill the Cloudflare tunnel pipe, back off only on real failures.
  // Measured ~1 MB/s when stuck at concurrency=1 + 4MB chunks + noteFail-on-retry.
  const CHUNK_SIZE_FALLBACK = 8 * 1024 * 1024;
  const CHUNK_RETRIES = 6;
  const CHUNK_CONCURRENCY_MIN = 2;
  // Four 6MiB buffers fill the tunnel without excess
  // memory, disk, and event-loop contention from six simultaneous requests.
  const CHUNK_CONCURRENCY_MAX = 4;
  const FILE_CONCURRENCY_LARGE = 1; // large files: seal must not fight next upload
  const FILE_CONCURRENCY_SMALL = 3; // small files can go wider
  const XHR_TIMEOUT_MS = 180000;
  const STALL_MS = 45000; // long stall before abort — CF tunnel can pause briefly
  // Single-shot multipart is faster than many chunks for medium files (CF free ≤100MB body).
  const DIRECT_UPLOAD_MAX = 32 * 1024 * 1024;
  const uploadResume = new Map();
  // Metadata saved by earlier versions is discarded on entry.
  try {
    Object.keys(sessionStorage).filter(key => key.startsWith('vraxtal_vault_upload_resume'))
      .forEach(key => sessionStorage.removeItem(key));
  } catch { /* Storage can be disabled. */ }
  const ADAPT_KEY = 'vraxtal_vault_upload_adapt_v2';

  /** Live throughput / concurrency tuner (persisted lightly across files in session). */
  function loadAdapt() {
    try {
      const o = JSON.parse(storageGet('sessionStorage', ADAPT_KEY, '{}'));
      return {
        concurrency: Math.min(
          CHUNK_CONCURRENCY_MAX,
          Math.max(CHUNK_CONCURRENCY_MIN, Number(o.concurrency) || 3)
        ),
        ewmaBps: Number(o.ewmaBps) || 0,
      };
    } catch (e) {
      return { concurrency: 3, ewmaBps: 0 };
    }
  }

  function saveAdapt(a) {
    try {
      storageSet(
        'sessionStorage',
        ADAPT_KEY,
        JSON.stringify({ concurrency: a.concurrency, ewmaBps: a.ewmaBps, at: Date.now() })
      );
    } catch (e) { /* ignore */ }
  }

  function createUploadAdapter() {
    const a = loadAdapt();
    let successStreak = 0;
    let failStreak = 0;
    return {
      concurrency: a.concurrency,
      ewmaBps: a.ewmaBps,
      noteSuccess: function (bytes, ms) {
        if (!(ms > 0) || !(bytes > 0)) return;
        const bps = (bytes * 1000) / ms;
        this.ewmaBps = this.ewmaBps > 0 ? this.ewmaBps * 0.65 + bps * 0.35 : bps;
        successStreak += 1;
        failStreak = 0;
        // Ramp quickly when link is healthy
        if (successStreak >= 1 && this.ewmaBps > 400 * 1024 && this.concurrency < CHUNK_CONCURRENCY_MAX) {
          this.concurrency = Math.min(CHUNK_CONCURRENCY_MAX, this.concurrency + 1);
          successStreak = 0;
        }
        if (this.ewmaBps > 2 * 1024 * 1024 && this.concurrency < CHUNK_CONCURRENCY_MAX) {
          this.concurrency = CHUNK_CONCURRENCY_MAX;
        }
        saveAdapt(this);
      },
      // Only call on permanent failure (after retries), not each retry attempt.
      noteFail: function () {
        failStreak += 1;
        successStreak = 0;
        if (failStreak === 1 && this.concurrency > CHUNK_CONCURRENCY_MIN + 1) {
          this.concurrency = Math.max(CHUNK_CONCURRENCY_MIN, this.concurrency - 1);
        } else if (failStreak >= 3) {
          this.concurrency = CHUNK_CONCURRENCY_MIN;
        }
        saveAdapt(this);
      },
      pickChunkSize: function () {
        const max = Math.max(1, Number(state.config.maxChunkSize) || CHUNK_SIZE_FALLBACK);
        const base = Math.min(
          max,
          Math.max(1024 * 1024, Number(state.config.recommendedChunkSize) || CHUNK_SIZE_FALLBACK)
        );
        // Prefer full server max on any decent link — fewer RTT rounds.
        if (this.ewmaBps > 600 * 1024 || !this.ewmaBps) {
          return Math.floor(max);
        }
        return Math.floor(base);
      },
      formatSpeed: function () {
        if (!(this.ewmaBps > 0)) return '';
        const mb = this.ewmaBps / (1024 * 1024);
        if (mb >= 1) return mb.toFixed(1) + ' MB/s';
        return Math.round(this.ewmaBps / 1024) + ' KB/s';
      },
    };
  }

  // Shared adapter for the whole batch (learns as files upload)
  let uploadAdapter = createUploadAdapter();

  function chunkThreshold() {
    // Files below this go as one multipart POST (much less overhead than 30+ chunks).
    const cfgDirect = Number(state.config.directUploadMaxBytes) || DIRECT_UPLOAD_MAX;
    const maxChunk = Number(state.config.maxChunkSize) || CHUNK_SIZE_FALLBACK;
    return Math.max(maxChunk, Math.min(cfgDirect, 48 * 1024 * 1024));
  }

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }

  function resumeGet(key) { return uploadResume.get(key) || null; }

  function resumeSet(key, uploadId) {
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    for (const [fingerprint, entry] of uploadResume) {
      if (entry.at < cutoff) uploadResume.delete(fingerprint);
    }
    uploadResume.set(key, { uploadId: uploadId, at: Date.now() });
  }

  function resumeClear(key) { uploadResume.delete(key); }

  function uploadCancelError() {
    const err = makeRequestError('Upload dibatalkan', 499);
    err.cancelled = true;
    return err;
  }

  function waitForUploadResume() {
    if (state.uploadCancelled) return Promise.reject(uploadCancelError());
    if (!state.uploadPaused) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      state.uploadWaiters.push({ resolve: resolve, reject: reject });
    });
  }

  function setUploadPaused(paused) {
    if (!state.uploading) return;
    state.uploadPaused = !!paused;
    const button = $('#uploadPause');
    const label = $('#progressLabel');
    if (button) button.textContent = state.uploadPaused ? 'Lanjutkan' : 'Jeda';
    if (label) label.textContent = state.uploadPaused ? 'PAUSED' : 'Mengunggah';
    if (!state.uploadPaused) {
      const waiters = state.uploadWaiters.splice(0);
      waiters.forEach(function (waiter) { waiter.resolve(); });
    }
  }

  function cancelUploadBatch() {
    if (!state.uploading && !state.queueDraining) return;
    state.uploadCancelled = true;
    state.uploadPaused = false;
    state.uploadQueue = [];
    const waiters = state.uploadWaiters.splice(0);
    waiters.forEach(function (waiter) { waiter.reject(uploadCancelError()); });
    state.activeXhrs.slice().forEach(function (xhr) {
      try { xhr.abort(); } catch (e) { /* ignore */ }
    });
    const sessions = Object.keys(state.activeUploadIds);
    sessions.forEach(function (uploadId) {
      const info = state.activeUploadIds[uploadId];
      if (info && info.resumeKey) resumeClear(info.resumeKey);
      api('/api/files/chunk/' + uploadId, { method: 'DELETE', timeout: 15000 }).catch(function () {});
    });
    const label = $('#progressLabel');
    if (label) label.textContent = 'CANCELLED';
    toast('Upload cancelled');
  }

  /**
   * XHR FormData upload with stall detection (progress froze → abort + reject for retry).
   */
  function xhrForm(url, formData, onProgress, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (state.uploadCancelled) {
        reject(uploadCancelError());
        return;
      }
      const xhr = new XMLHttpRequest();
      state.activeXhrs.push(xhr);
      let settled = false;
      let lastProgressAt = Date.now();
      let lastLoaded = 0;
      let stallTimer = null;

      function cleanup() {
        if (stallTimer) {
          clearInterval(stallTimer);
          stallTimer = null;
        }
        const xhrIndex = state.activeXhrs.indexOf(xhr);
        if (xhrIndex !== -1) state.activeXhrs.splice(xhrIndex, 1);
      }

      function fail(err) {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          xhr.abort();
        } catch (e) { /* ignore */ }
        reject(err);
      }

      function ok(data) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(data);
      }

      xhr.open('POST', apiUrl(url));
      xhr.withCredentials = true;
      xhr.timeout = timeoutMs || XHR_TIMEOUT_MS;
      if (state.csrfToken) xhr.setRequestHeader('X-CSRF-Token', state.csrfToken);

      xhr.upload.onprogress = function (e) {
        if (!e.lengthComputable) return;
        if (e.loaded > lastLoaded) {
          lastLoaded = e.loaded;
          lastProgressAt = Date.now();
          markActivity();
        }
        if (onProgress) onProgress(e.loaded, e.total);
      };
      // The request body is fully at the server. Do not misclassify time spent
      // waiting for the JSON response as a stalled upload and resend the chunk.
      xhr.upload.onload = function () {
        lastProgressAt = Date.now();
        if (stallTimer) {
          clearInterval(stallTimer);
          stallTimer = null;
        }
      };

      stallTimer = setInterval(function () {
        if (settled) return;
        if (Date.now() - lastProgressAt > STALL_MS) {
          fail(makeRequestError('Upload macet - mencoba lagi...', 0));
        }
      }, 2000);

      xhr.onload = function () {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText);
        } catch (e) { /* ignore */ }
        if (xhr.status === 401) {
          window.location.replace(loginUrl);
          fail(makeRequestError('Unauthorized', 401));
          return;
        }
        if (xhr.status >= 400) {
          const err = makeRequestError(
            data.error || 'Upload gagal (' + xhr.status + ')',
            xhr.status,
            parseRetryAfter(xhr.getResponseHeader('Retry-After'))
          );
          err.data = data;
          fail(err);
          return;
        }
        if (data.csrfToken) state.csrfToken = data.csrfToken;
        ok(data);
      };
      xhr.onerror = function () {
        fail(makeRequestError('Koneksi putus', 0));
      };
      xhr.ontimeout = function () {
        fail(makeRequestError('Timeout - mencoba lagi...', 0));
      };
      xhr.onabort = function () {
        if (!settled) fail(state.uploadCancelled ? uploadCancelError() : makeRequestError('Upload terputus', 0));
      };
      xhr.send(formData);
    });
  }

  async function withRetry(fn, retries) {
    let lastErr;
    for (let i = 0; i < retries; i++) {
      try {
        await waitForUploadResume();
        if (i > 0) {
          try {
            await ensureCsrf();
          } catch (e) { /* continue */ }
        }
        return await fn(i);
      } catch (err) {
        lastErr = err;
        const status = Number(err && err.status) || 0;
        const transient = status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
        if ((err && err.cancelled) || status === 401 || !transient) throw err;
        if (i < retries - 1) {
          const base = 600 * Math.pow(2, Math.min(i, 5));
          const retryAfter = Math.min(120000, Number(err.retryAfterMs) || 0);
          await sleep(Math.max(retryAfter, base + Math.floor(Math.random() * 400)));
        }
      }
    }
    throw lastErr;
  }

  async function uploadSmallFile(file, onProgress) {
    const uploadId = uuid();
    const fingerprint = fileFingerprint(file, 0);
    return withRetry(function () {
      // Recreate FormData for every retry; uploadId keeps the server operation idempotent.
      const fd = new FormData();
      fd.append('uploadId', uploadId);
      fd.append('fingerprint', fingerprint);
      fd.append('files', file);
      return xhrForm('/api/files', fd, onProgress, Math.max(XHR_TIMEOUT_MS, 60000 + file.size / 50));
    }, CHUNK_RETRIES);
  }

  async function uploadChunkedFile(file, onByteProgress) {
    const adapter = uploadAdapter;
    const chunkSize = adapter.pickChunkSize();
    const fingerprint = fileFingerprint(file, chunkSize);
    const rKey = fingerprint;
    let uploadId = null;
    const prev = resumeGet(rKey);
    if (prev && prev.uploadId) uploadId = prev.uploadId;
    if (!uploadId) uploadId = uuid();
    resumeSet(rKey, uploadId);
    state.activeUploadIds[uploadId] = { resumeKey: rKey };

    const total = Math.max(1, Math.ceil(file.size / chunkSize));
    let received = [];
    let committedResult = null;
    try {
      const st = await api('/api/files/chunk-status/' + uploadId, { timeout: 15000 });
      if (st && st.committed && st.result) {
        resumeClear(rKey);
        delete state.activeUploadIds[uploadId];
        return st.result;
      }
      if (st && st.received) received = st.received;
      const meta = st && st.meta;
      const mismatch =
        meta &&
        (Number(meta.total) !== total ||
          Number(meta.chunkSize) !== chunkSize ||
          Number(meta.size) !== file.size ||
          Number(meta.lastModified || 0) !== Number(file.lastModified || 0) ||
          String(meta.fingerprint || '') !== fingerprint);
      if (mismatch || (st && st.total && Number(st.total) !== total && received.length)) {
        await api('/api/files/chunk/' + uploadId, { method: 'DELETE', timeout: 15000 }).catch(function () {});
        delete state.activeUploadIds[uploadId];
        uploadId = uuid();
        resumeSet(rKey, uploadId);
        state.activeUploadIds[uploadId] = { resumeKey: rKey };
        received = [];
      }
    } catch (e) { /* new session */ }

    const chunkDone = new Array(total);
    const chunkProg = new Array(total);
    for (let i = 0; i < total; i++) {
      const full = Math.min(chunkSize, file.size - i * chunkSize);
      if (received.indexOf(i) !== -1) {
        chunkDone[i] = true;
        chunkProg[i] = full;
      } else {
        chunkDone[i] = false;
        chunkProg[i] = 0;
      }
    }

    function reportProgress() {
      if (!onByteProgress) return;
      let sum = 0;
      for (let i = 0; i < total; i++) sum += chunkProg[i] || 0;
      onByteProgress(Math.min(file.size, sum), file.size, adapter.formatSpeed(), adapter.concurrency);
    }
    reportProgress();

    const pending = [];
    for (let index = 0; index < total; index++) {
      if (!chunkDone[index]) pending.push(index);
    }

    async function uploadOneChunk(index) {
      const start = index * chunkSize;
      const end = Math.min(file.size, start + chunkSize);
      const blob = file.slice(start, end);
      const partBytes = end - start;
      const t0 = Date.now();

      try {
        const chunkResult = await withRetry(function (attempt) {
          if (attempt > 0) {
            // Retry only — do NOT noteFail here (was killing concurrency to 1).
            reportProgress();
            markActivity();
          }
          const fd = new FormData();
          fd.append('uploadId', uploadId);
          fd.append('index', String(index));
          fd.append('total', String(total));
          fd.append('originalName', file.name);
          fd.append('mimeType', file.type || 'application/octet-stream');
          fd.append('size', String(file.size));
          fd.append('chunkSize', String(chunkSize));
          fd.append('lastModified', String(Number(file.lastModified) || 0));
          fd.append('fingerprint', fingerprint);
          fd.append('chunk', blob, file.name + '.part' + index);
          return xhrForm(
            '/api/files/chunk',
            fd,
            function (loaded) {
              chunkProg[index] = Math.min(partBytes, loaded);
              reportProgress();
            },
            Math.max(XHR_TIMEOUT_MS, 30000 + partBytes / 25)
          );
        }, CHUNK_RETRIES);
        if (chunkResult && chunkResult.committed && chunkResult.result) {
          committedResult = chunkResult.result;
        }
      } catch (err) {
        adapter.noteFail(); // permanent fail only (after all retries)
        throw err;
      }

      chunkDone[index] = true;
      chunkProg[index] = partBytes;
      adapter.noteSuccess(partBytes, Math.max(1, Date.now() - t0));
      reportProgress();
      markActivity();
    }

    // Adaptive pool: target concurrency can rise/fall mid-file as adapter learns
    await new Promise(function (resolve, reject) {
      let cursor = 0;
      let active = 0;
      let finished = false;
      let failed = null;

      function doneOk() {
        if (finished) return;
        finished = true;
        resolve();
      }
      function doneErr(err) {
        if (finished) return;
        finished = true;
        reject(err);
      }

      function pump() {
        if (finished || failed) return;
        const target = Math.min(
          Math.max(CHUNK_CONCURRENCY_MIN, adapter.concurrency || 1),
          CHUNK_CONCURRENCY_MAX,
          pending.length
        );
        while (active < target && cursor < pending.length) {
          const my = cursor;
          cursor += 1;
          active += 1;
          uploadOneChunk(pending[my])
            .then(function () {
              active -= 1;
              if (cursor >= pending.length && active === 0) doneOk();
              else pump();
            })
            .catch(function (err) {
              active -= 1;
              failed = err;
              doneErr(err);
            });
        }
        if (cursor >= pending.length && active === 0) doneOk();
      }

      if (!pending.length) doneOk();
      else pump();
    });

    // Final gap-fill: query server for any missing parts (race / silent drop)
    try {
      const st = await api('/api/files/chunk-status/' + uploadId, { timeout: 15000 });
      if (st && st.committed && st.result) {
        resumeClear(rKey);
        delete state.activeUploadIds[uploadId];
        return st.result;
      }
      const got = (st && st.received) || [];
      // gap-fill serially for safety
      const prevC = adapter.concurrency;
      adapter.concurrency = 1;
      for (let i = 0; i < total; i++) {
        if (got.indexOf(i) === -1) {
          await uploadOneChunk(i);
        }
      }
      adapter.concurrency = Math.max(1, prevC);
    } catch (e) { /* assemble will report missing */ }

    if (onByteProgress) onByteProgress(file.size, file.size, adapter.formatSpeed(), adapter.concurrency);

    const accepted = committedResult || await withRetry(function () {
      return api('/api/files/assemble', {
        method: 'POST',
        body: { uploadId: uploadId },
        timeout: 30000,
      });
    }, CHUNK_RETRIES);

    let result = accepted;
    if (accepted && accepted.accepted) {
      const finalizeStartedAt = Date.now();
      const finalizeTimeoutMs = 20 * 60 * 1000;
      while (true) {
        if (state.uploadCancelled) throw uploadCancelError();
        await waitForUploadResume();
        if (Date.now() - finalizeStartedAt > finalizeTimeoutMs) {
          throw makeRequestError('Penyimpanan file terlalu lama - coba lanjutkan upload', 0);
        }
        await sleep(1500);
        markActivity();
        const status = await api('/api/files/chunk-status/' + uploadId, { timeout: 15000 });
        if (status && status.committed && status.result) {
          result = status.result;
          break;
        }
        if (status && status.failed) {
          throw makeRequestError(status.error || 'Gagal mengenkripsi dan menyimpan file', 500);
        }
        // If the Node process restarted, queued work is deliberately reset to
        // receiving. Durable parts remain, so safely enqueue finalization again.
        if (status && status.exists && status.complete && !status.processing) {
          await api('/api/files/assemble', {
            method: 'POST',
            body: { uploadId: uploadId },
            timeout: 30000,
          });
        }
        if (onByteProgress) {
          onByteProgress(file.size, file.size, 'Encrypting & saving...', 1);
        }
      }
    }

    resumeClear(rKey);
    delete state.activeUploadIds[uploadId];
    return result;
  }

  function duplicateKey(name, size) {
    return String(name) + '::' + String(size);
  }

  function fileFingerprint(file, chunkSize) {
    const name = String(file && file.name || '');
    let hash = 2166136261;
    for (let i = 0; i < name.length; i++) {
      hash ^= name.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return [
      name.slice(0, 160),
      (hash >>> 0).toString(16).padStart(8, '0'),
      String(Number(file && file.size) || 0),
      String(Number(file && file.lastModified) || 0),
      String(Number(chunkSize) || 0),
    ].join('::');
  }

  function openDupModal(duplicates, uniqueCount) {
    return new Promise(function (resolve) {
      const modal = $('#dupModal');
      const list = $('#dupList');
      const lead = $('#dupLead');
      const hint = $('#dupHint');
      if (!modal || !list) {
        resolve('skip');
        return;
      }
      list.innerHTML = duplicates
        .map(function (d) {
          return (
            '<li><span class="dup-name">' +
            escapeHtml(d.name) +
            '</span><span class="dup-meta">' +
            formatSize(d.size) +
            (d.createdAt ? ' . in vault ' + formatDate(d.createdAt) : '') +
            '</span></li>'
          );
        })
        .join('');
      if (lead) {
        lead.textContent =
          duplicates.length === 1
            ? '1 possible duplicate has the same name and size.'
            : duplicates.length + ' possible duplicates have the same name and size.';
      }
      if (hint) {
        hint.textContent =
          uniqueCount > 0
            ? uniqueCount + ' new file(s) will still upload if you skip existing ones.'
            : 'All selected files already exist - nothing new to upload if you skip.';
      }
      function finish(choice) {
        modal.classList.remove('is-open');
        modal.setAttribute('hidden', '');
        modal.setAttribute('aria-hidden', 'true');
        document.body.style.overflow = '';
        cleanup();
        resolve(choice);
      }
      function onSkip() { finish('skip'); }
      function onAll() { finish('all'); }
      function onCancel() { finish('cancel'); }
      function onBackdrop(e) { if (e.target === modal) finish('cancel'); }
      function onKey(e) { if (e.key === 'Escape') finish('cancel'); }
      function cleanup() {
        ['#dupSkipAll', '#dupUploadAll', '#dupCancel', '#dupModalClose'].forEach(function (s) {
          const el = $(s);
          if (!el) return;
          el.replaceWith(el.cloneNode(true));
        });
        modal.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
      }
      const skipBtn = $('#dupSkipAll');
      const allBtn = $('#dupUploadAll');
      const cancelBtn = $('#dupCancel');
      const closeBtn = $('#dupModalClose');
      if (skipBtn) skipBtn.addEventListener('click', onSkip);
      if (allBtn) allBtn.addEventListener('click', onAll);
      if (cancelBtn) cancelBtn.addEventListener('click', onCancel);
      if (closeBtn) closeBtn.addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
      modal.removeAttribute('hidden');
      modal.classList.add('is-open');
      modal.setAttribute('aria-hidden', 'false');
      document.body.style.overflow = 'hidden';
      if (skipBtn) skipBtn.focus();
    });
  }

  async function filterDuplicates(files) {
    if (!files.length) return files;
    try {
      const payload = files.map(function (f) {
        return { name: f.name, size: f.size };
      });
      const result = await api('/api/files/check', {
        method: 'POST',
        body: { files: payload },
        timeout: 20000,
      });
      const dups = result.duplicates || [];
      if (!dups.length) return files;
      const choice = await openDupModal(dups, result.uniqueCount || 0);
      if (choice === 'cancel') return [];
      if (choice === 'all') return files;
      const dupKeys = {};
      dups.forEach(function (d) {
        dupKeys[duplicateKey(d.name, d.size)] = true;
      });
      const filtered = files.filter(function (f) {
        return !dupKeys[duplicateKey(f.name, f.size)];
      });
      if (!filtered.length) toast('All possible duplicates skipped', 'success');
      else toast('Skipped ' + dups.length + ' possible duplicate(s) · uploading ' + filtered.length, 'success');
      return filtered;
    } catch (err) {
      console.warn('duplicate check failed', err);
      return files;
    }
  }

  function enqueueUploadFiles(fileList) {
    const files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    state.uploadQueue.push(files);
    if (state.queueDraining) toast('Added ' + files.length + ' file(s) to upload queue', 'success');
    drainUploadQueue().catch(function (e) { console.warn('upload queue:', e && e.message ? e.message : e); });
  }

  async function drainUploadQueue() {
    if (state.queueDraining) return;
    state.queueDraining = true;
    try {
      while (state.uploadQueue.length) {
        const batch = state.uploadQueue.shift();
        await runUploadBatch(batch);
        if (state.uploadCancelled) break;
      }
    } finally {
      state.queueDraining = false;
      state.uploadCancelled = false;
      state.uploadPaused = false;
      state.uploadWaiters = [];
    }
  }

  async function runUploadBatch(fileList) {
    let files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    const maxSize = Number(state.config.maxFileSize) || 500 * 1024 * 1024;
    const rejected = files.filter(function (file) { return !file.size || file.size > maxSize; });
    files = files.filter(function (file) { return file.size > 0 && file.size <= maxSize; });
    if (rejected.length) {
      toast(rejected.length + ' file(s) skipped: empty or above ' + formatSize(maxSize));
    }
    if (!files.length) return;
    files = await filterDuplicates(files);
    if (!files.length) {
      const input = $('#fileInput');
      if (input) input.value = '';
      return;
    }
    const totalBytes = files.reduce(function (s, f) {
      return s + (f.size || 0);
    }, 0);
    let doneFiles = 0;
    let failed = 0;
    const rows = files.map(uploadRow);
    $$('#uploadFiles li:not([data-status="failed"])').forEach(row => row.remove());
    $('#uploadFiles').append(...rows.map(entry => entry.row));

    state.uploadCancelled = false;
    state.uploadPaused = false;
    state.uploading = true;
    const pauseButton = $('#uploadPause');
    if (pauseButton) pauseButton.textContent = 'Jeda';
    document.body.classList.add('uploading');
    setProgress(1, {
      text: 'Menyiapkan…',
      current: 0,
      total: files.length,
    });

    // Per-file progress map for parallel uploads
    const fileLoaded = new Array(files.length);
    for (let fi = 0; fi < files.length; fi++) fileLoaded[fi] = 0;
    let finishedCount = 0;

    // reset/reuse adaptive tuner for this batch
    uploadAdapter = createUploadAdapter();
    let lastSpeed = '';
    let lastConc = uploadAdapter.concurrency;

    function refreshOverall(activeName, activeIdx, speed, conc) {
      let sum = 0;
      for (let j = 0; j < files.length; j++) sum += fileLoaded[j] || 0;
      const overall = totalBytes ? Math.round((sum / totalBytes) * 100) : 0;
      const f = files[activeIdx];
      if (speed) lastSpeed = speed;
      if (conc) lastConc = conc;
      const speedBit = lastSpeed ? ' · ' + lastSpeed : '';
      const pipeBit = lastConc > 1 ? ' · x' + lastConc : '';
      setProgress(Math.max(1, Math.min(99, overall)), {
        file: activeName || (f && f.name) || 'file',
        countText:
          finishedCount +
          '/' +
          files.length +
          (f
            ? ' · ' + formatSize(fileLoaded[activeIdx] || 0) + '/' + formatSize(f.size)
            : '') +
          speedBit +
          pipeBit,
      });
    }

    // Large files: 1 at a time. All-small batch: up to 2 (fills pipe without seal fights).
    const anyLarge = files.some(function (f) {
      return f.size > chunkThreshold();
    });
    const filePool = anyLarge
      ? FILE_CONCURRENCY_LARGE
      : Math.min(FILE_CONCURRENCY_SMALL, files.length);

    let nextIdx = 0;
    async function fileWorker() {
      while (true) {
        const i = nextIdx;
        nextIdx += 1;
        if (i >= files.length) return;
        const file = files[i];
        const entry = rows[i];
        const onProg = function (loadedInFile, _total, speed, conc) {
          fileLoaded[i] = Math.min(file.size, loadedInFile);
          const percent = Math.min(99, Math.floor(fileLoaded[i] / file.size * 100));
          const status = 'Mengunggah ' + percent + '%';
          if (entry.status.textContent !== status) entry.status.textContent = status;
          refreshOverall(file.name, i, speed, conc);
        };
        try {
          await waitForUploadResume();
          markActivity();
          if (i > 0 && i % 3 === 0) {
            try {
              await ensureCsrf();
            } catch (e) { /* ignore */ }
          }
          if (file.size > chunkThreshold()) await uploadChunkedFile(file, onProg);
          else
            await uploadSmallFile(file, function (loaded) {
              onProg(loaded);
            });
          fileLoaded[i] = file.size;
          entry.status.textContent = 'Selesai';
          doneFiles += 1;
          finishedCount += 1;
          refreshOverall(file.name, i, uploadAdapter.formatSpeed(), uploadAdapter.concurrency);
          // minimal yield — was 40ms artificial delay between files
        } catch (err) {
          if (err && err.cancelled) return;
          failed += 1;
          entry.row.dataset.status = 'failed';
          entry.status.textContent = 'Gagal';
          entry.retry.hidden = false;
          finishedCount += 1;
          uploadAdapter.noteFail();
          toast((file.name || 'File') + ': ' + (err.message || 'gagal'), '');
          await sleep(350);
        }
      }
    }
    const workers = [];
    for (let w = 0; w < filePool; w++) workers.push(fileWorker());
    await Promise.all(workers);
    state.uploading = false;
    state.activeXhrs = [];
    state.activeUploadIds = {};
    if (state.uploadCancelled) {
      const input = $('#fileInput');
      if (input) input.value = '';
      hideProgressSoon();
      return;
    }
    setProgress(100, {
      done: true,
      text: doneFiles + ' selesai' + (failed ? ' · ' + failed + ' gagal' : ''),
      countText: doneFiles + '/' + files.length,
    });
    if (doneFiles) {
      toast(
        doneFiles + ' file diunggah' + (failed ? ' · ' + failed + ' gagal' : ''),
        'success'
      );
      Promise.all([loadFiles(), loadTagCloud(true), loadStorage(true), loadVaultStats(true)]).catch(
        function (err) { toast(err.message); }
      );
    } else if (failed) toast('Semua unggahan gagal', '');
    const input = $('#fileInput');
    if (input) input.value = '';
    hideProgressSoon();
  }

  function confirmAction(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      const modal = $('#confirmModal');
      if (!modal) {
        resolve(window.confirm(opts.message || 'Continue?'));
        return;
      }
      const title = $('#confirmTitle');
      const msg = $('#confirmMessage');
      const detail = $('#confirmDetail');
      const okBtn = $('#confirmOk');
      const cancelBtn = $('#confirmCancel');
      const closeBtn = $('#confirmClose');
      const typing = $('#confirmTyping');
      const input = $('#confirmInput');
      const required = opts.typed || '';
      input.value = '';
      typing.hidden = !required;
      $('#confirmTypingLabel').textContent = required === 'HAPUS' ? 'Ketik HAPUS untuk mengonfirmasi' : 'Ketik nama file untuk mengonfirmasi';
      function validate() { okBtn.disabled = Boolean(required && input.value !== required); }
      validate();
      input.addEventListener('input', validate);
      if (title) title.textContent = opts.title || 'Confirm';
      if (msg) msg.textContent = opts.message || 'Are you sure?';
      if (detail) {
        if (opts.detail) {
          detail.hidden = false;
          detail.textContent = opts.detail;
        } else {
          detail.hidden = true;
          detail.textContent = '';
        }
      }
      if (okBtn) {
        okBtn.textContent = opts.okLabel || 'Confirm';
        okBtn.className = opts.danger === false ? 'btn-primary' : 'btn-danger';
      }
      function finish(yes) {
        closeModal(modal);
        cleanup();
        resolve(!!yes);
      }
      function onOk() {
        if (!okBtn.disabled) finish(true);
      }
      function onCancel() {
        finish(false);
      }
      function onBackdrop(e) {
        if (e.target === modal) finish(false);
      }
      function onKey(e) {
        if (e.key === 'Escape') finish(false);
      }
      function cleanup() {
        input.removeEventListener('input', validate);
        input.value = '';
        if (okBtn) okBtn.removeEventListener('click', onOk);
        if (cancelBtn) cancelBtn.removeEventListener('click', onCancel);
        if (closeBtn) closeBtn.removeEventListener('click', onCancel);
        modal.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
      }
      if (okBtn) okBtn.addEventListener('click', onOk);
      if (cancelBtn) cancelBtn.addEventListener('click', onCancel);
      if (closeBtn) closeBtn.addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
      openModal(modal);
      (required ? input : opts.danger === false ? okBtn : cancelBtn).focus();
    });
  }

  /* WebAuthn helpers (passkey register / reauth) */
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
        } catch (e) { /* ignore */ }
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
  function prepCreateOptions(optionsJSON) {
    const o = Object.assign({}, optionsJSON || {});
    o.challenge = b64urlToBuf(o.challenge);
    if (o.user && o.user.id) o.user = Object.assign({}, o.user, { id: b64urlToBuf(o.user.id) });
    if (Array.isArray(o.excludeCredentials)) {
      o.excludeCredentials = o.excludeCredentials.map(function (c) {
        return Object.assign({}, c, { id: b64urlToBuf(c.id) });
      });
    }
    return o;
  }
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
  function prepGetOptions(optionsJSON) {
    const o = Object.assign({}, optionsJSON || {});
    o.challenge = b64urlToBuf(o.challenge);
    if (!Array.isArray(o.hints) || !o.hints.length) {
      o.hints = ['client-device'];
    } else if (o.hints.indexOf('client-device') === -1) {
      o.hints = ['client-device'].concat(o.hints);
    }
    if (typeof o.timeout !== 'number' || o.timeout < 15000) {
      o.timeout = 60000;
    }
    if (Array.isArray(o.allowCredentials)) {
      var phone = false;
      try {
        phone =
          window.matchMedia('(max-width: 900px)').matches ||
          window.matchMedia('(pointer: coarse)').matches;
      } catch (_) {}
      o.allowCredentials = o.allowCredentials.map(function (c) {
        var transports = prioritizeTransportsClient(c.transports);
        if (phone) transports = ['internal'];
        return Object.assign({}, c, {
          id: b64urlToBuf(c.id),
          transports: transports,
        });
      });
    }
    return o;
  }
  function webauthnCreate(optionsJSON) {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      return Promise.reject(new Error('Browser tidak mendukung passkey'));
    }
    const createBody = { publicKey: prepCreateOptions(optionsJSON) };
    try {
      const pk = createBody.publicKey;
      if (pk && (!Array.isArray(pk.hints) || !pk.hints.length)) {
        pk.hints = ['client-device'];
      }
    } catch (_) {}
    return navigator.credentials
      .create(createBody)
      .then(function (cred) {
        if (!cred) throw new Error('Registrasi dibatalkan');
        return publicKeyCredentialToJSON(cred);
      });
  }
  function webauthnGet(optionsJSON) {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      return Promise.reject(new Error('Browser tidak mendukung passkey'));
    }
    return navigator.credentials
      .get({ publicKey: prepGetOptions(optionsJSON), mediation: 'required' })
      .then(function (cred) {
        if (!cred) throw new Error('Verifikasi dibatalkan');
        return publicKeyCredentialToJSON(cred);
      });
  }

  /** Step-up password (+passkey) modal for purge. */
  function promptReauth() {
    return new Promise(function (resolve) {
      const modal = $('#reauthModal');
      if (!modal) {
        const password = window.prompt('Password to confirm permanent delete:');
        if (!password) {
          resolve(false);
          return;
        }
        api('/api/auth/reauth', { method: 'POST', body: { password: password } })
          .then(function () {
            resolve(true);
          })
          .catch(function (err) {
            toast(err.message || 'Reauth failed');
            resolve(false);
          });
        return;
      }
      const pass = $('#reauthPassword');
      const totp = $('#reauthTotp');
      const totpField = $('#reauthTotpField');
      const errEl = $('#reauthError');
      const submit = $('#reauthSubmit');
      const cancel = $('#reauthCancel');
      const closeBtn = $('#reauthClose');
      if (pass) pass.value = '';
      if (totp) totp.value = '';
      if (errEl) {
        errEl.hidden = true;
        errEl.textContent = '';
      }
      api('/api/2fa/status', { timeout: 8000 })
        .then(function (st) {
          const mode = st.mode || (st.totpEnabled ? 'totp' : 'none');
          if (totpField) totpField.hidden = mode !== 'totp';
        })
        .catch(function () {
          if (totpField) totpField.hidden = true;
        });

      function cleanup() {
        if (submit) submit.removeEventListener('click', onSubmit);
        if (cancel) cancel.removeEventListener('click', onCancel);
        if (closeBtn) closeBtn.removeEventListener('click', onCancel);
        modal.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
        closeModal(modal);
      }
      function onCancel() {
        cleanup();
        resolve(false);
      }
      function onBackdrop(e) {
        if (e.target === modal) onCancel();
      }
      function onKey(e) {
        if (e.key === 'Escape') onCancel();
        if (e.key === 'Enter') onSubmit();
      }
      function onSubmit() {
        if (submit) submit.disabled = true;
        const body = {
          password: (pass && pass.value) || '',
          totp: (totp && totp.value) || '',
        };
        function doneOk() {
          cleanup();
          if (submit) submit.disabled = false;
          resolve(true);
        }
        function doneErr(err) {
          if (submit) submit.disabled = false;
          if (errEl) {
            errEl.textContent = (err && err.message) || 'Reauth failed';
            errEl.hidden = false;
          } else toast((err && err.message) || 'Reauth failed');
          if (err && err.data && err.data.needTotp && totpField) totpField.hidden = false;
        }
        api('/api/auth/reauth', { method: 'POST', body: body })
          .then(function () {
            doneOk();
          })
          .catch(function (err) {
            doneErr(err);
          });
      }
      if (submit) submit.addEventListener('click', onSubmit);
      if (cancel) cancel.addEventListener('click', onCancel);
      if (closeBtn) closeBtn.addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
      openModal(modal);
      setTimeout(function () {
        if (pass) pass.focus();
      }, 40);
    });
  }

  function apiWithReauth(path, opts) {
    return api(path, opts).catch(function (err) {
      if (err && err.data && err.data.reauthRequired) {
        return promptReauth().then(function (ok) {
          if (!ok) throw err;
          return api(path, opts);
        });
      }
      throw err;
    });
  }

  function deleteFile(id) {
    if (!id) return;
    const item = state.items.find(function (i) {
      return i.id === id;
    });
    const name = item ? item.name : id;

    if (state.kind === 'trash') {
      confirmAction({
        title: 'Hapus permanen',
        message: 'Hapus file ini secara permanen?',
        detail: name,
        typed: name,
        okLabel: 'Hapus permanen',
      }).then(function (ok) {
        if (!ok) return;
        apiWithReauth('/api/files/' + id + '/purge', { method: 'DELETE' })
          .then(function () {
            closeViewer();
            toast('File dihapus permanen', 'success');
            return Promise.all([loadFiles(), loadStorage(true)]);
          })
          .catch(function (err) {
            toast(err.message);
          });
      });
      return;
    }

    confirmAction({
      title: 'Pindahkan ke Sampah',
      message: 'Pindahkan file ini ke Sampah? File bisa dipulihkan dalam 30 hari.',
      detail: name,
      okLabel: 'Pindahkan ke Sampah',
    }).then(function (ok) {
      if (!ok) return;
      api('/api/files/' + id, { method: 'DELETE' })
        .then(function () {
          closeViewer();
          toast('File dipindahkan ke Sampah', 'success', () => restoreFile(id));
          return loadFiles();
        })
        .catch(function (err) {
          toast(err.message);
        });
    });
  }

  function restoreFile(id) {
    if (!id) return;
    api('/api/files/' + id + '/restore', { method: 'POST' })
      .then(function () {
        toast('File dipulihkan', 'success');
        return loadFiles();
      })
      .catch(function (err) {
        toast(err.message);
      });
  }

  // -- Modals helpers ----------------------------------------

  function openModal(el) {
    if (!el) return;
    if (!el.classList.contains('is-open')) el._opener = document.activeElement;
    el.removeAttribute('hidden');
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  }
  function closeModal(el) {
    if (!el) return;
    el.classList.remove('is-open');
    el.setAttribute('hidden', '');
    el.setAttribute('aria-hidden', 'true');
    // Unlock body scroll only if no other open overlays remain
    const stillOpen = [
      '#lightbox',
      '#passwordModal',
      '#confirmModal',
      '#totpModal',
      '#reauthModal',
      '#actionModal',
      '#auditModal',
      '#dupModal',
    ].some(function (sel) {
      const m = $(sel);
      if (!m) return false;
      if (sel === '#lightbox') return m.classList.contains('is-open') || m.getAttribute('aria-hidden') === 'false';
      return m.classList.contains('is-open');
    });
    if (!stillOpen) document.body.style.overflow = '';
    const opener = el._opener;
    delete el._opener;
    if (opener?.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
  }

  // Main library kinds (trash is separate — not in swipe chain)
  const KIND_SWIPE_ORDER = ['all', 'photo', 'video', 'document'];
  let kindPaneGeneration = 0;
  let kindPaneAbort = null;
  let queuedKindChain = -1;
  const kindPaneCache = {};

  function kindPaneKey(kind) {
    return [
      kind,
      state.query,
      state.pinnedOnly ? '1' : '0',
      state.tagFilter,
      state.smartFilter,
      state.sort || 'newest',
      String(state.limit),
    ].join('\u001f');
  }

  function invalidateKindPaneCache() {
    kindPaneGeneration += 1;
    if (kindPaneAbort) kindPaneAbort.abort();
    kindPaneAbort = null;
    Object.keys(kindPaneCache).forEach(function (key) { delete kindPaneCache[key]; });
    ['#libraryPanePrev', '#libraryPaneNext'].forEach(function (sel) {
      const pane = $(sel);
      if (pane) {
        pane.innerHTML = '';
        pane.removeAttribute('data-pane-key');
      }
    });
  }

  function kindPaneHtml(items) {
    if (!items.length) return '<div class="empty-state">' + icon('folder-open') + '<h2>Belum ada file</h2></div>';
    if (document.body.dataset.libraryLayout === 'list') return '<div class="doc-list">' + docsHtml(items) + '</div>';
    return '<div class="media-grid">' + mediaHtml(items, 4) + '</div>';
  }

  function paintKindPane(pane, kind, entry, generation) {
    if (!pane || generation !== kindPaneGeneration || state.kind === 'trash') return;
    if (pane.getAttribute('data-kind') !== kind) return;
    const paneKey = entry.key + ':' + document.body.dataset.libraryLayout;
    if (pane.getAttribute('data-pane-key') === paneKey) return;
    pane.innerHTML = kindPaneHtml(entry.items);
    pane.setAttribute('data-pane-key', paneKey);
    bindThumbLoads(pane);
  }

  function prefetchKindPane(pane, kind, generation) {
    if (!kind) {
      if (pane && pane.hasAttribute('data-kind')) {
        pane.innerHTML = '';
        pane.removeAttribute('data-kind');
        pane.removeAttribute('data-pane-key');
      }
      return;
    }
    const key = kindPaneKey(kind);
    if (pane && pane.getAttribute('data-kind') !== kind) {
      pane.innerHTML = '';
      pane.removeAttribute('data-pane-key');
      pane.setAttribute('data-kind', kind);
    }
    const cached = kindPaneCache[key];
    if (cached && cached.items) {
      if (pane) paintKindPane(pane, kind, cached, generation);
      return;
    }
    if (cached && cached.promise) {
      if (pane) {
        cached.promise.then(function (entry) {
          if (entry) paintKindPane(pane, kind, entry, generation);
        });
      }
      return;
    }

    const entry = { key: key, items: null, total: 0, promise: null };
    kindPaneCache[key] = entry;
    if (!kindPaneAbort && typeof AbortController !== 'undefined') kindPaneAbort = new AbortController();
    entry.promise = api(fileListPath(kind, 0), { signal: kindPaneAbort ? kindPaneAbort.signal : undefined })
      .then(function (data) {
        entry.items = data.items || [];
        entry.total = data.total != null ? data.total : entry.items.length;
        entry.promise = null;
        paintKindPane(pane, kind, entry, generation);
        return entry;
      })
      .catch(function () {
        entry.promise = null;
        if (kindPaneCache[key] === entry) delete kindPaneCache[key];
        return null;
      });
  }

  function prefetchedKind(kind) {
    const entry = kindPaneCache[kindPaneKey(kind)];
    return entry && entry.items ? entry : null;
  }

  /** Sliding amber pill under kind chips — follows finger 1:1 with content drag. */
  function layoutKindPill(fromKind, toKind, t, opts) {
    opts = opts || {};
    const bar = $('#kindFilter');
    const pill = $('#kindPill');
    if (!bar || !pill) return;
    if (state.kind === 'trash') {
      pill.style.opacity = '0';
      pill.style.width = '0px';
      return;
    }
    pill.style.opacity = '1';
    const fromSel = bar.querySelector('.kind-chip[data-kind="' + (fromKind || state.kind) + '"]');
    const toSel = toKind
      ? bar.querySelector('.kind-chip[data-kind="' + toKind + '"]')
      : null;
    if (!fromSel) return;
    const target = toSel || fromSel;
    const prog = clampNum(t == null ? 0 : t, 0, 1);

    // getBoundingClientRect = reliable vs offsetLeft/offsetParent quirks
    const barRect = bar.getBoundingClientRect();
    const fromRect = fromSel.getBoundingClientRect();
    const toRect = target.getBoundingClientRect();
    const scrollX = bar.scrollLeft || 0;
    const fromL = fromRect.left - barRect.left + scrollX;
    const fromW = fromRect.width;
    const toL = toRect.left - barRect.left + scrollX;
    const toW = toRect.width;
    const left = fromL + (toL - fromL) * prog;
    const width = fromW + (toW - fromW) * prog;

    const dragging = opts.instant || bar.classList.contains('is-pill-dragging');
    if (dragging) {
      pill.style.transition = 'none';
    } else {
      pill.style.transition = '';
    }
    // Use left/width (not transform) so it never fights other transforms
    pill.style.transform = 'none';
    pill.style.left = Math.round(left) + 'px';
    pill.style.width = Math.max(8, Math.round(width)) + 'px';
  }

  /** Highlight approaching chip label (sharp, no blur) while pill slides. */
  function setKindChipApproach(towardKind, progress) {
    const prog = clampNum(progress || 0, 0, 1);
    $$('.kind-chip').forEach(function (chip) {
      chip.classList.remove('is-approaching');
      if (!towardKind || state.kind === 'trash') return;
      const k = chip.getAttribute('data-kind');
      // Only mark the destination tab once pill is mostly over it
      if (k === towardKind && prog > 0.4) chip.classList.add('is-approaching');
    });
  }

  function clearKindChipApproach() {
    $$('.kind-chip').forEach(function (chip) {
      chip.classList.remove('is-approaching');
    });
    const bar = $('#kindFilter');
    if (bar) bar.classList.remove('is-pill-dragging');
  }

  function libraryViewportWidth() {
    const vp = $('#librarySwipeViewport') || $('.panel');
    const w = vp && vp.clientWidth;
    return w > 0 ? w : window.innerWidth || 360;
  }

  function librarySwipeDistance() {
    const vp = $('#librarySwipeViewport');
    const gap = vp ? parseFloat(getComputedStyle(vp).getPropertyValue('--library-pane-gap')) : 0;
    return libraryViewportWidth() + (Number.isFinite(gap) ? Math.max(0, gap) : 0);
  }

  /**
   * Translate track by px (0 = rest). Real panes sit on both sides of main,
   * separated only by the narrow category gutter defined in CSS.
   */
  function setLibraryTrackX(px, mode) {
    const track = $('#librarySwipeTrack');
    if (!track) return;
    const x = px || 0;
    track.classList.toggle('is-finger-drag', mode === 'drag');
    track.classList.toggle('is-finger-snap', mode === 'snap');
    if (mode === 'drag') {
      track.style.transition = 'none';
    } else if (mode === 'snap') {
      track.style.transition = '';
    } else {
      track.style.transition = 'none';
    }
    track.style.transform = 'translate3d(' + Math.round(x) + 'px,0,0)';
  }

  function resetLibraryTrack(opts) {
    opts = opts || {};
    const track = $('#librarySwipeTrack');
    if (!track) return;
    track.classList.remove('is-finger-drag', 'is-finger-snap');
    if (opts.animate && !prefersReducedMotion()) {
      track.classList.add('is-finger-snap');
      track.style.transition = '';
      setLibraryTrackX(0, 'snap');
      clearTimeout(resetLibraryTrack._t);
      resetLibraryTrack._t = setTimeout(function () {
        track.classList.remove('is-finger-snap');
        track.style.transition = 'none';
        setLibraryTrackX(0, 'rest');
      }, 240);
    } else {
      track.style.transition = 'none';
      setLibraryTrackX(0, 'rest');
    }
  }

  function updateLibraryPeeks() {
    const idx = KIND_SWIPE_ORDER.indexOf(state.kind);
    const prevKind = idx > 0 ? KIND_SWIPE_ORDER[idx - 1] : null;
    const nextKind =
      idx >= 0 && idx < KIND_SWIPE_ORDER.length - 1 ? KIND_SWIPE_ORDER[idx + 1] : null;
    const prevPane = $('#libraryPanePrev');
    const nextPane = $('#libraryPaneNext');
    const generation = kindPaneGeneration;
    prefetchKindPane(prevPane, prevKind, generation);
    prefetchKindPane(nextPane, nextKind, generation);
  }

  function queueLibraryPeeks() {
    if (!window.matchMedia || !window.matchMedia('(any-pointer: coarse)').matches) return;
    const generation = kindPaneGeneration;
    requestAnimationFrame(function () {
      if (generation !== kindPaneGeneration || state.kind === 'trash') return;
      updateLibraryPeeks();
      if (queuedKindChain === generation || state.query || state.pinnedOnly || state.tagFilter) return;
      queuedKindChain = generation;
      const warmChain = function () {
        if (generation !== kindPaneGeneration || state.kind === 'trash') return;
        KIND_SWIPE_ORDER.forEach(function (kind) {
          if (kind !== state.kind && !kindPaneCache[kindPaneKey(kind)]) {
            prefetchKindPane(null, kind, generation);
          }
        });
      };
      if (window.requestIdleCallback) window.requestIdleCallback(warmChain, { timeout: 1000 });
      else setTimeout(warmChain, 250);
    });
  }

  const SORT_LABELS = {
    newest: 'Terbaru',
    oldest: 'Terlama',
    name: 'Nama A-Z',
    name_desc: 'Nama Z-A',
    largest: 'Terbesar',
    smallest: 'Terkecil',
  };

  function syncSortUi() {
    const value = state.sort || 'newest';
    $$('[data-column-sort]').forEach(function (button) {
      const inverse = { name: 'name_desc', largest: 'smallest', newest: 'oldest' }[button.dataset.columnSort];
      button.classList.toggle('is-sorted', value === button.dataset.columnSort || value === inverse);
    });
    const label = $('#sortLabel');
    if (label) label.textContent = SORT_LABELS[value] || SORT_LABELS.newest;
    $$('.sort-option').forEach(function (opt) {
      const on = opt.getAttribute('data-value') === value;
      opt.classList.toggle('is-active', on);
      opt.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function setSortDropdownOpen(open) {
    const dd = $('#sortDropdown');
    const trigger = $('#sortTrigger');
    if (!dd || !trigger) return;
    dd.classList.toggle('is-open', !!open);
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function applySortValue(value, opts) {
    opts = opts || {};
    const next = value || 'newest';
    if (!SORT_LABELS[next]) return;
    if (!opts.force && state.sort === next) {
      setSortDropdownOpen(false);
      return;
    }
    state.sort = next;
    try {
      localStorage.setItem('vraxtal_sort', state.sort);
    } catch (e) { /* ignore */ }
    syncSortUi();
    setSortDropdownOpen(false);
    loadFiles().catch(function (err) {
      toast(err.message);
    });
  }

  function bindSortDropdown() {
    const dd = $('#sortDropdown');
    const trigger = $('#sortTrigger');
    const menu = $('#sortMenu');
    if (!dd || !trigger || !menu) return;

    syncSortUi();

    trigger.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      setSortDropdownOpen(!dd.classList.contains('is-open'));
    });

    menu.addEventListener('click', function (e) {
      const opt = e.target && e.target.closest ? e.target.closest('.sort-option') : null;
      if (!opt || !menu.contains(opt)) return;
      e.preventDefault();
      e.stopPropagation();
      applySortValue(opt.getAttribute('data-value') || 'newest');
    });

    document.addEventListener(
      'click',
      function (e) {
        if (!dd.classList.contains('is-open')) return;
        if (dd.contains(e.target)) return;
        setSortDropdownOpen(false);
      },
      true
    );

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && dd.classList.contains('is-open')) {
        setSortDropdownOpen(false);
        try {
          trigger.focus({ preventScroll: true });
        } catch (_) {
          trigger.focus();
        }
      }
    });

    // Close when scrolling the page so the menu doesn't float away on mobile
    window.addEventListener(
      'scroll',
      function () {
        if (dd.classList.contains('is-open')) setSortDropdownOpen(false);
      },
      { passive: true }
    );
  }

  function syncKindUi() {
    const title = $('#workspaceTitle');
    const titles = { all: 'Semua file', photo: 'Foto', video: 'Video', document: 'Dokumen', trash: 'Sampah' };
    const view = state.kind === 'trash' ? 'trash' : state.pinnedOnly ? 'favorites' : state.smartFilter === 'recent' ? 'recent' : 'all';
    const heading = state.query ? 'Hasil pencarian' : view === 'favorites' ? 'Favorit' : view === 'recent' ? 'Terbaru' : titles[state.kind];
    if (title) title.textContent = heading;
    $('#mobilePageTitle').textContent = heading;
    $('#recentFilter').setAttribute('aria-pressed', String(state.smartFilter === 'recent'));
    $('#recentFilter').disabled = state.kind === 'trash';
    $('#breadcrumbTitle').textContent = heading;
    $$('[data-drive-nav="all"],[data-drive-nav="favorites"],[data-drive-nav="recent"],[data-drive-nav="trash"]').forEach(function (btn) {
      const active = btn.dataset.driveNav === view;
      btn.classList.toggle('is-active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    $$('.kind-chip').forEach(function (t) {
      const on = t.getAttribute('data-kind') === state.kind;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    clearKindChipApproach();
    const trashBtn = $('#trashSidebarBtn');
    if (trashBtn) trashBtn.classList.toggle('is-active-tool', state.kind === 'trash');
    resetLibraryTrack();
    // Pill after layout paint (chip widths may settle)
    requestAnimationFrame(function () {
      layoutKindPill(state.kind, state.kind, 0);
    });
  }

  /**
   * Drop previous kind's DOM immediately so Photo→Video (etc.) never flashes
   * the old grid under a slide animation while the API is in flight.
   */
  function prepareKindSurface() {
    const grid = $('#mediaGrid');
    const list = $('#docList');
    const panel = $('.panel');
    $('#recentFiles').hidden = true;
    if (panel) panel.classList.remove('kind-slide-next', 'kind-slide-prev');
    [grid, list].forEach(function (el) {
      if (!el) return;
      el.classList.remove('kind-slide-next', 'kind-slide-prev');
    });
    if (grid) {
      unobserveThumbs(grid);
      grid.classList.remove('hidden');
      grid.setAttribute('role', 'group');
      grid.innerHTML =
        '<div class="library-pending" aria-busy="true" aria-live="polite">' +
        '<span class="library-pending-dot"></span>' +
        '<span class="library-pending-dot"></span>' +
        '<span class="library-pending-dot"></span>' +
        '</div>';
    }
    if (list) {
      list.classList.add('hidden');
      list.innerHTML = '';
    }
    const mark = function (sel) {
      const el = $(sel);
      if (el) el.textContent = 'Memuat koleksi…';
    };
    mark('#metaCount');
    mark('#metaCountTop');
  }

  function playKindSlide(dir) {
    // Animate only the visible library surface (after new content is painted)
    const grid = $('#mediaGrid');
    const list = $('#docList');
    let el = null;
    if (grid && !grid.classList.contains('hidden')) el = grid;
    else if (list && !list.classList.contains('hidden')) el = list;
    else el = grid || list;
    if (!el) return;
    el.classList.remove('kind-slide-next', 'kind-slide-prev');
    void el.offsetWidth;
    el.classList.add(dir > 0 ? 'kind-slide-next' : 'kind-slide-prev');
    clearTimeout(playKindSlide._t);
    playKindSlide._t = setTimeout(function () {
      el.classList.remove('kind-slide-next', 'kind-slide-prev');
    }, 280);
  }

  function shiftKindBySwipe(dir) {
    // dir +1 = swipe left → next kind; dir -1 = swipe right → prev kind
    if (state.kind === 'trash') return Promise.resolve();
    const idx = KIND_SWIPE_ORDER.indexOf(state.kind);
    const cur = idx < 0 ? 0 : idx;
    const next = cur + dir;
    if (next < 0 || next >= KIND_SWIPE_ORDER.length) return Promise.resolve();
    try {
      if (navigator.vibrate) navigator.vibrate(8);
    } catch (e) { /* ignore */ }
    return setKind(KIND_SWIPE_ORDER[next], { force: true, slideDir: dir });
  }

  function setKind(kind, opts) {
    opts = opts || {};
    const next = kind || 'all';
    if (!opts.force && state.kind === next) return Promise.resolve();
    const prev = state.kind;
    const prefetched = next === 'trash' || prev === next ? null : prefetchedKind(next);
    state.kind = next;
    state.selected = {};
    if (next === 'trash') {
      state.tagFilter = '';
      state.query = '';
      state.pinnedOnly = false;
      state.smartFilter = '';
      syncSearchUi();
      syncSmartUi();
    }
    syncKindUi();
    updateBulkBar();
    if (opts.closeSidebar && !isDesktopSidebar()) closeSidebar();

    // Chip tap: infer slide direction when moving along All→Photo→Video→Docs
    let slideDir = opts.slideDir || 0;
    if (!slideDir && prev !== next && prev !== 'trash' && next !== 'trash') {
      const a = KIND_SWIPE_ORDER.indexOf(prev);
      const b = KIND_SWIPE_ORDER.indexOf(next);
      if (a >= 0 && b >= 0 && a !== b) slideDir = b > a ? 1 : -1;
    }

    if (prefetched) {
      // Adopt the already-painted first page synchronously. This keeps the pane
      // that followed the finger visible instead of replacing it with LOADING….
      state.loadGen += 1;
      if (state.listAbort) {
        try { state.listAbort.abort(); } catch (e) { /* ignore */ }
      }
      state.listAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
      state.loadMoreBlockedUntil = 0;
      state.items = prefetched.items.slice();
      state.total = prefetched.total;
      state.offset = state.items.length;
      state.hasMore = state.offset < state.total && state.items.length > 0;
      updateMeta();
      render();
      resetLibraryTrack();
      queueLibraryPeeks();
      return Promise.resolve();
    }

    // Clear old kind immediately (prevents previous-page glitch)
    prepareKindSurface();
    try {
      window.scrollTo(0, 0);
    } catch (e) { /* ignore */ }

    return loadFiles()
      .then(function () {
        if (slideDir) playKindSlide(slideDir);
      })
      .catch(function (e) {
        if (isAbortErr(e)) return;
        toast(e.message);
        renderLoadError(e);
      });
  }

  function loadVaultStats() {
    if (auxRequests.status) return auxRequests.status;
    const request = api('/api/status', { timeout: 12000 })
      .then(function (data) {
        $('#driveStatusConnection').textContent = 'Online';
        $('#driveDot').classList.add('is-online');
        $('#driveStatusEncryption').textContent = data.encryptionAtRest ? 'Aktif' : 'Tidak terdeteksi';
        $('#driveStatusMfa').textContent = data.totpEnabled ? 'Aktif' : 'Belum aktif';
        $('#driveStatusBackup').textContent = data.lastBackupAt ? formatDate(data.lastBackupAt) : 'Tidak tercatat';
        state.counts = data.counts || state.counts;
        const c = state.counts;
        const set = function (id, n) {
          const el = $(id);
          if (!el) return;
          el.textContent = n != null ? String(n) : '-';
          // Audit UI: angka nol di grid statistik ~40% opacity
          const cell = el.closest('.stat-cell');
          if (cell) {
            if (n != null && Number(n) === 0) cell.classList.add('is-zero');
            else cell.classList.remove('is-zero');
          }
        };
        set('#statPhotos', c.photos);
        set('#statVideos', c.videos);
        set('#statDocs', c.documents);
        set('#statTrash', c.trash);
        const badge = $('#trashBadge');
        if (badge) {
          if (c.trash > 0) {
            badge.hidden = false;
            badge.textContent = c.trash > 99 ? '99+' : String(c.trash);
          } else {
            badge.hidden = true;
          }
        }
      })
      .catch(function () {
        $('#driveStatusConnection').textContent = 'Status belum tersedia';
        $('#driveDot').classList.remove('is-online');
        for (const id of ['#driveStatusEncryption', '#driveStatusMfa', '#driveStatusBackup']) $(id).textContent = '—';
      })
      .finally(function () {
        if (auxRequests.status === request) auxRequests.status = null;
      });
    auxRequests.status = request;
    return request;
  }


  function setLayoutPreference(grid) {
    document.body.dataset.libraryLayout = grid ? 'grid' : 'list';
    $$('[data-layout]').forEach(function (btn) {
      btn.setAttribute('aria-pressed', String(btn.dataset.layout === document.body.dataset.libraryLayout));
    });
  }

  function bindLibraryLayout() {
    const key = 'vraxtal_library_layout';
    setLayoutPreference(storageGet('localStorage', key, 'list') === 'grid');
    $$('[data-layout]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const view = btn.dataset.layout;
        if (view === document.body.dataset.libraryLayout) return;
        setLayoutPreference(view === 'grid');
        storageSet('localStorage', key, view);
        if (state.items.length) {
          render();
          queueLibraryPeeks();
        }
      });
    });
  }

  function renderInspector(item) {
    const content = $('#inspectorBody');
    const keys = item.deletedAt ? [['Dihapus', formatDate(item.deletedAt)]] : [['Diunggah', formatDate(item.createdAt)]];
    keys.unshift(['Ukuran', formatSize(item.size)]);
    content.innerHTML = fileIcon(item) + '<h3>' + escapeHtml(item.name) + '</h3>' +
      (item.encrypted === false ? '' : '<span class="inspector-badge">' + icon('lock') + ' Terenkripsi AES-256</span>') +
      '<dl>' + keys.map(function ([key, value]) {
        return '<div><dt>' + key + '</dt><dd>' + escapeHtml(value) + '</dd></div>';
      }).join('') + '</dl>' + tagsHtml(item.tags) +
      (item.notes ? '<p class="inspector-notes">' + escapeHtml(item.notes) + '</p>' : '') +
      '<div class="inspector-buttons"><button type="button" id="inspectorPreview" class="btn-secondary">Pratinjau</button>' +
      '<button type="button" id="inspectorActions" class="btn-secondary">Aksi file</button></div>';
  }

  function showInspector(item, opener) {
    if (!item) return;
    const info = $('#fileInspector');
    state.inspectorId = item.id;
    info._opener = opener || document.activeElement;
    renderInspector(item);
    info.hidden = false;
    $('#inspectorClose').focus({ preventScroll: true });
  }

  function closeInspector() {
    const info = $('#fileInspector');
    if (info.hidden) return;
    info.hidden = true;
    $('#inspectorBody').replaceChildren();
    state.inspectorId = null;
    const opener = info._opener;
    info._opener = null;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    else $('#workspaceTitle').focus({ preventScroll: true });
  }

  function selectRange(id, range) {
    const anchor = state.selectionAnchor;
    const first = state.items.findIndex(item => item.id === anchor);
    const last = state.items.findIndex(item => item.id === id);
    if (range && first >= 0 && last >= 0) {
      ensureSelectMode();
      state.items.slice(Math.min(first,last), Math.max(first,last) + 1)
        .forEach(item => { state.selected[item.id] = true; });
      render();
    } else {
      toggleSelect(id);
      state.selectionAnchor = id;
    }
  }


  function bindBulkTags() {
    const dialog = $('#bulkTagDialog');
    const form = $('#bulkTagForm');
    const input = $('#bulkTagInput');
    $('#bulkTags').addEventListener('click', function () {
      if (!selectedIds().length || state.kind === 'trash') return;
      input.value = '';
      dialog.showModal();
      input.focus();
    });
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      const tags = parseTagsInput(input.value);
      if (!tags.length || state.kind === 'trash') return;
      const ids = selectedIds();
      dialog.close();
      input.value = '';
      const next = ids.map(itemById).filter(Boolean).map(function (item) {
        const before = item.tags || [];
        const merged = Array.from(new Set(before.concat(tags))).slice(0, 20);
        return { item, before, merged };
      });
      await ensureCsrf().catch(function (error) { toast(error.message); });
      if (!state.csrfToken || state.locking) return;
      next.forEach(edit => { edit.item.tags = edit.merged; });
      render();
      let failures = 0;
      for (const edit of next) {
        try {
          const data = await api('/api/files/' + edit.item.id + '/tags', { method: 'PATCH', body: { tags: edit.merged } });
          edit.item.tags = data.tags || edit.merged;
        } catch {
          edit.item.tags = edit.before;
          failures += 1;
        }
        if (state.locking) return;
      }
      render();
      loadTagCloud(true);
      toast(failures ? failures + ' file gagal diberi tag' : 'Tag file diperbarui', failures ? '' : 'success');
    });
  }

  // The server accepts up to 100 IDs per bulk request.
  async function applyBulk(path, ids, reauth = false) {
    const request = reauth ? apiWithReauth : api;
    let count = 0;
    for (let offset = 0; offset < ids.length; offset += 100) {
      try {
        const data = await request(path, { method: 'POST', body: { ids: ids.slice(offset, offset + 100) } });
        count += Number(data.count || 0);
      } catch (error) {
        if (count && !state.locking) {
          await loadFiles().catch(() => {});
          error.message = count + ' file diproses. ' + error.message;
        }
        throw error;
      }
    }
    return { count };
  }

  function bindWorkspaceControls(panel) {
    const mobileSearch = $('#mobileSearch');
    function showMobileSearch() {
      const header = $('.topbar');
      const open = header.classList.toggle('search-open');
      mobileSearch.setAttribute('aria-expanded', String(open));
      if (open) $('#searchInput').focus();
    }
    mobileSearch.addEventListener('click', showMobileSearch);
    $('#inspectorClose').addEventListener('click', closeInspector);
    $('#fileInspector').addEventListener('click', function (event) {
      const item = itemById(state.inspectorId);
      if (!item) return;
      if (event.target.closest('#inspectorPreview')) {
        if (state.selectMode) setSelectMode(false);
        openViewer(item, event.target);
      } else if (event.target.closest('#inspectorActions')) openActionSheet(item);
    });

    const density = $('#densityMode');
    const densityKey = 'vraxtal_density';
    density.value = storageGet('localStorage', densityKey, 'comfortable') === 'compact' ? 'compact' : 'comfortable';
    document.body.dataset.density = density.value;
    density.addEventListener('change', function () {
      document.body.dataset.density = density.value;
      storageSet('localStorage', densityKey, density.value);
    });
    $('#showSessions').addEventListener('click', function () {
      const result = $('#sessionsList');
      const row = document.createElement('li');
      result.replaceChildren(row);
      result.hidden = false;
      row.textContent = 'Memuat sesi…';
      api('/api/sessions').then(function (data) {
        row.textContent = Number(data.activeCount || 0) + ' sesi aktif, termasuk perangkat ini.';
      }).catch(function () { row.textContent = 'Gagal memuat sesi.'; });
    });
    $$('[data-column-sort]').forEach(function (btn) {
      const direction = { name: 'name_desc', largest: 'smallest', newest: 'oldest' };
      btn.addEventListener('click', () => {
        if (state.kind !== 'trash') {
          const sort = btn.dataset.columnSort;
          applySortValue(state.sort === sort ? direction[sort] : sort);
        }
      });
    });

    const visibleRows = () => $$('#libraryPaneMain :is(.doc-card,.media-card) [data-action="open"]')
      .filter(button => button.getClientRects().length > 0);
    panel.addEventListener('contextmenu', function (event) {
      const card = event.target.closest('.doc-card,.media-card');
      if (!card) return;
      event.preventDefault();
      if (!window.matchMedia('(pointer: fine)').matches) return;
      const item = itemById(card.dataset.id);
      if (item) openActionSheet(item, { x: event.clientX, y: event.clientY, opener: $('[data-action="open"]', card) });
    });
    document.addEventListener('keydown', function (event) {
      const overlay = $$('.modal-backdrop.is-open').at(-1) || $('.lightbox.is-open') ||
        (state.inspectorId && matchMedia('(width < 768px)').matches ? $('#fileInspector') : null);
      if (event.key === 'Tab' && !document.querySelector('dialog[open]')) trapFocus(event, overlay);
      if (event.defaultPrevented || overlay || document.querySelector('dialog[open]') || isEditableTarget(event.target)) return;
      if (event.key === '/') {
        event.preventDefault();
        if (mobileSearch.getClientRects().length && !$('.topbar').classList.contains('search-open')) showMobileSearch();
        else $('#searchInput').focus();
      } else if (event.key === '?') {
        event.preventDefault();
        $('#shortcutsDialog').showModal();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a' && state.items.length) {
        event.preventDefault();
        ensureSelectMode();
        state.items.forEach(item => { state.selected[item.id] = true; });
        render();
      } else if (event.key === 'Delete') {
        const selected = selectedIds();
        const focused = event.target.closest('.doc-card,.media-card')?.dataset.id;
        if (selected.length > 1) $(state.kind === 'trash' ? '#bulkPurge' : '#bulkTrash').click();
        else if (selected[0] || focused) deleteFile(selected[0] || focused);
        else return;
        event.preventDefault();
      } else if (event.key === 'F2') {
        const id = event.target.closest('.doc-card,.media-card')?.dataset.id || selectedIds()[0];
        if (!id || state.kind === 'trash') return;
        event.preventDefault();
        renameFile(id);
      } else if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(event.key) && panel.contains(event.target)) {
        const rows = visibleRows();
        const current = event.target.closest('.doc-card,.media-card');
        const index = rows.findIndex(button => button.dataset.id === current?.dataset.id);
        if (index < 0) return;
        const grid = document.body.dataset.libraryLayout === 'grid';
        const columns = grid ? getComputedStyle($('#mediaGrid')).gridTemplateColumns.split(' ').length : 1;
        const delta = { ArrowUp: -columns, ArrowDown: columns, ArrowLeft: -1, ArrowRight: 1 }[event.key];
        event.preventDefault();
        rows[Math.max(0, Math.min(rows.length - 1, index + delta))]?.focus();
      }
    });
  }

  function copyPlainText(value, root = document.body) {
    const text = String(value || '');
    if (!text) return Promise.reject(new Error('Tidak ada teks untuk disalin'));
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      const field = document.createElement('textarea');
      field.value = text;
      field.setAttribute('readonly', '');
      field.style.position = 'fixed';
      field.style.opacity = '0';
      root.appendChild(field);
      field.select();
      try {
        if (!document.execCommand('copy')) throw new Error('Copy ditolak browser');
        resolve();
      } catch (err) {
        reject(err);
      } finally {
        field.remove();
      }
    });
  }

  function clearPrivateUi() {
    if (state.uploading) cancelUploadBatch();
    state.uploadQueue.length = 0;
    uploadResume.clear();
    state.loadGen += 1;
    if (state.listAbort) state.listAbort.abort();
    invalidateKindPaneCache();
    dismissViewer();
    closeInspector();
    closeActionSheet();
    $('#idleWarning').close();
    $('#fileInput').value = '';
    $('#toastText').textContent = '';
    $('#toastUndo').hidden = true;
    $('#toastUndo').onclick = null;
    unobserveThumbs($('#mediaGrid'));
    for (const selector of ['#mediaGrid','#docList','#tagFilterBar','#tagsCatalog','#recentFileList','#uploadFiles','#inspectorBody']) $(selector).replaceChildren();
    $('#uploadProgress').hidden = true;
    state.items = [];
    state.allTags = [];
  }

  function lockCurrentVaultSession() {
    if (state.locking) return;
    state.locking = true;
    clearPrivateUi();
    return (state.csrfToken ? Promise.resolve() : ensureCsrf()).then(function () {
      return api('/api/logout', { method: 'POST', timeout: 8000 });
    })
      .catch(function () {})
      .then(function () {
        window.location.replace(loginUrl);
      });
  }

  // -- Events ------------------------------------------------

  function onReady() {
    dismissViewer();
    window.addEventListener('popstate', syncViewerHistory);
    installMediaDownloadGuards();
    bindLibraryLayout();
    bindWorkspaceControls($('.panel'));
    bindUploadDrop();
    bindBulkTags();
    $('#lockVault').addEventListener('click', lockCurrentVaultSession);
    $('#librarySelectToggle').addEventListener('click', function () {
      setSelectMode(!state.selectMode);
    });

    const driveStatus = $('#driveStatus');
    const searchPalette = $('#searchPalette');
    const paletteQuery = $('#paletteQuery');
    const settings = $('#settingsDialog');
    const tagsDialog = $('#tagsDialog');
    settings.addEventListener('click', function (event) {
      if (event.target.closest('[data-menu],[data-drive-nav="status"],#refreshLibBtn,#scrollTopBtn,#emptyTrashSidebarBtn,#logoutAllBtn')) settings.close();
    }, true);
    $('#tagsCatalog').addEventListener('click', function (event) {
      const button = event.target.closest('[data-tag]');
      if (!button) return;
      event.stopPropagation();
      tagsDialog.close();
      if (state.kind === 'trash') state.kind = 'all';
      syncKindUi();
      setTagFilter(button.dataset.tag);
    });

    function showDriveView(action) {
      if (action === 'upload') {
        pickFiles();
      } else if (action === 'status') {
        if (!isDesktopSidebar()) closeSidebar();
        driveStatus.showModal();
        loadVaultStats();
        loadStorage();
      } else if (action === 'account') {
        if (!isDesktopSidebar()) closeSidebar();
        settings.showModal();
      } else if (action === 'tags') {
        if (!isDesktopSidebar()) closeSidebar();
        tagsDialog.showModal();
        loadTagCloud(true).then(renderTagFilter);
      } else if (action === 'trash') {
        setKind('trash', { force: true, closeSidebar: true });
      } else {
        const favorites = action === 'favorites';
        const smart = action === 'recent' ? 'recent' : '';
        const wasFiltered = state.query || state.tagFilter || state.smartFilter !== smart || state.pinnedOnly !== favorites;
        state.query = '';
        state.tagFilter = '';
        state.smartFilter = smart;
        if (smart) { state.sort = 'newest'; syncSortUi(); }
        state.pinnedOnly = favorites;
        if (state.selectMode) setSelectMode(false);
        syncSearchUi();
        syncSmartUi();
        renderTagFilter();
        setKind('all', { force: Boolean(wasFiltered), closeSidebar: true });
        if (!isDesktopSidebar()) closeSidebar();
        window.scrollTo(0, 0);
      }
    }

    $$('[data-drive-nav]').forEach(function (btn) {
      btn.addEventListener('click', function () { showDriveView(btn.dataset.driveNav); });
    });
    $$('[data-status-action]', driveStatus).forEach(function (btn) {
      btn.addEventListener('click', function () {
        driveStatus.close();
        if (btn.dataset.statusAction === '2fa') openTotpModal();
        else openAuditModal();
      });
    });

    $('#recentFilter').addEventListener('click', () => setSmartFilter('recent'));

    function openSearchPalette() {
      if (document.querySelector('dialog[open], .modal-backdrop.is-open, .lightbox.is-open')) return;
      paletteQuery.value = $('#searchInput').value;
      searchPalette.showModal();
      paletteQuery.select();
    }

    $('#searchPaletteTrigger').addEventListener('click', openSearchPalette);
    $('#paletteForm').addEventListener('submit', function (event) {
      event.preventDefault();
      searchPalette.close();
      searchFiles(paletteQuery.value);
    });
    $$('[data-palette-action]', searchPalette).forEach(function (btn) {
      btn.addEventListener('click', function () {
        searchPalette.close();
        showDriveView(btn.dataset.paletteAction);
      });
    });
    document.addEventListener('keydown', function (event) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        openSearchPalette();
      }
    });

    // Mark installed PWA (CSS only — no extra scroll listeners / no reload)
    try {
      if (
        (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
        (window.navigator && window.navigator.standalone === true)
      ) {
        document.documentElement.classList.add('is-standalone');
      }
    } catch (e) { /* ignore */ }

    // Portrait lock: native API (PWA) + CSS force so layout never becomes landscape
    (function lockPortraitMode() {
      var lockPromise = null;
      function isPhoneLike() {
        // A resized desktop tab keeps its input capabilities.
        return typeof window.matchMedia === 'function' &&
          window.matchMedia('(pointer: coarse)').matches &&
          !window.matchMedia('(any-pointer: fine)').matches;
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
        } catch (e) { /* ignore */ }
        return Promise.resolve(false);
      }
      function clearCssLock() {
        document.documentElement.classList.remove('portrait-css-lock');
        document.body.classList.remove('portrait-css-lock-body');
        document.body.style.removeProperty('--portrait-w');
        document.body.style.removeProperty('--portrait-h');
      }
      function applyCssLock() {
        if (!isPhoneLike() || !isLandscape()) {
          clearCssLock();
          return;
        }
        var shortSide = window.innerHeight;
        var longSide = window.innerWidth;
        document.documentElement.classList.add('portrait-css-lock');
        document.body.classList.add('portrait-css-lock-body');
        document.body.style.setProperty('--portrait-w', shortSide + 'px');
        document.body.style.setProperty('--portrait-h', longSide + 'px');
      }
      function sync() {
        tryNativeLock().then(function (locked) {
          if (isPhoneLike() && isLandscape()) applyCssLock();
          else clearCssLock();
          var gate = document.getElementById('portraitLockGate');
          if (gate) {
            gate.hidden = true;
            gate.setAttribute('aria-hidden', 'true');
          }
          document.documentElement.classList.remove('is-landscape-blocked');
          if (locked) {
            setTimeout(function () {
              if (!isLandscape()) clearCssLock();
            }, 200);
          }
        });
      }
      sync();
      window.addEventListener('orientationchange', function () {
        setTimeout(sync, 50);
        setTimeout(sync, 250);
        setTimeout(sync, 600);
      });
      window.addEventListener(
        'resize',
        function () {
          setTimeout(sync, 50);
        },
        { passive: true }
      );
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') sync();
      });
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

    // PWA shell (network-first SW — keep light)
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .then(function (reg) {
          if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        })
        .catch(function () {});
    }

    // Type filter chips (toolbar)
    $$('.kind-chip').forEach(function (tab) {
      tab.addEventListener('click', function () {
        setKind(tab.getAttribute('data-kind') || 'all', { force: true });
      });
    });
    syncKindUi();

    // Mobile: show media card filename only while that card is touched
    (function bindMediaCardTouchInfo() {
      let openCard = null;
      let hideTimer = null;
      function isFinePointer() {
        try {
          return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
        } catch (e) {
          return false;
        }
      }
      function clearOpen() {
        if (openCard) {
          openCard.classList.remove('is-info-open');
          openCard = null;
        }
      }
      document.addEventListener(
        'touchstart',
        function (e) {
          if (isFinePointer()) return;
          if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
          }
          const card = e.target.closest && e.target.closest('.media-card');
          if (openCard && openCard !== card) clearOpen();
          if (!card) {
            clearOpen();
            return;
          }
          // Don't fight the actions button hit target styling
          if (e.target.closest && e.target.closest('.card-actions-btn')) return;
          card.classList.add('is-info-open');
          openCard = card;
        },
        { passive: true }
      );
      function scheduleHide() {
        if (!openCard) return;
        if (hideTimer) clearTimeout(hideTimer);
        // Brief linger so name is readable after finger lifts
        hideTimer = setTimeout(function () {
          clearOpen();
          hideTimer = null;
        }, 900);
      }
      document.addEventListener('touchend', scheduleHide, { passive: true });
      document.addEventListener('touchcancel', function () {
        if (hideTimer) clearTimeout(hideTimer);
        hideTimer = null;
        clearOpen();
      }, { passive: true });
    })();

    // Search
    (function bindSearch() {
      const input = $('#searchInput');
      const clear = $('#searchClear');
      if (!input) return;
      let debounceTimer = null;
      const run = function () {
        searchFiles(input.value);
      };
      input.addEventListener('input', function () {
        if (clear) clear.hidden = !String(input.value || '').trim();
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(run, 200);
      });
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          clearTimeout(debounceTimer);
          run();
        } else if (e.key === 'Escape' && input.value) {
          e.preventDefault();
          input.value = '';
          if (clear) clear.hidden = true;
          clearTimeout(debounceTimer);
          run();
        }
      });
      if (clear) {
        clear.addEventListener('click', function () {
          input.value = '';
          clear.hidden = true;
          clearTimeout(debounceTimer);
          searchFiles('');
          input.focus();
        });
      }
      syncSearchUi();
    })();

    // Upload pause / cancel
    const uploadPause = $('#uploadPause');
    if (uploadPause) {
      uploadPause.addEventListener('click', function () {
        if (!state.uploading) return;
        setUploadPaused(!state.uploadPaused);
      });
    }
    const uploadCancel = $('#uploadCancel');
    if (uploadCancel) {
      uploadCancel.addEventListener('click', function () {
        if (!state.uploading) return;
        cancelUploadBatch();
        toast('Upload cancelled');
      });
    }

    // Sidebar open/close (mobile drawer + desktop collapsible)
    // Option A: hamburger icon (always works)
    const sidebarToggle = $('#sidebarToggle');
    if (sidebarToggle) {
      sidebarToggle.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        toggleSidebar();
      });
    }
    const sidebarClose = $('#sidebarClose');
    if (sidebarClose) {
      sidebarClose.addEventListener('click', function (e) {
        e.preventDefault();
        closeSidebar();
      });
    }
    const sidebarBackdrop = $('#sidebarBackdrop');
    if (sidebarBackdrop) {
      sidebarBackdrop.addEventListener('click', function () {
        closeSidebar();
      });
    }

    // Option B: mobile drawer — finger-follow open/close (Grok-style)
    (function bindSidebarSwipe() {
      let startX = 0;
      let startY = 0;
      let lastX = 0;
      let lastT = 0;
      let tracking = false;
      let locked = false; // true once horizontal intent confirmed
      let axis = null; // null | 'h' | 'v'
      let mode = null; // 'open' | 'close'
      let baseProgress = 0; // 0 closed → 1 open
      let curProgress = 0;
      let velocity = 0; // px/ms

      function anyModalOpen() {
        return [
          '#lightbox',
          '#passwordModal',
          '#confirmModal',
          '#totpModal',
          '#reauthModal',
          '#actionModal',
          '#auditModal',
          '#dupModal',
        ].some(function (sel) {
          const el = $(sel);
          return (
            el &&
            (el.classList.contains('is-open') ||
              (sel === '#lightbox' && el.getAttribute('aria-hidden') === 'false'))
          );
        });
      }

      function swipeBlocked(target) {
        if (!target) return true;
        if (isEditableTarget(target)) return true;
        if (typeof target.closest !== 'function') return false;
        return !!(
          target.closest('#lightbox') ||
          target.closest('.modal-backdrop') ||
          target.closest('.pwa-install') ||
          target.closest('video, iframe')
        );
      }

      function applyProgress(p) {
        p = clampNum(p, 0, 1);
        curProgress = p;
        const sb = $('#sidebar');
        const bd = $('#sidebarBackdrop');
        if (!sb) return;
        const w = sidebarPixelWidth();
        const x = (p - 1) * w;
        sb.classList.add('is-dragging');
        sb.style.transform = 'translate3d(' + x + 'px,0,0)';
        if (bd) {
          bd.classList.add('is-dragging');
          bd.removeAttribute('hidden');
          bd.setAttribute('aria-hidden', p < 0.02 ? 'true' : 'false');
          bd.style.visibility = 'visible';
          // Match CSS backdrop max opacity ~0.5
          bd.style.opacity = String(p * 0.5);
          bd.style.pointerEvents = p > 0.05 ? 'auto' : 'none';
        }
        document.body.classList.toggle('is-h-dragging', locked);
      }

      function clearDragStyles() {
        const sb = $('#sidebar');
        const bd = $('#sidebarBackdrop');
        if (sb) {
          sb.classList.remove('is-dragging');
          sb.style.transform = '';
        }
        if (bd) {
          bd.classList.remove('is-dragging');
          bd.style.opacity = '';
          bd.style.visibility = '';
          bd.style.pointerEvents = '';
        }
        document.body.classList.remove('is-h-dragging');
      }

      function finish(open) {
        clearDragStyles();
        if (open) openSidebar();
        else closeSidebar();
      }

      function resetTrack() {
        tracking = false;
        locked = false;
        axis = null;
        mode = null;
        velocity = 0;
      }

      document.addEventListener(
        'touchstart',
        function (e) {
          if (isDesktopSidebar()) return;
          if (!e.touches || e.touches.length !== 1) return;
          if (anyModalOpen()) return;
          if (swipeBlocked(e.target)) return;
          const sb = $('#sidebar');
          if (!sb) return;

          const x = e.touches[0].clientX;
          const y = e.touches[0].clientY;
          const open = sb.classList.contains('is-open');

          if (!open) {
            if (!isInSidebarOpenZoneX(x)) return;
            mode = 'open';
            baseProgress = 0;
          } else {
            // Close: start on drawer, backdrop, or anywhere (user often swipes content left)
            mode = 'close';
            baseProgress = 1;
          }

          tracking = true;
          locked = false;
          axis = null;
          startX = lastX = x;
          startY = y;
          lastT = Date.now();
          velocity = 0;
          curProgress = baseProgress;
        },
        { passive: true }
      );

      document.addEventListener(
        'touchmove',
        function (e) {
          if (!tracking || isDesktopSidebar()) return;
          if (!e.touches || e.touches.length !== 1) return;
          const x = e.touches[0].clientX;
          const y = e.touches[0].clientY;
          const dx = x - startX;
          const dy = y - startY;
          const absX = Math.abs(dx);
          const absY = Math.abs(dy);

          if (!axis) {
            if (absX < 8 && absY < 8) return;
            // Decide axis once — vertical → abandon (let page scroll)
            if (absY > absX * 1.05) {
              axis = 'v';
              tracking = false;
              return;
            }
            if (absX > absY * 1.05) {
              axis = 'h';
              locked = true;
              // Reduced motion: no live follow; still commit on end
              if (!prefersReducedMotion()) applyProgress(baseProgress);
            } else {
              return;
            }
          }
          if (axis !== 'h') return;

          // Steal gesture from browser once horizontal
          if (e.cancelable) e.preventDefault();

          const now = Date.now();
          const dt = Math.max(1, now - lastT);
          velocity = (x - lastX) / dt;
          lastX = x;
          lastT = now;

          if (prefersReducedMotion()) return;

          const w = sidebarPixelWidth();
          let p = baseProgress + dx / w;
          p = clampNum(p, 0, 1);
          applyProgress(p);
        },
        { passive: false }
      );

      function onEnd(e) {
        if (!tracking && !locked) {
          resetTrack();
          return;
        }
        const wasLocked = locked;
        const t = e && e.changedTouches && e.changedTouches[0];
        const dx = t ? t.clientX - startX : 0;
        const absX = Math.abs(dx);
        const w = sidebarPixelWidth();
        const flick = Math.abs(velocity) > 0.45; // px/ms ≈ 450px/s

        tracking = false;

        if (!wasLocked || axis !== 'h') {
          clearDragStyles();
          // Keep open/closed as before if we never committed horizontal
          const sb = $('#sidebar');
          if (sb && sb.classList.contains('is-open')) {
            /* already open via class */
          }
          resetTrack();
          return;
        }

        let open;
        if (flick) {
          // velocity > 0 = finger right → open; < 0 → close
          open = velocity > 0;
        } else if (absX < 12) {
          // tiny movement → snap back to start
          open = baseProgress >= 0.5;
        } else {
          // progress threshold (~35% of drawer width)
          open = curProgress >= 0.35 || (mode === 'open' && dx > w * 0.28);
          if (mode === 'close' && dx > -w * 0.28 && curProgress > 0.65) open = true;
          if (mode === 'close' && dx < -w * 0.28) open = false;
        }

        finish(!!open);
        resetTrack();
      }

      document.addEventListener('touchend', onEnd, { passive: true });
      document.addEventListener(
        'touchcancel',
        function () {
          if (!tracking && !locked) {
            resetTrack();
            return;
          }
          // Cancel → snap back to start state
          finish(baseProgress >= 0.5);
          resetTrack();
        },
        { passive: true }
      );
    })();
    let resizeTimer;
    window.addEventListener(
      'resize',
      function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () {
          applySidebarForViewport();
        }, 120);
      },
      { passive: true }
    );
    applySidebarForViewport();

    // Swipe left/right on library → All ↔ Photo ↔ Video ↔ Docs
    // Finger-follow: 3-pane track (real prefetched neighbors) + sliding kind pill
    (function bindKindSwipe() {
      let startX = 0;
      let startY = 0;
      let lastX = 0;
      let lastT = 0;
      let tracking = false;
      let locked = false;
      let axis = null;
      let inSidebarOpenZone = false;
      let dragDx = 0;
      let velocity = 0;
      let lastAt = 0;
      const COOLDOWN_MS = 320;

      function blocked(target) {
        if (!target) return true;
        if (isEditableTarget(target)) return true;
        if (typeof target.closest !== 'function') return false;
        return !!(
          target.closest('#lightbox') ||
          target.closest('.modal-backdrop') ||
          target.closest('#sidebar') ||
          target.closest('#sidebarBackdrop') ||
          target.closest('.kind-filter') ||
          target.closest('.sort-dropdown') ||
          target.closest('#searchRow') ||
          target.closest('.recent-file-list') ||
          target.closest('#bulkBar') ||
          target.closest('#uploadProgress') ||
          target.closest('video, iframe, textarea, select')
        );
      }

      function anyOverlayOpen() {
        const sb = $('#sidebar');
        if (sb && sb.classList.contains('is-open')) return true;
        return [
          '#lightbox',
          '#passwordModal',
          '#confirmModal',
          '#totpModal',
          '#reauthModal',
          '#actionModal',
          '#auditModal',
          '#dupModal',
        ].some(function (sel) {
          const el = $(sel);
          return (
            el &&
            (el.classList.contains('is-open') ||
              (sel === '#lightbox' && el.getAttribute('aria-hidden') === 'false'))
          );
        });
      }

      function kindCanGo(dir) {
        if (state.kind === 'trash') return false;
        const idx = KIND_SWIPE_ORDER.indexOf(state.kind);
        const cur = idx < 0 ? 0 : idx;
        const next = cur + dir;
        return next >= 0 && next < KIND_SWIPE_ORDER.length;
      }

      function neighborKind(dir) {
        const idx = KIND_SWIPE_ORDER.indexOf(state.kind);
        const cur = idx < 0 ? 0 : idx;
        const n = cur + dir;
        if (n < 0 || n >= KIND_SWIPE_ORDER.length) return null;
        return KIND_SWIPE_ORDER[n];
      }

      function applyDrag(dx) {
        let use = dx;
        // Rubber-band at ends
        if (dx > 0 && !kindCanGo(-1)) use = dx * 0.22;
        if (dx < 0 && !kindCanGo(1)) use = dx * 0.22;
        dragDx = use;

        const w = librarySwipeDistance();
        // Progress 0..1 maps content drag → pill travel (1:1 with finger)
        const progress = clampNum(Math.abs(use) / Math.max(1, w), 0, 1);
        // finger left (use<0) → next (+1); finger right → prev (-1)
        const dir = use < -2 ? 1 : use > 2 ? -1 : 0;
        const toward = dir ? neighborKind(dir) : null;

        // 1) Content track follows finger
        if (!prefersReducedMotion()) {
          setLibraryTrackX(use, 'drag');
        }
        // 2) The prefetched pane beside main is revealed by this same transform.
        document.body.classList.add('is-h-dragging');

        // 3) Tab pill follows the SAME progress as content (yellow circle was stuck before)
        const bar = $('#kindFilter');
        if (bar) bar.classList.add('is-pill-dragging');
        if (toward) {
          layoutKindPill(state.kind, toward, progress, { instant: true });
          setKindChipApproach(toward, progress);
        } else {
          layoutKindPill(state.kind, state.kind, 0, { instant: true });
          setKindChipApproach(null, 0);
        }
      }

      function clearDrag(opts) {
        opts = opts || {};
        document.body.classList.remove('is-h-dragging');
        clearKindChipApproach();
        if (opts.snapBack && !prefersReducedMotion()) {
          resetLibraryTrack({ animate: true });
          layoutKindPill(state.kind, state.kind, 0);
        } else {
          resetLibraryTrack();
          layoutKindPill(state.kind, state.kind, 0, { instant: true });
        }
      }

      function commitDir(dir) {
        const w = librarySwipeDistance();
        // Slide until the real adjacent pane occupies the viewport.
        const outPx = dir > 0 ? -w : w;
        const toward = neighborKind(dir);
        document.body.classList.remove('is-h-dragging');

        if (!prefersReducedMotion()) {
          const track = $('#librarySwipeTrack');
          if (track) {
            track.classList.remove('is-finger-drag');
            track.classList.add('is-finger-snap');
            track.style.transition = '';
            setLibraryTrackX(outPx, 'snap');
          }
          if (toward) {
            const bar = $('#kindFilter');
            if (bar) {
              bar.classList.add('is-pill-dragging');
              layoutKindPill(state.kind, toward, 1, { instant: true });
              // then ease pill into final rest after class sync
              bar.classList.remove('is-pill-dragging');
            }
          }
        }

        clearTimeout(commitDir._t);
        commitDir._t = setTimeout(
          function () {
            clearKindChipApproach();
            // Adopt prefetched data before returning the track to rest, so the
            // same visible page remains on screen throughout the DOM swap.
            shiftKindBySwipe(dir).then(function () {
              resetLibraryTrack();
            });
          },
          prefersReducedMotion() ? 0 : 230
        );
      }

      function reset() {
        tracking = false;
        locked = false;
        axis = null;
        inSidebarOpenZone = false;
        dragDx = 0;
        velocity = 0;
      }

      const shell = $('.vault-shell') || $('.panel') || document.body;

      shell.addEventListener(
        'touchstart',
        function (e) {
          if (!e.touches || e.touches.length !== 1) return;
          if (anyOverlayOpen()) return;
          if (blocked(e.target)) return;
          if (state.kind === 'trash') return;
          const x = e.touches[0].clientX;
          tracking = true;
          locked = false;
          axis = null;
          inSidebarOpenZone = isInSidebarOpenZoneX(x);
          startX = lastX = x;
          startY = e.touches[0].clientY;
          lastT = Date.now();
          dragDx = 0;
          velocity = 0;
        },
        { passive: true }
      );

      shell.addEventListener(
        'touchmove',
        function (e) {
          if (!tracking) return;
          if (!e.touches || e.touches.length !== 1) return;
          if (anyOverlayOpen()) {
            clearDrag();
            reset();
            return;
          }
          const x = e.touches[0].clientX;
          const y = e.touches[0].clientY;
          const dx = x - startX;
          const dy = y - startY;
          const absX = Math.abs(dx);
          const absY = Math.abs(dy);

          if (!axis) {
            if (absX < 10 && absY < 10) return;
            if (absY > absX * 1.1) {
              axis = 'v';
              tracking = false;
              return;
            }
            if (absX > absY * 1.15) {
              if (dx > 0 && inSidebarOpenZone) {
                axis = 'v';
                tracking = false;
                return;
              }
              axis = 'h';
              locked = true;
              updateLibraryPeeks();
            } else {
              return;
            }
          }
          if (axis !== 'h') return;
          if (e.cancelable) e.preventDefault();

          const now = Date.now();
          const dt = Math.max(1, now - lastT);
          velocity = (x - lastX) / dt;
          lastX = x;
          lastT = now;

          applyDrag(dx);
        },
        { passive: false }
      );

      shell.addEventListener(
        'touchend',
        function (e) {
          if (!tracking && !locked) {
            reset();
            return;
          }
          const wasLocked = locked;
          const zone = inSidebarOpenZone;
          const t = e.changedTouches && e.changedTouches[0];
          const dx = t ? t.clientX - startX : dragDx;
          tracking = false;

          if (!wasLocked || axis !== 'h') {
            clearDrag();
            reset();
            return;
          }

          if (anyOverlayOpen() || state.kind === 'trash') {
            clearDrag({ snapBack: true });
            reset();
            return;
          }

          if (dx > 0 && zone) {
            clearDrag({ snapBack: true });
            reset();
            return;
          }

          const w = libraryViewportWidth();
          const threshold = Math.max(52, Math.round(w * 0.16));
          const flick = Math.abs(velocity) > 0.5;
          let dir = 0;
          if (flick) {
            dir = velocity < 0 ? 1 : -1;
          } else if (Math.abs(dx) >= threshold) {
            dir = dx < 0 ? 1 : -1;
          }

          if (!dir || !kindCanGo(dir)) {
            clearDrag({ snapBack: true });
            reset();
            return;
          }

          const now = Date.now();
          if (now - lastAt < COOLDOWN_MS) {
            clearDrag({ snapBack: true });
            reset();
            return;
          }
          lastAt = now;
          try {
            if (navigator.vibrate) navigator.vibrate(6);
          } catch (err) { /* ignore */ }
          commitDir(dir);
          reset();
        },
        { passive: true }
      );

      shell.addEventListener(
        'touchcancel',
        function () {
          if (locked) clearDrag({ snapBack: true });
          else clearDrag();
          reset();
        },
        { passive: true }
      );

      // Keep pill aligned on rotate / desktop resize
      window.addEventListener(
        'resize',
        function () {
          resetLibraryTrack();
          layoutKindPill(state.kind, state.kind, 0, { instant: true });
        },
        { passive: true }
      );

      // Initial pill once the layout is ready.
      requestAnimationFrame(function () {
        layoutKindPill(state.kind, state.kind, 0, { instant: true });
        resetLibraryTrack();
      });
    })();

    function bindUpload(btn) {
      if (!btn) return;
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        pickFiles();
        if (!isDesktopSidebar()) closeSidebar();
      });
    }
    bindUpload($('#uploadBtn'));
    $('#uploadBtn').addEventListener('click', () => { $('#newMenu').open = false; });

    const bulkClear = $('#bulkClear');
    if (bulkClear) {
      bulkClear.addEventListener('click', function () {
        setSelectMode(false);
      });
    }
    const bulkTrash = $('#bulkTrash');
    if (bulkTrash) {
      bulkTrash.addEventListener('click', function () {
        const ids = selectedIds();
        if (!ids.length) return;
        confirmAction({
          title: 'Pindahkan ke Sampah',
          message: 'Move ' + ids.length + ' file(s) to trash?',
          detail: 'Bisa dipulihkan dalam 30 hari.',
          okLabel: 'Pindahkan ke Sampah',
        }).then(function (ok) {
          if (!ok) return;
          applyBulk('/api/files/bulk-trash', ids)
            .then(function (d) {
              toast(d.count + ' file dipindahkan ke Sampah', 'success', function () {
                applyBulk('/api/files/bulk-restore', ids)
                  .then(function () { toast('File dipulihkan', 'success'); return loadFiles(); })
                  .catch(function (error) { toast(error.message); });
              });
              state.selected = {};
              setSelectMode(false);
              return loadFiles();
            })
            .catch(function (e) {
              toast(e.message);
            });
        });
      });
    }
    const bulkRestore = $('#bulkRestore');
    if (bulkRestore) {
      bulkRestore.addEventListener('click', function () {
        const ids = selectedIds();
        if (!ids.length) return;
        applyBulk('/api/files/bulk-restore', ids)
          .then(function (d) {
            toast('Restored ' + (d.count || ids.length), 'success');
            state.selected = {};
            setSelectMode(false);
            return loadFiles();
          })
          .catch(function (e) {
            toast(e.message);
          });
      });
    }
    const bulkPurge = $('#bulkPurge');
    if (bulkPurge) {
      bulkPurge.addEventListener('click', function () {
        const ids = selectedIds();
        if (!ids.length) return;
        confirmAction({
          title: 'Hapus permanen',
          message: 'Hapus ' + ids.length + ' file secara permanen?',
          typed: 'HAPUS',
          okLabel: 'Hapus permanen',
        }).then(function (ok) {
          if (!ok) return;
          applyBulk('/api/files/bulk-purge', ids, true)
            .then(function (d) {
              toast('Purged ' + (d.count || ids.length), 'success');
              state.selected = {};
              setSelectMode(false);
              return Promise.all([loadFiles(), loadStorage(true)]);
            })
            .catch(function (e) {
              toast(e.message);
            });
        });
      });
    }
    // Bulk download = each file directly (no ZIP). Reduces server work and skips extraction on the phone.
    const bulkDownload = $('#bulkDownload');
    if (bulkDownload) {
      bulkDownload.addEventListener('click', function () {
        const ids = selectedIds();
        if (!ids.length) return;

        function sleep(ms) {
          return new Promise(function (resolve) {
            setTimeout(resolve, ms);
          });
        }

        function triggerDownload(id) {
          // Same-origin /download keeps session cookie; browser saves original filename.
          const a = document.createElement('a');
          a.href = apiUrl('/api/files/' + id + '/download');
          a.rel = 'noopener';
          // download attr is a hint; Content-Disposition from server still wins for name
          a.setAttribute('download', '');
          document.body.appendChild(a);
          a.click();
          a.remove();
        }

        (async function run() {
          if (ids.length === 1) {
            toast('Downloading…');
            triggerDownload(ids[0]);
            toast('Download started', 'success');
            return;
          }
          toast('Downloading ' + ids.length + ' files…');
          // Stagger so mobile browsers accept multiple downloads from one gesture
          for (let i = 0; i < ids.length; i++) {
            triggerDownload(ids[i]);
            if (i < ids.length - 1) await sleep(400);
          }
          toast(ids.length + ' downloads started', 'success');
        })().catch(function (e) {
          toast((e && e.message) || 'Download gagal');
        });
      });
    }

    const emptyTrashBtn = $('#emptyTrashBtn');
    if (emptyTrashBtn) {
      emptyTrashBtn.addEventListener('click', function () {
        confirmAction({
          title: 'Kosongkan Sampah',
          message: 'Hapus semua file di Sampah secara permanen?',
          typed: 'HAPUS',
          okLabel: 'Kosongkan Sampah',
        }).then(function (ok) {
          if (!ok) return;
          apiWithReauth('/api/trash/empty', { method: 'POST' })
            .then(function (d) {
              toast('Purged ' + (d.purged || 0), 'success');
              return Promise.all([loadFiles(), loadStorage(true)]);
            })
            .catch(function (e) {
              toast(e.message);
            });
        });
      });
    }

    function closeMenu() {
      /* menu lives in sidebar now */
    }

    // Sidebar settings links
    const sidebar = $('#sidebar');
    if (settings) {
      settings.addEventListener('click', function (e) {
        const btn = e.target.closest('[data-menu]');
        if (!btn || !settings.contains(btn)) return;
        e.preventDefault();
        const act = btn.getAttribute('data-menu');
        if (!isDesktopSidebar()) closeSidebar();
        if (act === 'password') openPasswordModal();
        else if (act === '2fa') openTotpModal();
        else if (act === 'audit') openAuditModal();
      });
    }

    const logoutBtn = $('#logoutBtn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', lockCurrentVaultSession);
    }
    const logoutAllBtn = $('#logoutAllBtn');
    if (logoutAllBtn) {
      logoutAllBtn.addEventListener('click', function (e) {
        if (e) {
          e.preventDefault();
          e.stopPropagation();
        }
        // Show confirm immediately (don't wait on network — avoids "nothing happens" feel)
        confirmAction({
          title: 'Cabut semua sesi lain',
          message:
            'Cabut semua sesi di perangkat/browser lain. Tab/perangkat ini tetap login.',
          detail:
            'Sesi yang dicabut harus login ulang. Hanya sesi di perangkat ini yang tetap aktif.',
          okLabel: 'Cabut sesi lain',
          danger: true,
        })
          .then(function (ok) {
            if (!ok) return null;
            toast('Mencabut sesi lain…');
            return ensureCsrf().then(function () {
              return api('/api/sessions/logout-all', {
                method: 'POST',
                body: { keepCurrent: true },
                timeout: 12000,
              });
            });
          })
          .then(function (data) {
            if (!data) return;
            toast(
              (data && data.message) ||
                'Sesi lain dicabut. Hanya sesi ini yang aktif.',
              'success'
            );
          })
          .catch(function (err) {
            toast((err && err.message) || 'Gagal mencabut sesi', '');
          });
      });
    }

    // Password modal
    const passwordModal = $('#passwordModal');
    const passwordForm = $('#passwordForm');
    const passwordFormError = $('#passwordFormError');

    function openPasswordModal() {
      if (!passwordModal) return;
      if (passwordForm) passwordForm.reset();
      if (passwordFormError) {
        passwordFormError.hidden = true;
        passwordFormError.textContent = '';
      }
      openModal(passwordModal);
      const first = $('#currentPassword');
      if (first) setTimeout(function () { first.focus(); }, 50);
    }
    function closePasswordModal() {
      closeModal(passwordModal);
      if (passwordForm) passwordForm.reset();
    }
    ['#passwordModalClose', '#passwordModalCancel'].forEach(function (s) {
      const el = $(s);
      if (el) el.addEventListener('click', closePasswordModal);
    });
    if (passwordModal) {
      passwordModal.addEventListener('click', function (e) {
        if (e.target === passwordModal) closePasswordModal();
      });
    }
    if (passwordForm) {
      passwordForm.addEventListener('submit', function (e) {
        e.preventDefault();
        const currentPassword = ($('#currentPassword') || {}).value || '';
        const newPassword = ($('#newPassword') || {}).value || '';
        const confirmPassword = ($('#confirmPassword') || {}).value || '';
        if (newPassword.length < 12) {
          if (passwordFormError) {
            passwordFormError.textContent = 'Password baru minimal 12 karakter';
            passwordFormError.hidden = false;
          }
          return;
        }
        if (newPassword !== confirmPassword) {
          if (passwordFormError) {
            passwordFormError.textContent = 'Konfirmasi password tidak cocok';
            passwordFormError.hidden = false;
          }
          return;
        }
        const submitBtn = $('#passwordSubmit');
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = 'Menyimpan...';
        }
        api('/api/change-password', {
          method: 'POST',
          body: { currentPassword: currentPassword, newPassword: newPassword, confirmPassword: confirmPassword },
        })
          .then(function (data) {
            closePasswordModal();
            toast(data.message || 'Password berhasil diubah', 'success');
          })
          .catch(function (err) {
            if (passwordFormError) {
              passwordFormError.textContent = err.message || 'Gagal mengubah password';
              passwordFormError.hidden = false;
            } else toast(err.message);
          })
          .then(function () {
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Simpan';
            }
          });
      });
    }

    // Security / TOTP 2FA modal (passkey permanently off; TOTP enrollable)
    function showTotpError(msg) {
      const err = $('#totpError');
      if (err) {
        err.textContent = msg || '';
        err.hidden = !msg;
      } else if (msg) toast(msg);
    }

    function openTotpModal() {
      showTotpError('');
      openModal($('#totpModal'));
      api('/api/2fa/status')
        .then(function (st) {
          const status = $('#totpStatus');
          const setup = $('#totpSetup');
          const disable = $('#totpDisable');
          const setupBtn = $('#totpSetupBtn');
          const listWrap = $('#passkeyListWrap');
          const recovery = $('#recoveryCodes');
          if (listWrap) listWrap.hidden = true;
          if (recovery) recovery.hidden = true;
          if (st && st.totpEnabled) {
            if (status) {
              status.textContent =
                '2FA (TOTP) AKTIF. Login butuh password + kode authenticator.';
            }
            if (setup) setup.hidden = true;
            if (setupBtn) setupBtn.hidden = true;
            if (disable) disable.hidden = false;
          } else {
            if (status) {
              status.textContent =
                '2FA belum aktif. Login hanya password. Setup TOTP di bawah (disarankan).';
            }
            if (setup) setup.hidden = true;
            if (setupBtn) setupBtn.hidden = false;
            if (disable) disable.hidden = true;
          }
        })
        .catch(function (e) {
          toast(e.message);
        });
    }

    function runTotpSetup() {
      showTotpError('');
      const password = window.prompt('Password vault (wajib untuk setup 2FA):');
      if (!password) return;
      api('/api/2fa/setup', { method: 'POST', body: { password: password } })
        .then(function (data) {
          const setup = $('#totpSetup');
          if (setup) setup.hidden = false;
          const sec = $('#totpSecret');
          if (sec) sec.value = data.secret || '';
          const code = $('#totpEnableCode');
          if (code) code.value = '';
          const status = $('#totpStatus');
          if (status) {
            status.textContent =
              'Salin secret ke authenticator, lalu masukkan kode 6 digit untuk mengaktifkan.';
          }
          const setupBtn = $('#totpSetupBtn');
          if (setupBtn) setupBtn.hidden = true;
        })
        .catch(function (e) {
          showTotpError(e.message || 'Gagal setup 2FA');
        });
    }

    const totpSetupBtn = $('#totpSetupBtn');
    if (totpSetupBtn) totpSetupBtn.addEventListener('click', runTotpSetup);

    const totpEnableBtn = $('#totpEnableBtn');
    if (totpEnableBtn) {
      totpEnableBtn.addEventListener('click', function () {
        const code = (($('#totpEnableCode') || {}).value || '').trim();
        if (!/^\d{6}$/.test(code)) {
          showTotpError('Kode 2FA harus 6 digit');
          return;
        }
        api('/api/2fa/enable', { method: 'POST', body: { code: code } })
          .then(function () {
            toast('2FA diaktifkan', 'success');
            openTotpModal();
          })
          .catch(function (e) {
            showTotpError(e.message || 'Gagal mengaktifkan 2FA');
          });
      });
    }

    const totpDisableBtn = $('#totpDisableBtn');
    if (totpDisableBtn) {
      totpDisableBtn.addEventListener('click', function () {
        const password = (($('#totpDisablePass') || {}).value || '');
        const code = (($('#totpDisableCode') || {}).value || '').trim();
        if (!password) {
          showTotpError('Password wajib');
          return;
        }
        if (!code) {
          showTotpError('Kode 2FA wajib');
          return;
        }
        api('/api/2fa/disable', {
          method: 'POST',
          body: { password: password, code: code },
        })
          .then(function () {
            toast('2FA dinonaktifkan', 'success');
            const passEl = $('#totpDisablePass');
            const codeEl = $('#totpDisableCode');
            if (passEl) passEl.value = '';
            if (codeEl) codeEl.value = '';
            openTotpModal();
          })
          .catch(function (e) {
            showTotpError(e.message || 'Gagal');
          });
      });
    }
    ['#totpModalClose', '#totpModalCancel'].forEach(function (s) {
      const el = $(s);
      if (el) el.addEventListener('click', function () { closeModal($('#totpModal')); });
    });

    // Audit
    function openAuditModal() {
      openModal($('#auditModal'));
      loadAudit();
    }
    function loadAudit() {
      const list = $('#auditList');
      if (list) list.textContent = 'Loading...';
      api('/api/audit?limit=80')
        .then(function (data) {
          const items = data.items || [];
          if (!list) return;
          if (!items.length) {
            list.textContent = 'Belum ada aktivitas.';
            return;
          }
          list.innerHTML = items
            .map(function (r) {
              return (
                '<div class="audit-row">' +
                '<div class="act">' +
                escapeHtml(r.action) +
                '</div>' +
                '<div class="meta">' +
                escapeHtml(r.ts) +
                (r.ip ? ' . ' + escapeHtml(r.ip) : '') +
                (r.detail ? ' . ' + escapeHtml(r.detail) : '') +
                '</div></div>'
              );
            })
            .join('');
        })
        .catch(function (e) {
          if (list) list.textContent = e.message;
        });
    }
    ['#auditModalClose', '#auditModalCancel'].forEach(function (s) {
      const el = $(s);
      if (el) el.addEventListener('click', function () { closeModal($('#auditModal')); });
    });
    const auditRefresh = $('#auditRefresh');
    if (auditRefresh) auditRefresh.addEventListener('click', loadAudit);

    // Sidebar: refresh / trash / scroll
    const refreshLibBtn = $('#refreshLibBtn');
    if (refreshLibBtn) {
      refreshLibBtn.addEventListener('click', function () {
        Promise.all([loadFiles(), loadVaultStats(), loadStorage()])
          .then(function () {
            toast('Daftar file dimuat ulang', 'success');
          })
          .catch(function (e) {
            toast(e.message || 'Gagal memuat ulang');
          });
        if (!isDesktopSidebar()) closeSidebar();
      });
    }
    const emptyTrashSidebarBtn = $('#emptyTrashSidebarBtn');
    if (emptyTrashSidebarBtn) {
      emptyTrashSidebarBtn.addEventListener('click', function () {
        const emptyBtn = $('#emptyTrashBtn');
        if (emptyBtn) emptyBtn.click();
        else {
          confirmAction({
            title: 'Kosongkan Sampah',
            message: 'Permanently delete all items in trash?',
            okLabel: 'Kosongkan Sampah',
          }).then(function (ok) {
            if (!ok) return;
            api('/api/trash/empty', { method: 'POST' })
              .then(function (d) {
                toast('Purged ' + (d.count || 0), 'success');
                return Promise.all([loadFiles(), loadVaultStats(), loadStorage(true)]);
              })
              .catch(function (e) {
                toast(e.message);
              });
          });
        }
        if (!isDesktopSidebar()) closeSidebar();
      });
    }
    const scrollTopBtn = $('#scrollTopBtn');
    if (scrollTopBtn) {
      scrollTopBtn.addEventListener('click', function () {
        window.scrollTo({ top: 0, behavior: 'smooth' });
        if (!isDesktopSidebar()) closeSidebar();
      });
    }
    // Click stats -> jump to that filter
    [
      ['#statPhotos', 'photo'],
      ['#statVideos', 'video'],
      ['#statDocs', 'document'],
      ['#statTrash', 'trash'],
    ].forEach(function (pair) {
      const el = $(pair[0]);
      if (!el) return;
      const cell = el.closest('.stat-cell');
      if (cell) {
        cell.style.cursor = 'pointer';
        cell.title = 'Show ' + pair[1];
        cell.addEventListener('click', function () {
          setKind(pair[1], { force: true, closeSidebar: true });
        });
      }
    });

    const fileInput = $('#fileInput');
    if (fileInput) {
      fileInput.addEventListener('change', function () {
        // BUGFIX: function is enqueueUploadFiles (uploadFiles was never defined → silent fail)
        if (fileInput.files && fileInput.files.length) enqueueUploadFiles(fileInput.files);
      });
    }

    const panel = $('.panel');
    if (panel) {
      // Long-press card → multi-select (must NOT fight vertical scroll)
      (function bindLongPressSelect() {
        const LONG_MS = 520;
        const MOVE_CANCEL_PX = 8;
        let timer = null;
        let startX = 0;
        let startY = 0;
        let lastX = 0;
        let lastY = 0;
        let cardId = null;
        let active = false;

        function clearTimer() {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          cardId = null;
          active = false;
        }

        function cardFrom(target) {
          if (!target || typeof target.closest !== 'function') return null;
          if (target.closest('.card-actions-btn, .card-favorite-btn')) return null;
          const card = target.closest('.media-card, .doc-card');
          if (!card || !panel.contains(card)) return null;
          return card;
        }

        function movedTooMuch(x, y) {
          return Math.abs(x - startX) > MOVE_CANCEL_PX || Math.abs(y - startY) > MOVE_CANCEL_PX;
        }

        panel.addEventListener(
          'touchstart',
          function (e) {
            if (!e.touches || e.touches.length !== 1) return;
            const lb = $('#lightbox');
            if (lb && lb.classList.contains('is-open')) return;
            const card = cardFrom(e.target);
            if (!card) return;
            cardId = card.getAttribute('data-id');
            if (!cardId) return;
            active = true;
            startX = lastX = e.touches[0].clientX;
            startY = lastY = e.touches[0].clientY;
            if (timer) clearTimeout(timer);
            timer = setTimeout(function () {
              timer = null;
              // Only select if finger stayed still (scroll cancels)
              if (!active || !cardId) return;
              if (movedTooMuch(lastX, lastY)) {
                clearTimer();
                return;
              }
              const id = cardId;
              clearTimer();
              state._suppressCardOpen = true;
              clearTimeout(selectByLongPress._t);
              selectByLongPress._t = setTimeout(() => { state._suppressCardOpen = false; }, 650);
              openActionSheet(itemById(id));
            }, LONG_MS);
          },
          { passive: true }
        );

        // Capture-phase: cancel as soon as user scrolls/drags
        document.addEventListener(
          'touchmove',
          function (e) {
            if (!active || !timer) return;
            if (!e.touches || !e.touches.length) return;
            lastX = e.touches[0].clientX;
            lastY = e.touches[0].clientY;
            if (movedTooMuch(lastX, lastY)) clearTimer();
          },
          { passive: true, capture: true }
        );

        document.addEventListener(
          'touchend',
          function () {
            if (active) clearTimer();
          },
          { passive: true, capture: true }
        );
        document.addEventListener(
          'touchcancel',
          function () {
            if (active) clearTimer();
          },
          { passive: true, capture: true }
        );

        // Desktop mouse long-press (optional)
        panel.addEventListener('mousedown', function (e) {
          if (e.button !== 0) return;
          const card = cardFrom(e.target);
          if (!card) return;
          cardId = card.getAttribute('data-id');
          if (!cardId) return;
          active = true;
          startX = lastX = e.clientX;
          startY = lastY = e.clientY;
          if (timer) clearTimeout(timer);
          timer = setTimeout(function () {
            timer = null;
            if (!active || !cardId || movedTooMuch(lastX, lastY)) {
              clearTimer();
              return;
            }
            const id = cardId;
            clearTimer();
            selectByLongPress(id);
          }, LONG_MS);
        });
        document.addEventListener(
          'mousemove',
          function (e) {
            if (!active || !timer) return;
            lastX = e.clientX;
            lastY = e.clientY;
            if (movedTooMuch(lastX, lastY)) clearTimer();
          },
          true
        );
        document.addEventListener(
          'mouseup',
          function () {
            if (active) clearTimer();
          },
          true
        );

        window.addEventListener(
          'scroll',
          function () {
            if (active || timer) clearTimer();
          },
          { passive: true, capture: true }
        );
      })();

      panel.addEventListener('click', function (e) {
        const target = e.target.closest('[data-action]');
        if (!target || !panel.contains(target)) return;
        const action = target.getAttribute('data-action');
        const id = target.getAttribute('data-id');
        if (action === 'upload') {
          e.preventDefault();
          pickFiles();
          return;
        }
        if (action === 'clear-filters') {
          e.preventDefault();
          state.query = '';
          state.tagFilter = '';
          state.pinnedOnly = false;
          state.smartFilter = '';
          syncSearchUi();
          syncSmartUi();
          renderTagFilter();
          loadFiles().catch(function (err) { toast(err.message); });
          return;
        }
        if (action === 'retry-load') {
          e.preventDefault();
          loadFiles().catch(function (err) { if (!isAbortErr(err)) toast(err.message); });
          return;
        }
        if (action === 'inspect' && id) { showInspector(itemById(id), target); return; }
        if (action === 'select' && id) { selectRange(id, e.shiftKey); return; }
        if (action === 'open' && id) {
          e.preventDefault();
          if (state._suppressCardOpen) return;
          if (state.selectMode || e.ctrlKey || e.metaKey || e.shiftKey) {
            selectRange(id, e.shiftKey);
            return;
          }
          const item = state.items.find(function (i) {
            return i.id === id;
          });
          if (item) openViewer(item, target);
          return;
        }
        if (action === 'actions' && id) {
          e.preventDefault();
          e.stopPropagation();
          if (state._suppressCardOpen) return;
          const item = itemById(id);
          if (item) openActionSheet(item);
          return;
        }
        if (action === 'download' && id) {
          e.preventDefault();
          window.location.href = apiUrl('/api/files/' + id + '/download');
          return;
        }
        if (action === 'restore' && id) {
          e.preventDefault();
          e.stopPropagation();
          restoreFile(id);
          return;
        }
        if (action === 'purge' && id) {
          e.preventDefault();
          e.stopPropagation();
          deleteFile(id);
          return;
        }
        if (action === 'rename' && id) {
          e.preventDefault();
          e.stopPropagation();
          renameFile(id);
          return;
        }
        if (action === 'pin' && id) {
          e.preventDefault();
          e.stopPropagation();
          togglePin(id);
          return;
        }
        if (action === 'delete' && id) {
          e.preventDefault();
          e.stopPropagation();
          deleteFile(id);
        }
      });
    }

    const lb = $('#lightbox');
    const viewerDetails = $('#viewerDetails');
    $('#lightboxClose').addEventListener('click', closeViewer);
    $('#lightboxZoom').addEventListener('click', function () {
      const zoomed = $('#lightboxImg').classList.toggle('is-zoomed');
      this.setAttribute('aria-pressed', String(zoomed));
      this.setAttribute('aria-label', zoomed ? 'Perkecil gambar' : 'Perbesar gambar');
      this.querySelector('use').setAttribute('href', '/icons/lucide.svg?v=149#' + (zoomed ? 'zoom-out' : 'zoom-in'));
    });
    $('#lightboxInfoBtn').addEventListener('click', openViewerDetails);
    viewerDetails.addEventListener('keydown', function (e) { e.stopPropagation(); });
    $('#viewerNoteCopy').addEventListener('click', function () {
      const note = state.current && state.current.notes;
      const status = $('#viewerNoteStatus');
      copyPlainText(note, viewerDetails)
        .then(function () { status.textContent = 'Catatan disalin'; })
        .catch(function (err) { status.textContent = err.message || 'Gagal menyalin'; });
    });
    ['#lightboxDownload', '#lightboxDocDownload'].forEach(function (selector) {
      $(selector).addEventListener('click', function () {
        if (state.current) window.location.href = apiUrl('/api/files/' + state.current.id + '/download');
      });
    });
    $('#lightboxActionsBtn').addEventListener('click', function () {
      if (state.current) openActionSheet(state.current);
    });
    const prevBtn = $('#lightboxPrev');
    const nextBtn = $('#lightboxNext');
    if (prevBtn) {
      prevBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        navigateViewer(-1);
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        navigateViewer(1);
      });
    }
    // Swipe left/right on photo/video stage — finger-follow like X media
    (function bindSwipe() {
      const stage = $('#viewerStage') || lb;
      if (!stage) return;
      let startX = 0;
      let startY = 0;
      let lastX = 0;
      let lastT = 0;
      let tracking = false;
      let locked = false;
      let axis = null;
      let dragDx = 0;
      let velocity = 0;

      function applyDrag(dx) {
        dragDx = dx;
        stage.classList.add('is-finger-drag');
        stage.classList.remove('is-finger-snap');
        stage.style.transform = 'translate3d(' + dx + 'px,0,0)';
        const w = window.innerWidth || 360;
        stage.style.opacity = String(1 - Math.min(0.45, Math.abs(dx) / (w * 1.1)));
      }

      function clearDrag(opts) {
        opts = opts || {};
        if (opts.snapBack && !prefersReducedMotion()) {
          stage.classList.remove('is-finger-drag');
          stage.classList.add('is-finger-snap');
          stage.style.transform = 'translate3d(0,0,0)';
          stage.style.opacity = '1';
          clearTimeout(clearDrag._t);
          clearDrag._t = setTimeout(function () {
            stage.classList.remove('is-finger-snap');
            stage.style.transform = '';
            stage.style.opacity = '';
          }, 240);
        } else {
          stage.classList.remove('is-finger-drag', 'is-finger-snap');
          stage.style.transform = '';
          stage.style.opacity = '';
        }
      }

      function reset() {
        tracking = false;
        locked = false;
        axis = null;
        dragDx = 0;
        velocity = 0;
      }

      stage.addEventListener(
        'touchstart',
        function (e) {
          if (!state.current || !canBrowseMedia(state.current)) return;
          if (e.touches.length !== 1) return;
          tracking = true;
          locked = false;
          axis = null;
          startX = lastX = e.touches[0].clientX;
          startY = e.touches[0].clientY;
          lastT = Date.now();
          dragDx = 0;
          velocity = 0;
        },
        { passive: true }
      );

      stage.addEventListener(
        'touchmove',
        function (e) {
          if (!tracking) return;
          if (!state.current || !canBrowseMedia(state.current)) {
            clearDrag();
            reset();
            return;
          }
          if (!e.touches || e.touches.length !== 1) return;
          const x = e.touches[0].clientX;
          const y = e.touches[0].clientY;
          const dx = x - startX;
          const dy = y - startY;
          const absX = Math.abs(dx);
          const absY = Math.abs(dy);

          if (!axis) {
            if (absX < 10 && absY < 10) return;
            if (absY > absX * 1.15) {
              axis = 'v';
              tracking = false;
              return;
            }
            if (absX > absY * 1.1) {
              axis = 'h';
              locked = true;
            } else {
              return;
            }
          }
          if (axis !== 'h') return;
          if (e.cancelable) e.preventDefault();

          const now = Date.now();
          const dt = Math.max(1, now - lastT);
          velocity = (x - lastX) / dt;
          lastX = x;
          lastT = now;

          if (!prefersReducedMotion()) applyDrag(dx);
          else dragDx = dx;
        },
        { passive: false }
      );

      stage.addEventListener(
        'touchend',
        function (e) {
          if (!tracking && !locked) {
            reset();
            return;
          }
          const wasLocked = locked;
          const t = e.changedTouches && e.changedTouches[0];
          const dx = t ? t.clientX - startX : dragDx;
          tracking = false;

          if (!wasLocked || axis !== 'h') {
            clearDrag();
            reset();
            return;
          }
          if (!state.current || !canBrowseMedia(state.current)) {
            clearDrag({ snapBack: true });
            reset();
            return;
          }

          const w = window.innerWidth || 360;
          const threshold = Math.max(48, Math.round(w * 0.16));
          const flick = Math.abs(velocity) > 0.45;
          let dir = 0; // +1 next (swipe left), -1 prev
          if (flick) dir = velocity < 0 ? 1 : -1;
          else if (Math.abs(dx) >= threshold) dir = dx < 0 ? 1 : -1;

          if (!dir) {
            clearDrag({ snapBack: true });
            reset();
            return;
          }

          // Slide out then navigate
          if (!prefersReducedMotion()) {
            const outX = dir > 0 ? -Math.round(w * 0.65) : Math.round(w * 0.65);
            stage.classList.remove('is-finger-drag');
            stage.classList.add('is-finger-snap');
            stage.style.transform = 'translate3d(' + outX + 'px,0,0)';
            stage.style.opacity = '0.25';
            clearTimeout(stage._navT);
            stage._navT = setTimeout(function () {
              stage.classList.remove('is-finger-snap');
              stage.style.transform = '';
              stage.style.opacity = '';
              navigateViewer(dir);
            }, 150);
          } else {
            clearDrag();
            navigateViewer(dir);
          }
          reset();
        },
        { passive: true }
      );

      stage.addEventListener(
        'touchcancel',
        function () {
          if (locked) clearDrag({ snapBack: true });
          else clearDrag();
          reset();
        },
        { passive: true }
      );
    })();
    const actionModal = $('#actionModal');
    ['#actionClose', '#actionCancel'].forEach(function (selector) {
      const button = $(selector);
      if (button) button.addEventListener('click', closeActionSheet);
    });
    if (actionModal) {
      actionModal.addEventListener('click', function (e) {
        if (e.target === actionModal) closeActionSheet();
      });
    }
    $('#actionInfo').addEventListener('click', function () {
      const item = state.actionItem;
      closeActionSheet();
      showInspector(item);
    });
    const actionSave = $('#actionSave');
    if (actionSave) actionSave.addEventListener('click', saveActionDetails);
    const actionDownload = $('#actionDownload');
    if (actionDownload) actionDownload.addEventListener('click', function () {
      if (state.actionItem) window.location.href = apiUrl('/api/files/' + state.actionItem.id + '/download');
    });
    const actionRename = $('#actionRename');
    if (actionRename) actionRename.addEventListener('click', function () {
      const item = state.actionItem;
      if (!item) return;
      closeActionSheet();
      renameFile(item.id);
    });
    const actionPin = $('#actionPin');
    if (actionPin) actionPin.addEventListener('click', function () {
      const item = state.actionItem;
      if (!item) return;
      closeActionSheet();
      togglePin(item.id);
    });
    const actionTrash = $('#actionTrash');
    if (actionTrash) actionTrash.addEventListener('click', function () {
      const item = state.actionItem;
      if (!item) return;
      closeActionSheet();
      deleteFile(item.id);
    });
    const actionRestore = $('#actionRestore');
    if (actionRestore) actionRestore.addEventListener('click', function () {
      const item = state.actionItem;
      if (!item) return;
      closeActionSheet();
      restoreFile(item.id);
    });
    if (lb) {
      lb.addEventListener('click', function (e) {
        if (e.target === lb) closeViewer();
        const chip = e.target.closest('[data-action="filter-tag"]');
        if (chip) {
          e.preventDefault();
          const t = chip.getAttribute('data-tag');
          if (t) {
            closeViewer();
            setTagFilter(t);
          }
        }
      });
    }

    // Tag filter bar
    document.addEventListener('click', function (e) {
      const clearBtn = e.target.closest('[data-action="clear-tag"]');
      if (clearBtn) {
        e.preventDefault();
        setTagFilter('');
        return;
      }
      const filterBtn = e.target.closest('.tag-filter-bar [data-action="filter-tag"]');
      if (filterBtn) {
        e.preventDefault();
        const t = filterBtn.getAttribute('data-tag');
        if (t) setTagFilter(state.tagFilter === t ? '' : t);
        return;
      }
    });

    document.addEventListener('keydown', function (e) {
      const tag = (e.target && e.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (e.defaultPrevented || document.querySelector('dialog[open]')) return;

      if (e.key === 'Escape') {
        if ($('#confirmModal') && $('#confirmModal').classList.contains('is-open')) {
          // handled by confirmAction key listener
          return;
        }
        if ($('#passwordModal') && $('#passwordModal').classList.contains('is-open')) {
          closePasswordModal();
          return;
        }
        if ($('#actionModal') && $('#actionModal').classList.contains('is-open')) {
          closeActionSheet();
          return;
        }
        const anyModal = ['#totpModal', '#auditModal', '#dupModal', '#confirmModal', '#reauthModal', '#actionModal'].some(
          function (s) {
            const m = $(s);
            return m && m.classList.contains('is-open');
          }
        );
        if (anyModal) {
          ['#totpModal', '#auditModal', '#dupModal', '#confirmModal'].forEach(
            function (s) {
              const m = $(s);
              if (m && m.classList.contains('is-open')) closeModal(m);
            }
          );
          return;
        }
        if ($('#lightbox') && $('#lightbox').classList.contains('is-open')) {
          closeViewer();
          return;
        }
        if (state.inspectorId) { closeInspector(); return; }
        if ($('#sidebar').classList.contains('is-open') && !isDesktopSidebar()) {
          closeSidebar();
          return;
        }
        if (state.selectMode || selectedIds().length) {
          setSelectMode(false);
          return;
        }
        closeViewer();
        closeMenu();
        return;
      }
      // Arrow browse in lightbox (photo/video only)
      if (
        ($('#lightbox') && $('#lightbox').classList.contains('is-open')) &&
        state.current && !$('.modal-backdrop.is-open') &&
        !typing
      ) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          navigateViewer(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          navigateViewer(1);
          return;
        }
      }
      if (typing || e.ctrlKey || e.metaKey || e.altKey || $('.modal-backdrop.is-open,.lightbox.is-open')) return;
      if (e.key === '1') {
        e.preventDefault();
        setKind('all', { force: true });
      } else if (e.key === '2') {
        e.preventDefault();
        setKind('photo', { force: true });
      } else if (e.key === '3') {
        e.preventDefault();
        setKind('video', { force: true });
      } else if (e.key === '4') {
        e.preventDefault();
        setKind('document', { force: true });
      } else if (e.key === 'u' || e.key === 'U') {
        pickFiles();
      } else if (e.key === 't' || e.key === 'T') {
        setKind('trash', { force: true });
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        Promise.all([loadFiles(), loadVaultStats()]).catch(function (err) {
          toast(err.message);
        });
      } else if (e.key === 'b' || e.key === 'B') {
        toggleSidebar();
      }
    });

    bindSortDropdown();

    (function bindInfiniteScroll() {
      let scrollFrame = 0;
      function checkNearBottom() {
        scrollFrame = 0;
        if (!state.hasMore || state.loadingMore) return;
        const root = document.documentElement;
        const nearBottom =
          window.innerHeight + window.scrollY >= root.scrollHeight - 500;
        if (nearBottom) loadMore();
      }
      window.addEventListener(
        'scroll',
        function () {
          if (scrollFrame) return;
          scrollFrame = window.requestAnimationFrame(checkNearBottom);
        },
        { passive: true }
      );
    })();

    prepareKindSurface();
    loadFiles().catch(function (err) {
      if (err.status !== 401) renderLoadError(err);
    });
    startIdleWatch();
    ensureCsrf().catch(function (err) {
      if (err.status !== 401) toast(err.message);
    });
    api('/api/config', { timeout: 10000 })
      .then(function (cfg) {
        if (cfg) {
          if (cfg.idleLogoutMs && Number(cfg.idleLogoutMs) > 0) {
            state.idleLogoutMs = Number(cfg.idleLogoutMs);
          } else if (cfg.sessionMaxAgeMs && Number(cfg.sessionMaxAgeMs) > 0) {
            state.idleLogoutMs = Number(cfg.sessionMaxAgeMs);
          }
          if (cfg.maxFileSize) state.config.maxFileSize = Number(cfg.maxFileSize);
          if (cfg.maxChunkSize) state.config.maxChunkSize = Number(cfg.maxChunkSize);
          if (cfg.recommendedChunkSize) {
            state.config.recommendedChunkSize = Number(cfg.recommendedChunkSize);
          }
          if (cfg.directUploadMaxBytes) {
            state.config.directUploadMaxBytes = Number(cfg.directUploadMaxBytes);
          }
          if (cfg.maxFilesPerRequest) {
            state.config.maxFilesPerRequest = Number(cfg.maxFilesPerRequest);
          }
          if (cfg.notesMaxLen) state.config.notesMaxLen = Number(cfg.notesMaxLen);
        }
      }).catch(function () { /* defaults remain available */ });
    loadVaultStats();
    loadStorage(true);
    loadTagCloud(true);
    // Refresh storage only while tab is active & not idle (avoids keeping session forever)
    setInterval(function () {
      if (document.visibilityState !== 'visible') return;
      if (idleMs() >= state.idleLogoutMs) return;
      if (idleMs() > 2 * 60 * 1000) return; // skip background-ish idle
      loadStorage();
      loadVaultStats();
    }, 60000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady);
  } else {
    onReady();
  }
})();
