/**
 * 用瀏覽器自己的計時（Navigation Timing / Resource Timing）量打卡速度，
 * 不靠體感。數字送到 /api/line/clock-in-timing 記在伺服器 log，
 * 不含 LINE 帳號、姓名等個人資料。
 */
export type ClockInFlow = 'remembered' | 'manual' | 'liff';

export interface ClockInTimingInput {
  flow: ClockInFlow;
  action?: 'clock-in' | 'clock-out';
  duplicate?: boolean;
  clockInSentMs: number;
  clockInDoneMs: number;
  serverTotalMs?: number;
}

export interface ClockInTimingReport extends ClockInTimingInput {
  htmlMs?: number;
  domReadyMs?: number;
  pageBytes?: number;
  assetBytes?: number;
  assetCount?: number;
  cachedAssetCount?: number;
}

/** Server-Timing 標頭裡的 total（毫秒），沒有就回 undefined。 */
export function parseServerTotal(header: string | null): number | undefined {
  if (!header) return undefined;
  const match = /(?:^|,)\s*total;dur=([\d.]+)/.exec(header);
  return match ? Number(match[1]) : undefined;
}

export function collectClockInTiming(
  input: ClockInTimingInput,
  perf: Pick<Performance, 'getEntriesByType'> | undefined = typeof performance === 'undefined' ? undefined : performance
): ClockInTimingReport {
  const report: ClockInTimingReport = { ...input };
  if (!perf) return report;
  const nav = perf.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  if (nav) {
    report.htmlMs = nav.responseEnd;
    report.domReadyMs = nav.domContentLoadedEventEnd || undefined;
    report.pageBytes = nav.transferSize;
  }
  const assets = (perf.getEntriesByType('resource') as PerformanceResourceTiming[]).filter((entry) =>
    /\/assets\//.test(entry.name)
  );
  report.assetCount = assets.length;
  report.assetBytes = assets.reduce((sum, entry) => sum + (entry.transferSize || 0), 0);
  report.cachedAssetCount = assets.filter((entry) => entry.transferSize === 0).length;
  return report;
}

export function sendClockInTiming(report: ClockInTimingReport): void {
  try {
    const body = JSON.stringify(report);
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      navigator.sendBeacon('/api/line/clock-in-timing', new Blob([body], { type: 'application/json' }));
      return;
    }
    void fetch('/api/line/clock-in-timing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true
    }).catch(() => undefined);
  } catch {
    // 量測失敗不能影響打卡
  }
}
