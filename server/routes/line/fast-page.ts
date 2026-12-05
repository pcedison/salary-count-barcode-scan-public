import { createHash } from 'crypto';
import type { Express, Request } from 'express';

import { getRememberedLineUser } from './remember';
import { AUTO_CLOCK_IN_KEY } from '@shared/autoClockIn';

/**
 * A remembered phone (signed line_rmb cookie, see remember.ts) opening /clock-in
 * gets this small page instead of the full app. Its one inline script sends the
 * clock-in as soon as the page arrives, so the phone does not first download,
 * parse and start the whole admin app (about 0.6 MB of scripts and styles).
 *
 * Opening the page writes nothing: the clock-in is the same POST the full app
 * sends, from the page's own script. The script sends it by itself only on a
 * fresh open of this window; a reload, a back/forward restore, or a window that
 * already clocked in once shows a 打卡 button instead (same rule as
 * client/src/lib/autoClockInGuard.ts). LINE keeps the window in the background,
 * and re-running an old window used to add clock-ins nobody asked for. Anything other than a successful answer
 * (no longer remembered, not bound, inactive, network error) moves to the full
 * app at /clock-in?full=1, which runs the usual LINE login / LIFF flow, so an
 * employee is never left on a dead end.
 *
 * The check here only verifies the cookie's signature: no session store and no
 * database round trip before the HTML is sent.
 */

export const FULL_APP_QUERY = 'full';

const SCRIPT = `(function(){
var K='${AUTO_CLOCK_IN_KEY}';
var t=document.getElementById('t'),n=document.getElementById('n'),d=document.getElementById('d'),c=document.getElementById('c'),s=document.getElementById('s'),b=document.getElementById('b');
function full(){try{sessionStorage.removeItem(K);}catch(e){}location.replace('/clock-in?${FULL_APP_QUERY}=1');}
function fresh(){
try{var e=performance.getEntriesByType('navigation')[0];if(e&&e.type){if(e.type!=='navigate')return false;}else if(performance.navigation&&performance.navigation.type!==0)return false;}catch(x){}
try{if(sessionStorage.getItem(K))return false;}catch(x){}
return true;}
function go(how){
var at=new Date().toISOString();
try{sessionStorage.setItem(K,String(Date.now()));}catch(x){}
b.hidden=true;document.body.className='';t.textContent='打卡中…';
fetch('/api/line/clock-in',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({clientTimestamp:at,trigger:how})})
.then(function(r){if(!r.ok)throw 0;return r.json();})
.then(function(x){
if(!x||!x.success)throw 0;
var i=x.action==='clock-in';
t.textContent=x.duplicate?(i?'剛剛已打過上班卡':'剛剛已打過下班卡'):(i?'上班打卡成功！':'下班打卡成功！');
n.textContent=x.employeeName||'';d.textContent=x.department||'';c.textContent=x.clockTime||'';
s.textContent='打卡結果已透過 LINE 通知您';document.body.className='ok';
})
.catch(full);}
addEventListener('pageshow',function(e){if(e.persisted)location.reload();});
b.addEventListener('click',function(){go('button');});
if(fresh())go('auto');else{t.textContent='要打卡請按下方按鈕';document.body.className='ask';b.hidden=false;}
})();`;

const SCRIPT_HASH = `'sha256-${createHash('sha256').update(SCRIPT, 'utf8').digest('base64')}'`;

const STYLE = `body{margin:0;font-family:system-ui,-apple-system,"PingFang TC","Noto Sans TC",sans-serif;background:#f0fdf4;color:#1f2937;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{background:#fff;border-radius:16px;box-shadow:0 4px 16px rgba(0,0,0,.08);padding:32px 24px;width:min(88vw,360px);text-align:center}
#t{font-size:20px;font-weight:700;margin:12px 0}body.ok #t{color:#15803d}
#n{font-weight:600;margin:4px 0}#d{color:#6b7280;font-size:14px;margin:0}
#c{font:700 28px ui-monospace,monospace;margin:12px 0 4px}#s{color:#9ca3af;font-size:12px;margin:8px 0 0}
.mk{width:56px;height:56px;border-radius:50%;margin:0 auto;background:#06c755}
body:not(.ok):not(.ask) .mk{background:#d1d5db;animation:p 1s infinite alternate}@keyframes p{to{opacity:.4}}
#b{display:block;width:100%;margin:16px 0 0;padding:16px;border:0;border-radius:10px;background:#06c755;color:#fff;font:700 18px system-ui,-apple-system,"PingFang TC",sans-serif}#b[hidden]{display:none}`;

export const FAST_PAGE_HTML = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>LINE 打卡</title>
<style>${STYLE}</style></head><body><main><div class="mk"></div>
<p id="t">打卡中…</p><p id="n"></p><p id="d"></p><p id="c"></p><p id="s"></p>
<button id="b" type="button" hidden>打卡</button></main>
<script>${SCRIPT}</script></body></html>`;

/**
 * Content-Security-Policy for this response only: the app-wide policy allows no
 * inline script, so this one adds exactly the hash of the script above.
 */
export const FAST_PAGE_CSP = [
  "default-src 'self'",
  `script-src ${SCRIPT_HASH}`,
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
  "object-src 'none'"
].join('; ');

export function shouldServeFastClockInPage(req: Request): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (req.path !== '/clock-in' && req.path !== '/clock-in/') return false;
  if (req.query[FULL_APP_QUERY] !== undefined) return false;
  return getRememberedLineUser(req) !== null;
}

export function registerFastClockInPage(app: Express): void {
  app.get(['/clock-in', '/clock-in/'], (req, res, next) => {
    if (!shouldServeFastClockInPage(req)) return next();
    // Personalised by the cookie: never cached, never shared.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Cookie');
    res.setHeader('Content-Security-Policy', FAST_PAGE_CSP);
    res.type('html').send(FAST_PAGE_HTML);
  });
}
