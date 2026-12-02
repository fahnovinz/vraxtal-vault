'use strict';

/**
 * ARCH-01 - File list, upload, chunk, media stream routes
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const multer = require('multer');

const MAX_CHUNK_COUNT = 2048;
const UPLOAD_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DISK_RESERVE_BYTES = 256 * 1024 * 1024;

function mountFilesRoutes(app, ctx) {
  const {
    requireAuth,
    csrfProtect,
    getClientIp,
    audit,
    db,
    isUuid,
    sanitizeOriginalName,
    isAllowed,
    sniffFileMagic,
    vaultFilePath,
    FILES_DIR,
    STAGING_DIR,
    MAX_FILE_SIZE,
    MAX_FILES_PER_REQUEST,
    MAX_CHUNK_SIZE,
    quotaBytes,
    directUploadMaxBytes,
    getQuotaUsage,
    STAGING_TTL_MS,
    NOTES_MAX_LEN,
    upload,
    uploadChunk,
    stagingPath,
    readStagingMeta,
    listReceivedChunks,
    writeChunkPart,
    rmStaging,
    insertFileRecord,
    getSprintHelpers,
    fileCrypto,
    ensureThumb,
    ensureImageDerivative,
    sendFileWithRange,
    previewPathFor,
    PREVIEW_SIZE,
    PREVIEW_QUALITY,
    checkMediaRate,
    sealAndCommitUpload,
  } = ctx;

  // Idempotency receipts survive response loss and process restarts. upload_key
  // is nullable so existing rows are untouched; new uploads get one stable key.
  const fileCols = db.prepare('PRAGMA table_info(files)').all().map((c) => c.name);
  if (!fileCols.includes('upload_key')) {
    db.exec('ALTER TABLE files ADD COLUMN upload_key TEXT');
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_files_upload_key
      ON files(upload_key) WHERE upload_key IS NOT NULL;
    CREATE TABLE IF NOT EXISTS upload_receipts (
      upload_id TEXT PRIMARY KEY,
      owner_hash TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_upload_receipts_updated
      ON upload_receipts(updated_at);
  `);
  // A process restart interrupts in-memory finalizers. Keep their durable parts
  // resumable; the browser will schedule assembly again after unlock/login.
  db.prepare(
    `UPDATE upload_receipts SET status = 'receiving', updated_at = ?
     WHERE mode = 'chunked' AND status IN ('queued', 'processing')`
  ).run(Date.now());

  const uploadLocks = new Map();

  function withUploadLock(uploadId, task) {
    const previous = uploadLocks.get(uploadId) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    uploadLocks.set(uploadId, current);
    return current.finally(() => {
      if (uploadLocks.get(uploadId) === current) uploadLocks.delete(uploadId);
    });
  }

  function sessionOwnerHash(req) {
    return crypto
      .createHash('sha256')
      .update(String(req.sessionID || 'missing-session'))
      .digest('hex');
  }

  function stableJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
      return `{${Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
        .join(',')}}`;
    }
    return JSON.stringify(value);
  }

  function parseReceiptJson(value, fallback = null) {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }

  function getReceipt(uploadId) {
    return db.prepare('SELECT * FROM upload_receipts WHERE upload_id = ?').get(uploadId);
  }

  function ensureReceipt(uploadId, ownerHash, mode, meta, initialStatus = 'receiving') {
    const now = Date.now();
    const metaJson = stableJson(meta);
    db.prepare(
      `INSERT OR IGNORE INTO upload_receipts
         (upload_id, owner_hash, mode, status, meta_json, result_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(uploadId, ownerHash, mode, initialStatus, metaJson, now, now);
    const row = getReceipt(uploadId);
    if (!row || row.owner_hash !== ownerHash) {
      const err = new Error('Upload session bukan milik sesi ini');
      err.statusCode = 403;
      throw err;
    }
    if (row.mode !== mode || row.meta_json !== metaJson) {
      const err = new Error('Metadata upload berubah; mulai upload baru');
      err.statusCode = 409;
      throw err;
    }
    if (row.status === 'cancelled') {
      const err = new Error('Upload sudah dibatalkan; mulai upload baru');
      err.statusCode = 409;
      throw err;
    }
    return row;
  }

  function updateReceipt(uploadId, status, result) {
    db.prepare(
      `UPDATE upload_receipts
       SET status = ?, result_json = ?, updated_at = ?
       WHERE upload_id = ?`
    ).run(status, result === undefined ? null : JSON.stringify(result), Date.now(), uploadId);
  }

  function receiptResponse(row) {
    if (!row || row.status !== 'complete' || !row.result_json) return null;
    return parseReceiptJson(row.result_json, null);
  }

  function statFreeBytes(target) {
    try {
      const stat = fs.statfsSync(target);
      return Number(stat.bavail) * Number(stat.bsize);
    } catch {
      return null;
    }
  }

  function requireDiskHeadroom(bytesNeeded) {
    const free = statFreeBytes(STAGING_DIR);
    if (free !== null && free < bytesNeeded + DISK_RESERVE_BYTES) {
      const err = new Error('Ruang penyimpanan tidak cukup untuk menyelesaikan upload');
      err.statusCode = 507;
      throw err;
    }
  }

  let directReservation = null;
  const parseDirectUpload = upload.array('files', MAX_FILES_PER_REQUEST);
  const pendingQuota = quotaBytes && db.prepare(`
    SELECT COALESCE(SUM(json_extract(meta_json, '$.size')), 0) AS bytes, COUNT(*) AS count
    FROM upload_receipts
    WHERE mode = 'chunked' AND status IN ('receiving', 'queued', 'processing')
      AND updated_at > ? AND upload_id <> ?
  `);

  function requireQuota(bytes, count, excludingUpload = '') {
    if (!quotaBytes) return;
    const used = getQuotaUsage();
    const pending = pendingQuota.get(Date.now() - STAGING_TTL_MS, excludingUpload);
    if (used.bytes + pending.bytes + (directReservation?.bytes || 0) + bytes > quotaBytes ||
        used.count + pending.count + (directReservation?.count || 0) + count > 2000) {
      const err = new Error('Kuota drive penuh. Hapus permanen file di Sampah atau batalkan upload lain.');
      err.statusCode = 413;
      throw err;
    }
  }

  function receiveDirectUpload(req, res, next) {
    if (!quotaBytes) return parseDirectUpload(req, res, next);
    const bytes = Number(req.get('Content-Length'));
    if (!Number.isSafeInteger(bytes) || bytes < 1) {
      return res.status(411).json({ error: 'Ukuran request upload tidak tersedia.' });
    }
    if (bytes > directUploadMaxBytes + 1024 * 1024) {
      return res.status(413).json({ error: 'Gunakan upload potongan untuk file yang lebih besar.' });
    }
    if (directReservation) return res.status(429).json({ error: 'Tunggu upload langsung sebelumnya selesai.' });
    requireDiskHeadroom(bytes * 2);
    requireQuota(bytes, 0);
    const reservation = directReservation = { bytes, count: 0, processing: false };
    function release() {
      if (directReservation === reservation) directReservation = null;
    }
    res.once('close', () => { if (!reservation.processing) release(); });
    return parseDirectUpload(req, res, (err) => {
      if (err || res.destroyed) {
        for (const file of req.files || []) cleanupPath(file.path);
        release();
        if (err) next(err);
        return;
      }
      reservation.processing = true;
      req.releaseDirectReservation = release;
      next();
    });
  }

  function publicMeta(meta) {
    if (!meta) return null;
    const { ownerHash: _ownerHash, ...safe } = meta;
    return safe;
  }

  function findUploadedByKey(uploadKey) {
    return db
      .prepare(
        `SELECT id, original_name AS name, kind, size
         FROM files WHERE upload_key = ? LIMIT 1`
      )
      .get(uploadKey);
  }

  function cleanupPath(filePath) {
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (err) {
      console.warn('upload cleanup failed:', err.message);
    }
  }

  async function writeMetaAtomic(uploadId, meta) {
    const dir = stagingPath(uploadId);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const finalPath = path.join(dir, 'meta.json');
    const tmpPath = path.join(
      dir,
      `meta.${process.pid}.${crypto.randomBytes(6).toString('hex')}.json.tmp`
    );
    try {
      await fs.promises.writeFile(tmpPath, JSON.stringify(meta, null, 2), {
        flag: 'wx',
        mode: 0o600,
      });
      await fs.promises.rename(tmpPath, finalPath);
    } finally {
      try {
        await fs.promises.unlink(tmpPath);
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;
      }
    }
  }

  const finalizeQueue = [];
  const finalizeQueued = new Set();
  let finalizeActive = false;

  function validateChunkedUpload(uploadId, ownerHash) {
    const receipt = getReceipt(uploadId);
    if (!receipt || receipt.owner_hash !== ownerHash || receipt.mode !== 'chunked') {
      const err = new Error('Upload session tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    if (receipt.status === 'cancelled') {
      const err = new Error('Upload sudah dibatalkan');
      err.statusCode = 409;
      throw err;
    }
    const meta = readStagingMeta(uploadId);
    if (!meta || meta.ownerHash !== ownerHash) {
      const err = new Error('Upload session tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    const size = Number(meta.size);
    const total = Number(meta.total);
    const chunkSize = Number(meta.chunkSize);
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > MAX_FILE_SIZE ||
      !Number.isSafeInteger(total) ||
      total < 1 ||
      total > MAX_CHUNK_COUNT ||
      !Number.isSafeInteger(chunkSize) ||
      chunkSize < 1 ||
      chunkSize > MAX_CHUNK_SIZE ||
      Math.ceil(size / chunkSize) !== total
    ) {
      const err = new Error('Metadata upload tidak valid');
      err.statusCode = 400;
      throw err;
    }

    const received = listReceivedChunks(uploadId);
    const receivedSet = new Set(received);
    const missing = [];
    const partPaths = [];
    let partBytes = 0;
    for (let index = 0; index < total; index += 1) {
      if (!receivedSet.has(index)) {
        missing.push(index);
        continue;
      }
      const partPath = path.join(stagingPath(uploadId), `${index}.part`);
      const partSize = fs.statSync(partPath).size;
      const expected = Math.min(chunkSize, size - index * chunkSize);
      if (partSize !== expected) {
        const err = new Error(`Ukuran chunk ${index} tidak cocok`);
        err.statusCode = 400;
        throw err;
      }
      partPaths.push(partPath);
      partBytes += partSize;
    }
    if (missing.length) {
      const err = new Error(`Chunk belum lengkap (${received.length}/${total})`);
      err.statusCode = 400;
      err.details = { received, missing, total };
      throw err;
    }
    if (partBytes !== size) {
      const err = new Error('Total ukuran chunk tidak cocok');
      err.statusCode = 400;
      throw err;
    }
    return { receipt, meta, size, total, chunkSize, partPaths };
  }

  async function finalizeChunkedUpload(job) {
    return withUploadLock(job.uploadId, async () => {
      const { uploadId, ownerHash } = job;
      const cached = receiptResponse(getReceipt(uploadId));
      if (cached) return;

      const uploadKey = `${uploadId}:0`;
      const existing = findUploadedByKey(uploadKey);
      if (existing) {
        const body = { ok: true, ...existing, encrypted: true, replayed: true };
        updateReceipt(uploadId, 'complete', { statusCode: 200, body });
        rmStaging(uploadId);
        return;
      }

      const validated = validateChunkedUpload(uploadId, ownerHash);
      const { meta, size, partPaths } = validated;
      const originalName = sanitizeOriginalName(meta.originalName || 'file');
      const mimeType = meta.mimeType || 'application/octet-stream';
      if (!isAllowed(mimeType, originalName)) {
        const err = new Error('Format tidak didukung');
        err.statusCode = 400;
        throw err;
      }
      const sniff = sniffFileMagic(partPaths[0], mimeType, originalName);
      if (!sniff.ok) {
        rmStaging(uploadId);
        const body = { error: sniff.error || 'File tidak valid' };
        updateReceipt(uploadId, 'complete', { statusCode: 400, body });
        return;
      }

      // Parts + encrypted destination coexist. No full plaintext assembly copy.
      requireDiskHeadroom(size + Math.ceil(size / fileCrypto.DEFAULT_CHUNK) * 16 + 32);
      requireQuota(size, 1, uploadId);
      updateReceipt(uploadId, 'processing');
      const ext = path.extname(originalName).toLowerCase() || '';
      const safeExt = /^\.[a-z0-9]{1,10}$/i.test(ext) ? ext : '';
      const id = uuidv4();
      const filename = `${id}${safeExt}`;
      const dest = vaultFilePath(filename);
      if (!dest) throw new Error('invalid vault destination');

      try {
        const sealed = await fileCrypto.encryptParts(partPaths, dest, { plainSize: size });
        const kind = sniff.kind || 'document';
        insertFileRecord({
          id,
          filename,
          originalName,
          mimeType: sniff.mime || mimeType,
          size,
          kind,
          alreadySealed: true,
          contentHash: sealed.contentHash,
          uploadKey,
        });
        db.prepare(
          `UPDATE files SET upload_key = ?, content_hash = COALESCE(content_hash, ?)
           WHERE id = ?`
        ).run(uploadKey, sealed.contentHash, id);
        rmStaging(uploadId);
        audit(job.clientIp, 'upload_chunked', originalName, id);
        const body = { ok: true, id, name: originalName, kind, size, encrypted: true };
        updateReceipt(uploadId, 'complete', { statusCode: 200, body });
      } catch (err) {
        cleanupPath(dest);
        try {
          db.prepare('DELETE FROM files WHERE id = ?').run(id);
        } catch {
          /* best effort rollback */
        }
        const committed = findUploadedByKey(uploadKey);
        if (committed) {
          const body = { ok: true, ...committed, encrypted: true, replayed: true };
          updateReceipt(uploadId, 'complete', { statusCode: 200, body });
          rmStaging(uploadId);
          return;
        }
        throw err;
      }
    });
  }

  function pumpFinalizeQueue() {
    if (finalizeActive || finalizeQueue.length === 0) return;
    const job = finalizeQueue.shift();
    finalizeActive = true;
    finalizeChunkedUpload(job)
      .catch((err) => {
        console.error('upload finalize error:', err && err.message ? err.message : err);
        try {
          if (getReceipt(job.uploadId)?.status !== 'complete') {
            updateReceipt(job.uploadId, 'failed', {
              statusCode: Number(err.statusCode) || 500,
              body: { error: Number(err.statusCode) < 500 ? err.message : 'Gagal menyimpan file' },
            });
          }
        } catch (receiptErr) {
          console.error('upload finalize receipt error:', receiptErr.message);
        }
      })
      .finally(() => {
        finalizeQueued.delete(job.uploadId);
        finalizeActive = false;
        setTimeout(pumpFinalizeQueue, 30);
      });
  }

  function enqueueFinalize(job) {
    if (!finalizeQueued.has(job.uploadId)) {
      finalizeQueued.add(job.uploadId);
      finalizeQueue.push(job);
    }
    setImmediate(pumpFinalizeQueue);
  }

  const receiptCleanupTimer = setInterval(() => {
    try {
      db.prepare('DELETE FROM upload_receipts WHERE updated_at < ?').run(
        Date.now() - UPLOAD_RECEIPT_TTL_MS
      );
    } catch (err) {
      console.warn('upload receipt cleanup:', err.message);
    }
  }, 6 * 60 * 60 * 1000);
  receiptCleanupTimer.unref?.();

  function getActiveFileRow(id, cols = '*') {
    return db
      .prepare(`SELECT ${cols} FROM files WHERE id = ? AND deleted_at IS NULL`)
      .get(id);
  }

  function sprint() {
    return (typeof getSprintHelpers === 'function' && getSprintHelpers()) || null;
  }

  app.get('/api/files', requireAuth, (req, res) => {
    const kind = String(req.query.kind || '').trim();
    const q = String(req.query.q || '').trim().slice(0, 256);
    const tag = String(req.query.tag || '').trim().toLowerCase();
    const sort = String(req.query.sort || 'newest').trim();
    const pinnedOnly = String(req.query.pinned || '') === '1';
    const smart = String(req.query.smart || '').trim().toLowerCase();
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

    const where = ['deleted_at IS NULL'];
    const params = [];
    if (kind === 'photo' || kind === 'video' || kind === 'document') {
      where.push('kind = ?');
      params.push(kind);
    }
    if (pinnedOnly) {
      where.push('pinned = 1');
    }
    if (smart === 'untagged') {
      where.push('NOT EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = files.id)');
    } else if (smart === 'recent') {
      where.push(`datetime(created_at) >= datetime('now', '-30 days')`);
    } else if (smart === 'large') {
      where.push('size >= ?');
      params.push(100 * 1024 * 1024);
    }
    if (tag) {
      const cleanTag = tag.replace(/[%_"]/g, '').slice(0, 64);
      where.push(`id IN (SELECT file_id FROM file_tags WHERE tag = ?)`);
      params.push(cleanTag);
    }
    if (q) {
      let usedFts = false;
      const sh = sprint();
      if (sh && sh.ftsAvailable && sh.ftsAvailable()) {
        try {
          const ftsQuery = q
            .replace(/["']/g, ' ')
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .map((t) => `"${t.replace(/"/g, '')}"*`)
            .join(' ');
          if (ftsQuery) {
            // Validate the expression once, then let SQLite perform the join.
            // This avoids truncating search results to an arbitrary ID list.
            db.prepare(`SELECT 1 FROM files_fts WHERE files_fts MATCH ? LIMIT 1`).get(ftsQuery);
            where.push(`id IN (SELECT id FROM files_fts WHERE files_fts MATCH ?)`);
            params.push(ftsQuery);
            usedFts = true;
          }
        } catch {
          usedFts = false;
        }
      }
      if (!usedFts) {
        where.push(
          `(original_name LIKE ? ESCAPE '^' OR IFNULL(notes, '') LIKE ? ESCAPE '^' OR IFNULL(tags_json,'') LIKE ? ESCAPE '^')`
        );
        const like = `%${q.replace(/[\^%_]/g, '^$&')}%`;
        params.push(like, like, like);
      }
    }
    const clause = `WHERE ${where.join(' AND ')}`;

    let orderBy = 'pinned DESC, created_at DESC';
    if (sort === 'oldest') orderBy = 'pinned DESC, created_at ASC';
    else if (sort === 'name') orderBy = 'pinned DESC, original_name COLLATE NOCASE ASC';
    else if (sort === 'name_desc') orderBy = 'pinned DESC, original_name COLLATE NOCASE DESC';
    else if (sort === 'largest') orderBy = 'pinned DESC, size DESC';
    else if (sort === 'smallest') orderBy = 'pinned DESC, size ASC';
    else if (sort === 'newest') orderBy = 'pinned DESC, created_at DESC';

    const rows = db
      .prepare(
        `SELECT id, original_name AS name, mime_type AS mimeType, size, kind, notes,
                created_at AS createdAt, IFNULL(tags_json,'[]') AS tagsJson,
                content_hash AS contentHash, IFNULL(pinned,0) AS pinned
         FROM files ${clause} ORDER BY ${orderBy} LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    const total = db.prepare(`SELECT COUNT(*) AS n FROM files ${clause}`).get(...params).n;

    const items = rows.map((r) => {
      let tags = [];
      try {
        tags = JSON.parse(r.tagsJson || '[]');
      } catch {
        tags = [];
      }
      const mediaKind =
        r.kind === 'photo' || r.kind === 'video'
          ? r.kind
          : null;
      return {
        id: r.id,
        name: r.name,
        mimeType: r.mimeType,
        size: r.size,
        kind: r.kind,
        mediaKind,
        notes: r.notes,
        createdAt: r.createdAt,
        tags,
        contentHash: r.contentHash || null,
        pinned: Number(r.pinned) === 1,
      };
    });

    res.json({ items, total, limit, offset, sort });
  });

  app.post('/api/files/check', requireAuth, csrfProtect, (req, res) => {
    const list = Array.isArray((req.body || {}).files) ? req.body.files : [];
    if (!list.length) {
      return res.json({ ok: true, duplicates: [], unique: [] });
    }
    if (list.length > 500) {
      return res.status(400).json({ error: 'Terlalu banyak item untuk dicek' });
    }

    // CODE-C: prefer content_hash when client provides it; fallback name+size
    const findByHash = db.prepare(
      `SELECT id, original_name AS name, size, kind, created_at AS createdAt, content_hash AS contentHash
       FROM files WHERE content_hash = ? AND deleted_at IS NULL
       ORDER BY created_at DESC LIMIT 1`
    );
    const findByNameSize = db.prepare(
      `SELECT id, original_name AS name, size, kind, created_at AS createdAt, content_hash AS contentHash
       FROM files WHERE original_name = ? AND size = ? AND deleted_at IS NULL
       ORDER BY created_at DESC LIMIT 1`
    );

    const duplicates = [];
    const unique = [];

    for (const item of list) {
      const name = String(item?.name || '').trim();
      const size = Number(item?.size);
      const hash = item?.contentHash || item?.hash || null;
      if (!name || !Number.isFinite(size) || size < 0) continue;
      let hit = null;
      if (hash && String(hash).length >= 32) {
        hit = findByHash.get(String(hash));
      }
      if (!hit) {
        hit = findByNameSize.get(name, size);
      }
      if (hit) {
        duplicates.push({
          name,
          size,
          id: hit.id,
          kind: hit.kind,
          createdAt: hit.createdAt,
          match: hit.contentHash && hash && hit.contentHash === hash ? 'hash' : 'name+size',
        });
      } else {
        unique.push({ name, size });
      }
    }

    res.json({
      ok: true,
      duplicates,
      unique,
      duplicateCount: duplicates.length,
      uniqueCount: unique.length,
    });
  });

  // FITUR-01: rename
  app.patch('/api/files/:id/rename', requireAuth, csrfProtect, (req, res) => {
    const id = req.params.id;
    if (!isUuid(id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = getActiveFileRow(id, 'id, original_name, notes, tags_json');
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });
    const requestedName = String(req.body?.name || '').trim();
    if (!requestedName) return res.status(400).json({ error: 'Nama tidak valid' });
    const newName = sanitizeOriginalName(requestedName);
    if (newName === row.original_name) {
      return res.json({ ok: true, name: newName, unchanged: true });
    }
    db.prepare('UPDATE files SET original_name = ? WHERE id = ?').run(newName, id);
    const sh = sprint();
    if (sh && sh.syncFts) {
      let tags = [];
      try {
        tags = JSON.parse(row.tags_json || '[]');
      } catch {
        tags = [];
      }
      sh.syncFts(id, newName, row.notes || '', tags);
    }
    audit(getClientIp(req), 'rename', `${row.original_name} → ${newName}`, id);
    res.json({ ok: true, name: newName });
  });

  // FITUR-05: pin / unpin
  app.patch('/api/files/:id/pin', requireAuth, csrfProtect, (req, res) => {
    const id = req.params.id;
    if (!isUuid(id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = getActiveFileRow(id, 'id, original_name, pinned');
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });
    const pinned = req.body?.pinned === true || req.body?.pinned === 1 || req.body?.pinned === '1';
    db.prepare('UPDATE files SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, id);
    audit(getClientIp(req), pinned ? 'pin' : 'unpin', row.original_name || '', id);
    res.json({ ok: true, pinned });
  });

  app.post(
    '/api/files',
    requireAuth,
    csrfProtect,
    receiveDirectUpload,
    async (req, res) => {
      const files = req.files || [];
      if (!files.length) {
        req.releaseDirectReservation?.();
        return res.status(400).json({ error: 'Tidak ada file yang diupload' });
      }
      if (quotaBytes) {
        try {
          requireQuota(0, files.length);
          directReservation.count = files.length;
        } catch (err) {
          req.releaseDirectReservation?.();
          for (const file of files) cleanupPath(file.path);
          return res.status(err.statusCode || 500).json({ error: err.message });
        }
      }

      const suppliedUploadId = String(
        req.body?.uploadId || req.get('X-Upload-Id') || ''
      ).trim();
      const uploadId = suppliedUploadId || uuidv4();
      if (!isUuid(uploadId)) {
        req.releaseDirectReservation?.();
        for (const file of files) {
          cleanupPath(path.join(STAGING_DIR, path.basename(file.filename || '')));
        }
        return res.status(400).json({ error: 'uploadId tidak valid' });
      }

      const meta = {
        files: files.map((file) => ({
          name: sanitizeOriginalName(file.originalname),
          size: Number(file.size),
          mimeType: String(file.mimetype || 'application/octet-stream'),
        })),
        fingerprint: String(req.body?.fingerprint || '').slice(0, 256),
      };
      const ownerHash = sessionOwnerHash(req);

      try {
        return await withUploadLock(uploadId, async () => {
          let receipt = ensureReceipt(uploadId, ownerHash, 'direct', meta, 'processing');
          const cached = receiptResponse(receipt);
          if (cached) {
            for (const file of files) {
              cleanupPath(path.join(STAGING_DIR, path.basename(file.filename || '')));
            }
            return res.status(cached.statusCode || 200).json({
              ...cached.body,
              replayed: true,
            });
          }
          updateReceipt(uploadId, 'processing');

          const totalBytes = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
          if (totalBytes > MAX_FILE_SIZE * MAX_FILES_PER_REQUEST) {
            const err = new Error('Total ukuran upload tidak valid');
            err.statusCode = 413;
            throw err;
          }
          requireDiskHeadroom(totalBytes);

          const uploaded = [];
          const rejected = [];
          for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
            const file = files[fileIndex];
            const safeName = sanitizeOriginalName(file.originalname);
            const stagingFile = path.join(STAGING_DIR, path.basename(file.filename));
            const destPath = vaultFilePath(file.filename);
            const uploadKey = `${uploadId}:${fileIndex}`;
            const existing = findUploadedByKey(uploadKey);
            if (existing) {
              cleanupPath(stagingFile);
              uploaded.push({
                ...existing,
                encrypted: true,
                replayed: true,
              });
              continue;
            }
            if (!destPath || !fs.existsSync(stagingFile)) {
              cleanupPath(stagingFile);
              rejected.push({ name: safeName, error: 'File staging tidak tersedia' });
              continue;
            }
            const sniff = sniffFileMagic(
              stagingFile,
              file.mimetype || 'application/octet-stream',
              safeName
            );
            if (!sniff.ok) {
              cleanupPath(stagingFile);
              rejected.push({ name: safeName, error: sniff.error });
              continue;
            }
            try {
              if (typeof sealAndCommitUpload === 'function') {
                await sealAndCommitUpload(stagingFile, destPath);
              } else {
                if (!fileCrypto.hasFileKey()) throw new Error('vault key unavailable');
                if (!fileCrypto.isEncryptedFile(stagingFile)) {
                  await fileCrypto.encryptFileInPlace(stagingFile);
                }
                fs.renameSync(stagingFile, destPath);
              }
            } catch (err) {
              console.warn('seal/commit upload failed:', safeName, err.message);
              cleanupPath(stagingFile);
              cleanupPath(destPath);
              rejected.push({ name: safeName, error: 'Gagal mengamankan file' });
              continue;
            }

            const id = uuidv4();
            const kind = sniff.kind || 'document';
            try {
              insertFileRecord({
                id,
                filename: file.filename,
                originalName: safeName,
                mimeType: sniff.mime || file.mimetype || 'application/octet-stream',
                size: file.size,
                kind,
                alreadySealed: true,
                uploadKey,
              });
              // Compatibility with an older insert helper during rolling deploy.
              db.prepare(
                'UPDATE files SET upload_key = ? WHERE id = ? AND upload_key IS NULL'
              ).run(uploadKey, id);
              uploaded.push({ id, name: safeName, kind, size: file.size, encrypted: true });
              audit(getClientIp(req), 'upload', safeName, id);
            } catch (err) {
              console.warn('upload metadata commit failed:', safeName, err.message);
              try {
                db.prepare('DELETE FROM files WHERE id = ?').run(id);
              } catch {
                /* best effort rollback */
              }
              cleanupPath(destPath);
              const committed = findUploadedByKey(uploadKey);
              if (committed) {
                uploaded.push({ ...committed, encrypted: true, replayed: true });
              } else {
                rejected.push({ name: safeName, error: 'Gagal menyimpan metadata file' });
              }
            }
          }

          const body = uploaded.length
            ? {
                ok: true,
                uploadId,
                uploaded,
                rejected,
                encryption: true,
              }
            : {
                error: rejected[0]?.error || 'Upload ditolak',
                uploadId,
                rejected,
              };
          const statusCode = uploaded.length ? 200 : 400;
          updateReceipt(uploadId, 'complete', { statusCode, body });
          return res.status(statusCode).json(body);
        });
      } catch (err) {
        for (const file of files) {
          cleanupPath(path.join(STAGING_DIR, path.basename(file.filename || '')));
        }
        try {
          if (getReceipt(uploadId)?.status !== 'complete') updateReceipt(uploadId, 'failed');
        } catch {
          /* receipt may not have been created */
        }
        const status = Number(err.statusCode) || 500;
        if (status >= 500) console.error('direct upload error:', err.message);
        return res.status(status).json({
          error: status >= 500 ? 'Gagal memproses upload' : err.message,
          uploadId,
        });
      } finally {
        req.releaseDirectReservation?.();
      }
    }
  );

  app.post('/api/files/chunk', requireAuth, csrfProtect, (req, res) => {
    uploadChunk.single('chunk')(req, res, (err) => {
      if (err) {
        const msg =
          err instanceof multer.MulterError
            ? err.code === 'LIMIT_FILE_SIZE'
              ? `Chunk terlalu besar (maks ${Math.round(MAX_CHUNK_SIZE / (1024 * 1024))} MB)`
              : err.message
            : err.message || 'Chunk gagal';
        return res.status(400).json({ error: msg });
      }

      (async () => {
        try {
          const uploadId = String(req.body.uploadId || '');
          const index = Number(req.body.index);
          const total = Number(req.body.total);
          const originalName = sanitizeOriginalName(req.body.originalName || 'file');
          const mimeType = String(req.body.mimeType || 'application/octet-stream');
          const size = Number(req.body.size);

          if (!isUuid(uploadId)) return res.status(400).json({ error: 'uploadId tidak valid' });
          if (
            !Number.isSafeInteger(index) ||
            !Number.isSafeInteger(total) ||
            total < 1 ||
            total > MAX_CHUNK_COUNT ||
            index < 0 ||
            index >= total
          ) {
            return res.status(400).json({ error: 'index/total chunk tidak valid' });
          }
          if (!Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_SIZE) {
            return res.status(400).json({
              error: `Ukuran file tidak valid (maks ${Math.round(MAX_FILE_SIZE / (1024 * 1024))} MB)`,
            });
          }
          if (!isAllowed(mimeType, originalName)) {
            return res.status(400).json({ error: 'Format tidak didukung' });
          }
          if (!req.file || !req.file.buffer) return res.status(400).json({ error: 'Chunk kosong' });

          // PERF: validate + write part outside global serial lock when possible.
          // Lock only around first-meta init / receipt create so parallel chunks fill the tunnel.
          const ownerHash = sessionOwnerHash(req);
          const rawChunkSize = Number(req.body.chunkSize);
          let currentMeta = readStagingMeta(uploadId);
          const chunkSize = Number.isSafeInteger(rawChunkSize) && rawChunkSize > 0
            ? rawChunkSize
            : Number(currentMeta?.chunkSize) || (index === 0 ? req.file.buffer.length : 0);
          if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_CHUNK_SIZE) {
            return res.status(400).json({ error: 'chunkSize tidak valid' });
          }
          const expectedTotal = Math.ceil(size / chunkSize);
          if (expectedTotal !== total) {
            return res.status(400).json({ error: 'total chunk tidak cocok dengan ukuran file' });
          }
          const expectedLength = Math.min(chunkSize, size - index * chunkSize);
          if (expectedLength < 1 || req.file.buffer.length !== expectedLength) {
            return res.status(400).json({ error: 'Panjang chunk tidak sesuai metadata' });
          }

          const receiptMeta = {
            originalName,
            mimeType,
            size,
            total,
            chunkSize,
            lastModified: Number.isSafeInteger(Number(req.body.lastModified))
              ? Number(req.body.lastModified)
              : 0,
            fingerprint: String(req.body.fingerprint || '').slice(0, 256),
          };

          // Init receipt + first meta under lock once; later chunks write parts in parallel.
          const early = await withUploadLock(uploadId, async () => {
            currentMeta = readStagingMeta(uploadId);
            const existing = getReceipt(uploadId);
            const expiredReservation = existing?.status === 'receiving' && existing.updated_at <= Date.now() - STAGING_TTL_MS;
            if (quotaBytes && (!existing || expiredReservation)) {
              requireQuota(size, 1, uploadId);
            }
            const receipt = ensureReceipt(uploadId, ownerHash, 'chunked', receiptMeta);
            if (quotaBytes && expiredReservation) updateReceipt(uploadId, 'receiving');
            const cached = receiptResponse(receipt);
            if (cached) return { cached: cached.body };
            if (receipt.status === 'queued' || receipt.status === 'processing') {
              return { processing: true, status: receipt.status };
            }

            if (currentMeta) {
              const immutable = {
                originalName: currentMeta.originalName,
                mimeType: currentMeta.mimeType,
                size: currentMeta.size,
                total: currentMeta.total,
                chunkSize: currentMeta.chunkSize,
                lastModified: currentMeta.lastModified || 0,
                fingerprint: currentMeta.fingerprint || '',
              };
              if (
                currentMeta.ownerHash !== ownerHash ||
                stableJson(immutable) !== stableJson(receiptMeta)
              ) {
                const conflict = new Error('Metadata upload berubah; mulai upload baru');
                conflict.statusCode = currentMeta.ownerHash !== ownerHash ? 403 : 409;
                throw conflict;
              }
              // Meta already exists — leave lock quickly so other chunks can proceed.
              return { ready: true, createdAt: currentMeta.createdAt };
            }

            // First writer: reserve disk + create meta.
            requireDiskHeadroom(size * 2);
            const meta = {
              uploadId,
              ...receiptMeta,
              ownerHash,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            await writeMetaAtomic(uploadId, meta);
            currentMeta = meta;
            updateReceipt(uploadId, 'receiving');
            return { ready: true, createdAt: meta.createdAt };
          });

          if (early && early.cached) {
            return res.json({
              ok: true,
              uploadId,
              complete: true,
              committed: true,
              result: early.cached,
            });
          }
          if (early && early.processing) {
            return res.status(202).json({
              ok: true,
              uploadId,
              complete: true,
              processing: true,
              status: early.status,
            });
          }

          requireDiskHeadroom(req.file.buffer.length);
          const dir = stagingPath(uploadId);
          // Parallel-safe: each index writes its own .part file (no global lock held).
          try {
            await writeChunkPart(dir, index, req.file.buffer);
          } catch (writeErr) {
            // A racing cancel removes the staging dir mid-write (ENOENT) —
            // that is a 409 conflict, not a 500.
            if (writeErr && writeErr.code === 'ENOENT') {
              const cancelled = new Error('Upload sudah dibatalkan');
              cancelled.statusCode = 409;
              throw cancelled;
            }
            throw writeErr;
          }

          const liveReceipt = getReceipt(uploadId);
          if (
            liveReceipt &&
            liveReceipt.owner_hash === ownerHash &&
            (liveReceipt.status === 'queued' || liveReceipt.status === 'processing')
          ) {
            return res.status(202).json({
              ok: true,
              uploadId,
              complete: true,
              processing: true,
              status: liveReceipt.status,
            });
          }
          if (
            !liveReceipt ||
            liveReceipt.owner_hash !== ownerHash ||
            liveReceipt.status !== 'receiving'
          ) {
            cleanupPath(path.join(dir, `${index}.part`));
            const cancelled = new Error('Upload sudah dibatalkan');
            cancelled.statusCode = 409;
            throw cancelled;
          }

          // Cheap received list (readdir) — skip per-part statSync which was O(n) every chunk.
          const received = listReceivedChunks(uploadId);
          const lastSize = size - (total - 1) * chunkSize;
          const fullParts = Math.max(0, received.length - (received.indexOf(total - 1) >= 0 ? 1 : 0));
          const receivedBytes = Math.min(
            size,
            fullParts * chunkSize + (received.indexOf(total - 1) >= 0 ? lastSize : 0)
          );
          // Touch meta occasionally so resume stays fresh (not every chunk).
          if (index === 0 || index === total - 1 || index % 8 === 0) {
            const meta = {
              uploadId,
              ...receiptMeta,
              ownerHash,
              createdAt: (early && early.createdAt) || currentMeta?.createdAt || new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            await withUploadLock(uploadId, async () => {
              const current = getReceipt(uploadId);
              if (!current || current.owner_hash !== ownerHash || current.status !== 'receiving') {
                const cancelled = new Error('Upload sudah dibatalkan');
                cancelled.statusCode = 409;
                throw cancelled;
              }
              await writeMetaAtomic(uploadId, meta);
              updateReceipt(uploadId, 'receiving');
            });
          }

          return res.json({
            ok: true,
            uploadId,
            index,
            received,
            receivedBytes,
            total,
            complete: received.length === total,
          });
        } catch (e) {
          const status = Number(e.statusCode) || 500;
          if (status >= 500) console.error('chunk error', e);
          if (!res.headersSent) {
            res.status(status).json({ error: status >= 500 ? 'Gagal menyimpan chunk' : e.message });
          }
        }
      })();
    });
  });

  app.get('/api/files/chunk-status/:uploadId', requireAuth, (req, res) => {
    const uploadId = req.params.uploadId;
    if (!isUuid(uploadId)) return res.status(400).json({ error: 'uploadId tidak valid' });
    const receipt = getReceipt(uploadId);
    const ownerHash = sessionOwnerHash(req);
    if (receipt && receipt.owner_hash !== ownerHash) {
      return res.status(404).json({ error: 'Upload session tidak ditemukan' });
    }
    const cached = receiptResponse(receipt);
    if (cached) {
      if (Number(cached.statusCode) >= 400) {
        return res.json({
          ok: false,
          exists: false,
          uploadId,
          status: 'failed',
          failed: true,
          error: cached.body?.error || 'Upload ditolak',
        });
      }
      return res.json({
        ok: true,
        exists: false,
        uploadId,
        received: [],
        total: 0,
        complete: true,
        committed: true,
        result: cached.body,
      });
    }
    if (receipt?.status === 'cancelled') {
      return res.json({ ok: true, exists: false, cancelled: true, received: [], total: 0 });
    }
    if (receipt?.status === 'failed') {
      const failure = parseReceiptJson(receipt.result_json, null);
      return res.json({
        ok: false,
        exists: true,
        uploadId,
        status: 'failed',
        failed: true,
        error: failure?.body?.error || 'Gagal menyimpan file',
      });
    }
    const meta = readStagingMeta(uploadId);
    if (!meta) return res.json({ ok: true, exists: false, received: [], total: 0 });
    if (meta.ownerHash !== ownerHash) {
      return res.status(404).json({ error: 'Upload session tidak ditemukan' });
    }
    const received = listReceivedChunks(uploadId);
    res.json({
      ok: true,
      exists: true,
      uploadId,
      meta: publicMeta(meta),
      received,
      total: meta.total,
      complete: received.length >= meta.total,
      status: receipt?.status || 'receiving',
      processing: receipt?.status === 'queued' || receipt?.status === 'processing',
    });
  });

  app.post('/api/files/assemble', requireAuth, csrfProtect, async (req, res) => {
    const uploadId = String((req.body || {}).uploadId || '');
    try {
      if (!isUuid(uploadId)) return res.status(400).json({ error: 'uploadId tidak valid' });
      return await withUploadLock(uploadId, async () => {
        const ownerHash = sessionOwnerHash(req);
        const receipt = getReceipt(uploadId);
        if (!receipt || receipt.owner_hash !== ownerHash || receipt.mode !== 'chunked') {
          return res.status(404).json({ error: 'Upload session tidak ditemukan' });
        }
        if (receipt.status === 'cancelled') {
          return res.status(409).json({ error: 'Upload sudah dibatalkan' });
        }
        const cached = receiptResponse(receipt);
        if (cached) {
          return res.status(cached.statusCode || 200).json({ ...cached.body, replayed: true });
        }
        if (receipt.status === 'queued' || receipt.status === 'processing') {
          return res.status(202).json({
            ok: true,
            accepted: true,
            uploadId,
            status: receipt.status,
          });
        }

        const uploadKey = `${uploadId}:0`;
        const existing = findUploadedByKey(uploadKey);
        if (existing) {
          const body = { ok: true, ...existing, encrypted: true, replayed: true };
          updateReceipt(uploadId, 'complete', { statusCode: 200, body });
          rmStaging(uploadId);
          return res.json(body);
        }
        validateChunkedUpload(uploadId, ownerHash);
        updateReceipt(uploadId, 'queued');
        enqueueFinalize({ uploadId, ownerHash, clientIp: getClientIp(req) });
        return res.status(202).json({
          ok: true,
          accepted: true,
          uploadId,
          status: 'queued',
        });
      });
    } catch (e) {
      if (Number(e.statusCode) >= 500 || !e.statusCode) console.error('assemble enqueue error', e);
      if (!res.headersSent) {
        const status = Number(e.statusCode) || 500;
        res.status(status).json({
          error: status >= 500 ? 'Gagal menjadwalkan penyimpanan file' : e.message,
          ...(e.details || {}),
        });
      }
    }
  });

  app.delete('/api/files/chunk/:uploadId', requireAuth, csrfProtect, async (req, res) => {
    const uploadId = req.params.uploadId;
    if (!isUuid(uploadId)) return res.status(400).json({ error: 'uploadId tidak valid' });
    try {
      return await withUploadLock(uploadId, async () => {
        const receipt = getReceipt(uploadId);
        if (receipt && receipt.owner_hash !== sessionOwnerHash(req)) {
          return res.status(404).json({ error: 'Upload session tidak ditemukan' });
        }
        if (receipt?.status === 'complete') {
          return res.status(409).json({ error: 'Upload sudah selesai' });
        }
        rmStaging(uploadId);
        if (receipt) updateReceipt(uploadId, 'cancelled');
        return res.json({ ok: true });
      });
    } catch (err) {
      console.error('cancel upload error:', err.message);
      return res.status(500).json({ error: 'Gagal membatalkan upload' });
    }
  });

  app.get('/api/files/:id/download', requireAuth, (req, res) => {
    if (!checkMediaRate(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = getActiveFileRow(req.params.id, 'filename, original_name, mime_type');
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });
    const filePath = vaultFilePath(row.filename);
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File hilang di disk' });
    }
    return sendFileWithRange(req, res, filePath, row.mime_type, {
      disposition: 'attachment',
      filename: row.original_name,
      cache: 'private, no-cache',
    });
  });

  // Media stream opts: progressive play over CF tunnel (ALL-IN latency).
  // Larger range/chunk = fewer RTT + decrypt setup → less buffering/frame drop.
  // Cap still bounded so one swipe-abort cannot pin hundreds of MB decrypt.
  const videoStreamOpts = {
    streamChunkSize: 2 * 1024 * 1024,
    streamHighWaterMark: 8 * 1024 * 1024,
    maxRangeBytes: 16 * 1024 * 1024,
    yieldEveryBytes: 8 * 1024 * 1024,
  };
  // UUID-keyed derivatives are immutable for a given id; private browser cache helps grid scroll
  const derivativeCache = 'private, max-age=604800, immutable';

  function resolveMediaKind(row) {
    if (!row) return null;
    if (row.kind === 'photo' || row.kind === 'video') return row.kind;
    if (String(row.mime_type || '').startsWith('video/')) return 'video';
    if (String(row.mime_type || '').startsWith('image/')) return 'photo';
    return null;
  }

  app.get('/api/files/:id/view', requireAuth, (req, res) => {
    if (!checkMediaRate(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = getActiveFileRow(req.params.id, 'filename, original_name, mime_type, kind');
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });
    const filePath = vaultFilePath(row.filename);
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File hilang di disk' });
    }
    const mediaKind = resolveMediaKind(row);
    const isVideo = mediaKind === 'video' || String(row.mime_type || '').startsWith('video/');
    return sendFileWithRange(req, res, filePath, row.mime_type, {
      disposition: 'inline',
      filename: row.original_name,
      // short private cache helps scrub/replay within session without disk leak long-term
      cache: isVideo ? 'private, max-age=600' : 'private, no-store',
      ...(isVideo ? videoStreamOpts : {}),
    });
  });

  app.get('/api/files/:id/preview', requireAuth, async (req, res) => {
    if (!checkMediaRate(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = getActiveFileRow(req.params.id, 'filename, original_name, mime_type, kind');
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });
    const filePath = vaultFilePath(row.filename);
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File hilang di disk' });
    }

    const mediaKind = resolveMediaKind(row);
    if (mediaKind === 'video') {
      return sendFileWithRange(req, res, filePath, row.mime_type, {
        disposition: 'inline',
        filename: row.original_name,
        cache: 'private, max-age=600',
        ...videoStreamOpts,
      });
    }

    if (mediaKind !== 'photo') {
      return res.status(400).json({ error: 'Preview hanya untuk foto/video' });
    }

    try {
      const out = previewPathFor(req.params.id);
      await ensureImageDerivative(filePath, out, PREVIEW_SIZE, PREVIEW_QUALITY);
      return sendFileWithRange(req, res, out, 'image/jpeg', {
        disposition: 'inline',
        filename: path.basename(row.original_name, path.extname(row.original_name)) + '-preview.jpg',
        cache: derivativeCache,
      });
    } catch (err) {
      console.warn('Preview gagal, fallback original:', err.message);
      return sendFileWithRange(req, res, filePath, row.mime_type, {
        disposition: 'inline',
        filename: row.original_name,
        cache: 'private, no-store',
      });
    }
  });

  app.get('/api/files/:id/thumb', requireAuth, async (req, res) => {
    if (!checkMediaRate(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = db
      .prepare(
        'SELECT filename, kind, mime_type, original_name FROM files WHERE id = ? AND deleted_at IS NULL'
      )
      .get(req.params.id);
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });

    const mediaKind = resolveMediaKind(row);
    if (mediaKind !== 'photo' && mediaKind !== 'video') {
      return res.status(404).json({ error: 'Thumbnail tidak tersedia' });
    }

    const filePath = vaultFilePath(row.filename);
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File hilang di disk' });
    }

    try {
      const out = await ensureThumb(
        req.params.id,
        row.kind,
        filePath,
        row.mime_type,
        row.original_name
      );
      if (!out || !fs.existsSync(out)) {
        return res.status(404).json({ error: 'Thumbnail gagal dibuat' });
      }
      return sendFileWithRange(req, res, out, 'image/jpeg', {
        disposition: 'inline',
        filename: `${req.params.id}.jpg`,
        cache: derivativeCache,
      });
    } catch (err) {
      console.warn('Thumb on-demand gagal:', req.params.id, err.message);
      return res.status(404).json({ error: 'Thumbnail gagal dibuat' });
    }
  });

  app.patch('/api/files/:id', requireAuth, csrfProtect, (req, res) => {
    // F7: same isUuid guard as other file endpoints
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = getActiveFileRow(req.params.id, 'id, original_name, notes, tags_json');
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });
    let notes = String((req.body || {}).notes || '');
    if (notes.length > NOTES_MAX_LEN) {
      return res.status(400).json({ error: `Notes maksimal ${NOTES_MAX_LEN} karakter` });
    }
    db.prepare('UPDATE files SET notes = ? WHERE id = ?').run(notes, req.params.id);
    const sh = sprint();
    if (sh && sh.syncFts) {
      let tags = [];
      try {
        tags = JSON.parse(row.tags_json || '[]');
      } catch {
        tags = [];
      }
      sh.syncFts(req.params.id, row.original_name, notes, tags);
    }
    res.json({ ok: true });
  });

  app.delete('/api/files/:id', requireAuth, csrfProtect, (req, res) => {
    const id = req.params.id;
    if (!isUuid(id)) return res.status(400).json({ error: 'ID tidak valid' });
    const row = getActiveFileRow(id, 'filename, original_name, kind');
    if (!row) return res.status(404).json({ error: 'File tidak ditemukan' });

    db.prepare(`UPDATE files SET deleted_at = datetime('now') WHERE id = ?`).run(id);
    audit(getClientIp(req), 'trash', row.original_name || '', id);
    res.json({ ok: true, trashed: true });
  });
}

module.exports = { mountFilesRoutes };
