// Times the QR clock-in flow of the old version and the new version against two
// temporary services, with test employees only. Usage:
//   ID_TOKEN=... node bench.mjs <old-url> <new-url> <work-dir> [--quick]
// --quick skips the 15-minute wait (for a dry run; old round C is dropped).
// --port: both URLs run the new version; the first uses the DB pooler's port 6543
// (transaction mode), the second port 5432 (session mode). New flow on both.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import zlib from 'node:zlib';
import { median, percentile } from './lib.mjs';

const [oldBase, newBase, workDir, flag] = process.argv.slice(2);
if (!oldBase || !newBase || !workDir) throw new Error('usage: bench.mjs <old-url> <new-url> <work-dir> [--quick]');
const quick = flag === '--quick';
const portMode = flag === '--port';
const fixtures = JSON.parse(fs.readFileSync(path.join(workDir, 'fixtures.json'), 'utf8'));
const idToken = process.env.ID_TOKEN ?? '';
const resultsPath = path.join(workDir, 'results.jsonl');
const statesPath = path.join(workDir, 'states.txt');
fs.writeFileSync(resultsPath, '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

// Requests go through curl (HTTP/2). Node's own HTTP clients (fetch, https, http2)
// stalled on bodies over ~100 KB in Cloud Shell while curl took tens of ms.
// Each request is timed from curl's own clock, from pretransfer to the end, so a
// new connection's TCP/TLS setup is left out, as on a browser's reused connection.
const tmpDir = fs.mkdtempSync(path.join(workDir, 'req-'));
let reqSeq = 0;
class Headers2 {
  constructor(raw) { this.raw = raw; }
  get(name) { const v = this.raw[name.toLowerCase()]; return v === undefined ? null : v.join(', '); }
}
function parseHeaderFile(file) {
  const blocks = fs.readFileSync(file, 'utf8').split(/\r?\n\r?\n/).filter((b) => b.trim());
  const lines = (blocks.at(-1) ?? '').split(/\r?\n/);
  const raw = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    (raw[k] ??= []).push(line.slice(i + 1).trim());
  }
  return raw;
}
function req(base, urlPath, { method = 'GET', headers = {}, body, cookie } = {}) {
  const h = { 'User-Agent': 'speedtest/1 (Mobile)', 'Accept-Encoding': 'br, gzip', ...headers };
  if (idToken) h.Authorization = `Bearer ${idToken}`;
  if (cookie) h.Cookie = cookie;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) h['Content-Type'] = 'application/json';
  const n = ++reqSeq;
  const bodyFile = path.join(tmpDir, `${n}.body`);
  const headFile = path.join(tmpDir, `${n}.head`);
  const args = ['-s', '-S', '--http2', '--max-time', '60', '-X', method, '-o', bodyFile, '-D', headFile, '-w', '%{json}'];
  for (const [k, v] of Object.entries(h)) args.push('-H', `${k}: ${v}`);
  if (payload !== undefined) args.push('--data-binary', '@-');
  args.push(base + urlPath);
  // retry curl's own network failures (DNS 6, connect 7: nothing reached the server) a few times
  const once = () => new Promise((resolve, reject) => {
    const child = execFile('curl', args, { maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      // never put args in an error: they hold the auth token and a session cookie
      if (err) return reject(Object.assign(new Error(`curl ${method} ${urlPath} failed (exit ${err.code}): ${String(stderr).trim().slice(0, 120)}`), { curlExit: err.code }));
      const w = JSON.parse(stdout);
      const ms = (w.time_total - w.time_pretransfer) * 1000;
      const wire = fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile) : Buffer.alloc(0);
      const raw = parseHeaderFile(headFile);
      fs.rmSync(bodyFile, { force: true }); fs.rmSync(headFile, { force: true });
      const enc = raw['content-encoding']?.[0];
      let buf = wire;
      try {
        if (enc === 'br') buf = zlib.brotliDecompressSync(wire);
        else if (enc === 'gzip') buf = zlib.gunzipSync(wire);
      } catch { buf = wire; }
      resolve({ status: Number(w.http_code), ms, bytes: wire.length, headers: new Headers2(raw), text: () => buf.toString('utf8') });
    });
    child.stdin.end(payload ?? '');
  });
  return (async () => {
    for (let attempt = 1; ; attempt++) {
      try { return await once(); } catch (e) {
        if (attempt >= 4 || ![6, 7].includes(e.curlExit)) throw e;
        console.log(`  (network retry ${attempt}: ${method} ${urlPath})`);
        await sleep(300 * attempt);
      }
    }
  })();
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
  // parallel requests count as the slowest of them (curl's own clock, see req)
  const readyMs = html.ms + Math.max(0, ...blk.map((r) => r.ms));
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
  const cfg1 = await req(oldBase, '/api/line/config');
  const tmp1 = await req(oldBase, '/api/line/temp-data');
  steps.pass1 = p1.readyMs + cfg1.ms + tmp1.ms;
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
  const cfg2 = await req(oldBase, '/api/line/config', { cookie: f.cookie });
  const tmp2 = await req(oldBase, '/api/line/temp-data', { cookie: f.cookie });
  const bind = await req(oldBase, `/api/line/binding-status/${encodeURIComponent(f.lineUserId)}`, { cookie: f.cookie });
  steps.pass2 = p2.readyMs + cfg2.ms + tmp2.ms + bind.ms;
  // tap 確認打卡
  const ci = await req(oldBase, '/api/line/clock-in', { method: 'POST', cookie: f.cookie, body: { lineUserId: f.lineUserId, clientTimestamp: new Date().toISOString() } });
  steps.clockIn = ci.ms;
  const total = Object.values(steps).reduce((a, b) => a + b, 0);
  await Promise.allSettled([bg1, bg2, p1.bg, p2.bg]);
  let action = null;
  try { action = JSON.parse(ci.text()).action; } catch {}
  return {
    version: 'old', tag: f.tag, totalMs: total, steps, action,
    statuses: { cfg1: cfg1.status, tmp1: tmp1.status, login: login.status, cfg2: cfg2.status, tmp2: tmp2.status, bind: bind.status, clockIn: ci.status },
    revalidated: p1.revalidated
  };
}

