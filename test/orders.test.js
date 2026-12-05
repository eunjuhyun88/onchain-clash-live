// node --test · 0.5 지정가 주문과 거래소 체결
const test = require('node:test');
const assert = require('node:assert');
const E = require('../engine.js');

const PX = { BTC: 100000, ETH: 3500, SOL: 200, ASTER: 1.2 };
const P = (n) => Array.from({ length: n }, (_, i) => ({ id: 'p' + (i + 1), name: '선수' + (i + 1) }));
const opts = (x) => Object.assign({ type: 'final', players: P(2), prices: PX, feeRate: 0.0004, makerRate: 0.0001 }, x || {});
const ok = (s, ev) => { const r = E.apply(s, ev); assert.ok(r.ok, ev.type + ' ' + JSON.stringify(r)); };
const no = (s, ev, why) => { const r = E.apply(s, ev); assert.equal(r.ok, false, ev.type + ' should fail'); assert.equal(r.reason, why); };
const near = (a, b, eps, m) => assert.ok(Math.abs(a - b) < eps, (m || '') + ' got ' + a + ' want ' + b);

test('지정가 진입: 증거금을 잡아 두고, 평가자산은 그대로, 가격이 닿으면 지정가·메이커 수수료로 체결', () => {
  const o = opts(); const s = E.createMatch(o); const p = s.players.p1;
  ok(s, { type: 'start' });
  const eq0 = E.equity(s, p);
  // 지금 가격보다 높은 매수 지정가는 바로 체결될 가격이라 거절
  no(s, { type: 'limit', pid: 'p1', coin: 'BTC', side: 'long', px: 100100, margin: 1000, lev: 10 }, 'cross');
  no(s, { type: 'limit', pid: 'p1', coin: 'BTC', side: 'long', px: 100000, margin: 1000, lev: 10, bbo: [99990, 100000] }, 'cross');
  ok(s, { type: 'limit', pid: 'p1', coin: 'BTC', side: 'long', px: 99000, margin: 1000, lev: 10, tp: 101000, sl: 98000 });
  assert.equal(p.orders.length, 1);
  near(p.cash, 100000 - 1000, 1e-9, 'margin held');
  near(E.equity(s, p), eq0, 1e-9, 'equity unchanged');
  const oid = p.orders[0].oid;
  // 가격이 아직 안 닿았는데 체결하려 하면 거절
  no(s, { type: 'lfill', pid: 'p1', oid, at: 99500 }, 'cross');
  const due0 = E.ordersDue(s, { BTC: { lo: 99200, hi: 99800 } });
  assert.equal(due0.fills.length, 0);
  ok(s, { type: 'tick', t: 1000, px: { BTC: 99100 } });
  const due = E.ordersDue(s, { BTC: { lo: 98990, hi: 99300 } });
  assert.deepEqual(due.fills.map((x) => x.oid), [oid]);
  ok(s, { type: 'lfill', pid: 'p1', oid, at: due.fills[0].at });
  const ps = p.pos.BTC;
  assert.equal(ps.entry, 99000);
  near(ps.qty, 10000 / 99000, 1e-12, 'qty = notional / limit');
  near(ps.margin, 1000, 1e-9, 'margin moved from order to position');
  assert.equal(p.orders.length, 0);
  const f = p.fills[p.fills.length - 1];
  assert.equal(f.lim, oid); near(f.fee, 10000 * 0.0001, 1e-9, 'maker fee');
  assert.equal(ps.tp, 101000); assert.equal(ps.sl, 98000);
  assert.equal(p.ohist[p.ohist.length - 1].st, 'fill');
  const r = E.replay(o, s.log);
  near(r.players.p1.cash, p.cash, 1e-9, 'replay');
  assert.deepEqual(r.players.p1.pos.BTC, ps);
});

