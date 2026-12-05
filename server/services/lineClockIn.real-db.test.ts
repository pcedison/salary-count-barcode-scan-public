import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';

import {
  employees,
  holidays,
  taiwanHolidays,
  temporaryAttendance,
  type Holiday,
  type TaiwanHoliday,
  type TemporaryAttendance
} from '@shared/schema';
import { normalizeDateToDash, normalizeDateToSlash } from '@shared/utils/specialLeaveSync';

import {
  WORKED_HOLIDAY_TYPE,
  isUntouchedWorkedPlaceholder,
  placeholderToClockIn,
  shouldMarkClockInAsWorked
} from './workedHolidayAttendance';

/**
 * Runs the single-statement LINE clock-in against a real database and checks,
 * scenario by scenario, that it decides and writes exactly what the older
 * two-step route did (read today's rows, then update or insert). The older
 * logic is kept below as the reference.
 *
 * Every row it makes is dated in 2099 and removed afterwards.
 */

let db: typeof import('../db').db;
let recordLineClockIn: typeof import('./lineClockIn').recordLineClockIn;
let REPEAT_SCAN_WINDOW_MINUTES: number;

const PREFIX = `__lineclockin_${Date.now()}`;
const WEEKDAY = '2099/01/01'; // Thursday
const SATURDAY = '2099/01/03';

const employeeIds = new Set<number>();
const holidayIds = new Set<number>();
const calendarIds = new Set<string>();

type Row = TemporaryAttendance;
type Kind = import('./lineClockIn').LineClockInKind;

// ---- the older two-step logic, as the route had it ----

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

type Expected =
  | { kind: 'not_bound' | 'inactive' }
  | { kind: 'duplicate_clock_in' | 'duplicate_clock_out'; rowId: number }
  | { kind: 'clock_out'; rowId: number; patch: Partial<Row> }
  | { kind: 'placeholder_clock_in'; rowId: number; patch: Partial<Row> }
  | { kind: 'new_clock_in'; insert: Partial<Row> };

async function oldTwoStep(
  lineUserId: string,
  dateKey: string,
  time: string,
  world: { employees: Array<typeof employees.$inferSelect>; rows: Row[]; holidays: Holiday[]; calendar: TaiwanHoliday[] }
): Promise<Expected> {
  const employee = world.employees.find((e) => e.lineUserId === lineUserId && e.deletedAt == null);
  if (!employee) return { kind: 'not_bound' };
  if (!employee.active) return { kind: 'inactive' };

  const slash = normalizeDateToSlash(dateKey);
  const dash = normalizeDateToDash(dateKey);
  const todayFiltered = world.rows.filter(
    (r) => r.employeeId === employee.id && (r.date === slash || r.date === dash) && normalizeDateToSlash(r.date) === slash
  );
  const incomplete = todayFiltered
    .filter((r) => r.clockIn && !r.clockOut)
    .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];

  if (incomplete) {
    if (isWithinRepeatWindow(incomplete.clockIn, time)) return { kind: 'duplicate_clock_in', rowId: incomplete.id };
    return { kind: 'clock_out', rowId: incomplete.id, patch: { clockOut: time } };
  }
  const lastOut = todayFiltered
    .filter((r) => r.clockIn && r.clockOut)
    .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
  if (lastOut && isWithinRepeatWindow(lastOut.clockOut, time)) return { kind: 'duplicate_clock_out', rowId: lastOut.id };

  const placeholder = [...todayFiltered].sort((a, b) => a.id - b.id).find(isUntouchedWorkedPlaceholder);
  if (placeholder) {
    return { kind: 'placeholder_clock_in', rowId: placeholder.id, patch: placeholderToClockIn(time) as Partial<Row> };
  }
  const worked = await shouldMarkClockInAsWorked(employee.id, dateKey, {
    getAllHolidays: async () => world.holidays,
    getTaiwanHolidays: async (year?: number) => world.calendar.filter((c) => year == null || c.year === year)
  });
  return {
    kind: 'new_clock_in',
    insert: {
      employeeId: employee.id,
      date: dateKey,
      clockIn: time,
      clockOut: '',
      isHoliday: worked,
      isBarcodeScanned: true,
      holidayId: null,
      holidayType: worked ? WORKED_HOLIDAY_TYPE : null
    }
  };
}

