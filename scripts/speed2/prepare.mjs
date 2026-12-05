// Specs for three temporary private copies of the live service, for the
// second speed round. Prints names only, never values. Usage:
//   node prepare.mjs <live.json> <work-dir> <new-image>
// old  = the live image as it is now
// new  = the new build (small clock-in page, no extra calls), default DB pool
// pool = the new build with DATABASE_POOL_MAX=2
import fs from 'node:fs';
import path from 'node:path';

const [livePath, workDir, newImage] = process.argv.slice(2);
if (!livePath || !workDir || !newImage) throw new Error('usage: prepare.mjs <live.json> <work-dir> <new-image>');
const LIVE_NAME = 'salary-scan-standby';
const live = JSON.parse(fs.readFileSync(livePath, 'utf8'));
if (live?.metadata?.name !== LIVE_NAME) throw new Error('unexpected live service name');
const secret = fs.readFileSync(path.join(workDir, 'test_session_secret'), 'utf8').trim();
if (secret.length < 32) throw new Error('test secret too short');

const container = live.spec.template.spec.containers[0];
const env = container.env ?? [];
const byName = new Map(env.map((e) => [e.name, e]));
const db = byName.get('DATABASE_URL');
if (!db || typeof db.value !== 'string') throw new Error('DATABASE_URL is not a plain env value; stopping');
fs.writeFileSync(path.join(workDir, 'dburl'), db.value, { mode: 0o600 });
fs.writeFileSync(path.join(workDir, 'remember_epoch'), byName.get('LINE_REMEMBER_EPOCH')?.value ?? '', { mode: 0o600 });

const baseOverrides = {
  SESSION_SECRET: secret,
  CLOCKIN_TIMING_LOG: 'on',
  SALARY_AUTOMATION_ENABLED: 'false',
  AUTO_BACKUP_STARTUP_DELAY_MS: '86400000'
};

function buildSpec(name, image, extra = {}) {
  if (name === LIVE_NAME) throw new Error('refusing to write a spec for the live service');
  const overrides = { ...baseOverrides, ...extra };
  const nextEnv = env.filter((e) => !(e.name in overrides)).map((e) => ({ ...e }));
  for (const [k, v] of Object.entries(overrides)) nextEnv.push({ name: k, value: v });
  const keep = {};
  for (const [k, v] of Object.entries(live.spec.template.metadata?.annotations ?? {})) {
    if (!(k.startsWith('run.googleapis.com/') || k.startsWith('autoscaling.knative.dev/'))) continue;
    if (k === 'run.googleapis.com/client-name' || k === 'run.googleapis.com/client-version') continue;
    if (k.startsWith('run.googleapis.com/build-') || k === 'run.googleapis.com/source-location') continue;
    keep[k] = v;
  }
  keep['autoscaling.knative.dev/maxScale'] = '1';
  delete keep['autoscaling.knative.dev/minScale'];
  const serviceAnnotations = {};
  const ingress = live.metadata.annotations?.['run.googleapis.com/ingress'];
  if (ingress) serviceAnnotations['run.googleapis.com/ingress'] = ingress;
  return {
    apiVersion: live.apiVersion,
    kind: live.kind,
    metadata: { name, labels: { purpose: 'speedtest' }, annotations: serviceAnnotations },
    spec: { template: { metadata: { annotations: keep }, spec: { ...live.spec.template.spec, containers: [{ ...container, image, env: nextEnv }] } } }
  };
}

const write = (file, spec) => fs.writeFileSync(path.join(workDir, file), JSON.stringify(spec, null, 2), { mode: 0o600 });
write('old.json', buildSpec('salary-scan-st2-old', container.image));
write('new.json', buildSpec('salary-scan-st2-new', newImage));
write('pool.json', buildSpec('salary-scan-st2-pool', newImage, { DATABASE_POOL_MAX: '2' }));
console.log('live image:', container.image.split('@')[0].split('/').pop());
console.log('DB port:', new URL(db.value).port || 'default');
console.log('wrote old.json, new.json, pool.json, dburl, remember_epoch');
