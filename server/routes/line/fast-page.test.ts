import { createHash } from 'crypto';
import express from 'express';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { FAST_PAGE_CSP, FAST_PAGE_HTML, registerFastClockInPage } from './fast-page';
import { encodeRememberToken, LINE_REMEMBER_COOKIE } from './remember';

function buildApp() {
  const app = express();
  registerFastClockInPage(app);
  app.get('*', (_req, res) => res.send('FULL_APP'));
  return app;
}


let server: ReturnType<ReturnType<typeof express>['listen']>;
let base = '';
beforeAll(async () => {
  const app = buildApp();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function get(path: string, cookie?: string) {
  const res = await fetch(base + path, { headers: cookie ? { Cookie: cookie } : {} });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

describe('fast clock-in page', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.SESSION_SECRET = 'test-secret-for-fast-page-0123456789abcdef';
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  function rememberedCookie() {
    const token = encodeRememberToken({
      lineUserId: 'U-test',
      lineDisplayName: 'Tester',
      expiresAt: Date.now() + 60_000
    });
    return `${LINE_REMEMBER_COOKIE}=${encodeURIComponent(token)}`;
  }

  it('serves the small page to a remembered phone, uncached, with its own CSP', async () => {
    const res = await get('/clock-in', rememberedCookie());
    expect(res.status).toBe(200);
    expect(res.text).toBe(FAST_PAGE_HTML);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toBe(FAST_PAGE_CSP);
    expect(Buffer.byteLength(FAST_PAGE_HTML)).toBeLessThan(4096);
  });

  it('allows exactly the inline script it carries', () => {
    const script = /<script>([\s\S]*)<\/script>/.exec(FAST_PAGE_HTML)?.[1] ?? '';
    const hash = createHash('sha256').update(script, 'utf8').digest('base64');
    expect(FAST_PAGE_CSP).toContain(`'sha256-${hash}'`);
    expect(FAST_PAGE_CSP).toMatch(/script-src 'sha256-[^']+'(;|$)/);
  });

  it('falls through to the full app without a valid cookie, or with ?full=1', async () => {
    expect((await get('/clock-in')).text).toBe('FULL_APP');
    expect((await get('/clock-in', `${LINE_REMEMBER_COOKIE}=forged`)).text).toBe('FULL_APP');
    expect((await get('/clock-in?full=1', rememberedCookie())).text).toBe('FULL_APP');
    expect((await get('/attendance', rememberedCookie())).text).toBe('FULL_APP');
  });

  it('only posts the clock-in from the page script; opening the page writes nothing', () => {
    expect(FAST_PAGE_HTML).toContain("fetch('/api/line/clock-in',{method:'POST'");
    expect(FAST_PAGE_HTML).toContain("location.replace('/clock-in?full=1')");
  });
});
