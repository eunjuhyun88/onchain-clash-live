// node --test · 경기 진행: 선수 준비, 예약 시작, 라운드 사이 자동 시작, 모두 준비되면 자동 시작
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const { adminToken } = require('./admin-login');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
  const ctrl = new AbortController(); const o = { hello: [], evs: [], flows: [], close: () => ctrl.abort() };
  (async () => {
    try {
      const r = await fetch(url, { signal: ctrl.signal }); const rd = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const blk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(blk); const da = /^data: (.*)$/m.exec(blk);
          if (!ev || !da) continue;
          const d = JSON.parse(da[1]);
          if (ev[1] === 'hello') o.hello.push(d); else if (ev[1] === 'evs' || ev[1] === 'resume') o.evs.push(...(Array.isArray(d) ? d : d.evs)); else if (ev[1] === 'flow') { o.flows.push(d); o.flow = d; } else o[ev[1]] = d;
        }
      }
    } catch (e) {}
  })();
  return o;
}
// 서버는 같은 코드로 1초에 8번 넘게 보내면 막아요(slow) · 시험도 사람 속도로
const post = async (base, p, body) => { await sleep(140); return fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json()); };
test.after(() => { for (const p of procs) try { p.kill('SIGKILL'); } catch (e) {} });

test('경기 진행: 준비 · 예약 시작 · 라운드 사이 자동 시작 · 모두 준비', { timeout: 120000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-flow-'));
  const port = 22000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  const srv = start(['--venue', 'sim', '--port', String(port), '--data', data, '--fresh']);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
  const A = (ev) => post(base, '/api/act', { code: codes.admin, ev });
  const P = (seat, ev) => post(base, '/api/act', { code: codes.seats[seat], seat, ev });
  // 2명 · 3라운드(1분씩) 생존전
  const nw = await post(base, '/api/new', { code: codes.admin, settings: { players: 3, capital: 10000, rounds: [{ min: 1, keep: 2, lev: 20 }, { min: 1, keep: 1, lev: 20 }] } });
  assert.ok(nw.ok, JSON.stringify(nw));
  const S = stream(base + '/api/stream');
  await waitFor(() => S.hello.length && S.hello[S.hello.length - 1].flow, 8000, 'hello with flow');
  const h = S.hello[S.hello.length - 1];
  assert.equal(h.flow.kind, 'start'); assert.equal(h.flow.startAt, null); assert.deepEqual(h.flow.need, ['p1', 'p2', 'p3']);
  assert.ok(Math.abs(h.flow.now - Date.now()) < 3000, 'server clock in flow');

  // 준비: 선수만, 경기 전·라운드 사이에만. 운영 코드는 준비를 못 누르고, 선수 코드는 진행을 못 바꾼다
  assert.ok((await P('p1', { type: 'ready', on: true })).ok);
  await waitFor(() => S.flow && S.flow.ready.includes('p1'), 4000, 'ready p1');
  assert.equal((await A({ type: 'ready', on: true })).reason, 'role');
  assert.equal((await P('p1', { type: 'flow', kind: 'in', sec: 10 })).reason, 'role');
  assert.ok((await P('p1', { type: 'ready', on: false })).ok);
  await waitFor(() => S.flow && !S.flow.ready.includes('p1'), 4000, 'unready p1');

  // 예약: 10초보다 이르면 거절, 24시간 넘게도 거절. 취소. 쉬는 시간 범위
  assert.equal((await A({ type: 'flow', kind: 'at', at: Date.now() + 2000 })).reason, 'when');
  assert.equal((await A({ type: 'flow', kind: 'at', at: Date.now() + 25 * 3600 * 1000 })).reason, 'when');
  assert.equal((await A({ type: 'flow', kind: 'add', sec: 30 })).reason, 'nosched');
  assert.ok((await A({ type: 'flow', kind: 'in', sec: 120 })).ok);
  await waitFor(() => S.flow && S.flow.startAt > Date.now() + 100000, 4000, 'scheduled');
  assert.ok((await A({ type: 'flow', kind: 'add', sec: 60 })).ok);
  await waitFor(() => S.flow && S.flow.startAt > Date.now() + 160000, 4000, 'delayed');
  assert.ok((await A({ type: 'flow', kind: 'cancel' })).ok);
  await waitFor(() => S.flow && S.flow.startAt === null, 4000, 'cancelled');
  assert.equal((await A({ type: 'flow', kind: 'brk', sec: 700 })).reason, 'sec');
  assert.ok((await A({ type: 'flow', kind: 'brk', sec: 0 })).ok);
  await waitFor(() => S.flow && S.flow.breakSec === 0, 4000, 'break off');
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'flow.json'), 'utf8')).breakSec, 0, 'saved');

  // 예약 시작: 서버가 그 시각에 start를 넣는다
  const t0 = Date.now();
  assert.ok((await A({ type: 'flow', kind: 'in', sec: 10 })).ok);
  await waitFor(() => S.evs.some((e) => e.type === 'start'), 16000, 'scheduled start');
  const took = Date.now() - t0;
  assert.ok(took >= 9500 && took < 13000, 'started on time: ' + took);
  await waitFor(() => S.flow && S.flow.kind === null && S.flow.startAt === null, 4000, 'flow cleared while running');
  assert.equal((await P('p2', { type: 'ready', on: true })).reason, 'status', 'no ready while running');
  assert.equal((await A({ type: 'flow', kind: 'in', sec: 10 })).reason, 'status');

  // 라운드 끝 → 쉬는 시간 0(자동 안 함)이면 예약 없음
  assert.ok((await A({ type: 'end' })).ok);
  await waitFor(() => S.flow && S.flow.kind === 'next', 4000, 'break');
  assert.equal(S.flow.startAt, null);
  const out = S.evs.length;
  // 모두 준비되면 10초 뒤 자동: 살아 있는 두 명만 준비를 받는다
  assert.ok((await A({ type: 'flow', kind: 'auto', on: true })).ok);
  await waitFor(() => S.flow && S.flow.auto && S.flow.need.length === 2, 4000, 'two alive');
  const dead = ['p1', 'p2', 'p3'].find((k) => !S.flow.need.includes(k));
  assert.equal((await P(dead, { type: 'ready', on: true })).reason, 'player', 'eliminated seat cannot ready');
  for (const k of S.flow.need) assert.ok((await P(k, { type: 'ready', on: true })).ok);
  await waitFor(() => S.flow && S.flow.startAt, 4000, 'auto scheduled when all ready');
  assert.ok(S.flow.startAt - Date.now() > 7000 && S.flow.startAt - Date.now() <= 10500);
  await waitFor(() => S.evs.slice(out).some((e) => e.type === 'next'), 16000, 'next round by all-ready');

  // 쉬는 시간 10초로 두고 라운드를 끝내면 10초 뒤 마지막 라운드 결과… 여기서는 마지막 라운드라 끝나면 경기 종료
  assert.ok((await A({ type: 'flow', kind: 'auto', on: false })).ok);
  assert.ok((await A({ type: 'end' })).ok);
  await waitFor(() => S.evs.some((e) => e.type === 'end') || /종료|ended/.test(srv.out), 4000, 'ended');
  await waitFor(() => S.flow && S.flow.kind === null && S.flow.startAt === null, 4000, 'no flow after end');
  S.close();
});