test('취소하면 증거금이 바로 돌아오고, 한 번에 모두 취소도 된다', () => {
  const s = E.createMatch(opts()); const p = s.players.p1;
  ok(s, { type: 'start' });
  ok(s, { type: 'limit', pid: 'p1', coin: 'ETH', side: 'short', px: 3600, margin: 500, lev: 5 });
  ok(s, { type: 'limit', pid: 'p1', coin: 'ETH', side: 'short', px: 3650, margin: 500, lev: 5 });
  ok(s, { type: 'limit', pid: 'p1', coin: 'SOL', side: 'long', px: 190, margin: 300, lev: 3 });
  near(p.cash, 100000 - 1300, 1e-9);
  ok(s, { type: 'cancel', pid: 'p1', oid: p.orders[0].oid });
  near(p.cash, 100000 - 800, 1e-9);
  ok(s, { type: 'cancel', pid: 'p1', oid: 'all', coin: 'ETH' });
  assert.deepEqual(p.orders.map((o) => o.coin), ['SOL']);
  ok(s, { type: 'cancel', pid: 'p1', oid: 'all' });
  near(p.cash, 100000, 1e-9);
  no(s, { type: 'cancel', pid: 'p1', oid: 12345 }, 'noorder');
  assert.equal(p.ohist.filter((x) => x.st === 'cancel').length, 3);
});

test('지정가 청산(reduce): 포지션 반대 방향으로 걸리고, 다 닫히면 남은 청산 주문은 거둔다', () => {
  const s = E.createMatch(opts()); const p = s.players.p1;
  ok(s, { type: 'start' });
  ok(s, { type: 'order', pid: 'p1', coin: 'ETH', side: 'long', margin: 2000, lev: 10 });
  const q = p.pos.ETH.qty;
  no(s, { type: 'limit', pid: 'p1', coin: 'ETH', reduce: true, px: 3400 }, 'cross');
  ok(s, { type: 'limit', pid: 'p1', coin: 'ETH', reduce: true, px: 3600, frac: 0.5 });
  ok(s, { type: 'limit', pid: 'p1', coin: 'ETH', reduce: true, px: 3700 });
  const [a, b] = p.orders;
  assert.equal(a.side, 'short'); assert.equal(a.margin, 0); near(a.qty, q / 2, 1e-12);
  ok(s, { type: 'tick', t: 1000, px: { ETH: 3610 } });
  ok(s, { type: 'lfill', pid: 'p1', oid: a.oid, at: 3601 });
  near(p.pos.ETH.qty, q / 2, 1e-12, 'half closed at limit');
  assert.equal(p.fills[p.fills.length - 1].price, 3600);
  // 나머지를 시장가로 닫으면 3700 청산 주문은 자동 취소
  ok(s, { type: 'close', pid: 'p1', coin: 'ETH' });
  assert.equal(p.orders.length, 0);
  assert.equal(p.ohist[p.ohist.length - 1].why, 'closed');
  void b;
});

test('반대 방향으로 포지션을 열면 맞지 않는 대기 주문을 거두고, 코인 밴은 진입 주문을 취소한다', () => {
  const o = opts({ type: 'duel', players: P(2) });
  const s = E.createMatch(o); const p = s.players.p1;
  ok(s, { type: 'grant', pid: 'p2', item: 'ban', n: 1 });
  ok(s, { type: 'start' });
  ok(s, { type: 'limit', pid: 'p1', coin: 'SOL', side: 'long', px: 190, margin: 300, lev: 3 });
  ok(s, { type: 'order', pid: 'p1', coin: 'SOL', side: 'short', margin: 300, lev: 3 });
  assert.equal(p.orders.length, 0, 'long entry order dropped when a short opens');
  near(p.cash + p.pos.SOL.margin, 100000 - p.fills[p.fills.length - 1].fee, 1e-6, 'held margin refunded before the short');
  ok(s, { type: 'limit', pid: 'p1', coin: 'BTC', side: 'long', px: 99000, margin: 1000, lev: 10 });
  // 1대1 밴은 경기 전에만이라 운영 밴(item)으로 확인
  ok(s, { type: 'item', kind: 'ban', target: 'p1', coin: 'BTC' });
  assert.equal(p.orders.length, 0);
  assert.equal(p.ohist[p.ohist.length - 1].why, 'banned');
});

test('고배율 타임에 건 주문은 타임이 끝나면 한도를 넘는 만큼 거둔다', () => {
  const s = E.createMatch(opts()); const p = s.players.p1;
  ok(s, { type: 'start' });
  ok(s, { type: 'item', kind: 'lev', coin: 'BTC', lev: 200, sec: 30 });
  ok(s, { type: 'limit', pid: 'p1', coin: 'BTC', side: 'long', px: 99000, margin: 100, lev: 150 });
  ok(s, { type: 'limit', pid: 'p1', coin: 'BTC', side: 'long', px: 98000, margin: 100, lev: 20 });
  ok(s, { type: 'tick', t: 31000, px: { BTC: 100000 } });
  assert.deepEqual(p.orders.map((x) => x.lev), [20]);
  assert.equal(p.ohist[p.ohist.length - 1].why, 'lev');
});

