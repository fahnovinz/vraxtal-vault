'use strict';

window.VaultUi = (function () {
  const types = {
    document: /^(docx?|odt|rtf|pages)$/,
    sheet: /^(xlsx?|xlsm|ods|csv|tsv|numbers)$/,
    slides: /^(pptx?|odp|key)$/,
    archive: /^(zip|rar|7z|tar|gz|xz|bz2|tgz|zst)$/,
    code: /^(js|mjs|ts|tsx|jsx|css|html?|py|php|java|go|rs|c|cpp|sh|ps1|json|xml|ya?ml|sql)$/,
    text: /^(txt|md|log|ini|conf|nfo)$/,
    audio: /^(mp3|m4a|wav|ogg|flac|aac|opus|weba)$/,
  };

  function icon(name, css = '') {
    return '<svg' + (css ? ' class="' + css + '"' : '') +
      ' viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">' +
      '<use href="/icons/lucide.svg?v=149#' + name + '"></use></svg>';
  }

  function interpretType(item) {
    const mime = String(item.mimeType || '');
    const ext = /\.([a-z0-9]{1,12})$/i.exec(item.name || '')?.[1].toLowerCase() || '';
    if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (item.mediaKind === 'photo' || item.kind === 'photo' || mime.startsWith('image/')) return 'photo';
    if (item.mediaKind === 'video' || item.kind === 'video' || mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'audio';
    return Object.keys(types).find(type => types[type].test(ext)) || 'generic';
  }

  function fileIcon(item) {
    return '<svg class="file-type-icon" viewBox="0 0 40 44" width="40" height="44" aria-hidden="true" focusable="false">' +
      '<use href="/icons/file-types.svg?v=149#' + interpretType(item) + '"></use></svg>';
  }

  function fileName(value, query, escape) {
    const name = String(value || '');
    const dot = name.lastIndexOf('.');
    const suffix = dot > 0 && name.length - dot <= 10 ? Math.max(dot - 4, 1) : name.length;
    const index = query ? name.toLowerCase().indexOf(query.toLowerCase()) : -1;
    function segment(start, end) {
      const matchStart = Math.max(start, index);
      const matchEnd = Math.min(end, index + query.length);
      if (index < 0 || matchStart >= matchEnd) return escape(name.slice(start, end));
      return escape(name.slice(start, matchStart)) + '<mark>' +
        escape(name.slice(matchStart, matchEnd)) + '</mark>' + escape(name.slice(matchEnd, end));
    }
    return '<span class="file-name-parts" title="' + escape(name) + '">' +
      '<span class="file-name-start">' + segment(0, suffix) + '</span>' +
      '<span class="file-name-end">' + segment(suffix, name.length) + '</span></span>';
  }

  function focusables(surface) {
    return Array.from(surface.querySelectorAll('button,input,select,textarea,a[href],[tabindex]'))
      .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length > 0);
  }

  function trapFocus(event, surface) {
    if (event.key !== 'Tab' || !surface) return;
    const elements = focusables(surface);
    const first = elements[0];
    const last = elements.at(-1);
    if (!first) return;
    if (!surface.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  return { icon, fileIcon, fileName, interpretType, focusables, trapFocus };
})();
