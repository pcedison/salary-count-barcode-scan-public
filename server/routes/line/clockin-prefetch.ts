import type { WorkedHolidayAttendanceStore } from '../../services/workedHolidayAttendance';
import { isSaturday } from '../../services/workedHolidayAttendance';
import { storage } from '../../storage';

/**
 * Helpers that let POST /api/line/clock-in start its independent database reads
 * at the same time instead of one after another. Each read is a round trip of
 * tens of milliseconds to the database, so overlapping them is most of what a
 * clock-in costs on the server.
 *
 * Nothing here writes, and nothing here decides anything: the route still
 * checks the employee before it uses a single row.
 */

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Starts a promise now and keeps its outcome, so an unused rejection is never unhandled. */
export function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

export async function unwrap<T>(settled: Promise<Settled<T>>): Promise<T> {
  const outcome = await settled;
  if (outcome.ok) return outcome.value;
  throw outcome.error;
}

type HolidayCalendar = Pick<WorkedHolidayAttendanceStore, 'getAllHolidays' | 'getTaiwanHolidays'>;

/**
 * Starts reading the holiday calendar a brand-new clock-in may need. The
 * government calendar is only read on a Saturday, the only day it can change
 * the outcome. Reads that fail surface when (and only if) they are awaited.
 */
export function prefetchHolidayCalendar(dateKey: string): HolidayCalendar {
  const allHolidays = settle(storage.getAllHolidays());
  const saturday = isSaturday(dateKey);
  const taiwanByYear = new Map<number | undefined, Promise<Settled<Awaited<ReturnType<typeof storage.getTaiwanHolidays>>>>>();
  const yearMatch = /^(\d{4})/.exec(dateKey);
  if (saturday && yearMatch) {
    const year = Number(yearMatch[1]);
    taiwanByYear.set(year, settle(storage.getTaiwanHolidays(year)));
  }

  return {
    getAllHolidays: () => unwrap(allHolidays),
    getTaiwanHolidays: (year?: number) => {
      const started = taiwanByYear.get(year);
      return started ? unwrap(started) : storage.getTaiwanHolidays(year);
    }
  };
}

/**
 * LINE user id → employee id, remembered after a successful lookup so the next
 * clock-in can read today's attendance rows while the employee row is still
 * being fetched. The cached id is only a hint: the route uses the rows only
 * when the fresh employee lookup returns the same id and an active employee.
 */
const EMPLOYEE_ID_CACHE_LIMIT = 500;
const employeeIdByLineUser = new Map<string, number>();

export function getCachedEmployeeId(lineUserId: string): number | undefined {
  return employeeIdByLineUser.get(lineUserId);
}

export function rememberEmployeeId(lineUserId: string, employeeId: number): void {
  if (employeeIdByLineUser.get(lineUserId) === employeeId) return;
  if (employeeIdByLineUser.size >= EMPLOYEE_ID_CACHE_LIMIT) {
    const oldest = employeeIdByLineUser.keys().next().value;
    if (oldest !== undefined) employeeIdByLineUser.delete(oldest);
  }
  employeeIdByLineUser.set(lineUserId, employeeId);
}

export function forgetCachedEmployeeId(lineUserId: string): void {
  employeeIdByLineUser.delete(lineUserId);
}

/** For tests. */
export function resetClockInPrefetchCache(): void {
  employeeIdByLineUser.clear();
}
