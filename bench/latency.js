// 주문 지연 측정: 서버를 띄우고 선수 8명이 주문을 넣는 동안 시청 화면 N개를 붙여 둔다.
// 잰 것: 주문 왕복(보내고 답을 받기까지), 화면 반영(보내고 내 체결이 실시간 줄로 오기까지), 서버 상태 확인 왕복(부하 중 응답성)
// 쓰는 법: node bench/latency.js [시청 화면 수=100] [초=20]
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const ADMIN = require('../test/admin-login');
const path = require('path');
const http = require('http');

const VIEWERS = +(process.argv[2] || 100);
const SECS = +(process.argv[3] || 20);
const ROOT = path.join(__dirname, '..');
const port = 25000 + Math.floor(Math.random() * 3000);
const base = 'http://127.0.0.1:' + port;
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const fmt = (a) => `p50 ${pct(a, 50).toFixed(1)} · p95 ${pct(a, 95).toFixed(1)} · p99 ${pct(a, 99).toFixed(1)} · max ${Math.max(...a).toFixed(1)} ms (n=${a.length})`;

function req(method, p, body) {
  return new Promise((res, rej) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(base + p, { method, agent, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (rs) => {
      let b = ''; rs.setEncoding('utf8'); rs.on('data', (d) => { b += d; }); rs.on('end', () => { try { res(JSON.parse(b)); } catch (e) { res({ raw: b }); } });
    });
    r.on('error', rej); if (data) r.write(data); r.end();
  });
}
// 실시간 줄(SSE) 읽기: onEvent(name, dataString)
function stream(q, onEvent) {
  let bytes = 0;
  const r = http.get(base + '/api/stream' + (q || ''), (rs) => {
    let buf = ''; rs.setEncoding('utf8');
    rs.on('data', (d) => {
      bytes += d.length; buf += d; let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const blk = buf.slice(0, i); buf = buf.slice(i + 2);
        let ev = 'message'; const ds = [];
        for (const line of blk.split('\n')) { if (line.startsWith('event: ')) ev = line.slice(7); else if (line.startsWith('data: ')) ds.push(line.slice(6)); }
        if (ds.length && onEvent) onEvent(ev, ds.join('\n'));
      }
    });
  });
  return { close: () => r.destroy(), bytes: () => bytes };
}

(async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-bench-'));
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--venue', 'sim20', '--port', String(port), '--data', data, '--fresh'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; srv.stdout.on('data', (d) => { out += d; }); srv.stderr.on('data', (d) => { out += d; });
  for (let i = 0; i < 80; i++) { try { await req('GET', '/api/health'); break; } catch (e) { await sleep(100); } }
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8'));
  codes.admin = (await req('POST', '/api/login', { id: ADMIN.ID, password: ADMIN.PW })).token;
  const nw = await req('POST', '/api/new', { code: codes.admin, settings: { players: 8, capital: 100000, rounds: [{ min: 10, keep: 4, lev: 20 }] } });
  if (!nw.ok) throw new Error('new ' + JSON.stringify(nw));
  await sleep(1500);
  // 시청 화면(방송·운영처럼 코인을 고르지 않는 화면)
  const views = []; for (let i = 0; i < VIEWERS; i++) views.push(stream(process.env.LEGACY ? '' : '?lite=1', null)); // 방송·운영 화면은 가벼운 줄
  // 선수 화면: 좌석마다 하나, 보는 코인 BTC
  const want = {}; const seen = {};
  const players = [];
  for (let i = 1; i <= 8; i++) {
    const pid = 'p' + i;
    players.push(stream(`?seat=${pid}&book=BTC`, (ev, d) => {
      if (ev !== 'evs') return;
      const j = JSON.parse(d); const evs = Array.isArray(j) ? j : j.evs || [];
      for (const e of evs) if (e.pid === pid && (e.type === 'order' || e.type === 'close') && want[pid] && !seen[pid]) { seen[pid] = performance.now(); }
    }));
  }
  await sleep(1500);
  const st = await req('POST', '/api/act', { code: codes.admin, ev: { type: 'start' } });
  if (!st.ok) throw new Error('start ' + JSON.stringify(st));
  await sleep(800);
  const rtt = []; const toScreen = []; const health = []; let fails = 0;
  const t0 = Date.now();
  const hp = (async () => { while (Date.now() - t0 < SECS * 1000) { const a = performance.now(); await req('GET', '/api/health'); health.push(performance.now() - a); await sleep(200); } })();
  await Promise.all(players.map(async (_, i) => {
    const pid = 'p' + (i + 1); let open = false; await sleep(i * 37);
    while (Date.now() - t0 < SECS * 1000) {
      const ev = open ? { type: 'close', coin: 'BTC' } : { type: 'order', coin: 'BTC', side: i % 2 ? 'short' : 'long', margin: 500, lev: 10 };
      seen[pid] = 0; want[pid] = true;
      const a = performance.now();
      const r = await req('POST', '/api/act', { code: codes.seats[pid], seat: pid, ev });
      const b = performance.now(); rtt.push(b - a);
      if (!r.ok) { fails++; want[pid] = false; await sleep(300); continue; }
      for (let k = 0; k < 200 && !seen[pid]; k++) await sleep(2);
      if (seen[pid]) toScreen.push(seen[pid] - a);
      want[pid] = false; open = !open;
      await sleep(250 + Math.random() * 250);
    }
  }));
  await hp;
  const mb = views.reduce((s, v) => s + v.bytes(), 0) / 1e6;
  const pb = players.reduce((s, v) => s + v.bytes(), 0) / 1e6;
  console.log(`시청 화면 ${VIEWERS}개 · ${SECS}초 · 주문 ${rtt.length}건 (거절 ${fails})`);
  console.log('주문 왕복       ' + fmt(rtt));
  console.log('화면 반영       ' + fmt(toScreen));
  console.log('상태 확인 왕복  ' + fmt(health));
  console.log(`보낸 양: 시청 화면 1개당 초당 ${(mb / Math.max(1, VIEWERS) / SECS * 1000).toFixed(1)} KB · 선수 화면 1개당 초당 ${(pb / 8 / SECS * 1000).toFixed(1)} KB`);
  for (const v of views.concat(players)) v.close();
  srv.kill('SIGKILL');
  agent.destroy();
  process.exit(0);
})().catch((e) => { console.error('bench failed', e); process.exit(1); });
