// node --test · 시청 페이지(/watch): 기기당 응원 1표, 서버 시계로 닫히는 예측 투표, 정답, 순위 지연 설정 검사, 속도 제한, 재시작 뒤에도 남기
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const { adminToken } = require('./admin-login');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createViewer, makeLimiter, parseYoutube, parseStreams, ytLive, cleanSrc } = require('../viewer.js');

const D1 = 'device-aaaaaaaaaaaa-1', D2 = 'device-bbbbbbbbbbbb-2';
const PIDS = ['p1', 'p2', 'p3'];
const mk = (start) => { const c = { t: start || 1e12 }; return { c, v: createViewer({ now: () => c.t }) }; };

test('응원: 기기 하나에 한 표, 바꾸면 옮겨 가요', () => {
  const { v } = mk();
  assert.deepStrictEqual(v.cheer(D1, 'p1', PIDS).cheers, { p1: 1 });
  assert.deepStrictEqual(v.cheer(D1, 'p1', PIDS).cheers, { p1: 1 }); // 같은 선수를 또 눌러도 1표
  assert.deepStrictEqual(v.cheer(D1, 'p2', PIDS).cheers, { p2: 1 }); // 옮겨 가요
  assert.deepStrictEqual(v.cheer(D2, 'p2', PIDS).cheers, { p2: 2 });
  assert.strictEqual(v.myCheer(D1), 'p2');
  const bad = v.cheer(D1, 'p9', PIDS); assert.strictEqual(bad.reason, 'player'); assert.ok(bad.msg.ko && bad.msg.en);
  assert.strictEqual(v.cheer('short', 'p1', PIDS).reason, 'device');
  assert.strictEqual(v.cheer(D1, 'p1', null).reason, 'match');
  assert.deepStrictEqual(v.pub().cheers, { p2: 2 });
});

test('새 경기가 열리면 응원은 새로 세요', () => {
  const { v } = mk();
  v.matchSeen('1'); v.cheer(D1, 'p1', PIDS); v.matchSeen('1');
  assert.deepStrictEqual(v.cheers(), { p1: 1 });
  v.matchSeen('2'); assert.deepStrictEqual(v.cheers(), {});
});

const POLL = (extra) => Object.assign({ qKo: '누가 이겨요?', qEn: 'Who wins?', options: [{ ko: '1번', en: 'One' }, { ko: '2번', en: 'Two' }], closeMin: 5 }, extra);

test('예측: 마감은 서버 시계로 정하고 늦은 답은 KO/EN 이유와 함께 거절해요', () => {
  const { c, v } = mk();
  const id = v.createPoll(POLL()).poll.id;
  assert.strictEqual(v.answer(D1, id, 0).ok, true);
  assert.strictEqual(v.answer(D1, id, 1).reason, 'answered'); // 기기당 한 번
  assert.strictEqual(v.answer(D2, id, 7).reason, 'option');
  assert.strictEqual(v.answer(D2, 'nope', 0).reason, 'poll');
  assert.strictEqual(v.state(D2).polls[0].counts, undefined); // 마감 전에는 집계를 안 보여줘요
  c.t += 5 * 60000; // 마감 시각 정각부터 닫혀요
  const late = v.answer(D2, id, 1);
  assert.strictEqual(late.ok, false); assert.strictEqual(late.reason, 'closed');
  assert.ok(late.msg.ko.length > 0 && /closed/i.test(late.msg.en));
  const st = v.state(D2).polls[0];
  assert.strictEqual(st.closed, true); assert.deepStrictEqual(st.counts, [1, 0]); assert.strictEqual(st.total, 1);
});

