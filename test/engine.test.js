// node --test test/  · Onchain Clash 엔진 검증
const test = require('node:test');
const assert = require('node:assert');
const E = require('../engine.js');
const S = require('../sim.js');

const P = (n) => Array.from({ length: n }, (_, i) => ({ id: 'p' + (i + 1), name: '선수' + (i + 1) }));
const base = (type = 'final', n = 4, extra = {}) => Object.assign({ type, players: P(n), prices: { BTC: 100000, ETH: 3500, SOL: 200, ASTER: 1.2 } }, extra);
const started = (opts) => { const s = E.createMatch(opts); assert.ok(E.apply(s, { type: 'start' }).ok); return s; };
const tick = (s, t, px) => E.apply(s, { type: 'tick', t, px });
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) < eps, (msg || '') + ' got ' + a + ' want ' + b);

test('10배 롱, 가격 1% 상승이면 손익 약 +$100, 닫으면 수수료와 슬리피지만큼 덜 받는다', () => {
  const s = started(base());
  assert.ok(E.apply(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 1000, lev: 10 }).ok);
  const p = s.players.p1; const pos = p.pos.BTC;
  near(p.cash, 100000 - 1000 - 2, 1e-6, 'cash after open');
  tick(s, 1000, { BTC: pos.entry * 1.01 });
  near(E.equity(s, p), 100000 - 2 + 100, 0.01, 'equity');
  assert.ok(E.apply(s, { type: 'close', pid: 'p1', coin: 'BTC' }).ok);
  assert.ok(!p.pos.BTC);
  assert.ok(p.cash > 100094 && p.cash < 100098, 'cash after close ' + p.cash);
});

test('50배 롱은 2% 떨어지면 청산되고 증거금만 잃는다', () => {
  const s = started(base());
  E.apply(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 1000, lev: 50 });
  const pos = s.players.p1.pos.BTC; const liq = E.liqPrice(pos);
  near(liq / pos.entry, 1 - 1 / 50, 1e-9, 'liq price');
  tick(s, 1000, { BTC: liq * 1.001 });
  assert.ok(s.players.p1.pos.BTC, 'not yet');
  tick(s, 2000, { BTC: liq * 0.999 });
  assert.ok(!s.players.p1.pos.BTC, 'liquidated');
  assert.equal(s.players.p1.liqs, 1);
  near(E.equity(s, s.players.p1), 100000 - 1000 - 10, 0.01, 'equity after liq');
});

test('거래 취소권은 청산된 마지막 진입까지 없던 일로 돌린다', () => {
  const s = E.createMatch(base());
  E.apply(s, { type: 'vote', ranks: ['p2', 'p1', 'p3'] });
  E.apply(s, { type: 'start' });
  const p = s.players.p1;
  assert.equal(p.items.undo, 1);
  E.apply(s, { type: 'order', pid: 'p1', coin: 'SOL', side: 'short', margin: 2000, lev: 50 });
  tick(s, 1000, { SOL: E.liqPrice(p.pos.SOL) * 1.01 });
  assert.ok(!p.pos.SOL);
  assert.ok(E.apply(s, { type: 'undo', pid: 'p1' }).ok);
  near(E.equity(s, p), 100000, 1e-6, 'back to start');
  assert.equal(p.liqs, 0);
  assert.equal(E.apply(s, { type: 'undo', pid: 'p1' }).reason, 'noitem');
});

test('닫기를 취소하면 포지션이 그대로 돌아온다', () => {
  const s = started(base('allstar', 8));
  const p = s.players.p1;
  E.apply(s, { type: 'order', pid: 'p1', coin: 'ETH', side: 'long', margin: 5000, lev: 20 });
  tick(s, 1000, { ETH: 3550 });
  const before = E.equity(s, p);
  E.apply(s, { type: 'close', pid: 'p1', coin: 'ETH' });
  assert.ok(E.apply(s, { type: 'undo', pid: 'p1' }).ok);
  assert.ok(p.pos.ETH);
  near(E.equity(s, p), before, 1e-6, 'same equity as before close');
});

