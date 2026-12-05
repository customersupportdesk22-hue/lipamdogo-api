'use strict';
// Product content generator: professional description, specs and a studio-style product image.
const { generateText, generateImage } = require('./gemini');

const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
const specLine = specs => {
  if (!specs) return '';
  if (typeof specs === 'string') return clip(specs, 600);
  return Object.entries(specs).filter(([, v]) => v).map(([k, v]) => k.replace(/_/g, ' ') + ': ' + clip(v, 80)).join('; ').slice(0, 800);
};
const stripFence = t => String(t || '').replace(/```json|```/g, '').trim();

// Returns { description, highlights[] }
async function describe({ name, brand, specs, price, deposit }) {
  const sys = `You write product copy for "Lipa Mdogo Mdogo", a Kenyan online shop where customers pay a small deposit and clear the balance in small installments.
Write in clear, professional, persuasive English for Kenyan buyers. No hype words like "amazing!!!", no emojis, no invented specs: use only the facts given or universally known facts about the named product. If a fact is unknown, leave it out.
Return ONLY JSON: {"description":"2 short paragraphs, 70-110 words total, no bullet points; end with one sentence about paying a small deposit and balance in installments","highlights":["4 to 5 short feature highlights, max 8 words each"]}`;
  const user = `Product: ${clip(name, 120)}\nBrand: ${clip(brand, 60) || 'unknown'}\nSpecs: ${specLine(specs) || 'not provided'}` + (price ? `\nPrice: KES ${price}` : '') + (deposit ? `\nDeposit: KES ${deposit}` : '');
  const out = await generateText(sys, [{ role: 'user', parts: [{ text: user }] }], { json: true, temperature: 0.6, maxTokens: 900 });
  const j = JSON.parse(stripFence(out));
  const description = clip(j.description, 1200).trim();
  if (!description) throw new Error('Empty description');
  return { description, highlights: (Array.isArray(j.highlights) ? j.highlights : []).map(h => clip(h, 80)).filter(Boolean).slice(0, 6) };
}

async function lookupSpecs(name) {
  const sys = 'You are a product data assistant. Return ONLY a JSON object, no markdown. Use an empty string for anything you are not sure about. Do not guess.';
  const user = `Specs for the product "${clip(name, 120)}" as JSON: {"brand":"","screen":"","camera":"","front_camera":"","ram":"","storage":"","battery":"","chipset":"","os":"","network":"","months":6,"price_ksh":0}`;
  const out = await generateText(sys, [{ role: 'user', parts: [{ text: user }] }], { json: true, temperature: 0, maxTokens: 500 });
  const j = JSON.parse(stripFence(out));
  return j && typeof j === 'object' ? j : null;
}

// Builds a professional e-commerce photo prompt from the product, so no one has to type one.
function imagePrompt({ name, brand, specs, extra }) {
  const what = [brand, name].filter(Boolean).join(' ').trim() || 'product';
  const color = specs && typeof specs === 'object' && specs.color ? ', ' + clip(specs.color, 40) + ' colour' : '';
  return `Professional e-commerce product photograph of a ${clip(what, 120)}${color}. Single product centred, front three-quarter view, clean pure white seamless studio background, soft diffused studio lighting with a gentle natural shadow beneath, sharp focus, high resolution, realistic materials and reflections, no people, no hands, no text, no watermark, no logo overlays, no extra props.` + (extra ? ' ' + clip(extra, 200) : '');
}

// Cloudflare Workers AI first (fast, cheap); Gemini image as backup. Returns { image: dataUrl, source }
async function image(prompt) {
  const errors = [];
  if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN) {
    try {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`, {
        method: 'POST', headers: { Authorization: 'Bearer ' + process.env.CLOUDFLARE_API_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: clip(prompt, 2000), steps: 6 }), signal: AbortSignal.timeout(60000)
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.success && d.result && d.result.image) return { image: 'data:image/jpeg;base64,' + d.result.image, source: 'cloudflare' };
      errors.push('Cloudflare: ' + ((d.errors && d.errors[0] && d.errors[0].message) || 'failed'));
    } catch (e) { errors.push('Cloudflare: ' + e.message); }
  }
  if (process.env.GEMINI_API_KEY) {
    try { return { image: await generateImage(prompt), source: 'gemini' }; }
    catch (e) { errors.push(e.message); }
  }
  throw new Error(errors.length ? errors.join(' | ') : 'No image service configured (set CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN or GEMINI_API_KEY)');
}

// Replaces a messy background with plain white. The product itself must stay exactly as photographed.
async function cleanBackground(dataUrl) {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set');
  const prompt = 'Edit this product photo for an online shop. Keep the product EXACTLY as it is: same shape, colour, logos, text, screen content, buttons and camera layout. Do not redraw, restyle, add or remove any part of the product. Remove everything behind and around it (hands, table, floor, wall, clutter, reflections of the room) and place the product on a clean pure white seamless studio background with a soft natural shadow underneath. Keep the product centred, filling about 80% of the frame. No text, no watermark.';
  return generateImage(prompt, undefined, dataUrl);
}

module.exports = { describe, lookupSpecs, imagePrompt, image, cleanBackground };