test('예측: 만들 때 입력을 검사해요', () => {
  const { v } = mk();
  assert.strictEqual(v.createPoll(POLL({ qEn: '' })).reason, 'question');
  assert.strictEqual(v.createPoll(POLL({ options: [{ ko: 'a', en: 'a' }] })).reason, 'options');
  assert.strictEqual(v.createPoll(POLL({ options: Array.from({ length: 7 }, () => ({ ko: 'a', en: 'a' })) })).reason, 'options');
  assert.strictEqual(v.createPoll(POLL({ options: [{ ko: 'a', en: '' }, { ko: 'b', en: 'b' }] })).reason, 'options');
  assert.strictEqual(v.createPoll(POLL({ closeMin: -1 })).reason, 'closeAt');
  assert.strictEqual(v.createPoll(POLL({ closeMin: 60 * 24 * 8 })).reason, 'closeAt');
  assert.strictEqual(v.createPoll(POLL({ options: Array.from({ length: 6 }, (_, i) => ({ ko: 'k' + i, en: 'e' + i })) })).ok, true);
});

test('예측: 정답을 정하면 닫히고 맞았는지 보여요', () => {
  const { v } = mk();
  const id = v.createPoll(POLL()).poll.id;
  v.answer(D1, id, 0); v.answer(D2, id, 1);
  assert.strictEqual(v.resolvePoll(id, 5).reason, 'option');
  assert.strictEqual(v.resolvePoll(id, 1).ok, true);
  const a = v.state(D1).polls[0], b = v.state(D2).polls[0];
  assert.strictEqual(a.closed, true); assert.strictEqual(a.resolved, true); assert.strictEqual(a.correct, 1);
  assert.strictEqual(a.right, false); assert.strictEqual(b.right, true);
  assert.strictEqual(v.state('device-cccccccccccc-3').polls[0].right, undefined); // 안 고른 사람은 맞고 틀림이 없어요
  assert.strictEqual(v.answer('device-cccccccccccc-3', id, 0).reason, 'closed');
  assert.strictEqual(v.removePoll(id).ok, true); assert.strictEqual(v.state(D1).polls.length, 0);
});

test('순위 지연 설정: 0~300 정수만, 유튜브는 ID나 주소만', () => {
  const { v } = mk();
  assert.strictEqual(v.cfg().delaySec, 0); // 기본은 지연 없음
  for (const bad of [-1, 301, 1.5, 'abc', '', null, NaN, '12.5', '1e2']) assert.strictEqual(v.setConfig({ delaySec: bad }).reason, 'delay', String(bad));
  assert.strictEqual(v.cfg().delaySec, 0);
  assert.strictEqual(v.setConfig({ delaySec: '45' }).cfg.delaySec, 45);
  assert.strictEqual(v.setConfig({ delaySec: 300 }).cfg.delaySec, 300);
  assert.strictEqual(v.setConfig({ ytKo: 'dQw4w9WgXcQ', ytEn: 'https://youtu.be/dQw4w9WgXcQ?t=3' }).ok, true);
  assert.deepStrictEqual(v.cfg(), { ytKo: 'dQw4w9WgXcQ', ytEn: 'dQw4w9WgXcQ', delaySec: 300, streams: [] });
  assert.strictEqual(v.setConfig({ ytKo: 'javascript:alert(1)' }).reason, 'youtube');
  assert.strictEqual(parseYoutube('https://www.youtube.com/watch?v=dQw4w9WgXcQ&x=1'), 'dQw4w9WgXcQ');
  assert.strictEqual(parseYoutube('https://evil.example/watch?v=dQw4w9WgXcQ'), null);
  assert.strictEqual(cleanSrc('X_Space'), 'x_space'); assert.strictEqual(cleanSrc('a b<script>'), '(other)'); assert.strictEqual(cleanSrc(null), '(none)');
});

