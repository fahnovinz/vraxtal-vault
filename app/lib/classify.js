'use strict';

/**
 * ARCH-01: MIME/extension classification + magic-byte sniff (SEC-02)
 */
const fs = require('fs');
const path = require('path');

const PHOTO_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/avif',
  'image/bmp',
]);

const VIDEO_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-msvideo',
  'video/x-matroska',
  'video/3gpp',
  'video/ogg',
]);

const DOC_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/rtf',
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/x-7z-compressed',
]);

const DOC_EXT = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.odt', '.ods', '.rtf', '.txt', '.csv', '.md', '.json',
  '.zip', '.rar', '.7z',
]);

const ZIP_MIME = new Map([
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.odt', 'application/vnd.oasis.opendocument.text'],
  ['.ods', 'application/vnd.oasis.opendocument.spreadsheet'],
  ['.odp', 'application/vnd.oasis.opendocument.presentation'],
  ['.zip', 'application/zip'],
]);

const TEXT_MIME = new Map([
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.csv', 'text/csv'],
  ['.json', 'application/json'],
  ['.rtf', 'application/rtf'],
]);

const PHOTO_EXT = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.bmp',
]);

const VIDEO_EXT = new Set([
  '.mp4', '.webm', '.mov', '.avi', '.mkv', '.3gp', '.ogg', '.m4v',
]);

function classifyFile(mime, originalName) {
  const ext = path.extname(originalName || '').toLowerCase();
  if (PHOTO_TYPES.has(mime) || PHOTO_EXT.has(ext)) return 'photo';
  if (VIDEO_TYPES.has(mime) || VIDEO_EXT.has(ext)) return 'video';
  if (DOC_TYPES.has(mime) || DOC_EXT.has(ext)) return 'document';
  if (mime && mime.startsWith('image/')) return 'photo';
  if (mime && mime.startsWith('video/')) return 'video';
  return null;
}

function isAllowed(mime, originalName) {
  return classifyFile(mime, originalName) !== null;
}

/**
 * SEC-02: validate magic bytes after disk write.
 */