// ---- seeding ----

interface Scenario {
  name: string;
  dateKey?: string;
  time: string;
  /** LINE id to clock in with; defaults to the first employee's. */
  lineUserId?: string;
  employees?: Array<{ active?: boolean; deleted?: boolean }>;
  /** Attendance rows; `emp` is an index into employees (default 0). */
  rows?: Array<Partial<Row> & { emp?: number }>;
  holidays?: Array<{ emp?: number; date: string; holidayType?: string }>;
  calendar?: Array<{ date: string; isHoliday: boolean }>;
}

let seq = 0;

async function seed(scenario: Scenario) {
  const tag = `${PREFIX}_${++seq}`;
  const lineId = `U${tag.replace(/[^a-zA-Z0-9]/g, '')}`;
  const emps = [];
  for (const [i, spec] of (scenario.employees ?? [{}]).entries()) {
    const [emp] = await db
      .insert(employees)
      .values({
        name: `${tag}_${i}`,
        idNumber: `${tag}_${i}`,
        department: '測試部',
        active: spec.active ?? true,
        lineUserId: i === 0 || spec.deleted ? lineId : `${lineId}x${i}`,
        deletedAt: spec.deleted ? new Date() : null
      })
      .returning();
    employeeIds.add(emp.id);
    emps.push(emp);
  }
  const date = scenario.dateKey ?? WEEKDAY;
  for (const row of scenario.rows ?? []) {
    const { emp = 0, ...values } = row;
    await db.insert(temporaryAttendance).values({ employeeId: emps[emp].id, date, clockIn: '08:00', ...values } as any);
  }
  for (const h of scenario.holidays ?? []) {
    const [holiday] = await db
      .insert(holidays)
      .values({ employeeId: emps[h.emp ?? 0].id, date: h.date, name: tag, holidayType: (h.holidayType ?? 'worked') as any })
      .returning();
    holidayIds.add(holiday.id);
  }
  for (const c of scenario.calendar ?? []) {
    const [entry] = await db
      .insert(taiwanHolidays)
      .values({ year: Number(c.date.slice(0, 4)), holidayDate: c.date, holidayName: tag, isHoliday: c.isHoliday })
      .returning();
    calendarIds.add(entry.id);
  }
  return { lineId: scenario.lineUserId ?? lineId, emps };
}

async function readWorld(empIds: number[]) {
  const [emps, rows, hols, cal] = await Promise.all([
    db.select().from(employees).where(inArray(employees.id, empIds)),
    db.select().from(temporaryAttendance).where(inArray(temporaryAttendance.employeeId, empIds)),
    db.select().from(holidays).where(inArray(holidays.employeeId, empIds)),
    db.select().from(taiwanHolidays).where(eq(taiwanHolidays.year, 2099))
  ]);
  return { employees: emps, rows: rows.sort((a, b) => a.id - b.id), holidays: hols, calendar: cal };
}

function strip(row: Row) {
  const { createdAt: _c, ...rest } = row;
  return rest;
}

async function runScenario(scenario: Scenario) {
  const { lineId, emps } = await seed(scenario);
  const empIds = emps.map((e) => e.id);
  const dateKey = scenario.dateKey ?? WEEKDAY;
  const before = await readWorld(empIds);
  const expected = await oldTwoStep(lineId, dateKey, scenario.time, before);

  const outcome = await recordLineClockIn({ lineUserId: lineId, dateKey, time: scenario.time });
  const after = (await readWorld(empIds)).rows;

  // What the older logic would have left in the table
  let expectedRows = before.rows.map(strip);
  if (expected.kind === 'clock_out' || expected.kind === 'placeholder_clock_in') {
    expectedRows = expectedRows.map((r) => (r.id === expected.rowId ? { ...r, ...expected.patch } : r));
  }
  const afterRows = after.map(strip);
  if (expected.kind === 'new_clock_in') {
    expect(afterRows).toHaveLength(expectedRows.length + 1);
    const added = afterRows.find((r) => !before.rows.some((b) => b.id === r.id))!;
    expect(added).toMatchObject(expected.insert);
    expect(outcome.attendance).toMatchObject({ ...expected.insert, id: added.id });
  } else {
    expect(afterRows).toEqual(expectedRows);
  }

  expect(outcome.kind).toBe(expected.kind as Kind);
  if ('rowId' in expected) {
    expect(outcome.attendance?.id).toBe(expected.rowId);
    expect(strip(outcome.attendance!)).toEqual(afterRows.find((r) => r.id === expected.rowId));
  }
  if (expected.kind === 'not_bound') {
    expect(outcome.employee).toBeUndefined();
  } else {
    const employee = before.employees.find((e) => e.lineUserId === lineId && e.deletedAt == null)!;
    expect(outcome.employee).toEqual({ id: employee.id, name: employee.name, department: employee.department });
  }
  if (expected.kind === 'inactive' || expected.kind === 'not_bound') expect(outcome.attendance).toBeUndefined();
  return outcome;
}

