// node --test · 0.5.8: 주문 답에 실린 기록, 같은 주문 두 번 막기, 끊겼다 이어 받기, 기록 나눠 받기, 방송 연출(서버), 로고 올리기, 핑·지표, 가벼운 줄
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const { adminToken } = require('./admin-login');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.join(__dirname, '..');
const procs = [];
test.after(() => { for (const p of procs) try { p.kill('SIGKILL'); } catch (e) {} });
function start(args) {
  const p = spawn(process.execPath, [path.join(ROOT, 'server.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = ''; p.stdout.on('data', (d) => { p.out += d; }); p.stderr.on('data', (d) => { p.out += d; });
  procs.push(p); return p;
}
async function waitFor(fn, ms, what) { const t = Date.now(); while (Date.now() - t < (ms || 8000)) { try { const v = await fn(); if (v) return v; } catch (e) {} await sleep(80); } throw new Error('timeout: ' + (what || '')); }
// SSE: 머리에 Last-Event-ID를 넣을 수 있게 http로 직접
function stream(base, q, headers) {
  const o = { ev: [], ids: [], close: null };
  const r = http.get(base + '/api/stream' + (q || ''), { headers: headers || {} }, (rs) => {
    let buf = ''; rs.setEncoding('utf8');
    rs.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const blk = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(blk); const da = /^data: (.*)$/m.exec(blk); const id = /^id: (.+)$/m.exec(blk);
        if (ev && da) o.ev.push({ name: ev[1], d: JSON.parse(da[1]), id: id ? id[1] : null });
      }
    });
  });
  r.on('error', () => {});
  o.close = () => r.destroy();
  o.of = (name) => o.ev.filter((x) => x.name === name).map((x) => x.d);
  return o;
}
const post = async (base, p, body) => { await sleep(130); return fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json()); };
const allEvs = (S) => S.ev.filter((x) => x.name === 'evs' || x.name === 'resume').flatMap((x) => x.d.evs);