async function newScan(f, cache, base = newBase, version = 'new') {
  const steps = {};
  const t0 = now();
  const p = await loadPage(base, cache, f.cookie);
  steps.page = p.readyMs;
  const bg = backgroundCalls(base, f.cookie);
  const ci = await req(base, '/api/line/clock-in', { method: 'POST', cookie: f.cookie, body: { clientTimestamp: new Date().toISOString() } });
  steps.clockIn = ci.ms;
  const total = Object.values(steps).reduce((a, b) => a + b, 0);
  await Promise.allSettled([bg, p.bg]);
  let data = {};
  try { data = JSON.parse(ci.text()); } catch {}
  return {
    version, tag: f.tag, totalMs: total, steps, action: data.action ?? null, duplicate: data.duplicate === true,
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

function timingOf(st, name) {
  const m = new RegExp(`(?:^|,)\\s*${name};dur=([0-9.]+)`).exec(st ?? '');
  return m ? Number(m[1]) : null;
}

if (portMode) {
  const half = Math.floor(fixtures.new.length / 2);
  const txList = fixtures.new.slice(0, half);
  const sessList = fixtures.new.slice(half);
  const t0 = Date.now();
  for (let i = 0; i < half; i++) {
    record(await newScan(txList[i], oldPage.cache, oldBase, 'tx6543'), 'A');
    record(await newScan(sessList[i], newPage.cache, newBase, 'session5432'), 'A');
  }
  const wait = t0 + 130_000 - Date.now();
  if (wait > 0) { console.log(`waiting ${Math.ceil(wait / 1000)} s (repeat scans within 2 min are ignored)`); await sleep(wait); }
  for (let i = 0; i < half; i++) {
    record(await newScan(txList[i], oldPage.cache, oldBase, 'tx6543'), 'B');
    record(await newScan(sessList[i], newPage.cache, newBase, 'session5432'), 'B');
  }
  const rows = fs.readFileSync(resultsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const summary = { mode: 'port', rttTx: rttOld, rttSession: rttNew };
  for (const v of ['tx6543', 'session5432']) {
    const rs = rows.filter((r) => r.version === v);
    const ok = rs.filter((r) => r.statuses.clockIn === 200);
    const totals = ok.map((r) => r.totalMs);
    const pick = (n) => ok.map((r) => timingOf(r.serverTiming, n)).filter((x) => x !== null);
    summary[v] = {
      runs: rs.length, ok: ok.length, median: median(totals), p90: percentile(totals, 90), min: Math.min(...totals), max: Math.max(...totals),
      page: median(ok.map((r) => r.steps.page)), clockIn: median(ok.map((r) => r.steps.clockIn)),
      serverRead: median(pick('read')), serverWrite: median(pick('write')), serverTotal: median(pick('total'))
    };
  }
  fs.writeFileSync(path.join(workDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('SUMMARY ' + JSON.stringify(summary));
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(0);
}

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
fs.rmSync(tmpDir, { recursive: true, force: true });
