// node --test test/  · 경기 서버를 실제로 띄워 끝에서 끝까지 확인(인터넷 없이: 연습 시세, 녹화 재생)
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const { adminToken } = require('./admin-login');
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('../engine.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SERVER = path.join(__dirname, '..', 'server.js');
const procs = [];
function start(args) {
  const p = spawn(process.execPath, [SERVER, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = ''; p.stdout.on('data', (d) => { p.out += d; }); p.stderr.on('data', (d) => { p.out += d; });
  procs.push(p); return p;
}
async function waitFor(fn, ms, what) { const t = Date.now(); while (Date.now() - t < (ms || 8000)) { try { const v = await fn(); if (v) return v; } catch (e) {} await sleep(100); } throw new Error('timeout: ' + (what || '')); }
function stream(url) {
  const ctrl = new AbortController(); const o = { hello: [], evs: [], book: 0, feed: 0, close: () => ctrl.abort() };
  (async () => {
    try {
      const r = await fetch(url, { signal: ctrl.signal }); const rd = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const blk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(blk); const da = /^data: (.*)$/m.exec(blk);
          if (!ev || !da) continue;
          if (ev[1] === 'hello') o.hello.push(JSON.parse(da[1])); else if (ev[1] === 'evs' || ev[1] === 'resume') { const d = JSON.parse(da[1]); o.evs.push(...(Array.isArray(d) ? d : d.evs)); } else o[ev[1]]++;
        }
      }
    } catch (e) {}
  })();
  return o;
}
const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
test.after(() => { for (const p of procs) try { p.kill('SIGKILL'); } catch (e) {} });

test('연습 시세로 경기 한 판: 코드, 좌석, 주문(서버 호가), 라운드, 꺼졌다 켜져도 이어 가기, 예비 노트북, 이름, 잠금', { timeout: 90000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-'));
  const port = 18000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  let srv = start(['--venue', 'sim', '--port', String(port), '--data', data, '--fresh']);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
  assert.match(codes.admin, /^[0-9a-f]{48}$/); assert.ok(!('admin' in JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8'))), 'no shared admin code'); assert.match(codes.seats.p1, /^\d{4}$/);
  let es = stream(base + '/api/stream');
  const h = await waitFor(() => es.hello[0], 8000, 'hello');
  assert.equal(h.opts.type, 'survival'); assert.equal(h.opts.players.length, 8); assert.deepEqual(h.opts.coins, ['BTC', 'ETH', 'SOL', 'ASTER']);
  for (const p of ['/admin', '/player/3', '/broadcast/ko?obs=1', '/referee']) { const t = await fetch(base + p).then((r) => r.text()); assert.ok(t.includes('window.CLASH_LIVE'), p); }
  assert.equal((await post(base, '/api/act', { code: '000000', ev: { type: 'start' } })).reason, 'code');
  const A = (ev) => post(base, '/api/act', { code: codes.admin, ev });
  const P = (seat, ev) => post(base, '/api/act', { code: codes.seats[seat], seat, ev });
  assert.ok((await A({ type: 'vote', ranks: ['p1', 'p2', 'p3'] })).ok);
  assert.ok((await A({ type: 'start' })).ok);
  // 선수 주문: 화면이 보낸 호가·선수 번호는 무시하고 서버가 정한다
  const r1 = await P('p1', { type: 'order', pid: 'p2', coin: 'BTC', side: 'long', margin: 5000, lev: 10, ob: [[1, 1e9]] });
  assert.ok(r1.ok, JSON.stringify(r1));
  const o = await waitFor(() => es.evs.find((e) => e.type === 'order'), 4000, 'order event');
  assert.equal(o.pid, 'p1'); assert.ok(o.ob.length >= 1 && o.ob[0][0] > 1000, 'server book');
  assert.equal((await P('p2', { type: 'start' })).reason, 'role');
  const spam = await Promise.all(Array.from({ length: 12 }, () => P('p3', { type: 'close', coin: 'BTC' })));
  assert.ok(spam.some((x) => x.reason === 'slow'), 'rate limit');
  // 라운드: 운영이 1라운드를 끝내면 라운드 사이, 다음 라운드
  assert.ok((await A({ type: 'end' })).ok);
  assert.ok((await A({ type: 'x2coin', coin: 'SOL' })).ok);
  assert.ok((await A({ type: 'next' })).ok);
  await sleep(600);
  let es2 = stream(base + '/api/stream');
  const h2 = await waitFor(() => es2.hello[0], 4000, 'hello2');
  let s = E.replay(h2.opts, h2.log);
  assert.equal(s.round, 1); assert.equal(s.status, 'running'); assert.equal(s.order.filter((id) => s.players[id].out == null).length, 4);
  const fileLines = fs.readFileSync(JSON.parse(fs.readFileSync(path.join(data, 'current.json'), 'utf8')).file, 'utf8').split('\n').filter(Boolean).length;
  assert.ok(fileLines - 1 >= h2.log.length, 'log file has every event');
  es.close(); es2.close();
  // 서버가 죽어도(강제 종료) 같은 기록으로 이어 가고, 돌던 경기는 멈춘 상태로 연다
  srv.kill('SIGKILL'); await sleep(300);
  srv = start(['--venue', 'sim', '--port', String(port), '--data', data]);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'restart');
  assert.notEqual((await A({ type: 'pause' })).reason, 'code'); // 로그인 세션은 sessions.json에 남아 다시 켜도 그대로
  es = stream(base + '/api/stream');
  const h3 = await waitFor(() => es.hello[0], 4000, 'hello3');
  s = E.replay(h3.opts, h3.log);
  assert.equal(s.status, 'paused'); assert.equal(s.round, 1);
  assert.ok(h3.log.length >= h2.log.length);
  assert.ok((await A({ type: 'resume' })).ok);
  // 예비 노트북: 기록을 따라 받는다
  const data2 = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-b-'));
  start(['--follow', base, '--data', data2]);
  const mirror = await waitFor(() => fs.readdirSync(data2).find((f) => f.startsWith('mirror-')), 6000, 'mirror');
  await sleep(800);
  const ml = fs.readFileSync(path.join(data2, mirror), 'utf8').split('\n').filter(Boolean);
  assert.ok(ml.length > h3.log.length, 'mirror keeps up');
  // 새 경기(1대1)와 이름 바꾸기
  assert.ok((await post(base, '/api/new', { code: codes.admin, type: 'duel' })).ok);
  await waitFor(() => es.hello.length >= 2, 4000, 'hello after new');
  assert.equal(es.hello[es.hello.length - 1].opts.players.length, 2);
  assert.ok((await post(base, '/api/names', { code: codes.admin, names: [['홍길동', 'Hong'], ['김철수', 'Kim']] })).ok);
  await waitFor(() => es.hello.length >= 3, 4000, 'hello after names');
  assert.deepEqual(es.hello[es.hello.length - 1].opts.players.map((p) => p.name), ['홍길동', '김철수']);
  assert.ok((await A({ type: 'start' })).ok);
  assert.equal((await P('p3', { type: 'order', coin: 'BTC', side: 'long', margin: 100, lev: 2 })).reason, 'player', '이번 경기에 없는 좌석');
  // 코드를 계속 틀리면 잠긴다(마지막에: 이 주소가 5분 잠김)
  let last;
  for (let i = 0; i < 22; i++) last = await post(base, '/api/act', { code: 'bad' + i, ev: { type: 'start' } });
  assert.equal(last.reason, 'locked');
  es.close();
});

test('녹화 재생(Aster 형식): 시세가 3초 끊기면 그 코인 주문 잠금, 10초면 시계 자동 정지', { timeout: 60000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-r-'));
  const rec = path.join(data, 'feed.jsonl'); const t0 = Date.now(); const L = [];
  const px = { BTCUSDT: 100000, ETHUSDT: 3500, SOLUSDT: 200, ASTERUSDT: 1.2 };
  for (let i = 0; i < 20; i++) for (const s in px) {
    const p = px[s] * (1 + i * 0.0001);
    L.push({ ts: t0 + i * 100, m: { data: { e: 'depthUpdate', s, b: [[(p * 0.9999).toFixed(4), '50'], [(p * 0.9998).toFixed(4), '80']], a: [[(p * 1.0001).toFixed(4), '50'], [(p * 1.0002).toFixed(4), '80']] } } });
    L.push({ ts: t0 + i * 100 + 1, m: { data: { e: 'markPriceUpdate', s, p: p.toFixed(4) } } });
  }
  fs.writeFileSync(rec, L.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const port = 20500 + Math.floor(Math.random() * 1000); const base = 'http://127.0.0.1:' + port;
  start(['--venue', 'aster', '--replay', rec, '--port', String(port), '--data', data, '--fresh']);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
  const es = stream(base + '/api/stream');
  await waitFor(() => es.hello[0], 6000, 'hello');
  const A = (ev) => post(base, '/api/act', { code: codes.admin, ev });
  const P = (ev) => post(base, '/api/act', { code: codes.seats.p1, seat: 'p1', ev });
  assert.ok((await A({ type: 'start' })).ok);
  const ok = await P({ type: 'order', coin: 'ETH', side: 'short', margin: 1000, lev: 5 });
  assert.ok(ok.ok, JSON.stringify(ok));
  const o = await waitFor(() => es.evs.find((e) => e.type === 'order'), 3000, 'order');
  // 녹화는 100ms마다 값이 오르니, 서버가 늦게 뜨면 뒤쪽 틱에서 체결돼요. 어느 틱이든 녹화된 매수 1호가여야 해요
  const bids = L.filter((x) => x.m.data.s === 'ETHUSDT' && x.m.data.b).map((x) => Number(x.m.data.b[0][0]));
  assert.ok(bids.includes(o.ob[0][0]), 'filled on recorded bid ' + o.ob[0][0]);
  await sleep(Math.max(0, t0 + 7000 - Date.now())); // 녹화는 2초 분량 → 서버가 켜진 뒤 2초쯤 끊김, 그 뒤 3초가 넘게 기다린다
  const st = await P({ type: 'order', coin: 'BTC', side: 'long', margin: 1000, lev: 5 });
  assert.equal(st.reason, 'stale', JSON.stringify(st) + ' since start ' + (Date.now() - t0) + 'ms');
  const pause = await waitFor(() => es.evs.find((e) => e.type === 'pause' && e.why === 'feed'), 12000, 'auto pause');
  assert.ok(pause);
  es.close();
});

test('온라인(프록시 뒤): 긴 코드, 접속자별 잠금, 상태 확인, 접속 주소로 링크', { timeout: 30000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-o-'));
  const port = 20000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  start(['--venue', 'sim', '--online', '--port', String(port), '--data', data, '--fresh']);
  await waitFor(() => fetch(base + '/api/health').then((r) => r.ok), 8000, 'server up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
  assert.match(codes.admin, /^[0-9a-f]{48}$/); assert.match(codes.seats.p1, /^[a-z2-9]{8}$/);
  const hz = await waitFor(async () => { const j = await fetch(base + '/api/health').then((r) => r.json()); return j.match && j.feedOk ? j : null; }, 8000, 'health');
  assert.equal(hz.ok, true); assert.equal(hz.match.status, 'setup');
  assert.ok(!JSON.stringify(hz).includes(codes.admin), 'no codes in health');
  const A = (code, ip) => fetch(base + '/api/act', { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, ip ? { 'x-forwarded-for': ip } : {}), body: JSON.stringify({ code, ev: { type: 'pause' } }) }).then((r) => r.json());
  for (let i = 0; i < 21; i++) await A('wrongcode', '203.0.113.7');
  assert.equal((await A(codes.admin, '203.0.113.7')).reason, 'locked');      // 틀린 사람만 잠기고
  assert.notEqual((await A(codes.admin, '198.51.100.9')).reason, 'locked');  // 다른 사람은 그대로
  for (let i = 0; i < 25; i++) await A('wrongcode');                          // 프록시가 주소를 안 붙이면 잠그지 않음
  assert.notEqual((await A(codes.admin)).reason, 'locked');
  // 첫 화면 링크는 접속한 주소(https) 그대로
  const page = await new Promise((res, rej) => {
    require('http').get({ host: '127.0.0.1', port, path: '/', headers: { host: 'clash-test.example.com', 'x-forwarded-proto': 'https' } }, (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => res(b)); }).on('error', rej);
  });
  assert.ok(page.includes('https://clash-test.example.com/admin'), 'public base');
  assert.ok(page.includes('인터넷에 열려'), 'online note');
});

test('0.3 경기 설정·프리셋·좌석 링크·접속 표시·운영자 아이템', { timeout: 60000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-s-'));
  const port = 22000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  let srv = start(['--venue', 'sim', '--port', String(port), '--data', data, '--fresh']);
  await waitFor(() => fetch(base + '/api/settings').then((r) => r.ok), 8000, 'server up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
  const st = await fetch(base + '/api/settings').then((r) => r.json());
  assert.equal(st.current.rank, 'roi'); assert.equal(st.current.players, 8);
  assert.ok(st.presets.length >= 3 && st.presets.every((x) => x.builtin));
  assert.ok(!JSON.stringify(st).includes(codes.admin), 'no codes');
  // 잘못된 설정은 이유와 함께 거절
  const bad = await post(base, '/api/new', { code: codes.admin, settings: { players: 4, rounds: [{ min: 0, keep: 9 }] } });
  assert.equal(bad.reason, 'settings'); assert.ok(bad.errors.length >= 2);
  assert.equal((await post(base, '/api/new', { code: 'nope', settings: {} })).reason, 'code');
  // 4인 2라운드로 새 경기
  // 좌석 표시는 입장권으로만(선수 코드로 받은 입장권은 그 좌석에 묶인다)
  const tk1 = await post(base, '/api/ticket', { code: codes.seats.p1, seat: 'p1' });
  const es = stream(base + '/api/stream?seat=p2&t=' + encodeURIComponent(tk1.t));
  await waitFor(() => es.hello.length, 8000, 'hello');
  const set = { players: 4, capital: 50000, rank: 'roi', minTrades: 1, rounds: [{ min: 2, keep: 2, lev: 30, hot: 2, hotCoin: 'SOL' }, { min: 2, keep: 1, lev: 60, x500: true, xCoin: 'ETH', xLev: 300, xMin: 1 }] };
  const ok = await post(base, '/api/new', { code: codes.admin, settings: set });
  assert.ok(ok.ok, JSON.stringify(ok));
  const h = await waitFor(() => es.hello.find((x) => x.opts.players.length === 4), 8000, 'new hello');
  assert.equal(h.opts.rounds.length, 2); assert.equal(h.opts.startCapital, 50000); assert.equal(h.opts.rank, 'roi'); assert.equal(h.opts.rounds[1].xCoin, 'ETH');
  // 설정은 저장되고 다시 켜도 그대로
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).players, 4);
  // 프리셋 저장·삭제
  const sv = await post(base, '/api/presets', { code: codes.admin, name: '내 시험', settings: set });
  assert.ok(sv.ok && sv.presets.some((x) => x.name === '내 시험'));
  assert.equal((await post(base, '/api/presets', { code: codes.admin, name: sv.presets[0].name, settings: set })).reason, 'builtin');
  assert.ok((await post(base, '/api/presets', { code: codes.admin, name: '내 시험', remove: true })).presets.every((x) => x.name !== '내 시험'));
  // 좌석 코드 보기: 코드는 고정, 새로 발급해 달라고 해도 그대로
  const seats = await post(base, '/api/seats', { code: codes.admin });
  assert.equal(seats.seats.p2, codes.seats.p2);
  assert.equal((await post(base, '/api/seats', { code: codes.seats.p1, seat: 'p1' })).reason, 'code');
  const rot = await post(base, '/api/seats', { code: codes.admin, rotate: 'p2' });
  assert.equal(rot.seats.p2, codes.seats.p2);
  assert.ok((await post(base, '/api/act', { code: codes.admin, ev: { type: 'start' } })).ok);
  assert.ok((await post(base, '/api/act', { code: rot.seats.p2, seat: 'p2', ev: { type: 'order', coin: 'BTC', side: 'long', margin: 1000, lev: 5 } })).ok);
  // 접속 표시: p1 화면 1개, p2는 방금 주문
  const pr = await waitFor(async () => { const r = await fetch(base + '/api/stream?seat=p3'); const rd = r.body.getReader(); let txt = ''; const t0 = Date.now(); while (Date.now() - t0 < 3000) { const { value } = await rd.read(); txt += new TextDecoder().decode(value); const m = /event: presence\ndata: (.*)\n/.exec(txt); if (m) { rd.cancel(); return JSON.parse(m[1]); } } rd.cancel(); return null; }, 8000, 'presence');
  assert.ok(pr.p1.n >= 1, 'p1 connected'); assert.ok(pr.p2.ago != null && pr.p2.ago < 10, 'p2 acted');
  // 운영자 아이템: 고배율 타임 → 선수는 그 코인만 높은 배율
  assert.ok((await post(base, '/api/act', { code: codes.admin, ev: { type: 'item', kind: 'lev', coin: 'ETH', lev: 200, sec: 60 } })).ok);
  assert.ok((await post(base, '/api/act', { code: rot.seats.p2, seat: 'p2', ev: { type: 'order', coin: 'ETH', side: 'long', margin: 100, lev: 150 } })).ok);
  assert.equal((await post(base, '/api/act', { code: rot.seats.p2, seat: 'p2', ev: { type: 'item', kind: 'time', sec: 60 } })).reason, 'role');
  assert.ok((await post(base, '/api/act', { code: codes.admin, ev: { type: 'item', kind: 'time', sec: 30 } })).ok);
  await waitFor(() => es.evs.some((e) => e.type === 'item' && e.kind === 'time'), 4000, 'item event');
  es.close();
  // 다시 켜면 저장한 설정·진행 중 경기를 이어 감
  // 감사 기록: 관리자 이름과 함께 남고, 체인이 맞고, 토큰·코드는 안 남는다
  const { verifyAudit } = require('../admins');
  const audit = fs.readFileSync(path.join(data, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(verifyAudit(path.join(data, 'audit.jsonl')).ok, true);
  assert.ok(audit.some((r) => r.admin === 'tester' && r.action === '/api/seats' && r.detail.body.rotate === 'p2'), 'seat rotate audited');
  assert.ok(audit.some((r) => r.admin === 'tester' && r.action === 'act' && r.detail.ev.type === 'start' && r.detail.ok), 'start audited');
  assert.ok(audit.some((r) => r.action === '/api/new' && r.detail.ok === false && r.detail.reason === 'settings'), 'rejected change audited');
  const raw = JSON.stringify(audit);
  assert.ok(!raw.includes(codes.admin) && !raw.includes(codes.seats.p1), 'no secrets in audit');
  srv.kill('SIGKILL');
  await sleep(300);
  srv = start(['--venue', 'sim', '--port', String(port), '--data', data]);
  await waitFor(() => fetch(base + '/api/settings').then((r) => r.ok), 8000, 'restart');
  const st2 = await fetch(base + '/api/settings').then((r) => r.json());
  assert.equal(st2.current.players, 4);
  assert.match(fs.readFileSync(path.join(data, 'server.pid'), 'utf8'), /^\d+$/);
});
