const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const cookieSession = require('cookie-session');
const rateLimit = require('express-rate-limit');
const codec = require('./codec');
const { openStore, ValidationError, SignupClosedError, UsernameTakenError, CorruptDataError } = require('./db');

// ---------------------------------------------------------------------------
// Config (all overridable with environment variables)
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== 'false'; // open by default; set ALLOW_SIGNUP=false to lock it (first account is always allowed)
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true'; // set true when served over HTTPS
const TRUST_PROXY = process.env.TRUST_PROXY === 'true'; // set true behind nginx/Caddy/Traefik
const SESSION_DAYS = 30;

fs.mkdirSync(DATA_DIR, { recursive: true });

// Session secret: use the env var if set, otherwise generate one and keep it in the data volume
function getSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const f = path.join(DATA_DIR, '.session_secret');
  try {
    return fs.readFileSync(f, 'utf8').trim();
  } catch {
    const s = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(f, s, { mode: 0o600 });
    return s;
  }
}

// ---------------------------------------------------------------------------
// Storage: SQLite database in DATA_DIR/ledger.db (see db.js).
// Entries and uploaded files are stored Brotli-compressed with a checksum (see codec.js).
// On first start, an existing JSON data folder (users.json, u/<id>/...) is imported
// automatically and the old files are moved to DATA_DIR/legacy-json/.
// ---------------------------------------------------------------------------
let store;
try {
  store = openStore(DATA_DIR);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12); // equalises timing for unknown usernames

// ---------------------------------------------------------------------------
// App + session
// ---------------------------------------------------------------------------
const app = express();
if (TRUST_PROXY) app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(express.json({ limit: '2mb' }));
app.use(
  cookieSession({
    name: 'ledger_session',
    keys: [getSessionSecret()],
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
    secure: COOKIE_SECURE,
  })
);

// Basic hardening headers
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Try again in a few minutes.' },
});

// ---------------------------------------------------------------------------
// Auth routes (public)
// ---------------------------------------------------------------------------
const signupOpen = () => store.countUsers() === 0 || ALLOW_SIGNUP;

app.get('/api/auth/status', (req, res) => {
  res.json({ hasUsers: store.countUsers() > 0, signupOpen: signupOpen() });
});

app.get('/api/auth/me', (req, res) => {
  const u = store.getUserById(req.session?.uid);
  if (!u) return res.status(401).json({ error: 'unauthenticated' });
  res.json({ username: u.username });
});

app.post('/api/auth/register', authLimiter, async (req, res) => {
  if (!signupOpen()) return res.status(403).json({ error: 'Sign-ups are disabled.' });
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || !/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3–32 characters: letters, numbers, . _ -' });
  }
  if (typeof password !== 'string' || password.length < 6 || password.length > 200) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }
  if (store.getUserByName(username)) return res.status(409).json({ error: 'That username is taken.' });

  const hash = await bcrypt.hash(password, 12);
  let user;
  try {
    // The first account adopts data from the very old single-user version, if present.
    ({ user } = store.createUser({ username, hash, allowSignup: ALLOW_SIGNUP }));
  } catch (e) {
    if (e instanceof SignupClosedError) return res.status(403).json({ error: 'Sign-ups are disabled.' });
    if (e instanceof UsernameTakenError) return res.status(409).json({ error: 'That username is taken.' });
    throw e;
  }

  req.session = { uid: user.id };
  res.json({ success: true, username: user.username });
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  const user = typeof username === 'string' ? store.getUserByName(username) : null;
  const ok = await bcrypt.compare(typeof password === 'string' ? password : '', user ? user.hash : DUMMY_HASH);
  if (!user || !ok) return res.status(401).json({ error: 'Wrong username or password.' });
  req.session = { uid: user.id };
  res.json({ success: true, username: user.username });
});

