import type { Express, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';

import { log } from './shared';

/**
 * Objective timing for LINE clock-in, so speed is judged by numbers rather
 * than by how fast it feels.
 *
 * Server side: every successful clock-in sends a Server-Timing header and
 * logs one "clock-in timing" line with the milliseconds spent reading,
 * writing and in total. Client side: the clock-in page posts the browser's
 * own Navigation Timing numbers to /api/line/clock-in-timing, which logs
 * them. Neither carries a LINE id, a name or anything else about the person.
 */

/**
 * Temporary speed logging is off unless CLOCKIN_TIMING_LOG=on. When off, no
 * Server-Timing header is sent, the page therefore sends no timing, and the
 * timing endpoint logs nothing. Turning it on or off changes no clock-in.
 */
export function isClockInTimingEnabled(): boolean {
  return (process.env.CLOCKIN_TIMING_LOG ?? '').trim().toLowerCase() === 'on';
}

export class ClockInTimer {
  private readonly startedAt = process.hrtime.bigint();
  private readonly marks: Array<[string, bigint]> = [];

  mark(name: string): void {
    this.marks.push([name, process.hrtime.bigint()]);
  }

  /** Milliseconds per stage (time since the previous mark) plus the total. */
  stages(): Record<string, number> {
    const result: Record<string, number> = {};
    let previous = this.startedAt;
    for (const [name, at] of this.marks) {
      result[name] = Number(at - previous) / 1e6;
      previous = at;
    }
    result.total = Number(process.hrtime.bigint() - this.startedAt) / 1e6;
    return result;
  }

  /** Sets Server-Timing and logs one line. Call right before sending the response. */
  finish(res: Response, details: Record<string, string | boolean>): void {
    if (!isClockInTimingEnabled()) return;
    const stages = this.stages();
    res.setHeader(
      'Server-Timing',
      Object.entries(stages).map(([name, ms]) => `${name};dur=${ms.toFixed(1)}`).join(', ')
    );
    log.info('clock-in timing', {
      ...Object.fromEntries(Object.entries(stages).map(([name, ms]) => [`${name}Ms`, Math.round(ms)])),
      ...details
    });
  }
}

const TIMING_FIELDS = [
  'htmlMs',
  'domReadyMs',
  'clockInSentMs',
  'clockInDoneMs',
  'serverTotalMs',
  'pageBytes',
  'assetBytes',
  'assetCount',
  'cachedAssetCount'
] as const;
const MAX_VALUE = 10 * 60 * 1000 * 1000;
const FLOWS = new Set(['remembered', 'manual', 'liff']);

const timingLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false
});

export function sanitizeClientTiming(body: unknown): Record<string, number | string | boolean> | null {
  if (!body || typeof body !== 'object') return null;
  const input = body as Record<string, unknown>;
  const output: Record<string, number | string | boolean> = {};
  for (const field of TIMING_FIELDS) {
    const value = input[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_VALUE) {
      output[field] = Math.round(value);
    }
  }
  if (typeof input.flow === 'string' && FLOWS.has(input.flow)) output.flow = input.flow;
  if (typeof input.duplicate === 'boolean') output.duplicate = input.duplicate;
  if (typeof input.action === 'string' && (input.action === 'clock-in' || input.action === 'clock-out')) {
    output.action = input.action;
  }
  return Object.keys(output).length > 0 ? output : null;
}

export function registerClockInTimingRoute(app: Express): void {
  app.post('/api/line/clock-in-timing', timingLimiter, (req: Request, res: Response) => {
    const timing = isClockInTimingEnabled() ? sanitizeClientTiming(req.body) : null;
    if (timing) log.info('clock-in page timing', timing);
    res.status(204).end();
  });
}
