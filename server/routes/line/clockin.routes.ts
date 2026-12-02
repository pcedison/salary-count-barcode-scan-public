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
import {
  forgetCachedEmployeeId,
  getCachedEmployeeId,
  prefetchHolidayCalendar,
  rememberEmployeeId,
  settle,
  unwrap
} from './clockin-prefetch';

export function registerLineClockInRoutes(app: Express): void {
  app.post('/api/line/clock-in', lineClockInLimiter, async (req, res) => {
    if (!ensureConfigured(res)) return;
    const lineSession = requireLineSession(req, res);
    if (!lineSession) return;
    if (!assertAuthorizedLineUser(req, res, lineSession, req.body?.lineUserId)) return;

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

      // Each database round trip costs tens of milliseconds, so independent
      // reads start together: the employee lookup, the holiday calendar a new
      // clock-in may need, and (when this LINE user's employee id is already
      // known) today's attendance rows. Nothing is written until the employee
      // has been checked.
      const holidayPrefetch = prefetchHolidayCalendar(dateKey);
      const cachedEmployeeId = getCachedEmployeeId(lineSession.lineUserId);
      const speculativeRecords = cachedEmployeeId === undefined
        ? undefined
        : settle(storage.getTemporaryAttendanceByEmployeeAndDate(cachedEmployeeId, dateKey));

      const employee = await storage.getEmployeeByLineUserId(lineSession.lineUserId);
      if (!employee) {
        forgetCachedEmployeeId(lineSession.lineUserId);
        return res.status(404).json({
          success: false,
          code: 'LINE_EMPLOYEE_NOT_BOUND',
          error: 'This LINE account is not bound to an employee.'
        });
      }
      if (!employee.active) {
        forgetCachedEmployeeId(lineSession.lineUserId);
        return res.status(403).json({
          success: false,
          code: 'EMPLOYEE_INACTIVE',
          error: 'Inactive employees cannot clock in with LINE.'
        });
      }
      rememberEmployeeId(lineSession.lineUserId, employee.id);

      const todayRecords = speculativeRecords && cachedEmployeeId === employee.id
        ? await unwrap(speculativeRecords)
        : await storage.getTemporaryAttendanceByEmployeeAndDate(employee.id, dateKey);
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
