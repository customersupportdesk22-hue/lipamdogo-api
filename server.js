const express = require('express');
const path = require('path');
const cors = require('cors');
const { Pool } = require('pg');
const crypto = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

const app = express();
app.set('trust proxy', 1);
app.use(cors());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const flow = require('./payflow')({ pool, app, express, sendTelegram, isAdminReq });
const assistant = require('./assistant')({ pool, flow });
const productAI = require('./productai');
// HashPay webhook needs the raw body for the signature check, so it is mounted before the JSON parser
flow.mountWebhook();

app.use(express.json({ limit: '25mb' }));

// ==================== FRONTEND PAGES ====================
// These files are stored in the repository root alongside server.js.
app.get(['/', '/index.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get(['/admin', '/admin.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get(['/admin-chat', '/admin-chat.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'admin-chat.html'));
});

// (database pool is created at the top of the file)

// ==================== R2 CLIENT ====================
const r2 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY,
    secretAccessKey: process.env.R2_SECRET_KEY
  }
});

// ==================== HELPERS ====================
// Admin sessions: admin_<id>_<issuedAt>_<hmac>. The signature stops anyone forging a token; sessions last 30 days.
const TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || crypto.createHash('sha256').update('lipa-admin|' + (process.env.DATABASE_URL || '') + '|' + (process.env.R2_SECRET_KEY || '')).digest('hex');
function signAdminToken(id) {
  const body = 'admin_' + id + '_' + Date.now();
  return body + '_' + crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('hex').slice(0, 40);
}
function isAdminReq(req) {
  const token = String(req.headers.authorization || '').replace('Bearer ', '');
  const m = token.match(/^(admin_(\d+)_(\d+))_([a-f0-9]{40})$/);
  if (!m) return false;
  const exp = crypto.createHmac('sha256', TOKEN_SECRET).update(m[1]).digest('hex').slice(0, 40);
  const a = Buffer.from(m[4]), b = Buffer.from(exp);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return Date.now() - Number(m[3]) < 30 * 24 * 3600 * 1000;
}
// Passwords: salted scrypt ("scrypt$salt$hash"). Old unsalted SHA-256 hashes still work and are upgraded automatically at the next login.
const scryptAsync = (pwd, salt) => new Promise((ok, no) => crypto.scrypt(String(pwd), salt, 64, (e, k) => (e ? no(e) : ok(k))));
async function hashPwd(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  return 'scrypt$' + salt + '$' + (await scryptAsync(pwd, salt)).toString('hex');
}
const isLegacyHash = stored => !String(stored || '').startsWith('scrypt$');
async function checkPwd(pwd, stored) {
  stored = String(stored || '');
  let a, b;
  if (!isLegacyHash(stored)) {
    const [, salt, h] = stored.split('$');
    if (!salt || !h) return false;
    a = Buffer.from(h, 'hex'); b = await scryptAsync(pwd, salt);
  } else { a = Buffer.from(stored); b = Buffer.from(crypto.createHash('sha256').update(String(pwd)).digest('hex')); }
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// Brute-force guard: 10 failed attempts per 15 minutes for the same address + account.
const failLog = new Map();
function tooMany(req, who) {
  const k = req.ip + '|' + String(who || '').toLowerCase().slice(0, 80), now = Date.now();
  const arr = (failLog.get(k) || []).filter(t => now - t < 15 * 60 * 1000);
  failLog.set(k, arr);
  return arr.length >= 10;
}
const noteFail = (req, who) => { const k = req.ip + '|' + String(who || '').toLowerCase().slice(0, 80); (failLog.get(k) || failLog.set(k, []).get(k)).push(Date.now()); };
setInterval(() => { const now = Date.now(); for (const [k, v] of failLog) if (!v.some(t => now - t < 900000)) failLog.delete(k); }, 600000).unref();

// Telegram alerts. Failures used to be silent, so a wrong token / chat id / blocked bot looked like "no notifications".
// Now every failure is logged and remembered, and /api/admin/telegram-test (button in the admin chat) shows the exact reason.
const tgState = { configured: false, lastOk: 0, lastError: '', lastErrorAt: 0, sent: 0, failed: 0 };
async function sendTelegram(message) {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim().replace(/^["']|["']$/g, '');
  const chat = String(process.env.TELEGRAM_CHAT_ID || '').trim().replace(/^["']|["']$/g, '');
  tgState.configured = !!(token && chat);
  if (!tgState.configured) {
    tgState.lastError = 'TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set in Render > Environment';
    tgState.lastErrorAt = Date.now(); tgState.failed++;
    console.error('[telegram]', tgState.lastError);
    return false;
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: String(message).slice(0, 4000), disable_web_page_preview: true })
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok) { tgState.lastOk = Date.now(); tgState.sent++; return true; }
      // Telegram answered but refused: bad token (401), bot blocked / not in chat (403), wrong chat id (400)...
      tgState.lastError = 'Telegram refused (' + r.status + '): ' + (j.description || 'unknown reason');
      tgState.lastErrorAt = Date.now(); tgState.failed++;
      console.error('[telegram]', tgState.lastError);
      return false;
    } catch (e) {
      tgState.lastError = 'Could not reach Telegram: ' + (e.name === 'AbortError' ? 'timed out' : e.message);
      tgState.lastErrorAt = Date.now();
      if (attempt === 2) { tgState.failed++; console.error('[telegram]', tgState.lastError); }
    } finally { clearTimeout(t); }
  }
  return false;
}

// Rotate between Cloudinary #1 and #2
let cloudinaryCounter = 0;
function getNextCloudinary() {
  cloudinaryCounter++;
  return (cloudinaryCounter % 2 === 1)
    ? process.env.CLOUDINARY_CLOUD_NAME_1
    : process.env.CLOUDINARY_CLOUD_NAME_2;
}

// ==================== HEALTH ====================
app.get('/api/admin/ai-status', (req, res) => {
  if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
  res.json({ keySet: !!process.env.GEMINI_API_KEY, enabled: assistant.enabled(), duty: flow.isDuty(), cloudflare: !!(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN), lastOk: assistant.state.lastOk, lastError: assistant.state.lastError, lastErrorAt: assistant.state.lastErrorAt, replies: assistant.state.replies, telegram: Object.assign({}, tgState, { configured: !!(String(process.env.TELEGRAM_BOT_TOKEN || '').trim() && String(process.env.TELEGRAM_CHAT_ID || '').trim()) }) });
});
app.post('/api/admin/telegram-test', async (req, res) => {
  if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
  const ok = await sendTelegram('✅ Telegram test from Lipa Mdogo Mdogo admin. If you can read this, alerts are working.');
  res.json({ ok, error: ok ? '' : tgState.lastError });
});
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// ==================== RECEIPT VERIFICATION (the QR code on the receipt opens this) ====================
// Shows only the status, amounts and the customer's first name + initial: enough to confirm a receipt is real, nothing private.
const escHtml = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
app.get('/verify/:ref', async (req, res) => {
  try {
    const ref = String(req.params.ref || '').slice(0, 40);
    const r = /^ORD-\d{6,20}$/.test(ref) ? await pool.query('SELECT customer_name, total_value, deposit_total, payment_status, created_at FROM orders WHERE ref=$1', [ref]) : { rows: [] };
    const o = r.rows[0], paid = o && o.payment_status === 'paid';
    const parts = o ? String(o.customer_name || '').trim().split(/\s+/) : [], who = parts.length ? parts[0] + (parts[1] ? ' ' + parts[1][0] + '.' : '') : '';
    const kes = n => 'KES ' + Number(n || 0).toLocaleString('en-US');
    res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Receipt check - Lipa Mdogo Mdogo</title>
<style>body{font-family:system-ui,sans-serif;background:#eef2f7;margin:0;padding:24px;display:flex;justify-content:center}.c{background:#fff;max-width:380px;width:100%;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.1)}.h{background:#0d2f57;color:#fff;padding:16px}.h small{opacity:.7;letter-spacing:1.4px;font-weight:700;font-size:11px}.h div{font-size:19px;font-weight:800;margin-top:2px}.b{padding:16px}.r{display:flex;justify-content:space-between;padding:6px 0;color:#546e7a;font-size:14px}.r b{color:#0f2a4a}.s{margin-top:12px;padding:12px;border-radius:10px;font-weight:800;text-align:center}.ok{background:#e6f6ea;color:#14622b}.due{background:#fff3e0;color:#8a4b00}.no{background:#ffebee;color:#c62828}</style></head><body><div class="c"><div class="h"><small>LIPA MDOGO MDOGO</small><div>Receipt check</div></div><div class="b">${o
      ? `<div class="r"><span>Receipt no.</span><b>${escHtml(ref)}</b></div><div class="r"><span>Customer</span><b>${escHtml(who)}</b></div><div class="r"><span>Order total</span><b>${kes(o.total_value)}</b></div><div class="r"><span>Deposit</span><b>${kes(o.deposit_total)}</b></div><div class="s ${paid ? 'ok' : 'due'}">${paid ? '✓ Deposit received' : 'Awaiting deposit'}</div>`
      : `<div class="s no">Receipt not found</div><p style="color:#546e7a;font-size:14px">This receipt number is not in our records. Please contact us on 0769 798 473.</p>`}</div></div></body></html>`);
  } catch (e) { res.status(500).type('text').send('Could not check this receipt right now.'); }
});

// ==================== PRODUCTS ====================
app.get('/api/products', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM products WHERE sold_out = false ORDER BY id DESC');
    res.json({ products: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/products/trending', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM products WHERE trending = true AND sold_out = false ORDER BY id DESC LIMIT 12');
    res.json({ products: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM products WHERE id = $1', [req.params.id]);
    res.json({ product: r.rows[0] || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ORDERS ====================
app.post('/api/orders', async (req, res) => {
  try {
    const b = req.body;
    const ref = 'ORD-' + Date.now();
    const r = await pool.query(
      `INSERT INTO orders (ref, customer_name, customer_phone, customer_email, county, area, landmark, full_location, notes, items, total_value, deposit_total, status, payment_ref, payment_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [ref, b.name, b.phone, b.email || '', b.county || '', b.area || '', b.landmark || '', b.location || '', b.notes || '', JSON.stringify(b.items), b.totalValue, b.depositTotal || b.totalValue, b.status || 'pending', b.payment_ref || null, b.payment_status || null]
    );
    const order = r.rows[0];

    const itemsList = (b.items || []).map(i => `• ${i.name} × ${i.qty}`).join('\n');
    const tgMsg = `🛒 NEW ORDER\n\nRef: ${ref}\n\n👤 ${b.name}\n📞 ${b.phone}\n📍 ${b.location}\n\n${itemsList}\n\n💰 Total: KSh ${Number(b.totalValue).toLocaleString()}\n💳 Payment: ${b.payment_status || 'pending'}`;
    await sendTelegram(tgMsg);

    res.json({ order });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/orders/mine', async (req, res) => {
  try {
    const phone = req.query.phone;
    if (!phone) return res.status(400).json({ error: 'Phone required' });
    const r = await pool.query('SELECT * FROM orders WHERE customer_phone = $1 ORDER BY created_at DESC LIMIT 50', [phone]);
    res.json({ orders: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/orders/track', async (req, res) => {
  try {
    const q = req.query.q;
    if (!q) return res.status(400).json({ error: 'Query required' });
    const r = await pool.query('SELECT * FROM orders WHERE customer_phone ILIKE $1 OR ref ILIKE $1 ORDER BY created_at DESC LIMIT 20', ['%' + q + '%']);
    res.json({ orders: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== AUTH ====================
app.post('/api/signup', async (req, res) => {
  try {
    const { name, phone, email, password } = req.body;
    if (!name || !phone || !password) return res.status(400).json({ error: 'Missing fields' });
    if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    const existing = await pool.query('SELECT id FROM users WHERE phone = $1', [phone]);
    if (existing.rows.length > 0) return res.status(409).json({ error: 'Phone already registered' });
    const r = await pool.query(
      'INSERT INTO users (name, phone, email, password_hash) VALUES ($1,$2,$3,$4) RETURNING id, name, phone, email',
      [name, phone, email || '', await hashPwd(password)]
    );
    res.json({ user: r.rows[0], token: 'local_' + r.rows[0].id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Phone/email and password required' });
    if (tooMany(req, email)) return res.status(429).json({ error: 'Too many attempts. Please wait 15 minutes and try again.' });
    const r = await pool.query('SELECT * FROM users WHERE phone = $1 OR email = $1', [email]);
    if (r.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const user = r.rows[0];
    if (!(await checkPwd(password, user.password_hash))) { noteFail(req, email); return res.status(401).json({ error: 'Invalid credentials' }); }
    if (isLegacyHash(user.password_hash)) pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await hashPwd(password), user.id]).catch(() => {});
    res.json({ user: { id: user.id, name: user.name, phone: user.phone, email: user.email }, token: 'local_' + user.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Password reset needs proof. The customer asks for a code, the code arrives on YOUR Telegram, and you give it to them
// only after confirming it is really them (call the number on the account). Codes last 15 minutes and allow 5 tries.
const d9 = s => String(s || '').replace(/\D/g, '').slice(-9);
const codeHash = (d, code) => crypto.createHmac('sha256', TOKEN_SECRET).update('reset|' + d + '|' + code).digest('hex');
const userByPhone = async d => (await pool.query("SELECT id, name, phone FROM users WHERE RIGHT(regexp_replace(phone, '\\D', '', 'g'), 9) = $1 LIMIT 1", [d])).rows[0];
app.post('/api/reset-password/request', async (req, res) => {
  try {
    const d = d9(req.body && req.body.phone);
    if (d.length < 9) return res.status(400).json({ error: 'Please enter your phone number.' });
    if (tooMany(req, 'rq' + d)) return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    noteFail(req, 'rq' + d);
    const u = await userByPhone(d);
    if (u) {
      const code = String(crypto.randomInt(100000, 1000000));
      await pool.query('INSERT INTO password_resets (phone, code_hash, expires_at, attempts) VALUES ($1,$2,$3,0) ON CONFLICT (phone) DO UPDATE SET code_hash=$2, expires_at=$3, attempts=0', [d, codeHash(d, code), Date.now() + 15 * 60 * 1000]);
      sendTelegram('🔑 PASSWORD RESET REQUEST\n' + (u.name || 'Customer') + ' (' + u.phone + ')\nCode: ' + code + '\n\nCall the customer to confirm it is them, then give them this code. It expires in 15 minutes.');
    }
    // same answer whether or not the number has an account
    res.json({ ok: true, message: 'If this number has an account, our team will contact you with a reset code.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/reset-password', async (req, res) => {
  try {
    const { phone, code, newPassword } = req.body || {};
    const d = d9(phone);
    if (d.length < 9 || !code || !newPassword) return res.status(400).json({ error: 'Phone, code and new password required' });
    if (String(newPassword).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    const bad = { error: 'Invalid or expired code. Please request a new one.' };
    const r = (await pool.query('SELECT * FROM password_resets WHERE phone=$1', [d])).rows[0];
    if (!r || Number(r.expires_at) < Date.now() || r.attempts >= 5) { if (r) await pool.query('DELETE FROM password_resets WHERE phone=$1', [d]); return res.status(400).json(bad); }
    const a = Buffer.from(String(r.code_hash)), b = Buffer.from(codeHash(d, String(code).trim()));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { await pool.query('UPDATE password_resets SET attempts=attempts+1 WHERE phone=$1', [d]); return res.status(400).json(bad); }
    const u = await userByPhone(d);
    if (!u) return res.status(400).json(bad);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await hashPwd(newPassword), u.id]);
    await pool.query('DELETE FROM password_resets WHERE phone=$1', [d]);
    res.json({ ok: true, message: 'Password reset successfully' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ADMIN AUTH ====================
app.post('/api/admin/setup', async (req, res) => {
  try {
    const existing = await pool.query('SELECT id FROM admins LIMIT 1');
    if (existing.rows.length > 0) return res.status(403).json({ error: 'Admin already exists' });
    const { email, name, password } = req.body;
    if (!email || !password || password.length < 6) return res.status(400).json({ error: 'Invalid email or password' });
    const r = await pool.query(
      'INSERT INTO admins (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id, email, name',
      [email, name || 'Admin', await hashPwd(password)]
    );
    res.json({ admin: r.rows[0], message: 'Admin created successfully' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    if (tooMany(req, email)) return res.status(429).json({ error: 'Too many attempts. Please wait 15 minutes and try again.' });
    const r = await pool.query('SELECT * FROM admins WHERE email = $1', [email]);
    if (r.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const admin = r.rows[0];
    if (!(await checkPwd(password, admin.password_hash))) { noteFail(req, email); return res.status(401).json({ error: 'Invalid credentials' }); }
    if (isLegacyHash(admin.password_hash)) pool.query('UPDATE admins SET password_hash=$1 WHERE id=$2', [await hashPwd(password), admin.id]).catch(() => {});
    const token = signAdminToken(admin.id);
    res.json({ admin: { id: admin.id, email: admin.email, name: admin.name }, token });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/me', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const id = parseInt(token.split('_')[1]);
    const r = await pool.query('SELECT id, email, name FROM admins WHERE id = $1', [id]);
    if (r.rows.length === 0) return res.status(401).json({ error: 'Unauthorized' });
    res.json({ admin: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ADMIN ORDERS ====================
app.get('/api/admin/orders', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const r = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 200');
    res.json({ orders: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/admin/orders/:id/status', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { status } = req.body;
    const r = await pool.query('UPDATE orders SET status = $1 WHERE id = $2 RETURNING *', [status, req.params.id]);
    res.json({ order: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/orders/:id', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    await pool.query('DELETE FROM orders WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});// ==================== ADMIN PRODUCTS ====================
app.post('/api/admin/products', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const b = req.body;
    const r = await pool.query(
      `INSERT INTO products (name, brand, category, section, price, old_price, deposit, daily, storage, screen, camera, front_camera, chipset, ram, battery, os, badge, img, img2, img3, video_url, trending, sold_out, description, months, network, colours)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING *`,
      [b.name, b.brand, b.category, b.section || 'phones', b.price, b.old_price || b.price, b.deposit || b.price, b.daily || 0, b.storage || '', b.screen || '', b.camera || '', b.front_camera || '', b.chipset || '', b.ram || '', b.battery || '', b.os || '', b.badge || '', b.img || '', b.img2 || '', b.img3 || '', b.video_url || '', b.trending || false, b.sold_out || false, b.description || '', b.months || 6, b.network || '', b.colours || ''] 
    );
    res.json({ product: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/admin/products/:id', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const b = req.body;
    const r = await pool.query(
      `UPDATE products SET name=$1, brand=$2, category=$3, section=$4, price=$5, old_price=$6, deposit=$7, daily=$8, storage=$9, screen=$10, camera=$11, front_camera=$12, chipset=$13, ram=$14, battery=$15, os=$16, badge=$17, img=$18, img2=$19, img3=$20, video_url=$21, trending=$22, sold_out=$23, description=$24, months=$25, network=$26, colours=$27 WHERE id=$28 RETURNING *`,
      [b.name, b.brand, b.category, b.section || 'phones', b.price, b.old_price || b.price, b.deposit || b.price, b.daily || 0, b.storage || '', b.screen || '', b.camera || '', b.front_camera || '', b.chipset || '', b.ram || '', b.battery || '', b.os || '', b.badge || '', b.img || '', b.img2 || '', b.img3 || '', b.video_url || '', b.trending || false, b.sold_out || false, b.description || '', b.months || 6, b.network || '', b.colours || '', req.params.id]
    );
    res.json({ product: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/products/:id', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    await pool.query('DELETE FROM products WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/bulk-products', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { products } = req.body;
    if (!Array.isArray(products) || !products.length) return res.status(400).json({ error: 'No products' });

    const saved = [];
    for (const b of products) {
      try {
        const r = await pool.query(
          `INSERT INTO products (name, brand, category, section, price, old_price, deposit, daily, storage, screen, camera, front_camera, chipset, ram, battery, os, badge, img, img2, img3, video_url, trending, sold_out, description, months, network, colours)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING *`,
          [b.name || '', b.brand || '', b.category || 'Phones', b.section || 'phones', Number(b.price) || 0, Number(b.old_price) || Number(b.price) || 0, Number(b.deposit) || Number(b.price) || 0, Number(b.daily) || 0, b.storage || '', b.screen || '', b.camera || '', b.front_camera || '', b.chipset || '', b.ram || '', b.battery || '', b.os || '', b.badge || '', b.img || '', b.img2 || '', b.img3 || '', b.video_url || '', b.trending || false, b.sold_out || false, b.description || '', Number(b.months) || 6, b.network || '', b.colours || '']
        );
        saved.push(r.rows[0]);
      } catch (err) { /* skip failed row */ }
    }
    res.json({ ok: true, saved: saved.length, products: saved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/users', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const r = await pool.query('SELECT id, name, phone, email, created_at FROM users ORDER BY created_at DESC LIMIT 200');
    res.json({ users: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ADMIN: CHANGE PASSWORD ====================
app.put('/api/admin/password', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const adminId = parseInt(token.split('_')[1]);
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Missing fields' });
    if (newPassword.length < 6) return res.status(400).json({ error: 'Password must be 6+ characters' });

    const r = await pool.query('SELECT * FROM admins WHERE id = $1', [adminId]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Admin not found' });
    const admin = r.rows[0];

    if (!(await checkPwd(currentPassword, admin.password_hash))) {
      return res.status(401).json({ error: 'Current password incorrect' });
    }

    await pool.query('UPDATE admins SET password_hash = $1 WHERE id = $2', [await hashPwd(newPassword), adminId]);
    res.json({ ok: true, message: 'Password updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== AI DESCRIPTION / SPECS (Gemini) ====================
const KNOWN_SPECS = {
  'redmi note 17 pro': { brand: 'Redmi', screen: '6.8 Inches, 720 x 1570 Pixels', camera: '50MP + 8MP Dual', front_camera: '18MP F1.9', ram: '8GB LPDDR4X', storage: '512GB', battery: '8340mAh, 67W', chipset: 'Snapdragon 7 Gen 4', os: 'Android 16, HyperOS 3', network: '5G' },
  'samsung galaxy a16': { brand: 'Samsung', screen: '6.7 Inches Super AMOLED', camera: '50MP Triple', front_camera: '13MP', ram: '4GB', storage: '128GB', battery: '5000mAh, 25W', chipset: 'Helio G99', os: 'Android 14, One UI', network: '4G LTE' }
};
app.post('/api/admin/ai-description', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { name, brand, specs, price, deposit } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Product name required' });
    try {
      const r = await productAI.describe({ name, brand, specs, price, deposit });
      return res.json({ description: r.description, highlights: r.highlights, source: 'gemini' });
    } catch (e) {
      console.error('[ai-description]', e.message);
      const parts = [`The ${name} is now available at Lipa Mdogo Mdogo with a small deposit and easy installments.`];
      if (brand) parts.push(`As a trusted ${brand} product, it delivers reliable performance and quality you can count on.`);
      parts.push('Pay only the deposit today and clear the balance in small installments. Delivery countrywide in Kenya.');
      return res.json({ description: parts.join('\n\n'), highlights: [], source: 'template', warning: 'AI unavailable: ' + e.message });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/ai-specs', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { name } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Product name required' });
    try { const specs = await productAI.lookupSpecs(name); if (specs) return res.json({ specs, source: 'gemini' }); }
    catch (e) { console.error('[ai-specs]', e.message); }
    const key = String(name).toLowerCase();
    for (const [k, v] of Object.entries(KNOWN_SPECS)) if (key.includes(k)) return res.json({ specs: v, source: 'database' });
    res.json({ specs: null, source: 'not-found' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== TIKTOK DOWNLOAD ====================
app.post('/api/admin/tiktok-download', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });

    const { url } = req.body;
    if (!url || !url.includes('tiktok')) return res.status(400).json({ error: 'Invalid TikTok URL' });

    const r = await fetch('https://www.tikwm.com/api/?url=' + encodeURIComponent(url));
    const data = await r.json();
    if (data.code === 0 && data.data) {
      return res.json({
        video_url: data.data.play || '',
        cover: data.data.cover || '',
        title: data.data.title || '',
        author: data.data.author?.nickname || ''
      });
    }
    res.status(404).json({ error: 'Could not fetch video' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== PHOTO UPLOAD ====================
app.post('/api/upload-photo', async (req, res) => {
  try {
    const { image } = req.body;
    if (!image) return res.status(400).json({ error: 'Image required' });

    const cloudName = getNextCloudinary();
    if (!cloudName) return res.status(500).json({ error: 'Cloudinary not configured' });

    const formData = new URLSearchParams();
    formData.append('file', image);
    formData.append('upload_preset', process.env.CLOUDINARY_UPLOAD_PRESET);
    formData.append('folder', 'lipamdogo');

    const r = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
      method: 'POST',
      body: formData
    });
    const data = await r.json();
    if (!r.ok) return res.status(500).json({ error: data.error?.message || 'Upload failed' });

    res.json({
      url: data.secure_url,
      publicId: data.public_id,
      cloud: cloudName,
      width: data.width,
      height: data.height
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== VIDEO UPLOAD ====================
app.post('/api/upload-video', async (req, res) => {
  try {
    const { video, filename } = req.body;
    if (!video) return res.status(400).json({ error: 'Video required' });

    const buffer = Buffer.from(video, 'base64');
    const maxSize = Number(process.env.R2_MAX_FILE_SIZE || 20971520);
    if (buffer.length > maxSize) {
      return res.status(413).json({ error: `File too large. Max ${(maxSize / 1024 / 1024).toFixed(0)} MB` });
    }

    const key = `lipamdogo/${Date.now()}-${filename || 'video.mp4'}`;
    await r2.send(new PutObjectCommand({
      Bucket: process.env.R2_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: 'video/mp4'
    }));

    const publicUrl = `${process.env.R2_PUBLIC_URL}/${key}`;
    res.json({ url: publicUrl, key });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== GENERATE PRODUCT IMAGE ====================
// Builds a professional studio-photo prompt from the product automatically (a typed prompt is optional).
app.post('/api/admin/generate-image', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { prompt, name, brand, specs, extra } = req.body || {};
    if (!prompt && !name) return res.status(400).json({ error: 'Enter the product name first' });
    const finalPrompt = prompt ? String(prompt).slice(0, 2000) : productAI.imagePrompt({ name, brand, specs, extra });
    const out = await productAI.image(finalPrompt);
    res.json({ image: out.image, source: out.source, prompt: finalPrompt });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Optional AI clean-up of the shop's own photo (admin sees before/after and chooses)
app.post('/api/admin/clean-background', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { image } = req.body || {};
    if (!image) return res.status(400).json({ error: 'Image required' });
    res.json({ image: await productAI.cleanBackground(String(image)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== LIVE CHAT + NOTIFICATIONS ====================
pool.query(`
  CREATE TABLE IF NOT EXISTS chat_messages (
    id SERIAL PRIMARY KEY, chat_id TEXT NOT NULL, name TEXT DEFAULT '', phone TEXT DEFAULT '',
    sender TEXT NOT NULL, text TEXT DEFAULT '', image_url TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW());
  ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS image_url TEXT DEFAULT '';
  CREATE INDEX IF NOT EXISTS chat_messages_chat_idx ON chat_messages (chat_id, id);
  CREATE TABLE IF NOT EXISTS notifications (
    id SERIAL PRIMARY KEY, target TEXT NOT NULL DEFAULT 'all', title TEXT DEFAULT '', body TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS password_resets (phone TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at BIGINT NOT NULL, attempts INT DEFAULT 0);
  ALTER TABLE users ALTER COLUMN password_hash TYPE TEXT;
  ALTER TABLE admins ALTER COLUMN password_hash TYPE TEXT;
`).then(() => flow.init()).catch(e => console.error('chat/notification table error:', e.message));
flow.mountRoutes();

const digits = s => String(s || '').replace(/\D/g, '').slice(-9);          // 0712345678 -> 712345678
const CHAT_COLS = `id, sender AS "from", text, image_url, (EXTRACT(EPOCH FROM created_at) * 1000)::float8 AS ts`;
const okImage = u => !u || /^https:\/\/res\.cloudinary\.com\//.test(u);

// ---- customer ----
app.post('/api/chat/send', async (req, res) => {
  try {
    const { chatId, name, phone, text, image } = req.body || {};
    const msg = String(text || '').trim().slice(0, 1000), img = String(image || '');
    if (!chatId || String(chatId).length > 60 || (!msg && !img) || !okImage(img)) return res.status(400).json({ error: 'Invalid message' });
    const ins = await pool.query('INSERT INTO chat_messages (chat_id,name,phone,sender,text,image_url,type,upd) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [String(chatId), String(name || 'Guest').slice(0, 80), String(phone || '').slice(0, 20), 'customer', msg, img, 'text', Date.now()]);
    sendTelegram(`💬 LIVE CHAT${flow.isDuty() ? ' (ON DUTY)' : ''}\n${name || 'Guest'} ${phone || ''}\n\n${msg || '📷 Photo'}${flow.link()}`);
    assistant.schedule(String(chatId));
    res.json({ ok: true, id: ins.rows[0].id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// everything that is not the customer's own text: staff/AI replies, order + payment cards, status lines.
// `updated` carries cards that changed after the client first saw them (paid, prompt sent, hidden...).
app.get('/api/chat/messages', async (req, res) => {
  try {
    const chatId = String(req.query.chatId || ''), after = parseInt(req.query.after) || 0, since = parseInt(req.query.since) || 0, own = req.query.own === '1';
    // own=1 (first load only): also return the customer's own messages so their history survives a refresh
    const r = await pool.query(`SELECT ${flow.MSG_COLS} FROM chat_messages WHERE chat_id=$1 AND (sender<>'customer' OR $3::boolean) AND NOT COALESCE(cust_del,false) AND id>$2 ORDER BY id LIMIT 100`, [chatId, after, own]);
    let updated = [];
    if (since) updated = (await pool.query(`SELECT ${flow.MSG_COLS} FROM chat_messages WHERE chat_id=$1 AND sender<>'customer' AND NOT COALESCE(cust_del,false) AND id<=$2 AND upd>$3 AND type<>'text' ORDER BY id LIMIT 50`, [chatId, after, since])).rows;
    res.json({ messages: r.rows, updated, now: Date.now() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- customer: like / delete a message, clear the chat (only hides things on the customer's side; the shop keeps its records) ----
const CUST_DELETABLE = `('text','status','location','locreq')`;
app.post('/api/chat/message/:id/like', async (req, res) => {
  try {
    const r = await pool.query(`UPDATE chat_messages SET liked = NOT COALESCE(liked,false), upd=$3 WHERE id=$1 AND chat_id=$2 AND sender<>'customer' AND type='text' RETURNING liked`, [parseInt(req.params.id), String((req.body || {}).chatId || ''), Date.now()]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Message not found' });
    res.json({ ok: true, liked: r.rows[0].liked });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/chat/message/:id/delete', async (req, res) => {
  try {
    const r = await pool.query(`UPDATE chat_messages SET cust_del=true WHERE id=$1 AND chat_id=$2 AND type IN ${CUST_DELETABLE}`, [parseInt(req.params.id), String((req.body || {}).chatId || '')]);
    res.json({ ok: !!r.rowCount });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/chat/clear', async (req, res) => {
  try {
    const chatId = String((req.body || {}).chatId || '');
    if (!chatId) return res.status(400).json({ error: 'Invalid chat' });
    await pool.query(`UPDATE chat_messages SET cust_del=true WHERE chat_id=$1 AND type IN ${CUST_DELETABLE}`, [chatId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- customer: live location (only after the shop asks and the customer taps Share; updates until they stop or time runs out) ----
const LOC_MAX_MS = 30 * 60 * 1000;
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
app.post('/api/chat/location', async (req, res) => {
  try {
    const { chatId, name, phone, id } = req.body || {}, lat = num(req.body && req.body.lat, -90, 90), lng = num(req.body && req.body.lng, -180, 180), acc = num(req.body && req.body.acc, 0, 100000);
    if (!chatId || String(chatId).length > 60 || lat === null || lng === null) return res.status(400).json({ error: 'Invalid location' });
    const now = Date.now();
    if (id) { // update the live position
      const r = await pool.query(`UPDATE chat_messages SET data = COALESCE(data,'{}'::jsonb) || $3::jsonb, upd=$4
        WHERE id=$1 AND chat_id=$2 AND type='location' AND COALESCE((data->>'live')::boolean,false) AND (data->>'startedAt')::bigint > $5 RETURNING id`,
        [parseInt(id), String(chatId), JSON.stringify({ lat, lng, acc, updatedAt: now }), now, now - LOC_MAX_MS]);
      if (!r.rows[0]) return res.json({ ok: false, stopped: true });
      return res.json({ ok: true, id: r.rows[0].id });
    }
    const ins = await pool.query(`INSERT INTO chat_messages (chat_id,name,phone,sender,text,type,data,upd) VALUES ($1,$2,$3,'customer','Shared live location','location',$4::jsonb,$5) RETURNING id`,
      [String(chatId), String(name || 'Guest').slice(0, 80), String(phone || '').slice(0, 20), JSON.stringify({ lat, lng, acc, live: true, startedAt: now, updatedAt: now }), now]);
    await pool.query(`UPDATE chat_messages SET data = COALESCE(data,'{}'::jsonb) || '{"answered":true}'::jsonb, upd=$2 WHERE chat_id=$1 AND type='locreq' AND COALESCE(data->>'answered','false')<>'true'`, [String(chatId), now]);
    sendTelegram(`📍 LIVE LOCATION SHARED\n${name || 'Guest'} ${phone || ''}\nhttps://www.google.com/maps?q=${lat},${lng}${acc ? '\nAccuracy: about ' + Math.round(acc) + ' m' : ''}${flow.link()}`);
    res.json({ ok: true, id: ins.rows[0].id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/chat/location/stop', async (req, res) => {
  try {
    const { chatId, id } = req.body || {};
    await pool.query(`UPDATE chat_messages SET data = COALESCE(data,'{}'::jsonb) || '{"live":false}'::jsonb, upd=$3 WHERE id=$1 AND chat_id=$2 AND type='location'`, [parseInt(id), String(chatId || ''), Date.now()]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/chat/location/decline', async (req, res) => {
  try {
    await pool.query(`UPDATE chat_messages SET data = COALESCE(data,'{}'::jsonb) || '{"answered":true,"declined":true}'::jsonb, upd=$2 WHERE chat_id=$1 AND type='locreq' AND COALESCE(data->>'answered','false')<>'true'`, [String((req.body || {}).chatId || ''), Date.now()]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// site-wide notices (target 'all') + ones sent to this customer's phone
app.get('/api/notifications', async (req, res) => {
  try {
    const r = await pool.query(`SELECT id, title, body, target, (EXTRACT(EPOCH FROM created_at)*1000)::float8 AS ts FROM notifications
      WHERE (target='all' OR target=$1) AND id>$2 ORDER BY id DESC LIMIT 20`, [digits(req.query.phone) || '-', parseInt(req.query.after) || 0]);
    res.json({ notifications: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- admin: chats ----
app.get('/api/admin/chat/threads', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const r = await pool.query(`SELECT t.chat_id AS id, t.text, t.image_url, t.sender, t.type, t.data,
        COALESCE(NULLIF((SELECT name FROM chat_messages c WHERE c.chat_id=t.chat_id AND c.name<>'' ORDER BY c.id DESC LIMIT 1),''), 'Guest') AS name,
        COALESCE((SELECT phone FROM chat_messages c WHERE c.chat_id=t.chat_id AND c.phone<>'' ORDER BY c.id DESC LIMIT 1), '') AS phone,
        EXISTS (SELECT 1 FROM orders o WHERE o.chat_id=t.chat_id AND COALESCE(o.payment_status,'')<>'paid' AND COALESCE(o.status,'')<>'cancelled') AS awaiting
      FROM (SELECT DISTINCT ON (chat_id) * FROM chat_messages ORDER BY chat_id, id DESC) t ORDER BY t.id DESC LIMIT 200`);
    const label = x => x.type === 'order' ? '🧾 Order placed' : x.type === 'hashpay' ? '💳 Payment card' : x.type === 'payment' ? '💳 Payment details' : x.type === 'receipt' ? '✅ Deposit received' : x.type === 'location' ? '📍 Live location shared' : x.type === 'locreq' ? '📍 Location requested' : x.type === 'status' ? x.text : (x.text || (x.image_url ? '📷 Photo' : ''));
    res.json({ threads: r.rows.map(x => ({ id: x.id, name: x.name, phone: x.phone, awaiting: x.awaiting, last: { text: label(x), from: x.sender } })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/admin/chat/:id', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const r = await pool.query(`SELECT ${flow.MSG_COLS} FROM chat_messages WHERE chat_id=$1 ORDER BY id LIMIT 500`, [req.params.id]);
    res.json({ messages: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/chat/:id/reply', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const msg = String(req.body?.text || '').trim().slice(0, 1000), img = String(req.body?.image || '');
    if ((!msg && !img) || !okImage(img)) return res.status(400).json({ error: 'text or photo required' });
    await pool.query('INSERT INTO chat_messages (chat_id,sender,text,image_url,type,upd) VALUES ($1,$2,$3,$4,$5,$6)', [req.params.id, 'agent', msg, img, 'text', Date.now()]);
    flow.touchHuman(req.params.id); // the AI stays quiet for a while after a person replies
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ask the customer to share their live location (they see a card with a Share button; nothing is sent until they tap it)
app.post('/api/admin/chat/:id/request-location', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    await flow.postMsg(req.params.id, { type: 'locreq', text: 'Please share your live location', data: { answered: false } });
    flow.touchHuman(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// start a chat with a customer by phone (they must be signed in to see it in chat; they also get a notification)
app.post('/api/admin/chat/start', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { phone, name, text } = req.body || {}, d = digits(phone), msg = String(text || '').trim().slice(0, 1000);
    if (d.length < 9 || !msg) return res.status(400).json({ error: 'Phone and message required' });
    const id = 'p' + d;
    await pool.query('INSERT INTO chat_messages (chat_id,name,phone,sender,text,type,upd) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, String(name || '').slice(0, 80), String(phone), 'agent', msg, 'text', Date.now()]);
    await pool.query('INSERT INTO notifications (target,title,body) VALUES ($1,$2,$3)', [d, 'New message from support', msg.slice(0, 120)]);
    flow.touchHuman(id);
    res.json({ ok: true, id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/admin/chat/:id/message/:mid', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    await pool.query('DELETE FROM chat_messages WHERE chat_id=$1 AND id=$2', [req.params.id, parseInt(req.params.mid)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/admin/chat/:id', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    await pool.query('DELETE FROM chat_messages WHERE chat_id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- admin: notifications / website announcements ----
app.get('/api/admin/notifications', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const r = await pool.query('SELECT id, target, title, body FROM notifications ORDER BY id DESC LIMIT 100');
    res.json({ notifications: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/notifications', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { title, body, phone } = req.body || {};
    if (!String(title || '').trim()) return res.status(400).json({ error: 'Title required' });
    const target = phone ? digits(phone) : 'all';
    await pool.query('INSERT INTO notifications (target,title,body) VALUES ($1,$2,$3)', [target, String(title).slice(0, 120), String(body || '').slice(0, 500)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/admin/notifications/:id', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    await pool.query('DELETE FROM notifications WHERE id=$1', [parseInt(req.params.id)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== REVIEWS, LIKES, FLASH SALES, ADVERT SLIDES ====================
pool.query(`
  CREATE TABLE IF NOT EXISTS product_reviews (id SERIAL PRIMARY KEY, product_id INT, who TEXT, name TEXT, rating INT, text TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS product_likes (product_id INT, who TEXT, PRIMARY KEY (product_id, who));
  CREATE TABLE IF NOT EXISTS flash_sales (id SERIAL PRIMARY KEY, title TEXT, percent INT, ends_at TIMESTAMPTZ, product_ids INT[] DEFAULT '{}');
  CREATE TABLE IF NOT EXISTS ad_slides (id SERIAL PRIMARY KEY, image_url TEXT, caption TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW());
`).catch(e => console.error('promo table error:', e.message));

app.get('/api/ratings', async (req, res) => {          // stars + likes for every product card
  try {
    const a = await pool.query('SELECT product_id AS id, ROUND(AVG(rating),1)::float8 AS avg, COUNT(*)::int AS n FROM product_reviews GROUP BY product_id');
    const l = await pool.query('SELECT product_id AS id, COUNT(*)::int AS likes FROM product_likes GROUP BY product_id');
    const out = {};
    a.rows.forEach(r => out[r.id] = { avg: r.avg, n: r.n, likes: 0 });
    l.rows.forEach(r => { out[r.id] = out[r.id] || { avg: 0, n: 0 }; out[r.id].likes = r.likes; });
    res.json({ ratings: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/products/:id/reviews', async (req, res) => {
  try {
    const id = parseInt(req.params.id), who = String(req.query.who || '');
    const r = await pool.query(`SELECT id, name, rating, text, (EXTRACT(EPOCH FROM created_at)*1000)::float8 AS ts FROM product_reviews WHERE product_id=$1 ORDER BY id DESC LIMIT 30`, [id]);
    const l = await pool.query('SELECT COUNT(*)::int AS n, BOOL_OR(who=$2) AS mine FROM product_likes WHERE product_id=$1', [id, who]);
    const avg = r.rows.length ? r.rows.reduce((s, x) => s + x.rating, 0) / r.rows.length : 0;
    res.json({ reviews: r.rows, avg: Math.round(avg * 10) / 10, likes: l.rows[0].n, liked: !!l.rows[0].mine });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/products/:id/review', async (req, res) => {
  try {
    const id = parseInt(req.params.id), { who, name, rating, text } = req.body || {}, n = parseInt(rating);
    if (!who || !(n >= 1 && n <= 5)) return res.status(400).json({ error: 'Choose 1 to 5 stars' });
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Enter your name' });
    const dup = await pool.query('SELECT 1 FROM product_reviews WHERE product_id=$1 AND who=$2', [id, String(who)]);
    if (dup.rows.length) return res.status(409).json({ error: 'You already reviewed this product' });
    await pool.query('INSERT INTO product_reviews (product_id,who,name,rating,text) VALUES ($1,$2,$3,$4,$5)', [id, String(who).slice(0, 60), String(name).slice(0, 60), n, String(text || '').slice(0, 500)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/products/:id/like', async (req, res) => {   // tap again to unlike
  try {
    const id = parseInt(req.params.id), who = String((req.body || {}).who || '').slice(0, 60);
    if (!who) return res.status(400).json({ error: 'who required' });
    const d = await pool.query('DELETE FROM product_likes WHERE product_id=$1 AND who=$2', [id, who]);
    if (!d.rowCount) await pool.query('INSERT INTO product_likes (product_id,who) VALUES ($1,$2)', [id, who]);
    const c = await pool.query('SELECT COUNT(*)::int AS n FROM product_likes WHERE product_id=$1', [id]);
    res.json({ liked: !d.rowCount, likes: c.rows[0].n });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/promos', async (req, res) => {
  try {
    const f = await pool.query(`SELECT id, title, percent, product_ids, (EXTRACT(EPOCH FROM ends_at)*1000)::float8 AS ends FROM flash_sales WHERE ends_at > NOW() ORDER BY id DESC LIMIT 1`);
    const s = await pool.query('SELECT id, image_url, caption FROM ad_slides ORDER BY id DESC LIMIT 20');
    res.json({ flash: f.rows[0] || null, slides: s.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/flash', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { title, percent, ends_at, product_ids } = req.body || {}, p = parseInt(percent);
    if (!(p >= 1 && p <= 90) || !ends_at || !Array.isArray(product_ids) || !product_ids.length) return res.status(400).json({ error: 'Percent (1-90), end time and products required' });
    await pool.query('DELETE FROM flash_sales');
    await pool.query('INSERT INTO flash_sales (title,percent,ends_at,product_ids) VALUES ($1,$2,$3,$4)', [String(title || 'Flash Sale').slice(0, 60), p, new Date(ends_at), product_ids.map(Number)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/admin/flash', async (req, res) => {
  try { if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' }); await pool.query('DELETE FROM flash_sales'); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/slides', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const { image_url, caption } = req.body || {};
    if (!okImage(image_url) || !image_url) return res.status(400).json({ error: 'Upload a photo first' });
    await pool.query('INSERT INTO ad_slides (image_url,caption) VALUES ($1,$2)', [image_url, String(caption || '').slice(0, 120)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/admin/slides/:id', async (req, res) => {
  try { if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' }); await pool.query('DELETE FROM ad_slides WHERE id=$1', [parseInt(req.params.id)]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/admin/reviews', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const r = await pool.query(`SELECT r.id, r.name, r.rating, r.text, p.name AS product FROM product_reviews r LEFT JOIN products p ON p.id=r.product_id ORDER BY r.id DESC LIMIT 100`);
    res.json({ reviews: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/admin/reviews/:id', async (req, res) => {
  try { if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' }); await pool.query('DELETE FROM product_reviews WHERE id=$1', [parseInt(req.params.id)]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== START ====================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('✅ Lipa Mdogo Mdogo API running on port ' + PORT);
});
