// Test employees for the second speed round: each has a remembered-phone
// cookie and a session cookie, like a phone on its second scan.
// Usage: node seed.mjs <work-dir> [perGroup=15]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ID_PREFIX, fakeLineUserId, rememberToken, signSessionCookie, sqlString } from '../speedtest/lib.mjs';

const [workDir, perGroupArg] = process.argv.slice(2);
const perGroup = Number(perGroupArg ?? 15);
const secret = fs.readFileSync(path.join(workDir, 'test_session_secret'), 'utf8').trim();
const epoch = fs.readFileSync(path.join(workDir, 'remember_epoch'), 'utf8');
const now = Date.now();
const sessionMaxAge = 3 * 60 * 60 * 1000;
const fixtures = {};
const employees = [];
const sessions = [];
for (const [group, letter] of [['old', 'A'], ['new', 'B'], ['pool', 'C']]) {
  fixtures[group] = [];
  for (let i = 1; i <= perGroup; i++) {
    const tag = `2${letter}${String(i).padStart(2, '0')}`;
    const lineUserId = fakeLineUserId(tag);
    const name = `測速測試員${tag}`;
    employees.push(`(${sqlString(name)}, ${sqlString(ID_PREFIX + tag)}, false, '測速測試', '測試', true, 'local', ${sqlString(lineUserId)}, ${sqlString(name)}, now())`);
    const sid = `speedtest-${crypto.randomBytes(16).toString('hex')}`;
    const expires = new Date(now + sessionMaxAge);
    const sess = {
      cookie: { originalMaxAge: sessionMaxAge, expires: expires.toISOString(), secure: true, httpOnly: true, path: '/', sameSite: 'lax' },
      lineAuth: { lineUserId, lineDisplayName: name, authenticatedAt: now }
    };
    sessions.push(`(${sqlString(sid)}, ${sqlString(JSON.stringify(sess))}::json, ${sqlString(expires.toISOString())}::timestamptz)`);
    const rmb = rememberToken({ lineUserId, displayName: name, expiresAt: now + 90 * 86400000 }, secret, epoch);
    fixtures[group].push({ tag, sid, cookie: `employee_salary_admin.sid=${signSessionCookie(sid, secret)}; line_rmb=${rmb}; line_rmb_hint=1` });
  }
}
const like = `'${ID_PREFIX}2%'`;
fs.writeFileSync(path.join(workDir, 'seed.sql'), `BEGIN;
INSERT INTO employees (name, id_number, is_encrypted, department, position, active, employee_type, line_user_id, line_display_name, line_binding_date)
VALUES
${employees.join(',\n')};
INSERT INTO user_sessions (sid, sess, expire) VALUES
${sessions.join(',\n')};
SELECT count(*) AS test_employees FROM employees WHERE id_number LIKE ${like};
COMMIT;
`, { mode: 0o600 });
fs.writeFileSync(path.join(workDir, 'cleanup.sql'), `BEGIN;
\\copy (SELECT * FROM temporary_attendance WHERE employee_id IN (SELECT id FROM employees WHERE id_number LIKE ${like})) TO 'backup_attendance.csv' CSV HEADER
\\copy (SELECT * FROM employees WHERE id_number LIKE ${like}) TO 'backup_employees.csv' CSV HEADER
DELETE FROM temporary_attendance WHERE employee_id IN (SELECT id FROM employees WHERE id_number LIKE ${like});
DELETE FROM employees WHERE id_number LIKE ${like};
DELETE FROM user_sessions WHERE sid LIKE 'speedtest-%' OR sess::text LIKE '%測速測試員2%';
COMMIT;
SELECT (SELECT count(*) FROM employees WHERE id_number LIKE ${like}) AS employees_left,
       (SELECT count(*) FROM user_sessions WHERE sid LIKE 'speedtest-%' OR sess::text LIKE '%測速測試員%') AS sessions_left;
`, { mode: 0o600 });
fs.writeFileSync(path.join(workDir, 'fixtures.json'), JSON.stringify(fixtures), { mode: 0o600 });
console.log(`fixtures: ${perGroup} per group (old, new, pool)`);
