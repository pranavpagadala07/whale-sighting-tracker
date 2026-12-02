const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite'); // built into Node 22.13+, nothing to compile
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const DATA_DIR = process.env.DATA_DIR || __dirname; // point at a persistent disk when hosting
fs.mkdirSync(DATA_DIR, { recursive: true });
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const SPECIES = ['Humpback Whale', 'Blue Whale', 'Orca', 'Sperm Whale', 'Gray Whale', 'Other'];

const SEED = [
  { species: 'Humpback Whale', timestamp: '2026-07-14T10:30:00.000Z', lat: 42.35, lng: -70.30, notes: 'Breaching near Stellwagen Bank, group of 3.' },
  { species: 'Blue Whale', timestamp: '2026-08-02T10:30:00.000Z', lat: 34.15, lng: -119.80, notes: 'Feeding on krill off Santa Barbara Channel.' },
  { species: 'Orca', timestamp: '2026-06-21T10:30:00.000Z', lat: 48.50, lng: -123.20, notes: 'Pod of 6 hunting near San Juan Islands.' },
  { species: 'Humpback Whale', timestamp: '2026-09-10T10:30:00.000Z', lat: -20.60, lng: 164.90, notes: 'Mother and calf in shallow lagoon waters.' },
  { species: 'Blue Whale', timestamp: '2026-05-30T10:30:00.000Z', lat: 6.90, lng: 79.60, notes: 'Spotted from a whale-watching boat off Sri Lanka.' }
];

// ---- JWT secret (env var, or generated once and kept in .jwt_secret) ----
function getSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (IS_PROD) throw new Error('JWT_SECRET environment variable is required in production.');
  const f = path.join(DATA_DIR, '.jwt_secret');
  try { return fs.readFileSync(f, 'utf8'); }
  catch {
    const s = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(f, s, { mode: 0o600 });
    return s;
  }
}
const SECRET = getSecret();

