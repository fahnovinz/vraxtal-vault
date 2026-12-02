'use strict';

/**
 * Sprint 2/3 routes: trash, bulk zip, tags, 2FA, audit, FTS helpers.
 * Mounted from server.js after core middleware is ready.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const archiver = require('archiver');
const { generateSecret, verifyTotp, verifyAndConsumeTotp, otpauthUrl } = require('./totp');
const passkey = require('./passkey');
const {
  migrateFileTags,
  replaceFileTags,
  listTagCounts,
} = require('./lib/file-tags');

const TRASH_TTL_DAYS = 30;
const MAX_BULK = 100;
const MAX_TAGS_PER_FILE = 20;
const TAG_MAX_LEN = 32;
const ZIP_TICKET_TTL_MS = 2 * 60 * 1000;
const MAX_ZIP_TICKETS = 256;
const MAX_BULK_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
const RECOVERY_CODE_COUNT = 10;
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function mountSprint23(app, ctx) {
  const {
    db,
    requireAuth,
    csrfProtect,
    getClientIp,
    audit,
    FILES_DIR,
    THUMB_DIR,
    isUuid,
    sanitizeOriginalName,
    getSecrets,
    saveSecretsAndReload,
    updateSecrets,
    requireRecentAuth,
    sendFileWithRange,
    thumbPathFor,
    previewPathFor,
    generateCsrfToken,
    NOTES_MAX_LEN,
    invalidateStorageCaches,
    ROOT,
    prefix = '',
    fileCrypto,
    STAGING_DIR,
    vaultFilePath,
    checkMediaRate,
    checkLoginRate,
    recordLoginFail,
    clearLoginFails,
    checkTotpRate,
    recordTotpFail,
    clearTotpFails,
  } = ctx;

  // Forward async handler rejections to Express — Express 4 does not catch
  // them and an unhandled rejection crashes the process (Node >=15).
  const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  const mutateSecrets =
    typeof updateSecrets === 'function'
      ? updateSecrets
      : async (mutator) => saveSecretsAndReload(mutator({ ...(getSecrets() || {}) }));
  const recentAuth =
    typeof requireRecentAuth === 'function'
      ? requireRecentAuth
      : (_req, res) =>
          res.status(503).json({ error: 'Step-up auth belum tersedia', reauthRequired: true });

  // -- Schema migrations -------------------------------------

  function migrateSchema() {
    const cols = db.prepare('PRAGMA table_info(files)').all().map((c) => c.name);
    if (!cols.includes('deleted_at')) {
      db.exec(`ALTER TABLE files ADD COLUMN deleted_at TEXT`);
    }
    if (!cols.includes('content_hash')) {
      db.exec(`ALTER TABLE files ADD COLUMN content_hash TEXT`);
    }
    if (!cols.includes('tags_json')) {
      db.exec(`ALTER TABLE files ADD COLUMN tags_json TEXT DEFAULT '[]'`);
    }

    // FEAT-01: share_links table is now enabled for encrypted temporary share links.

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_files_deleted ON files(deleted_at);
      CREATE INDEX IF NOT EXISTS idx_files_hash ON files(content_hash);
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT OR IGNORE INTO schema_version(version) VALUES (1);
      INSERT OR IGNORE INTO schema_version(version) VALUES (2);
      INSERT OR IGNORE INTO schema_version(version) VALUES (3);
      CREATE TABLE IF NOT EXISTS purge_cleanup (
        file_path TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS share_links (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        encrypted_key TEXT NOT NULL,
        password_hash TEXT,
        expires_at INTEGER,
        max_downloads INTEGER DEFAULT 0,
        downloads_count INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_share_token ON share_links(token);
      CREATE TABLE IF NOT EXISTS file_versions (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL,
        version_num INTEGER NOT NULL,
        stored_filename TEXT NOT NULL,
        size INTEGER NOT NULL,
        content_hash TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_versions_file ON file_versions(file_id);
    `);

    // CODE-01: indexed relational tags
    migrateFileTags(db);

    // FTS5 - best effort (some builds lack FTS)
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
          id UNINDEXED,
          original_name,
          notes,
          tags,
          tokenize = 'unicode61'
        );
      `);
      const ftsCount = db.prepare('SELECT COUNT(*) AS n FROM files_fts').get().n;
      const fileCount = db.prepare('SELECT COUNT(*) AS n FROM files').get().n;
      if (ftsCount === 0 && fileCount > 0) {
        const rows = db
          .prepare(
            `SELECT id, original_name, IFNULL(notes,'') AS notes, IFNULL(tags_json,'[]') AS tags_json FROM files`
          )
          .all();
        const ins = db.prepare(
          `INSERT INTO files_fts(id, original_name, notes, tags) VALUES (?,?,?,?)`
        );
        const tx = db.transaction((list) => {
          for (const r of list) {
            let tags = '';
            try {
              tags = JSON.parse(r.tags_json || '[]').join(' ');
            } catch {
              tags = '';
            }
            ins.run(r.id, r.original_name, r.notes || '', tags);
          }
        });
        tx(rows);
      }
    } catch (err) {
      console.warn('FTS5 unavailable:', err.message);
    }
  }

  migrateSchema();

  function ftsAvailable() {
    try {
      db.prepare('SELECT 1 FROM files_fts LIMIT 1').get();
      return true;
    } catch {
      return false;
    }
  }

  function parseTags(raw) {
    if (Array.isArray(raw)) {
      return normalizeTags(raw);
    }
    if (typeof raw === 'string') {
      try {
        const j = JSON.parse(raw);
        if (Array.isArray(j)) return normalizeTags(j);
      } catch {
        /* csv */
      }
      return normalizeTags(
        raw
          .split(/[,;#\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      );
    }
    return [];
  }

  function normalizeTags(arr) {
    const seen = new Set();
    const out = [];
    for (const t of arr) {
      let s = String(t || '')
        .trim()
        .toLowerCase()
        .replace(/[^\w\u00C0-\u024f-]/g, '')
        .slice(0, TAG_MAX_LEN);
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
      if (out.length >= MAX_TAGS_PER_FILE) break;
    }
    return out;
  }

  function tagsToJson(tags) {
    return JSON.stringify(tags || []);
  }

  function syncFts(id, originalName, notes, tags) {
    if (!ftsAvailable()) return;
    try {
      db.prepare('DELETE FROM files_fts WHERE id = ?').run(id);
      db.prepare(
        `INSERT INTO files_fts(id, original_name, notes, tags) VALUES (?,?,?,?)`
      ).run(id, originalName || '', notes || '', (tags || []).join(' '));
    } catch (err) {
      console.warn('FTS sync:', err.message);
    }
  }

  function removeFts(id) {
    if (!ftsAvailable()) return;
    try {
      db.prepare('DELETE FROM files_fts WHERE id = ?').run(id);
    } catch {
      /* ignore */
    }
  }

  function hashFileSync(filePath) {
    // Prefer plaintext hash (decrypts sealed vault files)
    if (fileCrypto && typeof fileCrypto.hashPlainFileSync === 'function') {
      return fileCrypto.hashPlainFileSync(filePath);
    }
    const h = crypto.createHash('sha256');
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(1024 * 1024);
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        h.update(buf.subarray(0, n));
      }
    } finally {
      fs.closeSync(fd);
    }
    return h.digest('hex');
  }

  function activeFile(id) {
    return db
      .prepare(`SELECT * FROM files WHERE id = ? AND deleted_at IS NULL`)
      .get(id);
  }

  function trashedFile(id) {
    return db.prepare(`SELECT * FROM files WHERE id = ? AND deleted_at IS NOT NULL`).get(id);
  }

  function cleanupPathAllowed(filePath) {
    const resolved = path.resolve(String(filePath || ''));
    return [FILES_DIR, THUMB_DIR, STAGING_DIR]
      .filter(Boolean)
      .map((root) => path.resolve(root) + path.sep)
      .some((root) => resolved.startsWith(root));
  }

  function unlinkOrQueue(filePath) {
    if (!filePath || !cleanupPathAllowed(filePath)) return false;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      db.prepare('DELETE FROM purge_cleanup WHERE file_path = ?').run(filePath);
      return true;
    } catch (err) {
      db.prepare(
        `INSERT INTO purge_cleanup(file_path, created_at, last_error)
         VALUES (?, ?, ?)
         ON CONFLICT(file_path) DO UPDATE SET last_error = excluded.last_error`
      ).run(filePath, Date.now(), String(err.message || 'unlink failed').slice(0, 300));
      return false;
    }
  }

  function retryPurgeCleanup() {
    try {
      const rows = db.prepare('SELECT file_path FROM purge_cleanup ORDER BY created_at LIMIT 200').all();
      for (const row of rows) unlinkOrQueue(row.file_path);
    } catch (err) {
      console.warn('purge cleanup retry:', err.message);
    }
  }

  function hardDeleteFile(id, row) {
    if (!row || !row.deleted_at) {
      const err = new Error('File harus berada di trash sebelum dihapus permanen');
      err.statusCode = 409;
      throw err;
    }
    const filename = row?.filename;
    const fileP =
      filename && vaultFilePath
        ? vaultFilePath(filename)
        : filename
          ? path.join(FILES_DIR, path.basename(filename))
          : null;
    const paths = [fileP, thumbPathFor(id), previewPathFor(id)].filter(Boolean);
    // Queue paths BEFORE the metadata tx: if the process dies between the row
    // delete and the unlink, retryPurgeCleanup still has every path on record.
    for (const p of paths) {
      try {
        db.prepare(
          `INSERT INTO purge_cleanup(file_path, created_at, last_error)
           VALUES (?, ?, 'queued')
           ON CONFLICT(file_path) DO NOTHING`
        ).run(p, Date.now());
      } catch {
        /* best effort */
      }
    }
    const deleteMetadata = db.transaction(() => {
      try {
        db.prepare('DELETE FROM share_links WHERE file_id = ?').run(id);
      } catch {
        /* SEC-03: share_links may not exist */
      }
      db.prepare('DELETE FROM file_tags WHERE file_id = ?').run(id);
      try {
        db.prepare('DELETE FROM files_fts WHERE id = ?').run(id);
      } catch {
        /* FTS5 may be unavailable */
      }
      const result = db
        .prepare('DELETE FROM files WHERE id = ? AND deleted_at IS NOT NULL')
        .run(id);
      if (result.changes !== 1) throw new Error('File tidak lagi berada di trash');
    });
    deleteMetadata();
    let cleanupPending = 0;
    for (const filePath of paths) {
      if (!unlinkOrQueue(filePath)) cleanupPending += 1;
    }
    if (typeof invalidateStorageCaches === 'function') invalidateStorageCaches();
    return { cleanupPending };
  }

  function purgeExpiredTrash() {
    try {
      const rows = db
        .prepare(
           `SELECT id, filename, original_name, deleted_at FROM files
           WHERE deleted_at IS NOT NULL
             AND datetime(deleted_at) < datetime('now', ?)`
        )
        .all(`-${TRASH_TTL_DAYS} days`);
      for (const row of rows) {
        // Per-row isolation: one corrupt file must not stall the whole batch
        try {
          hardDeleteFile(row.id, row);
          audit('system', 'trash_auto_purge', row.original_name || '', row.id);
        } catch (rowErr) {
          console.warn('trash purge item:', row.id, rowErr.message);
        }
      }
      if (rows.length) {
        console.log(`Auto-purged ${rows.length} trash item(s)`);
      }
    } catch (err) {
      console.warn('trash purge:', err.message);
    }
  }

  setInterval(purgeExpiredTrash, 6 * 60 * 60 * 1000).unref?.();
  setTimeout(purgeExpiredTrash, 15000).unref?.();
  setInterval(retryPurgeCleanup, 60 * 60 * 1000).unref?.();
  setTimeout(retryPurgeCleanup, 30000).unref?.();

  // Expose helpers for server.js insert path
  ctx.sprint23 = {
    parseTags,
    tagsToJson,
    syncFts,
    removeFts,
    hashFileSync,
    hardDeleteFile,
    migrateSchema,
    ftsAvailable,
    TRASH_TTL_DAYS,
  };

  // -- Soft-delete override helpers used by new routes -------

  app.post('/api/files/:id/trash', requireAuth, csrfProtect, (req, res) => {
    const id = req.params.id;
    if (!isUuid(id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = activeFile(id);
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });
    db.prepare(`UPDATE files SET deleted_at = datetime('now') WHERE id = ?`).run(id);
    audit(getClientIp(req), 'trash', row.original_name || '', id);
    res.json({ ok: true, trashed: true });
  });

  app.post('/api/files/:id/restore', requireAuth, csrfProtect, (req, res) => {
    const id = req.params.id;
    if (!isUuid(id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = db
      .prepare(`SELECT * FROM files WHERE id = ? AND deleted_at IS NOT NULL`)
      .get(id);
    if (!row) return res.status(404).json({ error: 'File tidak di trash' });
    db.prepare(`UPDATE files SET deleted_at = NULL WHERE id = ?`).run(id);
    audit(getClientIp(req), 'restore', row.original_name || '', id);
    res.json({ ok: true, restored: true });
  });

  app.delete('/api/files/:id/purge', requireAuth, csrfProtect, recentAuth, (req, res) => {
    const id = req.params.id;
    if (!isUuid(id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = trashedFile(id);
    if (!row) return res.status(409).json({ error: 'File harus berada di trash' });
    const result = hardDeleteFile(id, row);
    audit(getClientIp(req), 'purge', row.original_name || '', id);
    res.json({ ok: true, purged: true, cleanupPending: result.cleanupPending });
  });

  app.get('/api/trash', requireAuth, (req, res) => {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const rows = db
      .prepare(
        `SELECT id, original_name AS name, mime_type AS mimeType, size, kind, notes,
                created_at AS createdAt, deleted_at AS deletedAt, IFNULL(tags_json,'[]') AS tagsJson
         FROM files WHERE deleted_at IS NOT NULL
         ORDER BY deleted_at DESC LIMIT ? OFFSET ?`
      )
      .all(limit, offset);
    const total = db
      .prepare(`SELECT COUNT(*) AS n FROM files WHERE deleted_at IS NOT NULL`)
      .get().n;
    const items = rows.map((r) => ({
      ...r,
      tags: parseTags(r.tagsJson),
      tagsJson: undefined,
    }));
    res.json({ items, total, limit, offset, ttlDays: TRASH_TTL_DAYS });
  });

  app.post('/api/trash/empty', requireAuth, csrfProtect, recentAuth, (req, res) => {
    const rows = db
      .prepare(
        `SELECT id, filename, original_name, deleted_at FROM files WHERE deleted_at IS NOT NULL`
      )
      .all();
    let cleanupPending = 0;
    let failed = 0;
    for (const row of rows) {
      // Per-item isolation: one bad row must not fail the whole request
      try {
        cleanupPending += hardDeleteFile(row.id, row).cleanupPending;
      } catch (rowErr) {
        failed += 1;
        console.warn('trash empty item:', row.id, rowErr.message);
      }
    }
    const purged = rows.length - failed;
    audit(getClientIp(req), 'trash_empty', `${purged} items${failed ? ` (${failed} failed)` : ''}`);
    res.json({ ok: true, purged, count: purged, failed, cleanupPending });
  });

  // -- Bulk ops ----------------------------------------------

  function parseIds(body) {
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    return [...new Set(ids.map((x) => String(x)).filter((id) => isUuid(id)))].slice(
      0,
      MAX_BULK
    );
  }

  app.post('/api/files/bulk-trash', requireAuth, csrfProtect, (req, res) => {
    const ids = parseIds(req.body);
    if (!ids.length) return res.status(400).json({ error: 'Tidak ada ID' });
    const stmt = db.prepare(
      `UPDATE files SET deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL`
    );
    let n = 0;
    const tx = db.transaction((list) => {
      for (const id of list) {
        const r = stmt.run(id);
        n += r.changes;
      }
    });
    tx(ids);
    audit(getClientIp(req), 'bulk_trash', `${n} files`);
    res.json({ ok: true, count: n });
  });

  app.post('/api/files/bulk-restore', requireAuth, csrfProtect, (req, res) => {
    const ids = parseIds(req.body);
    if (!ids.length) return res.status(400).json({ error: 'Tidak ada ID' });
    const stmt = db.prepare(
      `UPDATE files SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL`
    );
    let n = 0;
    const tx = db.transaction((list) => {
      for (const id of list) n += stmt.run(id).changes;
    });
    tx(ids);
    audit(getClientIp(req), 'bulk_restore', `${n} files`);
    res.json({ ok: true, count: n });
  });

  app.post('/api/files/bulk-purge', requireAuth, csrfProtect, recentAuth, (req, res) => {
    const ids = parseIds(req.body);
    if (!ids.length) return res.status(400).json({ error: 'Tidak ada ID' });
    let n = 0;
    let failed = 0;
    let cleanupPending = 0;
    for (const id of ids) {
      const row = trashedFile(id);
      if (!row) continue;
      try {
        cleanupPending += hardDeleteFile(id, row).cleanupPending;
        n += 1;
      } catch (rowErr) {
        failed += 1;
        console.warn('bulk purge item:', id, rowErr.message);
      }
    }
    audit(getClientIp(req), 'bulk_purge', `${n} files${failed ? ` (${failed} failed)` : ''}`);
    res.json({ ok: true, count: n, failed, cleanupPending });
  });

  const zipTickets = new Map();

  function zipOwnerHash(req) {
    return crypto
      .createHash('sha256')
      .update(String(req.sessionID || 'missing-session'))
      .digest('hex');
  }

  function loadZipRows(ids) {
    const rows = [];
    let totalBytes = 0;
    for (const id of ids) {
      const row = activeFile(id);
      if (!row) continue;
      const size = Number(row.size || 0);
      if (!Number.isSafeInteger(size) || size < 0) continue;
      totalBytes += size;
      if (totalBytes > MAX_BULK_ZIP_BYTES) {
        const err = new Error('Total ZIP terlalu besar (maks 2 GB)');
        err.statusCode = 413;
        throw err;
      }
      rows.push(row);
    }
    return { rows, totalBytes };
  }

  async function streamBulkZip(req, res, ids) {
    let loaded;
    try {
      loaded = loadZipRows(ids);
    } catch (err) {
      return res.status(Number(err.statusCode) || 500).json({ error: err.message });
    }
    const { rows, totalBytes } = loaded;
    if (!rows.length) return res.status(404).json({ error: 'Tidak ada file aktif' });
    if (!fileCrypto || typeof fileCrypto.createDecryptedReadStream !== 'function') {
      return res.status(503).json({ error: 'Streaming ZIP belum tersedia' });
    }

    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="vraxtal-vault-${stamp}.zip"`
    );
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    // Most payloads are pre-compressed; level 1 keeps the 1-vCPU VPS responsive.
    const archive = archiver('zip', { zlib: { level: 1 } });
    let aborted = false;
    const appendedStreams = [];
    const abort = () => {
      if (aborted || res.writableFinished) return;
      aborted = true;
      // pipe() does not destroy sources — each decrypt stream holds an fd and
      // a crypto key lease that would otherwise leak on client abort.
      for (const s of appendedStreams) {
        try {
          s.destroy();
        } catch {
          /* already closed */
        }
      }
      try {
        archive.abort();
      } catch {
        /* already closed */
      }
    };
    req.on('aborted', abort);
    res.on('close', abort);
    archive.on('warning', (err) => {
      if (err.code !== 'ENOENT') archive.emit('error', err);
    });
    // Archiver reports source/decrypt failures asynchronously.
    archive.on('error', () => {});
    const archiveFailure = new Promise((_, reject) => archive.once('error', reject));
    archive.pipe(res);

    const usedNames = new Map();
    try {
      let appended = 0;
      for (const row of rows) {
        const filePath = vaultFilePath
          ? vaultFilePath(row.filename)
          : path.join(FILES_DIR, path.basename(row.filename));
        if (!filePath || !fs.existsSync(filePath)) continue;

        let name = sanitizeOriginalName(row.original_name) || `file-${row.id}`;
        const duplicateIndex = usedNames.get(name) || 0;
        usedNames.set(name, duplicateIndex + 1);
        if (duplicateIndex > 0) {
          const ext = path.extname(name);
          name = `${path.basename(name, ext)} (${duplicateIndex})${ext}`;
        }
        if (aborted) break;
        const entryStream = fileCrypto.createDecryptedReadStream(filePath);
        appendedStreams.push(entryStream);
        archive.append(entryStream, { name });
        appended += 1;
      }
      if (!appended) {
        throw Object.assign(new Error('File tidak tersedia di disk'), { statusCode: 404 });
      }
      audit(getClientIp(req), 'bulk_zip', `${appended} files / ${totalBytes} bytes`);
      await Promise.race([archive.finalize(), archiveFailure]);
      return undefined;
    } catch (err) {
      abort();
      console.error('bulk ZIP failed:', err.message);
      if (!res.headersSent) {
        return res.status(Number(err.statusCode) || 500).json({
          error: Number(err.statusCode) < 500 ? err.message : 'ZIP gagal dibuat',
        });
      }
      if (!res.writableEnded) res.end();
      return undefined;
    }
  }

  app.post('/api/files/bulk-zip-ticket', requireAuth, csrfProtect, (req, res) => {
    const ids = parseIds(req.body);
    if (!ids.length) return res.status(400).json({ error: 'Tidak ada ID' });
    try {
      const { rows, totalBytes } = loadZipRows(ids);
      if (!rows.length) return res.status(404).json({ error: 'Tidak ada file aktif' });
      const token = crypto.randomBytes(32).toString('base64url');
      const expiresAt = Date.now() + ZIP_TICKET_TTL_MS;
      while (zipTickets.size >= MAX_ZIP_TICKETS) {
        const oldest = zipTickets.keys().next().value;
        if (!oldest) break;
        zipTickets.delete(oldest);
      }
      zipTickets.set(token, {
        ids: rows.map((row) => row.id),
        ownerHash: zipOwnerHash(req),
        expiresAt,
      });
      return res.json({
        ok: true,
        downloadUrl: `/api/files/bulk-zip-download/${token}`,
        expiresAt,
        count: rows.length,
        totalBytes,
      });
    } catch (err) {
      return res.status(Number(err.statusCode) || 500).json({
        error: Number(err.statusCode) < 500 ? err.message : 'Gagal membuat tiket ZIP',
      });
    }
  });

  app.get('/api/files/bulk-zip-download/:token', requireAuth, ah(async (req, res) => {
    if (typeof checkMediaRate === 'function' && !checkMediaRate(req, res)) return;
    const token = String(req.params.token || '');
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return res.status(404).json({ error: 'Tiket ZIP tidak valid' });
    }
    const ticket = zipTickets.get(token);
    zipTickets.delete(token);
    if (!ticket || ticket.expiresAt < Date.now() || ticket.ownerHash !== zipOwnerHash(req)) {
      return res.status(404).json({ error: 'Tiket ZIP sudah kedaluwarsa' });
    }
    return streamBulkZip(req, res, ticket.ids);
  }));

  // Older PWA builds retain this endpoint; current clients stream via a ticket.
  app.post('/api/files/bulk-zip', requireAuth, csrfProtect, ah(async (req, res) => {
    if (typeof checkMediaRate === 'function' && !checkMediaRate(req, res)) return;
    const ids = parseIds(req.body);
    if (!ids.length) return res.status(400).json({ error: 'Tidak ada ID' });
    return streamBulkZip(req, res, ids);
  }));

  setInterval(() => {
    const now = Date.now();
    for (const [token, ticket] of zipTickets) {
      if (ticket.expiresAt < now) zipTickets.delete(token);
    }
  }, ZIP_TICKET_TTL_MS).unref?.();

  // -- Tags --------------------------------------------------

  app.patch('/api/files/:id/tags', requireAuth, csrfProtect, (req, res) => {
    const id = req.params.id;
    if (!isUuid(id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = activeFile(id);
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });
    const tags = parseTags((req.body || {}).tags);
    db.prepare(`UPDATE files SET tags_json = ? WHERE id = ?`).run(tagsToJson(tags), id);
    replaceFileTags(db, id, tags);
    syncFts(id, row.original_name, row.notes || '', tags);
    audit(getClientIp(req), 'tags_update', tags.join(','), id);
    res.json({ ok: true, tags });
  });

  app.get('/api/tags', requireAuth, (_req, res) => {
    // CODE-01 / PERF-01: prefer indexed file_tags table
    try {
      const tags = listTagCounts(db);
      if (tags.length || db.prepare('SELECT COUNT(*) AS c FROM file_tags').get().c === 0) {
        return res.json({ tags });
      }
    } catch (err) {
      console.warn('file_tags list fallback:', err.message);
    }
    try {
      const rows = db
        .prepare(
          `SELECT j.value AS tag, COUNT(*) AS count
           FROM files f, json_each(IFNULL(f.tags_json, '[]')) j
           WHERE f.deleted_at IS NULL
             AND typeof(j.value) = 'text'
             AND length(trim(j.value)) > 0
           GROUP BY j.value
           ORDER BY count DESC, tag ASC
           LIMIT 200`
        )
        .all();
      return res.json({
        tags: rows.map((r) => ({ tag: String(r.tag).toLowerCase(), count: r.count })),
      });
    } catch (err) {
      console.warn('tags json_each fallback:', err.message);
    }
    const rows = db
      .prepare(
        `SELECT IFNULL(tags_json,'[]') AS tags_json FROM files WHERE deleted_at IS NULL`
      )
      .all();
    const counts = {};
    for (const r of rows) {
      for (const t of parseTags(r.tags_json)) {
        counts[t] = (counts[t] || 0) + 1;
      }
    }
    const tags = Object.entries(counts)
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    res.json({ tags });
  });

  // -- Passkey / MFA (WebAuthn) + recovery --------------------

  function normalizeRecoveryCode(value) {
    const compact = String(value || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z2-9]/g, '');
    if (!compact.startsWith('VX') || compact.length !== 18) return '';
    const body = compact.slice(2);
    return `VX-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12)}`;
  }

  function generateRecoveryCode() {
    let body = '';
    for (let i = 0; i < 16; i += 1) {
      body += RECOVERY_ALPHABET[crypto.randomInt(0, RECOVERY_ALPHABET.length)];
    }
    return normalizeRecoveryCode(`VX-${body}`);
  }

  function recoveryHash(code) {
    return crypto.createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');
  }

  async function verifyStepUpMfa(req, secrets, body) {
    const ip = getClientIp(req);
    const rate =
      typeof checkLoginRate === 'function' ? checkLoginRate(ip) : { ok: true };
    if (!rate.ok) {
      const err = new Error(rate.error || 'Terlalu banyak percobaan');
      err.statusCode = 429;
      throw err;
    }
    const password = body && body.password;
    if (!password || typeof password !== 'string') {
      const err = new Error('Password wajib diisi');
      err.statusCode = 400;
      throw err;
    }
    if (password.length > 200) {
      if (typeof recordLoginFail === 'function') recordLoginFail(ip);
      const err = new Error('Password terlalu panjang');
      err.statusCode = 400;
      throw err;
    }
    const passwordOk = await bcrypt.compare(password, secrets.passwordHash || '');
    if (!passwordOk) {
      if (typeof recordLoginFail === 'function') recordLoginFail(ip);
      const err = new Error('Password salah');
      err.statusCode = 401;
      throw err;
    }

    // Passkey removed — password (+ optional legacy TOTP) only
    if (passkey.hasLegacyTotp(secrets)) {
      const mfaRate =
        typeof checkTotpRate === 'function' ? checkTotpRate(ip) : { ok: true };
      if (!mfaRate.ok) {
        const err = new Error(mfaRate.error || 'Terlalu banyak percobaan 2FA');
        err.statusCode = 429;
        err.needTotp = true;
        throw err;
      }
      const code = String((body && (body.code || body.totp)) || '').trim();
      if (!code) {
        const err = new Error('Kode 2FA wajib');
        err.statusCode = 401;
        err.needTotp = true;
        throw err;
      }
      const totpOk = verifyAndConsumeTotp
        ? verifyAndConsumeTotp(db, secrets.totpSecret, code, { window: 1 })
        : verifyTotp(secrets.totpSecret, code, { window: 1 });
      if (!totpOk) {
        if (typeof recordLoginFail === 'function') recordLoginFail(ip);
        if (typeof recordTotpFail === 'function') recordTotpFail(ip);
        const err = new Error('Kode 2FA salah atau sudah dipakai');
        err.statusCode = 401;
        err.needTotp = true;
        throw err;
      }
      if (typeof clearLoginFails === 'function') clearLoginFails(ip);
      if (typeof clearTotpFails === 'function') clearTotpFails(ip);
      return { kind: 'totp' };
    }

    if (typeof clearLoginFails === 'function') clearLoginFails(ip);
    return { kind: 'password' };
  }

  app.get('/api/2fa/recovery-status', requireAuth, (_req, res) => {
    const secrets = getSecrets() || {};
    const codes = Array.isArray(secrets.recoveryCodes) ? secrets.recoveryCodes : [];
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      configured: codes.length > 0,
      remaining: codes.filter((entry) => entry && !entry.usedAt).length,
      total: codes.length,
      createdAt: secrets.recoveryCodesCreatedAt || null,
    });
  });

  app.post('/api/2fa/recovery-generate', requireAuth, csrfProtect, ah(async (req, res) => {
    // Recovery codes optional; generated only when TOTP already enabled
    const snapshot = getSecrets() || {};
    if (!passkey.hasLegacyTotp(snapshot)) {
      return res.status(400).json({
        error: 'Aktifkan 2FA (TOTP) dulu sebelum membuat recovery code.',
      });
    }
    let step;
    try {
      step = await verifyStepUpMfa(req, snapshot, req.body || {});
    } catch (err) {
      const status = Number(err.statusCode) || 500;
      return res.status(status).json({
        error: err.message || 'Gagal verifikasi',
        needTotp: Boolean(err.needTotp),
      });
    }
    const plainCodes = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
      plainCodes.push(generateRecoveryCode());
    }
    try {
      await mutateSecrets((current) => {
        const next = { ...current };
        next.recoveryCodes = plainCodes.map((code) => ({
          hash: recoveryHash(code),
          usedAt: null,
        }));
        next.recoveryCodesCreatedAt = new Date().toISOString();
        return next;
      });
    } catch (err) {
      const status = Number(err.statusCode) || 500;
      return res.status(status).json({
        error: status < 500 ? err.message : 'Gagal membuat recovery code',
      });
    }
    audit(getClientIp(req), '2fa_recovery_generate', step.kind || 'ok');
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      ok: true,
      codes: plainCodes,
      total: plainCodes.length,
      createdAt: new Date().toISOString(),
    });
  }));

  /** MFA status — passkey permanently off; TOTP enrollment available again (F1 audit). */
  app.get('/api/2fa/status', requireAuth, (_req, res) => {
    const s = getSecrets() || {};
    const totpOn = passkey.hasLegacyTotp(s);
    const pending = Boolean(s.totpPendingSecret);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      enabled: totpOn,
      mode: totpOn ? 'totp' : 'none',
      passkeyEnabled: false,
      passkeyCount: 0,
      passkeys: [],
      passkeyFeature: false,
      configured: totpOn,
      totpEnabled: totpOn,
      pendingSetup: pending && !totpOn,
      webauthnSupportedHint: false,
    });
  });

  function passkeyGone(res) {
    return res.status(410).json({
      error: 'Fitur passkey sudah dihapus. Pakai password + TOTP (2FA).',
      passkeyFeature: false,
    });
  }

  app.post('/api/passkey/register-options', requireAuth, csrfProtect, (_req, res) => passkeyGone(res));
  app.post('/api/passkey/register', requireAuth, csrfProtect, (_req, res) => passkeyGone(res));
  app.post('/api/passkey/remove', requireAuth, csrfProtect, (_req, res) => passkeyGone(res));
  app.post('/api/passkey/disable-all', requireAuth, csrfProtect, ah(async (req, res) => {
    // Alias: clear residual passkey rows + disable TOTP (same step-up as /api/2fa/disable)
    const body = req.body || {};
    const snapshot = getSecrets() || {};
    const hasAnything =
      (Array.isArray(snapshot.passkeys) && snapshot.passkeys.length > 0) ||
      passkey.hasLegacyTotp(snapshot) ||
      (Array.isArray(snapshot.recoveryCodes) && snapshot.recoveryCodes.length > 0);
    if (!hasAnything) {
      return res.json({ ok: true, enabled: false, passkeys: [] });
    }
    let step;
    try {
      step = await verifyStepUpMfa(req, snapshot, body);
    } catch (err) {
      const status = Number(err.statusCode) || 500;
      return res.status(status).json({
        error: err.message || 'Gagal verifikasi',
        needTotp: Boolean(err.needTotp),
      });
    }
    try {
      await mutateSecrets((current) => {
        let next = passkey.stripPasskeyFields(current);
        next = passkey.clearLegacyTotpFields(next);
        delete next.recoveryCodes;
        delete next.recoveryCodesCreatedAt;
        return next;
      });
    } catch (err) {
      const status = Number(err.statusCode) || 500;
      return res.status(status).json({
        error: status < 500 ? err.message : 'Gagal menonaktifkan MFA',
      });
    }
    audit(getClientIp(req), 'passkey_disable_all', step.kind || 'ok');
    res.json({ ok: true, enabled: false, passkeys: [] });
  }));

  // F1: re-enable TOTP enrollment (was hardcoded 410 after passkey removal)
  app.post('/api/2fa/setup', requireAuth, csrfProtect, ah(async (req, res) => {
    const s = getSecrets() || {};
    if (passkey.hasLegacyTotp(s)) {
      return res.status(400).json({
        error: '2FA sudah aktif. Nonaktifkan dulu untuk setup ulang.',
      });
    }
    // Optional step-up: require current password so stolen session alone cannot enroll MFA
    const password = (req.body || {}).password;
    if (!password || typeof password !== 'string') {
      return res.status(400).json({ error: 'Password wajib untuk setup 2FA' });
    }
    if (password.length > 200) {
      return res.status(400).json({ error: 'Password terlalu panjang' });
    }
    const ip = getClientIp(req);
    const rate = typeof checkLoginRate === 'function' ? checkLoginRate(ip) : { ok: true };
    if (!rate.ok) {
      return res.status(429).json({ error: rate.error || 'Terlalu banyak percobaan' });
    }
    const passwordOk = await bcrypt.compare(password, s.passwordHash || '');
    if (!passwordOk) {
      if (typeof recordLoginFail === 'function') recordLoginFail(ip);
      return res.status(401).json({ error: 'Password salah' });
    }
    if (typeof clearLoginFails === 'function') clearLoginFails(ip);

    const secret = generateSecret(20);
    try {
      await mutateSecrets((current) => ({
        ...current,
        totpPendingSecret: secret,
        totpPendingAt: new Date().toISOString(),
      }));
    } catch (err) {
      return res.status(500).json({ error: 'Gagal menyimpan secret 2FA' });
    }
    const url = otpauthUrl({ secret, issuer: 'VRAXTAL VAULT', account: 'owner' });
    // No qrcode dep — client shows secret for manual entry; otpauthUrl for apps that accept it
    audit(ip, '2fa_setup', 'pending');
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      ok: true,
      secret,
      otpauthUrl: url,
      qrDataUrl: '',
    });
  }));

  app.post('/api/2fa/enable', requireAuth, csrfProtect, ah(async (req, res) => {
    const s = getSecrets() || {};
    const code = String((req.body || {}).code || '').trim();
    const secret = s.totpPendingSecret || s.totpSecret;
    if (!secret) {
      return res.status(400).json({ error: 'Jalankan setup 2FA dulu' });
    }
    if (passkey.hasLegacyTotp(s) && !s.totpPendingSecret) {
      return res.status(400).json({ error: '2FA sudah aktif' });
    }
    const ip = getClientIp(req);
    const mfaRate = typeof checkTotpRate === 'function' ? checkTotpRate(ip) : { ok: true };
    if (!mfaRate.ok) {
      return res.status(429).json({ error: mfaRate.error || 'Terlalu banyak percobaan 2FA' });
    }
    const totpOk = verifyAndConsumeTotp
      ? verifyAndConsumeTotp(db, secret, code, { window: 1 })
      : verifyTotp(secret, code, { window: 1 });
    if (!totpOk) {
      if (typeof recordTotpFail === 'function') recordTotpFail(ip);
      return res.status(401).json({ error: 'Kode 2FA salah atau sudah dipakai' });
    }
    if (typeof clearTotpFails === 'function') clearTotpFails(ip);
    try {
      await mutateSecrets((current) => {
        const next = {
          ...current,
          totpSecret: secret,
          totpEnabled: true,
          totpEnabledAt: new Date().toISOString(),
        };
        delete next.totpPendingSecret;
        delete next.totpPendingAt;
        return next;
      });
    } catch {
      return res.status(500).json({ error: 'Gagal mengaktifkan 2FA' });
    }
    audit(ip, '2fa_enable', 'ok');
    res.json({ ok: true, enabled: true });
  }));

  app.post('/api/2fa/disable', requireAuth, csrfProtect, ah(async (req, res) => {
    const body = req.body || {};
    const snapshot = getSecrets() || {};
    if (
      !(Array.isArray(snapshot.passkeys) && snapshot.passkeys.length) &&
      !passkey.hasLegacyTotp(snapshot)
    ) {
      return res.json({ ok: true, enabled: false });
    }
    let step;
    try {
      step = await verifyStepUpMfa(req, snapshot, body);
    } catch (err) {
      const status = Number(err.statusCode) || 500;
      return res.status(status).json({
        error: err.message || 'Gagal verifikasi',
        needTotp: Boolean(err.needTotp),
      });
    }
    try {
      await mutateSecrets((current) => {
        let next = passkey.stripPasskeyFields(current);
        next = passkey.clearLegacyTotpFields(next);
        delete next.recoveryCodes;
        delete next.recoveryCodesCreatedAt;
        return next;
      });
    } catch (err) {
      const status = Number(err.statusCode) || 500;
      return res.status(status).json({
        error: status < 500 ? err.message : 'Gagal menonaktifkan MFA',
      });
    }
    audit(getClientIp(req), '2fa_disable', step.kind || 'ok');
    res.json({ ok: true, enabled: false });
  }));

  // -- Audit log UI ------------------------------------------

  app.get('/api/audit', requireAuth, (req, res) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const action = String(req.query.action || '').trim();
    let rows;
    let total;
    if (action) {
      rows = db
        .prepare(
          `SELECT id, ts, ip, action, detail, file_id AS fileId
           FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT ? OFFSET ?`
        )
        .all(action, limit, offset);
      total = db
        .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = ?`)
        .get(action).n;
    } else {
      rows = db
        .prepare(
          `SELECT id, ts, ip, action, detail, file_id AS fileId
           FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?`
        )
        .all(limit, offset);
      total = db.prepare(`SELECT COUNT(*) AS n FROM audit_log`).get().n;
    }
    res.json({ items: rows, total, limit, offset });
  });

  // -- 1. Encrypted Temporary Share Links -----------------------

  app.post('/api/files/:id/share', requireAuth, csrfProtect, ah(async (req, res) => {
    const fileId = req.params.id;
    const row = activeFile(fileId);
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });
    if (!fileCrypto.hasFileKey()) return res.status(503).json({ error: 'Vault tertutup' });

    const { expiresHours, maxDownloads, password } = req.body || {};
    const hours = Math.max(1, Math.min(720, parseInt(expiresHours, 10) || 24)); // 1 hour to 30 days
    const maxDl = Math.max(0, parseInt(maxDownloads, 10) || 0);
    const expiresAt = Date.now() + hours * 60 * 60 * 1000;
    const token = uuidv4().replace(/-/g, '');
    const shareId = uuidv4();

    // Create an ephemeral share key derived from token & optional password
    const fileKeyCopy = fileCrypto.getFileKeyCopy();
    if (!fileKeyCopy) return res.status(503).json({ error: 'Gagal membaca kunci file' });

    const shareSecret = password ? `${token}:${password}` : token;
    const shareKey = crypto.createHash('sha256').update(shareSecret).digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', shareKey, iv);
    const encKey = Buffer.concat([cipher.update(fileKeyCopy), cipher.final(), cipher.getAuthTag(), iv]);
    fileKeyCopy.fill(0); // Wipe memory copy

    let passwordHash = null;
    if (password && typeof password === 'string' && password.trim()) {
      passwordHash = await bcrypt.hash(password.trim(), 10);
    }

    db.prepare(`
      INSERT INTO share_links (id, file_id, token, encrypted_key, password_hash, expires_at, max_downloads, downloads_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(shareId, fileId, token, encKey.toString('hex'), passwordHash, expiresAt, maxDl, Date.now());

    audit(getClientIp(req), 'create_share_link', `file: ${fileId}, token: ${token}`);
    res.json({ ok: true, token, shareUrl: `${prefix}/share/${token}`, expiresAt });
  }));

  app.get('/api/share/:token/info', ah(async (req, res) => {
    const token = String(req.params.token || '').trim();
    const link = db.prepare('SELECT * FROM share_links WHERE token = ?').get(token);
    if (!link) return res.status(404).json({ error: 'Link berbagi tidak ditemukan atau sudah dicabut' });

    if (link.expires_at && Date.now() > link.expires_at) {
      return res.status(410).json({ error: 'Link berbagi sudah kedaluwarsa' });
    }
    if (link.max_downloads > 0 && link.downloads_count >= link.max_downloads) {
      return res.status(410).json({ error: 'Batas unduhan link telah tercapai' });
    }

    const row = activeFile(link.file_id);
    if (!row) return res.status(440).json({ error: 'File yang dibagikan sudah tidak tersedia' });

    res.json({
      ok: true,
      valid: true,
      originalName: row.original_name,
      size: row.size,
      mimeType: row.mime_type,
      hasPassword: Boolean(link.password_hash),
      expiresAt: link.expires_at,
    });
  }));

  app.post('/api/share/:token/download', ah(async (req, res) => {
    const token = String(req.params.token || '').trim();
    const { password } = req.body || {};
    const link = db.prepare('SELECT * FROM share_links WHERE token = ?').get(token);
    if (!link) return res.status(404).json({ error: 'Link tidak ditemukan' });

    if (link.expires_at && Date.now() > link.expires_at) {
      return res.status(410).json({ error: 'Link kedaluwarsa' });
    }
    if (link.max_downloads > 0 && link.downloads_count >= link.max_downloads) {
      return res.status(410).json({ error: 'Batas unduhan tercapai' });
    }

    if (link.password_hash) {
      if (!password || typeof password !== 'string') {
        return res.status(401).json({ error: 'Password link diperlukan' });
      }
      const match = await bcrypt.compare(password, link.password_hash);
      if (!match) return res.status(401).json({ error: 'Password link salah' });
    }

    const row = activeFile(link.file_id);
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });

    // Decrypt the file key for this share session
    const encBuf = Buffer.from(link.encrypted_key, 'hex');
    if (encBuf.length < 32 + 16 + 12) {
      return res.status(500).json({ error: 'Payload kunci share corrupt' });
    }
    const ciphertext = encBuf.subarray(0, 32);
    const tag = encBuf.subarray(32, 48);
    const iv = encBuf.subarray(48, 60);

    const shareSecret = link.password_hash ? `${token}:${password}` : token;
    const shareKey = crypto.createHash('sha256').update(shareSecret).digest();
    let unwrapFileKey;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', shareKey, iv);
      decipher.setAuthTag(tag);
      unwrapFileKey = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      return res.status(401).json({ error: 'Gagal mendeskripsi kunci (password salah)' });
    }

    // Increment download counter
    db.prepare('UPDATE share_links SET downloads_count = downloads_count + 1 WHERE id = ?').run(link.id);

    // Stream decrypted file payload to recipient
    const realFilePath = vaultFilePath(row.stored_filename);
    res.setHeader('Content-Type', row.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(row.original_name)}"`);
    res.setHeader('Content-Length', row.size);

    const stream = fileCrypto.createDecryptedReadStream(realFilePath, 0, row.size - 1, unwrapFileKey);
    stream.on('end', () => { unwrapFileKey.fill(0); });
    stream.on('error', () => { unwrapFileKey.fill(0); });
    stream.pipe(res);
  }));

  app.delete('/api/share/:id', requireAuth, csrfProtect, (req, res) => {
    const id = req.params.id;
    const r = db.prepare('DELETE FROM share_links WHERE id = ? OR token = ?').run(id, id);
    audit(getClientIp(req), 'revoke_share_link', id);
    res.json({ ok: true, deleted: r.changes });
  });

  // -- 2. File Versioning / Riwayat Versi ------------------------

  app.get('/api/files/:id/versions', requireAuth, (req, res) => {
    const fileId = req.params.id;
    const versions = db.prepare(`
      SELECT id, version_num AS versionNum, size, content_hash AS contentHash, created_at AS createdAt
      FROM file_versions WHERE file_id = ? ORDER BY version_num DESC
    `).all(fileId);
    res.json({ ok: true, versions });
  });

  app.post('/api/files/:id/versions/:versionId/restore', requireAuth, csrfProtect, (req, res) => {
    const { id: fileId, versionId } = req.params;
    const active = activeFile(fileId);
    const versionRow = db.prepare('SELECT * FROM file_versions WHERE id = ? AND file_id = ?').get(versionId, fileId);

    if (!active || !versionRow) {
      return res.status(404).json({ error: 'File atau versi tidak ditemukan' });
    }

    // Swap active stored_filename and size with target version
    const maxVer = db.prepare('SELECT MAX(version_num) AS m FROM file_versions WHERE file_id = ?').get(fileId).m || 0;
    const newVerNum = maxVer + 1;

    db.transaction(() => {
      db.prepare(`
        INSERT INTO file_versions (id, file_id, version_num, stored_filename, size, content_hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(uuidv4(), fileId, newVerNum, active.stored_filename, active.size, active.content_hash, Date.now());

      db.prepare(`
        UPDATE files SET stored_filename = ?, size = ?, content_hash = ? WHERE id = ?
      `).run(versionRow.stored_filename, versionRow.size, versionRow.content_hash, fileId);

      db.prepare('DELETE FROM file_versions WHERE id = ?').run(versionId);
    })();

    audit(getClientIp(req), 'restore_file_version', `file: ${fileId}, ver: ${versionRow.version_num}`);
    res.json({ ok: true });
  });

  // -- 3. Standalone Encrypted Secure Notes ---------------------

  app.post('/api/notes', requireAuth, csrfProtect, ah(async (req, res) => {
    const { title, content } = req.body || {};
    if (!title || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ error: 'Judul catatan wajib diisi' });
    }
    if (!fileCrypto.hasFileKey()) return res.status(503).json({ error: 'Vault tertutup' });

    const noteTitle = title.trim();
    const noteText = String(content || '');
    const textBuf = Buffer.from(noteText, 'utf8');

    const noteId = uuidv4();
    const storedFilename = `${noteId}.vxt`;
    const targetPath = vaultFilePath(storedFilename);

    await fileCrypto.encryptBufferToFile(textBuf, targetPath);
    const hash = crypto.createHash('sha256').update(textBuf).digest('hex');

    db.prepare(`
      INSERT INTO files (id, original_name, stored_filename, size, mime_type, kind, content_hash, tags_json, created_at)
      VALUES (?, ?, ?, ?, 'text/plain', 'note', ?, '[]', datetime('now'))
    `).run(noteId, noteTitle, storedFilename, textBuf.length, hash);

    audit(getClientIp(req), 'create_note', noteTitle);
    res.json({ ok: true, id: noteId, title: noteTitle });
  }));

  app.get('/api/notes/:id', requireAuth, ah(async (req, res) => {
    const id = req.params.id;
    const row = activeFile(id);
    if (!row || row.kind !== 'note') return res.status(404).json({ error: 'Catatan tidak ditemukan' });
    if (!fileCrypto.hasFileKey()) return res.status(503).json({ error: 'Vault tertutup' });

    const targetPath = vaultFilePath(row.stored_filename);
    const decBuf = await fileCrypto.decryptFileToBuffer(targetPath);
    const content = decBuf.toString('utf8');

    res.json({
      ok: true,
      id: row.id,
      title: row.original_name,
      content,
      createdAt: row.created_at,
    });
  }));

  app.put('/api/notes/:id', requireAuth, csrfProtect, ah(async (req, res) => {
    const id = req.params.id;
    const { title, content } = req.body || {};
    const row = activeFile(id);
    if (!row || row.kind !== 'note') return res.status(404).json({ error: 'Catatan tidak ditemukan' });
    if (!fileCrypto.hasFileKey()) return res.status(503).json({ error: 'Vault tertutup' });

    const noteTitle = title && typeof title === 'string' && title.trim() ? title.trim() : row.original_name;
    const noteText = String(content || '');
    const textBuf = Buffer.from(noteText, 'utf8');

    const targetPath = vaultFilePath(row.stored_filename);
    await fileCrypto.encryptBufferToFile(textBuf, targetPath);
    const hash = crypto.createHash('sha256').update(textBuf).digest('hex');

    db.prepare(`
      UPDATE files SET original_name = ?, size = ?, content_hash = ? WHERE id = ?
    `).run(noteTitle, textBuf.length, hash, id);

    audit(getClientIp(req), 'update_note', noteTitle);
    res.json({ ok: true, id, title: noteTitle });
  }));

  // -- 4. Storage Deduplication Analyzer -----------------------

  app.get('/api/admin/dedupe', requireAuth, (req, res) => {
    const duplicates = db.prepare(`
      SELECT content_hash AS hash, COUNT(*) AS count, SUM(size) AS totalSize, MIN(original_name) AS sampleName
      FROM files WHERE deleted_at IS NULL AND content_hash IS NOT NULL AND content_hash != ''
      GROUP BY content_hash HAVING COUNT(*) > 1 ORDER BY totalSize DESC
    `).all();

    const result = duplicates.map((item) => {
      const files = db.prepare(`
        SELECT id, original_name AS originalName, size, created_at AS createdAt
        FROM files WHERE content_hash = ? AND deleted_at IS NULL
      `).all(item.hash);
      return {
        hash: item.hash,
        count: item.count,
        totalWastedBytes: (item.count - 1) * files[0].size,
        files,
      };
    });

    res.json({ ok: true, duplicates: result });
  });

  app.post('/api/admin/dedupe/merge', requireAuth, csrfProtect, (req, res) => {
    const { hash, keepFileId } = req.body || {};
    if (!hash || !keepFileId) return res.status(400).json({ error: 'Hash dan keepFileId wajib diisi' });

    const files = db.prepare('SELECT id FROM files WHERE content_hash = ? AND deleted_at IS NULL').all(hash);
    if (!files.some((f) => f.id === keepFileId)) {
      return res.status(400).json({ error: 'keepFileId tidak valid untuk hash ini' });
    }

    let trashCount = 0;
    const stmt = db.prepare("UPDATE files SET deleted_at = datetime('now') WHERE id = ?");
    db.transaction(() => {
      for (const f of files) {
        if (f.id !== keepFileId) {
          stmt.run(f.id);
          trashCount++;
        }
      }
    })();

    audit(getClientIp(req), 'dedupe_merge', `kept ${keepFileId}, trashed ${trashCount}`);
    res.json({ ok: true, trashedCount: trashCount });
  });

  // -- PWA service worker + web app manifest ----------------

  app.get('/sw.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Service-Worker-Allowed', '/');
    res.sendFile(path.join(ROOT, 'public', 'sw.js'));
  });

  app.get('/manifest.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
    res.sendFile(path.join(ROOT, 'public', 'manifest.json'));
  });

  return ctx.sprint23;
}

module.exports = { mountSprint23 };