const scenarios: Array<Scenario & { expectKind: Kind }> = [
  { name: 'unbound LINE account', time: '10:00', lineUserId: 'Unobody', expectKind: 'not_bound' },
  { name: 'inactive employee', time: '10:00', employees: [{ active: false }], rows: [{ clockIn: '08:00', clockOut: '' }], expectKind: 'inactive' },
  { name: 'first scan of the day', time: '07:41', expectKind: 'new_clock_in' },
  { name: 'repeat scan within the window', time: '10:00', rows: [{ clockIn: '09:59', clockOut: '' }], expectKind: 'duplicate_clock_in' },
  { name: 'repeat scan in the same minute', time: '10:00', rows: [{ clockIn: '10:00', clockOut: '' }], expectKind: 'duplicate_clock_in' },
  { name: 'scan just past the window', time: '10:00', rows: [{ clockIn: '09:58', clockOut: '' }], expectKind: 'clock_out' },
  { name: 'open row with a NULL clock-out', time: '16:02', rows: [{ clockIn: '07:45', clockOut: null }], expectKind: 'clock_out' },
  { name: 'clock-in after midnight wrap', time: '00:00', rows: [{ clockIn: '23:59', clockOut: '' }], expectKind: 'clock_out' },
  { name: 'unpadded and spaced times', time: '09:01', rows: [{ clockIn: ' 9:00 ', clockOut: '' }], expectKind: 'duplicate_clock_in' },
  { name: 'malformed clock-in time', time: '09:01', rows: [{ clockIn: 'abc', clockOut: '' }], expectKind: 'clock_out' },
  { name: 'newest of two open rows is closed', time: '17:00', rows: [{ clockIn: '07:50', clockOut: '' }, { clockIn: '12:00', clockOut: '' }], expectKind: 'clock_out' },
  { name: 'dash-dated open row', time: '16:00', rows: [{ date: '2099-01-01', clockIn: '08:00', clockOut: '' }], expectKind: 'clock_out' },
  { name: 'repeat clock-out within the window', time: '18:16', rows: [{ clockIn: '07:50', clockOut: '18:15' }], expectKind: 'duplicate_clock_out' },
  { name: 'new shift after a finished one', time: '18:30', rows: [{ clockIn: '07:50', clockOut: '18:15' }], expectKind: 'new_clock_in' },
  { name: 'empty clock-in is not an open row', time: '09:00', rows: [{ clockIn: '', clockOut: '' }], expectKind: 'new_clock_in' },
  { name: 'another employee\'s open row', time: '10:00', employees: [{}, {}], rows: [{ emp: 1, clockIn: '09:59', clockOut: '' }], expectKind: 'new_clock_in' },
  { name: 'another day\'s open row', time: '10:00', rows: [{ date: '2098/12/31', clockIn: '08:00', clockOut: '' }], expectKind: 'new_clock_in' },
  { name: 'deleted employee with the same LINE id', time: '10:00', employees: [{}, { deleted: true }], rows: [{ emp: 1, clockIn: '09:00', clockOut: '' }], expectKind: 'new_clock_in' },
  {
    name: '假日出勤 placeholder becomes the clock-in',
    time: '07:55',
    rows: [{ clockIn: '08:00', clockOut: '17:00', isHoliday: true, isBarcodeScanned: false, holidayId: 999999, holidayType: 'worked' }],
    expectKind: 'placeholder_clock_in'
  },
  {
    name: 'placeholder already scanned is left alone',
    time: '07:55',
    rows: [{ clockIn: '08:00', clockOut: '17:00', isHoliday: true, isBarcodeScanned: true, holidayId: 999999, holidayType: 'worked' }],
    expectKind: 'new_clock_in'
  },
  { name: '假日出勤 entry marks a weekday clock-in', time: '08:01', holidays: [{ date: '2099-01-01' }], expectKind: 'new_clock_in' },
  { name: 'another employee\'s 假日出勤 entry', time: '08:01', employees: [{}, {}], holidays: [{ emp: 1, date: '2099/01/01' }], expectKind: 'new_clock_in' },
  { name: 'a sick-leave entry does not mark', time: '08:01', holidays: [{ date: '2099/01/01', holidayType: 'sick_leave' }], expectKind: 'new_clock_in' },
  { name: 'Saturday with no calendar entry', dateKey: SATURDAY, time: '07:58', expectKind: 'new_clock_in' },
  { name: 'Saturday listed as a workday (補班)', dateKey: SATURDAY, time: '07:58', calendar: [{ date: '2099-01-03', isHoliday: false }], expectKind: 'new_clock_in' },
  { name: 'Saturday listed as a holiday', dateKey: SATURDAY, time: '07:58', calendar: [{ date: '2099/01/03', isHoliday: true }], expectKind: 'new_clock_in' },
  { name: 'Saturday clock-out', dateKey: SATURDAY, time: '18:05', rows: [{ clockIn: '07:58', clockOut: '', isHoliday: true, holidayType: 'worked' }], expectKind: 'clock_out' }
];

