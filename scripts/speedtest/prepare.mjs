// Builds the two temporary Cloud Run service specs from the live service's
// exported spec. Prints names only, never values. Usage:
//   node prepare.mjs <live.json> <work-dir> <new-image>
import fs from 'node:fs';
import path from 'node:path';

const [livePath, workDir, newImage, mode] = process.argv.slice(2);
const portMode = mode === '--port';
if (!livePath || !workDir || !newImage) throw new Error('usage: prepare.mjs <live.json> <work-dir> <new-image>');

const LIVE_NAME = 'salary-scan-standby';
const live = JSON.parse(fs.readFileSync(livePath, 'utf8'));
if (live?.metadata?.name !== LIVE_NAME) throw new Error(`unexpected live service name: ${live?.metadata?.name}`);

const secret = fs.readFileSync(path.join(workDir, 'test_session_secret'), 'utf8').trim();
if (secret.length < 32) throw new Error('test secret too short');

const container = live.spec.template.spec.containers[0];
const env = container.env ?? [];
const byName = new Map(env.map((e) => [e.name, e]));

const db = byName.get('DATABASE_URL');
if (!db || typeof db.value !== 'string') throw new Error('DATABASE_URL is not a plain env value; stop and handle by hand');
fs.writeFileSync(path.join(workDir, 'dburl'), db.value, { mode: 0o600 });
fs.writeFileSync(path.join(workDir, 'remember_epoch'), byName.get('LINE_REMEMBER_EPOCH')?.value ?? '', { mode: 0o600 });

const overrides = {
  SESSION_SECRET: secret,
  CLOCKIN_TIMING_LOG: 'on',
  SALARY_AUTOMATION_ENABLED: 'false',
  AUTO_BACKUP_STARTUP_DELAY_MS: '86400000'
};

function buildSpec(name, image) {
  if (name === LIVE_NAME) throw new Error('refusing to write a spec for the live service');
  const nextEnv = env
    .filter((e) => !(e.name in overrides))
    .map((e) => ({ ...e }));
  for (const [k, v] of Object.entries(overrides)) nextEnv.push({ name: k, value: v });

  const tmplMeta = live.spec.template.metadata ?? {};
  const keepTemplateAnnotations = {};
  for (const [k, v] of Object.entries(tmplMeta.annotations ?? {})) {
    if (k.startsWith('run.googleapis.com/') || k.startsWith('autoscaling.knative.dev/')) {
      if (k === 'run.googleapis.com/client-name' || k === 'run.googleapis.com/client-version') continue;
      if (k.startsWith('run.googleapis.com/build-') || k === 'run.googleapis.com/source-location') continue;
      keepTemplateAnnotations[k] = v;
    }
  }
  keepTemplateAnnotations['autoscaling.knative.dev/maxScale'] = '1';
  delete keepTemplateAnnotations['autoscaling.knative.dev/minScale'];

  const serviceAnnotations = {};
  const ingress = live.metadata.annotations?.['run.googleapis.com/ingress'];
  if (ingress) serviceAnnotations['run.googleapis.com/ingress'] = ingress;

  const spec = {
    apiVersion: live.apiVersion,
    kind: live.kind,
    metadata: { name, labels: { purpose: 'speedtest' }, annotations: serviceAnnotations },
    spec: {
      template: {
        metadata: { annotations: keepTemplateAnnotations },
        spec: {
          ...live.spec.template.spec,
          containers: [{ ...container, image, env: nextEnv }]
        }
      }
    }
  };
  return spec;
}

const newSpec = buildSpec('salary-scan-speedtest', newImage);
fs.writeFileSync(path.join(workDir, 'new.json'), JSON.stringify(newSpec, null, 2), { mode: 0o600 });
if (portMode) {
  // Same Supabase pooler host, same user, password and TLS settings; only the
  // port changes from 6543 (transaction mode) to 5432 (session mode).
  const u = new URL(db.value);
  if (!u.hostname.endsWith('.pooler.supabase.com') || u.port !== '6543') {
    throw new Error(`expected a Supabase pooler URL on port 6543 (host ends .pooler.supabase.com: ${u.hostname.endsWith('.pooler.supabase.com')}, port: ${u.port}); stopping`);
  }
  u.port = '5432';
  const sessionUrl = u.toString();
  const s = buildSpec('salary-scan-speedtest-s', newImage);
  const c = s.spec.template.spec.containers[0];
  c.env = c.env.map((e) => (e.name === 'DATABASE_URL' ? { name: 'DATABASE_URL', value: sessionUrl } : e));
  fs.writeFileSync(path.join(workDir, 'session.json'), JSON.stringify(s, null, 2), { mode: 0o600 });
  console.log('session-mode copy: same host, port 6543 -> 5432, URL options kept:', [...u.searchParams.keys()].join(',') || 'none');
} else {
  const oldSpec = buildSpec('salary-scan-speedtest-old', container.image);
  fs.writeFileSync(path.join(workDir, 'old.json'), JSON.stringify(oldSpec, null, 2), { mode: 0o600 });
}

const secretRefs = env.filter((e) => e.valueFrom).map((e) => e.name);
console.log('TLS certificate check:', byName.get('PGSSLREJECT_UNAUTHORIZED')?.value === 'false' ? 'off (same as live)' : 'on (same as live)');
console.log('live image:', container.image.split('@')[0]);
console.log('env vars:', env.length, 'secret refs:', secretRefs.join(',') || 'none');
console.log(portMode ? 'wrote new.json, session.json, dburl, remember_epoch' : 'wrote old.json, new.json, dburl, remember_epoch');
