// Builds the two temporary services for the cold-start test from the live
// service's exported spec. Prints names only, never values. Usage:
//   node prepare-cold.mjs <live.json> <work-dir> <new-image>
//   old: live image, live startup probe (every 3 s), live DATABASE_URL
//   new: perf/clockin-speed image, probe every 1 s, DATABASE_URL on port 5432
import fs from 'node:fs';
import path from 'node:path';

const [livePath, workDir, newImage] = process.argv.slice(2);
if (!livePath || !workDir || !newImage) throw new Error('usage: prepare-cold.mjs <live.json> <work-dir> <new-image>');
const LIVE_NAME = 'salary-scan-standby';
const live = JSON.parse(fs.readFileSync(livePath, 'utf8'));
if (live?.metadata?.name !== LIVE_NAME) throw new Error(`unexpected live service name: ${live?.metadata?.name}`);
const secret = fs.readFileSync(path.join(workDir, 'test_session_secret'), 'utf8').trim();
if (secret.length < 32) throw new Error('test secret too short');

const container = live.spec.template.spec.containers[0];
const env = container.env ?? [];
const db = env.find((e) => e.name === 'DATABASE_URL');
if (!db || typeof db.value !== 'string') throw new Error('DATABASE_URL is not a plain env value; stopping');
const u = new URL(db.value);
if (!u.hostname.endsWith('.pooler.supabase.com') || u.port !== '6543') throw new Error('expected a Supabase pooler URL on port 6543; stopping');
u.port = '5432';

const overrides = { SESSION_SECRET: secret, SALARY_AUTOMATION_ENABLED: 'false', AUTO_BACKUP_STARTUP_DELAY_MS: '86400000', COLD_ROUND: '0' };

function buildSpec(name, image, { dbUrl, probe }) {
  if (name === LIVE_NAME) throw new Error('refusing to write a spec for the live service');
  const nextEnv = env.filter((e) => !(e.name in overrides)).map((e) => ({ ...e }));
  for (const [k, v] of Object.entries(overrides)) nextEnv.push({ name: k, value: v });
  if (dbUrl) for (const e of nextEnv) if (e.name === 'DATABASE_URL') e.value = dbUrl;
  const keep = {};
  for (const [k, v] of Object.entries(live.spec.template.metadata?.annotations ?? {})) {
    if (!(k.startsWith('run.googleapis.com/') || k.startsWith('autoscaling.knative.dev/'))) continue;
    if (k === 'run.googleapis.com/client-name' || k === 'run.googleapis.com/client-version') continue;
    if (k.startsWith('run.googleapis.com/build-') || k === 'run.googleapis.com/source-location') continue;
    keep[k] = v;
  }
  keep['autoscaling.knative.dev/maxScale'] = '1';
  delete keep['autoscaling.knative.dev/minScale'];
  const svcAnn = {};
  const ingress = live.metadata.annotations?.['run.googleapis.com/ingress'];
  if (ingress) svcAnn['run.googleapis.com/ingress'] = ingress;
  const c = { ...container, image, env: nextEnv };
  if (probe) c.startupProbe = { ...(container.startupProbe ?? {}), ...probe };
  return {
    apiVersion: live.apiVersion, kind: live.kind,
    metadata: { name, labels: { purpose: 'speedtest' }, annotations: svcAnn },
    spec: { template: { metadata: { annotations: keep }, spec: { ...live.spec.template.spec, containers: [c] } } }
  };
}

const oldSpec = buildSpec('salary-scan-coldtest-old', container.image, {});
const newSpec = buildSpec('salary-scan-coldtest-new', newImage, {
  dbUrl: u.toString(),
  probe: { periodSeconds: 1, timeoutSeconds: 1, failureThreshold: 240 }
});
fs.writeFileSync(path.join(workDir, 'old.json'), JSON.stringify(oldSpec, null, 2), { mode: 0o600 });
fs.writeFileSync(path.join(workDir, 'new.json'), JSON.stringify(newSpec, null, 2), { mode: 0o600 });
const p = container.startupProbe ?? {};
console.log('live probe:', JSON.stringify({ path: p.httpGet?.path, period: p.periodSeconds, timeout: p.timeoutSeconds, failures: p.failureThreshold }));
console.log('new probe:', JSON.stringify(newSpec.spec.template.spec.containers[0].startupProbe));
console.log('wrote old.json, new.json');