test('코인 밴을 당하면 새로 못 열고 열린 포지션은 닫을 수 있다', () => {
  const s = E.createMatch(base());
  E.apply(s, { type: 'vote', ranks: ['p1', 'p2', 'p3'] });
  E.apply(s, { type: 'start' });
  E.apply(s, { type: 'order', pid: 'p4', coin: 'BTC', side: 'long', margin: 1000, lev: 10 });
  assert.ok(E.apply(s, { type: 'ban', pid: 'p3', target: 'p4', coin: 'BTC' }).ok);
  assert.equal(E.apply(s, { type: 'order', pid: 'p4', coin: 'BTC', side: 'long', margin: 1000, lev: 10 }).reason, 'banned');
  assert.ok(E.apply(s, { type: 'close', pid: 'p4', coin: 'BTC' }).ok);
  assert.equal(E.apply(s, { type: 'ban', pid: 'p3', target: 'p1', coin: 'ETH' }).reason, 'noitem');
});

test('손익 2배는 구간 안의 움직임만 두 배로 셈한다', () => {
  const s = started(base('final', 4, { x2Coin: 'ASTER' }));
  E.apply(s, { type: 'order', pid: 'p1', coin: 'ASTER', side: 'long', margin: 1000, lev: 10 });
  const p = s.players.p1; const q = p.pos.ASTER.qty;
  tick(s, 9 * 60000, { ASTER: 1.21 });
  const a = E.equity(s, p);
  tick(s, 10 * 60000, { ASTER: 1.21 });
  assert.equal(s.x2.state, 'on');
  tick(s, 10 * 60000 + 1000, { ASTER: 1.23 });
  const b = E.equity(s, p);
  near(b - a, 2 * 0.02 * q, 1e-6, 'inside window');
  tick(s, 12 * 60000, { ASTER: 1.23 });
  assert.equal(s.x2.state, 'done');
  tick(s, 12 * 60000 + 1000, { ASTER: 1.24 });
  near(E.equity(s, p) - b, 0.01 * q, 1e-6, 'after window');
});

test('마지막 2분에만 지정 코인 500배가 열린다', () => {
  const s = started(base('final', 4, { x500Coin: 'BTC' }));
  assert.equal(E.apply(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 100, lev: 500 }).reason, 'lev');
  tick(s, 18 * 60000, {});
  assert.ok(s.x500on);
  assert.ok(E.apply(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 100, lev: 500 }).ok);
  assert.equal(E.apply(s, { type: 'order', pid: 'p1', coin: 'ETH', side: 'long', margin: 100, lev: 500 }).reason, 'lev');
});

test('팬 투표 1위 110,000, 2위 거래 취소권, 3위 코인 밴, 다시 투표하면 새로 정한다', () => {
  const s = E.createMatch(base('challenger', 6));
  E.apply(s, { type: 'vote', ranks: ['p3', 'p5', 'p1'] });
  assert.equal(s.players.p3.start, 110000);
  assert.equal(s.players.p5.items.undo, 1);
  assert.equal(s.players.p1.items.ban, 1);
  E.apply(s, { type: 'vote', ranks: ['p2', 'p3', 'p4'] });
  assert.equal(s.players.p3.start, 100000);
  assert.equal(s.players.p3.items.undo, 1);
  assert.equal(s.players.p1.items.ban, 0);
});

test('1대1은 시작 전에 코인 하나씩 막고, 이벤트 코인은 막을 수 없다', () => {
  const s = E.createMatch(base('duel', 2, { x2Coin: 'ASTER', x500Coin: 'BTC' }));
  assert.equal(E.apply(s, { type: 'ban', pid: 'p1', target: 'p2', coin: 'BTC' }).reason, 'eventcoin');
  assert.ok(E.apply(s, { type: 'ban', pid: 'p1', target: 'p2', coin: 'SOL' }).ok);
  assert.ok(E.apply(s, { type: 'ban', pid: 'p2', target: 'p1', coin: 'ETH' }).ok);
  E.apply(s, { type: 'start' });
  assert.equal(E.apply(s, { type: 'order', pid: 'p2', coin: 'SOL', side: 'long', margin: 100, lev: 5 }).reason, 'banned');
  assert.equal(s.cfg.durationMs, 10 * 60000);
  assert.equal(s.cfg.x2.atMs, 4 * 60000);
});

