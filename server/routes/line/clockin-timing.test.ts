import { describe, expect, it } from 'vitest';

import { sanitizeClientTiming } from './clockin-timing';

describe('sanitizeClientTiming', () => {
  it('keeps only known numeric fields, flow and action', () => {
    expect(
      sanitizeClientTiming({
        htmlMs: 120.4,
        clockInDoneMs: 480,
        serverTotalMs: 210,
        flow: 'remembered',
        action: 'clock-in',
        duplicate: false,
        lineUserId: 'U123',
        name: '王小明'
      })
    ).toEqual({ htmlMs: 120, clockInDoneMs: 480, serverTotalMs: 210, flow: 'remembered', action: 'clock-in', duplicate: false });
  });

  it('drops negative, huge or non-numeric values and unknown flows', () => {
    expect(sanitizeClientTiming({ htmlMs: -1, domReadyMs: 1e12, clockInSentMs: '5', flow: 'other' })).toBeNull();
    expect(sanitizeClientTiming(null)).toBeNull();
  });
});