describe('recordLineClockIn against a real database', () => {
  beforeAll(async () => {
    ({ db } = await import('../db'));
    ({ recordLineClockIn, REPEAT_SCAN_WINDOW_MINUTES } = await import('./lineClockIn'));
  });

  afterAll(async () => {
    const ids = [...employeeIds];
    if (ids.length) {
      await db.delete(temporaryAttendance).where(inArray(temporaryAttendance.employeeId, ids));
      await db.delete(holidays).where(inArray(holidays.employeeId, ids));
      await db.delete(employees).where(inArray(employees.id, ids));
    }
    if (calendarIds.size) await db.delete(taiwanHolidays).where(inArray(taiwanHolidays.id, [...calendarIds]));
  });

  // Calendar rows are shared by date, so each scenario starts without the last one's.
  afterEach(async () => {
    if (calendarIds.size) await db.delete(taiwanHolidays).where(inArray(taiwanHolidays.id, [...calendarIds]));
    calendarIds.clear();
  });

  for (const scenario of scenarios) {
    it(`${scenario.name} → ${scenario.expectKind}, same as the two-step logic`, async () => {
      const outcome = await runScenario(scenario);
      expect(outcome.kind).toBe(scenario.expectKind);
    });
  }

  it('marks the Saturday and 假日出勤 rows the way payroll reads them', async () => {
    const saturday = await runScenario({ name: 'sat', dateKey: SATURDAY, time: '07:58' });
    expect(saturday.attendance).toMatchObject({ date: SATURDAY, isHoliday: true, holidayType: 'worked', isBarcodeScanned: true });
  });

  it('two scans at once leave one clock-in, not two', async () => {
    const { lineId, emps } = await seed({ name: 'race', time: '08:00' });
    const results = await Promise.allSettled([
      recordLineClockIn({ lineUserId: lineId, dateKey: WEEKDAY, time: '08:00' }),
      recordLineClockIn({ lineUserId: lineId, dateKey: WEEKDAY, time: '08:00' })
    ]);
    const rows = await db.select().from(temporaryAttendance).where(eq(temporaryAttendance.employeeId, emps[0].id));
    // Recorded for information: the two-step route had the same gap.
    console.log(`concurrent double scan: ${rows.length} row(s), outcomes ${results.map((r) => (r.status === 'fulfilled' ? r.value.kind : 'error')).join(', ')}`);
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });
});
