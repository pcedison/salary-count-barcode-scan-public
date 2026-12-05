import crypto from 'crypto';
import type { Request, Response } from 'express';


/**
 * "Remember this phone": after a LINE login the phone keeps a signed cookie for
 * LINE_REMEMBER_DAYS (default 90), so the next QR scan clocks in straight away
 * with no LINE login and no session-store read or write.
 *
 * The cookie holds only the LINE user id and display name, signed with
 * HMAC-SHA256 under a key derived from SESSION_SECRET (and LINE_REMEMBER_EPOCH,
 * which can be changed to sign every phone out at once). It does not hold the
 * employee: every clock-in still looks the employee up and refuses an unbound
 * or inactive one. LINE_REMEMBER_DAYS=0 turns the feature off, and then the
 * cookie is neither written nor read.
 */

export const LINE_REMEMBER_COOKIE = 'line_rmb';
/** Readable by the page, holds no identity: it only tells the page a direct clock-in is worth trying. */
export const LINE_REMEMBER_HINT_COOKIE = 'line_rmb_hint';
const DEFAULT_REMEMBER_DAYS = 90;
const MAX_REMEMBER_DAYS = 365;

export type RememberedLineUser = {
  lineUserId: string;
  lineDisplayName: string;
  expiresAt: number;
};

// These mirror server/session.ts. They are repeated here because importing
// session.ts would pull the admin and storage modules (and a database
// connection) into every LINE route module.
const DEVELOPMENT_SECRET = 'development-session-secret-do-not-use';

function resolveSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET must be set to remember LINE logins in production');
  }
  return DEVELOPMENT_SECRET;
}

function isSecureCookie(): boolean {
  if (process.env.SESSION_SECURE === 'true') return true;
  if (process.env.SESSION_SECURE === 'false') return false;
  return process.env.NODE_ENV === 'production';
}

export function getRememberDays(): number {
  const raw = process.env.LINE_REMEMBER_DAYS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_REMEMBER_DAYS;
  const days = Number(raw);
  if (!Number.isFinite(days) || days <= 0) return 0;
  return Math.min(Math.floor(days), MAX_REMEMBER_DAYS);
}

function signingKey(): Buffer {
  const epoch = process.env.LINE_REMEMBER_EPOCH ?? '';
  return crypto.createHmac('sha256', resolveSecret()).update(`line-remember:v1:${epoch}`).digest();
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url');
}

export function encodeRememberToken(user: RememberedLineUser): string {
  const payload = Buffer.from(
    JSON.stringify({ u: user.lineUserId, n: user.lineDisplayName, e: user.expiresAt })
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function decodeRememberToken(token: string, now = Date.now()): RememberedLineUser | null {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payload = token.slice(0, dot);
  const signature = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = Buffer.from(sign(payload), 'base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(signature, expected)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof data.u !== 'string' || data.u.length === 0 || data.u.length > 128) return null;
    if (typeof data.e !== 'number' || data.e <= now) return null;
    return {
      lineUserId: data.u,
      lineDisplayName: typeof data.n === 'string' ? data.n.slice(0, 100) : '',
      expiresAt: data.e
    };
  } catch {
    return null;
  }
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const cachedOnRequest = new WeakMap<Request, RememberedLineUser | null>();

/** The LINE user this phone was remembered as, or null. */
export function getRememberedLineUser(req: Request): RememberedLineUser | null {
  if (cachedOnRequest.has(req)) return cachedOnRequest.get(req) ?? null;
  let user: RememberedLineUser | null = null;
  if (getRememberDays() > 0) {
    const token = readCookie(req, LINE_REMEMBER_COOKIE);
    if (token) {
      try {
        user = decodeRememberToken(token);
      } catch {
        user = null;
      }
    }
  }
  cachedOnRequest.set(req, user);
  return user;
}

export function rememberLineUser(
  res: Response,
  profile: { userId: string; displayName: string },
  now = Date.now()
): void {
  const days = getRememberDays();
  if (days <= 0) return;
  const maxAge = days * 24 * 60 * 60 * 1000;
  const token = encodeRememberToken({
    lineUserId: profile.userId,
    lineDisplayName: profile.displayName,
    expiresAt: now + maxAge
  });
  res.cookie(LINE_REMEMBER_COOKIE, token, {
    path: '/',
    secure: isSecureCookie(),
    httpOnly: true,
    sameSite: 'lax',
    maxAge
  });
  res.cookie(LINE_REMEMBER_HINT_COOKIE, '1', {
    path: '/',
    secure: isSecureCookie(),
    httpOnly: false,
    sameSite: 'lax',
    maxAge
  });
}

export function forgetLineUser(res: Response): void {
  res.clearCookie(LINE_REMEMBER_COOKIE, { path: '/', secure: isSecureCookie(), httpOnly: true, sameSite: 'lax' });
  res.clearCookie(LINE_REMEMBER_HINT_COOKIE, { path: '/', secure: isSecureCookie(), sameSite: 'lax' });
}

/**
 * Paths a remembered phone uses on every scan. With a valid remember cookie
 * they skip the session store entirely: no read, and no rolling-cookie write.
 */
// '/clock-in' is the page itself: its HTML never reads the session.
const REMEMBERED_FAST_PATHS = new Set(['/api/line/clock-in', '/clock-in', '/clock-in/']);

export function isRememberedLineFastPath(req: Request): boolean {
  if (!REMEMBERED_FAST_PATHS.has(req.path)) return false;
  return getRememberedLineUser(req) !== null;
}
