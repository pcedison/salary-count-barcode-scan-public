import { describe, expect, it } from 'vitest';

import { AUTO_CLOCK_IN_KEY, canAutoClockIn, markAutoClockInUsed } from './autoClockInGuard';

function fakeWindow(navType: string | null, legacyType?: number, storageThrows = false) {
  const store = new Map<string, string>();
  const sessionStorage = {
    getItem: (k: string) => {
      if (storageThrows) throw new Error('blocked');
      return store.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (storageThrows) throw new Error('blocked');
      store.set(k, v);
    }
  } as unknown as Storage;
  const performance = {
    getEntriesByType: () => (navType === null ? [] : [{ type: navType }]),
    navigation: legacyType === undefined ? undefined : { type: legacyType }
  } as unknown as Performance;
  return { win: { performance, sessionStorage }, store };
}

describe('canAutoClockIn', () => {
  it('allows a fresh open once per window', () => {
    const { win, store } = fakeWindow('navigate');
    expect(canAutoClockIn(win)).toBe(true);
    markAutoClockInUsed(win);
    expect(store.has(AUTO_CLOCK_IN_KEY)).toBe(true);
    expect(canAutoClockIn(win)).toBe(false);
  });

  it('never auto clocks in on a reload or a back/forward restore', () => {
    expect(canAutoClockIn(fakeWindow('reload').win)).toBe(false);
    expect(canAutoClockIn(fakeWindow('back_forward').win)).toBe(false);
    expect(canAutoClockIn(fakeWindow('prerender').win)).toBe(false);
  });

  it('falls back to the legacy navigation type', () => {
    expect(canAutoClockIn(fakeWindow(null, 1).win)).toBe(false);
    expect(canAutoClockIn(fakeWindow(null, 2).win)).toBe(false);
    expect(canAutoClockIn(fakeWindow(null, 0).win)).toBe(true);
  });

  it('still blocks reloads when sessionStorage is unavailable', () => {
    expect(canAutoClockIn(fakeWindow('navigate', undefined, true).win)).toBe(true);
    expect(canAutoClockIn(fakeWindow('reload', undefined, true).win)).toBe(false);
    expect(() => markAutoClockInUsed(fakeWindow('navigate', undefined, true).win)).not.toThrow();
  });
});
