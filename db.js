// ---------------------------------------------------------------------------
// db.js: SQLite storage for Internship Ledger.
//
// Uses Node's built-in `node:sqlite` (Node 22.13+), so there are no native
// modules to compile and nothing new in package.json.
//
//   users    one row per account
//   entries  one row per application; the full entry is stored as a
//            Brotli-compressed JSON blob (see codec.js), plus a few plain
//            columns (company, role, status, deadline) so you can query them
//            with ordinary SQL
//   files    one row per uploaded file; the bytes are stored compressed
//            (or as-is if they are already compressed) with a SHA-256 of the
//            original so every read is verified
//
// On first start it also imports the old JSON layout (users.json, u/<id>/...)
// and then moves the old files to data/legacy-json/ instead of deleting them.
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const codec = require('./codec');

const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 1;
const JOURNAL_MODES = new Set(['DELETE', 'TRUNCATE', 'WAL']);

class ValidationError extends Error {}
class SignupClosedError extends Error {}
class UsernameTakenError extends Error {}

const isUniqueViolation = (e) => e && (e.errcode === 2067 || e.errcode === 1555);
const now = () => new Date().toISOString();
const str = (v) => (typeof v === 'string' ? v : null);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  username   TEXT NOT NULL UNIQUE COLLATE NOCASE,
  hash       TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS entries (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  position   INTEGER NOT NULL,
  company    TEXT,
  role       TEXT,
  status     TEXT,
  deadline   TEXT,
  codec      TEXT NOT NULL CHECK (codec IN ('br', 'none')),
  raw_size   INTEGER NOT NULL,
  sha256     TEXT NOT NULL,
  data       BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS entries_by_position ON entries (user_id, position);

CREATE TABLE IF NOT EXISTS files (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  codec      TEXT NOT NULL CHECK (codec IN ('br', 'none')),
  raw_size   INTEGER NOT NULL,
  sha256     TEXT NOT NULL,
  data       BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, name)
) STRICT;
`;

function openStore(dataDir, { importLegacy = true, log = console.log } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });

  const dbFile = path.join(dataDir, 'ledger.db');
  const db = new DatabaseSync(dbFile);

  // DELETE (the SQLite default) keeps everything in the single file ledger.db, so
  // copying the data folder is a valid backup. WAL is faster but adds -wal/-shm files
  // and is unreliable on some Docker Desktop bind mounts; opt in with SQLITE_JOURNAL_MODE=WAL.
  const journal = String(process.env.SQLITE_JOURNAL_MODE || 'DELETE').toUpperCase();
  if (!JOURNAL_MODES.has(journal)) throw new Error(`SQLITE_JOURNAL_MODE must be one of ${[...JOURNAL_MODES].join(', ')}`);
  db.exec(`PRAGMA journal_mode = ${journal}; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`);
  db.exec(SCHEMA);

  const q = {
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),

    countUsers: db.prepare('SELECT COUNT(*) AS n FROM users'),
    userById: db.prepare('SELECT id, username, hash, created_at FROM users WHERE id = ?'),
    userByName: db.prepare('SELECT id, username, hash, created_at FROM users WHERE username = ?'),
    allUsers: db.prepare('SELECT id, username, hash, created_at FROM users ORDER BY created_at'),
    insertUser: db.prepare('INSERT INTO users (id, username, hash, created_at) VALUES (?, ?, ?, ?)'),
    setHash: db.prepare('UPDATE users SET hash = ? WHERE id = ?'),
    deleteUser: db.prepare('DELETE FROM users WHERE id = ?'),

    entryRows: db.prepare('SELECT id, position, codec, raw_size, sha256, data FROM entries WHERE user_id = ? ORDER BY position, id'),
    entryState: db.prepare('SELECT id, position, sha256 FROM entries WHERE user_id = ?'),
    upsertEntry: db.prepare(`
      INSERT INTO entries (user_id, id, position, company, role, status, deadline, codec, raw_size, sha256, data, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, id) DO UPDATE SET
        position = excluded.position, company = excluded.company, role = excluded.role,
        status = excluded.status, deadline = excluded.deadline, codec = excluded.codec,
        raw_size = excluded.raw_size, sha256 = excluded.sha256, data = excluded.data,
        updated_at = excluded.updated_at`),
    moveEntry: db.prepare('UPDATE entries SET position = ? WHERE user_id = ? AND id = ?'),
    deleteEntry: db.prepare('DELETE FROM entries WHERE user_id = ? AND id = ?'),

    fileNames: db.prepare('SELECT name FROM files WHERE user_id = ? ORDER BY name'),
    fileRow: db.prepare('SELECT name, codec, raw_size, sha256, data FROM files WHERE user_id = ? AND name = ?'),
    fileExists: db.prepare('SELECT 1 AS x FROM files WHERE user_id = ? AND name = ?'),
    fileRows: db.prepare('SELECT name, codec, raw_size, sha256, data FROM files WHERE user_id = ? ORDER BY name'),
    insertFile: db.prepare('INSERT INTO files (user_id, name, codec, raw_size, sha256, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    deleteFile: db.prepare('DELETE FROM files WHERE user_id = ? AND name = ?'),
  };

  const getMeta = (key) => q.getMeta.get(key)?.value;
  if (getMeta('schema_version') === undefined) q.setMeta.run('schema_version', String(SCHEMA_VERSION));

  // BEGIN IMMEDIATE ... COMMIT; nested calls just join the outer transaction.
  let depth = 0;
  function tx(fn) {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    } finally {
      depth--;
    }
  }

  const toUser = (r) => r && { id: r.id, username: r.username, hash: r.hash, createdAt: r.created_at };

  // ----- entries -----------------------------------------------------------
  function ensureId(e) {
    if (typeof e.id !== 'string' || !e.id) e.id = 'e' + Date.now() + crypto.randomBytes(3).toString('hex');
    return e;
  }

  function writeEntry(userId, entry, position) {
    const packed = codec.compressSync(JSON.stringify(entry));
    q.upsertEntry.run(
      userId, entry.id, position,
      str(entry.company), str(entry.role), str(entry.status), str(entry.deadline),
      packed.codec, packed.rawSize, packed.sha256, packed.data, now()
    );
  }

  function readEntries(userId) {
    return q.entryRows.all(userId).map((r) => JSON.parse(codec.decompressSync(r).toString('utf8')));
  }

  function replaceEntries(userId, entries) {
    const seen = new Set();
    for (const e of entries) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) throw new ValidationError('Every entry must be an object');
      if (typeof e.id !== 'string' || !e.id || e.id.length > 200) throw new ValidationError('Every entry needs a string id');
      if (seen.has(e.id)) throw new ValidationError(`Duplicate entry id: ${e.id}`);
      seen.add(e.id);
    }
    tx(() => {
      const existing = new Map(q.entryState.all(userId).map((r) => [r.id, r]));
      entries.forEach((entry, i) => {
        const prev = existing.get(entry.id);
        const hash = codec.sha256(Buffer.from(JSON.stringify(entry), 'utf8'));
        if (!prev) writeEntry(userId, entry, i);
        else if (prev.sha256 !== hash) writeEntry(userId, entry, i);
        else if (prev.position !== i) q.moveEntry.run(i, userId, entry.id); // unchanged content: skip recompression
      });
      for (const id of existing.keys()) if (!seen.has(id)) q.deleteEntry.run(userId, id);
    });
  }

  // ----- files -------------------------------------------------------------
  function insertFile(userId, name, packed) {
    q.insertFile.run(userId, name, packed.codec, packed.rawSize, packed.sha256, packed.data, now());
  }

  // `packed` comes from codec.compressFile(). Returns the stored name (<timestamp>-<safe original name>).
  function addFile(userId, originalName, packed) {
    const safe = String(originalName).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120) || 'file';
    let name = `${Date.now()}-${safe}`;
    for (let attempt = 0; ; attempt++) {
      try {
        insertFile(userId, name, packed);
        return name;
      } catch (e) {
        if (!isUniqueViolation(e) || attempt >= 5) throw e;
        name = `${Date.now()}-${crypto.randomBytes(2).toString('hex')}-${safe}`;
      }
    }
  }

  // Detach `name` from entry `entryId` (if given), then delete the file unless another
  // entry still references it. One transaction, so entries and files never disagree.
  function removeFile(userId, name, entryId) {
    return tx(() => {
      const rows = q.entryRows.all(userId);
      const entries = rows.map((r) => JSON.parse(codec.decompressSync(r).toString('utf8')));

      if (entryId) {
        const i = entries.findIndex((x) => x.id === entryId);
        if (i !== -1 && Array.isArray(entries[i].files)) {
          entries[i].files = entries[i].files.filter((f) => f !== name);
          writeEntry(userId, entries[i], rows[i].position);
        }
      }

      const stillReferenced = entries.some((x) => Array.isArray(x.files) && x.files.includes(name));
      if (!q.fileExists.get(userId, name)) return { success: true, deleted: false, reason: 'file-not-found', stillReferenced };
      if (stillReferenced) return { success: false, reason: 'still-referenced' };
      q.deleteFile.run(userId, name);
      return { success: true, deleted: true };
    });
  }

  // ----- legacy JSON import ------------------------------------------------
  const LEGACY_DIR = path.join(dataDir, 'legacy-json');

  function archive(items, subdir = '') {
    const present = items.filter((p) => fs.existsSync(p));
    if (!present.length) return;
    let dest = path.join(LEGACY_DIR, subdir);
    if (fs.existsSync(dest) && fs.readdirSync(dest).length) dest += '-' + Date.now();
    fs.mkdirSync(dest, { recursive: true });
    for (const p of present) fs.renameSync(p, path.join(dest, path.basename(p)));
    log(`Moved old JSON data to ${dest} (safe to delete once you have checked the app)`);
  }

  function importEntriesJson(userId, file) {
    if (!fs.existsSync(file)) return 0;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8') || '[]'); // throws on bad JSON: refuse to continue rather than lose data
    if (!Array.isArray(parsed)) throw new Error(`${file} is not a JSON array`);
    const seen = new Set();
    const clean = parsed.filter((e) => e && typeof e === 'object' && !Array.isArray(e)).map(ensureId);
    for (const e of clean) {
      while (seen.has(e.id)) e.id += 'x';
      seen.add(e.id);
    }
    clean.forEach((e, i) => writeEntry(userId, e, i));
    return clean.length;
  }

  function importFilesDir(userId, dir, filter = () => true) {
    if (!fs.existsSync(dir)) return 0;
    let n = 0;
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile() || !filter(f.name)) continue;
      const buf = fs.readFileSync(path.join(dir, f.name));
      insertFile(userId, f.name, codec.compressFileSync(buf, f.name));
      n++;
    }
    return n;
  }

  function warnMissingReferences(userId) {
    const names = new Set(q.fileNames.all(userId).map((r) => r.name));
    for (const e of readEntries(userId)) {
      for (const f of Array.isArray(e.files) ? e.files : []) {
        if (!names.has(f)) log(`  warning: entry "${e.company || e.id}" references "${f}" but that file was not found`);
      }
    }
  }

  // Current multi-user JSON layout: users.json + u/<id>/{entries.json,files/}
  function importMultiUserJson() {
    const usersFile = path.join(dataDir, 'users.json');
    const usersDir = path.join(dataDir, 'u');
    if (!fs.existsSync(usersFile)) return;

    if (getMeta('legacy_json_imported')) return archive([usersFile, usersDir]); // finish an interrupted archive step

    const legacyUsers = JSON.parse(fs.readFileSync(usersFile, 'utf8') || '[]');
    log(`Importing ${legacyUsers.length} user(s) from JSON into ${path.basename(dbFile)} ...`);
    tx(() => {
      for (const u of legacyUsers) {
        if (q.userById.get(u.id)) continue;
        q.insertUser.run(u.id, u.username, u.hash, u.createdAt || now());
        const base = path.join(usersDir, u.id);
        const nEntries = importEntriesJson(u.id, path.join(base, 'entries.json'));
        const nFiles = importFilesDir(u.id, path.join(base, 'files'));
        log(`  ${u.username}: ${nEntries} entries, ${nFiles} files`);
        warnMissingReferences(u.id);
      }
      q.setMeta.run('legacy_json_imported', now());
    });
    archive([usersFile, usersDir]);
  }

  // Very old single-user layout: data.json + <timestamp>-<name> files in the data root.
  // Adopted by the first account created, exactly as before.
  function importSingleUserJson(userId) {
    const legacy = path.join(dataDir, 'data.json');
    if (!fs.existsSync(legacy)) return null;
    const nEntries = importEntriesJson(userId, legacy);
    const names = [];
    const nFiles = importFilesDir(userId, dataDir, (n) => {
      const hit = /^\d+-/.test(n);
      if (hit) names.push(n);
      return hit;
    });
    warnMissingReferences(userId);
    log(`Adopted old single-user data for user ${userId}: ${nEntries} entries, ${nFiles} files`);
    return [legacy, ...names.map((n) => path.join(dataDir, n))];
  }

  // ----- public API --------------------------------------------------------
  const store = {
    dbFile,
    journalMode: journal,
    close: () => db.close(),

    countUsers: () => q.countUsers.get().n,
    getUserById: (id) => toUser(q.userById.get(String(id))),
    getUserByName: (name) => toUser(q.userByName.get(String(name))),
    listUsers: () => q.allUsers.all().map(toUser),
    setPasswordHash: (id, hash) => q.setHash.run(hash, id).changes > 0,
    deleteUser: (id) => q.deleteUser.run(id).changes > 0, // entries and files go with it (ON DELETE CASCADE)

    // Creates the account. The "is signup open?" check happens inside the same
    // transaction as the insert, so two simultaneous sign-ups can't both slip through.
    createUser({ username, hash, allowSignup }) {
      const user = { id: crypto.randomUUID(), username, hash, createdAt: now() };
      let adopted = null;
      let isFirst;
      try {
        tx(() => {
          isFirst = q.countUsers.get().n === 0;
          if (!isFirst && !allowSignup) throw new SignupClosedError();
          q.insertUser.run(user.id, user.username, user.hash, user.createdAt);
          if (isFirst) adopted = importSingleUserJson(user.id);
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw new UsernameTakenError();
        throw e;
      }
      if (adopted) archive(adopted, 'single-user');
      return { user, isFirst };
    },

    listEntries: readEntries,
    replaceEntries,

    listFileNames: (userId) => q.fileNames.all(userId).map((r) => r.name),
    getFile: (userId, name) => q.fileRow.get(userId, name),
    iterFiles: (userId) => q.fileRows.iterate(userId),
    iterEntryRows: (userId) => q.entryRows.iterate(userId),
    addFile,
    removeFile,

    stats() {
      const one = (sql) => db.prepare(sql).get();
      return {
        users: q.countUsers.get().n,
        entries: one('SELECT COUNT(*) AS n, COALESCE(SUM(raw_size),0) AS raw, COALESCE(SUM(LENGTH(data)),0) AS stored FROM entries'),
        files: one('SELECT COUNT(*) AS n, COALESCE(SUM(raw_size),0) AS raw, COALESCE(SUM(LENGTH(data)),0) AS stored FROM files'),
        dbBytes: fs.statSync(dbFile).size,
      };
    },
    integrityCheck: () => db.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check),
    backupTo(file) {
      if (fs.existsSync(file)) throw new Error(`${file} already exists`);
      db.prepare('VACUUM INTO ?').run(path.resolve(file));
    },
  };

  if (importLegacy) {
    try {
      importMultiUserJson();
    } catch (e) {
      db.close();
      throw new Error(`Could not import the old JSON data (nothing was changed): ${e.message}`);
    }
  }
  return store;
}

module.exports = { openStore, ValidationError, SignupClosedError, UsernameTakenError, CorruptDataError: codec.CorruptDataError };