// ---- database ----
const db = new DatabaseSync(path.join(DATA_DIR, 'whale.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sightings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    species TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    timestamp TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sightings_species ON sightings(species);
`);

// add the photo column to databases created before photo uploads existed
if (!db.prepare('PRAGMA table_info(sightings)').all().some(c => c.name === 'photo')) {
  db.exec('ALTER TABLE sightings ADD COLUMN photo TEXT');
}

// first run: import the old data.json if it exists, otherwise the samples
if (db.prepare('SELECT COUNT(*) AS c FROM sightings').get().c === 0) {
  let rows = SEED;
  try { rows = JSON.parse(fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8')); } catch {}
  const ins = db.prepare('INSERT INTO sightings (species, lat, lng, notes, timestamp) VALUES (?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  try {
    rows.forEach(s => ins.run(s.species, s.lat, s.lng, s.notes || '', s.timestamp));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

const LIST_SQL = `SELECT s.id, s.species, s.lat, s.lng, s.notes, s.timestamp, s.photo,
                         s.user_id AS userId, u.username
                  FROM sightings s LEFT JOIN users u ON u.id = s.user_id`;

// ---- auth helpers ----
function setSession(res, user) {
  const token = jwt.sign({ id: user.id, username: user.username }, SECRET, { expiresIn: '7d' });
  res.cookie('token', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_PROD,
    maxAge: 7 * 24 * 3600 * 1000
  });
}
function auth(req, res, next) {
  req.user = null;
  try {
    const p = jwt.verify(req.cookies.token, SECRET);
    // the account must still exist (the database can be reset on a free host while the cookie lives on)
    const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(p.id);
    if (u && u.username === p.username) req.user = { id: u.id, username: u.username };
  } catch {}
  next();
}
function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in first.' });
  next();
}
function credentialsError(username, password) {
  if (typeof username !== 'string' || !/^[A-Za-z0-9_]{3,20}$/.test(username))
    return 'Username must be 3-20 characters: letters, numbers or underscore.';
  if (typeof password !== 'string' || password.length < 8 || password.length > 72)
    return 'Password must be 8-72 characters.';
  return null;
}

// ---- app ----
const app = express();
if (IS_PROD) app.set('trust proxy', 1); // behind the host's proxy: real client IPs + HTTPS detection
app.get('/healthz', (req, res) => res.send('ok'));
app.use(helmet({
  contentSecurityPolicy: false, // the page loads Tailwind/Leaflet/Chart.js from CDNs; a strict CSP needs a build step
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' } // OpenStreetMap tiles need a Referer header
}));
const limiterOpts = { standardHeaders: 'draft-7', legacyHeaders: false };
app.use('/api/', rateLimit({ ...limiterOpts, windowMs: 60 * 1000, limit: 120,
  message: { error: 'Too many requests. Please slow down.' } }));
app.use(['/api/login', '/api/register'], rateLimit({ ...limiterOpts, windowMs: 15 * 60 * 1000, limit: 20,
  skipSuccessfulRequests: true, message: { error: 'Too many attempts. Try again in 15 minutes.' } }));
app.use('/api/sightings', express.json({ limit: '3mb' })); // photos arrive as base64 JSON
app.use(express.json({ limit: '10kb' }));
app.use(cookieParser());
app.use(auth);
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR, {
  maxAge: '7d',
  setHeaders: res => res.setHeader('X-Content-Type-Options', 'nosniff')
}));

app.post('/api/register', (req, res) => {
  const { username, password } = req.body || {};
  const err = credentialsError(username, password);
  if (err) return res.status(400).json({ error: err });
  try {
    const hash = bcrypt.hashSync(password, 10);
    const info = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(username, hash);
    const user = { id: info.lastInsertRowid, username };
    setSession(res, user);
    res.status(201).json(user);
  } catch (e) {
    if (/UNIQUE/i.test(String(e.message))) return res.status(409).json({ error: 'That username is taken.' });
    console.error(e);
    res.status(500).json({ error: 'Could not create account.' });
  }
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const row = typeof username === 'string' && typeof password === 'string'
    ? db.prepare('SELECT * FROM users WHERE username = ?').get(username) : null;
  if (!row || !bcrypt.compareSync(password, row.password_hash))
    return res.status(401).json({ error: 'Invalid username or password.' });
  const user = { id: row.id, username: row.username };
  setSession(res, user);
  res.json(user);
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ id: req.user.id, username: req.user.username });
});

app.get('/api/sightings', (req, res) => {
  res.json(db.prepare(LIST_SQL + ' ORDER BY s.timestamp DESC').all());
});

app.post('/api/sightings', requireAuth, (req, res) => {
  const { species, lat, lng, notes, photo } = req.body || {};
  const la = Number(lat), lo = Number(lng);
  if (!SPECIES.includes(species)) return res.status(400).json({ error: 'Invalid species.' });
  if (!Number.isFinite(la) || la < -90 || la > 90) return res.status(400).json({ error: 'Latitude must be between -90 and 90.' });
  if (!Number.isFinite(lo) || lo < -180 || lo > 180) return res.status(400).json({ error: 'Longitude must be between -180 and 180.' });
  if (notes !== undefined && (typeof notes !== 'string' || notes.length > 500))
    return res.status(400).json({ error: 'Notes must be text up to 500 characters.' });

  // optional photo: the browser sends a resized JPEG as a data URL; we check it and save it as a file
  let photoUrl = null;
  if (photo !== undefined && photo !== null && photo !== '') {
    const prefix = 'data:image/jpeg;base64,';
    if (typeof photo !== 'string' || !photo.startsWith(prefix))
      return res.status(400).json({ error: 'Photo must be a JPEG image.' });
    const buf = Buffer.from(photo.slice(prefix.length), 'base64');
    if (buf.length < 4 || buf.length > 1500000)
      return res.status(400).json({ error: 'Photo is too large (max 1.5 MB after resizing).' });
    if (buf[0] !== 0xFF || buf[1] !== 0xD8 || buf[2] !== 0xFF)
      return res.status(400).json({ error: 'Photo is not a valid JPEG.' });
    const name = crypto.randomUUID() + '.jpg';
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    photoUrl = '/uploads/' + name;
  }

  const info = db.prepare('INSERT INTO sightings (user_id, species, lat, lng, notes, timestamp, photo) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(req.user.id, species, la, lo, (notes || '').trim(), new Date().toISOString(), photoUrl);
  res.status(201).json(db.prepare(LIST_SQL + ' WHERE s.id = ?').get(info.lastInsertRowid));
});

app.delete('/api/sightings/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT user_id, photo FROM sightings WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Sighting not found.' });
  if (row.user_id !== req.user.id) return res.status(403).json({ error: 'You can only delete your own sightings.' });
  db.prepare('DELETE FROM sightings WHERE id = ?').run(req.params.id);
  if (row.photo) fs.unlink(path.join(UPLOAD_DIR, path.basename(row.photo)), () => {});
  res.json({ ok: true });
});

app.get('/api/stats', (req, res) => {
  const count = sql => db.prepare(sql).get().c;
  res.json({
    total: count('SELECT COUNT(*) AS c FROM sightings'),
    users: count('SELECT COUNT(*) AS c FROM users'),
    bySpecies: db.prepare('SELECT species, COUNT(*) AS count FROM sightings GROUP BY species ORDER BY count DESC').all(),
    byMonth: db.prepare('SELECT substr(timestamp, 1, 7) AS month, COUNT(*) AS count FROM sightings GROUP BY month ORDER BY month').all(),
    topContributors: db.prepare(`SELECT u.username, COUNT(*) AS count FROM sightings s
      JOIN users u ON u.id = s.user_id GROUP BY u.id ORDER BY count DESC, u.username LIMIT 5`).all()
  });
});

app.listen(PORT, () => console.log(`Whale tracker running at http://localhost:${PORT}`));
