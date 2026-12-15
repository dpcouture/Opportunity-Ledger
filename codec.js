// ---------------------------------------------------------------------------
// codec.js: reversible compression for everything stored in the database.
//
// Every blob is stored together with the metadata needed to get the exact
// original bytes back:
//
//   codec     'br' (Brotli) or 'none' (stored as-is)
//   raw_size  size of the original bytes
//   sha256    SHA-256 of the ORIGINAL bytes
//
// Reading a blob decompresses it and then checks both the size and the hash,
// so silent corruption is detected instead of being served.
//
// Brotli is built into Node (zlib), so there is nothing extra to install.
// 'none' is used when compression would not help (tiny values, or files that
// are already compressed such as JPEG, PNG, DOCX, ZIP).
// ---------------------------------------------------------------------------
const zlib = require('zlib');
const crypto = require('crypto');
const path = require('path');
const { promisify } = require('util');

const brotliCompress = promisify(zlib.brotliCompress);
const brotliDecompress = promisify(zlib.brotliDecompress);

const C = zlib.constants;
const MIN_SIZE = 64; // below this, the overhead is not worth it
const MIN_SAVING = 0.95; // keep the compressed form only if it is under 95% of the original

// File types that are already compressed; trying to compress them wastes CPU.
const ALREADY_COMPRESSED = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.avif',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp', '.epub',
  '.mp3', '.mp4', '.m4a', '.mov', '.webm', '.ogg',
]);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

class CorruptDataError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CorruptDataError';
  }
}

function brotliOptions(size, textual, quality) {
  return {
    params: {
      [C.BROTLI_PARAM_MODE]: textual ? C.BROTLI_MODE_TEXT : C.BROTLI_MODE_GENERIC,
      [C.BROTLI_PARAM_QUALITY]: quality,
      [C.BROTLI_PARAM_SIZE_HINT]: size,
    },
  };
}

function pack(raw, compressed) {
  const useIt = compressed && compressed.length < raw.length * MIN_SAVING;
  return {
    codec: useIt ? 'br' : 'none',
    data: useIt ? compressed : raw,
    rawSize: raw.length,
    sha256: sha256(raw),
  };
}

// Small values (entry JSON). Synchronous: these are only a few KB.
function compressSync(input, { textual = true, quality = 9 } = {}) {
  const raw = Buffer.isBuffer(input) ? input : Buffer.from(input, typeof input === 'string' ? 'utf8' : undefined);
  const compressed = raw.length >= MIN_SIZE ? zlib.brotliCompressSync(raw, brotliOptions(raw.length, textual, quality)) : null;
  return pack(raw, compressed);
}

const skipFile = (buf, filename) => buf.length < MIN_SIZE || ALREADY_COMPRESSED.has(path.extname(filename).toLowerCase());

// Uploaded files (up to 10 MB). Asynchronous so the event loop is not blocked.
async function compressFile(buf, filename = '') {
  const compressed = skipFile(buf, filename) ? null : await brotliCompress(buf, brotliOptions(buf.length, false, 9));
  return pack(buf, compressed);
}

// Same thing, synchronous. Only used by the one-time import of old JSON data.
function compressFileSync(buf, filename = '') {
  const compressed = skipFile(buf, filename) ? null : zlib.brotliCompressSync(buf, brotliOptions(buf.length, false, 9));
  return pack(buf, compressed);
}

function check(raw, row) {
  if (raw.length !== row.raw_size) throw new CorruptDataError(`size mismatch (expected ${row.raw_size}, got ${raw.length})`);
  if (sha256(raw) !== row.sha256) throw new CorruptDataError('checksum mismatch');
  return raw;
}

function asBuffer(data) {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

// `row` is any database row with { codec, data, raw_size, sha256 }.
function decompressSync(row) {
  const data = asBuffer(row.data);
  if (row.codec === 'none') return check(data, row);
  if (row.codec !== 'br') throw new CorruptDataError(`unknown codec "${row.codec}"`);
  try {
    return check(zlib.brotliDecompressSync(data, { maxOutputLength: Math.max(row.raw_size, 1) }), row);
  } catch (e) {
    if (e instanceof CorruptDataError) throw e;
    throw new CorruptDataError(`decompression failed: ${e.message}`);
  }
}

async function decompressFile(row) {
  const data = asBuffer(row.data);
  if (row.codec === 'none') return check(data, row);
  if (row.codec !== 'br') throw new CorruptDataError(`unknown codec "${row.codec}"`);
  try {
    return check(await brotliDecompress(data, { maxOutputLength: Math.max(row.raw_size, 1) }), row);
  } catch (e) {
    if (e instanceof CorruptDataError) throw e;
    throw new CorruptDataError(`decompression failed: ${e.message}`);
  }
}

module.exports = { compressSync, compressFile, compressFileSync, decompressSync, decompressFile, sha256, CorruptDataError };
