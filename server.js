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

// ==================== MULTI-TENANT MIDDLEWARE ====================
app.use(async (req, res, next) => {
    // Check for header OR URL query parameter (e.g., ?store=demo)
    const subdomain = req.headers['x-store-subdomain'] || req.query.store;
    
    if (subdomain) {
        try {
            const storeRes = await pool.query('SELECT * FROM stores WHERE subdomain = $1', [subdomain]);
            if (storeRes.rows.length > 0) {
                req.store = storeRes.rows[0]; 
            }
        } catch (e) {
            console.error('Store lookup error:', e);
        }
    }
    next();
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

// ==================== PRODUCTS (PUBLIC) ====================
app.get('/api/products', async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 
    const r = await pool.query('SELECT * FROM products WHERE store_id = $1 AND sold_out = false ORDER BY id DESC', [req.store.id]); 
    res.json({ products: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/products/trending', async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 
    const r = await pool.query('SELECT * FROM products WHERE store_id = $1 AND trending = true AND sold_out = false ORDER BY id DESC LIMIT 12', [req.store.id]); 
    res.json({ products: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 
    const r = await pool.query('SELECT * FROM products WHERE id = $1 AND store_id = $2', [req.params.id, req.store.id]); 
    res.json({ product: r.rows[0] || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ORDERS ====================
app.post('/api/orders', async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 
    const b = req.body;
    const ref = 'ORD-' + Date.now();
    const r = await pool.query(
      `INSERT INTO orders (store_id, ref, customer_name, customer_phone, customer_email, county, area, landmark, full_location, notes, items, total_value, deposit_total, status, payment_ref, payment_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`, 
      [req.store.id, ref, b.name, b.phone, b.email || '', b.county || '', b.area || '', b.landmark || '', b.location || '', b.notes || '', JSON.stringify(b.items), b.totalValue, b.depositTotal || b.totalValue, b.status || 'pending', b.payment_ref || null, b.payment_status || null]
    );
    const order = r.rows[0];

    const itemsList = (b.items || []).map(i => `• ${i.name} × ${i.qty}`).join('\n');
    const tgMsg = `🛒 NEW ORDER (${req.store.name})\n\nRef: ${ref}\n\n👤 ${b.name}\n📞 ${b.phone}\n📍 ${b.location}\n\n${itemsList}\n\n💰 Total: KSh ${Number(b.totalValue).toLocaleString()}\n💳 Payment: ${b.payment_status || 'pending'}`;
    await sendTelegram(tgMsg);

    res.json({ order });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/orders/mine', async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 
    const phone = req.query.phone;
    if (!phone) return res.status(400).json({ error: 'Phone required' });
    const r = await pool.query('SELECT * FROM orders WHERE customer_phone = $1 AND store_id = $2 ORDER BY created_at DESC LIMIT 50', [phone, req.store.id]); 
    res.json({ orders: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/orders/track', async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 
    const q = req.query.q;
    if (!q) return res.status(400).json({ error: 'Query required' });
    const r = await pool.query('SELECT * FROM orders WHERE (customer_phone ILIKE $1 OR ref ILIKE $1) AND store_id = $2 ORDER BY created_at DESC LIMIT 20', ['%' + q + '%', req.store.id]); 
    res.json({ orders: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== AUTH ====================
app.post('/api/signup', async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ error: 'Store not found' });
    const { name, phone, email, password } = req.body;
    if (!name || !phone || !password) return res.status(400).json({ error: 'Missing fields' });
    
    const existing = await pool.query('SELECT id FROM users WHERE phone = $1 AND store_id = $2', [phone, req.store.id]);
    if (existing.rows.length > 0) return res.status(409).json({ error: 'Phone already registered to this store' });
    
    const r = await pool.query(
      'INSERT INTO users (store_id, name, phone, email, password_hash) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, phone, email',
      [req.store.id, name, phone, email || '', hashPwd(password)]
    );
    res.json({ user: r.rows[0], token: 'local_' + r.rows[0].id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    if (!req.store) return res.status(404).json({ error: 'Store not found' }); 

    const r = await pool.query('SELECT * FROM admins WHERE email = $1 AND store_id = $2', [email, req.store.id]); 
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
    if (!req.store) return res.status(404).json({ error: 'Store not found' }); 

    const id = parseInt(token.split('_')[1]);
    const r = await pool.query('SELECT id, email, name FROM admins WHERE id = $1 AND store_id = $2', [id, req.store.id]); 
    if (r.rows.length === 0) return res.status(401).json({ error: 'Unauthorized' });
    res.json({ admin: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ADMIN ORDERS ====================
app.get('/api/admin/orders', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 
    
    const r = await pool.query('SELECT * FROM orders WHERE store_id = $1 ORDER BY created_at DESC LIMIT 200', [req.store.id]); 
    res.json({ orders: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/admin/orders/:id/status', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 
    
    const { status } = req.body;
    const allowed = ['pending', 'confirmed', 'out-for-delivery', 'delivered', 'cancelled'];
    if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid status' });
    
    const r = await pool.query('UPDATE orders SET status = $1 WHERE id = $2 AND store_id = $3 RETURNING *', [status, req.params.id, req.store.id]); 
    res.json({ order: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/orders/:id', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 

    await pool.query('DELETE FROM orders WHERE id = $1 AND store_id = $2', [req.params.id, req.store.id]); 
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ADMIN PRODUCTS ====================
app.post('/api/admin/products', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 
    
    const b = req.body;
    const r = await pool.query(
      `INSERT INTO products (store_id, name, brand, category, section, price, old_price, deposit, daily, storage, screen, camera, front_camera, chipset, ram, battery, os, badge, img, img2, img3, video_url, trending, sold_out, description, months, network, colours)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28) RETURNING *`, 
      [req.store.id, b.name, b.brand, b.category, b.section || 'phones', b.price, b.old_price || b.price, b.deposit || b.price, b.daily || 0, b.storage || '', b.screen || '', b.camera || '', b.front_camera || '', b.chipset || '', b.ram || '', b.battery || '', b.os || '', b.badge || '', b.img || '', b.img2 || '', b.img3 || '', b.video_url || '', b.trending || false, b.sold_out || false, b.description || '', b.months || 6, b.network || '', b.colours || ''] 
    );
    res.json({ product: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/admin/products/:id', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 

    const b = req.body;
    const r = await pool.query(
      `UPDATE products SET name=$1, brand=$2, category=$3, section=$4, price=$5, old_price=$6, deposit=$7, daily=$8, storage=$9, screen=$10, camera=$11, front_camera=$12, chipset=$13, ram=$14, battery=$15, os=$16, badge=$17, img=$18, img2=$19, img3=$20, video_url=$21, trending=$22, sold_out=$23, description=$24, months=$25, network=$26, colours=$27 WHERE id=$28 AND store_id=$29 RETURNING *`, 
      [b.name, b.brand, b.category, b.section || 'phones', b.price, b.old_price || b.price, b.deposit || b.price, b.daily || 0, b.storage || '', b.screen || '', b.camera || '', b.front_camera || '', b.chipset || '', b.ram || '', b.battery || '', b.os || '', b.badge || '', b.img || '', b.img2 || '', b.img3 || '', b.video_url || '', b.trending || false, b.sold_out || false, b.description || '', b.months || 6, b.network || '', b.colours || '', req.params.id, req.store.id]
    );
    res.json({ product: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/products/:id', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 

    await pool.query('DELETE FROM products WHERE id = $1 AND store_id = $2', [req.params.id, req.store.id]); 
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/bulk-products', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 

    const { products } = req.body;
    if (!Array.isArray(products) || !products.length) return res.status(400).json({ error: 'No products' });

    const saved = [];
    for (const b of products) {
      try {
        const r = await pool.query(
          `INSERT INTO products (store_id, name, brand, category, section, price, old_price, deposit, daily, storage, screen, camera, front_camera, chipset, ram, battery, os, badge, img, img2, img3, video_url, trending, sold_out, description, months, network, colours)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28) RETURNING *`, 
          [req.store.id, b.name || '', b.brand || '', b.category || 'Phones', b.section || 'phones', Number(b.price) || 0, Number(b.old_price) || Number(b.price) || 0, Number(b.deposit) || Number(b.price) || 0, Number(b.daily) || 0, b.storage || '', b.screen || '', b.camera || '', b.front_camera || '', b.chipset || '', b.ram || '', b.battery || '', b.os || '', b.badge || '', b.img || '', b.img2 || '', b.img3 || '', b.video_url || '', b.trending || false, b.sold_out || false, b.description || '', Number(b.months) || 6, b.network || '', b.colours || '']
        );
        saved.push(r.rows[0]);
      } catch (err) { /* skip failed row */ }
    }
    res.json({ ok: true, saved: saved.length, products: saved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ADMIN USERS LIST ====================
app.get('/api/admin/users', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 

    const r = await pool.query('SELECT id, name, phone, email, created_at FROM users WHERE store_id = $1 ORDER BY created_at DESC LIMIT 200', [req.store.id]); 
    res.json({ users: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== ADMIN: CHANGE PASSWORD ====================
app.put('/api/admin/password', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token || !token.startsWith('admin_')) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.store) return res.status(400).json({ error: 'Store not found' }); 

    const adminId = parseInt(token.split('_')[1]);
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Missing fields' });
    if (newPassword.length < 6) return res.status(400).json({ error: 'Password must be 6+ characters' });

    const r = await pool.query('SELECT * FROM admins WHERE id = $1 AND store_id = $2', [adminId, req.store.id]); 
    if (r.rows.length === 0) return res.status(404).json({ error: 'Admin not found' });
    const admin = r.rows[0];

    if (hashPwd(currentPassword) !== admin.password_hash) {
      return res.status(401).json({ error: 'Current password incorrect' });
    }

    await pool.query('UPDATE admins SET password_hash = $1 WHERE id = $2', [hashPwd(newPassword), adminId]);
    res.json({ ok: true, message: 'Password updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==================== AI & UPLOAD ROUTES ====================
app.post('/api/admin/ai-description', async (req, res) => {
  try {
    const { name, brand, specs } = req.body;
    const storeName = req.store ? req.store.name : 'our store';
    const parts = [`The ${name} is now available at ${storeName} with easy installments.`, `Pay only the deposit today and clear the balance in small daily or weekly installments.`];
    res.json({ description: parts.join('\n\n'), source: 'template' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/ai-specs', async (req, res) => {
  try {
    res.json({ specs: null, source: 'not-found', message: 'Add GEMINI_API_KEY to enable AI lookup' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/tiktok-download', async (req, res) => {
  try {
    const { url } = req.body;
    const r = await fetch('https://www.tikwm.com/api/?url=' + encodeURIComponent(url));
    const data = await r.json();
    if (data.code === 0 && data.data) {
      return res.json({ video_url: data.data.play || '', cover: data.data.cover || '', title: data.data.title || '', author: data.data.author?.nickname || '' });
    }
    res.status(404).json({ error: 'Could not fetch video' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/upload-photo', async (req, res) => {
  try {
    const { image } = req.body;
    const cloudName = getNextCloudinary();
    if (!cloudName) return res.status(500).json({ error: 'Cloudinary not configured' });
    const formData = new URLSearchParams();
    formData.append('file', image);
    formData.append('upload_preset', process.env.CLOUDINARY_UPLOAD_PRESET);
    formData.append('folder', 'lipamdogo');
    const r = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, { method: 'POST', body: formData });
    const data = await r.json();
    res.json({ url: data.secure_url, publicId: data.public_id, cloud: cloudName });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/upload-video', async (req, res) => {
  try {
    const { video, filename } = req.body;
    const buffer = Buffer.from(video, 'base64');
    const key = `lipamdogo/${Date.now()}-${filename || 'video.mp4'}`;
    await r2.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key, Body: buffer, ContentType: 'video/mp4' }));
    res.json({ url: `${process.env.R2_PUBLIC_URL}/${key}`, key });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/notify/telegram', async (req, res) => {
  const { message } = req.body;
  await sendTelegram(message || 'Test message');
  res.json({ ok: true });
});

// ==================== ADMIN: GENERATE PRODUCT IMAGE (Cloudflare Workers AI) ====================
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

// ==================== START SERVER ====================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('✅ Lipa Mdogo Mdogo SaaS API running on port ' + PORT);
});