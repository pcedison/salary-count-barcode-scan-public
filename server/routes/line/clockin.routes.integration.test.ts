import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupAdminSession } from '../../session';
import { createJsonTestServer, jsonRequest } from '../../test-utils/http-test-server';
import { getTaiwanDateTimeParts } from '../scan-helpers';

const TEST_LINE_SESSION_HEADER = 'x-test-line-session';

const lineState = vi.hoisted(() => ({
  lineUserId: 'U1234567890TEST',
  employee: {
    id: 9,
    name: '離職測試員工',
    department: '測試部',
    active: false
  } as Record<string, any>
}));

const storageMock = vi.hoisted(() => ({
  getEmployeeByLineUserId: vi.fn(async (lineUserId: string) =>
    lineUserId === lineState.lineUserId ? lineState.employee : undefined
  ),
  getTemporaryAttendanceByLineUserAndDate: vi.fn(async (): Promise<Array<Record<string, any>>> => []),
  getAllHolidays: vi.fn(async (): Promise<Array<Record<string, any>>> => []),
  getTaiwanHolidays: vi.fn(async (): Promise<Array<Record<string, any>>> => []),
  updateTemporaryAttendance: vi.fn(async (id: number, patch: Record<string, any>) => ({ id, ...patch })),
  createTemporaryAttendance: vi.fn(async (attendance: Record<string, any>) => ({ id: 500, ...attendance }))
}));

vi.mock('../../storage', () => ({
  storage: storageMock
}));

vi.mock('../../services/line.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/line.service')>()),
  sendClockInNotification: vi.fn(async () => undefined)
}));

let registerLineClockInRoutes: typeof import('./clockin.routes').registerLineClockInRoutes;

beforeAll(async () => {
  ({ registerLineClockInRoutes } = await import('./clockin.routes'));
});

beforeEach(() => {
  process.env.NODE_ENV = 'test';
  process.env.LINE_LOGIN_CHANNEL_ID = 'line-channel-id';
  process.env.LINE_LOGIN_CHANNEL_SECRET = 'line-channel-secret';
  process.env.LINE_LOGIN_CALLBACK_URL = 'https://example.com/api/line/callback';
  process.env.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN = 'line-access-token';
  process.env.LINE_MESSAGING_CHANNEL_SECRET = 'line-messaging-secret';
  lineState.employee = {
    id: 9,
    name: '離職測試員工',
    department: '測試部',
    active: false
  };
  vi.clearAllMocks();
});

afterEach(() => {
  delete process.env.LINE_LOGIN_CHANNEL_ID;
  delete process.env.LINE_LOGIN_CHANNEL_SECRET;
  delete process.env.LINE_LOGIN_CALLBACK_URL;
  delete process.env.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN;
  delete process.env.LINE_MESSAGING_CHANNEL_SECRET;
});

async function startServer() {
  return createJsonTestServer(registerLineClockInRoutes, {
    setupApp: async (app) => {
      setupAdminSession(app);
      app.use((req, _res, next) => {
        if (req.headers[TEST_LINE_SESSION_HEADER] === 'true') {
          req.session.lineAuth = {
            lineUserId: lineState.lineUserId,
            lineDisplayName: 'Line Tester',
            authenticatedAt: Date.now()
          };
        }
        next();
      });
    }
  });
}

async function clockIn(baseUrl: string) {
  return jsonRequest<{ success: boolean; action: string }>(baseUrl, '/api/line/clock-in', {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TEST_LINE_SESSION_HEADER]: 'true' },
    body: JSON.stringify({ lineUserId: lineState.lineUserId })
  });
}

function todayKey(): string {
  return getTaiwanDateTimeParts().dateKey;
}

