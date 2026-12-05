'use strict';
// Shared Gemini helper: retries temporary overloads / timeouts / network drops, then falls back to the lighter model.
const DEFAULT_MODEL = 'gemini-2.5-flash';
const FALLBACK_MODEL = 'gemini-flash-lite-latest';

async function once(model, body) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is not set');
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 45000);
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Gemini ' + r.status + ': ' + String((d.error && d.error.message) || 'request failed').slice(0, 160));
    return d;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Gemini timed out');
    throw e;
  } finally { clearTimeout(to); }
}

async function withRetry(model, body) {
  const first = String(model || DEFAULT_MODEL).replace(/^models\//, '');
  const order = [first, first, FALLBACK_MODEL].filter((m, i) => !(i === 2 && m === first));
  let lastErr;
  for (let i = 0; i < order.length; i++) {
    try { return await once(order[i], body); }
    catch (e) {
      lastErr = e;
      const temporary = /Gemini (429|500|502|503|504)\b|timed out|fetch failed|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(String(e && e.message || e));
      if (!temporary || i === order.length - 1) throw e; // permanent errors (bad key, bad model) are not retried
      await new Promise(r => setTimeout(r, Math.min(4000, 1500 * (2 ** i))));
    }
  }
  throw lastErr;
}

// Text generation. opts: { model, json, temperature, maxTokens }
async function generateText(system, contents, opts = {}) {
  const cfg = { temperature: opts.temperature == null ? 0.2 : opts.temperature, maxOutputTokens: opts.maxTokens || 1024 };
  if (opts.json) cfg.responseMimeType = 'application/json';
  const body = { contents, generationConfig: cfg };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const d = await withRetry(opts.model, body);
  const text = (((d.candidates || [])[0] || {}).content || {}).parts;
  const out = (text || []).map(p => p.text || '').join('').trim();
  if (!out) throw new Error('Gemini returned an empty reply');
  return out;
}

// Image generation with Gemini (used when Cloudflare is not configured or fails). Returns a data: URL.
async function generateImage(prompt, model, inputDataUrl) {
  const m = model || process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
  const parts0 = [{ text: prompt }];
  const im = inputDataUrl && String(inputDataUrl).match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (inputDataUrl && !im) throw new Error('Unsupported image format (use JPG, PNG or WebP)');
  if (im) parts0.push({ inlineData: { mimeType: im[1], data: im[2] } });
  const d = await withRetry(m, { contents: [{ role: 'user', parts: parts0 }], generationConfig: { responseModalities: ['IMAGE'] } });
  const parts = (((d.candidates || [])[0] || {}).content || {}).parts || [];
  for (const p of parts) {
    const inl = p.inlineData || p.inline_data;
    if (inl && inl.data) return 'data:' + (inl.mimeType || inl.mime_type || 'image/png') + ';base64,' + inl.data;
  }
  throw new Error('Gemini returned no image');
}

module.exports = { generateText, generateImage, DEFAULT_MODEL };
