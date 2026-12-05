/* Onchain Clash · 거래소 요청 · 0.5.8
   연결을 다시 쓴다(keep-alive). 주문마다 새로 TLS 손잡기(수십~백 ms)를 하지 않게.
   fetch와 같은 모양으로 돌려준다: { status, ok, text(), json() }. signal(AbortSignal.timeout)도 받는다. */
'use strict';
const http = require('http');
const https = require('https');
const AG = {
  'http:': new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8 }),
  'https:': new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8 })
};
function kfetch(url, init) {
  init = init || {};
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const headers = Object.assign({}, init.headers || {});
    const body = init.body != null ? Buffer.from(String(init.body)) : null;
    if (body) headers['content-length'] = body.length;
    const req = mod.request(u, { method: init.method || 'GET', headers, agent: AG[u.protocol] }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => { const txt = Buffer.concat(ch).toString('utf8'); resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, text: async () => txt, json: async () => JSON.parse(txt) }); });
      res.on('error', reject);
    });
    req.on('error', reject);
    const sig = init.signal;
    if (sig) {
      const stop = () => { const e = new Error('응답 시간 초과'); e.name = 'TimeoutError'; req.destroy(e); };
      if (sig.aborted) stop(); else sig.addEventListener('abort', stop, { once: true });
    }
    if (body) req.write(body);
    req.end();
  });
}
module.exports = { kfetch, agents: AG };
