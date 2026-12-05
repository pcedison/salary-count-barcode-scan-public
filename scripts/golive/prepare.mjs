// Writes the spec that adds the speed version to the live service as a new
// revision with no traffic, tagged "speed" (or the tag given). Prints names only, never values.
//   node prepare.mjs <live.json> <out.json> <image> <revision-name>
import fs from 'node:fs';

const [livePath, outPath, image, revName, tagArg] = process.argv.slice(2);
const tag = tagArg || 'speed';
if (!livePath || !outPath || !image || !revName) throw new Error('usage: prepare.mjs <live.json> <out.json> <image> <revision>');
const live = JSON.parse(fs.readFileSync(livePath, 'utf8'));
if (live?.metadata?.name !== 'salary-scan-standby') throw new Error('not the live service');

const spec = structuredClone(live);
delete spec.status;
for (const k of ['uid', 'resourceVersion', 'generation', 'creationTimestamp', 'selfLink']) delete spec.metadata[k];
for (const k of Object.keys(spec.metadata.annotations ?? {})) {
  if (k.startsWith('serving.knative.dev/') || k === 'run.googleapis.com/operation-id') delete spec.metadata.annotations[k];
}
const tmplAnn = spec.spec.template.metadata.annotations ?? {};
for (const k of Object.keys(tmplAnn)) {
  if (k === 'run.googleapis.com/client-name' || k === 'run.googleapis.com/client-version') delete tmplAnn[k];
}
spec.spec.template.metadata.name = revName;
const c = spec.spec.template.spec.containers[0];
c.image = image;
const db = (c.env ?? []).find((e) => e.name === 'DATABASE_URL');
if (!db || typeof db.value !== 'string') throw new Error('DATABASE_URL is not a plain env value; stopping');
const u = new URL(db.value);
if (!u.hostname.endsWith('.pooler.supabase.com')) throw new Error('not a Supabase pooler host; stopping');
if (u.port !== '6543' && u.port !== '5432') throw new Error('unexpected port; stopping');
const fromPort = u.port;
u.port = '5432';
db.value = u.toString();
c.startupProbe = { ...(c.startupProbe ?? {}), periodSeconds: 1, timeoutSeconds: 1, failureThreshold: 240 };

const traffic = (live.spec.traffic ?? []).map((t) => ({ ...t }));
const served = traffic.filter((t) => (t.percent ?? 0) > 0);
if (served.length !== 1 || served[0].percent !== 100 || !served[0].revisionName) throw new Error('live traffic is not 100% on one named revision; stopping');
for (const t of traffic) delete t.latestRevision;
if (served[0].tag === tag) throw new Error(`tag ${tag} is on the serving revision; pass another tag`);
spec.spec.traffic = [...traffic.filter((t) => t.tag !== tag), { revisionName: revName, percent: 0, tag }];
fs.writeFileSync(outPath, JSON.stringify(spec, null, 2), { mode: 0o600 });
console.log('serving now:', served[0].revisionName);
console.log('db port:', fromPort, '-> 5432');
console.log('probe:', JSON.stringify(c.startupProbe));
console.log('traffic:', JSON.stringify(spec.spec.traffic.map((t) => ({ rev: t.revisionName, pct: t.percent ?? 0, tag: t.tag }))));
