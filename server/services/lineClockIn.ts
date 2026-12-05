import { sql } from 'drizzle-orm';

import type { TemporaryAttendance } from '@shared/schema';
import { normalizeDateToDash, normalizeDateToSlash } from '@shared/utils/specialLeaveSync';

import { db } from '../db';
import { WORKED_HOLIDAY_TYPE, isSaturday } from './workedHolidayAttendance';

/**
 * One LINE clock-in in a single database statement.
 *
 * Every statement costs a round trip of about 40 ms from Cloud Run in Taiwan to
 * the database in Tokyo. The clock-in used to read first (employee, today's
 * rows, holiday calendar) and then write, which is two round trips. This
 * statement reads and writes in one, and makes exactly the decisions the
 * two-step version made:
 *
 * - no employee bound to the LINE account -> not_bound, nothing written;
 * - employee inactive -> inactive, nothing written;
 * - an open clock-in today (clock-in, no clock-out; the newest one):
 *     scanned again within the repeat window of its clock-in -> duplicate, nothing written;
 *     otherwise -> its clock-out is set;
 * - no open clock-in, and the newest finished row's clock-out is within the
 *   repeat window -> duplicate clock-out, nothing written;
 * - an untouched 假日出勤 placeholder (08:00–17:00 from 假日設定) -> it becomes
 *   the real clock-in;
 * - otherwise a new clock-in row, marked 假日出勤 when the employee has a
 *   假日出勤 entry that day, or the day is a Saturday the calendar for that
 *   year does not list as a workday.
 *
 * The decision rules are covered by lineClockIn.realdb tests that run the
 * same scenarios through the older two-step logic and compare the outcome.
 */

export const REPEAT_SCAN_WINDOW_MINUTES = 2;

const PLACEHOLDER_CLOCK_IN = '08:00';
const PLACEHOLDER_CLOCK_OUT = '17:00';

export type LineClockInKind =
  | 'not_bound'
  | 'inactive'
  | 'duplicate_clock_in'
  | 'duplicate_clock_out'
  | 'clock_out'
  | 'placeholder_clock_in'
  | 'new_clock_in';

export interface LineClockInInput {
  lineUserId: string;
  /** Taiwan date, YYYY/MM/DD. */
  dateKey: string;
  /** Taiwan time, HH:MM. */
  time: string;
}

export interface LineClockInOutcome {
  kind: LineClockInKind;
  employee?: { id: number; name: string; department: string | null };
  /** The row written, or for a duplicate the row already recorded. */
  attendance?: TemporaryAttendance;
}

type Executor = Pick<typeof db, 'execute'>;

function minutesOfDay(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function toDate(value: unknown): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return value;
  // timestamp without time zone, read the way drizzle reads it (as UTC)
  const text = String(value);
  return new Date(/[zZ]|[+-]\d{2}(:?\d{2})?$/.test(text) ? text : `${text.replace(' ', 'T')}Z`);
}

function toAttendance(row: Record<string, unknown>): TemporaryAttendance | undefined {
  if (row.att_id == null) return undefined;
  return {
    id: Number(row.att_id),
    employeeId: row.att_employee_id == null ? null : Number(row.att_employee_id),
    date: String(row.att_date),
    clockIn: String(row.att_clock_in),
    clockOut: row.att_clock_out == null ? null : String(row.att_clock_out),
    isHoliday: row.att_is_holiday == null ? null : Boolean(row.att_is_holiday),
    isBarcodeScanned: row.att_is_barcode_scanned == null ? null : Boolean(row.att_is_barcode_scanned),
    holidayId: row.att_holiday_id == null ? null : Number(row.att_holiday_id),
    holidayType: row.att_holiday_type == null ? null : String(row.att_holiday_type),
    createdAt: toDate(row.att_created_at)
  } as TemporaryAttendance;
}

