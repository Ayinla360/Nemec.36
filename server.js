// Minimal Express backend for NEMEC (SQLite + admin token)
// - Public: POST /api/users (register), POST /api/posts, GET /api/posts
// - Admin (requires Authorization: Bearer <TOKEN>): GET /api/users, DELETE /api/users/:id, admin import/export/backup

const express = require('express');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const sqlite3 = require('sqlite3').verbose();
require('dotenv').config();

const DB_FILE = path.join(__dirname, 'nemec.db');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const BACKUPS_DIR = path.join(__dirname, 'backups');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });

// Admin token
let ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
if (!ADMIN_TOKEN) {
  ADMIN_TOKEN = uuidv4();
  console.log('Generated ADMIN_TOKEN:', ADMIN_TOKEN);
} else {
  console.log('Using ADMIN_TOKEN from environment');
}

// open sqlite db
const db = new sqlite3.Database(DB_FILE);

function runSql(sql, params=[]) {
  return new Promise((resolve, reject)=>{
    db.run(sql, params, function(err){ if (err) return reject(err); resolve(this); });
  });
}
function allSql(sql, params=[]) { return new Promise((res, rej)=> db.all(sql, params, (e, r)=> e?rej(e):res(r))); }
function getSql(sql, params=[]) { return new Promise((res, rej)=> db.get(sql, params, (e, r)=> e?rej(e):res(r))); }

async function initDb() {
  await runSql(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, name TEXT, email TEXT UNIQUE, phoneNumber TEXT, department TEXT, service TEXT, description TEXT, profilePic TEXT, productPic TEXT, registeredAt INTEGER
  )`);
  await runSql(`CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY, title TEXT, description TEXT, department TEXT, image TEXT, video TEXT, audio TEXT, authorEmail TEXT, createdAt INTEGER
  )`);
}

function saveDataUrlToFile(dataUrl, folder = UPLOAD_DIR) {
  if (!dataUrl || !dataUrl.includes(',')) return null;
  const parts = dataUrl.split(',');
  const meta = parts[0];
  const b64 = parts[1];
  const m = /data:(.*?);base64/.exec(meta);
  const mime = m ? m[1] : 'application/octet-stream';
  // strip non-ASCII characters from extension (use hex escapes to avoid embedded control chars)
  const ext = (mime.split('/')[1] || 'bin').replace(/[^\x00-\x7F]/g, '');
  const filename = `${uuidv4()}.${ext}`;
  const filepath = path.join(folder, filename);
  const buf = Buffer.from(b64, 'base64');
  fs.writeFileSync(filepath, buf);
  return '/uploads/' + filename;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '100mb' }));
app.use('/uploads', express.static(UPLOAD_DIR));

// admin middleware
function requireAdmin(req, res, next) {
  const auth = (req.headers.authorization||'').trim();
  let token = '';
  if (auth.toLowerCase().startsWith('bearer ')) token = auth.slice(7).trim();
  else if (req.query && req.query.admin) token = req.query.admin;
  if (!token || token !== ADMIN_TOKEN) return res.status(401).json({ error: 'Unauthorized (admin token required)' });
  next();
}

// initialize DB
initDb().catch(e=>{ console.error('DB init failed', e); process.exit(1); });

// Public endpoints
app.post('/api/users', async (req, res) => {
  const body = req.body || {};
  if (!body.email || !body.name) return res.status(400).json({ error: 'name and email required' });
  try {
    const id = uuidv4();
    let profilePic = null; let productPic = null;
    if (body.profilePic && body.profilePic.startsWith('data:')) profilePic = saveDataUrlToFile(body.profilePic);
    else if (body.profilePic) profilePic = body.profilePic;
    if (body.productPic && body.productPic.startsWith('data:')) productPic = saveDataUrlToFile(body.productPic);
    else if (body.productPic) productPic = body.productPic;
    await runSql(`INSERT INTO users (id,name,email,phoneNumber,department,service,description,profilePic,productPic,registeredAt) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, body.name, body.email, body.phoneNumber||'', body.department||'', body.service||'', body.description||'', profilePic||'', productPic||'', Date.now()]);
    const u = await getSql('SELECT * FROM users WHERE id = ?', [id]);
    res.json(u);
  } catch (err) {
    if (err && err.message && err.message.includes('UNIQUE')) return res.status(409).json({ error: 'User already exists' });
    console.error(err); res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/posts', async (req, res) => {
  const b = req.body || {};
  try {
    const id = uuidv4();
    let image=null, video=null, audio=null;
    if (b.image && b.image.startsWith('data:')) image = saveDataUrlToFile(b.image);
    else if (b.image) image = b.image;
    if (b.video && b.video.startsWith('data:')) video = saveDataUrlToFile(b.video);
    else if (b.video) video = b.video;
    if (b.audio && b.audio.startsWith('data:')) audio = saveDataUrlToFile(b.audio);
    else if (b.audio) audio = b.audio;
    await runSql(`INSERT INTO posts (id,title,description,department,image,video,audio,authorEmail,createdAt) VALUES (?,?,?,?,?,?,?,?,?)`,
      [id, b.title||'', b.description||'', b.department||'', image||'', video||'', audio||'', b.authorEmail||'', Date.now()]);
    const p = await getSql('SELECT * FROM posts WHERE id = ?', [id]);
    res.json(p);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/posts', async (req, res) => {
  try { const rows = await allSql('SELECT * FROM posts ORDER BY createdAt DESC'); res.json(rows); } catch(e){ res.status(500).json({ error:'Server error' }); }
});

