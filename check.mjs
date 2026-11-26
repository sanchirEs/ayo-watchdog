// AYO outside-in watchdog. Runs from GitHub Actions (outside Railway), so it
// still works when Railway, the API, DNS or the hosting account is down.
// No dependencies. Node 20+.
//
// Env:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID  where alerts go (without them: print only)
//   STATE_FILE                            remembers the last result between runs
//   REMIND_MINUTES                        repeat a "still down" alert this often (default 60)
import tls from 'node:tls';
import net from 'node:net';
import fs from 'node:fs';

const API = 'https://electro-back-production.up.railway.app';
const CERT_WARN_DAYS = 14;    // Let's Encrypt renews at 30 days left; under 14 means renewal is broken
const DOMAIN_WARN_DAYS = 45;
const SLOW_MS = 8000;
const KNOWN_EXPIRY = { 'ayo.mn': '2027-10-25', 'ayocosmetics.mn': '2027-06-15' }; // checked by whois 2026-11-26

const problems = [];   // things that are broken now
const warnings = [];   // things that will break if nobody acts
const notes = [];

async function get(url, { timeout = 20000, redirect = 'manual' } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const started = Date.now();
    try {
      const res = await fetch(url, { redirect, signal: AbortSignal.timeout(timeout), headers: { 'user-agent': 'ayo-watchdog' } });
      const body = await res.text();
      return { status: res.status, body, ms: Date.now() - started, location: res.headers.get('location') };
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, attempt * 2000)); // a blip is not an outage
    }
  }
  return { status: 0, body: '', ms: 0, error: lastErr?.cause?.code || lastErr?.name || String(lastErr) };
}

async function page(name, url, { expectStatus = 200, mustContain, redirectTo } = {}) {
  const r = await get(url);
  if (r.status !== expectStatus) return problems.push(`${name}: HTTP ${r.status || r.error} (expected ${expectStatus}) ${url}`);
  if (mustContain && !r.body.includes(mustContain)) return problems.push(`${name}: page loaded but "${mustContain}" is missing — ${url}`);
  if (redirectTo && !(r.location || '').startsWith(redirectTo)) return problems.push(`${name}: redirects to ${r.location}, expected ${redirectTo}`);
  if (r.ms > SLOW_MS) warnings.push(`${name}: slow, ${r.ms} ms`);
  notes.push(`${name} ok ${r.ms}ms`);
  return r;
}

async function api() {
  const h = await get(`${API}/health`);
  let health = {};
  try { health = JSON.parse(h.body); } catch { /* not json */ }
  if (h.status !== 200) problems.push(`API /health: HTTP ${h.status || h.error}${health.db ? `, database ${health.db}` : ''}`);
  else {
    if (health.redis !== 'ok') warnings.push(`Redis is ${health.redis} (site runs without cache, slower)`);
    if (health.uptime_s < 300) notes.push(`API restarted ${health.uptime_s}s ago (commit ${health.commit})`);
    notes.push(`api ok commit ${health.commit}`);
  }

  // The catalogue must actually return products — an empty shop is "up" but sells nothing.
  const p = await get(`${API}/api/v1/products?limit=1`);
  let product;
  try { product = JSON.parse(p.body)?.data?.products?.[0]; } catch { /* not json */ }
  if (p.status !== 200 || !product) problems.push(`Product API: HTTP ${p.status || p.error}, ${product ? 'has' : 'NO'} products`);
  return product;
}

function certDaysLeft(host) {
  return new Promise(resolve => {
    const s = tls.connect({ host, port: 443, servername: host, timeout: 15000 }, () => {
      const c = s.getPeerCertificate();
      const ok = s.authorized;
      s.end();
      resolve({ days: Math.floor((new Date(c.valid_to) - Date.now()) / 864e5), ok, err: s.authorizationError });
    });
    s.on('error', e => resolve({ error: e.code || e.message }));
    s.on('timeout', () => { s.destroy(); resolve({ error: 'timeout' }); });
  });
}

function domainDaysLeft(domain) {
  return new Promise(resolve => {
    let out = '';
    const s = net.connect({ host: 'whois.nic.mn', port: 43, timeout: 15000 }, () => s.write(`${domain}\r\n`));
    s.on('data', d => (out += d));
    s.on('end', () => {
      const m = out.match(/Registry Expiry Date:\s*(\S+)/i);
      resolve(m ? { days: Math.floor((new Date(m[1]) - Date.now()) / 864e5), date: m[1].slice(0, 10) } : { error: 'no expiry in whois answer' });
    });
    s.on('error', e => resolve({ error: e.code || e.message }));
    s.on('timeout', () => { s.destroy(); resolve({ error: 'timeout' }); });
  });
}

