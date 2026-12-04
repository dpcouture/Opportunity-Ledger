const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const cookieSession = require('cookie-session');
const rateLimit = require('express-rate-limit');

// ---------------------------------------------------------------------------
// Config (all overridable with environment variables)
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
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
// Small storage helpers (atomic writes so a crash can't corrupt a JSON file)
// ---------------------------------------------------------------------------
async function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2));
  await fsp.rename(tmp, file);
}

async function readJson(file, fallback) {
  try {
    return JSON.parse((await fsp.readFile(file, 'utf8')) || 'null') ?? fallback;
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------
let users = [];
try {
  users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}
const saveUsers = () => writeJsonAtomic(USERS_FILE, users);
const findByName = (name) => users.find((u) => u.username.toLowerCase() === String(name).toLowerCase());
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12); // equalises timing for unknown usernames

const userDir = (id) => path.join(DATA_DIR, 'u', id);
const entriesFile = (id) => path.join(userDir(id), 'entries.json');
const filesDir = (id) => path.join(userDir(id), 'files');

// If you're upgrading from the old single-user version, the first account that
// gets created adopts the existing data.json and uploaded files.
async function adoptLegacyData(id) {
  const legacy = path.join(DATA_DIR, 'data.json');
  if (!fs.existsSync(legacy)) return;
  await fsp.mkdir(filesDir(id), { recursive: true });
  await fsp.rename(legacy, entriesFile(id));
  for (const f of await fsp.readdir(DATA_DIR, { withFileTypes: true })) {
    if (f.isFile() && /^\d+-/.test(f.name)) {
      await fsp.rename(path.join(DATA_DIR, f.name), path.join(filesDir(id), f.name));
    }
  }
  console.log(`Migrated legacy data.json and uploads to user ${id}`);
}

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
const signupOpen = () => users.length === 0 || ALLOW_SIGNUP;

app.get('/api/auth/status', (req, res) => {
  res.json({ hasUsers: users.length > 0, signupOpen: signupOpen() });
});

app.get('/api/auth/me', (req, res) => {
  const u = users.find((x) => x.id === req.session?.uid);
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
  if (findByName(username)) return res.status(409).json({ error: 'That username is taken.' });

  const user = {
    id: crypto.randomUUID(),
    username,
    hash: await bcrypt.hash(password, 12),
    createdAt: new Date().toISOString(),
  };
  const isFirst = users.length === 0;
  users.push(user);
  await saveUsers();
  await fsp.mkdir(filesDir(user.id), { recursive: true });
  if (isFirst) await adoptLegacyData(user.id);

  req.session = { uid: user.id };
  res.json({ success: true, username: user.username });
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  const user = typeof username === 'string' ? findByName(username) : null;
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
  if (users.some((u) => u.id === req.session?.uid)) return res.redirect('/');
  res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

function requireAuth(req, res, next) {
  const user = users.find((u) => u.id === req.session?.uid);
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
app.get('/api/entries', async (req, res) => {
  try {
    res.json(await readJson(entriesFile(req.user.id), []));
  } catch {
    res.status(500).send('Error reading data');
  }
});

app.post('/api/entries', async (req, res) => {
  if (!Array.isArray(req.body)) return res.status(400).send('Expected an array');
  try {
    await fsp.mkdir(userDir(req.user.id), { recursive: true });
    await writeJsonAtomic(entriesFile(req.user.id), req.body);
    res.json({ success: true });
  } catch {
    res.status(500).send('Error saving data');
  }
});

// ---------------------------------------------------------------------------
// Files (per user)
// ---------------------------------------------------------------------------
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = filesDir(req.user.id);
      fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
    },
    filename: (req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}-${safe}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
});

app.post('/api/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  res.json({ success: true, filename: req.file.filename, url: `/data/${req.file.filename}` });
});

app.get('/api/files', async (req, res) => {
  try {
    res.json(await fsp.readdir(filesDir(req.user.id)));
  } catch (e) {
    if (e.code === 'ENOENT') return res.json([]);
    res.status(500).send('Error reading files');
  }
});

// Same URL the frontend already uses for links: /data/<filename>
// Uploads are sandboxed so an uploaded .html file can't run scripts on your origin.
function sendUserFile(req, res, { download } = {}) {
  const name = path.basename(req.params.name);
  const filePath = path.join(filesDir(req.user.id), name);
  if (!fs.existsSync(filePath)) return res.status(404).send('File not found');
  res.set('Content-Security-Policy', 'sandbox');
  if (download) return res.download(filePath);
  res.sendFile(filePath);
}
app.get('/data/:name', (req, res) => sendUserFile(req, res));
app.get('/api/files/:name', (req, res) => sendUserFile(req, res, { download: true }));

// DELETE /api/files/:name?entryId=<entryId>
app.delete('/api/files/:name', async (req, res) => {
  const name = path.basename(req.params.name);
  const entryId = req.query.entryId;
  const filePath = path.join(filesDir(req.user.id), name);

  let data;
  try {
    data = await readJson(entriesFile(req.user.id), []);
  } catch {
    return res.status(500).send('Malformed data file');
  }

  if (entryId) {
    const entry = data.find((x) => x.id === entryId);
    if (entry && Array.isArray(entry.files)) {
      entry.files = entry.files.filter((f) => f !== name);
      try {
        await writeJsonAtomic(entriesFile(req.user.id), data);
      } catch {
        return res.status(500).send('Error updating data file');
      }
    }
  }

  const stillReferenced = data.some((x) => Array.isArray(x.files) && x.files.includes(name));
  if (!fs.existsSync(filePath)) {
    return res.json({ success: true, deleted: false, reason: 'file-not-found', stillReferenced });
  }
  if (stillReferenced) return res.status(409).json({ success: false, reason: 'still-referenced' });

  fs.unlink(filePath, (err) => {
    if (err) return res.status(500).send('Error deleting file');
    res.json({ success: true, deleted: true });
  });
});

// Multer / other errors
app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large (10 MB max)' });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Internship Ledger running on http://0.0.0.0:${PORT}`);
  console.log(`Data directory: ${DATA_DIR} | users: ${users.length} | sign-ups: ${signupOpen() ? 'open' : 'closed'}`);
});