test('유튜브 채널: @핸들·채널 ID·채널 주소를 받고, 추가 방송은 "이름, 채널" 줄로', () => {
  const UC = 'UCSJ4gkVC6NrvII8umztf0Ow';
  assert.strictEqual(parseYoutube('@LofiGirl'), '@LofiGirl');
  assert.strictEqual(parseYoutube('https://www.youtube.com/@LofiGirl/live'), '@LofiGirl');
  assert.strictEqual(parseYoutube(`https://www.youtube.com/channel/${UC}/streams`), UC);
  assert.strictEqual(parseYoutube('https://www.youtube.com/@' + encodeURIComponent('민수짱')), '@민수짱');
  for (const bad of ['@a', '@x/y', 'https://www.youtube.com/@a"b', 'https://evil.example/@LofiGirl', 'UC123']) assert.strictEqual(parseYoutube(bad), null, bad);
  assert.deepStrictEqual(parseStreams('민수, @minsu1\n\nOfficial, Main, ' + UC), [{ name: '민수', yt: '@minsu1' }, { name: 'Official, Main', yt: UC }]);
  for (const bad of ['@minsu1', ', @minsu1', 'a, nope', Array.from({ length: 13 }, (_, i) => `p${i}, @chan${i}x`).join('\n'), 'x'.repeat(31) + ', @minsu1']) assert.strictEqual(parseStreams(bad), null, bad.slice(0, 40));
  const { v } = mk();
  assert.strictEqual(v.setConfig({ streams: 'nope' }).reason, 'streams');
  assert.deepStrictEqual(v.setConfig({ ytKo: '@official', streams: '민수, @minsu1' }).cfg.streams, [{ name: '민수', yt: '@minsu1' }]);
});

test('유튜브 채널: 라이브 영상만 화면에 보내고, 확인이 실패하면 직전 값을 지켜요', async () => {
  const { v } = mk();
  v.setConfig({ ytKo: '@official', ytEn: 'dQw4w9WgXcQ', streams: '민수, @minsu1\n지수, @jisu1' });
  const asked = [];
  let ans = { '@official': { vid: 'AAAAAAAAAAA', why: 'live' }, '@minsu1': { vid: '', why: 'noembed' }, '@jisu1': { vid: 'BBBBBBBBBBB', why: 'live' } };
  assert.strictEqual(await v.refreshLive(async (r) => { asked.push(r); return ans[r]; }), true);
  assert.deepStrictEqual(asked.sort(), ['@jisu1', '@minsu1', '@official']); // 영상 ID는 묻지 않아요
  assert.deepStrictEqual(v.pub().live, { '@official': 'AAAAAAAAAAA', '@jisu1': 'BBBBBBBBBBB' });
  assert.strictEqual(v.admin().live['@minsu1'].why, 'noembed');
  assert.strictEqual(await v.refreshLive(async (r) => { if (r === '@jisu1') throw new Error('net'); return ans[r]; }), false);
  assert.strictEqual(v.pub().live['@jisu1'], 'BBBBBBBBBBB'); assert.strictEqual(v.admin().live['@jisu1'].why, 'error');
  ans = { '@official': { vid: '', why: 'offline' }, '@minsu1': { vid: '', why: 'offline' }, '@jisu1': { vid: '', why: 'offline' } };
  assert.strictEqual(await v.refreshLive(async (r) => ans[r]), true);
  assert.deepStrictEqual(v.state(D1).live, {});
});

test('유튜브 채널 페이지 읽기: 라이브·꺼짐·퍼가기 꺼짐·없는 채널', async () => {
  const page = (h, status = 200) => async () => ({ status, ok: status < 400, text: async () => h });
  const canon = '<link rel="canonical" href="https://www.youtube.com/watch?v=4t4AQ15yj1M">';
  assert.deepStrictEqual(await ytLive('@x1x', page(canon + '"isLive":true')), { vid: '4t4AQ15yj1M', why: 'live' });
  assert.deepStrictEqual(await ytLive('@x1x', page(canon + '"isLive":true,"playableInEmbed":false')), { vid: '', why: 'noembed' });
  assert.deepStrictEqual(await ytLive('@x1x', page(canon + '"isUpcoming":true')), { vid: '', why: 'upcoming' });
  assert.deepStrictEqual(await ytLive('@x1x', page('<link rel="canonical" href="https://www.youtube.com/channel/UCSJ4gkVC6NrvII8umztf0Ow">')), { vid: '', why: 'offline' });
  assert.deepStrictEqual(await ytLive('@x1x', page('', 404)), { vid: '', why: 'nochannel' });
  await assert.rejects(ytLive('@x1x', page('', 500)));
  let url = ''; await ytLive('@민수짱', async (u) => { url = u; return { status: 404 }; });
  assert.strictEqual(url, 'https://www.youtube.com/@' + encodeURIComponent('민수짱') + '/live');
});