export async function recordLineClockIn(
  input: LineClockInInput,
  executor: Executor = db
): Promise<LineClockInOutcome> {
  const slashDate = normalizeDateToSlash(input.dateKey);
  const dashDate = normalizeDateToDash(input.dateKey);
  const now = minutesOfDay(input.time);
  const yearMatch = /^(\d{4})/.exec(slashDate);
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const saturday = isSaturday(slashDate);

  // Minutes of a stored HH:MM, NULL when it is not one (same rule as minutesOfDay).
  const minutes = (column: ReturnType<typeof sql.raw>) => sql`(
    CASE WHEN regexp_replace(${column}, '^\\s+|\\s+$', '', 'g') ~ '^[0-9]{1,2}:[0-9]{2}$'
      THEN split_part(regexp_replace(${column}, '^\\s+|\\s+$', '', 'g'), ':', 1)::int * 60
         + split_part(regexp_replace(${column}, '^\\s+|\\s+$', '', 'g'), ':', 2)::int
    END)`;
  // A repeat: the earlier time is now, or less than the window before it.
  const withinWindow = (column: ReturnType<typeof sql.raw>) =>
    sql`(${now}::int IS NOT NULL AND ${minutes(column)} IS NOT NULL
      AND ${now}::int - ${minutes(column)} >= 0
      AND ${now}::int - ${minutes(column)} < ${REPEAT_SCAN_WINDOW_MINUTES})`;

  const result = await executor.execute(sql`
    WITH emp AS (
      SELECT id, name, department, active
      FROM employees
      WHERE line_user_id = ${input.lineUserId} AND deleted_at IS NULL
      ORDER BY id
      LIMIT 1
    ),
    today AS (
      SELECT t.*
      FROM temporary_attendance t
      JOIN emp ON t.employee_id = emp.id
      WHERE t.date IN (${slashDate}, ${dashDate})
    ),
    open_row AS (
      SELECT * FROM today
      WHERE clock_in IS NOT NULL AND clock_in <> '' AND (clock_out IS NULL OR clock_out = '')
      ORDER BY id DESC
      LIMIT 1
    ),
    last_out AS (
      SELECT * FROM today
      WHERE clock_in IS NOT NULL AND clock_in <> '' AND clock_out IS NOT NULL AND clock_out <> ''
      ORDER BY id DESC
      LIMIT 1
    ),
    placeholder AS (
      SELECT * FROM today
      WHERE holiday_type = ${WORKED_HOLIDAY_TYPE}
        AND holiday_id IS NOT NULL
        AND COALESCE(is_barcode_scanned, false) = false
        AND clock_in = ${PLACEHOLDER_CLOCK_IN}
        AND clock_out = ${PLACEHOLDER_CLOCK_OUT}
      ORDER BY id
      LIMIT 1
    ),
    decision AS (
      SELECT CASE
        WHEN NOT EXISTS (SELECT 1 FROM emp) THEN 'not_bound'
        WHEN NOT COALESCE((SELECT active FROM emp), false) THEN 'inactive'
        WHEN EXISTS (SELECT 1 FROM open_row)
          THEN CASE WHEN (SELECT ${withinWindow(sql.raw('clock_in'))} FROM open_row)
            THEN 'duplicate_clock_in' ELSE 'clock_out' END
        WHEN EXISTS (SELECT 1 FROM last_out)
          AND (SELECT ${withinWindow(sql.raw('clock_out'))} FROM last_out) THEN 'duplicate_clock_out'
        WHEN EXISTS (SELECT 1 FROM placeholder) THEN 'placeholder_clock_in'
        ELSE 'new_clock_in'
      END AS kind
    ),
    worked AS (
      SELECT (
        EXISTS (
          SELECT 1 FROM holidays h, emp
          WHERE h.holiday_type = ${WORKED_HOLIDAY_TYPE}
            AND h.employee_id = emp.id
            AND replace(h.date, '-', '/') = ${slashDate}
        )
        OR (
          ${saturday}::boolean
          AND NOT EXISTS (
            SELECT 1 FROM taiwan_holidays th
            WHERE th.year = ${year}::int
              AND th.is_holiday = false
              AND replace(th.holiday_date, '-', '/') = ${slashDate}
          )
        )
      ) AS v
    ),
    set_clock_out AS (
      UPDATE temporary_attendance
      SET clock_out = ${input.time}
      WHERE id = (SELECT id FROM open_row)
        AND (SELECT kind FROM decision) = 'clock_out'
      RETURNING *
    ),
    fill_placeholder AS (
      UPDATE temporary_attendance
      SET clock_in = ${input.time},
          clock_out = '',
          is_barcode_scanned = true,
          holiday_id = NULL,
          is_holiday = true,
          holiday_type = ${WORKED_HOLIDAY_TYPE}
      WHERE id = (SELECT id FROM placeholder)
        AND (SELECT kind FROM decision) = 'placeholder_clock_in'
      RETURNING *
    ),
    new_row AS (
      INSERT INTO temporary_attendance
        (employee_id, date, clock_in, clock_out, is_holiday, is_barcode_scanned, holiday_type)
      SELECT emp.id, ${input.dateKey}, ${input.time}, '', worked.v, true,
             CASE WHEN worked.v THEN ${WORKED_HOLIDAY_TYPE} END
      FROM emp, worked, decision
      WHERE decision.kind = 'new_clock_in'
      RETURNING *
    ),
    outcome AS (
      SELECT * FROM set_clock_out
      UNION ALL SELECT * FROM fill_placeholder
      UNION ALL SELECT * FROM new_row
      UNION ALL SELECT * FROM open_row WHERE (SELECT kind FROM decision) = 'duplicate_clock_in'
      UNION ALL SELECT * FROM last_out WHERE (SELECT kind FROM decision) = 'duplicate_clock_out'
    )
    SELECT
      decision.kind,
      emp.id AS emp_id,
      emp.name AS emp_name,
      emp.department AS emp_department,
      outcome.id AS att_id,
      outcome.employee_id AS att_employee_id,
      outcome.date AS att_date,
      outcome.clock_in AS att_clock_in,
      outcome.clock_out AS att_clock_out,
      outcome.is_holiday AS att_is_holiday,
      outcome.is_barcode_scanned AS att_is_barcode_scanned,
      outcome.holiday_id AS att_holiday_id,
      outcome.holiday_type AS att_holiday_type,
      outcome.created_at AS att_created_at
    FROM decision
    LEFT JOIN emp ON true
    LEFT JOIN outcome ON true
  `);

  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<
    Record<string, unknown>
  >;
  const row = rows[0];
  if (!row) throw new Error('LINE clock-in statement returned no row');

  const kind = row.kind as LineClockInKind;
  const employee =
    row.emp_id == null
      ? undefined
      : {
          id: Number(row.emp_id),
          name: String(row.emp_name),
          department: row.emp_department == null ? null : String(row.emp_department)
        };
  return { kind, employee, attendance: toAttendance(row) };
}
