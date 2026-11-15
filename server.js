const express = require('express');
const path = require('path');
const cors = require('cors');
const { Pool } = require('pg');
const crypto = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

const app = express();
app.use(cors());

app.use(express.json({ limit: '25mb' }));

// ==================== FRONTEND PAGES ====================
// These files are stored in the repository root alongside server.js.
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/admin-chat', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin-chat.html'));
});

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
  res.json({ ok: true, time: new Date().toISOString() });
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

app.post('/api/reset-password', async (req, res) => {
  try {
    const { phone, newPassword } = req.body;
    if (!phone || !newPassword) return res.status(400).json({ error: 'Phone and new password required' });
    if (newPassword.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

    const existing = await pool.query('SELECT id FROM users WHERE phone = $1', [phone]);
    if (existing.rows.length === 0) return res.status(404).json({ error: 'No account found with this phone number' });

    await pool.query('UPDATE users SET password_hash = $1 WHERE phone = $2', [hashPwd(newPassword), phone]);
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
      [email, name || 'Admin', hashPwd(password)]
    );
    res.json({ admin: r.rows[0], message: 'Admin created successfully' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    const r = await pool.query('SELECT * FROM admins WHERE email = $1', [email]);
    if (r.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const admin = r.rows[0];
    if (hashPwd(password) !== admin.password_hash) return res.status(401).json({ error: 'Invalid credentials' });
    const token = 'admin_' + admin.id + '_' + Date.now();
    res.json({ admin: { id: admin.id, email: admin.email, name: admin.name }, token });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/me', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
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
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    const r = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 200');
    res.json({ orders: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/admin/orders/:id/status', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    const { status } = req.body;
    const r = await pool.query('UPDATE orders SET status = $1 WHERE id = $2 RETURNING *', [status, req.params.id]);
    res.json({ order: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/orders/:id', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    await pool.query('DELETE FROM orders WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});// ==================== ADMIN PRODUCTS ====================
app.post('/api/admin/products', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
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
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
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
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    await pool.query('DELETE FROM products WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/bulk-products', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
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
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    const r = await pool.query('SELECT id, name, phone, email, created_at FROM users ORDER BY created_at DESC LIMIT 200');
    res.json({ users: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ADMIN: CHANGE PASSWORD ====================
app.put('/api/admin/password', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    const adminId = parseInt(token.split('_')[1]);
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Missing fields' });
    if (newPassword.length < 6) return res.status(400).json({ error: 'Password must be 6+ characters' });

    const r = await pool.query('SELECT * FROM admins WHERE id = $1', [adminId]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Admin not found' });
    const admin = r.rows[0];

    if (hashPwd(currentPassword) !== admin.password_hash) {
      return res.status(401).json({ error: 'Current password incorrect' });
    }

    await pool.query('UPDATE admins SET password_hash = $1 WHERE id = $2', [hashPwd(newPassword), adminId]);
    res.json({ ok: true, message: 'Password updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== AI DESCRIPTION ====================
app.post('/api/admin/ai-description', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });

    const { name, brand, specs } = req.body;
    if (!name) return res.status(400).json({ error: 'Product name required' });

    if (process.env.GEMINI_API_KEY) {
      try {
        const prompt = `Write a professional, sales-focused product description (2-3 short paragraphs, max 100 words) for this product being sold in Kenya on installments.\n\nProduct: ${name}\nBrand: ${brand || 'Unknown'}\nSpecs: ${specs || 'N/A'}\n\nFormat: engaging, no bullet points, mention the value proposition for Kenyan buyers.`;
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
        });
        const data = await r.json();
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) return res.json({ description: text.trim(), source: 'gemini' });
      } catch (e) { /* fall through */ }
    }

    const parts = [];
    parts.push(`The ${name} is now available at Lipa Mdogo Mdogo with a small deposit and easy installments.`);
    if (brand) parts.push(`As a trusted ${brand} product, it delivers reliable performance and quality you can count on.`);
    if (specs) {
      const sl = [];
      if (specs.screen) sl.push(`${specs.screen} display`);
      if (specs.camera) sl.push(`${specs.camera} camera`);
      if (specs.ram) sl.push(`${specs.ram} RAM`);
      if (specs.storage) sl.push(`${specs.storage} storage`);
      if (specs.battery) sl.push(`${specs.battery} battery`);
      if (sl.length) parts.push(`Key features include a ${sl.join(', ')}.`);
    }
    parts.push(`Pay only the deposit today and clear the balance in small daily or weekly installments. Free delivery countrywide in Kenya.`);
    res.json({ description: parts.join('\n\n'), source: 'template' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== AI SPECS LOOKUP ====================
app.post('/api/admin/ai-specs', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });

    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Product name required' });

    if (process.env.GEMINI_API_KEY) {
      try {
        const prompt = `Return ONLY a JSON object with specs for: "${name}". No markdown, no code fences. Format: {"brand":"...","screen":"...","camera":"...","front_camera":"...","ram":"...","storage":"...","battery":"...","chipset":"...","os":"...","network":"...","months":6,"price_ksh":0}. Use empty string if unknown.`;
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
        });
        const data = await r.json();
        let text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
        text = text.replace(/```json|```/g, '').trim();
        const specs = JSON.parse(text);
        return res.json({ specs, source: 'gemini' });
      } catch (e) { /* fall through */ }
    }

    const knownSpecs = {
      'redmi note 17 pro': { brand: 'Redmi', screen: '6.8 Inches, 720 x 1570 Pixels', camera: '50MP + 8MP Dual', front_camera: '18MP F1.9', ram: '8GB LPDDR4X', storage: '512GB', battery: '8340mAh, 67W', chipset: 'Snapdragon 7 Gen 4', os: 'Android 16, HyperOS 3', network: '5G' },
      'redmi note 17': { brand: 'Redmi', screen: '6.7 Inches, 1080 x 2400 Pixels', camera: '50MP Dual', front_camera: '8MP', ram: '8GB', storage: '128GB', battery: '7700mAh, 33W', chipset: 'Helio G99', os: 'Android 16, HyperOS', network: '4G LTE' },
      'samsung galaxy a16': { brand: 'Samsung', screen: '6.7 Inches Super AMOLED', camera: '50MP Triple', front_camera: '13MP', ram: '4GB', storage: '128GB', battery: '5000mAh, 25W', chipset: 'Helio G99', os: 'Android 14, One UI', network: '4G LTE' },
      'tecno spark 50': { brand: 'Tecno', screen: '6.78 Inches', camera: '50MP Triple', front_camera: '8MP', ram: '4GB', storage: '256GB', battery: '6700mAh, 33W', chipset: 'Helio G88', os: 'Android 15, HiOS', network: '4G LTE' },
      'oppo a6 pro': { brand: 'Oppo', screen: '6.7 Inches', camera: '50MP Dual', front_camera: '8MP', ram: '8GB', storage: '256GB', battery: '7000mAh, 45W', chipset: 'Snapdragon 6 Gen 1', os: 'Android 15, ColorOS', network: '5G' },
      'infinix hot 70': { brand: 'Infinix', screen: '6.7 Inches', camera: '50MP Dual', front_camera: '8MP', ram: '6GB', storage: '256GB', battery: '6000mAh, 18W', chipset: 'Helio G88', os: 'Android 14, XOS', network: '4G LTE' },
      'vivo y19s': { brand: 'Vivo', screen: '6.68 Inches', camera: '50MP Dual', front_camera: '5MP', ram: '6GB', storage: '128GB', battery: '5500mAh, 15W', chipset: 'Unisoc T612', os: 'Android 14, Funtouch', network: '4G LTE' },
      'realme c100i': { brand: 'Realme', screen: '6.8 Inches, 720 x 1570 Pixels', camera: '8MP', front_camera: '5MP', ram: '4GB LPDDR4X', storage: '128GB', battery: '7000mAh, 15W', chipset: 'Unisoc T612', os: 'Android 16, Realme UI', network: '4G LTE' }
    };

    const key = name.toLowerCase();
    for (const [k, v] of Object.entries(knownSpecs)) {
      if (key.includes(k)) return res.json({ specs: v, source: 'database' });
    }

    res.json({ specs: null, source: 'not-found' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== TIKTOK DOWNLOAD ====================
app.post('/api/admin/tiktok-download', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });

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

// ==================== GENERATE PRODUCT IMAGE (Cloudflare Workers AI) ====================
app.post('/api/admin/generate-image', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });

    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: 'Prompt required' });

    if (!process.env.CLOUDFLARE_ACCOUNT_ID || !process.env.CLOUDFLARE_API_TOKEN) {
      return res.status(500).json({ error: 'Cloudflare credentials not configured' });
    }

    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const model = '@cf/black-forest-labs/flux-1-schnell';
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ prompt: prompt })
    });

    const data = await response.json();

    if (!response.ok || !data.success) {
      return res.status(500).json({ error: data.errors?.[0]?.message || 'Image generation failed' });
    }

    const base64Image = data.result.image;
    res.json({ 
      image: `data:image/jpeg;base64,${base64Image}`,
      source: 'cloudflare-workers-ai'
    });

  } catch (e) { 
    res.status(500).json({ error: e.message }); 
  }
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
`).catch(e => console.error('chat/notification table error:', e.message));

function isAdminReq(req) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  return !!token && token.startsWith('admin_');
}
const digits = s => String(s || '').replace(/\D/g, '').slice(-9);          // 0712345678 -> 712345678
const CHAT_COLS = `id, sender AS "from", text, image_url, (EXTRACT(EPOCH FROM created_at) * 1000)::float8 AS ts`;
const okImage = u => !u || /^https:\/\/res\.cloudinary\.com\//.test(u);

// ---- customer ----
app.post('/api/chat/send', async (req, res) => {
  try {
    const { chatId, name, phone, text, image } = req.body || {};
    const msg = String(text || '').trim().slice(0, 1000), img = String(image || '');
    if (!chatId || String(chatId).length > 60 || (!msg && !img) || !okImage(img)) return res.status(400).json({ error: 'Invalid message' });
    await pool.query('INSERT INTO chat_messages (chat_id,name,phone,sender,text,image_url) VALUES ($1,$2,$3,$4,$5,$6)',
      [String(chatId), String(name || 'Guest').slice(0, 80), String(phone || '').slice(0, 20), 'customer', msg, img]);
    sendTelegram(`💬 LIVE CHAT\n${name || 'Guest'} ${phone || ''}\n\n${msg || '📷 Photo'}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/chat/messages', async (req, res) => {
  try {
    const r = await pool.query(`SELECT ${CHAT_COLS} FROM chat_messages WHERE chat_id=$1 AND sender='agent' AND id>$2 ORDER BY id LIMIT 100`,
      [String(req.query.chatId || ''), parseInt(req.query.after) || 0]);
    res.json({ messages: r.rows });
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
    const r = await pool.query(`SELECT DISTINCT ON (chat_id) chat_id AS id, name, phone, text, image_url, sender
      FROM chat_messages ORDER BY chat_id, id DESC`);
    res.json({ threads: r.rows.map(x => ({ id: x.id, name: x.name, phone: x.phone, last: { text: x.text || (x.image_url ? '📷 Photo' : ''), from: x.sender } })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/admin/chat/:id', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const r = await pool.query(`SELECT ${CHAT_COLS} FROM chat_messages WHERE chat_id=$1 ORDER BY id LIMIT 500`, [req.params.id]);
    res.json({ messages: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/chat/:id/reply', async (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(401).json({ error: 'Unauthorized' });
    const msg = String(req.body?.text || '').trim().slice(0, 1000);
    if (!msg) return res.status(400).json({ error: 'text required' });
    await pool.query('INSERT INTO chat_messages (chat_id,sender,text) VALUES ($1,$2,$3)', [req.params.id, 'agent', msg]);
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
    await pool.query('INSERT INTO chat_messages (chat_id,name,phone,sender,text) VALUES ($1,$2,$3,$4,$5)', [id, String(name || '').slice(0, 80), String(phone), 'agent', msg]);
    await pool.query('INSERT INTO notifications (target,title,body) VALUES ($1,$2,$3)', [d, 'New message from support', msg.slice(0, 120)]);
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