test('팀전은 팀원 평가자산을 합산한다', () => {
  const players = P(4).map((p, i) => Object.assign(p, { team: i < 2 ? 'A' : 'B' }));
  const s = started(Object.assign(base('allstar', 4), { players }));
  E.apply(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 10000, lev: 10 });
  tick(s, 1000, { BTC: 101000 });
  const T = E.teamStandings(s);
  assert.equal(T[0].team, 'A');
  near(T[0].equity, E.equity(s, s.players.p1) + E.equity(s, s.players.p2), 1e-6, 'team sum');
});

test('시간이 끝나면 자동 종료, 주문 차단, 순위 확정', () => {
  const s = started(base());
  E.apply(s, { type: 'order', pid: 'p2', coin: 'ETH', side: 'long', margin: 5000, lev: 10 });
  tick(s, 5 * 60000, { ETH: 3600 });
  tick(s, 20 * 60000, { ETH: 3600 });
  assert.equal(s.status, 'ended');
  assert.equal(s.result.rows[0].id, 'p2');
  assert.equal(E.apply(s, { type: 'order', pid: 'p1', coin: 'ETH', side: 'long', margin: 100, lev: 2 }).reason, 'status');
});

test('다섯 경기를 봇으로 끝까지 돌리고, 기록으로 재생하면 결과가 같다', () => {
  for (const type of ['challenger', 'allstar', 'duel', 'final', 'survival']) {
    const n = E.PRESETS[type].n;
    const players = P(n).map((p, i) => Object.assign(p, { team: type === 'allstar' ? 'T' + (1 + (i >> 1)) : null }));
    const opts = { type, players, prices: S.START, x2Coin: 'ASTER', x500Coin: 'BTC' };
    const s = E.createMatch(opts);
    if (type === 'challenger' || type === 'final' || type === 'survival') E.apply(s, { type: 'vote', ranks: ['p1', 'p2', 'p3'] });
    if (type === 'duel') { E.apply(s, { type: 'ban', pid: 'p1', target: 'p2', coin: 'SOL' }); E.apply(s, { type: 'ban', pid: 'p2', target: 'p1', coin: 'ETH' }); }
    const F = S.feed(7); const B = S.bots(11, s.order);
    E.apply(s, { type: 'tick', t: 0, px: F.now() });
    E.apply(s, { type: 'start' });
    let guard = 0; let ft = 0;
    while (s.status !== 'ended' && guard++ < 40000) {
      S.step(E, s, F, B, 250, (ft += 250));
      if (s.status === 'break') E.apply(s, { type: 'next' });
    }
    assert.equal(s.status, 'ended', type);
    let trades = 0; let liqs = 0; let undos = 0; let bans = 0;
    for (const id of s.order) {
      const p = s.players[id];
      assert.ok(Number.isFinite(E.equity(s, p)) && Number.isFinite(p.cash), type + ' finite');
      trades += p.trades; liqs += p.liqs; undos += p.used.undo; bans += p.used.ban;
    }
    const r = E.replay(opts, s.log);
    assert.deepEqual(r.result, s.result, type + ' replay');
    assert.ok(trades > n * 3, type + ' trades ' + trades);
    const sweeps = s.notes.filter((n) => n.kind === 'sweep').length;
    const booked = s.order.reduce((a, id) => a + s.players[id].fills.filter((f) => f.k === 'open' && f.lv).length, 0);
    assert.ok(booked > 0, type + ' bot orders filled on the book');
    console.log(type, { trades, liqs, undos, bans, sweeps, booked, log: s.log.length, kb: Math.round(JSON.stringify(s.log).length / 1024), winner: s.result.rows[0].name, eq: Math.round(s.result.rows[0].equity) });
  }
});

// ---- 0.2: 생존전, 핫마켓 배율, 호가 기준 체결

const runRound = (s, upTo) => { let t = s.t; while (s.status === 'running' && t < upTo) { t = Math.min(upTo, t + 30000); tick(s, t, {}); } };

