// node --test · 0.3 경기 설정(운영자가 정하는 라운드·탈락 기준·최소 진입·투표·아이템)과 경기 중 운영자 아이템
const test = require('node:test');
const assert = require('node:assert');
const E = require('../engine.js');

const ENV = { coins: ['BTC', 'ETH', 'SOL', 'ASTER'], x2Coin: 'ASTER', x500Coin: 'BTC' };
const PX = { BTC: 100000, ETH: 3500, SOL: 200, ASTER: 1.2 };
const P = (n) => Array.from({ length: n }, (_, i) => ({ id: 'p' + (i + 1), name: '선수' + (i + 1) }));
function match(settings) {
  const r = E.normalizeOpts(settings, ENV);
  assert.ok(r.ok, JSON.stringify(r.errors));
  return { s: E.createMatch(Object.assign({}, r.opts, { players: P(r.players), prices: PX })), opts: Object.assign({}, r.opts, { players: P(r.players), prices: PX }) };
}
const ok = (s, ev) => { const r = E.apply(s, ev); assert.ok(r.ok, ev.type + ' ' + JSON.stringify(r)); };

test('설정 검사: 범위 밖 값은 오류로 알려 주고, 고친 설정을 다시 넣으면 그대로 나온다', () => {
  const bad = E.normalizeOpts({ players: 4, capital: 10, rounds: [{ min: 0, keep: 4 }, { min: 5, keep: 1, hot: 20 }] }, ENV);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length >= 3, bad.errors.join(' / '));
  const good = E.normalizeOpts({ players: 6, rounds: [{ min: 5, keep: 3, lev: 30 }, { min: 4, keep: 1, lev: 80, x500: true, xCoin: 'SOL', xLev: 400, xMin: 1 }] }, ENV);
  assert.ok(good.ok, good.errors.join(' / '));
  const again = E.normalizeOpts(good.settings, ENV);
  assert.deepEqual(again.settings, good.settings);
  assert.equal(good.opts.rounds[1].ko, '2라운드 · 데스매치');
  assert.deepEqual(good.opts.rounds.map((R) => R.keep), [3, 1]);
});

test('수익률 기준이면 투표 보너스를 받고 손해 본 선수가 본전 선수보다 아래로 간다', () => {
  for (const rank of ['roi', 'equity']) {
    const { s } = match({ players: 4, rank, minTrades: 0, rounds: [{ min: 5, keep: 2, lev: 20 }, { min: 5, keep: 1, lev: 20 }] });
    ok(s, { type: 'vote', ranks: ['p1'] });
    assert.equal(s.players.p1.start, 110000);
    ok(s, { type: 'start' });
    ok(s, { type: 'order', pid: 'p1', coin: 'BTC', side: 'long', margin: 10000, lev: 2 });
    ok(s, { type: 'tick', t: 1000, px: { BTC: 90000 } }); // p1 약 −2,000 → 108,000(−1.8%)
    const rows = E.standings(s);
    const i1 = rows.findIndex((r) => r.id === 'p1'), i4 = rows.findIndex((r) => r.id === 'p4');
    if (rank === 'roi') assert.ok(i1 > i4, '수익률: p1이 p4보다 아래');
    else assert.ok(i1 < i4, '평가자산: p1이 p4보다 위');
  }
});

test('라운드당 최소 진입을 못 채우면 순위와 상관없이 아래로 가서 탈락한다', () => {
  const { s } = match({ players: 4, rank: 'roi', minTrades: 1, rounds: [{ min: 2, keep: 2, lev: 20 }, { min: 2, keep: 1, lev: 20 }] });
  ok(s, { type: 'start' });
  // p1·p2는 손해, p3는 이익, p4는 아무것도 안 함
  ok(s, { type: 'order', pid: 'p1', coin: 'ETH', side: 'long', margin: 1000, lev: 5 });
  ok(s, { type: 'order', pid: 'p2', coin: 'ETH', side: 'long', margin: 2000, lev: 5 });
  ok(s, { type: 'order', pid: 'p3', coin: 'ETH', side: 'short', margin: 1000, lev: 5 });
  ok(s, { type: 'tick', t: 1000, px: { ETH: 3400 } });
  const rows = E.standings(s);
  assert.equal(rows[3].id, 'p4');
  assert.equal(rows[3].act, false);
  ok(s, { type: 'tick', t: 2 * 60000, px: { ETH: 3400 } });
  assert.equal(s.status, 'break');
  assert.equal(s.players.p4.out, 0, '거래 안 한 p4 탈락');
  assert.equal(s.players.p3.out, null);
  // 다음 라운드에서는 진입 횟수가 다시 0부터
  ok(s, { type: 'next' });
  assert.equal(s.players.p3.ro, 0);
});

