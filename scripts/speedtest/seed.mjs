// Writes seed.sql, cleanup.sql and fixtures.json for the speed test.
// Usage: node seed.mjs <work-dir> [oldCount=5] [newCount=10]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ID_PREFIX, fakeLineUserId, rememberToken, signSessionCookie, sqlString
} from './lib.mjs';

const [workDir, oldCountArg, newCountArg] = process.argv.slice(2);
if (!workDir) throw new Error('usage: seed.mjs <work-dir> [oldCount] [newCount]');
const oldCount = Number(oldCountArg ?? 5);
const newCount = Number(newCountArg ?? 10);
const secret = fs.readFileSync(path.join(workDir, 'test_session_secret'), 'utf8').trim();
const epochFile = path.join(workDir, 'remember_epoch');
const epoch = fs.existsSync(epochFile) ? fs.readFileSync(epochFile, 'utf8') : '';

const now = Date.now();
const sessionMaxAge = 3 * 60 * 60 * 1000;
const fixtures = { old: [], new: [] };
const employeeRows = [];
const sessionRows = [];

function employee(version, i) {
  const tag = `${version === 'old' ? 'O' : 'N'}${String(i).padStart(2, '0')}`;
  const lineUserId = fakeLineUserId(tag);
  const name = `測速測試員${tag}`;
  employeeRows.push(`(${sqlString(name)}, ${sqlString(ID_PREFIX + tag)}, false, '測速測試', '測試', true, 'local', ${sqlString(lineUserId)}, ${sqlString(name)}, now())`);
  return { tag, lineUserId, name };
}

for (let i = 1; i <= oldCount; i++) {
  const e = employee('old', i);
  const sid = `speedtest-${crypto.randomBytes(16).toString('hex')}`;
  const expires = new Date(now + sessionMaxAge);
  const sess = {
    cookie: { originalMaxAge: sessionMaxAge, expires: expires.toISOString(), secure: true, httpOnly: true, path: '/', sameSite: 'lax' },
    lineAuth: { lineUserId: e.lineUserId, lineDisplayName: e.name, authenticatedAt: now }
  };
  sessionRows.push(`(${sqlString(sid)}, ${sqlString(JSON.stringify(sess))}::json, ${sqlString(expires.toISOString())}::timestamptz)`);
  fixtures.old.push({ ...e, sid, cookie: `employee_salary_admin.sid=${signSessionCookie(sid, secret)}` });
}

for (let i = 1; i <= newCount; i++) {
  const e = employee('new', i);
  const token = rememberToken({ lineUserId: e.lineUserId, displayName: e.name, expiresAt: now + 90 * 86400000 }, secret, epoch);
  fixtures.new.push({ ...e, cookie: `line_rmb=${token}; line_rmb_hint=1` });
}

const seedSql = `BEGIN;
INSERT INTO employees (name, id_number, is_encrypted, department, position, active, employee_type, line_user_id, line_display_name, line_binding_date)
VALUES
${employeeRows.join(',\n')};
${sessionRows.length ? `INSERT INTO user_sessions (sid, sess, expire) VALUES
${sessionRows.join(',\n')};` : ''}
SELECT count(*) AS speedtest_employees FROM employees WHERE id_number LIKE '${ID_PREFIX}%';
COMMIT;
`;

const sids = fixtures.old.map((f) => sqlString(f.sid)).join(', ');
const cleanupSql = `BEGIN;
\\copy (SELECT * FROM temporary_attendance WHERE employee_id IN (SELECT id FROM employees WHERE id_number LIKE '${ID_PREFIX}%')) TO 'backup_attendance.csv' CSV HEADER
\\copy (SELECT * FROM employees WHERE id_number LIKE '${ID_PREFIX}%') TO 'backup_employees.csv' CSV HEADER
DELETE FROM temporary_attendance WHERE employee_id IN (SELECT id FROM employees WHERE id_number LIKE '${ID_PREFIX}%');
DELETE FROM employees WHERE id_number LIKE '${ID_PREFIX}%';
${sids ? `DELETE FROM user_sessions WHERE sid IN (${sids});` : ''}
COMMIT;
SELECT (SELECT count(*) FROM employees WHERE id_number LIKE '${ID_PREFIX}%') AS employees_left,
       (SELECT count(*) FROM user_sessions WHERE sid LIKE 'speedtest-%') AS sessions_left;
`;

fs.writeFileSync(path.join(workDir, 'seed.sql'), seedSql, { mode: 0o600 });
fs.writeFileSync(path.join(workDir, 'cleanup.sql'), cleanupSql, { mode: 0o600 });
fs.writeFileSync(path.join(workDir, 'fixtures.json'), JSON.stringify(fixtures, null, 2), { mode: 0o600 });
console.log(`fixtures: ${fixtures.old.length} old, ${fixtures.new.length} new`);
