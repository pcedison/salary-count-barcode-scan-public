// Second speed round: a remembered phone's scan, timed against three private
// copies. Writes results.jsonl and prints a summary. Test employees only.
// Usage: ID_TOKEN=... node bench.mjs <work-dir> <old-url> <new-url> <pool-url> [--quick]
import fs from 'node:fs';
import path from 'node:path';
import { median } from '../speedtest/lib.mjs';

const [workDir, oldUrl, newUrl, poolUrl, flag] = process.argv.slice(2);
const token = process.env.ID_TOKEN;
if (!token) throw new Error('ID_TOKEN not set');
const quick = flag === '--quick';
const fx = JSON.parse(fs.readFileSync(path.join(workDir, 'fixtures.json'), 'utf8'));
const services = [
  { name: 'old', url: oldUrl, emps: fx.old },
  { name: 'new', url: newUrl, emps: fx.new },
  { name: 'pool', url: poolUrl, emps: fx.pool }
];
const out = fs.createWriteStream(path.join(workDir, 'results.jsonl'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serverTiming(h) {
  const res = {};
  for (const part of (h ?? '').split(',')) {
    const m = part.trim().match(/^(\w+);dur=([\d.]+)/);
    if (m) res[m[1]] = Number(m[2]);
  }
  return res;
}

async function timed(url, cookie, init = {}) {
  const t0 = performance.now();
  const r = await fetch(url, { redirect: 'manual', ...init, headers: { Authorization: `Bearer ${token}`, Cookie: cookie, ...(init.headers ?? {}) } });
  const text = await r.text();
  return { status: r.status, ms: performance.now() - t0, bytes: Buffer.byteLength(text), text, st: serverTiming(r.headers.get('server-timing')) };
}

// One scan as the phone does it. old: the HTML, then (after the app starts)
// /api/settings and /api/admin/session alongside the clock-in. new/pool: the
// small page, whose script sends only the clock-in.
async function scan(svc, emp, phase) {
  const html = await timed(`${svc.url}/clock-in`, emp.cookie);
  const fast = html.text.includes('打卡中');
  const t0 = performance.now();
  const post = timed(`${svc.url}/api/line/clock-in`, emp.cookie, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientTimestamp: new Date().toISOString() })
  });
  const extras = svc.name === 'old'
    ? [timed(`${svc.url}/api/settings`, emp.cookie), timed(`${svc.url}/api/admin/session`, emp.cookie)]
    : [];
  const [p, ...ex] = await Promise.all([post, ...extras]);
  const callsMs = performance.now() - t0;
  let body = {};
  try { body = JSON.parse(p.text); } catch {}
  const row = {
    svc: svc.name, phase, emp: emp.tag, fastPage: fast, htmlStatus: html.status, htmlMs: html.ms, htmlBytes: html.bytes,
    postStatus: p.status, postMs: p.ms, success: body.success === true, action: body.action,
    stAuth: p.st.auth, stDb: p.st.db, stTotal: p.st.total,
    extraMs: ex.map((e) => Math.round(e.ms)), extraStatus: ex.map((e) => e.status), callsMs
  };
  out.write(JSON.stringify(row) + '\n');
  console.log(`${phase.padEnd(8)} ${svc.name.padEnd(4)} ${emp.tag} page ${html.status} ${Math.round(html.ms)}ms ${html.bytes}B fast=${fast}  post ${p.status} ${Math.round(p.ms)}ms db=${p.st.db ?? '-'} total=${p.st.total ?? '-'}  extra=${row.extraMs.join('/') || '-'}  all=${Math.round(html.ms + callsMs)}ms`);
  return row;
}

const rows = [];
let next = { old: 0, new: 0, pool: 0 };
const take = (svc) => svc.emps[next[svc.name]++];

// first request on each fresh copy
for (const svc of services) rows.push(await scan(svc, take(svc), 'first'));
// warm, back to back, services interleaved
for (let round = 0; round < (quick ? 2 : 10); round++) {
  for (const svc of services) rows.push(await scan(svc, take(svc), 'warm'));
  await sleep(1500);
}
// after the copy sat idle, like a phone scanning minutes after the last one
for (const idle of quick ? [] : [60, 240]) {
  console.log(`idle ${idle}s`);
  await sleep(idle * 1000);
  for (const svc of services) rows.push(await scan(svc, take(svc), `idle${idle}`));
}
out.end();

console.log('\nmedians (ms)            page   clock-in  db   page+calls');
for (const phase of ['first', 'warm', 'idle60', 'idle240']) {
  for (const svc of services) {
    const xs = rows.filter((r) => r.svc === svc.name && r.phase === phase);
    if (!xs.length) continue;
    const m = (f) => Math.round(median(xs.map(f).filter((v) => typeof v === 'number')));
    console.log(`${phase.padEnd(8)} ${svc.name.padEnd(5)} n=${String(xs.length).padStart(2)}  ${String(m((r) => r.htmlMs)).padStart(5)}  ${String(m((r) => r.postMs)).padStart(6)}  ${String(m((r) => r.stDb)).padStart(4)}  ${String(m((r) => r.htmlMs + r.callsMs)).padStart(6)}`);
  }
}
const bad = rows.filter((r) => !r.success || r.postStatus !== 200 || (r.svc !== 'old' && !r.fastPage) || (r.svc === 'old' && r.fastPage));
console.log(bad.length ? `PROBLEMS: ${bad.length} scans not as expected` : 'all scans ok');
console.log('page size: old', rows.find((r) => r.svc === 'old')?.htmlBytes, 'B, new', rows.find((r) => r.svc === 'new')?.htmlBytes, 'B');
