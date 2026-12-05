import { useState, useEffect, useCallback } from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Loader2, CheckCircle2, XCircle, LogIn, UserCheck } from 'lucide-react';
import { apiRequest } from '@/lib/queryClient';
import { hasRememberHint, tryRememberedClockIn } from '@/lib/rememberedClockIn';
import { collectClockInTiming, parseServerTotal, sendClockInTiming } from '@/lib/clockInTiming';
import { canAutoClockIn, markAutoClockInUsed } from '@/lib/autoClockInGuard';

type PageState =
  | 'loading'
  | 'line_not_configured'
  | 'login'
  | 'bind'
  | 'pending'
  | 'ready'
  | 'confirm'
  | 'clocking'
  | 'success'
  | 'error';

interface LineTempData {
  lineUserId: string;
  lineDisplayName: string;
  linePictureUrl?: string;
}

interface ClockInResult {
  action: 'clock-in' | 'clock-out';
  employeeName: string;
  clockTime: string;
  department?: string;
  duplicate?: boolean;
}

const LIFF_ID = import.meta.env.VITE_LIFF_ID;

export default function ClockInPage() {
  const [state, setState] = useState<PageState>('loading');
  const [lineData, setLineData] = useState<LineTempData | null>(null);
  const [idNumber, setIdNumber] = useState('');
  const [employeeName, setEmployeeName] = useState('');
  const [clockResult, setClockResult] = useState<ClockInResult | null>(null);
  const [errorMessage, setErrorMessage] = useState('');

  // 共用打卡邏輯（LIFF 自動觸發與手動按鈕都走這裡）
  // clientTimestamp：掃碼當下由前端捕捉，減少 API 往返造成的記錄延遲
  const performClockIn = useCallback(async (userId: string, clientTimestamp?: string, trigger: 'auto' | 'button' = 'button') => {
    setState('clocking');
    try {
      const body: Record<string, string> = { lineUserId: userId, trigger };
      if (clientTimestamp) body.clientTimestamp = clientTimestamp;
      const sentMs = performance.now();
      const res = await apiRequest('POST', '/api/line/clock-in', body);
      const data = await res.json();
      if (data.success) {
        // 只有伺服器開了測速記錄（回 Server-Timing）才送頁面計時
        const serverTotalMs = parseServerTotal(res.headers.get('server-timing'));
        if (serverTotalMs !== undefined) {
          sendClockInTiming(collectClockInTiming({
            flow: LIFF_ID ? 'liff' : 'manual',
            action: data.action,
            duplicate: data.duplicate === true,
            clockInSentMs: sentMs,
            clockInDoneMs: performance.now(),
            serverTotalMs
          }));
        }
        setClockResult({
          action: data.action,
          employeeName: data.employeeName,
          clockTime: data.clockTime,
          department: data.department,
          duplicate: data.duplicate === true
        });
        setState('success');
      } else {
        setErrorMessage(data.error ?? '打卡失敗，請再試一次');
        setState('error');
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '打卡失敗，請再試一次');
      setState('error');
    }
  }, []);

  // LINE 的內建瀏覽器可能將頁面保留在記憶體中（bfcache）。
  // 當員工第二次掃碼時，LINE 只是把舊頁面帶回前景（不重新載入），
  // 導致 useEffect 不重新執行、打卡請求不發出。
  // pageshow 事件在頁面從 bfcache 恢復時 persisted=true，強制重載修正此問題。
  useEffect(() => {
    const handlePageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        window.location.reload();
      }
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, []);

  // allowAuto：這次可以不按按鈕直接打卡嗎（見 autoClockInGuard）。
  // 員工按了「打卡」按鈕再跑一次時是 true，trigger 記為 button。
  const runClockInFlow = useCallback(async (allowAuto: boolean, trigger: 'auto' | 'button') => {
    // 掃碼當下的時間，給「記住這支手機」的直接打卡用
    const scannedAt = new Date().toISOString();
    {
      try {
        // 0. 這支手機已記住（90 天內登入過 LINE）：不用登入、不用按鈕，直接打卡。
        //    有 LIFF 時也先走這條，省掉下載 LIFF SDK、初始化和向 LINE 驗證的往返。
        //    沒記住、沒綁定或失敗時回到原本流程（LIFF 或 LINE 登入），不影響原有打卡。
        //    重新整理或恢復的舊視窗（allowAuto=false）只顯示打卡按鈕。
        if (hasRememberHint()) {
          if (!allowAuto) {
            setState('confirm');
            return;
          }
          markAutoClockInUsed();
          const quick = await tryRememberedClockIn(scannedAt, fetch, trigger);
          if (quick) {
            if (quick.serverTotalMs !== undefined && quick.sentMs !== undefined && quick.doneMs !== undefined) {
              sendClockInTiming(collectClockInTiming({
                flow: 'remembered',
                action: quick.action,
                duplicate: quick.duplicate,
                clockInSentMs: quick.sentMs,
                clockInDoneMs: quick.doneMs,
                serverTotalMs: quick.serverTotalMs
              }));
            }
            setClockResult(quick);
            setState('success');
            return;
          }
        }

        // 1. 確認後端 LINE 功能是否啟用
        // 刻意用裸 fetch:LIFF 公開端點,非 2xx 走優雅分支而非拋錯。
        const configRes = await fetch('/api/line/config');
        const config = await configRes.json();
        if (!config.configured) {
          setState('line_not_configured');
          return;
        }

        // 2. LIFF 流程（掃 QR code 開啟時）
        if (LIFF_ID) {
          try {
            // LIFF SDK 只有設定了 LIFF ID 才載入，一般掃碼網頁不必下載它
            const { default: liff } = await import('@line/liff');
            await liff.init({
              liffId: LIFF_ID,
              // Let LIFF handle login when the QR opens in LINE's in-app browser
              // or an external browser instead of forcing a custom redirect URI.
              withLoginOnExternalBrowser: true
            });

            if (!liff.isLoggedIn()) {
              liff.login();
              return;
            }

            // 在 LIFF init 完成後、發出任何 API 請求前立即捕捉時間，
            // 避免後續 LINE 驗證 API 往返造成打卡時間偏慢
            const capturedAt = liff.isInClient() ? new Date().toISOString() : undefined;

            const accessToken = liff.getAccessToken();
            if (accessToken) {
              const authRes = await apiRequest('POST', '/api/line/liff-auth', { accessToken });
              const authData = await authRes.json();

              if (authData.success) {
                const temp: LineTempData = {
                  lineUserId: authData.lineUserId,
                  lineDisplayName: authData.lineDisplayName,
                  linePictureUrl: authData.linePictureUrl
                };
                setLineData(temp);

                // liff-auth 已包含 bindingStatus，不需要再發第 2 個請求
                if (authData.bindingStatus === 'bound') {
                  setEmployeeName(authData.employeeName ?? '');
                  if (liff.isInClient() && allowAuto) {
                    // 在 LINE app 內掃碼開啟 → 直接自動打卡
                    markAutoClockInUsed();
                    await performClockIn(temp.lineUserId, capturedAt, trigger);
                  } else {
                    // 外部瀏覽器，或重新整理／恢復的舊視窗 → 顯示打卡按鈕
                    setState('ready');
                  }
                } else if (authData.bindingStatus === 'pending') {
                  setState('pending');
                } else {
                  setState('bind');
                }
                return;
              }
            }
          } catch {
            // LIFF 初始化失敗，降回 OAuth 流程
          }
        }

        // 3. OAuth 流程（原有邏輯，相容舊版）
        const tempRes = await fetch('/api/line/temp-data');
        if (tempRes.ok) {
          const temp: LineTempData = await tempRes.json();
          setLineData(temp);

          const statusRes = await fetch(
            `/api/line/binding-status/${encodeURIComponent(temp.lineUserId)}`
          );
          const status = await statusRes.json();

          if (status.status === 'bound') {
            setEmployeeName(status.employeeName);
            setState('ready');
          } else if (status.status === 'pending') {
            setState('pending');
          } else {
            setState('bind');
          }
        } else {
          setState('login');
        }
      } catch {
        setState('login');
      }
    }
  }, [performClockIn]);

  useEffect(() => {
    if (canAutoClockIn()) {
      void runClockInFlow(true, 'auto');
    } else {
      setState('confirm');
    }
  }, [runClockInFlow]);

  const handleConfirmClockIn = useCallback(() => {
    setState('loading');
    void runClockInFlow(true, 'button');
  }, [runClockInFlow]);

  const handleBind = useCallback(async () => {
    if (!lineData || !idNumber.trim()) return;
    setState('loading');
    try {
      const res = await apiRequest('POST', '/api/line/bind', {
        lineUserId: lineData.lineUserId,
        lineDisplayName: lineData.lineDisplayName,
        linePictureUrl: lineData.linePictureUrl,
        idNumber: idNumber.trim()
      });
      const data = await res.json();
      if (data.status === 'pending') {
        setState('pending');
      } else {
        setErrorMessage(data.error ?? '綁定失敗，請再試一次');
        setState('error');
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '綁定失敗，請再試一次');
      setState('error');
    }
  }, [lineData, idNumber]);

  const handleClockIn = useCallback(async () => {
    if (!lineData) return;
    await performClockIn(lineData.lineUserId);
  }, [lineData, performClockIn]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-green-50 to-green-100 flex items-center justify-center p-4">
      <Card className="w-full max-w-sm shadow-lg">
        <CardHeader className="text-center pb-2">
          <CardTitle className="text-xl text-green-700">員工打卡系統</CardTitle>
          <CardDescription>使用 LINE 帳號快速打卡</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">

          {/* Loading / 打卡處理中 */}
          {(state === 'loading' || state === 'clocking') && (
            <div className="flex flex-col items-center gap-3 py-8">
              <Loader2 className="h-10 w-10 text-green-600 animate-spin" />
              <p className="text-gray-500 text-sm">
                {state === 'clocking' ? '打卡處理中...' : '載入中...'}
              </p>
            </div>
          )}

          {/* LINE 未設定 */}
          {state === 'line_not_configured' && (
            <div className="flex flex-col items-center gap-3 py-8">
              <XCircle className="h-12 w-12 text-red-400" />
              <p className="text-gray-600 text-center text-sm">LINE 打卡功能尚未設定<br />請聯絡管理員</p>
            </div>
          )}

          {/* 登入（OAuth 降回流程） */}
          {state === 'login' && (
            <div className="flex flex-col items-center gap-4 py-4">
              <p className="text-gray-600 text-sm text-center">請用您的 LINE 帳號登入打卡</p>
              <a href="/api/line/login" className="w-full">
                <Button className="w-full bg-[#06C755] hover:bg-[#05b34d] text-white gap-2">
                  <LogIn className="h-4 w-4" />
                  使用 LINE 登入
                </Button>
              </a>
            </div>
          )}

          {/* 綁定員工 ID */}
          {state === 'bind' && lineData && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-3 p-3 bg-green-50 rounded-lg">
                {lineData.linePictureUrl && (
                  <img
                    src={lineData.linePictureUrl}
                    alt="LINE 大頭照"
                    className="w-12 h-12 rounded-full border-2 border-green-200"
                  />
                )}
                <div>
                  <p className="font-medium text-gray-800">{lineData.lineDisplayName}</p>
                  <p className="text-xs text-gray-500">LINE 帳號</p>
                </div>
              </div>

              <div className="space-y-2">
                <p className="text-sm text-gray-600">請輸入您的身分證字號或居留證號碼完成綁定：</p>
                <Input
                  placeholder="身分證字號（例：A123456789）"
                  value={idNumber}
                  onChange={e => setIdNumber(e.target.value.toUpperCase())}
                  className="font-mono"
                  maxLength={10}
                />
              </div>

              <Button
                className="w-full bg-[#06C755] hover:bg-[#05b34d] text-white"
                onClick={handleBind}
                disabled={idNumber.trim().length < 8}
              >
                <UserCheck className="h-4 w-4 mr-2" />
                確認綁定
              </Button>
              <p className="text-xs text-gray-400 text-center">
                提交後需等待管理員審核，審核通過即可打卡
              </p>
            </div>
          )}

          {/* 等待審核 */}
          {state === 'pending' && (
            <div className="flex flex-col items-center gap-3 py-6">
              <div className="w-16 h-16 rounded-full bg-yellow-100 flex items-center justify-center">
                <span className="text-3xl">⏳</span>
              </div>
              <p className="font-medium text-gray-700">申請審核中</p>
              <p className="text-sm text-gray-500 text-center">
                您的綁定申請已送出，請等待管理員審核。<br />
                審核通過後即可使用 LINE 打卡。
              </p>
            </div>
          )}

          {/* 準備打卡（外部瀏覽器測試用） */}
          {state === 'ready' && lineData && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-3 p-3 bg-green-50 rounded-lg">
                {lineData.linePictureUrl && (
                  <img
                    src={lineData.linePictureUrl}
                    alt="LINE 大頭照"
                    className="w-12 h-12 rounded-full border-2 border-green-200"
                  />
                )}
                <div>
                  <p className="font-medium text-gray-800">{employeeName}</p>
                  <p className="text-xs text-gray-500">{lineData.lineDisplayName}</p>
                </div>
              </div>

              <Button
                className="w-full bg-[#06C755] hover:bg-[#05b34d] text-white h-14 text-lg"
                onClick={handleClockIn}
              >
                確認打卡
              </Button>
              <p className="text-xs text-gray-400 text-center">
                系統將自動判斷上班或下班打卡
              </p>
            </div>
          )}

          {/* 重新整理或恢復的舊視窗：不自動打卡，由員工自己按 */}
          {state === 'confirm' && (
            <div className="flex flex-col gap-4 py-2">
              <p className="text-gray-600 text-sm text-center">要打卡請按下方按鈕</p>
              <Button
                className="w-full bg-[#06C755] hover:bg-[#05b34d] text-white h-14 text-lg"
                onClick={handleConfirmClockIn}
              >
                打卡
              </Button>
              <p className="text-xs text-gray-400 text-center">
                系統將自動判斷上班或下班打卡
              </p>
            </div>
          )}

          {/* 打卡成功 */}
          {state === 'success' && clockResult && (
            <div className="flex flex-col items-center gap-3 py-4">
              <CheckCircle2 className="h-16 w-16 text-green-500" />
              <p className="text-xl font-bold text-green-700">
                {clockResult.duplicate
                  ? (clockResult.action === 'clock-in' ? '剛剛已打過上班卡' : '剛剛已打過下班卡')
                  : (clockResult.action === 'clock-in' ? '上班打卡成功！' : '下班打卡成功！')}
              </p>
              <div className="text-center space-y-1">
                <p className="text-gray-700 font-medium">{clockResult.employeeName}</p>
                {clockResult.department && (
                  <p className="text-gray-500 text-sm">{clockResult.department}</p>
                )}
                <p className="text-2xl font-mono font-bold text-gray-800 mt-2">
                  {clockResult.clockTime}
                </p>
              </div>
              <p className="text-xs text-gray-400">打卡結果已透過 LINE 通知您</p>
            </div>
          )}

          {/* 錯誤 */}
          {state === 'error' && (
            <div className="flex flex-col items-center gap-3 py-6">
              <XCircle className="h-12 w-12 text-red-400" />
              <p className="text-gray-600 text-center text-sm">{errorMessage || '發生錯誤，請再試一次'}</p>
              <Button
                variant="outline"
                className="mt-2"
                onClick={() => {
                  setErrorMessage('');
                  setState('login');
                }}
              >
                重新開始
              </Button>
            </div>
          )}

        </CardContent>
      </Card>
    </div>
  );
}
