/* Splitzo receipt reader: a Cloudflare Worker.

   The Splitzo website sends a photo of a receipt here. This Worker adds the secret Claude API key,
   asks Claude to read the receipt, and sends the items back. The key never reaches the browser.

   SETUP (Cloudflare dashboard)
     1. Paste this whole file as the Worker's code and press Deploy.
     2. Settings > Variables and Secrets > Add > type "Secret", name ANTHROPIC_API_KEY, value = the key.
     3. To keep the reader private, add a second Secret named ACCESS_CODE with a pass code you make up.
        Then only a phone that has been given that code can use the reader. Without ACCESS_CODE, anyone
        who uses the website can.
     4. For the owner's admin page (the on/off switch and the counters):
        a. Add a Secret named ADMIN_CODE with a code only the owner knows.
        b. Make a KV namespace (Storage & Databases > KV > Create) and bind it to this Worker under
           Settings > Bindings > Add > KV namespace, with the variable name STATE.

   OPTIONAL plain-text variables (same place, type "Text")
     ALLOWED_ORIGINS   websites allowed to use the reader, separated by commas
     MODEL             claude-sonnet-5-5 (default) or claude-haiku-5-5 (cheaper, a little less careful)
     EFFORT            low (default), medium or high: how hard Claude thinks before answering
     PRICE_IN, PRICE_OUT   US$ per million input / output tokens, for the cost in the alerts (default 2 and 10)

   PHONE ALERTS (optional)
     Install the free "ntfy" app, subscribe to a topic name only you know, and add that name here as a
     Secret named NTFY_TOPIC. You then get an alert for every scan (with its cost and today's total) and
     one if the scanner stops because the Claude credit ran out.

   WHAT IT ANSWERS
     POST /        body = the photo as base64 JPEG text   ->  {"data": {items, charges, total, currency, venue}}
                   (with ACCESS_CODE set: the code on the first line, the photo on the second)
     POST /code    body = a pass code   ->  {"ok": true} when it is the right one. Costs nothing.
     POST /admin   first line = the ADMIN_CODE; second line = "status", "ai" or "phone" (which reader
                   everyone gets). Answers with the switch position and the counters. Costs nothing.
     GET  /        is the reader up, and is the key set?
     GET  /check   a free test: asks Claude to count tokens, which proves the key and the request are accepted
*/

const DEFAULT_ORIGINS = ['https://lorenzomd123.github.io'];
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const API_VERSION = '2026-10-21';
const MAX_BASE64 = 6000000;                                   // about 4.4 MB of photo; the website sends far less
const PER_ADDRESS = { count: 8, windowMs: 10 * 60 * 1000 };   // soft limit: 8 scans in 10 minutes from one network address
const EVERYONE = { count: 150, windowMs: 60 * 60 * 1000 };    // soft limit: 150 scans an hour in total
const CHECKS = { count: 30, windowMs: 60 * 60 * 1000 };
const WRONG_CODES = { count: 6, windowMs: 15 * 60 * 1000 };   // six wrong pass codes from one network address, then a 15 minute wait
const WRONG_CODES_ALL = { count: 60, windowMs: 60 * 60 * 1000 };
const WARNINGS = { count: 1, windowMs: 60 * 60 * 1000 };       // at most one "scanner stopped" alert an hour
const DEFAULT_PRICE_IN = 2, DEFAULT_PRICE_OUT = 10;           // US$ per million tokens, Claude Sonnet 5.5

const PROMPT = [
  'You are reading a photo of a restaurant, cafe or shop receipt so that a group can split the bill.',
  'Reply with only one JSON object and no other text, in exactly this shape:',
  '{"items":[{"name":"Margherita pizza","qty":1,"total":25.00}],"charges":[{"label":"Service charge","amount":2.50}],"total":27.50,"currency":"AUD","venue":"Name of the business"}',
  'Rules:',
  '- items: every purchased line, in the order printed. "total" is the line total as printed (quantity times unit price), as a plain number with a decimal point, no currency symbol and no thousands separators. "qty" is the quantity printed for the line, or 1.',
  '- A modifier or note with no price of its own is not an item. A modifier with its own price is its own item.',
  '- charges: every amount that is printed separately and added on top of, or taken off, the items: tax (GST, VAT, PB1, sales tax), service charge, surcharge, tip, delivery fee, rounding, discount. A discount or a negative rounding is a negative number.',
  '- Leave out a tax line that only shows the tax already included in the prices, such as "Total includes GST" on an Australian receipt.',
  '- Never list a subtotal, a total, cash tendered, change or a card payment as an item or a charge.',
  '- total: the final amount payable as printed, or null if you cannot read it.',
  '- currency: the ISO code when the receipt makes it clear, otherwise null. venue: the business name printed at the top, or null.',
  '- Copy what is printed. Never guess or invent a line or an amount. If a number cannot be read, leave that line out.',
  'If the image is not a receipt or bill, reply {"items":[],"charges":[],"total":null,"currency":null,"venue":null}.'
].join('\n');