test('속도 제한: 토큰 버킷이 비면 막고 시간이 지나면 다시 채워요', () => {
  const c = { t: 0 }; const lim = makeLimiter(3, 1, () => c.t);
  assert.deepStrictEqual([1, 2, 3, 4].map(() => lim.take('ip')), [true, true, true, false]);
  assert.strictEqual(lim.take('other'), true); // 키마다 따로
  c.t += 2000; assert.deepStrictEqual([lim.take('ip'), lim.take('ip'), lim.take('ip')], [true, true, false]);
});

test('저장: 다시 읽어도 응원·투표·설정·src가 남아요', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clash-view-')), 'viewer.json');
  const a = createViewer({ file: f });
  a.matchSeen('7'); a.cheer(D1, 'p1', PIDS); a.setConfig({ delaySec: 20, ytEn: 'dQw4w9WgXcQ' }); a.hit('tw');
  const id = a.createPoll(POLL()).poll.id; a.answer(D1, id, 1); a.flush();
  const b = createViewer({ file: f });
  assert.deepStrictEqual(b.cheers(), { p1: 1 }); assert.strictEqual(b.cfg().delaySec, 20); assert.strictEqual(b.srcCounts().tw, 1);
  assert.strictEqual(b.state(D1).polls[0].mine, 1); assert.strictEqual(b.answer(D1, id, 0).reason, 'answered');
  b.matchSeen('7'); assert.deepStrictEqual(b.cheers(), { p1: 1 }); // 같은 경기면 그대로
});