function sniffFileMagic(filePath, claimedMime, originalName) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, n);
    const ext = path.extname(originalName || '').toLowerCase();
    const claimedKind = classifyFile(claimedMime, originalName);

    const isJpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    const isPng =
      head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
    const isGif = head.length >= 6 && head.toString('ascii', 0, 3) === 'GIF' && head[3] === 0x38;
    const isWebp =
      head.length >= 12 &&
      head.toString('ascii', 0, 4) === 'RIFF' &&
      head.toString('ascii', 8, 12) === 'WEBP';
    const isPdf = head.length >= 5 && head.toString('ascii', 0, 5) === '%PDF-';
    const isZip =
      head.length >= 4 &&
      head[0] === 0x50 &&
      head[1] === 0x4b &&
      (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07);
    const isFtyp = head.length >= 12 && head.toString('ascii', 4, 8) === 'ftyp';
    const ftypBrands = new Set();
    if (isFtyp) {
      const boxSize = head.readUInt32BE(0);
      const brandEnd = Math.min(head.length, boxSize >= 16 ? boxSize : head.length);
      for (let offset = 8; offset + 4 <= brandEnd; offset += 4) {
        ftypBrands.add(head.toString('ascii', offset, offset + 4));
      }
    }
    const hasBrand = (...brands) => brands.some((brand) => ftypBrands.has(brand));
    const isAvif = isFtyp && hasBrand('avif', 'avis');
    const isHeic =
      isFtyp && hasBrand('heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1');
    const isVideoFtyp =
      isFtyp &&
      !isAvif &&
      !isHeic &&
      (hasBrand(
        'isom',
        'iso2',
        'iso3',
        'iso4',
        'iso5',
        'iso6',
        'mp41',
        'mp42',
        'M4V ',
        'M4Vh',
        'qt  ',
        '3gp4',
        '3gp5',
        '3gp6',
        '3gp7'
      ) || claimedKind === 'video');
    const isWebm =
      head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    const isAvi =
      head.length >= 12 &&
      head.toString('ascii', 0, 4) === 'RIFF' &&
      head.toString('ascii', 8, 12) === 'AVI ';
    const isBmp = head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d;
    const isRar =
      head.length >= 7 &&
      head.subarray(0, 6).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) &&
      (head[6] === 0x00 || (head[6] === 0x01 && head.length >= 8 && head[7] === 0x00));
    const is7z =
      head.length >= 6 &&
      head.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]));
    const isCfbf =
      head.length >= 8 &&
      head.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    const isOgg = head.length >= 4 && head.toString('ascii', 0, 4) === 'OggS';

    let detectedKind = null;
    let detectedMime = claimedMime || 'application/octet-stream';
    if (isJpeg) {
      detectedKind = 'photo';
      detectedMime = 'image/jpeg';
    } else if (isPng) {
      detectedKind = 'photo';
      detectedMime = 'image/png';
    } else if (isGif) {
      detectedKind = 'photo';
      detectedMime = 'image/gif';
    } else if (isWebp) {
      detectedKind = 'photo';
      detectedMime = 'image/webp';
    } else if (isBmp) {
      detectedKind = 'photo';
      detectedMime = 'image/bmp';
    } else if (isAvif) {
      detectedKind = 'photo';
      detectedMime = 'image/avif';
    } else if (isHeic) {
      detectedKind = 'photo';
      detectedMime = ext === '.heif' ? 'image/heif' : 'image/heic';
    } else if (isPdf) {
      detectedKind = 'document';
      detectedMime = 'application/pdf';
    } else if (isRar) {
      detectedKind = 'document';
      detectedMime = 'application/vnd.rar';
    } else if (is7z) {
      detectedKind = 'document';
      detectedMime = 'application/x-7z-compressed';
    } else if (isCfbf && ['.doc', '.xls', '.ppt'].includes(ext)) {
      detectedKind = 'document';
      if (ext === '.doc') detectedMime = 'application/msword';
      else if (ext === '.xls') detectedMime = 'application/vnd.ms-excel';
      else detectedMime = 'application/vnd.ms-powerpoint';
    } else if (isOgg) {
      detectedKind = 'video';
      detectedMime = 'video/ogg';
    } else if (isVideoFtyp || isWebm || isAvi) {
      detectedKind = 'video';
      if (isWebm) detectedMime = 'video/webm';
      else if (isAvi) detectedMime = 'video/x-msvideo';
      else detectedMime = VIDEO_TYPES.has(claimedMime) ? claimedMime : 'video/mp4';
    } else if (isZip) {
      if (ZIP_MIME.has(ext) || claimedKind === 'document') {
        detectedKind = 'document';
        detectedMime = ZIP_MIME.get(ext) || 'application/zip';
      }
    } else if (
      claimedKind === 'document' &&
      (TEXT_MIME.has(ext) ||
        (claimedMime &&
          (claimedMime.startsWith('text/') ||
            claimedMime === 'application/json' ||
            claimedMime === 'application/rtf')))
    ) {
      let binary = 0;
      for (let i = 0; i < head.length; i++) {
        if (head[i] === 0) binary += 1;
      }
      if (binary === 0) {
        detectedKind = 'document';
        detectedMime = TEXT_MIME.get(ext) || 'text/plain';
      }
    }

    if (!detectedKind) {
      return { ok: false, error: 'Isi file tidak cocok dengan tipe yang diizinkan (magic bytes)' };
    }
    if (claimedKind && claimedKind !== detectedKind) {
      console.warn(
        'upload mime mismatch:',
        originalName,
        'claimed',
        claimedKind,
        'detected',
        detectedKind
      );
    }
    return { ok: true, kind: detectedKind, mime: detectedMime };
  } catch (err) {
    return { ok: false, error: 'Gagal memvalidasi file' };
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = {
  PHOTO_TYPES,
  VIDEO_TYPES,
  DOC_TYPES,
  DOC_EXT,
  PHOTO_EXT,
  VIDEO_EXT,
  classifyFile,
  isAllowed,
  sniffFileMagic,
};