const SCHEMA = {
  type: 'object',
  properties: {
    items: { type: 'array', items: { type: 'object',
      properties: { name: { type: 'string' }, qty: { type: 'integer' }, total: { type: 'number' } },
      required: ['name', 'qty', 'total'], additionalProperties: false } },
    charges: { type: 'array', items: { type: 'object',
      properties: { label: { type: 'string' }, amount: { type: 'number' } },
      required: ['label', 'amount'], additionalProperties: false } },
    total: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    currency: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    venue: { anyOf: [{ type: 'string' }, { type: 'null' }] }
  },
  required: ['items', 'charges', 'total', 'currency', 'venue'],
  additionalProperties: false
};

// A 32 x 32 white square, used only by the free /check test.
const TINY_JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAgACADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ALMAAAAAAAH/2Q==';

const settingList = text => String(text || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
const originsOf = env => { const mine = settingList(env.ALLOWED_ORIGINS); return mine.length ? mine : DEFAULT_ORIGINS; };
const modelOf = env => /^claude-[a-z0-9.-]{3,60}$/.test(String(env.MODEL || '').trim()) ? String(env.MODEL).trim() : DEFAULT_MODEL;
const effortOf = env => ['low', 'medium', 'high'].includes(String(env.EFFORT || '').trim()) ? String(env.EFFORT).trim() : 'low';
const apiOf = env => String(env.ANTHROPIC_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
const headersOf = env => ({ 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': API_VERSION, 'content-type': 'application/json' });

/* Which reader everyone gets: 'ai' (receipts go through this Worker to Claude) or 'phone' (the website
   reads them on the phone itself). The owner flips this from the admin page; it is remembered in the
   KV namespace bound as STATE. With no STATE binding the scanner is simply on. */
async function scannerState(env) {
  if (!env.STATE) return 'ai';
  try { return (await env.STATE.get('scanner')) === 'phone' ? 'phone' : 'ai'; } catch (e) { return 'ai'; }
}
async function readStats(env) {
  if (!env.STATE) return null;
  try { return JSON.parse(await env.STATE.get('stats') || '{}') || {}; } catch (e) { return null; }
}
/* What one scan cost, in US dollars (the currency the Claude credit is billed in). */
const priceOf = (text, fallback) => { const n = Number(String(text || '').trim()); return isFinite(n) && n > 0 ? n : fallback; };
const costOf = (env, usage) => ((usage && usage.input_tokens) || 0) / 1e6 * priceOf(env.PRICE_IN, DEFAULT_PRICE_IN)
  + ((usage && usage.output_tokens) || 0) / 1e6 * priceOf(env.PRICE_OUT, DEFAULT_PRICE_OUT);
const usd = n => 'US$' + (n < 0.1 ? n.toFixed(3) : n.toFixed(2));
const melbourneDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' });

/* Sends a notification to the owner's phone through ntfy.sh (free app, no account). The topic name is
   a secret, NTFY_TOPIC: anyone who knows it can read the alerts, so make it long and random. Best effort only. */
function notify(env, title, message, tags) {
  const topic = String(env.NTFY_TOPIC || '').trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(topic)) return Promise.resolve();
  return fetch('https://ntfy.sh/' + topic, { method: 'POST', body: message,
    headers: { 'Title': title, 'Tags': tags || 'receipt', 'Priority': 'default' }, signal: AbortSignal.timeout(10000) })
    .catch(() => { /* an alert that cannot be sent must never break a scan */ });
}

/* Counts each successful scan, its tokens and its cost (all time and today), then tells the owner. Best effort only. */
function countScan(env, ctx, usage, venue) {
  if (!ctx || typeof ctx.waitUntil !== 'function') return;
  ctx.waitUntil((async () => {
    const cost = costOf(env, usage);
    let s = null;
    try {
      if (env.STATE) {
        s = (await readStats(env)) || {};
        const day = melbourneDay();
        if (s.day !== day) { s.day = day; s.today_scans = 0; s.today_cost = 0; }
        s.scans = (s.scans || 0) + 1;
        s.today_scans = (s.today_scans || 0) + 1;
        s.input_tokens = (s.input_tokens || 0) + ((usage && usage.input_tokens) || 0);
        s.output_tokens = (s.output_tokens || 0) + ((usage && usage.output_tokens) || 0);
        s.cost = (s.cost || 0) + cost;
        s.today_cost = (s.today_cost || 0) + cost;
        s.last = new Date().toISOString();
        await env.STATE.put('stats', JSON.stringify(s));
      }
    } catch (e) { s = null; /* counting is a convenience */ }
    const lines = ['This scan cost about ' + usd(cost) + (venue ? ' (' + venue + ')' : '') + '.'];
    if (s) lines.push('Today: ' + s.today_scans + ' scan' + (s.today_scans === 1 ? '' : 's') + ', ' + usd(s.today_cost) + '.',
      'All time: ' + s.scans + ' scan' + (s.scans === 1 ? '' : 's') + ', ' + usd(s.cost) + '.');
    await notify(env, 'Someone scanned a receipt on Splitzo', lines.join('\n'), 'receipt');
  })());
}

/* Tells the owner when the scanner stops because the credit ran out or the spend limit was reached.
   At most once an hour, so a busy evening does not send dozens of the same alert. */
function warnOwner(env, ctx, detail) {
  if (!ctx || typeof ctx.waitUntil !== 'function' || !allow('warned', WARNINGS, Date.now())) return;
  ctx.waitUntil(notify(env, 'Splitzo scanner stopped', 'Scans are failing: the Claude credit has run out or the spend limit was reached.\n' + String(detail || '').slice(0, 200), 'warning'));
}

/* The pass code, if the owner set one. Capital letters and spaces around it do not matter, so it is easy to type on a phone. */
const plainCode = text => String(text || '').trim().toLowerCase();
const codeOf = env => plainCode(env.ACCESS_CODE);
function sameCode(given, wanted) {          // compares every character, so the time taken says nothing about how close a guess was
  let different = given.length ^ wanted.length;
  for (let i = 0; i < Math.max(given.length, wanted.length, 64); i++) different |= (given.charCodeAt(i) || 0) ^ (wanted.charCodeAt(i) || 0);
  return different === 0;
}

/* Soft limits. They live in this copy of the Worker's memory, so they slow down a burst from one place
   but are not a hard guarantee. The hard guarantee is the prepaid credit on the Claude account. */
const recent = new Map();
function allow(key, limit, now) {
  const times = (recent.get(key) || []).filter(t => now - t < limit.windowMs);
  if (times.length >= limit.count) { recent.set(key, times); return false; }
  times.push(now); recent.set(key, times);
  if (recent.size > 5000) recent.clear();
  return true;
}
const used = (key, limit, now) => (recent.get(key) || []).filter(t => now - t < limit.windowMs).length >= limit.count;

/* Turns an error from Claude into [status, short code for the website, detail for the owner]. */
function explain(status, body) {
  const err = (body && body.error) || {};
  const type = String(err.type || ''), message = String(err.message || '');
  const code = String((err.details && err.details.error_code) || '');
  const detail = (status + ' ' + type + (code ? ' (' + code + ')' : '') + ': ' + message).slice(0, 300);
  if (status === 401 || status === 403 || status === 404) return [503, 'unavailable', detail];              // key wrong or expired, or model name wrong
  if (status === 402 || type === 'billing_error' || code === 'enforced_spend_limit_reached' || /credit balance|spend limit|billing/i.test(message)) return [503, 'unavailable', detail];
  if (status === 413) return [413, 'too_large', detail];
  if (status === 429 || status === 529 || status >= 500) return [503, 'busy', detail];
  return [502, 'upstream_error', detail];
}

function askClaude(env, base64, withFormat) {
  const config = withFormat ? { effort: effortOf(env), format: { type: 'json_schema', schema: SCHEMA } } : { effort: effortOf(env) };
  // The photo is joined in as text so this Worker never has to unpack it: that keeps it inside the free plan's processing limit.
  const head = '{"model":' + JSON.stringify(modelOf(env)) + ',"max_tokens":6000,"output_config":' + JSON.stringify(config) +
    ',"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"';
  const tail = '"}},{"type":"text","text":' + JSON.stringify(PROMPT) + '}]}]}';
  return fetch(apiOf(env) + '/v1/messages', { method: 'POST', headers: headersOf(env), body: head + base64 + tail, signal: AbortSignal.timeout(75000) });
}

function readJson(text) {
  let s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(s); } catch (e) { /* look for the object inside any extra words */ }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}

/* Keeps only the expected fields, in sensible sizes, whatever came back. */
function tidy(data) {
  const text = (x, n) => typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, n) : '';
  const number = x => typeof x === 'number' && isFinite(x) && Math.abs(x) <= 9999999 ? x : null;
  const items = [], charges = [];
  (Array.isArray(data.items) ? data.items : []).slice(0, 150).forEach(x => {
    if (!x || typeof x !== 'object') return;
    const total = number(x.total); if (total === null || total < 0) return;
    const qty = Number.isInteger(x.qty) && x.qty > 0 && x.qty < 1000 ? x.qty : 1;
    items.push({ name: text(x.name, 80) || 'Item', qty: qty, total: total });
  });
  (Array.isArray(data.charges) ? data.charges : []).slice(0, 20).forEach(x => {
    if (!x || typeof x !== 'object') return;
    const amount = number(x.amount); if (amount === null || amount === 0) return;
    charges.push({ label: text(x.label, 60) || 'Charge', amount: amount });
  });
  const total = number(data.total), currency = text(data.currency, 12).toUpperCase();
  return { items: items, charges: charges, total: total !== null && total >= 0 ? total : null,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : null, venue: text(data.venue, 80) || null };
}

async function readReceipt(env, base64) {
  let response = await askClaude(env, base64, true);
  let body = await response.json().catch(() => null);
  if (response.status === 400 && body && body.error && /schema|output_config|format|grammar/i.test(String(body.error.message || ''))) {
    // The fixed answer shape was not accepted: ask again in plain words and read the JSON out of the reply.
    response = await askClaude(env, base64, false);
    body = await response.json().catch(() => null);
  }
  if (!response.ok) return explain(response.status, body);
  if (!body || !Array.isArray(body.content)) return [502, 'upstream_error', 'no content in the reply'];
  if (body.stop_reason === 'refusal') return [422, 'refused', 'Claude declined to read this image'];
  if (body.stop_reason === 'max_tokens') return [502, 'too_long', 'the receipt was too long to read in one go'];
  const data = readJson(body.content.filter(b => b && b.type === 'text').map(b => b.text).join(''));
  if (!data || typeof data !== 'object') return [502, 'invalid_json', 'the reply was not the expected JSON'];
  const usage = body.usage || {};
  return [200, { data: tidy(data), usage: { input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0 } }];
}

/* A free test of the whole set-up: counting tokens costs nothing but only works with a good key,
   a real model name and a request Claude accepts. */
async function selfCheck(env) {
  const out = { reader: 'splitzo', key: env.ANTHROPIC_API_KEY ? 'set' : 'missing', access_code: codeOf(env) ? 'set' : 'not set (anyone who uses the website can scan)',
    admin_code: plainCode(env.ADMIN_CODE) ? 'set' : 'not set', storage: env.STATE ? 'set' : 'not set (no on/off switch or counters)',
    scanner: await scannerState(env), model: modelOf(env), effort: effortOf(env), allowed_origins: originsOf(env) };
  if (!env.ANTHROPIC_API_KEY) return out;
  const count = body => fetch(apiOf(env) + '/v1/messages/count_tokens', { method: 'POST', headers: headersOf(env), body: JSON.stringify(body), signal: AbortSignal.timeout(20000) })
    .then(async r => { const j = await r.json().catch(() => null); return r.ok ? 'ok (' + (j && j.input_tokens) + ' tokens)' : explain(r.status, j)[2]; })
    .catch(e => 'no answer from Claude: ' + String(e && e.message || e).slice(0, 120));
  out.key_and_model = await count({ model: modelOf(env), messages: [{ role: 'user', content: 'Hello' }] });
  out.receipt_request = await count({ model: modelOf(env), output_config: { effort: effortOf(env), format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: TINY_JPEG } }, { type: 'text', text: PROMPT }] }] });
  return out;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowed = originsOf(env);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
      'Cache-Control': 'no-store'
    };
    const reply = (status, body) => new Response(JSON.stringify(body), { status: status, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors) });
    const address = request.headers.get('CF-Connecting-IP') || 'unknown';
    const now = Date.now();

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method === 'GET') {
      if (url.pathname === '/check') {
        if (!allow('check', CHECKS, now)) return reply(429, { error: 'too_many' });
        return reply(200, await selfCheck(env));
      }
      return reply(200, { reader: 'splitzo', ok: true, key: env.ANTHROPIC_API_KEY ? 'set' : 'missing', access_code: codeOf(env) ? 'set' : 'not set', scanner: await scannerState(env), model: modelOf(env) });
    }
    if (request.method !== 'POST') return reply(405, { error: 'method' });
    if (!allowed.includes(origin)) return reply(403, { error: 'origin', detail: 'this website is not on the reader\'s list' });
    if (Number(request.headers.get('Content-Length') || 0) > MAX_BASE64 + 200) return reply(413, { error: 'too_large' });

    // The owner's admin line: flips the scanner between 'ai' and 'phone', and reports the counters.
    if (url.pathname === '/admin') {
      const bossCode = plainCode(env.ADMIN_CODE);
      if (!bossCode) return reply(409, { error: 'no_code', detail: 'the secret ADMIN_CODE is not set on the reader' });
      if (used('awrong:' + address, WRONG_CODES, now) || used('awrong:all', WRONG_CODES_ALL, now)) return reply(429, { error: 'too_many' });
      const body = (await request.text()).slice(0, 400), nl = body.indexOf('\n');
      const givenCode = plainCode(nl >= 0 ? body.slice(0, nl) : body), command = (nl >= 0 ? body.slice(nl + 1) : '').trim().toLowerCase() || 'status';
      if (!sameCode(givenCode, bossCode)) { allow('awrong:' + address, WRONG_CODES, now); allow('awrong:all', WRONG_CODES_ALL, now); return reply(401, { error: 'code' }); }
      if (command === 'ai' || command === 'phone') {
        if (!env.STATE) return reply(409, { error: 'no_storage', detail: 'bind a KV namespace named STATE to this Worker to get the on/off switch' });
        try { await env.STATE.put('scanner', command); } catch (e) { return reply(503, { error: 'unavailable', detail: 'the switch could not be saved: ' + String(e && e.message || e).slice(0, 120) }); }
      } else if (command !== 'status') return reply(400, { error: 'command', detail: 'the command must be status, ai or phone' });
      return reply(200, { ok: true, scanner: await scannerState(env), stats: await readStats(env), storage: env.STATE ? 'set' : 'missing',
        key: env.ANTHROPIC_API_KEY ? 'set' : 'missing', access_code: codeOf(env) ? 'set' : 'not set', model: modelOf(env) });
    }

    // The pass code. A wrong one is counted, and after a few the address has to wait: nobody can sit and guess.
    const wanted = codeOf(env);
    const codeIsRight = given => {
      if (!wanted) return true;
      if (used('wrong:' + address, WRONG_CODES, now) || used('wrong:all', WRONG_CODES_ALL, now)) return null;
      if (sameCode(plainCode(given), wanted)) return true;
      allow('wrong:' + address, WRONG_CODES, now); allow('wrong:all', WRONG_CODES_ALL, now);
      return false;
    };
    if (url.pathname === '/code') {                      // "is this the right pass code?" Asked when a phone is given the code. Costs nothing.
      if (!wanted) return reply(409, { error: 'no_code', detail: 'the secret ACCESS_CODE is not set on the reader' });
      const right = codeIsRight((await request.text()).slice(0, 200));
      return right ? reply(200, { ok: true }) : reply(right === null ? 429 : 401, { error: right === null ? 'too_many' : 'code' });
    }

    if (!env.ANTHROPIC_API_KEY) return reply(503, { error: 'unavailable', detail: 'the secret ANTHROPIC_API_KEY is not set' });
    if ((await scannerState(env)) === 'phone') return reply(503, { error: 'disabled', detail: 'the owner has switched the AI scanner off' });
    let base64 = (await request.text()).trim();
    const lineEnd = base64.slice(0, 201).indexOf('\n');     // a first line, when there is one, is the pass code
    const given = lineEnd >= 0 ? base64.slice(0, lineEnd) : '';
    if (lineEnd >= 0) base64 = base64.slice(lineEnd + 1).trim();
    const right = codeIsRight(given);
    if (!right) return reply(right === null ? 429 : 401, { error: right === null ? 'too_many' : 'code' });
    if (!allow('all', EVERYONE, now) || !allow('a:' + address, PER_ADDRESS, now)) return reply(429, { error: 'too_many' });
    if (base64.length > MAX_BASE64) return reply(413, { error: 'too_large' });
    if (base64.length < 200 || !base64.startsWith('/9j/') || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return reply(400, { error: 'image_rejected' });

    try {
      const result = await readReceipt(env, base64);
      if (result[0] === 200) { countScan(env, ctx, result[1].usage, result[1].data && result[1].data.venue); return reply(200, result[1]); }
      if (result[1] === 'unavailable' && /billing|spend|credit/i.test(String(result[2]))) warnOwner(env, ctx, result[2]);
      return reply(result[0], { error: result[1], detail: result[2] });
    } catch (e) {
      const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
      return reply(504, { error: timedOut ? 'timeout' : 'upstream_error', detail: String(e && e.message || e).slice(0, 200) });
    }
  }
};
