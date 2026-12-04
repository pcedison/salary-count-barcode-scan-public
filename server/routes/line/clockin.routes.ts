import type { Express } from 'express';

import { normalizeDateToSlash } from '@shared/utils/specialLeaveSync';

import { lineClockInLimiter } from '../../middleware/rateLimiter';
import { storage } from '../../storage';
import { handleRouteError } from '../route-helpers';
import { getTaiwanDateTimeParts } from '../scan-helpers';
import { sendClockInNotification } from '../../services/line.service';
import {
  WORKED_HOLIDAY_TYPE,
  isUntouchedWorkedPlaceholder,
  placeholderToClockIn,
  shouldMarkClockInAsWorked
} from '../../services/workedHolidayAttendance';
import { log, requireLineSession, ensureConfigured, assertAuthorizedLineUser } from './shared';
import { prefetchHolidayCalendar, settle, unwrap } from './clockin-prefetch';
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

      // Each database query costs tens of milliseconds, so the three reads a
      // clock-in needs start together: the employee, today's attendance rows
      // for this LINE account, and the holiday calendar a new clock-in may
      // need. Nothing is written until the employee has been checked.
      const holidayPrefetch = prefetchHolidayCalendar(dateKey);
      const recordsPrefetch = settle(
        storage.getTemporaryAttendanceByLineUserAndDate(lineSession.lineUserId, dateKey)
      );

      const employee = await storage.getEmployeeByLineUserId(lineSession.lineUserId);
      if (!employee) {
        return res.status(404).json({
          success: false,
          code: 'LINE_EMPLOYEE_NOT_BOUND',
          error: 'This LINE account is not bound to an employee.'
        });
      }
      if (!employee.active) {
        return res.status(403).json({
          success: false,
          code: 'EMPLOYEE_INACTIVE',
          error: 'Inactive employees cannot clock in with LINE.'
        });
      }

      const todayRecords = (await unwrap(recordsPrefetch)).filter((record) => record.employeeId === employee.id);
      timer.mark('read');
      const normalizedDateKey = normalizeDateToSlash(dateKey);
      const todayFiltered = todayRecords.filter(
        (record) => normalizeDateToSlash(record.date) === normalizedDateKey
      );
      const incomplete = todayFiltered
        .filter((record) => record.clockIn && !record.clockOut)
        .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];

      // A second scan within a couple of minutes is almost always the same
      // person scanning twice (or the page reloading), not a real clock-out
      // or a new clock-in. Answer with what was already recorded.
      const repeat = findRepeatScan(todayFiltered, incomplete, time);
      if (repeat) {
        timer.finish(res, { action: repeat.action, duplicate: true, remembered });
        return res.json({
          success: true,
          duplicate: true,
          action: repeat.action,
          employeeName: employee.name,
          department: employee.department,
          clockTime: repeat.clockTime,
          timestamp,
          attendance: repeat.record
        });
      }

      let attendance;
      let isClockIn: boolean;

      if (incomplete) {
        attendance = await storage.updateTemporaryAttendance(incomplete.id, { clockOut: time });
        isClockIn = false;
      } else {
        const workedPlaceholder = todayFiltered.find(isUntouchedWorkedPlaceholder);
        if (workedPlaceholder) {
          attendance = await storage.updateTemporaryAttendance(workedPlaceholder.id, placeholderToClockIn(time));
        } else {
          const workedHoliday = await shouldMarkClockInAsWorked(employee.id, dateKey, holidayPrefetch);
          attendance = await storage.createTemporaryAttendance({
            employeeId: employee.id,
            date: dateKey,
            clockIn: time,
            clockOut: '',
            isHoliday: workedHoliday,
            isBarcodeScanned: true,
            ...(workedHoliday ? { holidayType: WORKED_HOLIDAY_TYPE } : {})
          });
        }
        isClockIn = true;
      }

      timer.mark('write');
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

export const REPEAT_SCAN_WINDOW_MINUTES = 2;

function minutesOfDay(value: string | null | undefined): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec((value ?? '').trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function isWithinRepeatWindow(earlier: string | null | undefined, now: string): boolean {
  const a = minutesOfDay(earlier);
  const b = minutesOfDay(now);
  if (a === null || b === null) return false;
  const diff = b - a;
  return diff >= 0 && diff < REPEAT_SCAN_WINDOW_MINUTES;
}

type TodayRecord = { id: number; clockIn?: string | null; clockOut?: string | null };

export function findRepeatScan<T extends TodayRecord>(
  todayRecords: T[],
  incomplete: T | undefined,
  time: string
): { action: 'clock-in' | 'clock-out'; clockTime: string; record: T } | null {
  if (incomplete) {
    return isWithinRepeatWindow(incomplete.clockIn, time)
      ? { action: 'clock-in', clockTime: String(incomplete.clockIn), record: incomplete }
      : null;
  }
  const lastOut = todayRecords
    .filter((record) => record.clockIn && record.clockOut)
    .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
  if (lastOut && isWithinRepeatWindow(lastOut.clockOut, time)) {
    return { action: 'clock-out', clockTime: String(lastOut.clockOut), record: lastOut };
  }
  return null;
}
