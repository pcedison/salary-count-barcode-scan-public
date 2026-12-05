import type { Express } from 'express';

import { lineClockInLimiter } from '../../middleware/rateLimiter';
import { handleRouteError } from '../route-helpers';
import { getTaiwanDateTimeParts } from '../scan-helpers';
import { sendClockInNotification } from '../../services/line.service';
import { REPEAT_SCAN_WINDOW_MINUTES, recordLineClockIn } from '../../services/lineClockIn';
import { log, requireLineSession, ensureConfigured, assertAuthorizedLineUser } from './shared';
import { ClockInTimer, registerClockInTimingRoute } from './clockin-timing';
import { getRememberedLineUser } from './remember';

export function registerLineClockInRoutes(app: Express): void {
  registerClockInTimingRoute(app);

  app.post('/api/line/clock-in', lineClockInLimiter, async (req, res) => {
    const timer = new ClockInTimer();
    if (!ensureConfigured(res)) return;
    const lineSession = requireLineSession(req, res);
    if (!lineSession) return;
    if (!assertAuthorizedLineUser(req, res, lineSession, req.body?.lineUserId)) return;
    const remembered = !req.session?.lineAuth && !req.session?.lineTemp && getRememberedLineUser(req) !== null;
    timer.mark('auth');

    try {
      // Use client-captured timestamp when available to avoid recording delay
      // caused by liff.init() + LINE API round-trips. Validate: not in future,
      // within 5 minutes of server time (handles network delay + LIFF init).
      const { clientTimestamp } = req.body as { clientTimestamp?: string };
      let clockBase = new Date();
      if (clientTimestamp) {
        const clientTime = new Date(clientTimestamp);
        const diffMs = clockBase.getTime() - clientTime.getTime();
        if (!Number.isNaN(clientTime.getTime()) && diffMs >= 0 && diffMs <= 5 * 60 * 1000) {
          clockBase = clientTime;
        }
      }
      const { dateKey, time, timestamp } = getTaiwanDateTimeParts(clockBase);

      // One statement reads today's rows and writes the clock-in, so the
      // clock-in costs one database round trip (see services/lineClockIn.ts).
      const outcome = await recordLineClockIn({ lineUserId: lineSession.lineUserId, dateKey, time });
      timer.mark('db');

      if (outcome.kind === 'not_bound' || !outcome.employee) {
        return res.status(404).json({
          success: false,
          code: 'LINE_EMPLOYEE_NOT_BOUND',
          error: 'This LINE account is not bound to an employee.'
        });
      }
      if (outcome.kind === 'inactive') {
        return res.status(403).json({
          success: false,
          code: 'EMPLOYEE_INACTIVE',
          error: 'Inactive employees cannot clock in with LINE.'
        });
      }
      const employee = outcome.employee;
      const attendance = outcome.attendance;
      const trigger = req.body?.trigger === 'auto' || req.body?.trigger === 'button' ? req.body.trigger : 'unknown';
      // One line per clock-in, so a record nobody remembers making can be traced
      // to the page that sent it (auto on open, or a button press).
      log.info(
        `LINE clock-in recorded ${JSON.stringify({ employeeId: employee.id, result: outcome.kind, time, trigger, remembered })}`
      );

      // A second scan within a couple of minutes is almost always the same
      // person scanning twice (or the page reloading), not a real clock-out
      // or a new clock-in. Answer with what was already recorded.
      if (outcome.kind === 'duplicate_clock_in' || outcome.kind === 'duplicate_clock_out') {
        const action = outcome.kind === 'duplicate_clock_in' ? 'clock-in' : 'clock-out';
        timer.finish(res, { action, duplicate: true, remembered });
        return res.json({
          success: true,
          duplicate: true,
          action,
          employeeName: employee.name,
          department: employee.department,
          clockTime: String(action === 'clock-in' ? attendance?.clockIn : attendance?.clockOut),
          timestamp,
          attendance
        });
      }

      const isClockIn = outcome.kind !== 'clock_out';

      timer.finish(res, { action: isClockIn ? 'clock-in' : 'clock-out', duplicate: false, remembered });

      sendClockInNotification(lineSession.lineUserId, employee.name, time, isClockIn).catch((err) =>
        log.warn('Failed to send LINE clock-in notification', err)
      );

      return res.json({
        success: true,
        action: isClockIn ? 'clock-in' : 'clock-out',
        employeeName: employee.name,
        department: employee.department,
        clockTime: time,
        timestamp,
        attendance
      });
    } catch (err) {
      log.error('LINE clock-in request failed', err);
      return handleRouteError(err, res);
    }
  });
}

export { REPEAT_SCAN_WINDOW_MINUTES };