// Admin endpoints (protected)
app.get('/api/users', requireAdmin, async (req, res) => {
  try { const rows = await allSql('SELECT * FROM users ORDER BY registeredAt DESC'); res.json(rows); } catch(e){ res.status(500).json({ error:'Server error' }); }
});

app.delete('/api/users/:id', requireAdmin, async (req, res) => {
  const id = req.params.id;
  try { const r = await runSql('DELETE FROM users WHERE id = ? OR lower(email)=?', [id, (id||'').toLowerCase()]); res.json({ deleted: r.changes || 0 }); } catch(e){ res.status(500).json({ error:'Server error' }); }
});

app.delete('/api/posts/:id', requireAdmin, async (req, res) => {
  const id = req.params.id;
  try { const r = await runSql('DELETE FROM posts WHERE id = ?', [id]); res.json({ deleted: r.changes || 0 }); } catch(e){ res.status(500).json({ error:'Server error' }); }
});

// Admin export/import
app.get('/api/admin/export', requireAdmin, async (req, res) => {
  try {
    const users = await allSql('SELECT * FROM users');
    const posts = await allSql('SELECT * FROM posts');
    res.json({ users, posts });
  } catch(e){ res.status(500).json({ error:'Server error' }); }
});

app.post('/api/admin/import', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const users = Array.isArray(body.users) ? body.users : [];
    const posts = Array.isArray(body.posts) ? body.posts : [];
    // simple insert if not exists by email or id
    for (const u of users) {
      try {
        const id = u.id || uuidv4();
        await runSql(`INSERT OR IGNORE INTO users (id,name,email,phoneNumber,department,service,description,profilePic,productPic,registeredAt) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [id, u.name||'', u.email||'', u.phoneNumber||'', u.department||'', u.service||'', u.description||'', u.profilePic||'', u.productPic||'', u.registeredAt?Number(u.registeredAt):Date.now()]);
      } catch(e) { /* ignore single errors */ }
    }
    for (const p of posts) {
      try {
        const id = p.id || uuidv4();
        await runSql(`INSERT OR IGNORE INTO posts (id,title,description,department,image,video,audio,authorEmail,createdAt) VALUES (?,?,?,?,?,?,?,?,?)`,
          [id, p.title||'', p.description||'', p.department||'', p.image||'', p.video||'', p.audio||'', p.authorEmail||'', p.createdAt?Number(p.createdAt):Date.now()]);
      } catch(e) { }
    }
    res.json({ imported:{ users: users.length, posts: posts.length } });
  } catch(e){ console.error(e); res.status(500).json({ error:'Server error' }); }
});

app.post('/api/admin/backup', requireAdmin, async (req, res) => {
  try {
    const ts = Date.now();
    const out = { users: await allSql('SELECT * FROM users'), posts: await allSql('SELECT * FROM posts') };
    const file = path.join(BACKUPS_DIR, `backup-${ts}.json`);
    fs.writeFileSync(file, JSON.stringify(out, null, 2), 'utf8');
    res.json({ backup: path.basename(file) });
  } catch(e){ console.error(e); res.status(500).json({ error:'Server error' }); }
});

// stats (admin-only)
app.get('/api/stats', requireAdmin, async (req, res) => {
  try {
    const u = await getSql('SELECT COUNT(1) as c FROM users');
    const p = await getSql('SELECT COUNT(1) as c FROM posts');
    res.json({ users: u.c||0, posts: p.c||0 });
  } catch(e){ res.status(500).json({ error:'Server error' }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('NEMEC backend running on port', PORT));

