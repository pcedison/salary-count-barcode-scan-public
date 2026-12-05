/**
 * 自動打卡只在「這個視窗第一次真的打開打卡頁」時發生一次。
 *
 * LINE 會把打卡視窗留在背景；之後回到 LINE 時，舊視窗可能被重新整理或從記憶體
 * 恢復，頁面再跑一次就會多打一筆卡（12/5 晚上 22:07、23:02、23:15 都是這樣）。
 * 所以重新整理、上一頁／下一頁恢復，或同一個視窗已經自動打過卡時，
 * 只顯示打卡按鈕，由員工自己按。
 *
 * 伺服器上的輕量打卡頁（server/routes/line/fast-page.ts）用同一個規則與同一個 key。
 */
import { AUTO_CLOCK_IN_KEY } from '@shared/autoClockIn';

export { AUTO_CLOCK_IN_KEY };

type GuardWindow = Pick<Window, 'performance' | 'sessionStorage'>;

function navigationType(win: GuardWindow): string | undefined {
  try {
    const entry = win.performance?.getEntriesByType?.('navigation')?.[0] as
      | PerformanceNavigationTiming
      | undefined;
    if (entry?.type) return entry.type;
    // 舊瀏覽器：0 = 一般開啟、1 = 重新整理、2 = 上一頁／下一頁
    const legacy = (win.performance as Performance & { navigation?: { type: number } })?.navigation?.type;
    if (legacy === 1) return 'reload';
    if (legacy === 2) return 'back_forward';
    if (legacy === 0) return 'navigate';
  } catch {
    // 讀不到就當成一般開啟，交給 sessionStorage 判斷
  }
  return undefined;
}

/** 這次載入可以自動打卡嗎？ */
export function canAutoClockIn(win: GuardWindow = window): boolean {
  const type = navigationType(win);
  if (type !== undefined && type !== 'navigate') return false;
  try {
    if (win.sessionStorage.getItem(AUTO_CLOCK_IN_KEY)) return false;
  } catch {
    // 無痕模式等讀不到 sessionStorage：只看載入方式
  }
  return true;
}

/** 送出打卡前記下：這個視窗之後再載入就不會自動打卡。 */
export function markAutoClockInUsed(win: GuardWindow = window): void {
  try {
    win.sessionStorage.setItem(AUTO_CLOCK_IN_KEY, String(Date.now()));
  } catch {
    // 存不了就算了，載入方式的判斷仍然有效
  }
}
