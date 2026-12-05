// Server-side latency per request from Cloud Run logs, one block per copy.
// Usage: node logs.mjs <logs.json>...
import fs from 'node:fs';
import { median } from '../speedtest/lib.mjs';
for (const file of process.argv.slice(2)) {
  const rows = JSON.parse(fs.readFileSync(file, 'utf8')).filter((r) => r.httpRequest).map((r) => ({
    key: `${r.httpRequest.requestMethod} ${new URL(r.httpRequest.requestUrl).pathname} ${r.httpRequest.status}`,
    ms: Number(String(r.httpRequest.latency ?? '0s').replace('s', '')) * 1000
  }));
  const groups = new Map();
  for (const r of rows) groups.set(r.key, [...(groups.get(r.key) ?? []), r.ms]);
  console.log(`\n${file.split('logs-').pop().replace('.json', '')}: ${rows.length} requests`);
  for (const [key, xs] of [...groups.entries()].sort()) {
    console.log(`  ${key.padEnd(40)} n=${String(xs.length).padStart(3)}  median=${median(xs).toFixed(1)} ms  max=${Math.max(...xs).toFixed(1)} ms`);
  }
}
