// Shared helpers for the clock-in speed test. Test data only: every employee
// made here has an id_number starting with SPEEDTEST- and a made-up LINE id.
import crypto from 'node:crypto';

export const ID_PREFIX = 'SPEEDTEST-';
export const SESSION_COOKIE = 'employee_salary_admin.sid';
export const REMEMBER_COOKIE = 'line_rmb';
export const REMEMBER_HINT_COOKIE = 'line_rmb_hint';

/** express-session / cookie-signature format: s:<sid>.<base64 hmac>, URL-encoded. */
export function signSessionCookie(sid, secret) {
  const mac = crypto.createHmac('sha256', secret).update(sid).digest('base64').replace(/=+$/, '');
  return encodeURIComponent(`s:${sid}.${mac}`);
}

/** Same algorithm as server/routes/line/remember.ts on perf/clockin-speed. */
export function rememberToken({ lineUserId, displayName, expiresAt }, secret, epoch = '') {
  const key = crypto.createHmac('sha256', secret).update(`line-remember:v1:${epoch}`).digest();
  const payload = Buffer.from(JSON.stringify({ u: lineUserId, n: displayName, e: expiresAt })).toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function fakeLineUserId(label) {
  return 'U' + crypto.createHash('sha256').update(`speedtest:${label}`).digest('hex').slice(0, 32);
}

export function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return NaN;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
