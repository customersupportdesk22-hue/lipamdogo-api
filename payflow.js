'use strict';
// Deposit payments for Lipa Mdogo Mdogo: HashPay (4 shared accounts) with HashBack automatic STK and the PayBuddy manual card,
// Paybill/Till details, on-duty switch, chat cards, the shared HashPay webhook and the admin actions.
// Same behaviour as ENA Coach / Easy Coach / Mash Poa, adapted to this project's Postgres + polling chat.
const crypto = require('crypto');

module.exports = function createPayflow({ pool, app, express, sendTelegram, isAdminReq }) {
  const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
  const digits9 = s => String(s || '').replace(/\D/g, '').slice(-9);
  const kes = n => 'KES ' + Number(n || 0).toLocaleString('en-US');
  const appUrl = () => String(process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  const link = () => (appUrl() ? '\n\nReply: ' + appUrl() + '/admin-chat' : '');
  const tg = text => sendTelegram(text);
  const warn = (...a) => console.error('[payflow]', ...a);

  function toMsisdn(phone) {
    const d = String(phone || '').replace(/[\s\-().+]/g, '').replace(/\D/g, '');
    if (/^0[17]\d{8}$/.test(d)) return '254' + d.slice(1);
    if (/^254[17]\d{8}$/.test(d)) return d;
    if (/^[17]\d{8}$/.test(d)) return '254' + d;
    return '';
  }
  const localPhone = p => { const m = toMsisdn(p); return m ? '0' + m.slice(3) : ''; };

  // ---------------- settings (stored in Postgres) ----------------
  const cache = {};
  async function getSetting(key, def) {
    const c = cache[key];
    if (c && Date.now() - c.at < 4000) return c.v;
    let v = def;
    try { const r = await pool.query('SELECT value FROM app_settings WHERE key=$1', [key]); if (r.rows[0]) v = r.rows[0].value; } catch (e) { warn('getSetting', key, e.message); }
    cache[key] = { v, at: Date.now() };
    return v;
  }
  async function setSetting(key, value) {
    await pool.query('INSERT INTO app_settings (key,value) VALUES ($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=$2::jsonb', [key, JSON.stringify(value)]);
    cache[key] = { v: value, at: Date.now() };
  }
  const PAY_DEFAULT = { paymentMode: 'admin', hashpayActive: '1', type: 'paybill', number: '', account: '', accountName: '', showAccountName: true, showPaymentNotice: true };
  const MODES = ['admin', 'automatic', 'stk', 'stk_auto'];
  const getPay = async () => Object.assign({}, PAY_DEFAULT, await getSetting('pay', {}));

  let dutyOn = false;
  const isDuty = () => dutyOn;
  async function setDuty(on) {
    dutyOn = !!on;
    await setSetting('duty', { on: dutyOn, at: Date.now() });
    // switching duty changes which payment card applies: refresh every chat that is waiting to pay
    try {
      const r = await pool.query("SELECT DISTINCT chat_id FROM orders WHERE COALESCE(chat_id,'')<>'' AND COALESCE(payment_status,'')<>'paid' AND COALESCE(status,'')<>'cancelled'");
      for (const x of r.rows) syncPayCard(x.chat_id).catch(e => warn('sync', e.message));
    } catch (e) { warn('duty sync', e.message); }
  }

  // ---------------- HashPay accounts (secrets only in hosting environment variables) ----------------
  function hashpayAccounts() {
    const e = process.env, sec = e.HASHPAY_WEBHOOK_SECRET || '';
    return {
      '1': { key: '1', accountId: e.HASHPAY_ACCOUNT_ID || 'HP139328', apiKey: e.HASHPAY_API_KEY || '', secret: sec },
      '2': { key: '2', accountId: e.HASHPAY_ACCOUNT_ID_2 || 'HP798023', apiKey: e.HASHPAY_API_KEY_2 || '', secret: e.HASHPAY_WEBHOOK_SECRET_2 || sec },
      '3': { key: '3', accountId: e.HASHPAY_ACCOUNT_ID_3 || 'HP601174', apiKey: e.HASHPAY_API_KEY_3 || '', secret: e.HASHPAY_WEBHOOK_SECRET_3 || sec },
      '4': { key: '4', accountId: e.HASHPAY_ACCOUNT_ID_4 || 'HP608532', apiKey: e.HASHPAY_API_KEY_4 || '', secret: e.HASHPAY_WEBHOOK_SECRET_4 || sec }
    };
  }
  const hpKey = v => ['1', '2', '3', '4'].includes(String(v)) ? String(v) : '1';
  async function getActiveHashPay() { const a = hashpayAccounts(); const p = await getPay(); return a[hpKey(p.hashpayActive)]; }
  function signatureOk(rawBody, signature) {
    const sig = Buffer.from(String(signature || ''));
    const seen = new Set();
    for (const a of Object.values(hashpayAccounts())) {
      if (!a.secret || seen.has(a.secret)) continue;
      seen.add(a.secret);
      const exp = Buffer.from('sha256=' + crypto.createHmac('sha256', a.secret).update(rawBody).digest('hex'));
      if (sig.length === exp.length && crypto.timingSafeEqual(sig, exp)) return true;
    }
    return false;
  }

  // ---------------- database ----------------
  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL DEFAULT '{}'::jsonb);
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'text';
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS data JSONB;
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS ai BOOLEAN DEFAULT false;
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS upd BIGINT DEFAULT 0;
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS liked BOOLEAN DEFAULT false;
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS cust_del BOOLEAN DEFAULT false;
      CREATE TABLE IF NOT EXISTS chat_meta (chat_id TEXT PRIMARY KEY, pay_override TEXT DEFAULT '', human_at BIGINT DEFAULT 0);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS chat_id TEXT DEFAULT '';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS hp JSONB;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS pay_phone TEXT DEFAULT '';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS manual_req JSONB;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_claimed BOOLEAN DEFAULT false;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS plan TEXT DEFAULT '';
      CREATE INDEX IF NOT EXISTS orders_chat_idx ON orders (chat_id);
      CREATE TABLE IF NOT EXISTS hashpay_tx (id TEXT PRIMARY KEY, provider_ref TEXT, order_ref TEXT, account_id TEXT, amount NUMERIC, msisdn TEXT, received_at TIMESTAMPTZ DEFAULT NOW());
    `);
    const d = await getSetting('duty', { on: false });
    dutyOn = !!(d && d.on);
  }

  // ---------------- chat helpers ----------------
  const MSG_COLS = `id, sender AS "from", text, image_url, type, data, ai, upd, COALESCE(liked,false) AS liked, COALESCE(cust_del,false) AS cust_del, (EXTRACT(EPOCH FROM created_at)*1000)::float8 AS ts`;
  async function postMsg(chatId, m) {
    const r = await pool.query(
      `INSERT INTO chat_messages (chat_id,name,phone,sender,text,image_url,type,data,ai,upd) VALUES ($1,$2,$3,$4,$5,'',$6,$7::jsonb,$8,$9) RETURNING ${MSG_COLS}`,
      [chatId, clip(m.name, 80), clip(m.phone, 20), m.sender || 'agent', clip(m.text, 2000), m.type || 'text', m.data ? JSON.stringify(m.data) : null, !!m.ai, Date.now()]);
    return r.rows[0];
  }
  const status = (chatId, text) => postMsg(chatId, { type: 'status', text });
  async function patchCard(chatId, type, ref, patch) {
    await pool.query(
      `UPDATE chat_messages SET data = COALESCE(data,'{}'::jsonb) || $4::jsonb, upd=$5
        WHERE id = (SELECT id FROM chat_messages WHERE chat_id=$1 AND type=$2 AND data->>'ref'=$3 ORDER BY id DESC LIMIT 1)`,
      [chatId, type, ref, JSON.stringify(patch), Date.now()]);
  }
  async function getMeta(chatId) {
    try {
      const r = await pool.query('SELECT pay_override, human_at FROM chat_meta WHERE chat_id=$1', [chatId]);
      if (r.rows[0]) return { pay_override: r.rows[0].pay_override || '', human_at: Number(r.rows[0].human_at) || 0 };
    } catch (e) { warn('getMeta', e.message); }
    return { pay_override: '', human_at: 0 };
  }
  async function setMeta(chatId, patch) {
    const cur = await getMeta(chatId);
    const n = Object.assign(cur, patch);
    await pool.query('INSERT INTO chat_meta (chat_id,pay_override,human_at) VALUES ($1,$2,$3) ON CONFLICT (chat_id) DO UPDATE SET pay_override=$2, human_at=$3', [chatId, n.pay_override || '', n.human_at || 0]);
  }
  const touchHuman = chatId => setMeta(chatId, { human_at: Date.now() }).catch(e => warn('touchHuman', e.message));

  // ---------------- payment mode ----------------
  // On duty: the global mode does not apply; staff pick HashBack or PayBuddy per chat (default: staff send the details by hand).
  async function getEffectiveMode(chatId) {
    const g = await getPay();
    if (dutyOn) {
      const m = await getMeta(chatId);
      if (m.pay_override === 'hashback') return 'stk_auto';
      if (m.pay_override === 'paybuddy') return 'stk';
      return 'admin';
    }
    return MODES.includes(g.paymentMode) ? g.paymentMode : 'admin';
  }
  const cardProvider = mode => (mode === 'stk' ? 'paybuddy' : 'hashback');

  // ---------------- orders ----------------
  const parseItems = o => { try { return Array.isArray(o.items) ? o.items : JSON.parse(o.items || '[]'); } catch (e) { return []; } };
  const depositOf = o => { const d = Number(o.deposit_total); return d > 0 ? d : (Number(o.total_value) || 0); };
  const getOrder = async ref => (await pool.query('SELECT * FROM orders WHERE ref=$1', [String(ref || '')])).rows[0] || null;
  async function pendingOrder(chatId) {
    const r = await pool.query("SELECT * FROM orders WHERE chat_id=$1 AND COALESCE(payment_status,'')<>'paid' AND COALESCE(status,'')<>'cancelled' ORDER BY id DESC LIMIT 1", [chatId]);
    return r.rows[0] || null;
  }
  const orderSummary = o => parseItems(o).map(i => i.name + (Number(i.qty) > 1 ? ' x' + i.qty : '')).join(', ');
  // Balance plan: the daily amount follows the product's own "daily" setting (same rule as the shop page), weekly = 7 days, monthly = 30 days.
  const PLANS = ['daily', 'weekly', 'monthly'];
  function planAmounts(o) {
    const balance = Math.max(0, (Number(o.total_value) || 0) - depositOf(o));
    let daily = 0;
    parseItems(o).forEach(i => {
      const q = Number(i.qty) || 1, price = Number(i.price) || 0, dep = Number(i.deposit) > 0 ? Number(i.deposit) : Math.round(price * 0.4), b = Math.max(0, price - dep), dd = Number(i.daily) || 0;
      daily += (dd > 0 ? Math.min(b, dd) : Math.min(b, Math.max(55, Math.ceil(b / 180)))) * q;
    });
    daily = balance ? Math.min(balance, daily || Math.max(55, Math.ceil(balance / 180))) : 0;
    return { balance, daily, weekly: Math.min(balance, daily * 7), monthly: Math.min(balance, daily * 30) };
  }
  const orderCard = (o, state) => Object.assign({
    ref: o.ref, items: parseItems(o).map(i => ({ name: i.name, qty: i.qty, price: i.price })),
    total: Number(o.total_value) || 0, deposit: depositOf(o), balance: Math.max(0, (Number(o.total_value) || 0) - depositOf(o)),
    name: o.customer_name, phone: localPhone(o.customer_phone) || o.customer_phone, location: o.full_location, status: state || 'awaiting', at: o.created_at ? new Date(o.created_at).getTime() : Date.now(),
    plan: PLANS.includes(o.plan) ? o.plan : ''
  }, planAmounts(o));

  // Prices always come from the database (a customer cannot lower them), with the running flash sale applied like the shop page does.
  async function priceItems(rawItems) {
    const ids = [...new Set((rawItems || []).map(i => parseInt(i && i.id)).filter(n => n > 0))];
    if (!ids.length) throw new Error('Your cart is empty.');
    const pr = await pool.query('SELECT * FROM products WHERE id = ANY($1::int[])', [ids]);
    const byId = {}; pr.rows.forEach(p => { byId[p.id] = p; });
    let flash = null;
    try { flash = (await pool.query('SELECT percent, product_ids FROM flash_sales WHERE ends_at > NOW() ORDER BY id DESC LIMIT 1')).rows[0] || null; } catch (e) { /* no flash sale table */ }
    const items = []; let total = 0, deposit = 0;
    for (const it of rawItems) {
      const p = byId[parseInt(it && it.id)];
      const qty = Math.max(1, Math.min(10, parseInt(it && it.qty) || 1));
      if (!p || p.sold_out) throw new Error('Sorry, "' + clip(it && it.name, 60) + '" is no longer available. Please refresh the page.');
      let price = Number(p.price) || 0;
      if (flash && (flash.product_ids || []).map(Number).includes(Number(p.id))) price = Math.round(price * (100 - Number(flash.percent)) / 100);
      const d = Number(p.deposit) || 0;
      const dep = d > 0 && d < price ? d : Math.round(price * 0.4);
      items.push({ id: p.id, name: p.name, brand: p.brand, img: p.img, price, deposit: dep, daily: Number(p.daily) || 0, qty });
      total += price * qty; deposit += dep * qty;
    }
    return { items, total, deposit };
  }

  // Creates the order exactly like the website checkout, then opens the payment step in the customer's chat.
  async function createDepositOrder(input, via) {
    const name = clip(input.name, 80).trim(), phone = clip(input.phone, 20).trim();
    if (name.length < 2) throw new Error('Please enter your name.');
    if (!toMsisdn(phone)) throw new Error('Please enter a valid phone number, for example 0712345678.');
    const county = clip(input.county, 60).trim(), area = clip(input.area, 80).trim(), landmark = clip(input.landmark, 120).trim();
    if (!county || !area) throw new Error('Please choose your county and area.');
    const priced = await priceItems(input.items);
    const location = clip(input.location, 300) || [area, county, landmark].filter(Boolean).join(', ');
    const chatId = clip(input.chatId, 60).trim() || ('p' + digits9(phone));
    const ref = 'ORD-' + Date.now();
    const ins = await pool.query(
      `INSERT INTO orders (ref, customer_name, customer_phone, customer_email, county, area, landmark, full_location, notes, items, total_value, deposit_total, status, payment_ref, payment_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [ref, name, phone, clip(input.email, 120), county, area, landmark, location, clip(input.notes, 500), JSON.stringify(priced.items), priced.total, priced.deposit, 'pending', null, 'awaiting']);
    await pool.query('UPDATE orders SET chat_id=$2, pay_phone=$3 WHERE ref=$1', [ref, chatId, localPhone(phone)]);
    const order = Object.assign(ins.rows[0], { chat_id: chatId, pay_phone: localPhone(phone) });
    await announceOrder(order, via || 'website');
    return { order, chatId };
  }

  async function announceOrder(order, via) {
    const chatId = order.chat_id;
    await postMsg(chatId, { type: 'order', text: 'Order ' + order.ref, name: order.customer_name, phone: order.customer_phone, data: orderCard(order, 'awaiting') });
    const mode = await getEffectiveMode(chatId);
    if (mode === 'stk_auto' || mode === 'stk') await sendPayCard(order, { provider: cardProvider(mode) });
    else if (mode === 'automatic') { if (!(await sendPaymentDetails(order))) await status(chatId, 'Your order has been received. Our team will send the deposit payment details here shortly.'); }
    else await status(chatId, 'Your order has been received. Our team will send the deposit payment details here shortly.');
    const how = mode === 'stk_auto' ? 'HashBack card sent' : mode === 'stk' ? 'PayBuddy card sent (manual STK)' : mode === 'automatic' ? 'Paybill/Till details sent' : 'send the payment details by hand';
    await tg('💳 ' + (via === 'ai' ? 'AI ORDER' : 'NEW ORDER') + ' - awaiting deposit\n' + order.customer_name + ' (' + order.customer_phone + ')\nRef: ' + order.ref + '\n' + orderSummary(order) +
      '\nDeposit: ' + kes(depositOf(order)) + ' of ' + kes(order.total_value) + '\nBalance plan: not chosen yet\nDelivery: ' + order.full_location + '\nPayment: ' + how + (dutyOn ? ' (ON DUTY)' : '') + link());
  }

  // ---------------- payment cards ----------------
  async function visibleCard(chatId, ref, type) {
    const r = await pool.query(`SELECT id, data FROM chat_messages WHERE chat_id=$1 AND type=$2 AND data->>'ref'=$3 AND COALESCE(data->>'hidden','false')<>'true' ORDER BY id DESC LIMIT 1`, [chatId, type, ref]);
    return r.rows[0] || null;
  }
  async function sendPayCard(order, opts) {
    opts = opts || {};
    if (!order || !order.chat_id || order.payment_status === 'paid') return false;
    const amount = depositOf(order);
    if (amount < 1) return false;
    const chatId = order.chat_id, cur = await visibleCard(chatId, order.ref, 'hashpay');
    if (cur && !opts.backup) return false;
    if (cur && opts.backup) await patchCard(chatId, 'hashpay', order.ref, { hidden: true });
    await postMsg(chatId, { type: 'hashpay', text: 'Secure M-Pesa payment card', name: order.customer_name, phone: order.customer_phone, data: {
      ref: order.ref, provider: opts.backup ? 'hashback' : (opts.provider === 'paybuddy' ? 'paybuddy' : 'hashback'), amount, phone: localPhone(order.pay_phone || order.customer_phone),
      summary: orderSummary(order), backup: !!opts.backup, hpState: 'idle', pendingAt: 0 } });
    return true;
  }
  async function sendPaymentDetails(order) {
    const s = await getPay();
    if (!order || !s.number) return false;
    const amount = depositOf(order);
    await postMsg(order.chat_id, { type: 'payment', text: 'Payment details', name: order.customer_name, phone: order.customer_phone, data: {
      ref: order.ref, method: 'M-Pesa', accountLabel: s.type === 'till' ? 'Till number' : s.type === 'phone' ? 'Phone number' : 'Paybill',
      number: clip(s.number, 30), account: s.type === 'paybill' ? clip(s.account, 40) : '', name: clip(s.accountName, 60),
      showAccountName: s.showAccountName !== false, showPaymentNotice: s.showPaymentNotice !== false, amount, state: 'idle' } });
    return true;
  }
  // keep the card in step with duty / payment mode (never replaces a backup card sent by staff)
  async function syncPayCard(chatId) {
    const order = await pendingOrder(chatId);
    if (!order) return;
    const mode = await getEffectiveMode(chatId);
    if (mode !== 'stk' && mode !== 'stk_auto') return;
    const provider = cardProvider(mode), card = await visibleCard(chatId, order.ref, 'hashpay');
    if (!card) { await sendPayCard(order, { provider }); return; }
    if ((card.data || {}).backup || (card.data || {}).provider === provider) return;
    await patchCard(chatId, 'hashpay', order.ref, { provider, hpState: 'idle', pendingAt: 0 });
    if (order.manual_req) await pool.query('UPDATE orders SET manual_req=NULL WHERE ref=$1', [order.ref]);
  }

  // ---------------- HashBack automatic STK ----------------
  const PROMPT_TTL = 120000, inflight = new Map();
  async function initiateHashPay(order, phone) {
    if (!order || order.payment_status === 'paid') return false;
    const chatId = order.chat_id, active = await getActiveHashPay(), msisdn = toMsisdn(phone), amount = String(Math.round(depositOf(order)));
    if (!active.apiKey || !active.accountId || !msisdn || Number(amount) < 1) {
      await status(chatId, 'We could not start the M-Pesa prompt because the payment details need checking. Please wait while our team assists you.');
      await tg('⚠️ HashPay STK NOT STARTED for ' + order.ref + '. Active account ' + active.key + (active.apiKey ? '' : ' - API KEY NOT SET (HASHPAY_API_KEY' + (active.key === '1' ? '' : '_' + active.key) + ')') + '. Check the API key, account ID, amount and customer phone.' + link());
      return false;
    }
    if (inflight.has(order.ref) && Date.now() - inflight.get(order.ref) < PROMPT_TTL + 30000) return false;
    inflight.set(order.ref, Date.now());
    const providerReference = 'PAY' + crypto.randomBytes(8).toString('hex').toUpperCase();
    const saveHp = hp => pool.query('UPDATE orders SET hp=$2::jsonb, pay_phone=$3 WHERE ref=$1', [order.ref, JSON.stringify(hp), localPhone(phone)]);
    await saveHp({ status: 'initiating', accountId: active.accountId, msisdn, amount, providerReference, startedAt: Date.now() });
    const fail = async why => {
      await saveHp({ status: 'failed', accountId: active.accountId, msisdn, amount, failedAt: Date.now() });
      inflight.delete(order.ref);
      await patchCard(chatId, 'hashpay', order.ref, { hpState: 'idle', pendingAt: 0 });
      await status(chatId, 'We could not send your M-Pesa prompt just now. Please tap Pay to try again, or wait while our team assists you.');
      await tg('⚠️ HashPay STK request failed for ' + order.ref + ': ' + clip(why, 160) + link());
      return false;
    };
    try {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 20000);
      let r;
      try { r = await fetch('https://api.hashback.co.ke/initiatestk', { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api_key: active.apiKey, account_id: active.accountId, amount, msisdn, reference: providerReference }) }); }
      finally { clearTimeout(t); }
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.success !== true || !(data.checkout_id || data.CheckoutRequestID)) return fail(data.message || data.ResponseDescription || 'Provider rejected the request');
      await saveHp({ status: 'initiated', accountId: active.accountId, msisdn, amount, providerReference, checkoutId: clip(data.checkout_id || data.CheckoutRequestID, 120), merchantRequestId: clip(data.MerchantRequestID, 120), initiatedAt: Date.now() });
      await patchCard(chatId, 'hashpay', order.ref, { hpState: 'pending', pendingAt: Date.now(), phone: localPhone(phone) });
      setTimeout(async () => {
        try {
          const fresh = await getOrder(order.ref), h = fresh && fresh.hp;
          if (h && h.status === 'initiated' && h.providerReference === providerReference && fresh.payment_status !== 'paid') await failHashPay(fresh, 'timeout', true);
        } catch (e) { warn('timeout check', e.message); }
      }, PROMPT_TTL);
      return true;
    } catch (e) { return fail(e.message); }
  }
  function reasonKind(r) {
    r = String(r || '');
    if (/insufficient|low.*balance|balance.*low|not enough funds/i.test(r)) return 'insufficient';
    if (/wrong.*pin|incorrect.*pin|invalid.*pin|pin.*incorrect|pin.*wrong|initiator information is invalid|initiator.*invalid|wrong credentials|\b2001\b/i.test(r)) return 'wrong-pin';
    if (/cancel/i.test(r)) return 'cancelled';
    if (/timeout|timed out|expire|no response/i.test(r)) return 'pending';
    return 'failed';
  }
  async function failHashPay(order, reason, isTimeout) {
    if (!order || order.payment_status === 'paid') return false;
    const h = order.hp;
    if (!h || !['initiating', 'initiated'].includes(h.status)) return false;
    const kind = isTimeout ? 'pending' : reasonKind(reason), chatId = order.chat_id;
    await pool.query('UPDATE orders SET hp=$2::jsonb WHERE ref=$1', [order.ref, JSON.stringify(Object.assign({}, h, { status: 'failed', failedAt: Date.now(), failReason: clip(reason || (isTimeout ? 'timeout' : 'failed'), 160) }))]);
    inflight.delete(order.ref);
    await patchCard(chatId, 'hashpay', order.ref, { hpState: 'idle', pendingAt: 0 });
    const text = kind === 'pending' ? 'We have not yet received confirmation of your M-Pesa payment. If the prompt is still on your phone, please complete it, or tap Pay to request a new one. If you have already paid, please wait while our team verifies it.'
      : kind === 'insufficient' ? 'Your M-Pesa payment was not completed because of insufficient funds. Please top up your M-Pesa account and tap Pay to try again. Your order has not been confirmed yet.'
      : kind === 'wrong-pin' ? 'Your M-Pesa payment could not be completed because the PIN entered was incorrect. Please check your PIN and tap Pay to try again. Your order has not been confirmed yet.'
      : 'Your M-Pesa payment was not completed' + (kind === 'cancelled' ? ' because it was cancelled' : '') + '. Please tap Pay on the payment card to try again, or wait while our team assists you.';
    await postMsg(chatId, { type: 'status', text, data: { kind } });
    await tg('⚠️ HashPay payment ' + (isTimeout ? 'NO CONFIRMATION (timeout)' : 'FAILED / CANCELLED') + ' for ' + order.ref + ': ' + clip(reason || 'unknown', 160) + link());
    return true;
  }

  // ---------------- PayBuddy manual STK ----------------
  async function manualRequest(order, msisdn) {
    const chatId = order.chat_id, local = localPhone(msisdn);
    await pool.query('UPDATE orders SET manual_req=$2::jsonb, pay_phone=$3 WHERE ref=$1', [order.ref, JSON.stringify({ phone: local, at: Date.now() }), local]);
    await patchCard(chatId, 'hashpay', order.ref, { hpState: 'pending', pendingAt: Date.now(), phone: local });
    await touchHuman(chatId);
    await tg('📲 PAYBUDDY STK NEEDED' + (dutyOn ? ' (ON DUTY)' : '') + '\n' + order.customer_name + ' (' + order.customer_phone + ')\nOrder: ' + order.ref + '\nAmount: ' + kes(depositOf(order)) + '\nM-Pesa number: ' + local +
      '\n\nSend the prompt from PayBuddy, then tap "STK initiated" in the chat admin.' + link());
  }

  // ---------------- payment confirmed ----------------
  async function markPaid(order, how, receipt, amountPaid) {
    const upd = await pool.query(
      `UPDATE orders SET payment_status='paid', payment_ref=COALESCE($2,payment_ref), paid_at=NOW(), manual_req=NULL, paid_claimed=false,
         hp = COALESCE(hp,'{}'::jsonb) || $3::jsonb
       WHERE ref=$1 AND COALESCE(payment_status,'')<>'paid' RETURNING *`,
      [order.ref, receipt || null, JSON.stringify({ status: 'paid', paidAt: Date.now(), by: how })]);
    if (!upd.rows[0]) return false;
    const o = upd.rows[0], chatId = o.chat_id;
    inflight.delete(o.ref);
    if (chatId) {
      await patchCard(chatId, 'hashpay', o.ref, { hpState: 'paid', pendingAt: 0 });
      await patchCard(chatId, 'order', o.ref, { status: 'paid' });
      await patchCard(chatId, 'payment', o.ref, { state: 'paid' });
      const card = orderCard(o, 'paid');
      await postMsg(chatId, { type: 'receipt', text: 'Deposit received', name: o.customer_name, phone: o.customer_phone, data: Object.assign({}, card, { receipt: receipt || '', paid: amountPaid || depositOf(o) }) });
    }
    await tg('✅ DEPOSIT PAID (' + how + ')\n' + o.customer_name + ' (' + o.customer_phone + ')\nOrder: ' + o.ref + '\n' + orderSummary(o) + '\nDeposit: ' + kes(amountPaid || depositOf(o)) + (o.plan ? '\nBalance plan: ' + kes(planAmounts(o)[o.plan]) + ' ' + o.plan : '\nBalance plan: not chosen yet') + (receipt ? '\nReceipt: ' + receipt : '') + '\nDelivery: ' + o.full_location + '\n\nNext: complete the KYC check and arrange delivery.' + link());
    return true;
  }

  // ---------------- HashPay webhook (shared with ENA Coach / Easy Coach / Mash Poa) ----------------
  // HashPay sends every account's notices to ENA Coach. A notice that is not ENA's is offered to the sites in HASHPAY_FORWARD_URL
  // one after another; each site answers NOMATCH when the payment is not its own, so the next one is tried.
  async function forwardWebhook(rawBody, signature, payload) {
    const urls = String(process.env.HASHPAY_FORWARD_URL || '').split(/[\s,]+/).filter(u => /^https?:\/\//i.test(u));
    if (!urls.length) return;
    const problems = [];
    for (const url of urls) {
      try {
        const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
        let r, body = '';
        try { r = await fetch(url, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', 'x-hashpay-signature': signature || '', 'x-hashpay-forwarded': '1', 'x-hashpay-probe': '1' }, body: rawBody }); body = await r.text(); }
        finally { clearTimeout(t); }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        if (String(body).trim() === 'NOMATCH') continue;
        return;
      } catch (e) { problems.push(url.replace(/^https?:\/\//, '').split('/')[0] + ': ' + e.message); }
    }
    await tg('⚠️ HASHPAY NOTICE NOT FOUND ON ANY SITE\nCheckout ID: ' + clip(payload && (payload.CheckoutRequestID || payload.checkout_id), 120) + '\nEvent: ' + clip(payload && payload.event, 60) +
      '\nTransaction: ' + clip(payload && (payload.TransactionID || payload.TransactionReceipt), 80) + (problems.length ? '\nProblems: ' + problems.join('; ') : '') + '\nCheck the payment in M-Pesa and confirm the order by hand.');
  }
  async function orderByHashpay(q) {
    const clauses = [], vals = [];
    if (q.providerReference) { vals.push(q.providerReference); clauses.push(`hp->>'providerReference'=$${vals.length}`); }
    if (q.checkoutId) { vals.push(q.checkoutId); clauses.push(`hp->>'checkoutId'=$${vals.length}`); }
    if (q.merchantRequestId) { vals.push(q.merchantRequestId); clauses.push(`hp->>'merchantRequestId'=$${vals.length}`); }
    if (!clauses.length) return null;
    return (await pool.query(`SELECT * FROM orders WHERE ${clauses.join(' OR ')} ORDER BY id DESC LIMIT 1`, vals)).rows[0] || null;
  }
  async function processWebhook(payload, ctx) {
    const ids = Object.values(hashpayAccounts()).map(a => a.accountId).filter(Boolean), accountId = String(payload && payload.AccountID || '');
    if (!ids.includes(accountId)) { await tg('⚠️ HashPay webhook account mismatch. Received AccountID: ' + accountId); return; }
    const ok = payload.event === 'payment.success' && String(payload.ResponseCode) === '0';
    if (!ok) {
      const code = payload.ResponseCode;
      const looksFailed = /fail|cancel|timeout|reject|declin|expire/i.test(String(payload.event || '')) || (code !== undefined && code !== null && code !== '' && String(code) !== '0');
      if (!looksFailed) return;
      const q = { providerReference: clip(payload.TransactionReference || payload.reference || payload.Reference, 80), checkoutId: clip(payload.CheckoutRequestID || payload.checkout_id || payload.checkoutId, 120), merchantRequestId: clip(payload.MerchantRequestID || payload.merchantRequestId, 120) };
      const o = await orderByHashpay(q);
      if (!o) { if (ctx && ctx.forwardable) return 'unmatched'; await tg('⚠️ HashPay failed-payment notice could not be matched to an order (' + (q.checkoutId || q.providerReference) + ').'); return; }
      return void await failHashPay(o, String(payload.ResultDesc || payload.ResponseDescription || payload.message || payload.reason || payload.event || 'failed'), false);
    }
    const providerReference = clip(payload.TransactionReference, 40), txId = clip(payload.TransactionID || payload.TransactionReceipt, 80), amount = Number(payload.TransactionAmount), msisdn = toMsisdn(String(payload.Msisdn || ''));
    if (!/^PAY[A-F0-9]{16}$/.test(providerReference) || !txId || !Number.isFinite(amount) || !msisdn) { await tg('⚠️ HashPay webhook needs review: invalid provider reference ' + providerReference); return; }
    const o = await orderByHashpay({ providerReference });
    if (!o) { if (ctx && ctx.forwardable) return 'unmatched'; await tg('⚠️ HashPay payment could not be matched (' + providerReference + ', ' + txId + '). Check manually before confirming any order.'); return; }
    if (o.payment_status === 'paid') return;
    const h = o.hp || {};
    if (h.accountId !== accountId || (h.checkoutId && h.checkoutId !== String(payload.CheckoutRequestID || '')) || amount !== Number(h.amount) || msisdn !== toMsisdn(h.msisdn || o.customer_phone)) {
      await tg('⚠️ HashPay payment MISMATCH for ' + o.ref + ' - manual review required. Transaction ' + txId + ', amount ' + amount + ' / expected ' + h.amount + '.');
      return;
    }
    const ins = await pool.query('INSERT INTO hashpay_tx (id, provider_ref, order_ref, account_id, amount, msisdn) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING', [txId, providerReference, o.ref, accountId, amount, msisdn]);
    if (!ins.rowCount) return; // the same notice delivered twice
    await markPaid(o, 'HashPay', clip(payload.TransactionReceipt || txId, 80), amount);
  }
  function mountWebhook() {
    app.post('/api/hashpay/webhook', express.raw({ type: 'application/json', limit: '256kb' }), async (req, res) => {
      try {
        if (!Object.values(hashpayAccounts()).some(a => a.secret)) return res.status(503).send('Webhook not configured');
        if (!Buffer.isBuffer(req.body)) return res.status(400).send('Invalid body');
        if (!signatureOk(req.body, req.get('x-hashpay-signature'))) return res.status(401).send('Invalid signature');
        const payload = JSON.parse(req.body.toString('utf8'));
        const forwarded = req.get('x-hashpay-forwarded') === '1', probe = req.get('x-hashpay-probe') === '1';
        const result = await processWebhook(payload, { forwardable: probe || (!forwarded && !!process.env.HASHPAY_FORWARD_URL) });
        res.status(200).send(result === 'unmatched' && probe ? 'NOMATCH' : 'OK');
        if (result === 'unmatched' && !probe && !forwarded) forwardWebhook(req.body, req.get('x-hashpay-signature'), payload).catch(e => warn('forward', e.message));
      } catch (e) { warn('webhook', e.message); return res.status(400).send('Invalid webhook'); }
    });
  }

  // ---------------- routes ----------------
  function mountRoutes() {
    const need = (req, res) => { if (isAdminReq(req)) return true; res.status(401).json({ error: 'Unauthorized' }); return false; };
    const fail = (res, e, code) => res.status(code || 500).json({ error: e.message || String(e) });

    // customer: "Pay Deposit" on the checkout creates the order and opens the payment step in the live chat
    app.post('/api/orders/deposit', async (req, res) => {
      try { const r = await createDepositOrder(req.body || {}, 'website'); res.json({ ok: true, chatId: r.chatId, order: { ref: r.order.ref } }); }
      catch (e) { fail(res, e, 400); }
    });
    // customer taps Pay on the payment card
    app.post('/api/chat/hashpay/pay', async (req, res) => {
      try {
        const { chatId, ref, phone } = req.body || {};
        const order = await getOrder(ref);
        if (!order || order.chat_id !== String(chatId || '')) return res.status(404).json({ error: 'This order could not be found. Please refresh and try again.' });
        if (order.payment_status === 'paid') return res.json({ ok: true, message: 'This order is already paid.' });
        const msisdn = toMsisdn(phone);
        if (!msisdn) return res.status(400).json({ error: 'Enter a valid M-Pesa number, for example 0712345678.' });
        const card = await visibleCard(order.chat_id, order.ref, 'hashpay'), d = (card && card.data) || {};
        const mode = await getEffectiveMode(order.chat_id);
        if (!card) return res.status(409).json({ error: 'No payment card is active for this order. Please wait for our team.' });
        if (d.provider === 'paybuddy') {
          if (mode !== 'stk') return res.status(409).json({ error: 'This payment option is no longer active. Please use the latest card in the chat.' });
          await manualRequest(order, msisdn);
          return res.json({ ok: true, manual: true, message: 'Request received. Keep your phone nearby.' });
        }
        if (mode !== 'stk_auto' && !d.backup) return res.status(409).json({ error: 'This payment option is no longer active. Please use the latest card in the chat.' });
        const started = await initiateHashPay(order, phone);
        return res.json({ ok: started, message: started ? 'M-Pesa prompt requested. Check your phone.' : 'We could not send the prompt. Please try again.' });
      } catch (e) { fail(res, e); }
    });
    // customer chooses how they will pay the balance: daily, weekly or monthly
    app.post('/api/chat/plan', async (req, res) => {
      try {
        const { chatId, ref, plan } = req.body || {};
        if (!PLANS.includes(plan)) return res.status(400).json({ error: 'Choose daily, weekly or monthly.' });
        const order = await getOrder(ref);
        if (!order || order.chat_id !== String(chatId || '') || order.status === 'cancelled') return res.status(404).json({ error: 'Order not found.' });
        await pool.query('UPDATE orders SET plan=$2 WHERE ref=$1', [order.ref, plan]);
        await patchCard(order.chat_id, 'order', order.ref, { plan });
        await patchCard(order.chat_id, 'receipt', order.ref, { plan });
        const a = planAmounts(order);
        await tg('🗓 BALANCE PLAN CHOSEN\n' + order.customer_name + ' (' + order.customer_phone + ')\nOrder: ' + order.ref + '\nWill pay ' + kes(a[plan]) + ' ' + plan + '\nBalance: ' + kes(a.balance) + link());
        res.json({ ok: true, plan });
      } catch (e) { fail(res, e); }
    });
    // customer says they paid (Paybill/Till details)
    app.post('/api/chat/paid', async (req, res) => {
      try {
        const { chatId, ref } = req.body || {};
        const confirmationMessage = String((req.body || {}).confirmationMessage || '').trim();
        if (confirmationMessage.length < 10) return res.status(400).json({ error: 'Please paste your full M-Pesa confirmation message.' });
        if (confirmationMessage.length > 1000) return res.status(400).json({ error: 'The confirmation message is too long. Please paste the M-Pesa SMS only.' });
        const order = await getOrder(ref);
        if (!order || order.chat_id !== String(chatId || '')) return res.status(404).json({ error: 'Order not found.' });
        if (order.payment_status === 'paid') return res.json({ ok: true });
        await pool.query('UPDATE orders SET paid_claimed=true, manual_req=$2::jsonb WHERE ref=$1', [order.ref, JSON.stringify({ confirmationMessage, at: Date.now() })]);
        await patchCard(order.chat_id, 'payment', order.ref, { state: 'claimed' });
        await status(order.chat_id, 'Thank you. We have received your notice and are verifying your payment. Your order will be confirmed shortly.');
        await touchHuman(order.chat_id);
        await tg('🙋 CUSTOMER SUBMITTED M-PESA CONFIRMATION\n' + order.customer_name + ' (' + order.customer_phone + ')\nOrder: ' + order.ref + '\nAmount expected: ' + kes(depositOf(order)) + '\n\nCUSTOMER SMS:\n' + confirmationMessage + '\n\nPlease verify the transaction in the M-Pesa statement before tapping "Mark paid" in chat admin.' + link());
        res.json({ ok: true });
      } catch (e) { fail(res, e); }
    });

    // admin: duty switch
    app.get('/api/admin/duty', async (req, res) => { if (!need(req, res)) return; res.json({ on: dutyOn }); });
    app.put('/api/admin/duty', async (req, res) => { try { if (!need(req, res)) return; await setDuty(!!(req.body && req.body.on)); res.json({ on: dutyOn }); } catch (e) { fail(res, e); } });
    // admin: payment settings
    app.get('/api/admin/pay-settings', async (req, res) => {
      try {
        if (!need(req, res)) return;
        const p = await getPay(), a = hashpayAccounts(), act = a[hpKey(p.hashpayActive)];
        res.json(Object.assign({}, p, { hashpayActive: hpKey(p.hashpayActive), hashpayReady: !!(act.apiKey && act.accountId), webhookReady: !!act.secret,
          accounts: Object.values(a).map(x => ({ key: x.key, accountId: x.accountId, hasKey: !!x.apiKey })), forwardUrl: !!process.env.HASHPAY_FORWARD_URL }));
      } catch (e) { fail(res, e); }
    });
    app.put('/api/admin/pay-settings', async (req, res) => {
      try {
        if (!need(req, res)) return;
        const b = req.body || {}, cur = await getPay();
        const n = {
          paymentMode: MODES.includes(b.paymentMode) ? b.paymentMode : cur.paymentMode, hashpayActive: hpKey(b.hashpayActive == null ? cur.hashpayActive : b.hashpayActive),
          type: ['paybill', 'till', 'phone'].includes(b.type) ? b.type : cur.type, number: clip(b.number == null ? cur.number : b.number, 30).trim(),
          account: clip(b.account == null ? cur.account : b.account, 40).trim(), accountName: clip(b.accountName == null ? cur.accountName : b.accountName, 60).trim(),
          showAccountName: b.showAccountName == null ? cur.showAccountName !== false : !!b.showAccountName, showPaymentNotice: b.showPaymentNotice == null ? cur.showPaymentNotice !== false : !!b.showPaymentNotice
        };
        await setSetting('pay', n);
        res.json({ ok: true });
        // the card each waiting customer sees follows the new mode
        pool.query("SELECT DISTINCT chat_id FROM orders WHERE COALESCE(chat_id,'')<>'' AND COALESCE(payment_status,'')<>'paid' AND COALESCE(status,'')<>'cancelled'")
          .then(r => r.rows.forEach(x => syncPayCard(x.chat_id).catch(() => {}))).catch(() => {});
      } catch (e) { fail(res, e); }
    });

    // admin: per-chat payment actions
    const chatOrder = async (req, res) => {
      const o = await getOrder(req.body && req.body.ref);
      if (!o || o.chat_id !== req.params.id) { res.status(404).json({ error: 'Order not found in this chat.' }); return null; }
      return o;
    };
    app.get('/api/admin/chat/:id/orders', async (req, res) => {
      try {
        if (!need(req, res)) return;
        const r = await pool.query('SELECT * FROM orders WHERE chat_id=$1 ORDER BY id DESC LIMIT 10', [req.params.id]);
        const meta = await getMeta(req.params.id);
        res.json({ orders: r.rows.map(o => ({ ref: o.ref, items: orderSummary(o), total: Number(o.total_value) || 0, deposit: depositOf(o), paid: o.payment_status === 'paid', claimed: !!o.paid_claimed, manual: o.manual_req || null, status: o.status, name: o.customer_name, phone: o.customer_phone, location: o.full_location, plan: o.plan || '' })),
          payOverride: meta.pay_override, duty: dutyOn, mode: await getEffectiveMode(req.params.id) });
      } catch (e) { fail(res, e); }
    });
    app.post('/api/admin/chat/:id/pay-mode', async (req, res) => {
      try {
        if (!need(req, res)) return;
        const m = ['hashback', 'paybuddy'].includes(req.body && req.body.mode) ? req.body.mode : '';
        await setMeta(req.params.id, { pay_override: m });
        await syncPayCard(req.params.id);
        res.json({ ok: true, payOverride: m });
      } catch (e) { fail(res, e); }
    });
    app.post('/api/admin/chat/:id/send-card', async (req, res) => {
      try {
        if (!need(req, res)) return;
        const o = await chatOrder(req, res); if (!o) return;
        if (o.payment_status === 'paid') return res.status(409).json({ error: 'Already paid.' });
        const provider = req.body.provider === 'paybuddy' ? 'paybuddy' : 'hashback';
        await sendPayCard(o, { provider, backup: true });
        await touchHuman(o.chat_id);
        res.json({ ok: true });
      } catch (e) { fail(res, e); }
    });
    app.post('/api/admin/chat/:id/send-details', async (req, res) => {
      try {
        if (!need(req, res)) return;
        const o = await chatOrder(req, res); if (!o) return;
        if (!(await sendPaymentDetails(o))) return res.status(400).json({ error: 'Set the Paybill/Till number in Payment settings first.' });
        await touchHuman(o.chat_id);
        res.json({ ok: true });
      } catch (e) { fail(res, e); }
    });
    app.post('/api/admin/chat/:id/stk-initiated', async (req, res) => {
      try {
        if (!need(req, res)) return;
        const o = await chatOrder(req, res); if (!o) return;
        const local = (o.manual_req && o.manual_req.phone) || localPhone(o.pay_phone || o.customer_phone);
        await pool.query('UPDATE orders SET manual_req=NULL WHERE ref=$1', [o.ref]);
        await patchCard(o.chat_id, 'hashpay', o.ref, { hpState: 'pending', pendingAt: Date.now() });
        await status(o.chat_id, 'An M-Pesa prompt has been sent to ' + local + '. The prompt will show the name PAYBUDDY. Please check your phone and enter your M-Pesa PIN to complete the payment.');
        await touchHuman(o.chat_id);
        res.json({ ok: true });
      } catch (e) { fail(res, e); }
    });
    app.post('/api/admin/chat/:id/mark-paid', async (req, res) => {
      try {
        if (!need(req, res)) return;
        const o = await chatOrder(req, res); if (!o) return;
        const ok = await markPaid(o, 'agent', clip(req.body.receipt, 40) || null, null);
        await touchHuman(o.chat_id);
        res.json({ ok, already: !ok });
      } catch (e) { fail(res, e); }
    });
  }

  return { init, mountWebhook, mountRoutes, isDuty, setDuty, getEffectiveMode, cardProvider, getPay, getMeta, setMeta, touchHuman, postMsg, status, patchCard, visibleCard,
    sendPayCard, sendPaymentDetails, syncPayCard, pendingOrder, getOrder, priceItems, createDepositOrder, announceOrder, orderSummary, depositOf, parseItems, tg, link, toMsisdn, localPhone, clip, digits9, kes, MSG_COLS };
};
