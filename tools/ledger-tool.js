#!/usr/bin/env node
// ---------------------------------------------------------------------------
// ledger-tool.js: maintenance commands for the Internship Ledger database.
//
//   node tools/ledger-tool.js stats
//   node tools/ledger-tool.js verify
//   node tools/ledger-tool.js export-json <out-dir>
//   node tools/ledger-tool.js export-entries <username> [out-file]
//   node tools/ledger-tool.js backup <new-file.db>
//   node tools/ledger-tool.js set-password <username>      (reads NEW_PASSWORD from the environment)
//   node tools/ledger-tool.js delete-user <username> --yes
//
// DATA_DIR defaults to ./data, like the server. In Docker, run it with:
//   docker compose exec ledger node tools/ledger-tool.js <command> ...
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const codec = require('../codec');
const { openStore } = require('../db');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const [cmd, ...args] = process.argv.slice(2);

const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B');
const ratio = (raw, stored) => (raw ? `${((1 - stored / raw) * 100).toFixed(1)}% smaller` : 'n/a');
const die = (msg) => {
  console.error(msg);
  process.exit(1);
};

function usage() {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(cmd ? 1 : 0);
}

const needUser = (store, name) => store.getUserByName(name || '') || die(`No such user: ${name}`);

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

const commands = {
  stats(store) {
    const s = store.stats();
    console.log(`Database:  ${store.dbFile} (${fmtBytes(s.dbBytes)} on disk, journal mode ${store.journalMode})`);
    console.log(`Users:     ${s.users}`);
    console.log(`Entries:   ${s.entries.n}  ${fmtBytes(s.entries.raw)} -> ${fmtBytes(s.entries.stored)}  (${ratio(s.entries.raw, s.entries.stored)})`);
    console.log(`Files:     ${s.files.n}  ${fmtBytes(s.files.raw)} -> ${fmtBytes(s.files.stored)}  (${ratio(s.files.raw, s.files.stored)})`);
  },

  // Decompresses every entry and file and checks size + SHA-256, then runs SQLite's own integrity check.
  verify(store) {
    let bad = 0;
    let checked = 0;
    for (const user of store.listUsers()) {
      for (const row of store.iterEntryRows(user.id)) {
        checked++;
        try {
          JSON.parse(codec.decompressSync(row).toString('utf8'));
        } catch (e) {
          bad++;
          console.error(`BAD entry  ${user.username}/${row.id}: ${e.message}`);
        }
      }
      for (const row of store.iterFiles(user.id)) {
        checked++;
        try {
          codec.decompressSync(row);
        } catch (e) {
          bad++;
          console.error(`BAD file   ${user.username}/${row.name}: ${e.message}`);
        }
      }
    }
    const sqlite = store.integrityCheck();
    const sqliteOk = sqlite.length === 1 && sqlite[0] === 'ok';
    if (!sqliteOk) console.error('SQLite integrity_check:', sqlite.join('; '));
    console.log(`Checked ${checked} entries/files: ${bad ? bad + ' damaged' : 'all OK'}. SQLite integrity: ${sqliteOk ? 'ok' : 'PROBLEMS'}.`);
    if (bad || !sqliteOk) process.exit(2);
  },

  // Writes the ORIGINAL JSON layout back out, fully decompressed:
  //   <out>/users.json, <out>/u/<id>/entries.json, <out>/u/<id>/files/<name>
  // That folder can be dropped in as `data/` for the previous JSON-based version.
  'export-json'(store) {
    const out = path.resolve(args[0] || die('Usage: export-json <out-dir>'));
    if (fs.existsSync(out) && fs.readdirSync(out).length) die(`${out} exists and is not empty`);
    fs.mkdirSync(out, { recursive: true });
    const users = store.listUsers();
    writeFileAtomic(path.join(out, 'users.json'), JSON.stringify(users, null, 2));
    let nFiles = 0;
    for (const user of users) {
      const base = path.join(out, 'u', user.id);
      fs.mkdirSync(path.join(base, 'files'), { recursive: true });
      writeFileAtomic(path.join(base, 'entries.json'), JSON.stringify(store.listEntries(user.id), null, 2));
      for (const row of store.iterFiles(user.id)) {
        writeFileAtomic(path.join(base, 'files', row.name), codec.decompressSync(row)); // verifies the checksum too
        nFiles++;
      }
    }
    console.log(`Exported ${users.length} user(s) and ${nFiles} file(s) to ${out}`);
  },

  // Plain entries.json for one user, e.g. to feed supervise.py.
  'export-entries'(store) {
    const user = needUser(store, args[0]);
    const json = JSON.stringify(store.listEntries(user.id), null, 2);
    if (args[1]) {
      writeFileAtomic(path.resolve(args[1]), json);
      console.log(`Wrote ${path.resolve(args[1])}`);
    } else {
      process.stdout.write(json + '\n');
    }
  },

  // Consistent snapshot, safe to run while the server is running.
  backup(store) {
    const file = args[0] || die('Usage: backup <new-file.db>');
    store.backupTo(file);
    console.log(`Backup written to ${path.resolve(file)}`);
  },

  'set-password'(store) {
    const user = needUser(store, args[0]);
    const pw = process.env.NEW_PASSWORD;
    if (!pw || pw.length < 6 || pw.length > 200) die('Set NEW_PASSWORD in the environment (6-200 characters).');
    store.setPasswordHash(user.id, bcrypt.hashSync(pw, 12));
    console.log(`Password updated for ${user.username}.`);
  },

  'delete-user'(store) {
    const user = needUser(store, args[0]);
    if (!args.includes('--yes')) die(`This permanently deletes ${user.username} and all their entries and files. Re-run with --yes to confirm.`);
    store.deleteUser(user.id);
    console.log(`Deleted ${user.username}.`);
  },
};

if (!commands[cmd]) usage();
if (!fs.existsSync(path.join(DATA_DIR, 'ledger.db'))) die(`No database found at ${path.join(DATA_DIR, 'ledger.db')} (set DATA_DIR if it lives elsewhere)`);
let store;
try {
  store = openStore(DATA_DIR, { importLegacy: false });
} catch (e) {
  die(`Error: ${e.message}`);
}
try {
  commands[cmd](store);
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exitCode = 1;
} finally {
  store.close();
}