describe('line clock-in on a 假日出勤 day', () => {
  beforeEach(() => {
    lineState.employee = { id: 9, name: '加班員工', department: '測試部', active: true };
    // Thursday 2026-11-26 10:00 in Taiwan; only Date is faked so the HTTP server keeps working
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-26T02:00:00.000Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('marks a Saturday clock-in as 假日出勤 without any 假日設定 entry', async () => {
    vi.setSystemTime(new Date('2026-11-28T02:00:00.000Z'));
    const server = await startServer();
    try {
      await clockIn(server.baseUrl);
      expect(storageMock.createTemporaryAttendance).toHaveBeenCalledWith(
        expect.objectContaining({ date: '2026/11/28', isHoliday: true, holidayType: 'worked' })
      );
    } finally {
      await server.close();
    }
  });

  it('leaves a 補班 Saturday clock-in unmarked', async () => {
    vi.setSystemTime(new Date('2026-11-28T02:00:00.000Z'));
    storageMock.getTaiwanHolidays.mockResolvedValueOnce([
      { year: 2026, holidayDate: '2026-11-28', holidayName: '補行上班', isHoliday: false }
    ]);
    const server = await startServer();
    try {
      await clockIn(server.baseUrl);
      const created = storageMock.createTemporaryAttendance.mock.calls[0]?.[0];
      expect(created).toMatchObject({ date: '2026/11/28', isHoliday: false });
      expect(created).not.toHaveProperty('holidayType');
    } finally {
      await server.close();
    }
  });

  it('marks a new clock-in as 假日出勤 when 假日設定 has an entry for that employee and date', async () => {
    storageMock.getAllHolidays.mockResolvedValueOnce([
      { id: 41, employeeId: 9, date: todayKey(), name: '一般休息日加班', holidayType: 'worked' }
    ]);
    const server = await startServer();
    try {
      const result = await clockIn(server.baseUrl);
      expect(result.response.status).toBe(200);
      expect(result.body.action).toBe('clock-in');
      expect(storageMock.createTemporaryAttendance).toHaveBeenCalledWith(
        expect.objectContaining({ employeeId: 9, isHoliday: true, holidayType: 'worked' })
      );
    } finally {
      await server.close();
    }
  });

  it('keeps an ordinary clock-in unmarked when another employee has the entry', async () => {
    storageMock.getAllHolidays.mockResolvedValueOnce([
      { id: 42, employeeId: 10, date: todayKey(), name: '一般休息日加班', holidayType: 'worked' }
    ]);
    const server = await startServer();
    try {
      await clockIn(server.baseUrl);
      const created = storageMock.createTemporaryAttendance.mock.calls[0]?.[0];
      expect(created).toMatchObject({ employeeId: 9, isHoliday: false });
      expect(created).not.toHaveProperty('holidayType');
    } finally {
      await server.close();
    }
  });

  it('turns the 08:00–17:00 placeholder into the real clock-in instead of adding a second row', async () => {
    storageMock.getTemporaryAttendanceByLineUserAndDate.mockResolvedValueOnce([
      {
        id: 77,
        employeeId: 9,
        date: todayKey(),
        clockIn: '08:00',
        clockOut: '17:00',
        isHoliday: true,
        isBarcodeScanned: false,
        holidayId: 41,
        holidayType: 'worked'
      }
    ]);
    const server = await startServer();
    try {
      const result = await clockIn(server.baseUrl);
      expect(result.body.action).toBe('clock-in');
      expect(storageMock.createTemporaryAttendance).not.toHaveBeenCalled();
      expect(storageMock.updateTemporaryAttendance).toHaveBeenCalledWith(
        77,
        expect.objectContaining({ clockOut: '', isBarcodeScanned: true, holidayId: null, holidayType: 'worked' })
      );
    } finally {
      await server.close();
    }
  });
});

describe('line clock-in routes integration', () => {
  it('rejects inactive employees without writing attendance', async () => {
    const server = await createJsonTestServer(registerLineClockInRoutes, {
      setupApp: async (app) => {
        setupAdminSession(app);
        app.use((req, _res, next) => {
          if (req.headers[TEST_LINE_SESSION_HEADER] === 'true') {
            req.session.lineAuth = {
              lineUserId: lineState.lineUserId,
              lineDisplayName: 'Line Tester',
              authenticatedAt: Date.now()
            };
          }

          next();
        });
      }
    });

    try {
      const result = await jsonRequest<{
        success: boolean;
        code: string;
        error: string;
      }>(server.baseUrl, '/api/line/clock-in', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [TEST_LINE_SESSION_HEADER]: 'true'
        },
        body: JSON.stringify({
          lineUserId: lineState.lineUserId
        })
      });

      expect(result.response.status).toBe(403);
      expect(result.body).toMatchObject({
        success: false,
        code: 'EMPLOYEE_INACTIVE',
        error: 'Inactive employees cannot clock in with LINE.'
      });
      expect(storageMock.createTemporaryAttendance).not.toHaveBeenCalled();
      expect(storageMock.updateTemporaryAttendance).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});

describe('remembered phone and repeat scans', () => {
  beforeEach(() => {
    lineState.employee = { id: 9, name: '常客員工', department: '測試部', active: true };
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-26T02:00:00.000Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.LINE_REMEMBER_DAYS;
  });

  async function rememberedCookie(lineUserId = lineState.lineUserId, expiresAt = Date.now() + 60_000) {
    const { encodeRememberToken } = await import('./remember');
    return `line_rmb=${encodeRememberToken({ lineUserId, lineDisplayName: 'Line Tester', expiresAt })}`;
  }

  async function startFastServer() {
    const { isRememberedLineFastPath } = await import('./remember');
    return createJsonTestServer(registerLineClockInRoutes, {
      setupApp: async (app) => {
        setupAdminSession(app, { skipSession: isRememberedLineFastPath });
        app.use((req, _res, next) => {
          (req as any).__sessionLoaded = Boolean(req.session);
          next();
        });
      }
    });
  }

  it('clocks in with only the remember cookie and no session', async () => {
    const server = await startFastServer();
    try {
      const result = await jsonRequest<{ success: boolean; action: string }>(server.baseUrl, '/api/line/clock-in', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: await rememberedCookie() },
        body: JSON.stringify({})
      });
      expect(result.response.status).toBe(200);
      expect(result.body?.action).toBe('clock-in');
      expect(result.response.headers.getSetCookie().some((c) => c.startsWith('employee_salary_admin.sid'))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('refuses a tampered, expired or switched-off remember cookie', async () => {
    const server = await startFastServer();
    try {
      const good = await rememberedCookie();
      const tampered = good.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
      const expired = await rememberedCookie(lineState.lineUserId, Date.now() - 1);
      for (const cookie of [tampered, expired]) {
        const result = await jsonRequest(server.baseUrl, '/api/line/clock-in', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({})
        });
        expect(result.response.status).toBe(401);
      }
      process.env.LINE_REMEMBER_DAYS = '0';
      const off = await jsonRequest(server.baseUrl, '/api/line/clock-in', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: good },
        body: JSON.stringify({})
      });
      expect(off.response.status).toBe(401);
      expect(storageMock.createTemporaryAttendance).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('still refuses an inactive employee with a remembered phone', async () => {
    lineState.employee = { id: 9, name: '離職員工', department: '測試部', active: false };
    const server = await startFastServer();
    try {
      const result = await jsonRequest(server.baseUrl, '/api/line/clock-in', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: await rememberedCookie() },
        body: JSON.stringify({})
      });
      expect(result.response.status).toBe(403);
      expect(storageMock.createTemporaryAttendance).not.toHaveBeenCalled();
      expect(storageMock.updateTemporaryAttendance).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('does not clock out when the same person scans again within two minutes', async () => {
    storageMock.getTemporaryAttendanceByLineUserAndDate.mockResolvedValue([
      { id: 77, employeeId: 9, date: '2026/11/26', clockIn: '09:59', clockOut: '' }
    ]);
    const server = await startServer();
    try {
      const result = await clockIn(server.baseUrl);
      expect(result.body).toMatchObject({ success: true, duplicate: true, action: 'clock-in' });
      expect(storageMock.updateTemporaryAttendance).not.toHaveBeenCalled();
    } finally {
      storageMock.getTemporaryAttendanceByLineUserAndDate.mockReset();
      storageMock.getTemporaryAttendanceByLineUserAndDate.mockImplementation(async () => []);
      await server.close();
    }
  });

  it('clocks out normally once the two minutes have passed', async () => {
    storageMock.getTemporaryAttendanceByLineUserAndDate.mockResolvedValue([
      { id: 77, employeeId: 9, date: '2026/11/26', clockIn: '09:57', clockOut: '' }
    ]);
    const server = await startServer();
    try {
      const result = await clockIn(server.baseUrl);
      expect(result.body).toMatchObject({ success: true, action: 'clock-out' });
      expect(storageMock.updateTemporaryAttendance).toHaveBeenCalledWith(77, { clockOut: '10:00' });
    } finally {
      storageMock.getTemporaryAttendanceByLineUserAndDate.mockReset();
      storageMock.getTemporaryAttendanceByLineUserAndDate.mockImplementation(async () => []);
      await server.close();
    }
  });
});

describe('reading today\'s rows by LINE account', () => {
  beforeEach(() => {
    lineState.employee = { id: 9, name: '員工', department: '測試部', active: true };
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-26T02:00:00.000Z') });
  });
  afterEach(() => vi.useRealTimers());

  it('ignores rows that belong to another employee', async () => {
    storageMock.getTemporaryAttendanceByLineUserAndDate.mockResolvedValueOnce([
      { id: 88, employeeId: 10, date: '2026/11/26', clockIn: '08:00', clockOut: '' }
    ]);
    const server = await startServer();
    try {
      const result = await clockIn(server.baseUrl);
      expect(result.body).toMatchObject({ success: true, action: 'clock-in' });
      expect(storageMock.updateTemporaryAttendance).not.toHaveBeenCalled();
      expect(storageMock.createTemporaryAttendance).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  });
});

describe('temporary speed logging', () => {
  beforeEach(() => {
    lineState.employee = { id: 9, name: '員工', department: '測試部', active: true };
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-26T02:00:00.000Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.CLOCKIN_TIMING_LOG;
  });

  it('sends no Server-Timing header while the switch is off', async () => {
    const server = await startServer();
    try {
      const result = await clockIn(server.baseUrl);
      expect(result.body).toMatchObject({ success: true });
      expect(result.response.headers.get('server-timing')).toBeNull();
    } finally {
      await server.close();
    }
  });

  it('reports read, write and total milliseconds when switched on, with the same clock-in result', async () => {
    process.env.CLOCKIN_TIMING_LOG = 'on';
    const server = await startServer();
    try {
      const result = await clockIn(server.baseUrl);
      expect(result.body).toMatchObject({ success: true, action: 'clock-in' });
      const header = result.response.headers.get('server-timing') ?? '';
      expect(header).toMatch(/auth;dur=[\d.]+/);
      expect(header).toMatch(/read;dur=[\d.]+/);
      expect(header).toMatch(/write;dur=[\d.]+/);
      expect(header).toMatch(/total;dur=[\d.]+/);
      expect(storageMock.createTemporaryAttendance).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  });
});
