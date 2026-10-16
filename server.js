const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// ============ HEALTH ============
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// ============ PRODUCTS ============
app.get('/api/products', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM products WHERE sold_out = false ORDER BY id DESC');
    res.json({ products: r.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/products/trending', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM products WHERE trending = true AND sold_out = false ORDER BY id DESC LIMIT 12');
    res.json({ products: r.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM products WHERE id = $1', [req.params.id]);
    res.json({ product: r.rows[0] || null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/properties/nearby', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM products WHERE sold_out = false LIMIT 6');
    res.json({ properties: r.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============ ORDERS ============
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

    // Telegram alert
    if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
      const msg = `🛒 NEW ORDER\n\nRef: ${ref}\n👤 ${b.name}\n📞 ${b.phone}\n📍 ${b.location}\n💰 KSh ${Number(b.totalValue).toLocaleString()}`;
      fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: msg })
      }).catch(() => {});
    }

    res.json({ order });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/orders/mine', async (req, res) => {
  try {
    const phone = req.query.phone;
    if (!phone) return res.status(400).json({ error: 'Phone required' });
    const r = await pool.query('SELECT * FROM orders WHERE customer_phone = $1 ORDER BY created_at DESC LIMIT 50', [phone]);
    res.json({ orders: r.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/orders/track', async (req, res) => {
  try {
    const q = req.query.q;
    if (!q) return res.status(400).json({ error: 'Query required' });
    const r = await pool.query('SELECT * FROM orders WHERE customer_phone ILIKE $1 OR ref ILIKE $1 ORDER BY created_at DESC LIMIT 20', ['%' + q + '%']);
    res.json({ orders: r.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============ AUTH ============
app.post('/api/signup', async (req, res) => {
  try {
    const { name, phone, email, password } = req.body;
    if (!name || !phone || !password) return res.status(400).json({ error: 'Missing fields' });
    const hash = hashPwd(password);
    const existing = await pool.query('SELECT id FROM users WHERE phone = $1', [phone]);
    if (existing.rows.length > 0) return res.status(409).json({ error: 'Phone already registered' });
    const r = await pool.query('INSERT INTO users (name, phone, email, password_hash) VALUES ($1,$2,$3,$4) RETURNING id, name, phone, email', [name, phone, email || '', hash]);
    res.json({ user: r.rows[0], token: 'local_' + r.rows[0].id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const r = await pool.query('SELECT * FROM users WHERE phone = $1 OR email = $1', [email]);
    if (r.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const user = r.rows[0];
    if (hashPwd(password) !== user.password_hash) return res.status(401).json({ error: 'Invalid credentials' });
    res.json({ user: { id: user.id, name: user.name, phone: user.phone, email: user.email }, token: 'local_' + user.id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function hashPwd(pwd) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(pwd).digest('hex');
}

// ============ START ============
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('Lipa Mdogo Mdogo API running on port ' + PORT);
});