// node --test · 0.4 부분 청산과 익절·손절
const test = require('node:test');
const assert = require('node:assert');
const E = require('../engine.js');

const PX = { BTC: 100000, ETH: 3500, SOL: 200, ASTER: 1.2 };
const P = (n) => Array.from({ length: n }, (_, i) => ({ id: 'p' + (i + 1), name: '선수' + (i + 1) }));
const opts = () => ({ type: 'final', players: P(2), prices: PX });
const ok = (s, ev) => { const r = E.apply(s, ev); assert.ok(r.ok, ev.type + ' ' + JSON.stringify(r)); };
const near = (a, b, eps, m) => assert.ok(Math.abs(a - b) < eps, (m || '') + ' got ' + a + ' want ' + b);

test('부분 청산: 50%를 닫으면 수량·증거금이 반으로, 진입가·청산가는 그대로, 나머지를 닫으면 끝', () => {
  const o = opts(); const s = E.createMatch(o);
  ok(s, { type: 'start' });
  ok(s, { type: 'order', pid: 'p1', coin: 'ETH', side: 'long', margin: 2000, lev: 10 });
  const ps = s.players.p1.pos.ETH; const q0 = ps.qty; const m0 = ps.margin; const liq0 = E.liqPrice(ps); const e0 = ps.entry;
  ok(s, { type: 'tick', t: 1000, px: { ETH: 3570 } });
  const cash0 = s.players.p1.cash;
  ok(s, { type: 'close', pid: 'p1', coin: 'ETH', frac: 0.5 });
  const p2 = s.players.p1.pos.ETH;
  near(p2.qty, q0 / 2, 1e-9, 'qty'); near(p2.margin, m0 / 2, 1e-6, 'margin');
  assert.equal(p2.entry, e0); near(E.liqPrice(p2), liq0, 1e-6, 'liq');
  const got = s.players.p1.cash - cash0;
  assert.ok(got > 1180 && got < 1205, 'half margin 1000 + half pnl ~200 − fee ' + got);
  const f = s.players.p1.fills[s.players.p1.fills.length - 1];
  assert.equal(f.frac, 0.5);
  assert.equal(E.apply(s, { type: 'close', pid: 'p1', coin: 'ETH', frac: 1.5 }).reason, 'frac');
  ok(s, { type: 'close', pid: 'p1', coin: 'ETH' });
  assert.ok(!s.players.p1.pos.ETH);
  const r = E.replay(o, s.log);
  near(r.players.p1.cash, s.players.p1.cash, 1e-9, 'replay');
});

test('부분 청산을 취소권으로 되돌리면 원래 포지션이 돌아온다', () => {
  const o = Object.assign(opts(), { type: 'allstar', players: P(8).map((x, i) => Object.assign(x, { team: ['A', 'B', 'C', 'D'][i >> 1] })) });
  const s = E.createMatch(o);
  ok(s, { type: 'start' });
  ok(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'short', margin: 1000, lev: 20 });
  const before = JSON.parse(JSON.stringify(s.players.p1.pos.BTC)); const eq0 = E.equity(s, s.players.p1);
  ok(s, { type: 'close', pid: 'p1', coin: 'BTC', frac: 0.25 });
  ok(s, { type: 'undo', pid: 'p1' });
  assert.deepEqual(s.players.p1.pos.BTC, before);
  near(E.equity(s, s.players.p1), eq0, 1e-6, 'equity back');
});

test('익절·손절: 방향이 틀리면 거절, 가격이 닿으면 tpslDue가 알려 주고 close로 닫으면 기록과 알림이 남는다', () => {
  const o = opts(); const s = E.createMatch(o);
  ok(s, { type: 'start' });
  ok(s, { type: 'order', pid: 'p1', coin: 'SOL', side: 'long', margin: 1000, lev: 5 });
  ok(s, { type: 'order', pid: 'p2', coin: 'SOL', side: 'short', margin: 1000, lev: 5 });
  assert.equal(E.apply(s, { type: 'tpsl', pid: 'p1', coin: 'SOL', tp: 190 }).reason, 'tp', '롱 익절은 위쪽');
  assert.equal(E.apply(s, { type: 'tpsl', pid: 'p1', coin: 'SOL', sl: 210 }).reason, 'sl', '롱 손절은 아래쪽');
  ok(s, { type: 'tpsl', pid: 'p1', coin: 'SOL', tp: 210, sl: 195 });
  ok(s, { type: 'tpsl', pid: 'p2', coin: 'SOL', tp: 190, sl: 205 });
  assert.deepEqual(E.tpslDue(s), []);
  ok(s, { type: 'tick', t: 1000, px: { SOL: 206 } });
  const due = E.tpslDue(s);
  assert.deepEqual(due, [{ pid: 'p2', coin: 'SOL', why: 'sl' }]);
  ok(s, { type: 'close', pid: 'p2', coin: 'SOL', why: 'sl' });
  assert.ok(s.notes.some((n) => n.kind === 'tpsl' && n.x.why === 'sl'));
  ok(s, { type: 'tick', t: 2000, px: { SOL: 211 } });
  assert.deepEqual(E.tpslDue(s), [{ pid: 'p1', coin: 'SOL', why: 'tp' }]);
  ok(s, { type: 'close', pid: 'p1', coin: 'SOL', why: 'tp' });
  assert.equal(s.players.p1.fills[s.players.p1.fills.length - 1].why, 'tp');
  // 지우기: 0이면 해제
  ok(s, { type: 'order', pid: 'p1', coin: 'ETH', side: 'long', margin: 500, lev: 2 });
  ok(s, { type: 'tpsl', pid: 'p1', coin: 'ETH', tp: 4000, sl: 3000 });
  ok(s, { type: 'tpsl', pid: 'p1', coin: 'ETH', tp: 0, sl: 0 });
  assert.equal(s.players.p1.pos.ETH.tp, null);
  const r = E.replay(o, s.log);
  assert.deepEqual(E.standings(r).map((x) => Math.round(x.equity)), E.standings(s).map((x) => Math.round(x.equity)));
});