test('라운드가 끝나면 대기 주문은 모두 취소되고 증거금이 돌아온다', () => {
  const sv = E.normalizeOpts({ players: 4, rounds: [{ min: 1, keep: 2, lev: 20 }, { min: 1, keep: 1, lev: 20 }] });
  const o = Object.assign({}, sv.opts, { players: P(4), prices: PX });
  const s = E.createMatch(o); const p = s.players.p1;
  ok(s, { type: 'start' });
  for (const id of ['p1', 'p2', 'p3', 'p4']) ok(s, { type: 'order', pid: id, coin: 'BTC', side: 'long', margin: 100, lev: 2 });
  ok(s, { type: 'limit', pid: 'p1', coin: 'ETH', side: 'long', px: 3400, margin: 5000, lev: 5 });
  ok(s, { type: 'tick', t: 61000, px: { BTC: 100000 } });
  assert.equal(s.status, 'break');
  assert.equal(p.orders.length, 0);
  assert.equal(p.ohist[p.ohist.length - 1].why, 'round');
});

test('거래소 체결(x): 거래소가 알려 준 체결가·수량으로 기록하고, 다시 재생해도 같다', () => {
  const o = opts({ exec: 'testnet', execVenue: 'Aster' }); const s = E.createMatch(o); const p = s.players.p1;
  assert.equal(s.cfg.exec, 'testnet');
  ok(s, { type: 'start' });
  // 서버는 거래소로 보내기 전에 같은 검사를 쓴다
  assert.equal(E.precheck(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 1000, lev: 500 }).reason, 'lev');
  assert.ok(E.precheck(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 1000, lev: 10 }).ok);
  no(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 1000, lev: 10, x: { px: 100050, qty: 0.5 } }, 'x');
  ok(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 1000, lev: 10, x: { px: 100050, qty: 0.099, id: 'A-77' } });
  const ps = p.pos.BTC; const f = p.fills[p.fills.length - 1];
  assert.equal(ps.entry, 100050); assert.equal(ps.qty, 0.099);
  near(ps.margin, 100050 * 0.099 / 10, 1e-9);
  assert.equal(f.ex, 1); assert.equal(f.xid, 'A-77');
  ok(s, { type: 'tick', t: 1000, px: { BTC: 100500 } });
  ok(s, { type: 'close', pid: 'p1', coin: 'BTC', frac: 0.5, x: { px: 100480, qty: 0.0495 } });
  near(p.pos.BTC.qty, 0.0495, 1e-12);
  const c = p.fills[p.fills.length - 1];
  near(c.pnl, (100480 - 100050) * 0.0495 - 100480 * 0.0495 * 0.0004, 1e-9, 'pnl from exchange price');
  // 거래소 지정가 체결은 테이커 수수료(서버가 시장가로 넣으니까)
  ok(s, { type: 'limit', pid: 'p1', coin: 'ETH', side: 'short', px: 3600, margin: 500, lev: 5 });
  const oid = p.orders[0].oid;
  ok(s, { type: 'lfill', pid: 'p1', oid, x: { px: 3598.5, qty: 2500 / 3600 } });
  near(p.fills[p.fills.length - 1].fee, 3598.5 * (2500 / 3600) * 0.0004, 1e-9);
  const r = E.replay(o, s.log);
  near(r.players.p1.cash, p.cash, 1e-9, 'replay cash');
  near(E.equity(r, r.players.p1), E.equity(s, p), 1e-9, 'replay equity');
});

test('주문 10개 제한과 시세에서 너무 먼 가격은 거절', () => {
  const s = E.createMatch(opts());
  ok(s, { type: 'start' });
  no(s, { type: 'limit', pid: 'p1', coin: 'BTC', side: 'long', px: 60000, margin: 10, lev: 1 }, 'px');
  for (let i = 0; i < 10; i++) ok(s, { type: 'limit', pid: 'p1', coin: 'BTC', side: 'long', px: 99000 - i * 10, margin: 10, lev: 1 });
  no(s, { type: 'limit', pid: 'p1', coin: 'BTC', side: 'long', px: 98000, margin: 10, lev: 1 }, 'orders');
});