test('생존전: 8명 → 4명 → 2명 → 1명, 라운드마다 같은 자본으로 새 출발', () => {
  const s = E.createMatch(base('survival', 8));
  E.apply(s, { type: 'vote', ranks: ['p1', 'p7', 'p6'] });
  assert.equal(s.players.p1.start, 110000);
  E.apply(s, { type: 'start' });
  assert.equal(s.cfg.baseLev, 20);
  assert.equal(s.cfg.durationMs, 8 * 60000);
  // p1~p4가 이기는 쪽에 선다: 롱, BTC가 오른다
  for (const id of ['p1', 'p2', 'p3', 'p4']) assert.ok(E.apply(s, { type: 'order', pid: id, coin: 'BTC', side: 'long', margin: 5000 + Number(id.slice(1)) * 100, lev: 10 }).ok);
  for (const id of ['p5', 'p6', 'p7', 'p8']) assert.ok(E.apply(s, { type: 'order', pid: id, coin: 'BTC', side: 'short', margin: 5000, lev: 10 }).ok);
  tick(s, 60000, { BTC: 101500 });
  assert.equal(E.apply(s, { type: 'order', pid: 'p1', coin: 'ETH', side: 'long', margin: 100, lev: 21 }).reason, 'lev');
  runRound(s, 8 * 60000);
  assert.equal(s.status, 'break');
  assert.deepEqual(s.rounds[0].rows.filter((x) => x.keep).map((x) => x.id).sort(), ['p1', 'p2', 'p3', 'p4']);
  for (const id of ['p5', 'p6', 'p7', 'p8']) assert.equal(s.players[id].out, 0);
  for (const id of s.order) assert.deepEqual(s.players[id].pos, {}, 'settled at round end');
  assert.equal(E.apply(s, { type: 'order', pid: 'p5', coin: 'BTC', side: 'long', margin: 100, lev: 2 }).reason, 'status');
  // 핫마켓 코인을 정하고 2라운드
  assert.ok(E.apply(s, { type: 'x2coin', coin: 'SOL' }).ok);
  assert.ok(E.apply(s, { type: 'next' }).ok);
  assert.equal(s.round, 1);
  assert.equal(s.cfg.baseLev, 50);
  assert.equal(s.x2.state, 'on');
  assert.equal(s.x2.mult, 2);
  for (const id of ['p1', 'p2', 'p3', 'p4']) { const p = s.players[id]; assert.equal(p.cash, 100000); assert.equal(p.start, 100000); } // 투표 보너스는 1라운드만
  assert.equal(E.apply(s, { type: 'order', pid: 'p6', coin: 'BTC', side: 'long', margin: 100, lev: 2 }).reason, 'out');
  E.apply(s, { type: 'order', pid: 'p1', coin: 'SOL', side: 'long', margin: 5000, lev: 10 });
  E.apply(s, { type: 'order', pid: 'p2', coin: 'SOL', side: 'long', margin: 4000, lev: 10 });
  E.apply(s, { type: 'order', pid: 'p3', coin: 'SOL', side: 'short', margin: 5000, lev: 10 });
  const q = s.players.p1.pos.SOL.qty; const before = E.equity(s, s.players.p1);
  tick(s, 60000, { SOL: 201 });
  near(E.equity(s, s.players.p1) - before, 2 * 1 * q, 1e-6, 'hot market ×2');
  runRound(s, 6 * 60000);
  assert.equal(s.status, 'break');
  assert.deepEqual(s.rounds[1].rows.filter((x) => x.keep).map((x) => x.id), ['p1', 'p2']);
  // 3라운드: 데스매치, 마지막 2분 500배
  assert.ok(E.apply(s, { type: 'x500coin', coin: 'ETH' }).ok);
  assert.ok(E.apply(s, { type: 'next' }).ok);
  assert.equal(s.cfg.baseLev, 100);
  assert.equal(s.x2.state, 'idle');
  assert.ok(E.apply(s, { type: 'order', pid: 'p2', coin: 'ETH', side: 'long', margin: 2000, lev: 100 }).ok);
  assert.ok(E.apply(s, { type: 'order', pid: 'p1', coin: 'ETH', side: 'short', margin: 2000, lev: 100 }).ok);
  tick(s, 4 * 60000 + 1000, { ETH: 3510 });
  assert.ok(s.x500on);
  assert.ok(E.apply(s, { type: 'order', pid: 'p2', coin: 'ETH', side: 'long', margin: 100, lev: 500 }).ok);
  runRound(s, 6 * 60000);
  assert.equal(s.status, 'ended');
  assert.equal(s.result.rows[0].id, 'p2', 'champion');
  assert.equal(s.result.rows[1].id, 'p1', 'runner-up');
  assert.deepEqual(s.result.rows.slice(2, 4).map((x) => x.out), [1, 1]);
  assert.deepEqual(s.result.rows.slice(4).map((x) => x.out), [0, 0, 0, 0]);
  assert.ok(s.notes.some((n) => n.kind === 'champ'));
  const r = E.replay(base('survival', 8), s.log);
  assert.deepEqual(r.result, s.result, 'replay');
});