app.post('/api/auth/logout', (req, res) => {
  req.session = null;
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// Login page (public). Everything after this line requires a session.
// ---------------------------------------------------------------------------
app.get('/login.html', (req, res) => {
  if (store.getUserById(req.session?.uid)) return res.redirect('/');
  res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

function requireAuth(req, res, next) {
  const user = store.getUserById(req.session?.uid);
  if (user) {
    req.user = user;
    return next();
  }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'unauthenticated' });
  res.redirect('/login.html');
}
app.use(requireAuth);

// Frontend (only the public/ folder is ever served; server code and data are not reachable)
app.use(express.static(PUBLIC_DIR));

// ---------------------------------------------------------------------------
// Entries (per user)
// ---------------------------------------------------------------------------
app.get('/api/entries', (req, res) => {
  try {
    res.json(store.listEntries(req.user.id));
  } catch (e) {
    console.error('Reading entries failed:', e);
    res.status(500).send('Error reading data');
  }
});

app.post('/api/entries', (req, res) => {
  if (!Array.isArray(req.body)) return res.status(400).send('Expected an array');
  try {
    store.replaceEntries(req.user.id, req.body);
    res.json({ success: true });
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).send(e.message);
    console.error('Saving entries failed:', e);
    res.status(500).send('Error saving data');
  }
});

// ---------------------------------------------------------------------------
// Files (per user). Stored compressed in the database; decompressed and
// checksum-verified on every read.
// ---------------------------------------------------------------------------
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
});

app.post('/api/upload', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const packed = await codec.compressFile(req.file.buffer, req.file.originalname);
  const filename = store.addFile(req.user.id, req.file.originalname, packed);
  res.json({
    success: true,
    filename,
    url: `/data/${filename}`,
    size: packed.rawSize,
    storedSize: packed.data.length,
    compression: packed.codec,
  });
});

app.get('/api/files', (req, res) => {
  try {
    res.json(store.listFileNames(req.user.id));
  } catch (e) {
    console.error('Listing files failed:', e);
    res.status(500).send('Error reading files');
  }
});

// Same URL the frontend already uses for links: /data/<filename>
// Uploads are sandboxed so an uploaded .html file can't run scripts on your origin.
async function sendUserFile(req, res, { download } = {}) {
  const name = path.basename(req.params.name);
  const row = store.getFile(req.user.id, name);
  if (!row) return res.status(404).send('File not found');
  const body = await codec.decompressFile(row);
  res.set('Content-Security-Policy', 'sandbox');
  res.set('Cache-Control', 'private, no-cache');
  if (download) res.attachment(name);
  else res.type(path.extname(name) || '.bin');
  res.send(body);
}
app.get('/data/:name', (req, res) => sendUserFile(req, res));
app.get('/api/files/:name', (req, res) => sendUserFile(req, res, { download: true }));

// DELETE /api/files/:name?entryId=<entryId>
app.delete('/api/files/:name', (req, res) => {
  const name = path.basename(req.params.name);
  const entryId = typeof req.query.entryId === 'string' ? req.query.entryId : undefined;
  try {
    const result = store.removeFile(req.user.id, name, entryId);
    res.status(result.success ? 200 : 409).json(result);
  } catch (e) {
    console.error('Deleting file failed:', e);
    res.status(500).send('Error deleting file');
  }
});

// Multer / other errors
app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large (10 MB max)' });
  if (err instanceof CorruptDataError) {
    console.error('Stored data failed its integrity check:', err.message);
    return res.status(500).json({ error: 'Stored data failed its integrity check. Restore from a backup.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Internship Ledger running on http://0.0.0.0:${PORT}`);
  console.log(`Data directory: ${DATA_DIR} | database: ledger.db (${store.journalMode}) | users: ${store.countUsers()} | sign-ups: ${signupOpen() ? 'open' : 'closed'}`);
});

// Docker sends SIGTERM on `docker stop`: finish in-flight requests, then close the database cleanly.
function shutdown() {
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
