import { describe, expect, it } from 'vitest';

import { collectClockInTiming, parseServerTotal } from './clockInTiming';

describe('parseServerTotal', () => {
  it('reads the total entry', () => {
    expect(parseServerTotal('auth;dur=0.4, read;dur=101.2, write;dur=98.0, total;dur=199.9')).toBe(199.9);
    expect(parseServerTotal(null)).toBeUndefined();
    expect(parseServerTotal('read;dur=5')).toBeUndefined();
  });
});

describe('collectClockInTiming', () => {
  it('adds page and asset numbers from the browser', () => {
    const perf = {
      getEntriesByType: (type: string) =>
        type === 'navigation'
          ? [{ responseEnd: 150, domContentLoadedEventEnd: 300, transferSize: 900 }]
          : [
              { name: 'https://x/assets/a.js', transferSize: 0 },
              { name: 'https://x/assets/b.css', transferSize: 2048 },
              { name: 'https://x/api/settings', transferSize: 300 }
            ]
    } as unknown as Pick<Performance, 'getEntriesByType'>;
    const report = collectClockInTiming(
      { flow: 'remembered', clockInSentMs: 320, clockInDoneMs: 540, serverTotalMs: 200 },
      perf
    );
    expect(report).toMatchObject({
      htmlMs: 150,
      domReadyMs: 300,
      pageBytes: 900,
      assetCount: 2,
      assetBytes: 2048,
      cachedAssetCount: 1,
      clockInDoneMs: 540
    });
  });
});
