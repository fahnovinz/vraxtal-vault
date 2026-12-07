'use strict';

/**
 * At-rest encryption for vault files (AES-256-GCM, chunked).
 *
 * Both versions use a 32-byte header (magic, version, reserved bytes,
 * chunk size, plaintext size, and a 12-byte file nonce). VXT2 has a
 * 16-byte GCM tag immediately after the header and derives a separate
 * AES key for each file. The header tag uses the reserved last IV.
 * Each payload chunk is followed by its own 16-byte GCM tag.
 * VXT1 remains readable with its original key and 32-byte header.
 *
 * Range reads decrypt only needed chunks (video scrub stays workable).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const LEGACY_MAGIC = Buffer.from('VXT1');
const MAGIC = Buffer.from('VXT2');
const VERSION = 2;
const HEADER_BYTES = 32;
const TAG_SIZE = 16;
const HEADER_SIZE = HEADER_BYTES + TAG_SIZE;
const HEADER_IV_INDEX = 0xffffffff;
const DEFAULT_CHUNK = 1024 * 1024; // 1 MiB plain per chunk

function createFileCrypto() {
  let _key = null; // Buffer 32
  let _keyGeneration = null;
  let _keySetAt = 0;
  let _activeKeyLeases = 0;
  const _idleWaiters = new Set();

  function newKeyGeneration() {
    return `${process.pid}-${crypto.randomBytes(16).toString('hex')}`;
  }

  function notifyIdleWaiters() {
    if (_activeKeyLeases !== 0) return;
    for (const resolve of _idleWaiters) resolve(true);
    _idleWaiters.clear();
  }

  function setFileKey(keyBuf) {
    if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
      throw new Error('file encryption key must be 32 bytes');
    }
    if (_key && crypto.timingSafeEqual(_key, keyBuf)) {
      _keySetAt = Date.now();
      return _keyGeneration;
    }
    if (_key) _key.fill(0);
    _key = Buffer.from(keyBuf); // copy
    _keyGeneration = newKeyGeneration();
    _keySetAt = Date.now();
    return _keyGeneration;
  }

  function clearFileKey(expectedGeneration) {
    if (
      expectedGeneration !== undefined &&
      expectedGeneration !== null &&
      expectedGeneration !== _keyGeneration
    ) {
      return false;
    }
    if (_key) {
      _key.fill(0);
      _key = null;
    }
    _keyGeneration = null;
    _keySetAt = 0;
    return true;
  }

  function hasFileKey() {
    return Boolean(_key && _key.length === 32);
  }

  /** Returns a copy of the 32-byte key (for re-wrap). */
  function getFileKeyCopy() {
    if (!hasFileKey()) return null;
    return Buffer.from(_key);
  }

  function getKeyGeneration() {
    return hasFileKey() ? _keyGeneration : null;
  }

  function getKeySetAt() {
    return hasFileKey() ? _keySetAt : 0;
  }

  /**
   * Snapshot the current key for one complete operation. Clearing the process key
   * never zeroes an in-flight snapshot; release() always wipes that snapshot.
   */
  function acquireKeyLease() {
    if (!hasFileKey()) throw new Error('File encryption key not configured (vault locked)');
    const key = Buffer.from(_key);
    const generation = _keyGeneration;
    let released = false;
    _activeKeyLeases += 1;
    return {
      key,
      generation,
      isCurrent() {
        return hasFileKey() && _keyGeneration === generation;
      },
      matchesCurrentKey() {
        return !hasFileKey() || crypto.timingSafeEqual(_key, key);
      },
      release() {
        if (released) return;
        released = true;
        key.fill(0);
        _activeKeyLeases = Math.max(0, _activeKeyLeases - 1);
        notifyIdleWaiters();
      },
    };
  }

  function getActiveKeyLeaseCount() {
    return _activeKeyLeases;
  }

  function waitForIdle(timeoutMs = 30000) {
    if (_activeKeyLeases === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer = null;
      const finish = (idle) => {
        if (timer) clearTimeout(timer);
        _idleWaiters.delete(onIdle);
        resolve(idle);
      };
      const onIdle = () => finish(true);
      _idleWaiters.add(onIdle);
      timer = setTimeout(() => finish(false), Math.max(1, Number(timeoutMs) || 30000));
      timer.unref?.();
    });
  }

  /** Parse 64-char hex dataKey (or longer) -> 32-byte key. */
  function keyFromDataKeyHex(hex) {
    const h = String(hex || '').replace(/\s/g, '');
    if (!/^[0-9a-fA-F]{64,}$/.test(h)) {
      throw new Error('dataKey invalid (need ≥64 hex chars)');
    }
    return Buffer.from(h.slice(0, 64), 'hex');
  }

  function isEncryptedBuffer(buf) {
    if (!Buffer.isBuffer(buf)) return false;
    const mark = buf.subarray(0, 4);
    return (buf.length >= HEADER_SIZE && mark.equals(MAGIC)) ||
      (buf.length >= HEADER_BYTES && mark.equals(LEGACY_MAGIC));
  }

  function isEncryptedFile(filePath) {
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const hdr = Buffer.alloc(4);
        const n = fs.readSync(fd, hdr, 0, 4, 0);
        return n === 4 && (hdr.equals(MAGIC) || hdr.equals(LEGACY_MAGIC));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  function readHeader(filePath, key = _key) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const hdr = Buffer.alloc(HEADER_BYTES);
      const n = fs.readSync(fd, hdr, 0, HEADER_BYTES, 0);
      const mark = hdr.subarray(0, 4);
      const current = mark.equals(MAGIC);
      if (n < 4 || (!current && !mark.equals(LEGACY_MAGIC))) return null;
      if (n !== HEADER_BYTES) throw new Error('Encrypted header is truncated');
      const version = hdr[4];
      if (version !== (current ? VERSION : 1)) {
        throw new Error(`Unsupported vault crypto version ${version}`);
      }
      const headerSize = current ? HEADER_SIZE : HEADER_BYTES;
      const chunkSize = hdr.readUInt32LE(8);
      const plainSizeBig = hdr.readBigUInt64LE(12);
      if (plainSizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('Invalid plainSize in encrypted file');
      }
      const plainSize = Number(plainSizeBig);
      const fileNonce = Buffer.from(hdr.subarray(20, 32));
      if (chunkSize < 1024 || chunkSize > 16 * 1024 * 1024) {
        throw new Error('Invalid chunkSize in encrypted file');
      }
      const chunks = plainSize === 0 ? 0 : Math.ceil(plainSize / chunkSize);
      if (chunks > HEADER_IV_INDEX) throw new Error('Encrypted file has too many chunks');
      const expectedSize = headerSize + plainSize + chunks * TAG_SIZE;
      if (!Number.isSafeInteger(expectedSize) || fs.fstatSync(fd).size !== expectedSize) {
        throw new Error('Encrypted file length does not match header');
      }
      if (current) {
        if (!key) throw new Error('File encryption key not configured (vault locked)');
        const tag = Buffer.alloc(TAG_SIZE);
        const fileKey = deriveFileKey(key, fileNonce);
        try {
          if (fs.readSync(fd, tag, 0, TAG_SIZE, HEADER_BYTES) !== TAG_SIZE ||
              !crypto.timingSafeEqual(tag, headerTag(fileKey, fileNonce, hdr))) {
            throw new Error('Encrypted header authentication failed');
          }
        } finally {
          fileKey.fill(0);
        }
      }
      return { version, chunkSize, plainSize, fileNonce, headerSize };
    } finally {
      fs.closeSync(fd);
    }
  }

  function writeHeader(chunkSize, plainSize, fileNonce, fileKey) {
    const hdr = Buffer.alloc(HEADER_BYTES);
    MAGIC.copy(hdr, 0);
    hdr[4] = VERSION;
    hdr.writeUInt32LE(chunkSize, 8);
    hdr.writeBigUInt64LE(BigInt(plainSize), 12);
    fileNonce.copy(hdr, 20);
    return Buffer.concat([hdr, headerTag(fileKey, fileNonce, hdr)]);
  }

  function deriveFileKey(key, fileNonce) {
    return crypto.createHmac('sha256', key).update('VRAXTAL VXT2 file key\0').update(fileNonce).digest();
  }

  function headerTag(fileKey, nonce, header) {
    const cipher = crypto.createCipheriv('aes-256-gcm', fileKey, ivForChunk(nonce, HEADER_IV_INDEX));
    cipher.setAAD(header);
    cipher.final();
    return cipher.getAuthTag();
  }

  function ivForChunk(fileNonce, chunkIndex) {
    const iv = Buffer.alloc(12);
    fileNonce.subarray(0, 8).copy(iv, 0);
    iv.writeUInt32BE(chunkIndex >>> 0, 8);
    return iv;
  }

  async function writeAll(handle, buffer) {
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(
        buffer,
        offset,
        buffer.length - offset,
        null
      );
      if (!bytesWritten) throw new Error('Short write while sealing vault file');
      offset += bytesWritten;
    }
  }

  /**
   * Encrypt plain file -> encrypted dest (streaming).
   * @returns {{ plainSize: number, encSize: number }}
   */
  async function encryptFile(srcPath, destPath, opts = {}) {
    const chunkSize = opts.chunkSize || DEFAULT_CHUNK;
    if (!Number.isInteger(chunkSize) || chunkSize < 1024 || chunkSize > 16 * 1024 * 1024) {
      throw new Error('invalid encryption chunk size');
    }
    const lease = acquireKeyLease();
    const fileNonce = crypto.randomBytes(12);
    const key = deriveFileKey(lease.key, fileNonce);
    const tmp = `${destPath}.${crypto.randomBytes(12).toString('hex')}.enc.tmp`;
    let out = null;
    let fd = null;
    try {
      const buffer = Buffer.isBuffer(srcPath) ? srcPath : null;
      const plainSize = buffer ? buffer.length : fs.statSync(srcPath).size;
      if (Math.ceil(plainSize / chunkSize) > HEADER_IV_INDEX) throw new Error('Source has too many chunks');
      out = await fs.promises.open(tmp, 'wx', 0o600);
      await writeAll(out, writeHeader(chunkSize, plainSize, fileNonce, key));
      if (!buffer) fd = fs.openSync(srcPath, 'r');
      let offset = 0;
      let chunkIndex = 0;
      const plainBuf = Buffer.alloc(chunkSize);
      while (offset < plainSize) {
        const toRead = Math.min(chunkSize, plainSize - offset);
        let filled = 0;
        while (filled < toRead) {
          const n = buffer
            ? buffer.copy(plainBuf, filled, offset + filled, offset + toRead)
            : fs.readSync(fd, plainBuf, filled, toRead - filled, offset + filled);
          if (n <= 0) break;
          filled += n;
        }
        if (filled !== toRead) throw new Error('Unexpected EOF while sealing vault file');
        const plain = plainBuf.subarray(0, filled);
        const iv = ivForChunk(fileNonce, chunkIndex);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
        const tag = cipher.getAuthTag();
        await writeAll(out, Buffer.concat([enc, tag]));
        offset += filled;
        chunkIndex += 1;
        // Yield so concurrent HTTP (next upload chunks / tunnel keep-alive) stays alive
        // on 1 vCPU during multi-100MB seal — without this, cloudflared sees origin RST.
        if (chunkIndex % 2 === 0) {
          await new Promise((r) => setImmediate(r));
        }
      }
      if (fd != null) {
        fs.closeSync(fd);
        fd = null;
      }
      if (offset !== plainSize) throw new Error('Source size changed while sealing vault file');
      await out.sync();
      await out.close();
      out = null;
      // A different key must never publish output created by an obsolete key.
      // A plain lock is safe: the wrapped key will be identical after re-login.
      if (!lease.matchesCurrentKey()) {
        throw new Error('File encryption key changed during operation');
      }
      fs.renameSync(tmp, destPath);
      const encSize = fs.statSync(destPath).size;
      return { plainSize, encSize, keyGeneration: lease.generation };
    } catch (err) {
      try {
        if (out) await out.close();
      } catch {
        /* ignore cleanup error */
      }
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore cleanup error */
      }
      throw err;
    } finally {
      if (fd != null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore cleanup error */
        }
      }
      key.fill(0);
      lease.release();
    }
  }

  /**
   * Encrypt an ordered list of plaintext part files directly into one vault file.
   * This uses the same format as encryptFile(), but avoids creating a
   * full-size assembled plaintext file first. The returned hash covers plaintext.
   */
  async function encryptParts(partPaths, destPath, opts = {}) {
    const chunkSize = opts.chunkSize || DEFAULT_CHUNK;
    const plainSize = Number(opts.plainSize);
    if (!Array.isArray(partPaths) || partPaths.length < 1) {
      throw new Error('part files required');
    }
    if (!Number.isSafeInteger(plainSize) || plainSize < 1 || Math.ceil(plainSize / chunkSize) > HEADER_IV_INDEX) {
      throw new Error('invalid plaintext size');
    }
    if (!Number.isInteger(chunkSize) || chunkSize < 1024 || chunkSize > 16 * 1024 * 1024) {
      throw new Error('invalid encryption chunk size');
    }

    const lease = acquireKeyLease();
    const fileNonce = crypto.randomBytes(12);
    const key = deriveFileKey(lease.key, fileNonce);
    const tmp = `${destPath}.${crypto.randomBytes(12).toString('hex')}.enc.tmp`;
    const hash = crypto.createHash('sha256');
    const plainBuf = Buffer.alloc(chunkSize);
    let out = null;
    let input = null;
    let totalRead = 0;
    let filled = 0;
    let chunkIndex = 0;

    async function sealBufferedChunk() {
      if (filled < 1) return;
      const plain = plainBuf.subarray(0, filled);
      hash.update(plain);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, ivForChunk(fileNonce, chunkIndex));
      const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
      await writeAll(out, Buffer.concat([enc, cipher.getAuthTag()]));
      totalRead += filled;
      filled = 0;
      chunkIndex += 1;
      if (chunkIndex % 2 === 0) await new Promise((resolve) => setImmediate(resolve));
    }

    try {
      out = await fs.promises.open(tmp, 'wx', 0o600);
      await writeAll(out, writeHeader(chunkSize, plainSize, fileNonce, key));

      for (const partPath of partPaths) {
        input = await fs.promises.open(partPath, 'r');
        let partOffset = 0;
        try {
          while (true) {
            const { bytesRead } = await input.read(
              plainBuf,
              filled,
              chunkSize - filled,
              partOffset
            );
            if (!bytesRead) break;
            filled += bytesRead;
            partOffset += bytesRead;
            if (filled === chunkSize) await sealBufferedChunk();
          }
        } finally {
          await input.close();
          input = null;
        }
      }
      await sealBufferedChunk();
      if (totalRead !== plainSize) {
        throw new Error(`Part size changed while sealing (${totalRead}/${plainSize})`);
      }
      await out.sync();
      await out.close();
      out = null;
      if (!lease.matchesCurrentKey()) {
        throw new Error('File encryption key changed during operation');
      }
      fs.renameSync(tmp, destPath);
      return {
        plainSize,
        encSize: fs.statSync(destPath).size,
        contentHash: hash.digest('hex'),
        keyGeneration: lease.generation,
      };
    } catch (err) {
      try {
        if (input) await input.close();
      } catch {
        /* ignore cleanup error */
      }
      try {
        if (out) await out.close();
      } catch {
        /* ignore cleanup error */
      }
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore cleanup error */
      }
      throw err;
    } finally {
      key.fill(0);
      lease.release();
    }
  }

  /** Encrypt file in place (replace plain with encrypted). */
  async function encryptFileInPlace(filePath) {
    if (isEncryptedFile(filePath)) return { already: true };
    const tmp = `${filePath}.seal.${process.pid}.tmp`;
    try {
      await encryptFile(filePath, tmp);
      fs.renameSync(tmp, filePath);
      return { already: false };
    } catch (e) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  /**
   * Decrypt plaintext byte range using an already-open fd + header meta.
   * Keeps streaming paths from open/close-ing the file on every MiB.
   */
  function decryptRangeWithFd(fd, meta, start, end, key) {
    const { chunkSize, plainSize, fileNonce } = meta;
    if (plainSize === 0) return Buffer.alloc(0);
    start = Math.max(0, start);
    end = Math.min(plainSize - 1, end);
    if (start > end) return Buffer.alloc(0);

    const firstChunk = Math.floor(start / chunkSize);
    const lastChunk = Math.floor(end / chunkSize);
    const out = Buffer.alloc(end - start + 1);
    let outOff = 0;

    for (let ci = firstChunk; ci <= lastChunk; ci++) {
      const plainChunkStart = ci * chunkSize;
      const plainChunkLen = Math.min(chunkSize, plainSize - plainChunkStart);
      const diskBase = meta.headerSize + ci * (chunkSize + TAG_SIZE);
      const encBuf = Buffer.alloc(plainChunkLen);
      const tag = Buffer.alloc(TAG_SIZE);
      const encRead = fs.readSync(fd, encBuf, 0, plainChunkLen, diskBase);
      const tagRead = fs.readSync(fd, tag, 0, TAG_SIZE, diskBase + plainChunkLen);
      if (encRead !== plainChunkLen || tagRead !== TAG_SIZE) {
        throw new Error('Encrypted file is truncated');
      }

      const iv = ivForChunk(fileNonce, ci);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(encBuf), decipher.final()]);

      const sliceStart = Math.max(0, start - plainChunkStart);
      const sliceEnd = Math.min(plainChunkLen - 1, end - plainChunkStart);
      const piece = plain.subarray(sliceStart, sliceEnd + 1);
      piece.copy(out, outOff);
      outOff += piece.length;
    }
    return out;
  }

  /**
   * Decrypt plaintext byte range [start, end] inclusive -> Buffer
   */
  function decryptRangeWithKey(filePath, start, end, key) {
    const meta = readHeader(filePath, key);
    if (!meta) {
      // legacy plain file
      const st = fs.statSync(filePath);
      const s = Math.max(0, start);
      const e = Math.min(st.size - 1, end);
      if (s > e) return Buffer.alloc(0);
      const len = e - s + 1;
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(filePath, 'r');
      try {
        fs.readSync(fd, buf, 0, len, s);
      } finally {
        fs.closeSync(fd);
      }
      return buf;
    }

    const fd = fs.openSync(filePath, 'r');
    const fileKey = meta.version === VERSION ? deriveFileKey(key, meta.fileNonce) : key;
    try {
      return decryptRangeWithFd(fd, meta, start, end, fileKey);
    } finally {
      if (fileKey !== key) fileKey.fill(0);
      fs.closeSync(fd);
    }
  }

  function decryptRange(filePath, start, end) {
    const lease = acquireKeyLease();
    try {
      return decryptRangeWithKey(filePath, start, end, lease.key);
    } finally {
      lease.release();
    }
  }

  /** Full plaintext size (from header or stat). */
  function getPlainSize(filePath, expectedVersion) {
    const meta = readHeader(filePath);
    if (expectedVersion && meta?.version !== expectedVersion) {
      throw new Error('Vault file seal is missing or uses the wrong format');
    }
    if (meta) return meta.plainSize;
    return fs.statSync(filePath).size;
  }

  /**
   * Decrypt entire file to dest path (for sharp/ffmpeg/zip).
   */
  async function decryptFileTo(srcPath, destPath) {
    try {
      const input = isEncryptedFile(srcPath)
        ? createDecryptedReadStream(srcPath, { chunkSize: 2 * 1024 * 1024 })
        : fs.createReadStream(srcPath);
      await pipeline(input, fs.createWriteStream(destPath, { flags: 'wx', mode: 0o600 }));
    } catch (e) {
      try {
        if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  /**
   * Stream plaintext without creating a temporary plaintext file. Encrypted
   * sources keep one key snapshot + one fd for the whole stream (video Range
   * playback used to open/close the file every MiB — ~40× slower on small VPS).
   */
  function createDecryptedReadStream(filePath, opts = {}) {
    if (!isEncryptedFile(filePath)) {
      return fs.createReadStream(filePath, opts);
    }

    const meta = readHeader(filePath);
    if (!meta) throw new Error('Encrypted file header is missing');

    const plainSize = meta.plainSize;
    const start = Math.max(0, Number.isFinite(Number(opts.start)) ? Number(opts.start) : 0);
    const requestedEnd = Number.isFinite(Number(opts.end)) ? Number(opts.end) : plainSize - 1;
    const end = Math.min(plainSize - 1, requestedEnd);
    // 2 MiB stream steps: fewer generator turns / better tunnel throughput than 1 MiB
    const chunkSize = Math.min(
      16 * 1024 * 1024,
      Math.max(64 * 1024, Number(opts.chunkSize) || 2 * 1024 * 1024)
    );
    // Yield event loop every ~4 MiB so concurrent API stays responsive
    const yieldEveryBytes = Math.max(chunkSize, Number(opts.yieldEveryBytes) || 4 * 1024 * 1024);
    const highWaterMark = Math.max(chunkSize, Number(opts.highWaterMark) || 4 * 1024 * 1024);

    async function* decryptChunks() {
      const lease = acquireKeyLease();
      const fileKey = meta.version === VERSION ? deriveFileKey(lease.key, meta.fileNonce) : lease.key;
      let fd = null;
      try {
        if (start > end || plainSize === 0) return;
        fd = fs.openSync(filePath, 'r');
        let sinceYield = 0;
        for (let offset = start; offset <= end; offset += chunkSize) {
          const chunkEnd = Math.min(end, offset + chunkSize - 1);
          const buf = decryptRangeWithFd(fd, meta, offset, chunkEnd, fileKey);
          yield buf;
          sinceYield += buf.length;
          if (sinceYield >= yieldEveryBytes) {
            sinceYield = 0;
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
      } finally {
        if (fd != null) {
          try {
            fs.closeSync(fd);
          } catch {
            /* ignore */
          }
        }
        if (fileKey !== lease.key) fileKey.fill(0);
        lease.release();
      }
    }

    return Readable.from(decryptChunks(), { objectMode: false, highWaterMark });
  }

  /**
   * Open decrypted temp file under stagingDir. Caller must unlink.
   */
  async function openDecryptedTemp(srcPath, stagingDir) {
    if (!isEncryptedFile(srcPath)) {
      return { path: srcPath, cleanup: false };
    }
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    const tmp = path.join(
      stagingDir,
      `dec-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`
    );
    await decryptFileTo(srcPath, tmp);
    return {
      path: tmp,
      cleanup: true,
      unlink() {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          /* ignore */
        }
      },
    };
  }

  /** Parse one RFC 7233 byte range, including suffix ranges (`bytes=-500`). */
  function parseRangeHeader(rangeHeader, size) {
    const total = Number(size);
    if (!Number.isSafeInteger(total) || total < 0) return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader || '').trim());
    if (!match || (match[1] === '' && match[2] === '') || total === 0) return null;

    let start;
    let end;
    if (match[1] === '') {
      const suffixLength = Number(match[2]);
      if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
      start = Math.max(0, total - suffixLength);
      end = total - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? total - 1 : Number(match[2]);
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        start >= total
      ) {
        return null;
      }
      end = Math.min(end, total - 1);
    }
    return { start, end };
  }

  /** Send a plain or encrypted file with single-range and HEAD support. */
  function sendEncryptedWithRange(req, res, filePath, mimeType, opts = {}) {
    let plainSize;
    try {
      plainSize = getPlainSize(filePath, opts.expectedVersion);
    } catch {
      return res.status(404).json({ error: 'File hilang di disk' });
    }

    const disposition = opts.disposition || 'inline';
    const cache = opts.cache || 'private, max-age=604800, immutable';
    const isHead = String(req.method || '').toUpperCase() === 'HEAD';
    const encrypted = isEncryptedFile(filePath);
    const rangeHeader = req.headers && req.headers.range;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', cache);
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    if (opts.filename) {
      res.setHeader(
        'Content-Disposition',
        `${disposition}; filename*=UTF-8''${encodeURIComponent(opts.filename)}`
      );
    }

    let start = 0;
    let end = plainSize - 1;
    // Multi-range (bytes=0-1,5-9) is unsupported; RFC 7233 lets a server ignore
    // the Range header and answer 200 instead of failing with 416.
    const singleRangeHeader =
      rangeHeader && !String(rangeHeader).includes(',') ? rangeHeader : null;
    if (singleRangeHeader) {
      const parsed = parseRangeHeader(singleRangeHeader, plainSize);
      if (!parsed) {
        res.status(416);
        res.setHeader('Content-Range', `bytes */${plainSize}`);
        return res.end();
      }
      start = parsed.start;
      end = parsed.end;
      // Cap single Range response for encrypted files (memory). 32 MiB is still
      // a small decrypt window and cuts Cloudflare tunnel round-trips vs 16 MiB.
      const maxRange = Number(opts.maxRangeBytes) || 32 * 1024 * 1024;
      if (encrypted && end - start + 1 > maxRange) {
        end = start + maxRange - 1;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${plainSize}`);
      res.setHeader('Content-Length', end - start + 1);
    } else {
      res.setHeader('Content-Length', plainSize);
    }

    if (isHead || plainSize === 0) return res.end();

    const stream = encrypted
      ? createDecryptedReadStream(filePath, {
          start,
          end,
          chunkSize: opts.streamChunkSize,
          highWaterMark: opts.streamHighWaterMark,
          yieldEveryBytes: opts.yieldEveryBytes,
        })
      : fs.createReadStream(filePath, rangeHeader ? { start, end } : undefined);
    const stopStream = () => {
      try { stream.destroy(); } catch { /* ignore */ }
    };
    res.once('close', stopStream);
    stream.once('error', (err) => {
      console.error('file stream failed:', err.message);
      res.removeListener('close', stopStream);
      if (!res.headersSent) {
        try { res.status(500).json({ error: 'Stream gagal' }); } catch { /* ignore */ }
      } else {
        try { res.destroy(); } catch { /* ignore */ }
      }
    });
    stream.once('end', () => res.removeListener('close', stopStream));
    return stream.pipe(res);
  }

  /**
   * SHA-256 of plaintext (decrypts if needed).
   */
  function hashPlainFileSync(filePath) {
    const h = crypto.createHash('sha256');
    if (!isEncryptedFile(filePath)) {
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
    const lease = acquireKeyLease();
    try {
      const plainSize = getPlainSize(filePath);
      const STEP = 1024 * 1024;
      for (let off = 0; off < plainSize; off += STEP) {
        const end = Math.min(plainSize - 1, off + STEP - 1);
        h.update(decryptRangeWithKey(filePath, off, end, lease.key));
      }
      return h.digest('hex');
    } finally {
      lease.release();
    }
  }

  /**
   * PERF-02: non-blocking SHA-256 of plaintext (async stream for plain files;
   * encrypted files yield between chunks so upload handlers can run).
   */
  async function hashPlainFile(filePath) {
    if (!isEncryptedFile(filePath)) {
      return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        const rs = fs.createReadStream(filePath);
        rs.on('data', (chunk) => h.update(chunk));
        rs.on('error', reject);
        rs.on('end', () => resolve(h.digest('hex')));
      });
    }
    const h = crypto.createHash('sha256');
    for await (const chunk of createDecryptedReadStream(filePath, {
      chunkSize: 2 * 1024 * 1024,
      yieldEveryBytes: 2 * 1024 * 1024,
    })) {
      h.update(chunk);
    }
    return h.digest('hex');
  }

  /**
   * Background: encrypt all plain files under dir (files + thumbs).
   */
  async function migrateDirectory(dir, onProgress) {
    if (!fs.existsSync(dir)) return { sealed: 0, skipped: 0, errors: 0 };
    let sealed = 0;
    let skipped = 0;
    let errors = 0;
    const names = fs.readdirSync(dir);
    for (const name of names) {
      const p = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (name.startsWith('.')) {
        skipped += 1;
        continue;
      }
      if (
        name.endsWith('.tmp') ||
        name.includes('.seal.') ||
        name.includes('.enc.tmp') ||
        name === 'gitkeep' ||
        name === '.gitkeep'
      ) {
        skipped += 1;
        continue;
      }
      try {
        if (isEncryptedFile(p)) {
          skipped += 1;
          continue;
        }
        await encryptFileInPlace(p);
        sealed += 1;
        if (onProgress) onProgress({ sealed, skipped, errors, file: name });
      } catch (err) {
        errors += 1;
        console.warn('seal migrate failed:', name, err.message);
      }
    }
    return { sealed, skipped, errors };
  }

  return {
    setFileKey,
    clearFileKey,
    hasFileKey,
    getFileKeyCopy,
    getKeyGeneration,
    getKeySetAt,
    acquireKeyLease,
    getActiveKeyLeaseCount,
    waitForIdle,
    keyFromDataKeyHex,
    isEncryptedFile,
    isEncryptedBuffer,
    encryptFile,
    encryptParts,
    encryptFileInPlace,
    decryptRange,
    decryptFileTo,
    createDecryptedReadStream,
    openDecryptedTemp,
    getPlainSize,
    parseRangeHeader,
    sendEncryptedWithRange,
    hashPlainFileSync,
    hashPlainFile,
    migrateDirectory,
    DEFAULT_CHUNK,
    HEADER_SIZE,
    VERSION,
  };
}

module.exports = { ...createFileCrypto(), createFileCrypto };