test('운영자 아이템: 핫마켓·고배율 타임·운영 밴·시간 추가, 기록으로 다시 재생해도 같다', () => {
  const { s, opts } = match({ players: 4, rank: 'roi', minTrades: 0, rounds: [{ min: 5, keep: 2, lev: 20 }, { min: 5, keep: 1, lev: 20 }] });
  ok(s, { type: 'start' });
  // 고배율 타임 전에는 SOL 100배가 막힌다
  assert.equal(E.apply(s, { type: 'order', pid: 'p1', coin: 'SOL', side: 'long', margin: 100, lev: 100 }).reason, 'lev');
  ok(s, { type: 'item', kind: 'lev', coin: 'SOL', lev: 200, sec: 60 });
  assert.equal(E.maxLev(s, 'SOL'), 200);
  assert.equal(E.maxLev(s, 'BTC'), 20);
  ok(s, { type: 'order', pid: 'p1', coin: 'SOL', side: 'long', margin: 100, lev: 100 });
  assert.equal(E.apply(s, { type: 'item', kind: 'lev', coin: 'ETH', lev: 300, sec: 60 }).reason, 'busy');
  // 핫마켓 ETH ×3, 30초
  ok(s, { type: 'order', pid: 'p2', coin: 'ETH', side: 'long', margin: 1000, lev: 10 });
  ok(s, { type: 'item', kind: 'hot', coin: 'ETH', mult: 3, sec: 30 });
  const e0 = E.equity(s, s.players.p2);
  ok(s, { type: 'tick', t: 5000, px: { ETH: 3535 } }); // +1% × 10배 × 증거금 1000 ≈ +100, 핫마켓 ×3이면 +300
  const gain = E.equity(s, s.players.p2) - e0;
  assert.ok(gain > 280 && gain < 320, 'hot ×3 gain ' + gain);
  ok(s, { type: 'tick', t: 40000, px: { ETH: 3535 } });
  assert.equal(s.x2.state, 'done');
  ok(s, { type: 'tick', t: 61000, px: { SOL: 200 } });
  assert.equal(E.maxLev(s, 'SOL'), 20, '고배율 타임 끝');
  // 운영 밴: p3 BTC 막힘, 라운드 끝까지
  ok(s, { type: 'item', kind: 'ban', target: 'p3', coin: 'BTC' });
  assert.equal(E.apply(s, { type: 'order', pid: 'p3', coin: 'BTC', side: 'long', margin: 100, lev: 2 }).reason, 'banned');
  // 시간 추가 +1분
  const d0 = s.cfg.durationMs;
  ok(s, { type: 'item', kind: 'time', sec: 60 });
  assert.equal(s.cfg.durationMs, d0 + 60000);
  assert.equal(E.apply(s, { type: 'item', kind: 'hot', coin: 'ETH', mult: 30, sec: 30 }).reason, 'mult');
  assert.equal(E.apply(s, { type: 'item', kind: 'nope' }).reason, 'item');
  ok(s, { type: 'tick', t: 6 * 60000, px: { ETH: 3500 } });
  assert.equal(s.status, 'break');
  ok(s, { type: 'next' });
  const alive = s.order.filter((id) => s.players[id].out == null);
  for (const id of alive) assert.deepEqual(s.players[id].banned, {}, '밴은 라운드가 바뀌면 풀림');
  const r = E.replay(opts, s.log);
  assert.deepEqual(E.standings(r).map((x) => [x.id, Math.round(x.equity)]), E.standings(s).map((x) => [x.id, Math.round(x.equity)]));
  for (const k of ['x2', 'boost', 'aban', 'time']) assert.ok(s.notes.some((n) => n.kind === k || (k === 'x2' && n.kind === 'x2')), k + ' note');
});

test('라운드 코인: 설정한 핫마켓·막판 코인이 걸리고, 라운드 사이에 운영자가 바꾸면 그 코인을 쓴다', () => {
  const { s } = match({ players: 4, minTrades: 0, rounds: [{ min: 1, keep: 2, lev: 20, hot: 2, hotCoin: 'SOL' }, { min: 3, keep: 1, lev: 50, hot: 3, hotCoin: 'ETH', x500: true, xCoin: 'SOL', xLev: 300, xMin: 1 }] });
  assert.equal(s.cfg.x2.coin, 'SOL');
  ok(s, { type: 'start' });
  assert.equal(s.x2.state, 'on');
  assert.equal(s.x2.mult, 2);
  ok(s, { type: 'tick', t: 60000, px: PX });
  assert.equal(s.status, 'break');
  assert.equal(s.cfg.x2.coin, 'ETH', '다음 라운드 기본 코인이 미리 걸림');
  ok(s, { type: 'x2coin', coin: 'BTC' });
  ok(s, { type: 'next' });
  assert.equal(s.x2.coin, 'BTC', '운영자가 고른 코인');
  assert.equal(s.x2.mult, 3);
  assert.equal(s.cfg.x500.coin, 'SOL');
  assert.equal(s.cfg.eventLev, 300);
  ok(s, { type: 'tick', t: 2 * 60000 + 1000, px: PX });
  assert.equal(s.x500on, true, '마지막 1분 고배율');
  assert.equal(E.maxLev(s, 'SOL'), 300);
  const t = E.rulesText(s);
  assert.ok(t[0].v.includes('4명이 2라운드'), t[0].v);
  assert.ok(t[2].v.includes('수익률'), t[2].v);
});

test('투표 설정: 보너스 금액과 아이템 개수, 모두에게 주는 아이템', () => {
  const { s } = match({ players: 4, vote: { bonus: 5000, undo: 2, ban: 0 }, items: { undo: 1, ban: 1 }, rounds: [{ min: 5, keep: 2 }, { min: 5, keep: 1 }] });
  for (const id of s.order) assert.deepEqual(s.players[id].items, { undo: 1, ban: 1 });
  ok(s, { type: 'vote', ranks: ['p2', 'p3', 'p4'] });
  assert.equal(s.players.p2.start, 105000);
  assert.deepEqual(s.players.p3.items, { undo: 3, ban: 1 });
  assert.deepEqual(s.players.p4.items, { undo: 1, ban: 1 });
});