// ---- 서버를 실제로 띄워서
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.join(__dirname, '..');
const procs = [];
function start(args) {
  const p = spawn(process.execPath, [path.join(ROOT, 'server.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = ''; p.stdout.on('data', (d) => { p.out += d; }); p.stderr.on('data', (d) => { p.out += d; });
  procs.push(p); return p;
}
async function waitFor(fn, ms, what) { const t = Date.now(); while (Date.now() - t < (ms || 8000)) { try { const v = await fn(); if (v) return v; } catch (e) {} await sleep(100); } throw new Error('timeout: ' + (what || '')); }
const jpost = (base, p, body, headers) => fetch(base + p, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, headers), body: JSON.stringify(body) });
test.after(() => { for (const p of procs) try { p.kill('SIGKILL'); } catch (e) {} });

test('서버: /watch 페이지, 응원 1표, 예측 투표, 운영자만 설정, 감사 기록, 재시작 뒤에도 남기', { timeout: 60000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-watch-'));
  const port = 26000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  const args = ['--venue', 'sim', '--port', String(port), '--data', data];
  let srv = start([...args, '--fresh']);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up');
  const tok = await adminToken(base);
  const nw = await jpost(base, '/api/new', { code: tok, settings: { players: 3, capital: 10000, rounds: [{ min: 1, keep: 1, lev: 20 }] } }).then((x) => x.json());
  assert.strictEqual(nw.ok, true, JSON.stringify(nw));

  // 페이지: 아무나 열 수 있고, 라이브 정보가 들어 있고, ?src 를 세요
  const pg = await fetch(base + '/watch?src=TW_Space').then((r) => r.text());
  assert.ok(pg.includes('window.CLASH_LIVE=') && pg.includes('"role":"watch"') && pg.includes('/api/viewer/state'));
  assert.ok((await fetch(base + '/watch/42').then((r) => r.text())).includes('"matchId":"42"'));
  await fetch(base + '/watch?src=bad%20tag%3Cx');

  // 시청자: 쿠키 없이 와도 기기 번호를 받고 한 표만 세요
  const st = await fetch(base + `/api/viewer/state?did=${D1}`);
  const s0 = await st.json();
  assert.strictEqual(s0.ok, true); assert.strictEqual(s0.id, D1); assert.ok(/oc_did=.*HttpOnly/.test(st.headers.get('set-cookie') || ''));
  assert.ok(s0.mid != null);
  const ck = (id) => ({ cookie: 'oc_did=' + id });
  let r = await jpost(base, '/api/viewer/cheer', { pid: 'p1' }, ck(D1)).then((x) => x.json()); assert.deepStrictEqual(r.cheers, { p1: 1 });
  r = await jpost(base, '/api/viewer/cheer', { pid: 'p3', did: 'device-zzzzzzzzzzzz-9' }, ck(D1)).then((x) => x.json()); // 쿠키가 본문 값보다 먼저예요
  assert.deepStrictEqual(r.cheers, { p3: 1 });
  r = await jpost(base, '/api/viewer/cheer', { pid: 'p99' }, ck(D2)).then((x) => x.json()); assert.strictEqual(r.reason, 'player');
  r = await jpost(base, '/api/viewer/cheer', { pid: 'p3' }, ck(D2)).then((x) => x.json()); assert.deepStrictEqual(r.cheers, { p3: 2 });
  assert.strictEqual((await jpost(base, '/api/viewer/cheer', { pid: 'x'.repeat(2000) }, ck(D2))).status, 413);

  // 운영자만 설정·투표를 바꿔요
  const adm = (b) => jpost(base, '/api/viewer/admin', b).then((x) => x.json());
  assert.strictEqual((await adm({ op: 'config', delaySec: 10 })).reason, 'code');
  assert.strictEqual((await adm({ code: 'wrong', op: 'poll' })).reason, 'code');
  assert.strictEqual((await adm({ code: tok, op: 'config', delaySec: 999 })).reason, 'delay');
  r = await adm({ code: tok, op: 'config', delaySec: 12, ytKo: 'dQw4w9WgXcQ', ytEn: 'https://youtu.be/9bZkp7q19f0' }); assert.strictEqual(r.ok, true);
  assert.strictEqual((await fetch(base + `/api/viewer/state?did=${D1}`).then((x) => x.json())).cfg.delaySec, 12);
  r = await adm({ code: tok, op: 'poll', qKo: '질문', qEn: 'Q', options: [{ ko: 'a', en: 'a' }, { ko: 'b', en: 'b' }], closeMin: 10 });
  assert.strictEqual(r.ok, true); const pid = r.poll.id;
  assert.strictEqual((await jpost(base, '/api/viewer/answer', { poll: pid, opt: 1 }, ck(D1)).then((x) => x.json())).ok, true);
  assert.strictEqual((await jpost(base, '/api/viewer/answer', { poll: pid, opt: 0 }, ck(D1)).then((x) => x.json())).reason, 'answered');
  r = await adm({ code: tok, op: 'close', poll: pid }); assert.strictEqual(r.ok, true);
  const late = await jpost(base, '/api/viewer/answer', { poll: pid, opt: 0 }, ck(D2)).then((x) => x.json());
  assert.strictEqual(late.reason, 'closed'); assert.ok(late.msg.ko && late.msg.en);
  assert.strictEqual((await adm({ code: tok, op: 'resolve', poll: pid, opt: 1 })).ok, true);
  const mine = (await fetch(base + '/api/viewer/state', { headers: ck(D1) }).then((x) => x.json())).polls[0];
  assert.strictEqual(mine.right, true); assert.deepStrictEqual(mine.counts, [0, 1]);
  const a = await adm({ code: tok, op: 'state' });
  assert.ok(a.src.tw_space >= 1 && a.src['(other)'] >= 1);

  // 감사 기록: 운영자가 바꾼 것은 남고 읽기(state)는 안 남아요
  const audit = fs.readFileSync(path.join(data, 'audit.jsonl'), 'utf8');
  assert.ok(audit.includes('/api/viewer/admin') && audit.includes('"delaySec":12') && audit.includes(pid));
  assert.ok(!audit.includes(tok));

  // 다시 켜도 남아요
  srv.kill('SIGTERM'); await waitFor(() => srv.exitCode !== null, 5000, 'exit');
  const stillSame = fs.existsSync(path.join(data, 'viewer.json')); assert.ok(stillSame);
  srv = start(args);
  await waitFor(() => fetch(base + '/').then((x) => x.ok), 8000, 'server up again');
  const again = await fetch(base + '/api/viewer/state', { headers: ck(D1) }).then((x) => x.json());
  assert.strictEqual(again.cfg.delaySec, 12); assert.strictEqual(again.polls[0].correct, 1);
});

test('서버: 속도 제한이 넘치는 요청을 429로 막아요', { timeout: 30000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-watch-rl-'));
  const port = 28000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  start(['--venue', 'sim', '--port', String(port), '--data', data, '--fresh']);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up');
  const codes = []; for (let i = 0; i < 12; i++) codes.push((await jpost(base, '/api/viewer/cheer', { pid: 'p1' }, { cookie: 'oc_did=' + D1 })).status);
  assert.ok(codes.slice(0, 3).every((c) => c === 200)); assert.ok(codes.includes(429), codes.join(','));
  const j = await jpost(base, '/api/viewer/cheer', { pid: 'p1' }, { cookie: 'oc_did=' + D1 }).then((x) => x.json());
  assert.strictEqual(j.reason, 'slow'); assert.ok(j.msg.ko && j.msg.en);
});

test('3만 명: 응원·마감된 투표 읽기가 매번 전체를 세지 않는다', () => {
  const { c, v } = mk();
  v.matchSeen('m1');
  const pid = v.createPoll({ qKo: '누가?', qEn: 'Who?', options: [{ ko: 'a', en: 'a' }, { ko: 'b', en: 'b' }], closeMin: 1 }).poll.id;
  const ds = Array.from({ length: 30000 }, (_, i) => 'device-load-' + String(i).padStart(8, '0'));
  const t0 = Date.now();
  for (const [i, d] of ds.entries()) { v.cheer(d, PIDS[i % 3], PIDS); v.answer(d, pid, i % 2); }
  c.t += 61000;
  for (const d of ds) v.state(d);
  assert.ok(Date.now() - t0 < 3000, 'took ' + (Date.now() - t0) + 'ms');
  const s = v.state(ds[0]);
  assert.deepStrictEqual(s.cheers, { p1: 10000, p2: 10000, p3: 10000 });
  assert.deepStrictEqual(s.polls[0].counts, [15000, 15000]);
});

test('좌석 선수가 리그 프로필에 적은 채널은 시청자 목록에만 자동으로 붙어요(저장·운영 입력칸에는 안 들어가요)', async () => {
  let seats = [{ name: '민수', yt: '@minsu1' }, { name: '지수', yt: '@jisu1' }, { name: '이상', yt: 'https://evil.com/x' }, { name: '', yt: '@noname' }];
  const v = createViewer({ auto: () => seats });
  v.setConfig({ ytKo: '@official', streams: '민수 직접, @minsu1' });
  // 운영자가 이미 넣은 채널은 한 번만, 틀린 채널·이름 없는 건 빠진다
  assert.deepStrictEqual(v.pub().cfg.streams, [{ name: '민수 직접', yt: '@minsu1' }, { name: '지수', yt: '@jisu1' }]);
  assert.deepStrictEqual(v.state(null).cfg.streams, v.pub().cfg.streams);
  // 운영 화면은 직접 넣은 것만 입력칸에, 자동은 따로
  const a = v.admin();
  assert.deepStrictEqual(a.cfg.streams, [{ name: '민수 직접', yt: '@minsu1' }]);
  assert.deepStrictEqual(a.auto, [{ name: '지수', yt: '@jisu1' }]);
  assert.deepStrictEqual(v.cfg().streams, [{ name: '민수 직접', yt: '@minsu1' }]);
  // 자동 채널도 라이브를 확인한다
  const asked = [];
  await v.refreshLive(async (ref) => { asked.push(ref); return { vid: '', why: 'offline' }; });
  assert.deepStrictEqual(asked.sort(), ['@jisu1', '@minsu1', '@official']);
  // 좌석이 바뀌면 바로 따라간다, 12개를 넘지 않는다
  seats = Array.from({ length: 20 }, (_, i) => ({ name: '선수' + i, yt: '@player' + i }));
  assert.strictEqual(v.pub().cfg.streams.length, 12);
  seats = null; // 리그 정보가 깨져도 시청 페이지는 그대로
  assert.deepStrictEqual(v.pub().cfg.streams, [{ name: '민수 직접', yt: '@minsu1' }]);
});
