// node --test · 0.5 서버: 지정가·익절·손절 루프, 차트 봉, 거래 화면, 테스트넷 체결(가짜 거래소)과 맞추기
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const { adminToken } = require('./admin-login');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const V = require('../evm.js');
const { makeMock } = require('./mock-aster.js');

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
  const ctrl = new AbortController(); const o = { hello: [], evs: [], trades: [], mkt: null, book: null, close: () => ctrl.abort() };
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
          if (ev[1] === 'hello') o.hello.push(d); else if (ev[1] === 'evs' || ev[1] === 'resume') o.evs.push(...(Array.isArray(d) ? d : d.evs)); else if (ev[1] === 'trades') o.trades.push(d); else o[ev[1]] = d;
        }
      }
    } catch (e) {}
  })();
  return o;
}
const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
test.after(() => { for (const p of procs) try { p.kill('SIGKILL'); } catch (e) {} });

test('모의 체결: 지정가가 닿으면 서버가 체결, 익절이 닿으면 닫기, 차트 봉·체결 목록·시장 정보, 거래 화면', { timeout: 90000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash5-'));
  const port = 20000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  start(['--venue', 'sim', '--port', String(port), '--data', data, '--fresh']);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
  // 글꼴은 서버가 직접 준다(인터넷 없이도 같은 모양), 폴더 밖 파일은 못 읽는다, 현장 점검 화면과 점검 결과
  const fc = await fetch(base + '/fonts/fonts.css');
  assert.equal(fc.status, 200); assert.match(await fc.text(), /Londrina Solid[\s\S]*Do Hyeon|Do Hyeon[\s\S]*Londrina Solid/);
  const fw = await fetch(base + '/fonts/londrina-solid-latin-900-normal.woff2');
  assert.equal(fw.status, 200); assert.equal(fw.headers.get('content-type'), 'font/woff2');
  assert.equal((await fetch(base + '/fonts/%2e%2e/server.js')).status, 404);
  assert.equal((await fetch(base + '/fonts/nope.woff2')).status, 404);
  const ckp = await fetch(base + '/check'); assert.equal(ckp.status, 200); assert.match(await ckp.text(), /현장 점검/);
  const ck = await fetch(base + '/api/check').then((r) => r.json());
  assert.ok(ck.ok && ck.rows.length >= 4 && ck.rows.every((x) => ['ok', 'warn', 'bad'].includes(x.state)), JSON.stringify(ck));
  assert.equal(ck.rows[0].state, 'ok', 'sim feed is live');
  for (const pg of ['/', '/admin', '/broadcast/ko', '/player/1']) assert.match(await fetch(base + pg).then((r) => r.text()), /\/fonts\/fonts\.css/, pg + ' uses bundled fonts');
  const es = stream(base + '/api/stream');
  await waitFor(() => es.hello[0], 8000, 'hello');
  // 화면마다 보는 코인만: ?book=ETH로 열면 ETH 호가만, /api/watch로 BTC로 바꾸면 BTC만. 보는 코인 없는 화면은 모든 코인
  const ew = stream(base + '/api/stream?book=ETH');
  await waitFor(() => ew.sid && ew.book && ew.book.ETH, 5000, 'watch stream');
  assert.deepEqual(Object.keys(ew.book), ['ETH']);
  assert.equal((await post(base, '/api/watch', { sid: 'nope', coin: 'BTC' })).reason, 'sid');
  assert.equal((await post(base, '/api/watch', { sid: ew.sid.sid, coin: 'NOPE' })).reason, 'coin');
  assert.ok((await post(base, '/api/watch', { sid: ew.sid.sid, coin: 'BTC' })).ok);
  await sleep(400);
  assert.deepEqual(Object.keys(ew.book), ['BTC']);
  await waitFor(() => es.book && Object.keys(es.book).length >= 4, 3000, 'all coins for unwatched screens');
  ew.close();
  await waitFor(() => es.trades.length && es.mkt && es.book, 5000, 'trades, mkt, book');
  assert.ok(es.mkt.BTC.mark > 0 && es.mkt.BTC.fund && es.mkt.BTC.d24, 'market info');
  assert.ok(es.book.BTC.asks.length >= 10, 'book depth');
  // 거래 화면과 예전 화면
  const term = await fetch(base + '/player/1').then((r) => r.text());
  assert.ok(term.includes('window.CLASH_LIVE') && term.includes('data-term'), 'terminal page');
  const classic = await fetch(base + '/player/1?classic=1').then((r) => r.text());
  assert.ok(classic.includes('window.CLASH_LIVE') && !classic.includes('data-term'));
  // 차트 봉: 1초 봉은 서버가 만든다, 외부 봉은 인터넷이 없으면 이유를 알려 준다
  await sleep(1500);
  const k1 = await fetch(base + '/api/klines?coin=BTC&tf=1').then((r) => r.json());
  assert.ok(k1.ok && k1.bars.length >= 1 && k1.bars[0].o > 0, JSON.stringify(k1).slice(0, 200));
  const k5 = await fetch(base + '/api/klines?coin=BTC&tf=5&src=binance').then((r) => r.json());
  assert.equal(k5.ok, false);
  assert.equal((await fetch(base + '/api/klines?coin=DOGE').then((r) => r.status)), 400);
  const A = (ev) => post(base, '/api/act', { code: codes.admin, ev });
  const P = (seat, ev) => post(base, '/api/act', { code: codes.seats[seat], seat, ev });
  assert.ok((await A({ type: 'start' })).ok);
  const px = await waitFor(() => es.mkt && es.mkt.ETH.mark, 3000);
  // 바로 체결될 지정가는 거절(서버가 붙인 최우선 호가 기준)
  const bad = await P('p1', { type: 'limit', coin: 'ETH', side: 'long', px: px * 1.01, margin: 1000, lev: 5 });
  assert.equal(bad.reason, 'cross');
  // 화면이 보낸 bbo·at은 버린다
  const lim = await P('p1', { type: 'limit', coin: 'ETH', side: 'long', px: +(px * 0.9995).toFixed(2), margin: 1000, lev: 5, bbo: [1, 2] });
  assert.ok(lim.ok, JSON.stringify(lim));
  const lev = await waitFor(() => es.evs.find((e) => e.type === 'limit'), 3000);
  assert.ok(lev.bbo[0] > 1000, 'server bbo');
  // 지정가에 닿을 때까지 기다리거나, 닿지 않으면 취소
  const filled = await waitFor(() => es.evs.find((e) => e.type === 'lfill'), 20000, 'lfill').catch(() => null);
  if (!filled) assert.ok((await P('p1', { type: 'cancel', oid: 'all' })).ok);
  else assert.ok(filled.at <= lev.px);
  // 시장가 + 익절·손절을 한 번에
  const mpx = es.mkt.SOL.mark;
  const o = await P('p2', { type: 'order', coin: 'SOL', side: 'long', margin: 2000, lev: 10, tp: +(mpx * 1.0015).toFixed(3), sl: +(mpx * 0.9985).toFixed(3) });
  assert.ok(o.ok, JSON.stringify(o));
  assert.ok(!o.warn, 'tp/sl should be accepted: ' + o.warn);
  const tpsl = await waitFor(() => es.evs.find((e) => e.type === 'tpsl' && e.pid === 'p2'), 3000, 'tpsl set');
  assert.ok(tpsl.tp > tpsl.sl);
  const closed = await waitFor(() => es.evs.find((e) => e.type === 'close' && e.pid === 'p2' && (e.why === 'tp' || e.why === 'sl')), 60000, 'tp/sl close');
  assert.ok(closed.ob && closed.ob.length, 'closed at book');
  // 부분 청산
  assert.ok((await P('p3', { type: 'order', coin: 'BTC', side: 'short', margin: 3000, lev: 5 })).ok);
  assert.ok((await P('p3', { type: 'close', coin: 'BTC', frac: 0.5 })).ok);
  const pc = await waitFor(() => es.evs.find((e) => e.type === 'close' && e.pid === 'p3'), 3000);
  assert.equal(pc.frac, 0.5);
  es.close();
});

