// Times the QR clock-in flow of the old version and the new version against two
// temporary services, with test employees only. Usage:
//   ID_TOKEN=... node bench.mjs <old-url> <new-url> <work-dir> [--quick]
// --quick skips the 15-minute wait (for a dry run; old round C is dropped).
import fs from 'node:fs';
import path from 'node:path';
import http2 from 'node:http2';
import zlib from 'node:zlib';
import { median, percentile } from './lib.mjs';

const [oldBase, newBase, workDir, flag] = process.argv.slice(2);
if (!oldBase || !newBase || !workDir) throw new Error('usage: bench.mjs <old-url> <new-url> <work-dir> [--quick]');
const quick = flag === '--quick';
const fixtures = JSON.parse(fs.readFileSync(path.join(workDir, 'fixtures.json'), 'utf8'));
const idToken = process.env.ID_TOKEN ?? '';
const resultsPath = path.join(workDir, 'results.jsonl');
const statesPath = path.join(workDir, 'states.txt');
fs.writeFileSync(resultsPath, '');
fs.writeFileSync(statesPath, '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

// HTTP/2, one connection per host, like a phone browser. (HTTP/1.1 keep-alive to
// Cloud Run stalled on large bodies in Cloud Shell; undici fetch did the same.)
const sessions = new Map();
function sessionFor(origin) {
  let s = sessions.get(origin);
  if (!s || s.closed || s.destroyed) {
    s = http2.connect(origin);
    s.on('error', () => sessions.delete(origin));
    s.on('goaway', () => sessions.delete(origin));
    sessions.set(origin, s);
  }
  return s;
}
class Headers2 {
  constructor(raw) { this.raw = raw; }
  get(name) { const v = this.raw[name.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(', ') : String(v); }
}
function req(base, urlPath, { method = 'GET', headers = {}, body, cookie } = {}) {
  const h = { ':method': method, ':path': urlPath, 'user-agent': 'speedtest/1 (Mobile)', 'accept-encoding': 'br, gzip' };
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
  if (idToken) h.authorization = `Bearer ${idToken}`;
  if (cookie) h.cookie = cookie;
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  if (payload) { h['content-type'] = 'application/json'; h['content-length'] = payload.length; }
  const t = now();
  return new Promise((resolve, reject) => {
    const st = sessionFor(new URL(base).origin).request(h, { endStream: !payload });
    let resHeaders = {};
    const chunks = [];
    st.on('response', (rh) => { resHeaders = rh; });
    st.on('data', (c) => chunks.push(c));
    st.setTimeout(60000, () => st.close(http2.constants.NGHTTP2_CANCEL));
    st.on('error', reject);
    st.on('close', () => {
      if (!resHeaders[':status']) return reject(new Error(`no response ${method} ${urlPath}`));
      const wire = Buffer.concat(chunks);
      const ms = now() - t;
      const enc = resHeaders['content-encoding'];
      let buf = wire;
      try {
        if (enc === 'br') buf = zlib.brotliDecompressSync(wire);
        else if (enc === 'gzip') buf = zlib.gunzipSync(wire);
      } catch { buf = wire; }
      resolve({ status: Number(resHeaders[':status']), ms, bytes: wire.length, headers: new Headers2(resHeaders), text: () => buf.toString('utf8') });
    });
    if (payload) st.end(payload);
  });
}

// ---- asset discovery (like a browser's first visit) ----
function assetsFromHtml(html) {
  const out = new Set();
  for (const m of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) out.add(m[1]);
  return [...out];
}
// Web fonts are left out on both sides: a browser fetches only the few subsets a page uses.

async function firstVisit(base) {
  const html = await req(base, '/clock-in');
  const assets = assetsFromHtml(html.text());
  const cache = new Map();
  cache.set('/clock-in', { etag: html.headers.get('etag'), cc: html.headers.get('cache-control') });
  let bytes = html.bytes;
  const critical = [];
  for (const a of assets) {
    const r = await req(base, a);
    bytes += r.bytes;
    cache.set(a, { etag: r.headers.get('etag'), cc: r.headers.get('cache-control') ?? '' , enc: r.headers.get('content-encoding') ?? '' });
    if (/\.(js|css)$/.test(a)) critical.push(a);
  }
  return { cache, critical, firstVisitBytes: bytes, assetCount: cache.size - 1, htmlCacheControl: html.headers.get('cache-control'), sampleEncoding: [...cache.values()].map((c) => c.enc).filter(Boolean)[0] ?? 'none' };
}

/** Load the page the way a phone with a warm cache does: revalidate what is not immutable. */
async function loadPage(base, cache, cookie) {
  const t = now();
  const html = await req(base, '/clock-in', { cookie, headers: cache.get('/clock-in')?.etag ? { 'If-None-Match': cache.get('/clock-in').etag } : {} });
  const toCheck = [...cache.entries()].filter(([p, c]) => p !== '/clock-in' && !/immutable/.test(c.cc));
  const blocking = toCheck.filter(([p]) => /\.(js|css)$/.test(p));
  const background = toCheck.filter(([p]) => !/\.(js|css)$/.test(p));
  const bg = Promise.all(background.map(([p, c]) => req(base, p, { cookie, headers: c.etag ? { 'If-None-Match': c.etag } : {} })));
  const blk = await Promise.all(blocking.map(([p, c]) => req(base, p, { cookie, headers: c.etag ? { 'If-None-Match': c.etag } : {} })));
  const readyMs = now() - t;
  return { readyMs, htmlStatus: html.status, revalidated: toCheck.length, statuses: blk.map((r) => r.status), bg };
}

function backgroundCalls(base, cookie) {
  return Promise.allSettled([req(base, '/api/admin/session', { cookie }), req(base, '/api/settings', { cookie })]);
}

async function oldScan(f, cache) {
  const steps = {};
  const t0 = now();
  // pass 1: session expired -> page shows 使用 LINE 登入
  const p1 = await loadPage(oldBase, cache);
  const bg1 = backgroundCalls(oldBase);
  let t = now();
  const cfg1 = await req(oldBase, '/api/line/config');
  const tmp1 = await req(oldBase, '/api/line/temp-data');
  steps.pass1 = p1.readyMs + (now() - t);
  // tap 使用 LINE 登入 -> /api/line/login (server makes OAuth state, 302 to LINE)
  const login = await req(oldBase, '/api/line/login');
  steps.login = login.ms;
  const loc = login.headers.get('location') ?? '';
  const state = /[?&]state=([^&]+)/.exec(loc)?.[1];
  if (state) fs.appendFileSync(statesPath, decodeURIComponent(state) + '\n');
  // (LINE authorize page + /api/line/callback are not scriptable; added from real logs in the report)
  // pass 2: back on /clock-in with a LINE session
  const p2 = await loadPage(oldBase, cache, f.cookie);
  const bg2 = backgroundCalls(oldBase, f.cookie);
  t = now();
  const cfg2 = await req(oldBase, '/api/line/config', { cookie: f.cookie });
  const tmp2 = await req(oldBase, '/api/line/temp-data', { cookie: f.cookie });
  const bind = await req(oldBase, `/api/line/binding-status/${encodeURIComponent(f.lineUserId)}`, { cookie: f.cookie });
  steps.pass2 = p2.readyMs + (now() - t);
  // tap 確認打卡
  const ci = await req(oldBase, '/api/line/clock-in', { method: 'POST', cookie: f.cookie, body: { lineUserId: f.lineUserId, clientTimestamp: new Date().toISOString() } });
  steps.clockIn = ci.ms;
  const total = now() - t0;
  await Promise.allSettled([bg1, bg2, p1.bg, p2.bg]);
  let action = null;
  try { action = JSON.parse(ci.text()).action; } catch {}
  return {
    version: 'old', tag: f.tag, totalMs: total, steps, action,
    statuses: { cfg1: cfg1.status, tmp1: tmp1.status, login: login.status, cfg2: cfg2.status, tmp2: tmp2.status, bind: bind.status, clockIn: ci.status },
    revalidated: p1.revalidated
  };
}

async function newScan(f, cache) {
  const steps = {};
  const t0 = now();
  const p = await loadPage(newBase, cache, f.cookie);
  steps.page = p.readyMs;
  const bg = backgroundCalls(newBase, f.cookie);
  const ci = await req(newBase, '/api/line/clock-in', { method: 'POST', cookie: f.cookie, body: { clientTimestamp: new Date().toISOString() } });
  steps.clockIn = ci.ms;
  const total = now() - t0;
  await Promise.allSettled([bg, p.bg]);
  let data = {};
  try { data = JSON.parse(ci.text()); } catch {}
  return {
    version: 'new', tag: f.tag, totalMs: total, steps, action: data.action ?? null, duplicate: data.duplicate === true,
    serverTiming: ci.headers.get('server-timing'), statuses: { clockIn: ci.status, html: p.htmlStatus },
    revalidated: p.revalidated
  };
}

function record(r, round) {
  const row = { round, at: new Date().toISOString(), ...r };
  fs.appendFileSync(resultsPath, JSON.stringify(row) + '\n');
  console.log(`[${round}] ${r.version} ${r.tag} ${r.action ?? '?'} total=${r.totalMs.toFixed(0)}ms ${JSON.stringify(Object.fromEntries(Object.entries(r.steps).map(([k, v]) => [k, Math.round(v)])))} ${JSON.stringify(r.statuses)}${r.serverTiming ? ' st=' + r.serverTiming : ''}`);
}

async function rtt(base) {
  const xs = [];
  for (let i = 0; i < 10; i++) xs.push((await req(base, '/live')).ms);
  return median(xs);
}

// ---------------- run ----------------
console.log('warming up');
for (const base of [oldBase, newBase]) for (let i = 0; i < 3; i++) { await req(base, '/live'); await req(base, '/clock-in'); }
const rttOld = await rtt(oldBase);
const rttNew = await rtt(newBase);
console.log(`rtt median: old ${rttOld.toFixed(1)} ms, new ${rttNew.toFixed(1)} ms`);
const oldPage = await firstVisit(oldBase);
const newPage = await firstVisit(newBase);
console.log(`first visit: old ${oldPage.firstVisitBytes} B in ${oldPage.assetCount} files (enc ${oldPage.sampleEncoding}), new ${newPage.firstVisitBytes} B in ${newPage.assetCount} files (enc ${newPage.sampleEncoding})`);

const tA = Date.now();
const oldList = fixtures.old;
const newList = fixtures.new;
for (let i = 0; i < Math.max(oldList.length, newList.length); i++) {
  if (oldList[i]) record(await oldScan(oldList[i], oldPage.cache), 'A');
  if (newList[i]) record(await newScan(newList[i], newPage.cache), 'A');
}
const waitB = tA + 130_000 - Date.now();
if (waitB > 0) { console.log(`waiting ${Math.ceil(waitB / 1000)} s (new version ignores a repeat scan within 2 min)`); await sleep(waitB); }
for (const f of newList) record(await newScan(f, newPage.cache), 'B');
// repeat-scan guard check: one immediate re-scan, expected duplicate and no write
record(await newScan(newList[0], newPage.cache), 'B-dup');

if (!quick) {
  const waitC = tA + 15.5 * 60_000 - Date.now();
  if (waitC > 0) { console.log(`waiting ${Math.ceil(waitC / 1000)} s (old LINE endpoints allow 20 calls per 15 min per IP)`); await sleep(waitC); }
  for (const f of oldList) record(await oldScan(f, oldPage.cache), 'C');
}

// ---------------- summary ----------------
const rows = fs.readFileSync(resultsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.round !== 'B-dup');
const summary = { rttOld, rttNew, firstVisit: { old: oldPage.firstVisitBytes, new: newPage.firstVisitBytes, oldFiles: oldPage.assetCount, newFiles: newPage.assetCount, oldEnc: oldPage.sampleEncoding, newEnc: newPage.sampleEncoding } };
for (const v of ['old', 'new']) {
  const rs = rows.filter((r) => r.version === v);
  const ok = rs.filter((r) => r.statuses.clockIn === 200);
  const totals = ok.map((r) => r.totalMs);
  const stepNames = Object.keys(rs[0]?.steps ?? {});
  summary[v] = {
    runs: rs.length, ok: ok.length, median: median(totals), p90: percentile(totals, 90), min: Math.min(...totals), max: Math.max(...totals),
    steps: Object.fromEntries(stepNames.map((s) => [s, median(ok.map((r) => r.steps[s]))])),
    revalidated: rs[0]?.revalidated
  };
}
fs.writeFileSync(path.join(workDir, 'summary.json'), JSON.stringify(summary, null, 2));
console.log('SUMMARY ' + JSON.stringify(summary));
for (const x of sessions.values()) x.close();
