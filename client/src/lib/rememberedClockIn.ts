import { parseServerTotal } from './clockInTiming';

export interface RememberedClockInResult {
  action: 'clock-in' | 'clock-out';
  employeeName: string;
  clockTime: string;
  department?: string;
  duplicate?: boolean;
  /** performance.now() 量的送出與收到時間（毫秒，從開啟網頁算起） */
  sentMs?: number;
  doneMs?: number;
  serverTotalMs?: number;
}

/**
 * 記住的手機直接打卡。伺服器以簽章 cookie 認出 LINE 帳號；
 * 回 401（沒記住）、404（沒綁定）、403（停用）或任何錯誤都回傳 null，
 * 讓頁面走原本的 LINE 登入流程，不會卡住員工。
 */
/** 這支手機是否被記住（只看提示 cookie，真正的身分 cookie 頁面讀不到）。 */
export function hasRememberHint(cookieString: string = typeof document === 'undefined' ? '' : document.cookie): boolean {
  return cookieString.split(';').some((part) => part.trim() === 'line_rmb_hint=1');
}

export async function tryRememberedClockIn(
  clientTimestamp: string,
  fetchImpl: typeof fetch = fetch,
  trigger: 'auto' | 'button' = 'auto'
): Promise<RememberedClockInResult | null> {
  const now = () => (typeof performance === 'undefined' ? Date.now() : performance.now());
  try {
    const sentMs = now();
    const res = await fetchImpl('/api/line/clock-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientTimestamp, trigger }),
      credentials: 'include'
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.success) return null;
    return {
      action: data.action,
      employeeName: data.employeeName,
      clockTime: data.clockTime,
      department: data.department,
      duplicate: data.duplicate === true,
      sentMs,
      doneMs: now(),
      serverTotalMs: parseServerTotal(res.headers.get('server-timing'))
    };
  } catch {
    return null;
  }
}