test('테스트넷 체결: 키 등록·계정 준비 → 주문은 거래소 체결값으로 기록 → 부분 닫기 → 라운드 끝에 거래소 포지션 정리', { timeout: 120000 }, async () => {
  const mock = makeMock({ balance: 20000 });
  const mport = await mock.listen();
  try {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash5x-'));
    const port = 22000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
    const srv = start(['--venue', 'sim', '--exec-feed', 'sim', '--exec-rest', 'http://127.0.0.1:' + mport, '--exec-scale', '0.1', '--port', String(port), '--data', data, '--fresh']);
    await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up');
    const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
    const AD = (p, b) => post(base, p, Object.assign({ code: codes.admin }, b || {}));
    assert.equal((await post(base, '/api/venue', { code: 'nope' })).reason, 'code');
    // 좌석 키 등록: 개인키는 응답·로그·상태 어디에도 안 나온다
    const keys = {};
    for (const k of ['p1', 'p2']) {
      keys[k] = '0x' + crypto.randomBytes(32).toString('hex');
      const r = await AD('/api/venue/keys', { seat: k, key: keys[k], signer: V.addressOf(keys[k]) });
      assert.ok(r.ok, JSON.stringify(r));
      assert.ok(!JSON.stringify(r).includes(keys[k].slice(2)));
    }
    assert.equal((await AD('/api/venue/keys', { seat: 'p3', key: keys.p1, signer: '0x' + 'a'.repeat(40) })).ok, false);
    const prep = await AD('/api/venue/prepare');
    assert.ok(prep.ok, JSON.stringify(prep.errors));
    assert.equal(prep.status.seats.p1.bal, 20000);
    assert.ok(prep.status.recommend && prep.status.recommend.scale > 0);
    // 첫 주문 시험: 운영 코드만, 가장 작은 수량을 사고 바로 팔아 거래소 포지션이 0으로 돌아온다
    assert.equal((await post(base, '/api/venue/smoke', { code: 'nope', seat: 'p1' })).reason, 'code');
    const sm = await AD('/api/venue/smoke', { seat: 'p1' });
    assert.ok(sm.ok && sm.result.flat && sm.result.close.px > 0, JSON.stringify(sm));
    assert.equal(mock.pos(V.addressOf(keys.p1), sm.result.symbol), 0);
    assert.ok(!JSON.stringify(sm).includes(keys.p1.slice(2)));
    // 테스트넷 체결 경기(2명, 1라운드 1분)
    const st = await AD('/api/new', { settings: { exec: 'testnet', players: 2, capital: 10000, rounds: [{ min: 1, keep: 1, lev: 20 }] } });
    assert.ok(st.ok, JSON.stringify(st));
    const es = stream(base + '/api/stream');
    const h = await waitFor(() => es.hello.find((x) => x.opts.exec === 'testnet'), 8000, 'testnet hello');
    assert.ok(h.exec && h.exec.label);
    await waitFor(() => es.mkt && es.mkt.BTC && es.mkt.BTC.mark > 0, 5000);
    for (const [s, c] of [['BTCUSDT', 'BTC'], ['ETHUSDT', 'ETH'], ['SOLUSDT', 'SOL'], ['ASTERUSDT', 'ASTER']]) mock.setPrice(s, es.mkt[c].mark);
    const A = (ev) => post(base, '/api/act', { code: codes.admin, ev });
    const P = (seat, ev) => post(base, '/api/act', { code: codes.seats[seat], seat, ev });
    assert.ok((await A({ type: 'start' })).ok);
    const sm2 = await AD('/api/venue/smoke', { seat: 'p2' });
    assert.equal(sm2.ok, false); assert.match(sm2.msg, /진행 중/);
    const r = await P('p1', { type: 'order', coin: 'BTC', side: 'long', margin: 2000, lev: 10 });
    assert.ok(r.ok, JSON.stringify(r) + srv.out.slice(-500));
    assert.ok(r.fill && r.fill.px > 0);
    const oev = await waitFor(() => es.evs.find((e) => e.type === 'order' && e.pid === 'p1'), 3000);
    assert.ok(oev.x && oev.x.px === r.fill.px && oev.x.id, 'order recorded with exchange fill');
    assert.ok(!oev.ob, 'no simulated book on testnet fills');
    const addr1 = V.addressOf(keys.p1);
    const venueQty = mock.pos(addr1, 'BTCUSDT');
    assert.ok(venueQty > 0 && Math.abs(venueQty - oev.x.qty * 0.1) < 0.0011, 'exchange position = game qty × scale: ' + venueQty + ' vs ' + oev.x.qty);
    // 키 없는 좌석은 주문할 수 없다(경기에는 있음)
    // 부분 닫기
    const c = await P('p1', { type: 'close', coin: 'BTC', frac: 0.5 });
    assert.ok(c.ok, JSON.stringify(c));
    const cev = await waitFor(() => es.evs.find((e) => e.type === 'close' && e.pid === 'p1'), 3000);
    assert.equal(cev.frac, 0.5); assert.ok(cev.x);
    assert.ok(mock.pos(addr1, 'BTCUSDT') < venueQty && mock.pos(addr1, 'BTCUSDT') > 0);
    // 거래소 오류는 선수에게 그대로(한국어) 돌아간다
    mock.fail(-2019, 'Margin is insufficient.');
    const f = await P('p2', { type: 'order', coin: 'ETH', side: 'short', margin: 1000, lev: 5 });
    assert.equal(f.ok, false); assert.equal(f.reason, 'venue'); assert.match(f.msg, /증거금이 모자라요/);
    // 지정가(서버 보관) → 닿으면 거래소 시장가 → lfill(x)
    const epx = es.mkt.ETH.mark;
    assert.ok((await P('p2', { type: 'limit', coin: 'ETH', side: 'short', px: +(epx * 1.0002).toFixed(2), margin: 1000, lev: 5 })).ok);
    const lf = await waitFor(() => es.evs.find((e) => e.type === 'lfill' && e.pid === 'p2'), 30000, 'testnet lfill').catch(() => null);
    if (lf) { assert.ok(lf.x && lf.x.px > 0); assert.ok(mock.pos(V.addressOf(keys.p2), 'ETHUSDT') < 0); }
    // 운영자가 라운드를 끝내면 엔진이 정산하고, 맞추기가 거래소 포지션을 0으로 만든다
    assert.ok((await A({ type: 'end' })).ok);
    await waitFor(() => Math.abs(mock.pos(addr1, 'BTCUSDT')) < 1e-9 && Math.abs(mock.pos(V.addressOf(keys.p2), 'ETHUSDT')) < 1e-9, 15000, 'flattened by reconcile');
    const health = await fetch(base + '/api/health').then((x) => x.json());
    assert.equal(health.match.exec, 'testnet'); assert.equal(health.exec.seatsWithKeys, 2);
    // 키 파일 권한
    assert.equal(fs.statSync(path.join(data, 'venue-keys.json')).mode & 0o777, 0o600);
    assert.ok(!srv.out.includes(keys.p1.slice(2)), 'private key never logged');
    es.close();
  } finally { await mock.close(); }
});