test('0.5.8 실시간·주문·연출·로고', { timeout: 120000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-058-'));
  const port = 26000 + Math.floor(Math.random() * 3000); const base = 'http://127.0.0.1:' + port;
  start(['--venue', 'sim', '--port', String(port), '--data', data, '--fresh', '--hello-inline', '5']);
  await waitFor(() => fetch(base + '/api/health').then((r) => r.ok), 10000, 'up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
  const nw = await post(base, '/api/new', { code: codes.admin, settings: { players: 4, capital: 100000, rounds: [{ min: 5, keep: 2, lev: 20 }] } });
  assert.ok(nw.ok, JSON.stringify(nw));
  await sleep(600);

  // 가벼운 줄(방송·운영): 호가·시장·체결 없음
  const L = stream(base, '?lite=1');
  const tk = await post(base, '/api/ticket', { code: codes.seats.p1, seat: 'p1' });
  const P = stream(base, '?seat=p1&book=BTC&t=' + encodeURIComponent(tk.t));
  await waitFor(() => L.of('hello').length && P.of('hello').length, 5000, 'hello');
  const h = P.of('hello')[0];
  assert.ok(h.cam && h.cam.scene, 'hello carries the broadcast scene');
  assert.ok(P.ev.find((x) => x.name === 'hello').id === h.id + '.' + h.seq, 'hello id = match.seq');

  assert.ok((await post(base, '/api/act', { code: codes.admin, ev: { type: 'start' } })).ok);
  // 라운드 시작 → 서버 연출이 장면을 보낸다
  await waitFor(() => L.of('cam').some((c) => c.why === 'rstart'), 5000, 'rstart cut');
  await sleep(700);

  // 주문 답에 그 사이 기록이 실린다(번호 붙음), 같은 번호(cid)로 다시 보내면 처음 결과 그대로
  const have = h.seq;
  const body = { code: codes.seats.p1, seat: 'p1', ev: { type: 'order', coin: 'BTC', side: 'long', margin: 1000, lev: 10 }, cid: 'abcdef123456', have, mid: h.id };
  const r1 = await post(base, '/api/act', body);
  assert.ok(r1.ok, JSON.stringify(r1));
  assert.ok(r1.d && r1.d.from === have && r1.d.evs.some((e) => e.type === 'order' && e.pid === 'p1'), 'delta has my order');
  assert.equal(r1.seq, r1.d.from + r1.d.evs.length);
  const r2 = await post(base, '/api/act', body);
  assert.ok(r2.ok && r2.dup, 'duplicate answered from memory');
  await sleep(400);
  assert.equal(allEvs(P).filter((e) => e.type === 'order' && e.pid === 'p1').length, 1, 'only one order applied');
  // 다른 좌석이 같은 cid를 써도 별개
  const r3 = await post(base, '/api/act', { code: codes.seats.p2, seat: 'p2', ev: { type: 'order', coin: 'ETH', side: 'short', margin: 1000, lev: 10 }, cid: 'abcdef123456' });
  assert.ok(r3.ok && !r3.dup);

  // 기록 묶음은 번호가 이어진다(빠짐·겹침 없음)
  const ms = P.ev.filter((x) => x.name === 'evs').map((x) => x.d);
  for (let i = 1; i < ms.length; i++) assert.equal(ms[i].from, ms[i - 1].from + ms[i - 1].evs.length, 'contiguous');
  assert.equal(ms[0].from, h.seq);

  // 끊겼다 다시 붙기: Last-Event-ID → 빠진 것만(resume), hello 없음
  const R = stream(base, '?lite=1', { 'last-event-id': `${h.id}.${h.seq}` });
  await waitFor(() => R.of('resume').length, 4000, 'resume');
  assert.equal(R.of('hello').length, 0);
  const rs = R.of('resume')[0];
  assert.equal(rs.from, h.seq); assert.ok(rs.evs.some((e) => e.type === 'order' && e.pid === 'p1')); assert.ok(rs.cam);
  // 다른 경기 번호면 처음부터(hello)
  const R2 = stream(base, '?lite=1', { 'last-event-id': `123.5` });
  await waitFor(() => R2.of('hello').length, 4000, 'hello on unknown id');
  R.close(); R2.close();

  // 기록 나눠 받기: 압축, 범위, 다른 경기
  const lg = await fetch(`${base}/api/log?id=${h.id}&from=0&to=10`).then((r) => r.json());
  assert.ok(lg.ok && lg.from === 0 && lg.evs.length === 10);
  assert.equal((await fetch(`${base}/api/log?id=999&from=0`).then((r) => r.json())).reason, 'match');
  const gz = await new Promise((res) => http.get(`${base}/api/log?id=${h.id}&from=0`, { headers: { 'accept-encoding': 'gzip' } }, (r) => { const ch = []; r.on('data', (c) => ch.push(c)); r.on('end', () => res({ enc: r.headers['content-encoding'], buf: Buffer.concat(ch) })); }));
  const gj = JSON.parse(gz.enc === 'gzip' ? zlib.gunzipSync(gz.buf) : gz.buf);
  assert.ok(gj.ok && gj.evs.length > 0);
  // 기록이 길면(여기서는 5건 넘으면) hello에 싣지 않는다 → 화면이 나눠 받는다
  const H2 = stream(base, '?lite=1');
  await waitFor(() => H2.of('hello').length, 4000);
  const h2 = H2.of('hello')[0]; assert.equal(h2.log, undefined); assert.ok(h2.seq > 5);
  H2.close();

  // 방송 연출: 운영자가 고르면 모든 방송 화면에 같은 장면. 선수 코드로는 못 바꿈
  assert.equal((await post(base, '/api/act', { code: codes.seats.p1, seat: 'p1', ev: { type: 'cam', kind: 'grid' } })).reason, 'role');
  assert.equal((await post(base, '/api/act', { code: codes.admin, ev: { type: 'cam', kind: 'nope' } })).reason, 'cam');
  assert.ok((await post(base, '/api/act', { code: codes.admin, ev: { type: 'cam', kind: 'pov', target: 'p3' } })).ok);
  await waitFor(() => L.of('cam').some((c) => c.scene === 'pov' && c.pid === 'p3' && c.mode === 'manual'), 3000, 'manual pov');
  assert.ok((await post(base, '/api/act', { code: codes.admin, ev: { type: 'cam', kind: 'step', n: 1 } })).ok);
  await waitFor(() => L.of('cam').some((c) => c.scene === 'pov' && c.pid !== 'p3'), 3000, 'step to next player');
  // 자동으로 돌리면 시간이 지나 선수 화면으로 저절로 넘어간다
  assert.ok((await post(base, '/api/act', { code: codes.admin, ev: { type: 'cam', kind: 'auto' } })).ok);
  const n0 = L.of('cam').length;
  await waitFor(() => L.of('cam').slice(n0).some((c) => c.mode === 'auto' && c.scene === 'pov' && c.why === 'auto'), 14000, 'auto rotates to a player cam');

  // 핑: 화면이 알려 준 왕복·줄 지연이 좌석 접속 정보에 실린다
  const sid = P.of('sid')[0].sid;
  const pg = await fetch(`${base}/api/ping?sid=${sid}&rtt=42&lag=7`).then((r) => r.json());
  assert.ok(pg.t > 0);
  await waitFor(() => L.of('presence').some((x) => x.p1 && x.p1.rtt === 42 && x.p1.lag === 7), 4000, 'presence rtt');
  const mt = await fetch(base + '/api/metrics').then((r) => r.json());
  assert.ok(mt.ok && mt.act && mt.act.n >= 3 && mt.act.p50 >= 0 && mt.loopMs && mt.net.dups >= 1, JSON.stringify(mt));

  // 가벼운 줄에는 호가·시장·체결이 없고, 선수 줄에는 있다
  assert.equal(L.of('book').length + L.of('mkt').length + L.of('trades').length, 0, 'lite has no book/mkt/trades');
  assert.ok(P.of('book').length > 2 && P.of('mkt').length > 0);
  assert.ok(P.of('book').every((b) => Object.keys(b).length === 1 && b.BTC), 'player gets only the watched coin');

  // 로고 올리기: 운영 코드만, 그림만, 위험한 SVG는 거절, 올리면 모든 화면에 새 목록
  const png = 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]).toString('base64');
  assert.equal((await post(base, '/api/brand', { code: codes.seats.p1, id: 'aster', kind: 'logo', file: png })).reason, 'code');
  assert.equal((await post(base, '/api/brand', { code: codes.admin, id: 'aster', kind: 'logo', file: 'data:image/png;base64,' + Buffer.from('hello world').toString('base64') })).reason, 'type');
  const bad = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  assert.equal((await post(base, '/api/brand', { code: codes.admin, id: 'aster', kind: 'logo', file: 'data:image/svg+xml;base64,' + Buffer.from(bad).toString('base64') })).reason, 'svg');
  const ext = '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>';
  assert.equal((await post(base, '/api/brand', { code: codes.admin, id: 'aster', kind: 'logo', file: 'data:image/svg+xml;base64,' + Buffer.from(ext).toString('base64') })).reason, 'svg');
  const good = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g"><stop offset="0" stop-color="#f90"/></linearGradient></defs><rect width="10" height="10" fill="url(#g)"/></svg>';
  const up = await post(base, '/api/brand', { code: codes.admin, id: 'aster', kind: 'logo', file: 'data:image/svg+xml;base64,' + Buffer.from(good).toString('base64') });
  assert.ok(up.ok, JSON.stringify(up));
  const ak = up.skins.find((k) => k.id === 'aster'); assert.match(ak.logo, /^\/logos\/aster-logo-[0-9a-f]{10}\.svg$/);
  const ic = await post(base, '/api/brand', { code: codes.admin, id: 'aster', kind: 'icon', file: png });
  assert.match(ic.skins.find((k) => k.id === 'aster').icon, /\.png$/);
  await waitFor(() => L.of('skins').some((x) => x.skins.find((k) => k.id === 'aster').icon), 3000, 'skins event');
  const lr = await fetch(base + ak.logo); assert.equal(lr.status, 200); assert.equal(lr.headers.get('content-type'), 'image/svg+xml'); assert.match(lr.headers.get('content-security-policy'), /default-src 'none'/);
  const col = await post(base, '/api/brand', { code: codes.admin, id: 'aster', colors: { bg: '#101010', fg: '#ffaa00' } });
  assert.equal(col.skins.find((k) => k.id === 'aster').fg, '#ffaa00');
  assert.equal((await post(base, '/api/brand', { code: codes.admin, id: 'aster', colors: { bg: 'red;x' } })).reason, 'color');
  // 페이지에도 실린다(다음에 여는 화면)
  const page = await fetch(base + '/player/2').then((r) => r.text());
  assert.ok(page.includes(ak.logo));
  // 지우기: 파일도 지운다
  const rm = await post(base, '/api/brand', { code: codes.admin, id: 'aster', remove: 'files' });
  assert.ok(rm.ok && rm.skins.find((k) => k.id === 'aster').logo !== ak.logo); // 올린 파일이 빠지고 config.json의 기본 로고(있으면)로 돌아간다
  assert.equal((await fetch(base + ak.logo)).status, 404);
  assert.equal(rm.skins.find((k) => k.id === 'aster').fg, '#ffaa00', 'colors stay');

  // 운영자가 스킨을 바꾸면 바꾼 시각이 같이 간다(선수가 전에 고른 것보다 먼저)
  assert.ok((await post(base, '/api/act', { code: codes.admin, ev: { type: 'skin', kind: 'gmgn' } })).ok);
  await waitFor(() => L.of('skin').some((x) => x.id === 'gmgn' && x.at > 0), 3000, 'skin with time');
  L.close(); P.close();
});