test('경기 진행: 쉬는 시간을 두면 라운드 사이에 자동으로 다음 라운드, 서버를 다시 켜도 예약 유지', { timeout: 120000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-flow2-'));
  const port = 24000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  let srv = start(['--venue', 'sim', '--port', String(port), '--data', data, '--fresh']);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
  const A = (ev) => post(base, '/api/act', { code: codes.admin, ev });
  assert.ok((await post(base, '/api/new', { code: codes.admin, settings: { players: 3, capital: 10000, rounds: [{ min: 1, keep: 2, lev: 20 }, { min: 1, keep: 1, lev: 20 }] } })).ok);
  let S = stream(base + '/api/stream');
  await waitFor(() => S.hello.length && S.hello[S.hello.length - 1].flow, 8000, 'hello');
  assert.ok((await A({ type: 'flow', kind: 'brk', sec: 12 })).ok);
  assert.ok((await A({ type: 'start' })).ok);
  assert.ok((await A({ type: 'end' })).ok);
  await waitFor(() => S.flow && S.flow.kind === 'next' && S.flow.startAt, 4000, 'break scheduled');
  const at = S.flow.startAt; assert.ok(at - Date.now() > 9000 && at - Date.now() <= 12500, 'break 12s');
  // 서버를 다시 켜도 같은 경기 · 같은 예약(5초 넘게 남았으면)
  srv.kill('SIGKILL'); S.close(); await sleep(300);
  srv = start(['--venue', 'sim', '--port', String(port), '--data', data]);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up again');
  S = stream(base + '/api/stream');
  await waitFor(() => S.hello.length && S.hello[S.hello.length - 1].flow, 8000, 'hello again');
  const f = S.hello[S.hello.length - 1].flow;
  if (at - Date.now() > 5500) assert.equal(f.startAt, at, 'kept schedule');
  await waitFor(() => S.evs.some((e) => e.type === 'next') || S.hello.some((x) => (x.log || []).some((e) => e.type === 'next')), 20000, 'auto next after break');
  S.close();
});
