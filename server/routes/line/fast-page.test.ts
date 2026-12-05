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

describe('fast clock-in page script: auto clock-in only on a fresh open', async () => {
  const vm = await import('vm');
  const script = /<script>([\s\S]*)<\/script>/.exec(FAST_PAGE_HTML)?.[1] ?? '';

  function run(opts: { navType: string; stored?: boolean; fetchOk?: boolean }) {
    const els: Record<string, { textContent: string; hidden: boolean; listeners: Record<string, () => void>; addEventListener: (t: string, f: () => void) => void }> = {};
    for (const id of ['t', 'n', 'd', 'c', 's', 'b']) {
      const el = { textContent: '', hidden: id === 'b', listeners: {} as Record<string, () => void>, addEventListener(t: string, f: () => void) { this.listeners[t] = f; } };
      els[id] = el;
    }
    const store = new Map<string, string>();
    if (opts.stored) store.set('line_auto_clockin', '1');
    const posts: Array<{ trigger: string }> = [];
    const replaced: string[] = [];
    const body = { className: '' };
    const sandbox = {
      document: { getElementById: (id: string) => els[id], body },
      performance: { getEntriesByType: () => [{ type: opts.navType }] },
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k)
      },
      location: { replace: (u: string) => replaced.push(u), reload: () => undefined },
      addEventListener: () => undefined,
      fetch: (_u: string, init: { body: string }) => {
        posts.push(JSON.parse(init.body));
        return opts.fetchOk === false
          ? Promise.resolve({ ok: false, json: () => Promise.resolve({}) })
          : Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, action: 'clock-in', employeeName: 'E', clockTime: '08:00' }) });
      },
      Date,
      JSON,
      String
    };
    vm.runInNewContext(script, sandbox);
    return { els, store, posts, replaced, body };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('clocks in by itself on a fresh open and remembers it for this window', async () => {
    const r = run({ navType: 'navigate' });
    await flush();
    expect(r.posts).toEqual([expect.objectContaining({ trigger: 'auto' })]);
    expect(r.store.has('line_auto_clockin')).toBe(true);
    expect(r.els.t.textContent).toBe('上班打卡成功！');
    expect(r.els.b.hidden).toBe(true);
  });

  it.each(['reload', 'back_forward'])('shows the button and sends nothing on %s', async (navType) => {
    const r = run({ navType });
    await flush();
    expect(r.posts).toEqual([]);
    expect(r.els.b.hidden).toBe(false);
    expect(r.els.t.textContent).toBe('要打卡請按下方按鈕');
  });

  it('shows the button when this window already clocked in once', async () => {
    const r = run({ navType: 'navigate', stored: true });
    await flush();
    expect(r.posts).toEqual([]);
    expect(r.els.b.hidden).toBe(false);
    r.els.b.listeners.click();
    await flush();
    expect(r.posts).toEqual([expect.objectContaining({ trigger: 'button' })]);
    expect(r.els.t.textContent).toBe('上班打卡成功！');
  });

  it('on failure forgets the mark and moves to the full app', async () => {
    const r = run({ navType: 'navigate', fetchOk: false });
    await flush();
    await flush();
    expect(r.replaced).toEqual(['/clock-in?full=1']);
    expect(r.store.has('line_auto_clockin')).toBe(false);
  });
});
