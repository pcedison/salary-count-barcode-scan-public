import { describe, expect, it, vi } from 'vitest';

import { hasRememberHint, tryRememberedClockIn } from './rememberedClockIn';

const respond = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

describe('tryRememberedClockIn', () => {
  it('returns the result when the remembered phone clocks in', async () => {
    const fetchImpl = respond(200, { success: true, action: 'clock-in', employeeName: '王小明', clockTime: '08:01' });
    const result = await tryRememberedClockIn('2026-12-02T00:01:00.000Z', fetchImpl as unknown as typeof fetch);
    expect(result).toMatchObject({ action: 'clock-in', employeeName: '王小明', clockTime: '08:01', duplicate: false });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/line/clock-in');
    expect(JSON.parse(String(init.body))).toEqual({ clientTimestamp: '2026-12-02T00:01:00.000Z', trigger: 'auto' });
  });

  it.each([401, 403, 404, 429, 500, 503])('falls back to the LINE login flow on %i', async (status) => {
    const fetchImpl = respond(status, { success: false });
    expect(await tryRememberedClockIn('t', fetchImpl as unknown as typeof fetch)).toBeNull();
  });

  it('falls back when the network fails', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('offline'); });
    expect(await tryRememberedClockIn('t', fetchImpl as unknown as typeof fetch)).toBeNull();
  });
});

describe('hasRememberHint', () => {
  it('reads only the exact hint cookie', () => {
    expect(hasRememberHint('a=1; line_rmb_hint=1')).toBe(true);
    expect(hasRememberHint('line_rmb_hint=1')).toBe(true);
    expect(hasRememberHint('')).toBe(false);
    expect(hasRememberHint('line_rmb_hint=0; x_line_rmb_hint=1')).toBe(false);
  });
});
