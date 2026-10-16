const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const crypto = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));

// ==================== DATABASE ====================
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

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
function hashPwd(pwd) {
  return crypto.createHash('sha256').update(pwd).digest('hex');
}

async function sendTelegram(message) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: message })
    });
  } catch (e) { /* silent */ }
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
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    time: new Date().toISOString(),
    cloudinary1: !!process.env.CLOUDINARY_CLOUD_NAME_1,
    cloudinary2: !!process.env.CLOUDINARY_CLOUD_NAME_2,
    r2: !!process.env.R2_ACCOUNT_ID,
    telegram: !!process.env.TELEGRAM_BOT_TOKEN
  });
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
    const existing = await pool.query('SELECT id FROM users WHERE phone = $1', [phone]);
    if (existing.rows.length > 0) return res.status(409).json({ error: 'Phone already registered' });
    const r = await pool.query(
      'INSERT INTO users (name, phone, email, password_hash) VALUES ($1,$2,$3,$4) RETURNING id, name, phone, email',
      [name, phone, email || '', hashPwd(password)]
    );
    res.json({ user: r.rows[0], token: 'local_' + r.rows[0].id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const r = await pool.query('SELECT * FROM users WHERE phone = $1 OR email = $1', [email]);
    if (r.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const user = r.rows[0];
    if (hashPwd(password) !== user.password_hash) return res.status(401).json({ error: 'Invalid credentials' });
    res.json({ user: { id: user.id, name: user.name, phone: user.phone, email: user.email }, token: 'local_' + user.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== PASSWORD RESET ====================
app.post('/api/reset-password', async (req, res) => {
  try {
    const { phone, newPassword } = req.body;
    if (!phone || !newPassword) {
      return res.status(400).json({ error: 'Phone and new password required' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const existing = await pool.query('SELECT id FROM users WHERE phone = $1', [phone]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'No account found with this phone number' });
    }

    await pool.query('UPDATE users SET password_hash = $1 WHERE phone = $2', [hashPwd(newPassword), phone]);

    res.json({ ok: true, message: 'Password reset successfully' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
// ==================== PHOTO UPLOAD (rotates Cloudinary) ====================
app.post('/api/upload-photo', async (req, res) => {
  try {
    const { image } = req.body;
    if (!image) return res.status(400).json({ error: 'Image required' });

    const cloudName = getNextCloudinary();
    if (!cloudName) return res.status(500).json({ error: 'Cloudinary not configured' });

    // Upload to Cloudinary unsigned endpoint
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

// ==================== VIDEO UPLOAD (R2) ====================
app.post('/api/upload-video', async (req, res) => {
  try {
    const { video, filename } = req.body;
    if (!video) return res.status(400).json({ error: 'Video required' });

    // Check size limit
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

// ==================== TELEGRAM TEST ====================
app.post('/api/notify/telegram', async (req, res) => {
  const { message } = req.body;
  await sendTelegram(message || 'Test message from Lipa Mdogo Mdogo');
  res.json({ ok: true });
});

// ==================== START ====================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('✅ Lipa Mdogo Mdogo API running on port ' + PORT);
});