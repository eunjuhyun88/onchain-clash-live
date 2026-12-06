'use strict';
// 실시간 줄 입장권 · 시청자 요약 · 같은 요청 한 번만 · 운영 동시 조작(CAS)
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const { adminToken } = require('./admin-login');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { safeEq, makeTickets, makePool, makeSummary } = require('../live-gate.js');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, what) { const t = Date.now(); while (Date.now() - t < (ms || 8000)) { try { const v = await fn(); if (v) return v; } catch (e) {} await sleep(80); } throw new Error('timeout: ' + (what || '')); }
const procs = [];
function start(args, env) {
  const p = spawn(process.execPath, [path.join(ROOT, 'server.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, env) });
  p.stdout.on('data', () => {}); p.stderr.on('data', () => {});
  procs.push(p); return p;
}
test.after(() => { for (const p of procs) try { p.kill('SIGKILL'); } catch (e) {} });
const post = (base, p, body, headers) => fetch(base + p, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, headers || {}), body: JSON.stringify(body) });
const pj = (...a) => post(...a).then((r) => r.json());
// 줄을 열고 첫 응답 코드만 본다
const streamStatus = async (url) => { const ac = new AbortController(); const r = await fetch(url, { signal: ac.signal }); const s = r.status; ac.abort(); return s; };

test('입장권: 서명·만료·위조', () => {
  let t = 1000; const T = makeTickets('k'.repeat(32), () => t);
  const a = T.issue('player', 'p3', 5000);
  const o = T.check(a.t); assert.equal(o.r, 'player'); assert.equal(o.s, 'p3');
  // 내용을 바꾸면(좌석 바꿔치기) 서명이 안 맞는다
  const [body, sig] = a.t.split('.');
  const forged = Buffer.from(JSON.stringify(Object.assign(JSON.parse(Buffer.from(body, 'base64url')), { s: 'p1', r: 'admin' }))).toString('base64url') + '.' + sig;
  assert.equal(T.check(forged), null);
  assert.equal(makeTickets('x'.repeat(32), () => t).check(a.t), null, 'other key');
  assert.equal(T.check('garbage'), null); assert.equal(T.check(''), null); assert.equal(T.check(null), null);
  t = 7000; assert.equal(T.check(a.t), null, 'expired');
  assert.ok(safeEq('abc', 'abc')); assert.ok(!safeEq('abc', 'abd')); assert.ok(!safeEq('', '')); assert.ok(!safeEq('a', undefined));
});

test('공용 자리: 전체·주소당 한도', () => {
  const P = makePool(3, 2);
  assert.ok(P.take('a')); assert.ok(P.take('a')); assert.ok(!P.take('a'), 'per ip');
  assert.ok(P.take('b')); assert.ok(!P.take('c'), 'total');
  P.give('a'); assert.ok(P.take('c')); assert.equal(P.size(), 3);
  assert.ok(!makePool(0, 4).take('z'), 'locked');
});

test('요약: 지연·작은 차트·기기 정보 없음', () => {
  let t = 1e12;
  const m = { id: 'm1', s: { status: 'live', round: 0, cfg: { rounds: [{}] }, log: [1, 2, 3] } };
  let roi = 0.01; let delay = 0;
  const S = makeSummary({
    now: () => t, maxDelaySec: 300, match: () => m, roundName: (R, i) => ({ ko: i + 1 + '라운드', en: 'Round ' + (i + 1) }),
    standings: () => [{ id: 'p1', name: '가', en: 'A', team: 'x', role: 'y', equity: 1, start: 1, roi, peak: 1, out: null, rank: 1, wallet: '0xabc', addr: '0xdef' }],
    viewer: () => ({ cfg: { delaySec: delay }, cheers: { p1: 2 }, live: {}, polls: [], mine: 'p1' }),
  });
  S.tick();
  let b = JSON.parse(S.get().str);
  assert.equal(b.rows[0].roi, 0.01); assert.deepEqual(b.rows[0].spark, [0.01]); assert.equal(b.round.en, 'Round 1');
  assert.deepEqual(Object.keys(b.rows[0]).sort(), ['en', 'id', 'name', 'out', 'rank', 'roi', 'spark']);
  assert.ok(!/0xabc|0xdef|mine|did|equity/.test(S.get().str), 'no wallets, devices or money');
  // 1초 안의 두 번째 요청은 같은 글
  assert.equal(S.get(), S.get());
  // 지연 10초: 10초 전 순위가 나간다
  for (let i = 0; i < 15; i++) { t += 1000; roi = 0.01 + i / 100; S.tick(); }
  delay = 10; t += 1;
  b = JSON.parse(S.get().str);
  assert.equal(b.late, 10); assert.ok(b.rows[0].roi < roi, 'delayed'); assert.ok(Math.abs(b.rows[0].roi - 0.05) < 1e-9, String(b.rows[0].roi));
  // 스포일러 방지를 끈 시청자: 지연 없이 최신
  const raw = JSON.parse(S.get(true).str); assert.equal(raw.late, 0); assert.ok(Math.abs(raw.rows[0].roi - roi) < 1e-9);
  // 경기가 바뀌면 지연 고리·차트를 비운다
  m.id = 'm2'; S.tick(); t += 1001;
  b = JSON.parse(S.get().str); assert.equal(b.status, 'wait'); assert.deepEqual(b.rows, []);
});

test('서버: 잠긴 실시간 줄 · 요약 비밀값 · 같은 응원 한 번 · 운영 CAS', { timeout: 60000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-gate-'));
  const port = 29000 + Math.floor(Math.random() * 900); const base = 'http://127.0.0.1:' + port;
  const SECRET = 'live-secret-for-test-0123456789'; const BKEY = 'broadcast-key-for-test-0123456789';
  start(['--venue', 'sim', '--port', String(port), '--data', data, '--fresh'], { STREAM_PUBLIC: '0', LIVE_ORIGIN_SECRET: SECRET, BROADCAST_KEY: BKEY });
  await waitFor(() => fetch(base + '/api/health').then((r) => r.ok), 10000, 'up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); const admin = await adminToken(base);
  assert.ok((await pj(base, '/api/new', { code: admin, settings: { players: 4, capital: 100000, rounds: [{ min: 5, keep: 2, lev: 20 }] } })).ok);
  await sleep(1500);

  // 실시간 줄: 입장권 없음 → 503(공용 자리 0), 가짜 입장권 → 401, 진짜 → 200
  assert.equal(await streamStatus(base + '/api/stream?lite=1'), 503);
  assert.equal(await streamStatus(base + '/api/stream?lite=1&t=abc.def'), 401);
  assert.equal((await pj(base, '/api/ticket', { code: 'wrong' })).reason, 'code');
  assert.equal((await pj(base, '/api/ticket', { key: 'wrong' })).reason, 'code');
  const ta = await pj(base, '/api/ticket', { code: admin }); assert.ok(ta.ok && ta.t);
  assert.equal(await streamStatus(base + '/api/stream?lite=1&t=' + encodeURIComponent(ta.t)), 200);
  const tb = await pj(base, '/api/ticket', { key: BKEY }); assert.ok(tb.ok);
  const tp = await pj(base, '/api/ticket', { code: codes.seats.p2, seat: 'p2' }); assert.ok(tp.ok);
  const tobs = await pj(base, '/api/ticket', { code: admin, kind: 'broadcast', days: 9 }); assert.ok(tobs.ok && tobs.exp - Date.now() <= 3 * 86400e3 + 1000);

  // 요약·응원: 비밀값 없으면 403, /watch 는 리그 생중계로
  assert.equal((await fetch(base + '/api/summary')).status, 403);
  assert.equal((await post(base, '/api/viewer/cheer', { pid: 'p1' })).status, 403);
  const w = await fetch(base + '/watch?src=x', { redirect: 'manual' }); assert.equal(w.status, 302); assert.match(w.headers.get('location'), /\/live\?src=x$/);
  const H = { 'x-live-secret': SECRET, 'x-viewer-ip': '203.0.113.9' };
  const s1 = await fetch(base + '/api/summary', { headers: H }); assert.equal(s1.status, 200);
  const sum = await s1.json(); assert.equal(sum.rows.length, 4); assert.ok(!('mine' in sum));
  assert.equal((await fetch(base + '/api/summary', { headers: Object.assign({ 'if-none-match': s1.headers.get('etag') }, H) })).status, 304);
  // 같은 cid 두 번: 두 번째(다른 선수)는 적용되지 않고 첫 결과
  const did = 'device-test-aaaaaaaaaaaa';
  const c1 = await pj(base, '/api/viewer/cheer', { pid: 'p1', did, cid: 'cheer-0001' }, H); assert.ok(c1.ok); assert.equal(c1.mine, 'p1');
  const c2 = await pj(base, '/api/viewer/cheer', { pid: 'p3', did, cid: 'cheer-0001' }, H); assert.ok(c2.dup); assert.equal(c2.mine, 'p1');
  await sleep(1100);
  assert.deepEqual((await fetch(base + '/api/summary', { headers: H }).then((r) => r.json())).cheers, { p1: 1 });

  // 운영 CAS: 화면이 본 상태로 시작 → 같은 화면을 본 두 번째 누름은 stale
  const x = { status: 'setup', round: 0 };
  const a1 = await pj(base, '/api/act', { code: admin, ev: { type: 'start' }, expect: x }); assert.ok(a1.ok, JSON.stringify(a1));
  const a2 = await pj(base, '/api/act', { code: admin, ev: { type: 'start' }, expect: x }); assert.equal(a2.reason, 'stale');
  const n1 = await pj(base, '/api/new', { code: admin, type: 'survival', expect: { mid: 'not-this-one' } }); assert.equal(n1.reason, 'stale');
});

test('시청자가 몰려도: 같은 응원 막이가 밀려나지 않고, 전체 한도를 넘으면 바로 429', { timeout: 60000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-gate2-'));
  const port = 29000 + Math.floor(Math.random() * 900); const base = 'http://127.0.0.1:' + port;
  const SECRET = 'live-secret-for-test-0123456789';
  start(['--venue', 'sim', '--port', String(port), '--data', data, '--fresh'], { STREAM_PUBLIC: '0', LIVE_ORIGIN_SECRET: SECRET, VIEWER_RPS: '4000' });
  await waitFor(() => fetch(base + '/api/health').then((r) => r.ok), 10000, 'up');
  const admin = await adminToken(base);
  assert.ok((await pj(base, '/api/new', { code: admin, settings: { players: 4, capital: 100000, rounds: [{ min: 5, keep: 2, lev: 20 }] } })).ok);
  await sleep(1200);
  const H = (i) => ({ 'x-live-secret': SECRET, 'x-viewer-ip': '10.1.' + (i >> 8) + '.' + (i & 255) });
  const did = 'device-first-aaaaaaaaaaa';
  assert.equal((await pj(base, '/api/viewer/cheer', { pid: 'p1', did, cid: 'cheer-first' }, H(0))).mine, 'p1');
  // 다른 기기 6000명이 응원한 뒤(예전 공용 기억 5000칸을 넘는 수) 같은 cid를 다시 보내도 중복으로 막힌다
  for (let k = 0; k < 6; k++) await Promise.all(Array.from({ length: 1000 }, (_, j) => { const i = k * 1000 + j + 1; return pj(base, '/api/viewer/cheer', { pid: 'p2', did: 'device-many-' + String(i).padStart(10, '0'), cid: 'c-' + i + '-xyz' }, H(i)); }));
  const again = await pj(base, '/api/viewer/cheer', { pid: 'p3', did, cid: 'cheer-first' }, H(0));
  assert.ok(again.dup, JSON.stringify(again)); assert.equal(again.mine, 'p1');
  // 운영 주문 기억(CIDS)도 시청자에 밀려나지 않는다: 관리자 같은 cid 두 번 → 두 번째는 dup
  const x = { status: 'setup', round: 0 };
  const a1 = await pj(base, '/api/act', { code: admin, cid: 'admin-op-0001', ev: { type: 'start' }, expect: x }); assert.ok(a1.ok, JSON.stringify(a1));
  await Promise.all(Array.from({ length: 1000 }, (_, j) => pj(base, '/api/viewer/answer', { poll: 'none', opt: 0, did: 'device-many-' + String(j + 1).padStart(10, '0'), cid: 'a-' + j + '-xyz' }, H(j + 1))));
  assert.ok((await pj(base, '/api/act', { code: admin, cid: 'admin-op-0001', ev: { type: 'start' }, expect: x })).dup);

  // 전체 한도: 초당 5(순간 10)로 띄우면 넘친 요청은 바로 429, 운영 요청은 그대로
  const port2 = port + 1000; const base2 = 'http://127.0.0.1:' + port2;
  start(['--venue', 'sim', '--port', String(port2), '--data', fs.mkdtempSync(path.join(os.tmpdir(), 'clash-gate3-')), '--fresh'], { STREAM_PUBLIC: '0', LIVE_ORIGIN_SECRET: SECRET, VIEWER_RPS: '5' });
  await waitFor(() => fetch(base2 + '/api/health').then((r) => r.ok), 10000, 'up2');
  const codes = await Promise.all(Array.from({ length: 40 }, (_, i) => fetch(base2 + '/api/viewer/state?did=device-many-' + String(i).padStart(10, '0'), { headers: H(i) }).then((r) => r.status)));
  assert.ok(codes.filter((c) => c === 200).length <= 11, codes.join()); assert.ok(codes.filter((c) => c === 429).length >= 29, codes.join());
  assert.equal((await fetch(base2 + '/api/health')).status, 200);
});