async function telegram(text) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = process.env;
  if (!token || !chat) return console.log('[no telegram configured] would send:\n' + text);
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) { console.error('Telegram send failed', res.status); process.exitCode = 2; }
}

// Proves the alert channel end to end: Actions → Run workflow → tick "test".
if (process.env.TEST_ALERT === 'true') {
  await telegram('✅ AYO watchdog test message. If you can read this, outage alerts will reach you.');
  process.exit(process.exitCode || 0);
}

// ---- run ---------------------------------------------------------------
await Promise.all([
  page('Storefront ayo.mn', 'https://ayo.mn/', { mustContain: 'AYO' }),
  page('Old domain redirect', 'https://ayocosmetics.mn/', { expectStatus: 301, redirectTo: 'https://ayo.mn' }),
  page('Till (pos)', 'https://pos.ayocosmetics.mn/'),
  page('Dashboard', 'https://dashboard.ayocosmetics.mn/login'),
  page('Owner app', 'https://admin.ayo.mn/login'),
  api().then(async product => {
    if (!product) return;
    await page('Product page', `https://ayo.mn/product1_simple/${product.id}`, { expectStatus: 200 }).catch(() => {});
  }),
  ...['ayo.mn', 'www.ayo.mn', 'ayocosmetics.mn', 'pos.ayocosmetics.mn', 'dashboard.ayocosmetics.mn', 'admin.ayo.mn', 'img.ayo.mn'].map(async h => {
    const c = await certDaysLeft(h);
    if (c.error) return problems.push(`Certificate ${h}: cannot connect (${c.error})`);
    if (!c.ok) return problems.push(`Certificate ${h}: not trusted (${c.err})`);
    if (c.days < CERT_WARN_DAYS) warnings.push(`Certificate ${h} ends in ${c.days} days — auto-renew is not working`);
  }),
  ...['ayo.mn', 'ayocosmetics.mn'].map(async d => {
    const w = await domainDaysLeft(d);
    if (w.error) {
      // The .mn registry does not answer GitHub's servers, so fall back to the
      // last known date. UPDATE KNOWN_EXPIRY AFTER EACH RENEWAL.
      const date = KNOWN_EXPIRY[d];
      const days = Math.floor((new Date(date) - Date.now()) / 864e5);
      if (days < DOMAIN_WARN_DAYS) warnings.push(`Domain ${d} expires ${date} (${days} days, from the date saved in the watchdog) — renew at Datacom, then update KNOWN_EXPIRY in check.mjs`);
      return notes.push(`${d} expires ${date} (saved date; whois ${w.error})`);
    }
    if (w.days < DOMAIN_WARN_DAYS) warnings.push(`Domain ${d} expires ${w.date} (${w.days} days) — renew at Datacom`);
    else notes.push(`${d} expires ${w.date}`);
  }),
]);

console.log(notes.join('\n'));
const status = problems.length ? 'down' : 'up';
const stateFile = process.env.STATE_FILE;
let prev = { status: 'up', since: Date.now(), lastAlert: 0, lastWarn: 0, key: '' };
try { prev = { ...prev, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch { /* first run */ }

const now = Date.now();
const remindMs = Number(process.env.REMIND_MINUTES || 60) * 60000;
const key = problems.join('|');
const next = { ...prev, status, key };

if (status === 'down') {
  const changed = prev.status !== 'down' || prev.key !== key;
  if (prev.status !== 'down') next.since = now;
  if (changed || now - prev.lastAlert > remindMs) {
    const mins = Math.round((now - next.since) / 60000);
    await telegram(`🔴 AYO ${changed ? 'ПРОБЛЕМ' : `still down (${mins} min)`}\n\n${problems.map(p => '• ' + p).join('\n')}${warnings.length ? '\n\n' + warnings.map(w => '⚠️ ' + w).join('\n') : ''}`);
    next.lastAlert = now;
  }
} else {
  if (prev.status === 'down') {
    await telegram(`🟢 AYO is back. Was down ${Math.round((now - prev.since) / 60000)} min.`);
    next.since = now;
  }
  // Warnings: once a day is enough.
  if (warnings.length && now - prev.lastWarn > 24 * 3600e3) {
    await telegram(`⚠️ AYO — act before this becomes an outage\n\n${warnings.map(w => '• ' + w).join('\n')}`);
    next.lastWarn = now;
  }
}
if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(next));

console.log(`\nstatus=${status}`);
for (const p of problems) console.log('PROBLEM ' + p);
for (const w of warnings) console.log('WARNING ' + w);
if (status === 'down') process.exitCode = 1;
