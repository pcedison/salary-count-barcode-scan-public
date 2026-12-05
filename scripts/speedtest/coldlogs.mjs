// Cold-start timeline per new instance from Cloud Run logs.
// Usage: node coldlogs.mjs <logs.json>...   (gcloud logging read --format=json)
import fs from 'node:fs';
const text = (e) => e.textPayload ?? (e.jsonPayload ? JSON.stringify(e.jsonPayload) : '') ?? '';
const med = (xs) => { const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
for (const file of process.argv.slice(2)) {
  const entries = JSON.parse(fs.readFileSync(file, 'utf8')).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const byRev = new Map();
  for (const e of entries) {
    const rev = e.resource?.labels?.revision_name ?? '?';
    if (!byRev.has(rev)) byRev.set(rev, []);
    byRev.get(rev).push(e);
  }
  const boots = [];
  for (const [rev, list] of byRev) {
    let cur = null;
    for (const e of list) {
      const t = Date.parse(e.timestamp), s = text(e);
      if (/Starting new instance/.test(s)) { cur = { rev, reason: (/Reason: (\w+)/.exec(s) ?? [])[1] ?? '?', start: t }; boots.push(cur); continue; }
      if (!cur) continue;
      const fromApp = /stdout|stderr/.test(e.logName ?? '');
      if (fromApp && cur.firstLog == null) cur.firstLog = t;
      if (cur.listening == null && /serving on port/.test(s)) cur.listening = t;
      if (cur.probeOk == null && /probe succeeded/i.test(s)) { cur.probeOk = t; cur.attempts = (/after (\d+) attempt/.exec(s) ?? [])[1]; }
    }
  }
  console.log(`\n${file}: ${boots.length} new instance(s)`);
  const rows = boots.map((b) => ({
    rev: b.rev.replace(/^salary-scan-coldtest-/, ''), reason: b.reason,
    toFirstLog: b.firstLog - b.start, toListening: b.listening - b.start, toProbeOk: b.probeOk - b.start,
    probeWait: b.probeOk - b.listening, attempts: b.attempts
  }));
  for (const r of rows) console.log(`  ${r.rev.padEnd(18)} ${r.reason.padEnd(12)} firstLog ${r.toFirstLog}ms  listening ${r.toListening}ms  probeOk ${r.toProbeOk}ms (wait after listening ${r.probeWait}ms, attempts ${r.attempts})`);
  console.log(`  median: listening ${med(rows.map((r) => r.toListening))} ms, ready for traffic ${med(rows.map((r) => r.toProbeOk))} ms, probe wait ${med(rows.map((r) => r.probeWait))} ms`);
}
