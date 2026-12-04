// Diagnose slow downloads: node:https GET of one URL, printing TTFB and total per try.
// Usage: ID_TOKEN=... node diag.mjs <url> [encoding=br,gzip|identity] [tries=3]
import https from 'node:https';
const [url, enc = 'br, gzip', tries = '3'] = process.argv.slice(2);
const agent = new https.Agent({ keepAlive: true });
for (let i = 0; i < Number(tries); i++) {
  const t = performance.now();
  await new Promise((resolve) => {
    const r = https.get(url, { agent, headers: { Authorization: `Bearer ${process.env.ID_TOKEN}`, 'Accept-Encoding': enc } }, (res) => {
      const ttfb = performance.now() - t; let n = 0; let chunks = 0;
      res.on('data', (c) => { n += c.length; chunks++; });
      res.on('end', () => { console.log(`try ${i}: ${res.statusCode} ${res.headers['content-encoding'] ?? 'none'} http${res.httpVersion} ttfb ${ttfb.toFixed(0)}ms total ${(performance.now() - t).toFixed(0)}ms ${n}B ${chunks} chunks ip ${r.socket?.remoteAddress}`); resolve(); });
    });
    r.setTimeout(30000, () => { console.log(`try ${i}: TIMEOUT after 30s`); r.destroy(); resolve(); });
    r.on('error', (e) => { console.log(`try ${i}: error ${e.code ?? e.message}`); resolve(); });
  });
}
agent.destroy();
