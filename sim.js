/* Onchain Clash 데모용 가짜 시세·가짜 호가와 봇 선수 · 데모 0.2
   시드가 같으면 같은 시세, 같은 봇 행동이 나온다. 실제 시스템에서는 이 자리에
   거래소 팩의 시세 어댑터(Aster 웹소켓 등)와 사람 선수가 들어간다.
   0.2: 코인마다 가짜 호가 20단계(가격·수량)를 만든다. 봇 주문도 이 호가로 체결된다. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClashSim = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function rng(seed) {
    let x = (seed >>> 0) % 2147483647 || 1;
    const f = function () { x = (x * 16807) % 2147483647; return (x - 1) / 2147483646; };
    f.get = () => x;
    f.set = (v) => { x = v; };
    return f;
  }
  function gauss(r) { let u = 0; while (u === 0) u = r(); const v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

  // 가짜 시세의 출발점과 초당 변동성. 실제 시세가 아니다.
  const START = { BTC: 100000, ETH: 3500, SOL: 200, ASTER: 1.2 };
  const VOL = { BTC: 0.00028, ETH: 0.00038, SOL: 0.00055, ASTER: 0.0009 };
  const DEC = { BTC: 1, ETH: 2, SOL: 3, ASTER: 5 };
  // 표에 없는 코인은 유효 숫자 5자리(Hyperliquid와 같은 방식)
  const round = (c, x) => { const d = DEC[c] != null ? DEC[c] : Math.max(0, Math.min(8, 4 - Math.floor(Math.log10(Math.abs(x) || 1)))); const f = Math.pow(10, d); return Math.round(x * f) / f; };

  // 가짜 호가: 호가 단위, 스프레드(bp), 단계 간격(bp), 단계당 평균 금액($), 수량 소수 자리
  const TICK = { BTC: 0.1, ETH: 0.01, SOL: 0.001, ASTER: 0.00001 };
  const SPREAD = { BTC: 0.6, ETH: 0.9, SOL: 1.6, ASTER: 4 };
  const STEP = { BTC: 0.8, ETH: 1.0, SOL: 1.8, ASTER: 4.5 };
  const DEPTH = { BTC: 230000, ETH: 140000, SOL: 70000, ASTER: 20000 };
  const QDEC = { BTC: 4, ETH: 3, SOL: 2, ASTER: 0 };
  // 난수 상태를 건드리지 않는 해시(호가를 몇 번 그려도 시세 흐름이 바뀌지 않게)
  const hash = (a, b) => { const x = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453; return x - Math.floor(x); };

  // st가 있으면 저장해 둔 시세 상태에서 이어서 돈다(화면을 다시 열어도 같은 흐름)
  function feed(seed, start, st) {
    const r = rng(seed);
    const raw = Object.assign({}, start || START);
    const coins = Object.keys(raw);
    let t = 0;
    let reg = { coin: null, until: 0, dir: 0 };
    if (st) { r.set(st.x); Object.assign(raw, st.raw); t = st.t; reg = Object.assign({}, st.reg); }
    function now() { const o = {}; for (const c of coins) o[c] = round(c, raw[c]); return o; }
    // side 'asks'면 위로, 'bids'면 아래로 n단계. 수량은 초마다 바뀐다.
    function levels(coin, side, n) {
      n = n || 20;
      const mid = raw[coin];
      if (!(mid > 0)) return [];
      const tick = TICK[coin] || Math.pow(10, Math.floor(Math.log10(mid)) - 4);
      const dp = Math.max(0, -Math.floor(Math.log10(tick) + 1e-9));
      const sp = (SPREAD[coin] || 2) / 1e4; const st = (STEP[coin] || 2) / 1e4; const d = DEPTH[coin] || 50000; const qd = QDEC[coin] != null ? QDEC[coin] : 3;
      const ask = side === 'asks'; const sgn = ask ? 1 : -1;
      const sec = Math.floor(t / 1000); const ci = coins.indexOf(coin) + 1;
      const p0 = ask ? Math.ceil((mid * (1 + sp / 2)) / tick) * tick : Math.floor((mid * (1 - sp / 2)) / tick) * tick;
      const out = [];
      for (let i = 0; i < n; i++) {
        const p = p0 + sgn * Math.max(i, Math.round((mid * st * i) / tick)) * tick;
        const h = hash(ci * 131 + i * 7 + (ask ? 0 : 3), sec * 0.37 + i * 1.3);
        const usd = d * (0.35 + 1.3 * h) * (1 + i * 0.06);
        const q = +(usd / p).toFixed(qd);
        out.push([+p.toFixed(dp), q > 0 ? q : Math.pow(10, -qd)]);
      }
      return out;
    }
    return {
      now,
      levels,
      book: (coin, n) => ({ bids: levels(coin, 'bids', n), asks: levels(coin, 'asks', n) }),
      step(dtMs) {
        t += dtMs;
        const dt = dtMs / 1000;
        if (t > reg.until && r() < 0.02 * dt) reg = { coin: coins[Math.floor(r() * coins.length)], until: t + (25 + r() * 70) * 1000, dir: r() < 0.5 ? -1 : 1 };
        for (const c of coins) {
          const v = VOL[c] || 0.0005;
          const mu = reg.coin === c && t < reg.until ? reg.dir * v * 0.3 : 0;
          const jump = r() < 0.002 * dt ? (r() < 0.5 ? -1 : 1) * v * (8 + r() * 10) : 0;
          raw[c] = raw[c] * Math.exp(mu * dt + v * Math.sqrt(dt) * gauss(r) + jump);
        }
        return now();
      },
      state: () => ({ x: r.get(), raw: Object.assign({}, raw), t, reg: Object.assign({}, reg) })
    };
  }

  const STYLES = ['trend', 'degen', 'contra', 'swing', 'degen'];

  function bots(seed, ids, st) {
    const r = rng((seed ^ 0x5bd1e995) >>> 0);
    let b = {};
    ids.forEach((id, i) => {
      const style = STYLES[i % STYLES.length];
      const degen = style === 'degen';
      b[id] = {
        style, human: false, mem: null,
        next: 3000 + r() * 15000,
        tp: degen ? 0.6 + r() * 0.6 : 0.2 + r() * 0.4,
        sl: degen ? 9e9 : 0.25 + r() * 0.25,
        hold: (degen ? 90000 : 45000) + r() * 120000,
        risk: degen ? 0.15 + r() * 0.15 : 0.08 + r() * 0.12
      };
    });
    if (st) { r.set(st.x); b = st.b; }
    return { r, b, state: () => ({ x: r.get(), b: JSON.parse(JSON.stringify(b)) }) };
  }

  // 이번 단계에서 봇들이 낼 행동 목록. 엔진에 넣는 건 부르는 쪽이 한다.
  function decide(E, s, B) {
    const acts = [];
    if (s.status !== 'running') return acts;
    const r = B.r; const c = s.cfg; const t = s.t;
    const late = s.x500on;
    const pace = c.durationMs <= 10 * 60000 ? 0.55 : 1;
    const lead = E.standings(s)[0];
    const alive = s.order.filter((x) => s.players[x].out == null);
    for (const id of s.order) {
      const bot = B.b[id];
      if (!bot || bot.human) continue;
      const p = s.players[id];
      if (p.out != null) continue;
      // 생존전: 라운드가 바뀌면 시계가 0으로 돌아가므로 봇의 다음 행동 시각도 새로 잡는다
      if (bot.r !== s.round) { bot.r = s.round; bot.next = t + 2000 + r() * 8000; bot.mem = null; }
      const last = p.fills[p.fills.length - 1];
      const prev = p.fills[p.fills.length - 2];
      const canUndo = p.items.undo > p.used.undo;
      // 청산 직후 거래 취소권: 방송에서 가장 큰 장면
      if (canUndo && last && last.k === 'liq' && prev && prev.k === 'open' && prev.coin === last.coin && t - last.t < 3000 && r() < 0.3) {
        acts.push({ type: 'undo', pid: id });
        continue;
      }
      for (const coin in p.pos) {
        const ps = p.pos[coin];
        const u = E.upnl(ps, s.prices[coin]) / ps.margin;
        if (u >= bot.tp) acts.push({ type: 'close', pid: id, coin });
        else if (u <= -bot.sl) {
          if (canUndo && last && last.k === 'open' && last.coin === coin && t - last.t < 120000 && r() < 0.7) acts.push({ type: 'undo', pid: id });
          else if (r() < 0.5) acts.push({ type: 'close', pid: id, coin });
        } else if (t - ps.t > bot.hold * (late ? 0.5 : 1) && r() < 0.05) acts.push({ type: 'close', pid: id, coin });
      }
      if (c.type !== 'duel' && p.items.ban > p.used.ban && t > c.durationMs * 0.4 && r() < 0.01) {
        const target = lead && lead.id !== id && lead.out == null ? lead.id : alive.find((x) => x !== id);
        if (!target) continue;
        const tp = s.players[target];
        const held = Object.keys(tp.pos).filter((k) => !tp.banned[k]);
        const coin = held.length ? held[0] : c.coins.find((k) => !tp.banned[k]);
        if (coin) acts.push({ type: 'ban', pid: id, target, coin });
      }
      if (t < bot.next) continue;
      bot.next = t + pace * (bot.style === 'degen' ? 7000 + r() * 14000 : 10000 + r() * 22000);
      if (Object.keys(p.pos).length >= 2) continue;
      const free = c.coins.filter((k) => !p.banned[k] && !p.pos[k]);
      if (!free.length) continue;
      let coin;
      if (late && free.includes(c.x500.coin) && (bot.style === 'degen' || r() < 0.6)) coin = c.x500.coin;
      else if (s.x2.state === 'on' && free.includes(s.x2.coin) && r() < 0.6) coin = s.x2.coin;
      else coin = free[Math.floor(r() * free.length)];
      const mem = bot.mem || s.prices;
      const mom = s.prices[coin] - (mem[coin] != null ? mem[coin] : s.prices[coin]);
      const side = bot.style === 'trend' ? (mom >= 0 ? 'long' : 'short') : bot.style === 'contra' ? (mom >= 0 ? 'short' : 'long') : (r() < 0.5 ? 'long' : 'short');
      const max = E.maxLev(s, coin);
      let lev;
      if (late && coin === c.x500.coin) lev = Math.round(max * (bot.style === 'degen' ? 0.4 + r() * 0.6 : 0.1 + r() * 0.4));
      else lev = Math.round(max * (bot.style === 'degen' ? 0.6 + r() * 0.4 : 0.2 + r() * 0.5));
      lev = Math.max(2, Math.min(max, lev));
      const margin = Math.max(200, Math.floor(p.cash * bot.risk * (late ? 0.5 : 1)));
      if (margin * (1 + lev * c.feeRate) + 1 > p.cash) continue;
      acts.push({ type: 'order', pid: id, coin, side, margin, lev });
      bot.mem = Object.assign({}, s.prices);
    }
    return acts;
  }

  // 한 단계: 시세 한 번, 시계 한 번, 봇 행동. 거부된 행동은 기록에 남지 않는다.
  // ft(시세 시계)를 주면 체결에 찍혀 차트에 정확히 표시된다. 봇 주문에는 그 순간 가짜 호가가 붙는다.
  function step(E, s, F, B, dtMs, ft) {
    const px = F.step(dtMs);
    const t = s.status === 'running' ? s.t + dtMs : s.t;
    const ev = { type: 'tick', t, px };
    if (ft != null) ev.ft = ft;
    E.apply(s, ev);
    if (s.status !== 'running') return;
    for (const a of decide(E, s, B)) {
      a.t = s.t;
      if (F.levels && E.attachBook) E.attachBook(s, a, F.levels);
      E.apply(s, a);
    }
  }

  return { rng, feed, bots, decide, step, START, STYLES };
});
