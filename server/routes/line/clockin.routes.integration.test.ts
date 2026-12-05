import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupAdminSession } from '../../session';
import { createJsonTestServer, jsonRequest } from '../../test-utils/http-test-server';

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

type Outcome = import('../../services/lineClockIn').LineClockInOutcome;

const clockInMock = vi.hoisted(() => ({
  // Default: the bound employee gets a new clock-in row; inactive and unbound
  // accounts get the outcome the single statement returns for them.
  recordLineClockIn: vi.fn(async (input: { lineUserId: string; dateKey: string; time: string }): Promise<Outcome> => {
    if (input.lineUserId !== lineState.lineUserId) return { kind: 'not_bound' };
    const employee = { id: lineState.employee.id, name: lineState.employee.name, department: lineState.employee.department };
    if (!lineState.employee.active) return { kind: 'inactive', employee };
    return {
      kind: 'new_clock_in',
      employee,
      attendance: { id: 500, employeeId: employee.id, date: input.dateKey, clockIn: input.time, clockOut: '' } as Outcome['attendance']
    };
  })
}));

vi.mock('../../services/lineClockIn', () => ({
  REPEAT_SCAN_WINDOW_MINUTES: 2,
  recordLineClockIn: clockInMock.recordLineClockIn
}));

// The clock-in route no longer reads storage; other modules on the import path still do.
vi.mock('../../storage', () => ({ storage: {} }));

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

describe('answering each clock-in outcome', () => {
  beforeEach(() => {
    lineState.employee = { id: 9, name: '加班員工', department: '測試部', active: true };
    // Thursday 2026-11-26 10:00 in Taiwan; only Date is faked so the HTTP server keeps working
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-26T02:00:00.000Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const employee = { id: 9, name: '加班員工', department: '測試部' };

  it('passes the LINE account and the Taiwan date and time to the single statement', async () => {
    const server = await startServer();
    try {
      await clockIn(server.baseUrl);
      expect(clockInMock.recordLineClockIn).toHaveBeenCalledWith({
        lineUserId: lineState.lineUserId,
        dateKey: '2026/11/26',
        time: '10:00'
      });
    } finally {
      await server.close();
    }
  });

  it('answers a new clock-in, a filled placeholder and a clock-out', async () => {
    const server = await startServer();
    try {
      const fresh = await clockIn(server.baseUrl);
      expect(fresh.body).toMatchObject({ success: true, action: 'clock-in', employeeName: '加班員工', clockTime: '10:00' });

      clockInMock.recordLineClockIn.mockResolvedValueOnce({
        kind: 'placeholder_clock_in',
        employee,
        attendance: { id: 77, clockIn: '10:00', clockOut: '', holidayType: 'worked' } as Outcome['attendance']
      });
      const placeholder = await clockIn(server.baseUrl);
      expect(placeholder.body).toMatchObject({ success: true, action: 'clock-in', attendance: { id: 77 } });

      clockInMock.recordLineClockIn.mockResolvedValueOnce({
        kind: 'clock_out',
        employee,
        attendance: { id: 77, clockIn: '08:00', clockOut: '10:00' } as Outcome['attendance']
      });
      const out = await clockIn(server.baseUrl);
      expect(out.body).toMatchObject({ success: true, action: 'clock-out', clockTime: '10:00' });
      expect(out.body).not.toHaveProperty('duplicate');
    } finally {
      await server.close();
    }
  });

  it('answers a repeat scan with the time already recorded', async () => {
    const server = await startServer();
    try {
      clockInMock.recordLineClockIn.mockResolvedValueOnce({
        kind: 'duplicate_clock_in',
        employee,
        attendance: { id: 77, clockIn: '09:59', clockOut: '' } as Outcome['attendance']
      });
      const repeatIn = await clockIn(server.baseUrl);
      expect(repeatIn.body).toMatchObject({ success: true, duplicate: true, action: 'clock-in', clockTime: '09:59' });

      clockInMock.recordLineClockIn.mockResolvedValueOnce({
        kind: 'duplicate_clock_out',
        employee,
        attendance: { id: 78, clockIn: '08:00', clockOut: '09:59' } as Outcome['attendance']
      });
      const repeatOut = await clockIn(server.baseUrl);
      expect(repeatOut.body).toMatchObject({ success: true, duplicate: true, action: 'clock-out', clockTime: '09:59' });
    } finally {
      await server.close();
    }
  });

  it('answers 404 when the LINE account is not bound', async () => {
    clockInMock.recordLineClockIn.mockResolvedValueOnce({ kind: 'not_bound' });
    const server = await startServer();
    try {
      const result = await clockIn(server.baseUrl);
      expect(result.response.status).toBe(404);
      expect(result.body).toMatchObject({ success: false, code: 'LINE_EMPLOYEE_NOT_BOUND' });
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
      expect(clockInMock.recordLineClockIn).not.toHaveBeenCalled();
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

  it('reports database and total milliseconds when switched on, with the same clock-in result', async () => {
    process.env.CLOCKIN_TIMING_LOG = 'on';
    const server = await startServer();
    try {
      const result = await clockIn(server.baseUrl);
      expect(result.body).toMatchObject({ success: true, action: 'clock-in' });
      const header = result.response.headers.get('server-timing') ?? '';
      expect(header).toMatch(/auth;dur=[\d.]+/);
      expect(header).toMatch(/db;dur=[\d.]+/);
      expect(header).toMatch(/total;dur=[\d.]+/);
      expect(clockInMock.recordLineClockIn).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  });
});
