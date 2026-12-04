// Summarises Cloud Run request logs (server-side latency) for the two test
// services. Usage: node logs.mjs <old-logs.json> <new-logs.json>
import fs from 'node:fs';
import { median } from './lib.mjs';

function load(file) {
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  return rows.filter((r) => r.httpRequest).map((r) => ({
    path: new URL(r.httpRequest.requestUrl).pathname.replace(/\/binding-status\/.*/, '/binding-status/:id').replace(/\/assets\/.*/, '/assets/*'),
    method: r.httpRequest.requestMethod,
    status: r.httpRequest.status,
    ms: Number(String(r.httpRequest.latency ?? '0s').replace('s', '')) * 1000
  }));
}

for (const [label, file] of [['old', process.argv[2]], ['new', process.argv[3]]]) {
  const rows = load(file);
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.method} ${r.path} ${r.status}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r.ms);
  }
  console.log(`\n${label}: ${rows.length} requests`);
  for (const [key, xs] of [...groups.entries()].sort()) {
    console.log(`  ${key.padEnd(48)} n=${String(xs.length).padStart(4)}  median=${median(xs).toFixed(1)} ms  max=${Math.max(...xs).toFixed(1)} ms`);
  }
}