test('호가 기준 체결: 평균 체결가, 깊이 초과는 부분 체결, 닫기는 끝까지', () => {
  const s = started(base('final', 4));
  const asks = [[100010, 1], [100020, 2], [100050, 5]];
  assert.ok(E.apply(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 15000, lev: 20, ob: asks }).ok);
  const p = s.players.p1; const f = p.fills[p.fills.length - 1];
  // $300,000: 1 BTC @100010 + 1.9997 BTC @100020 = 300,000
  near(f.qty * f.price, 300000, 1e-6, 'notional');
  assert.ok(f.price > 100010 && f.price < 100020, 'vwap between levels ' + f.price);
  assert.equal(f.lv, 2);
  assert.equal(f.part, false);
  // 깊이를 넘으면 그만큼만
  const thin = [[3501, 10], [3502, 10]];
  assert.ok(E.apply(s, { type: 'order', pid: 'p2', coin: 'ETH', side: 'long', margin: 10000, lev: 10, ob: thin }).ok);
  const g = s.players.p2.fills[0];
  assert.equal(g.part, true);
  near(g.qty, 20, 1e-9, 'all visible depth');
  near(s.players.p2.pos.ETH.margin, (3501 * 10 + 3502 * 10) / 10, 0.01, 'margin follows fill');
  near(s.players.p2.cash, 100000 - (3501 * 10 + 3502 * 10) / 10 - (3501 * 10 + 3502 * 10) * 0.0002, 0.02, 'unused margin stays in cash');
  // 정렬이 틀린 호가는 거부
  assert.equal(E.apply(s, { type: 'order', pid: 'p3', coin: 'BTC', side: 'long', margin: 100, lev: 10, ob: [[100020, 1], [100010, 1]] }).reason, 'book');
  // 시세에서 15% 넘게 먼 호가만 있으면 깊이 부족
  assert.equal(E.apply(s, { type: 'order', pid: 'p3', coin: 'BTC', side: 'long', margin: 100, lev: 10, ob: [[130000, 5]] }).reason, 'depth');
  // 닫기: 호가가 모자라면 마지막 호가로 나머지를 친다
  assert.ok(E.apply(s, { type: 'close', pid: 'p2', coin: 'ETH', ob: [[3499, 5], [3498, 5]] }).ok);
  const c = s.players.p2.fills[s.players.p2.fills.length - 1];
  near(c.price, (3499 * 5 + 3498 * 15) / 20, 1e-9, 'remainder at last level');
  assert.ok(!s.players.p2.pos.ETH);
  // 기록으로 다시 돌려도 같은 체결가
  const r = E.replay(base('final', 4), s.log);
  near(r.players.p1.fills[0].price, f.price, 1e-12, 'replay vwap');
});

test('trim은 쓰는 단계까지만 남기고, 줄인 호가로 걸어도 같은 값이 나온다', () => {
  const lv = Array.from({ length: 20 }, (_, i) => [100000 + i * 10, 1]);
  const t = E.trim(lv, 'buy', { usd: 250000 }, 100000);
  assert.equal(t.length, 4);
  const a = E.walk(lv, 'buy', { usd: 250000 }, 100000); const b = E.walk(t, 'buy', { usd: 250000 }, 100000);
  near(a.vwap, b.vwap, 1e-12, 'same vwap');
});
