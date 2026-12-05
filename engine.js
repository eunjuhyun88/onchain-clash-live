/* Onchain Clash 경기 엔진 · 0.3 (2026-12-05)
   페이퍼 트레이딩 경기 하나를 상태 기계 하나로 돌린다.
   모든 입력(시세, 주문, 아이템, 관리자 명령)은 log에 순서대로 쌓이고,
   같은 설정과 같은 log를 다시 넣으면 언제나 같은 결과가 나온다(replay).
   0.2: 생존전(8명 → 3라운드 → 1명), 라운드별 레버리지·핫마켓 배율,
        호가 기준 체결(주문 이벤트에 그 순간 호가를 함께 기록해 다시 계산해도 같은 값).
   0.4: 부분 청산(close frac), 익절·손절(tpsl: 포지션에 걸어 두고 서버가 시세를 보고 close를 넣는다).
   0.5: 지정가 주문(limit·cancel·lfill: 증거금을 잡아 두고 체결가가 닿으면 서버가 lfill을 넣는다),
        거래소 체결(x: 테스트넷 거래소가 알려 준 체결가·수량을 그대로 쓴다), 메이커 수수료, 주문 내역.
   0.3: 운영자가 정하는 경기 설정(normalizeOpts: 라운드·탈락 기준·최소 거래·투표·아이템),
        경기 중 운영자 아이템(item: 핫마켓·고배율 타임·코인 밴·시간 추가)도 기록에 남는 이벤트.
   브라우저(window.ClashEngine)와 Node(require) 양쪽에서 쓴다. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClashEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const COINS = ['BTC', 'ETH', 'SOL', 'ASTER'];
  const MIN = 60000;

  // 생존전 기본 라운드: 8 → 4 → 2 → 1. 라운드마다 같은 자본으로 다시 출발한다.
  const SURVIVAL = [
    { ko: '1라운드 · 기본전', en: 'Round 1 · Classic', min: 8, keep: 4, lev: 20, hot: 0, x500: false },
    { ko: '2라운드 · 핫마켓전', en: 'Round 2 · Hot market', min: 6, keep: 2, lev: 50, hot: 2, x500: false },
    { ko: '3라운드 · 데스매치', en: 'Round 3 · Deathmatch', min: 6, keep: 1, lev: 100, hot: 0, x500: true }
  ];

  // 12/2 요구사항 문서의 경기 네 가지 + 생존전
  const PRESETS = {
    challenger: { ko: '챌린저전', en: 'Challenger heat', n: 6, min: 20, teams: false, x2At: 10, items: 'vote', advance: 2 },
    allstar: { ko: '올스타 팀전', en: 'All-star team match', n: 8, min: 20, teams: true, x2At: 10, items: 'allUndo', advance: 0 },
    duel: { ko: '챌린저 대 크리에이터 1대1', en: 'Challenger vs creator', n: 2, min: 10, teams: false, x2At: 4, items: 'duel', advance: 1 },
    final: { ko: '그랜드 파이널', en: 'Grand final', n: 4, min: 20, teams: false, x2At: 10, items: 'vote', advance: 1, x2Fixed: true },
    survival: { ko: '생존전', en: 'Survival', n: 8, min: 8, teams: false, x2At: 0, items: 'vote', advance: 1, rounds: SURVIVAL }
  };

  // 요구사항 문서 '구현 전에 확정할 규칙' 7가지에 대한 데모 기본안
  const RULES = [
    { k: '거래 취소권', v: '본인의 마지막 체결 하나를 그 코인에 한해 없던 일로 한다. 그 뒤 같은 코인 포지션이 강제청산됐어도 함께 되돌리고 수수료도 돌려준다. 다른 코인은 건드리지 않는다.' },
    { k: '손익 2배', v: '2분 동안 지정 코인 가격이 움직인 만큼의 손익을 한 번 더 더한다. 구간 전에 연 포지션도 구간 안의 움직임은 2배다. 더한 몫은 바로 잔고에 들어가고 청산 기준은 원래 손익으로 본다. 늘어난 손실은 남은 잔고까지만 빼서 계좌가 마이너스가 되지 않는다.' },
    { k: '코인 밴', v: '막힌 코인은 새로 열거나 늘릴 수 없고, 이미 연 포지션은 닫기만 할 수 있다. 그 코인에 걸어 둔 지정가 진입 주문은 밴과 함께 취소되고, 청산 주문은 남는다.' },
    { k: '최종 평가', v: '종료 순간의 시세로 열린 포지션까지 평가한 계좌 평가자산 순으로 정한다. 동점이면 경기 중 최고 평가자산이 높은 선수가 앞선다.' },
    { k: '모의 수수료', v: '거래소 팩의 요율을 쓴다. 데모는 진입과 청산 모두 0.02%다.' },
    { k: '관객 투표', v: '투표는 시스템 밖에서 집계하고, 관리자가 1·2·3위와 손익 2배 코인을 입력한다.' },
    { k: '오픈 아레나', v: '12/4 결정대로 서울 프로그램에서 뺐다. 이 데모에는 없다.' }
  ];

  // 0.2에서 더한 규칙: 생존전과 호가 기준 체결
  const RULES2 = [
    { k: '생존전 진행', v: '8명이 3라운드를 치르고 한 명만 남는다. 1라운드 8명 중 4명, 2라운드 4명 중 2명, 3라운드 2명 중 1명이 살아남는다.' },
    { k: '라운드마다 새 출발', v: '살아남은 선수는 라운드마다 같은 시작 자본으로 다시 출발한다. 팬 투표 1위 보너스는 1라운드에만 붙는다. 라운드가 끝나는 순간 열린 포지션은 그 시세로 정산한다.' },
    { k: '라운드 모드', v: '1라운드 기본전 8분·최대 20배. 2라운드 핫마켓전 6분·최대 50배·핫마켓 코인 손익 2배(라운드 내내). 3라운드 데스매치 6분·최대 100배·마지막 2분 지정 코인 500배.' },
    { k: '탈락 기준', v: '라운드 끝 평가자산 순이다. 동점이면 그 라운드 최고 평가자산이 높은 선수가 남는다.' },
    { k: '아이템', v: '거래 취소권과 코인 밴은 경기 전체에서 받은 만큼만 쓴다. 밴은 그 라운드 끝까지, 취소권은 그 라운드 체결만 되돌린다.' },
    { k: '호가 기준 체결', v: '시장가 주문은 거래소 호가를 가장 좋은 가격부터 채워 평균 체결가가 정해진다. 보이는 호가보다 큰 주문은 그만큼만 체결되고 나머지는 취소된다. 포지션 닫기는 끝까지 체결하고 모자란 부분은 마지막 호가 가격으로 친다. 주문마다 그 순간 호가를 기록에 함께 남겨 심판석에서 다시 계산할 수 있다.' },
    { k: '시세 끊김', v: '현장용 버전에서는 한 코인 시세가 3초 넘게 안 들어오면 그 코인 주문을 잠그고, 10초가 넘으면 경기 시계를 멈춘다.' }
  ];

  const OK = { ok: true };
  const fail = (reason) => ({ ok: false, reason });
  const clone = (o) => (o == null ? null : JSON.parse(JSON.stringify(o)));
  const dirOf = (side) => (side === 'long' ? 1 : -1);
  const money = (x) => '$' + Math.round(x).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const sideKo = (side) => (side === 'long' ? '롱' : '숏');
  const r2 = (x) => Math.round(x * 100) / 100;
  const IDLE = () => ({ state: 'idle', coin: null, startT: 0, endT: 0, mult: 2, ft: null });
  const secTxt = (sec) => (sec % 60 ? (sec >= 60 ? Math.floor(sec / 60) + '분 ' : '') + (sec % 60) + '초' : sec / 60 + '분');

  function presetItems(kind) {
    if (kind === 'allUndo') return { undo: 1, ban: 0 };
    if (kind === 'duel') return { undo: 1, ban: 1 };
    return { undo: 0, ban: 0 };
  }

  function baseItems(c) {
    return c.itemsAll ? { undo: c.itemsAll.undo | 0, ban: c.itemsAll.ban | 0 } : presetItems(c.items);
  }

  function applyRound(c, i) {
    const R = c.rounds[i];
    c.durationMs = R.min * MIN;
    c.baseLev = R.lev;
    c.x2.on = R.hot > 0; c.x2.atMs = 0; c.x2.durMs = R.min * MIN; c.x2.mult = R.hot > 0 ? R.hot : 2;
    c.x500.on = !!R.x500;
    if (R.xLev) c.eventLev = R.xLev;
    c.x500.windowMs = (R.xMin || 2) * MIN;
  }

  // 라운드에 정해 둔 핫마켓·막판 코인을 미리 걸어 둔다(라운드 사이에 운영자가 바꿀 수 있게 라운드가 끝날 때 건다)
  function roundCoins(c, i) {
    const R = c.rounds && c.rounds[i];
    if (!R) return;
    if (R.hotCoin && c.coins.includes(R.hotCoin)) c.x2.coin = R.hotCoin;
    if (R.xCoin && c.coins.includes(R.xCoin)) c.x500.coin = R.xCoin;
  }

  function createMatch(o) {
    const pr = PRESETS[o.type] || PRESETS.challenger;
    const rounds = pr.rounds ? clone(o.rounds || pr.rounds) : null;
    const minutes = rounds ? rounds[0].min : o.minutes || pr.min;
    const coins = (o.coins || COINS).slice();
    const pick = (want, fb) => (want && coins.includes(want) ? want : fb);
    const cfg = {
      type: o.type in PRESETS ? o.type : 'challenger',
      ko: pr.ko, en: pr.en, teams: pr.teams, advance: pr.advance, items: pr.items,
      durationMs: minutes * MIN,
      baseLev: o.baseLev || 50,
      eventLev: o.eventLev || 500,
      feeRate: o.feeRate != null ? o.feeRate : 0.0002,
      makerRate: o.makerRate != null ? o.makerRate : (o.feeRate != null ? o.feeRate : 0.0002) / 2,
      exec: o.exec === 'testnet' ? 'testnet' : 'paper',
      execVenue: o.execVenue || null,
      startCapital: o.startCapital || 100000,
      coins,
      venue: o.venue || null,
      x2: { on: o.x2On != null ? !!o.x2On : true, atMs: (o.x2At != null ? o.x2At : minutes === pr.min ? pr.x2At : minutes <= 10 ? Math.round(minutes * 0.4) : minutes / 2) * MIN, durMs: 2 * MIN, coin: pick(o.x2Coin, pick(rounds ? 'SOL' : 'ASTER', coins[coins.length - 1])), fixed: !!pr.x2Fixed, mult: 2 },
      x500: { on: o.x500On != null ? !!o.x500On : true, coin: pick(o.x500Coin, pick('BTC', coins[0])), windowMs: 2 * MIN },
      rounds,
      rank: o.rank === 'roi' ? 'roi' : 'equity',
      minTrades: Math.max(0, Math.min(5, o.minTrades | 0)),
      vote: { bonus: o.vote && o.vote.bonus != null ? +o.vote.bonus : 10000, undo: o.vote && o.vote.undo != null ? o.vote.undo | 0 : 1, ban: o.vote && o.vote.ban != null ? o.vote.ban | 0 : 1 },
      itemsAll: o.itemsAll ? { undo: o.itemsAll.undo | 0, ban: o.itemsAll.ban | 0 } : null
    };
    if (rounds) { applyRound(cfg, 0); roundCoins(cfg, 0); }
    const s = {
      v: 2, cfg, status: 'setup', t: 0, ft: o.ft0 || 0, prices: {},
      order: [], players: {}, x2: IDLE(), x500on: false, x500ft: null, boost: null,
      leader: null, leadT: -1e9, notes: [], noteSeq: 0, log: [], result: null, seq: 0, vote: null,
      round: 0, rounds: []
    };
    for (const c of coins) if (o.prices && o.prices[c] > 0) s.prices[c] = o.prices[c];
    (o.players || []).forEach((q) => {
      s.order.push(q.id);
      s.players[q.id] = {
        id: q.id, name: q.name, en: q.en || q.name, team: q.team || null, role: q.role || '', pf: q.pf || null,
        base: cfg.startCapital, bonus: 0, start: cfg.startCapital, cash: cfg.startCapital,
        pos: {}, orders: [], ohist: [], items: baseItems(cfg), used: { undo: 0, ban: 0 }, banned: {},
        fills: [], snaps: [], ledger: [], peak: cfg.startCapital, x2gain: 0, liqs: 0, trades: 0, ro: 0,
        out: null, outRank: null, outEq: null, outRoi: null
      };
    });
    return s;
  }

  // x: 방송 화면이 쓰는 부가 정보(코인, 대상, 평가자산 전후). 결과 계산에는 쓰지 않는다.
  function note(s, kind, ko, en, pid, x) {
    s.notes.push({ n: ++s.noteSeq, t: s.t, r: s.round, kind, ko, en, pid: pid || null, x: x || null });
    if (s.notes.length > 300) s.notes.splice(0, s.notes.length - 300);
  }

  function maxLev(s, coin) {
    let m = s.x500on && coin === s.cfg.x500.coin ? s.cfg.eventLev : s.cfg.baseLev;
    if (s.boost && !s.boost.done && coin === s.boost.coin) m = Math.max(m, s.boost.lev);
    return m;
  }
  // 순위 점수: 탈락 기준이 수익률이면 수익률, 아니면 평가자산
  function scoreOf(s, p, eq) { return s.cfg.rank === 'roi' ? (eq - p.start) / p.start : eq; }
  function slip(notional) { return 0.00005 + Math.min(0.0005, notional / 5e9); }
  function upnl(pos, px) { return (px - pos.entry) * pos.qty * dirOf(pos.side); }
  function liqPrice(pos) { return pos.entry - dirOf(pos.side) * pos.margin / pos.qty; }
  // 대기 중인 지정가 주문에 잡아 둔 증거금
  function held(p) { let m = 0; for (const o of p.orders || []) m += o.margin; return m; }
  function equity(s, p) {
    let e = p.cash + held(p);
    for (const k in p.pos) { const ps = p.pos[k]; e += ps.margin + upnl(ps, s.prices[k]); }
    return e;
  }

  function pnlSplit(s, p) {
    let u = 0; let m = 0;
    for (const k in p.pos) { const ps = p.pos[k]; u += upnl(ps, s.prices[k]); m += ps.margin; }
    return { realized: p.cash + m + held(p) - p.start, unrealized: u, held: held(p) };
  }

  // 호가 걷기: ob = [[가격, 수량], ...] 좋은 가격부터. side 'buy'는 매도 호가(오름차순), 'sell'은 매수 호가(내림차순)를 쓴다.
  // want = { usd } 이면 그 명목금액만큼, { qty } 이면 그 수량만큼 채운다. 시세에서 15% 넘게 먼 호가는 쓰지 않는다.
  function walk(ob, side, want, mark) {
    if (!Array.isArray(ob) || !ob.length || ob.length > 200) return null;
    let prev = null;
    for (const lv of ob) {
      if (!Array.isArray(lv) || !(+lv[0] > 0) || !(+lv[1] > 0)) return null;
      if (prev != null && (side === 'buy' ? +lv[0] < prev : +lv[0] > prev)) return null;
      prev = +lv[0];
    }
    let q = 0; let n = 0; let used = 0; let last = 0;
    const best = +ob[0][0];
    for (const lv of ob) {
      const p = +lv[0]; const z = +lv[1];
      if (mark > 0 && Math.abs(p / mark - 1) > 0.15) break;
      const take = want.usd != null ? Math.min(z, (want.usd - n) / p) : Math.min(z, want.qty - q);
      if (!(take > 0)) break;
      q += take; n += take * p; used++; last = p;
      if (want.usd != null ? want.usd - n <= 1e-6 : want.qty - q <= 1e-12) break;
    }
    const part = want.usd != null ? want.usd - n > 0.01 : want.qty - q > 1e-9;
    return { q, n, vwap: q > 0 ? n / q : 0, used, part, best, last };
  }

  // 기록을 가볍게: 실제로 쓰는 호가 단계까지만 남긴다(다시 걸어도 같은 결과)
  function trim(ob, side, want, mark) {
    const w = walk(ob, side, want, mark);
    if (!w || w.part) return ob;
    return ob.slice(0, Math.min(ob.length, w.used + 1));
  }

  // 주문·닫기 이벤트에 그 순간 호가를 붙인다. levels(coin, 'asks'|'bids') → [[가격, 수량], ...]
  function attachBook(s, ev, levels) {
    if (!levels) return ev;
    if (ev.type === 'order') {
      const buy = ev.side === 'long';
      const lv = levels(ev.coin, buy ? 'asks' : 'bids');
      if (lv && lv.length) ev.ob = trim(lv, buy ? 'buy' : 'sell', { usd: (+ev.margin || 0) * (+ev.lev || 0) }, s.prices[ev.coin]);
    } else if (ev.type === 'close') {
      const p = s.players[ev.pid]; const ps = p && p.pos[ev.coin];
      if (!ps) return ev;
      const sell = ps.side === 'long';
      const lv = levels(ev.coin, sell ? 'bids' : 'asks');
      if (lv && lv.length) ev.ob = trim(lv, sell ? 'sell' : 'buy', { qty: ps.qty * (ev.frac > 0 && ev.frac < 1 ? ev.frac : 1) }, s.prices[ev.coin]);
    } else if (ev.type === 'limit') {
      // 지정가가 바로 체결될 가격인지 보려고 그 순간 최우선 매수·매도 호가를 남긴다
      const b = levels(ev.coin, 'bids'); const a = levels(ev.coin, 'asks');
      if (b && b.length && a && a.length) ev.bbo = [+b[0][0], +a[0][0]];
    }
    return ev;
  }

  // ---- 체결을 계좌에 반영(시장가·지정가·거래소 체결이 같은 길을 쓴다) ----
  const OH_MAX = 40;
  function ohPush(p, o, st, why, t, extra) {
    p.ohist.push(Object.assign({ oid: o.oid, coin: o.coin, side: o.side, px: o.px, qty: o.q0 || o.qty, reduce: !!o.reduce, lev: o.lev, st, why: why || null, t0: o.t, t }, extra || {}));
    if (p.ohist.length > OH_MAX) p.ohist.splice(0, p.ohist.length - OH_MAX);
  }
  // 조건에 맞는 대기 주문을 거두고 잡아 둔 증거금을 돌려준다(손익이 아니라 기록에는 안 남긴다)
  function dropOrders(s, p, pred, why) {
    if (!p.orders || !p.orders.length) return 0;
    let n = 0;
    p.orders = p.orders.filter((o) => {
      if (!pred(o)) return true;
      p.cash += o.margin; n++;
      ohPush(p, o, 'cancel', why, s.t);
      return false;
    });
    return n;
  }

  function openFill(s, p, coin, side, lev, fill, qty, used, fee, info) {
    const cur = p.pos[coin];
    p.snaps.push({ coin, pos: clone(cur), li: p.ledger.length, fi: p.fills.length, kind: 'open', qty });
    if (p.snaps.length > 20) p.snaps.shift();
    p.cash -= used + fee;
    p.ledger.push({ coin, amt: -(used + fee), k: 'open', t: s.t });
    if (cur) {
      const q = cur.qty + qty;
      cur.entry = (cur.entry * cur.qty + fill * qty) / q;
      cur.qty = q; cur.margin += used;
      cur.lev = Math.max(1, Math.round((cur.entry * cur.qty) / cur.margin));
    } else {
      p.pos[coin] = { coin, side, qty, entry: fill, margin: used, lev, t: s.t };
    }
    // 이 포지션과 반대인 진입 대기 주문, 이제는 맞지 않는 청산 대기 주문은 거둔다
    dropOrders(s, p, (o) => o.coin === coin && (o.reduce ? o.side === side : o.side !== side), 'flip');
    const f = { id: ++s.seq, t: s.t, ft: s.ft, r: s.round, coin, side, k: 'open', price: fill, qty, margin: used, lev, fee };
    if (info) Object.assign(f, info);
    p.fills.push(f);
    p.trades++; p.ro = (p.ro || 0) + 1;
    return f;
  }

  // qc만큼 닫는다. frac은 화면이 요청한 비율(기록용)
  function closeFill(s, p, coin, qc, fill, fee, why, info, frac) {
    const cur = p.pos[coin];
    const full = qc >= cur.qty * (1 - 1e-9);
    if (full) qc = cur.qty;
    const dir = dirOf(cur.side);
    const mc = full ? cur.margin : cur.margin * (qc / cur.qty); // 닫는 몫의 증거금
    const pnl = (fill - cur.entry) * qc * dir;
    const pay = Math.max(0, mc + pnl) - fee;
    p.snaps.push({ coin, pos: clone(cur), li: p.ledger.length, fi: p.fills.length, kind: 'close', qty: qc });
    if (p.snaps.length > 20) p.snaps.shift();
    p.cash += pay;
    p.ledger.push({ coin, amt: pay, k: 'close', t: s.t });
    if (full) { delete p.pos[coin]; dropOrders(s, p, (o) => o.coin === coin && o.reduce, 'closed'); }
    else { cur.qty -= qc; cur.margin -= mc; }
    const f = { id: ++s.seq, t: s.t, ft: s.ft, r: s.round, coin, side: cur.side, k: 'close', price: fill, qty: qc, pnl: pnl - fee, fee, lev: cur.lev };
    if (!full) f.frac = frac != null ? frac : qc / (cur.qty + qc);
    if (why) f.why = why;
    if (info) Object.assign(f, info);
    p.fills.push(f);
    p.trades++;
    if (why === 'tp' || why === 'sl') {
      const pl = pnl - fee; const sg = pl >= 0 ? '+' : '−';
      note(s, 'tpsl', p.name + ' ' + coin + ' ' + (why === 'tp' ? '익절' : '손절') + ' 체결 · ' + sg + money(Math.abs(pl)), p.en + ' ' + (why === 'tp' ? 'take-profit' : 'stop-loss') + ' on ' + coin + ' · ' + sg + money(Math.abs(pl)), p.id, { coin, why, pnl: pl, side: cur.side, lev: cur.lev });
    }
    return f;
  }

  // 거래소 체결 정보 x = { px, qty, id? } 검사
  function xFill(x) {
    if (!x || typeof x !== 'object') return null;
    const px = +x.px; const qty = +x.qty;
    if (!(px > 0 && qty > 0) || !isFinite(px) || !isFinite(qty)) return null;
    const info = { ex: 1 };
    if (x.id != null) info.xid = String(x.id).slice(0, 40);
    return { px, qty, info };
  }

  // ---- 주문 전 검사: 엔진과 서버(거래소로 보내기 전)가 같은 함수를 쓴다 ----
  function preOrder(s, e) {
    if (s.status !== 'running') return fail('status');
    const p = s.players[e.pid];
    if (!p) return fail('player');
    if (p.out != null) return fail('out');
    const c = s.cfg; const coin = e.coin;
    if (!c.coins.includes(coin)) return fail('coin');
    if (e.side !== 'long' && e.side !== 'short') return fail('side');
    if (p.banned[coin]) return fail('banned');
    const lev = Math.floor(e.lev);
    if (!(lev >= 1 && lev <= maxLev(s, coin))) return fail('lev');
    const margin = r2(+e.margin);
    if (!(margin >= 1)) return fail('margin');
    const cur = p.pos[coin];
    if (cur && cur.side !== e.side) return fail('opposite');
    const want = margin * lev;
    if (p.cash < margin + want * c.feeRate) return fail('cash');
    return { ok: true, p, coin, lev, margin, want, cur };
  }

  function preClose(s, e) {
    if (s.status !== 'running') return fail('status');
    const p = s.players[e.pid];
    if (!p) return fail('player');
    if (p.out != null) return fail('out');
    const cur = p.pos[e.coin];
    if (!cur) return fail('nopos');
    const frac = e.frac == null ? 1 : +e.frac;
    if (!(frac > 0 && frac <= 1)) return fail('frac');
    return { ok: true, p, cur, frac, full: frac >= 0.999 };
  }

  // 지정가: 진입 주문은 증거금을 잡아 두고, 청산 주문(reduce)은 열린 포지션의 반대 방향으로 건다.
  // 지금 호가에서 바로 체결될 가격이면 받지 않는다(바로 사고팔 때는 시장가).
  function preLimit(s, e) {
    if (s.status !== 'running') return fail('status');
    const p = s.players[e.pid];
    if (!p) return fail('player');
    if (p.out != null) return fail('out');
    const c = s.cfg; const coin = e.coin;
    if (!c.coins.includes(coin)) return fail('coin');
    const cur = p.pos[coin];
    const reduce = !!e.reduce;
    if (reduce && !cur) return fail('nopos');
    const side = reduce ? (cur.side === 'long' ? 'short' : 'long') : e.side;
    if (side !== 'long' && side !== 'short') return fail('side');
    const px = +e.px; const mark = s.prices[coin];
    if (!(px > 0) || !(mark > 0) || Math.abs(px / mark - 1) > 0.3) return fail('px');
    if ((p.orders || []).length >= 10) return fail('orders');
    const ref = Array.isArray(e.bbo) && e.bbo.length === 2 && +e.bbo[0] > 0 && +e.bbo[1] > 0 ? (side === 'long' ? +e.bbo[1] : +e.bbo[0]) : mark;
    if (side === 'long' ? px >= ref : px <= ref) return fail('cross');
    if (reduce) {
      const frac = e.frac == null ? 1 : +e.frac;
      if (!(frac > 0 && frac <= 1)) return fail('frac');
      return { ok: true, p, coin, side, px, reduce, cur, frac, qty: cur.qty * frac };
    }
    if (p.banned[coin]) return fail('banned');
    if (cur && cur.side !== side) return fail('opposite');
    const lev = Math.floor(e.lev);
    if (!(lev >= 1 && lev <= maxLev(s, coin))) return fail('lev');
    const margin = r2(+e.margin);
    if (!(margin >= 1)) return fail('margin');
    const n = margin * lev;
    if (p.cash < margin + n * c.makerRate) return fail('cash');
    const d = dirOf(side);
    const tp = e.tp == null || +e.tp === 0 ? null : +e.tp;
    const sl = e.sl == null || +e.sl === 0 ? null : +e.sl;
    if (tp != null && !(tp > 0 && (tp - px) * d > 0)) return fail('tp');
    if (sl != null && !(sl > 0 && (px - sl) * d > 0)) return fail('sl');
    return { ok: true, p, coin, side, px, reduce, lev, margin, qty: n / px, tp, sl };
  }

  // 서버가 거래소로 보내기 전에 부르는 검사(상태는 바꾸지 않는다)
  function precheck(s, e) {
    if (!e) return fail('unknown');
    if (e.type === 'order') return preOrder(s, e);
    if (e.type === 'close') return preClose(s, e);
    if (e.type === 'limit') return preLimit(s, e);
    return OK;
  }

  function startX2(s) {
    const c = s.cfg; const m = c.x2.mult || 2; const coin = c.x2.coin;
    s.x2 = { state: 'on', coin, startT: s.t, endT: s.t + c.x2.durMs, mult: m, ft: s.ft };
    if (c.rounds) {
      const whole = c.x2.durMs >= c.durationMs - s.t;
      note(s, 'x2', '핫마켓 ' + coin + ' · 손익 ' + m + '배 · ' + (whole ? '라운드 끝까지' : Math.round(c.x2.durMs / MIN) + '분'), 'Hot market ' + coin + ' · PnL ×' + m + (whole ? ' · whole round' : ''));
    } else note(s, 'x2', '손익 2배 시작 · ' + coin + ' · 2분', 'Double PnL on ' + coin + ' · 2 min');
  }

  function applyX2(s, coin, prev, px) {
    const k = (s.x2.mult || 2) - 1;
    for (const id of s.order) {
      const p = s.players[id]; const ps = p.pos[coin];
      if (!ps) continue;
      let d = (px - prev) * ps.qty * dirOf(ps.side) * k;
      if (d < 0 && p.cash + d < 0) d = -p.cash;
      if (!d) continue;
      p.cash += d; p.x2gain += d;
      p.ledger.push({ coin, amt: d, k: 'x2', qty: ps.qty, t: s.t });
    }
  }

  function checkLiq(s, coin) {
    const px = s.prices[coin];
    for (const id of s.order) {
      const p = s.players[id]; const ps = p.pos[coin];
      if (!ps || ps.margin + upnl(ps, px) > 0) continue;
      delete p.pos[coin]; p.liqs++;
      dropOrders(s, p, (o) => o.coin === coin && o.reduce, 'closed');
      p.ledger.push({ coin, amt: 0, k: 'liq', t: s.t });
      p.fills.push({ id: ++s.seq, t: s.t, ft: s.ft, r: s.round, coin, side: ps.side, k: 'liq', price: px, qty: ps.qty, margin: ps.margin, lev: ps.lev });
      note(s, 'liq', p.name + ' ' + coin + ' ' + ps.lev + '배 ' + sideKo(ps.side) + ' 청산 · −' + money(ps.margin),
        p.en + ' liquidated · ' + coin + ' ' + ps.lev + 'x ' + ps.side + ' · −' + money(ps.margin), p.id, { coin, side: ps.side, lev: ps.lev, margin: ps.margin });
    }
  }

  // 순위: 살아 있는 선수(평가자산 순) → 늦게 탈락한 선수 → 일찍 탈락한 선수
  function standings(s) {
    const c = s.cfg;
    const keep = c.rounds ? c.rounds[s.round].keep : c.advance;
    const rows = s.order.map((id) => {
      const p = s.players[id]; const eq = equity(s, p);
      const act = !c.rounds || !c.minTrades || p.out != null || (p.ro || 0) >= c.minTrades;
      return { id, name: p.name, en: p.en, team: p.team, role: p.role, equity: eq, start: p.start, roi: (eq - p.start) / p.start, peak: p.peak, out: p.out, outRank: p.outRank, act, score: scoreOf(s, p, eq), pk: scoreOf(s, p, p.peak) };
    });
    rows.sort((a, b) => {
      const ao = a.out == null ? 99 : a.out; const bo = b.out == null ? 99 : b.out;
      if (ao !== bo) return bo - ao;
      if (a.out != null) return a.outRank - b.outRank;
      if (a.act !== b.act) return a.act ? -1 : 1;
      return b.score - a.score || b.pk - a.pk || (a.id < b.id ? -1 : 1);
    });
    rows.forEach((r, i) => { r.rank = i + 1; r.adv = r.out == null && keep > 0 && i < keep; });
    return rows;
  }

  function teamStandings(s) {
    const m = {};
    for (const r of standings(s)) {
      if (!r.team) continue;
      const t = m[r.team] || (m[r.team] = { team: r.team, equity: 0, start: 0, members: [] });
      t.equity += r.equity; t.start += r.start; t.members.push(r.id);
    }
    return Object.values(m).sort((a, b) => b.equity - a.equity).map((t, i) => Object.assign(t, { rank: i + 1, roi: (t.equity - t.start) / t.start }));
  }

  // 라운드 끝: 열린 포지션을 시세로 정산하고 순위대로 남길 선수를 정한다
  function settle(s, p) {
    dropOrders(s, p, () => true, 'round');
    for (const k of Object.keys(p.pos)) {
      const ps = p.pos[k]; const px = s.prices[k]; const u = upnl(ps, px);
      p.cash += Math.max(0, ps.margin + u);
      p.fills.push({ id: ++s.seq, t: s.t, ft: s.ft, r: s.round, coin: k, side: ps.side, k: 'settle', price: px, qty: ps.qty, pnl: u, lev: ps.lev });
      delete p.pos[k];
    }
    p.snaps = [];
  }

  function closeRound(s) {
    const c = s.cfg; const r = s.round; const R = c.rounds[r];
    const alive = standings(s).filter((x) => x.out == null);
    const rows = alive.map((x, i) => ({ id: x.id, equity: r2(x.equity), roi: x.roi, rank: i + 1, keep: i < R.keep }));
    for (const x of alive) settle(s, s.players[x.id]);
    for (const x of rows) {
      if (x.keep) continue;
      const p = s.players[x.id];
      p.out = r; p.outRank = x.rank; p.outEq = x.equity; p.outRoi = x.roi;
    }
    s.rounds.push({ r, keep: R.keep, rows });
    return rows;
  }

  function endRound(s) {
    const c = s.cfg; const R = c.rounds[s.round];
    if (s.t > c.durationMs) s.t = c.durationMs;
    const rows = closeRound(s);
    s.status = 'break';
    s.x2 = IDLE(); s.x500on = false; s.x500ft = null; s.boost = null;
    roundCoins(c, s.round + 1);
    const keepIds = rows.filter((x) => x.keep).map((x) => x.id);
    const outIds = rows.filter((x) => !x.keep).map((x) => x.id);
    const rk = R.ko.split(' · ')[0]; const rke = R.en.split(' · ')[0];
    note(s, 'rend', R.ko + ' 끝 · ' + keepIds.length + '명 생존 · ' + outIds.length + '명 탈락', rke + ' over · ' + keepIds.length + ' survive', null, { r: s.round, keep: keepIds, out: outIds });
    for (const x of rows) if (!x.keep) { const p = s.players[x.id]; note(s, 'out', p.name + ' 탈락 · ' + rk + ' ' + x.rank + '위', p.en + ' eliminated · ' + rke + ' #' + x.rank, x.id, { r: s.round, rank: x.rank, roi: x.roi }); }
  }

  function finish(s) {
    const c = s.cfg;
    if (s.t > c.durationMs) s.t = c.durationMs;
    if (c.rounds) closeRound(s);
    s.status = 'ended';
    s.x2 = s.x2.state === 'on' ? Object.assign(s.x2, { state: 'done' }) : s.x2;
    const rows = standings(s);
    s.result = {
      t: s.t, round: s.round,
      rows: rows.map((r) => ({ id: r.id, name: r.name, en: r.en, team: r.team, equity: r2(r.equity), roi: r.roi, rank: r.rank, adv: r.adv, out: r.out })),
      teams: c.teams ? teamStandings(s).map((t) => ({ team: t.team, equity: r2(t.equity), roi: t.roi, rank: t.rank, members: t.members })) : null
    };
    if (c.rounds && rows[0]) note(s, 'champ', rows[0].name + ' 우승 · 마지막 생존자', rows[0].en + ' is the last one standing', rows[0].id);
    note(s, 'end', '경기 종료 · 결과 확정', 'Final bell · results locked');
  }

  function schedule(s) {
    const c = s.cfg;
    if (c.x2.on && s.x2.state === 'idle' && s.t >= c.x2.atMs) startX2(s);
    if (s.x2.state === 'on' && s.t >= s.x2.endT) {
      s.x2.state = 'done';
      if (s.t < c.durationMs) note(s, 'x2end', (c.rounds ? '핫마켓 끝 · ' : '손익 2배 끝 · ') + s.x2.coin, (c.rounds ? 'Hot market over · ' : 'Double PnL over · ') + s.x2.coin);
    }
    if (c.x500.on && !s.x500on && s.t >= c.durationMs - c.x500.windowMs) {
      s.x500on = true; s.x500ft = s.ft;
      const wm = Math.round(c.x500.windowMs / MIN);
      note(s, 'x500', '마지막 ' + wm + '분 · ' + c.x500.coin + ' 최대 ' + c.eventLev + '배', 'Final ' + wm + ' min · ' + c.x500.coin + ' up to ' + c.eventLev + 'x');
    }
    if (s.boost && !s.boost.done && s.t >= s.boost.endT) {
      s.boost.done = true;
      if (s.t < c.durationMs) note(s, 'boostend', '고배율 타임 끝 · ' + s.boost.coin, 'Leverage window over · ' + s.boost.coin);
      // 고배율 타임에 걸어 둔 진입 대기 주문 중 이제 한도를 넘는 것은 거둔다
      const bc = s.boost.coin;
      for (const id of s.order) { const p = s.players[id]; dropOrders(s, p, (o) => o.coin === bc && !o.reduce && o.lev > maxLev(s, bc), 'lev'); }
    }
    let best = null; let bestE = -Infinity;
    for (const id of s.order) {
      const p = s.players[id];
      if (p.out != null) continue;
      const e = equity(s, p);
      if (e > p.peak) p.peak = e;
      const sc = scoreOf(s, p, e);
      if (sc > bestE) { bestE = sc; best = id; }
    }
    if (best !== s.leader) {
      if (s.leader && s.t > 30000 && s.t - s.leadT >= 10000) { note(s, 'lead', s.players[best].name + ' 1위로', s.players[best].en + ' takes the lead', best); s.leadT = s.t; }
      s.leader = best;
    }
    if (s.t >= c.durationMs) {
      if (c.rounds && s.round < c.rounds.length - 1) endRound(s);
      else finish(s);
    }
  }

  const H = {
    config(s, e) {
      if (s.status !== 'setup') return fail('started');
      const c = s.cfg;
      if (c.rounds) return fail('rounds');
      if (e.minutes != null && !(e.minutes >= 2 && e.minutes <= 60)) return fail('minutes');
      if (e.baseLev != null && !(e.baseLev >= 1 && e.baseLev <= 125)) return fail('lev');
      if (e.baseLev != null) c.baseLev = Math.floor(e.baseLev);
      if (e.minutes != null) { c.durationMs = e.minutes * MIN; c.x2.atMs = (e.minutes <= 10 ? Math.round(e.minutes * 0.4) : e.minutes / 2) * MIN; }
      return OK;
    },
    toggle(s, e) {
      if (s.status === 'ended' || s.status === 'aborted') return fail('status');
      if (e.ev === 'x2') { if (s.x2.state !== 'idle') return fail('x2'); s.cfg.x2.on = !!e.on; return OK; }
      if (e.ev === 'x500') { if (s.x500on) return fail('x500'); s.cfg.x500.on = !!e.on; return OK; }
      return fail('ev');
    },
    x2coin(s, e) {
      if (s.status === 'ended' || s.status === 'aborted') return fail('status');
      if (s.x2.state !== 'idle') return fail('x2');
      if (!s.cfg.coins.includes(e.coin)) return fail('coin');
      if (s.cfg.x2.fixed && e.coin !== s.cfg.x2.coin) return fail('fixed');
      if (s.cfg.type === 'duel' && s.order.some((id) => s.players[id].banned[e.coin])) return fail('banned');
      s.cfg.x2.coin = e.coin;
      return OK;
    },
    x500coin(s, e) {
      if (s.status === 'ended' || s.status === 'aborted') return fail('status');
      if (s.x500on) return fail('x500');
      if (!s.cfg.coins.includes(e.coin)) return fail('coin');
      if (s.cfg.type === 'duel' && s.order.some((id) => s.players[id].banned[e.coin])) return fail('banned');
      s.cfg.x500.coin = e.coin;
      return OK;
    },
    capital(s, e) {
      if (s.status !== 'setup') return fail('started');
      const p = s.players[e.pid];
      if (!p) return fail('player');
      if (!(e.amount > 0)) return fail('amount');
      p.base = e.amount; p.start = p.cash = p.peak = p.base + p.bonus;
      return OK;
    },
    grant(s, e) {
      if (s.status === 'ended' || s.status === 'aborted') return fail('ended');
      const p = s.players[e.pid];
      if (!p) return fail('player');
      if (e.item !== 'undo' && e.item !== 'ban') return fail('item');
      p.items[e.item] = Math.max(0, e.n | 0);
      return OK;
    },
    vote(s, e) {
      if (s.status !== 'setup') return fail('started');
      const ids = (e.ranks || []).filter(Boolean);
      if (ids.some((id) => !s.players[id]) || new Set(ids).size !== ids.length) return fail('ranks');
      const V = s.cfg.vote;
      for (const id of s.order) { const p = s.players[id]; p.bonus = 0; p.items = baseItems(s.cfg); }
      if (ids[0]) s.players[ids[0]].bonus = V.bonus;
      if (ids[1]) s.players[ids[1]].items.undo += V.undo;
      if (ids[2]) s.players[ids[2]].items.ban += V.ban;
      for (const id of s.order) { const p = s.players[id]; p.start = p.cash = p.peak = p.base + p.bonus; }
      s.vote = ids.slice();
      return OK;
    },
    start(s) {
      if (s.status !== 'setup') return fail('status');
      if (s.cfg.coins.some((c) => !(s.prices[c] > 0))) return fail('prices');
      s.status = 'running'; s.t = 0;
      const c = s.cfg;
      if (c.rounds) {
        const R = c.rounds[0];
        note(s, 'start', '경기 시작 · ' + c.ko + ' · ' + R.ko + ' · ' + s.order.length + '명 중 ' + R.keep + '명 생존 · 최대 ' + R.lev + '배', 'Match start · ' + c.en + ' · ' + R.en + ' · ' + s.order.length + ' → ' + R.keep);
      } else note(s, 'start', '경기 시작 · ' + c.ko, 'Match start · ' + c.en);
      schedule(s);
      return OK;
    },
    next(s) {
      const c = s.cfg;
      if (!c.rounds || s.status !== 'break') return fail('status');
      s.round++;
      applyRound(c, s.round);
      const R = c.rounds[s.round];
      let n = 0;
      for (const id of s.order) {
        const p = s.players[id];
        if (p.out != null) continue;
        n++;
        p.start = p.cash = p.peak = p.base;
        p.pos = {}; p.orders = []; p.snaps = []; p.banned = {}; p.ro = 0;
      }
      s.t = 0; s.status = 'running'; s.leader = null; s.leadT = -1e9;
      s.x2 = IDLE(); s.x500on = false; s.x500ft = null; s.boost = null;
      note(s, 'rstart', R.ko + ' 시작 · ' + n + '명 중 ' + R.keep + '명 생존 · 최대 ' + R.lev + '배', R.en + ' · ' + n + ' → ' + R.keep + ' · up to ' + R.lev + 'x', null, { r: s.round });
      schedule(s);
      return OK;
    },
    pause(s, e) {
      if (s.status !== 'running') return fail('status');
      s.status = 'paused';
      if (e && e.why === 'feed') note(s, 'pause', '시세가 끊겨 경기 시계를 멈췄어요', 'Price feed lost · clock stopped');
      else note(s, 'pause', '일시정지', 'Paused');
      return OK;
    },
    resume(s) {
      if (s.status !== 'paused') return fail('status');
      s.status = 'running';
      note(s, 'resume', '재개', 'Resumed');
      return OK;
    },
    tick(s, e) {
      if (s.status === 'paused' || s.status === 'ended' || s.status === 'aborted') return fail('status');
      const px = e.px || {};
      for (const c of s.cfg.coins) if (px[c] != null && !(px[c] > 0)) return fail('price');
      if (e.ft != null) { if (!(e.ft >= s.ft)) return fail('ft'); s.ft = e.ft; }
      if (s.status === 'setup' || s.status === 'break') {
        for (const c of s.cfg.coins) if (px[c] != null) s.prices[c] = px[c];
        return OK;
      }
      if (!(e.t >= s.t)) return fail('time');
      s.t = e.t;
      for (const c of s.cfg.coins) {
        if (px[c] == null) continue;
        const prev = s.prices[c];
        s.prices[c] = px[c];
        if (s.x2.state === 'on' && c === s.x2.coin && prev) applyX2(s, c, prev, px[c]);
        checkLiq(s, c);
      }
      schedule(s);
      return OK;
    },
    order(s, e) {
      const k = preOrder(s, e);
      if (!k.ok) return k;
      const { p, coin, lev, margin, want } = k; const c = s.cfg;
      const dir = dirOf(e.side);
      let fill; let qty; let n = want; let used = margin; let info = null;
      if (e.x != null) {
        // 테스트넷 거래소가 체결한 값 그대로
        const x = xFill(e.x);
        if (!x) return fail('x');
        fill = x.px; qty = x.qty; n = fill * qty;
        if (n > want * 1.05) return fail('x');
        used = n / lev; info = x.info;
        if (p.cash < used + n * c.feeRate) return fail('cash');
      } else if (e.ob != null) {
        const w = walk(e.ob, dir > 0 ? 'buy' : 'sell', { usd: want }, s.prices[coin]);
        if (!w) return fail('book');
        if (!(w.n >= Math.max(10, want * 0.01))) return fail('depth');
        fill = w.vwap; qty = w.q; n = w.n;
        if (w.part) used = r2(n / lev);
        info = { best: w.best, lv: w.used, part: w.part, req: want };
      } else {
        fill = s.prices[coin] * (1 + dir * slip(want));
        qty = want / fill;
      }
      openFill(s, p, coin, e.side, lev, fill, qty, used, n * c.feeRate, info);
      if (info && info.best) {
        const imp = dir * (fill / info.best - 1);
        if (info.part || imp >= 0.0015) note(s, 'sweep', p.name + ' ' + coin + ' 호가 ' + info.lv + '단계 쓸어 담음' + (info.part ? ' · 깊이 부족으로 ' + money(n) + '만 체결' : ' · 평균 체결 ' + (imp * 100).toFixed(2) + '% 불리'), p.en + ' swept ' + info.lv + ' levels on ' + coin + (info.part ? ' · only ' + money(n) + ' filled' : ''), p.id, { coin, side: e.side, lv: info.lv, imp, part: info.part, n, lev });
      }
      if (lev >= 100) note(s, 'big', p.name + ' ' + coin + ' ' + lev + '배 ' + sideKo(e.side) + ' 진입', p.en + ' goes ' + lev + 'x ' + e.side + ' on ' + coin, p.id, { coin, side: e.side, lev });
      return OK;
    },
    close(s, e) {
      const k = preClose(s, e);
      if (!k.ok) return k;
      const { p, cur, frac, full } = k;
      let qc = full ? cur.qty : cur.qty * frac; // 이번에 닫는 수량
      const dir = dirOf(cur.side);
      const px = s.prices[e.coin];
      let fill; let info = null;
      if (e.x != null) {
        const x = xFill(e.x);
        if (!x) return fail('x');
        // 전부 닫기에서 거래소 수량 자릿수 때문에 1% 안쪽으로 모자란 것은 전부로 본다
        qc = full && x.qty >= cur.qty * 0.99 ? cur.qty : Math.min(cur.qty, x.qty); fill = x.px; info = x.info;
      } else if (e.ob != null) {
        const w = walk(e.ob, dir > 0 ? 'sell' : 'buy', { qty: qc }, px);
        if (!w) return fail('book');
        let n = w.n; let q = w.q;
        if (q < qc) { n += (qc - q) * (w.last || w.best || px); q = qc; }
        fill = n / q;
        info = { best: w.best, lv: w.used, part: w.part };
      } else fill = px * (1 - dir * slip(qc * px));
      const why = e.why === 'tp' || e.why === 'sl' ? e.why : null;
      closeFill(s, p, e.coin, qc, fill, fill * qc * s.cfg.feeRate, why, info, full ? null : frac);
      return OK;
    },
    // 지정가 걸기
    limit(s, e) {
      const k = preLimit(s, e);
      if (!k.ok) return k;
      const { p } = k;
      const o = { oid: ++s.seq, coin: k.coin, side: k.side, px: k.px, qty: k.qty, q0: k.qty, t: s.t, ft: s.ft, r: s.round };
      if (k.reduce) { o.reduce = true; o.lev = k.cur.lev; o.margin = 0; o.frac = k.frac; }
      else {
        o.lev = k.lev; o.margin = k.margin;
        if (k.tp != null) o.tp = k.tp;
        if (k.sl != null) o.sl = k.sl;
        p.cash -= k.margin;
      }
      p.orders.push(o);
      return OK;
    },
    // 대기 주문 취소: oid 하나, 또는 oid 'all'(coin이 있으면 그 코인만). why는 서버가 자동으로 거둘 때 쓴다.
    cancel(s, e) {
      if (s.status !== 'running' && s.status !== 'paused') return fail('status');
      const p = s.players[e.pid];
      if (!p) return fail('player');
      const why = ['lev', 'banned', 'flip', 'closed', 'venue'].includes(e.why) ? e.why : 'user';
      const n = dropOrders(s, p, (o) => (e.oid === 'all' ? !e.coin || o.coin === e.coin : o.oid === +e.oid), why);
      return n ? OK : fail('noorder');
    },
    // 지정가 체결(서버가 넣는다): at = 그 가격에 닿은 체결가. x가 있으면 거래소 체결 값.
    lfill(s, e) {
      if (s.status !== 'running') return fail('status');
      const p = s.players[e.pid];
      if (!p) return fail('player');
      if (p.out != null) return fail('out');
      const o = (p.orders || []).find((x) => x.oid === +e.oid);
      if (!o) return fail('noorder');
      const c = s.cfg; const d = dirOf(o.side);
      let fill = o.px; let qty = o.qty; let rate = c.makerRate; const info = { lim: o.oid };
      if (e.x != null) {
        const x = xFill(e.x);
        if (!x) return fail('x');
        fill = x.px; qty = Math.min(o.qty, x.qty); rate = c.feeRate; Object.assign(info, x.info);
      } else {
        const at = +e.at;
        if (!(at > 0) || (d > 0 ? at > o.px : at < o.px)) return fail('cross');
      }
      const done = qty >= o.qty * (1 - 1e-9);
      if (o.reduce) {
        const cur = p.pos[o.coin];
        if (!cur || cur.side === o.side) return fail('nopos');
        const qc = Math.min(qty, cur.qty);
        if (done) { p.orders = p.orders.filter((x) => x !== o); ohPush(p, o, 'fill', null, s.t, { avg: fill }); }
        else o.qty -= qc;
        closeFill(s, p, o.coin, qc, fill, fill * qc * rate, null, info, qc / cur.qty);
        return OK;
      }
      if (p.banned[o.coin]) return fail('banned');
      if (o.lev > maxLev(s, o.coin)) return fail('lev');
      const cur = p.pos[o.coin];
      if (cur && cur.side !== o.side) return fail('opposite');
      const res = done ? o.margin : o.margin * (qty / o.qty); // 잡아 둔 증거금 중 이번 몫
      const n = fill * qty; const used = n / o.lev; const fee = n * rate;
      if (p.cash + res < used + fee) return fail('cash');
      if (done) { p.orders = p.orders.filter((x) => x !== o); ohPush(p, o, 'fill', null, s.t, { avg: fill }); }
      else { o.qty -= qty; o.margin -= res; }
      p.cash += res;
      openFill(s, p, o.coin, o.side, o.lev, fill, qty, used, fee, info);
      if (o.lev >= 100) note(s, 'big', p.name + ' ' + o.coin + ' ' + o.lev + '배 ' + sideKo(o.side) + ' 지정가 체결', p.en + ' limit fill ' + o.lev + 'x ' + o.side + ' on ' + o.coin, p.id, { coin: o.coin, side: o.side, lev: o.lev });
      // 주문에 같이 건 익절·손절(지금 시세 기준으로 맞는 쪽일 때만)
      const ps = p.pos[o.coin]; const px = s.prices[o.coin];
      if (ps && px > 0) {
        if (o.tp != null && ps.tp == null && (o.tp - px) * d > 0) ps.tp = o.tp;
        if (o.sl != null && ps.sl == null && (px - o.sl) * d > 0) ps.sl = o.sl;
      }
      return OK;
    },
    // 익절·손절 걸기: 익절은 지금 가격보다 이익 쪽, 손절은 손해 쪽이어야 한다. 0이나 빈 값은 지운다.
    tpsl(s, e) {
      if (s.status !== 'running') return fail('status');
      const p = s.players[e.pid];
      if (!p) return fail('player');
      if (p.out != null) return fail('out');
      const ps = p.pos[e.coin];
      if (!ps) return fail('nopos');
      const px = s.prices[e.coin]; const d = dirOf(ps.side);
      const tp = e.tp == null || +e.tp === 0 ? null : +e.tp;
      const sl = e.sl == null || +e.sl === 0 ? null : +e.sl;
      if (tp != null && !(tp > 0 && (tp - px) * d > 0)) return fail('tp');
      if (sl != null && !(sl > 0 && (px - sl) * d > 0)) return fail('sl');
      ps.tp = tp; ps.sl = sl;
      return OK;
    },
    undo(s, e) {
      if (s.status !== 'running') return fail('status');
      const p = s.players[e.pid];
      if (!p) return fail('player');
      if (p.out != null) return fail('out');
      if (p.used.undo >= p.items.undo) return fail('noitem');
      const sn = p.snaps[p.snaps.length - 1];
      const f = sn && p.fills[sn.fi];
      if (!sn || !f || f.undone) return fail('nofill');
      const e0 = equity(s, p);
      let back = 0; let x2back = 0; let liqBack = 0;
      for (let i = sn.li; i < p.ledger.length; i++) {
        const L = p.ledger[i];
        if (L.coin !== sn.coin) continue;
        let a = L.amt;
        if (L.k === 'x2') { a = sn.kind === 'open' ? L.amt * Math.min(1, sn.qty / L.qty) : 0; x2back += a; }
        if (L.k === 'liq') liqBack++;
        back += a;
      }
      p.cash -= back;
      p.ledger.push({ coin: sn.coin, amt: -back, k: 'undo', t: s.t });
      if (sn.pos) p.pos[sn.coin] = clone(sn.pos); else delete p.pos[sn.coin];
      f.undone = true;
      if (f.k === 'open' && f.r === s.round) p.ro = Math.max(0, (p.ro || 0) - 1);
      for (let i = sn.fi + 1; i < p.fills.length; i++) if (p.fills[i].coin === sn.coin && p.fills[i].k === 'liq') p.fills[i].undone = true;
      p.liqs -= liqBack; p.x2gain -= x2back; p.used.undo++; p.snaps.length = 0;
      p.fills.push({ id: ++s.seq, t: s.t, ft: s.ft, r: s.round, coin: sn.coin, k: 'undo', ref: f.id });
      note(s, 'undo', p.name + ' 거래 취소권 · ' + sn.coin + ' ' + (f.k === 'open' ? '진입' : '청산') + ' 되돌림', p.en + ' used Trade Undo on ' + sn.coin, p.id, { coin: sn.coin, k: f.k, side: f.side, lev: f.lev, e0, e1: equity(s, p) });
      return OK;
    },
    ban(s, e) {
      const c = s.cfg; const p = s.players[e.pid]; const q = s.players[e.target];
      if (!p || !q || p.id === q.id) return fail('player');
      if (p.out != null || q.out != null) return fail('out');
      if (!c.coins.includes(e.coin)) return fail('coin');
      if (p.used.ban >= p.items.ban) return fail('noitem');
      if (c.type === 'duel') {
        if (s.status !== 'setup') return fail('prematch');
        if (e.coin === c.x2.coin || e.coin === c.x500.coin) return fail('eventcoin');
      } else if (s.status !== 'running') return fail('status');
      if (q.banned[e.coin]) return fail('already');
      q.banned[e.coin] = p.id; p.used.ban++;
      dropOrders(s, q, (o) => o.coin === e.coin && !o.reduce, 'banned');
      note(s, 'ban', p.name + ' → ' + q.name + ' · ' + e.coin + ' 코인 밴', p.en + ' banned ' + e.coin + ' for ' + q.en, p.id, { target: q.id, coin: e.coin });
      return OK;
    },
    x2(s, e) {
      if (s.status !== 'running' || s.x2.state !== 'idle') return fail('status');
      if (!s.cfg.coins.includes(e.coin)) return fail('coin');
      if (s.cfg.x2.fixed && e.coin !== s.cfg.x2.coin) return fail('fixed');
      s.cfg.x2.coin = e.coin; s.cfg.x2.on = true;
      startX2(s);
      return OK;
    },
    // 운영자 아이템(경기 중): 핫마켓, 고배율 타임, 코인 밴, 시간 추가. 발동도 기록에 남아 다시 재생하면 같은 결과.
    item(s, e) {
      if (s.status !== 'running') return fail('status');
      const c = s.cfg; const sec = Math.round(+e.sec || 0);
      if (e.kind === 'hot') {
        if (!c.coins.includes(e.coin)) return fail('coin');
        const m = Math.round((+e.mult || 0) * 10) / 10;
        if (!(m >= 1.5 && m <= 10)) return fail('mult');
        if (!(sec >= 15 && sec <= 600)) return fail('sec');
        if (s.x2.state === 'on') return fail('busy');
        s.x2 = { state: 'on', coin: e.coin, startT: s.t, endT: s.t + sec * 1000, mult: m, ft: s.ft, live: true };
        note(s, 'x2', '핫마켓 발동 · ' + e.coin + ' 손익 ×' + m + ' · ' + secTxt(sec), 'Hot market · ' + e.coin + ' PnL ×' + m + ' · ' + sec + 's', null, { coin: e.coin, mult: m, sec, live: true });
        return OK;
      }
      if (e.kind === 'lev') {
        if (!c.coins.includes(e.coin)) return fail('coin');
        const lev = Math.floor(+e.lev || 0);
        if (!(lev > c.baseLev && lev <= 1000)) return fail('lev');
        if (!(sec >= 15 && sec <= 600)) return fail('sec');
        if (s.boost && !s.boost.done) return fail('busy');
        s.boost = { coin: e.coin, lev, startT: s.t, endT: s.t + sec * 1000, ft: s.ft, done: false };
        note(s, 'boost', '고배율 타임 · ' + e.coin + ' 최대 ' + lev + '배 · ' + secTxt(sec), 'Leverage window · ' + e.coin + ' up to ' + lev + 'x · ' + sec + 's', null, { coin: e.coin, lev, sec });
        return OK;
      }
      if (e.kind === 'ban') {
        const q = s.players[e.target];
        if (!q) return fail('player');
        if (q.out != null) return fail('out');
        if (!c.coins.includes(e.coin)) return fail('coin');
        if (q.banned[e.coin]) return fail('already');
        q.banned[e.coin] = '_mc';
        dropOrders(s, q, (o) => o.coin === e.coin && !o.reduce, 'banned');
        note(s, 'aban', '운영 밴 · ' + q.name + ' ' + e.coin + ' 막힘', 'MC ban · ' + q.en + ' blocked from ' + e.coin, null, { target: q.id, coin: e.coin });
        return OK;
      }
      if (e.kind === 'time') {
        if (!(sec >= 15 && sec <= 600)) return fail('sec');
        c.durationMs += sec * 1000;
        note(s, 'time', '시간 추가 +' + secTxt(sec), 'Time added +' + sec + 's', null, { sec });
        return OK;
      }
      return fail('item');
    },
    end(s) {
      if (s.status !== 'running' && s.status !== 'paused') return fail('status');
      if (s.cfg.rounds && s.round < s.cfg.rounds.length - 1) { endRound(s); return OK; }
      finish(s);
      return OK;
    },
    abort(s) {
      if (s.status !== 'running' && s.status !== 'paused' && s.status !== 'break') return fail('status');
      s.status = 'aborted';
      note(s, 'abort', '경기 중단 · 기록은 그대로 둔다', 'Match stopped · record kept');
      return OK;
    }
  };

  function apply(s, ev) {
    const h = H[ev && ev.type];
    if (!h) return fail('unknown');
    const r = h(s, ev);
    if (r && r.ok === false) return r;
    s.log.push(ev);
    return OK;
  }

  function replay(opts, log) {
    const s = createMatch(opts);
    for (const ev of log) {
      const r = apply(s, ev);
      if (!r.ok) throw new Error('replay mismatch at ' + ev.type + ': ' + r.reason);
    }
    return s;
  }

  // 지금 시세에서 실행할 익절·손절 목록(서버가 close 이벤트로 넣는다)
  function tpslDue(s) {
    const out = [];
    if (s.status !== 'running') return out;
    for (const id of s.order) {
      const p = s.players[id];
      if (p.out != null) continue;
      for (const k of Object.keys(p.pos)) {
        const ps = p.pos[k]; const px = s.prices[k]; const d = dirOf(ps.side);
        if (!(px > 0)) continue;
        if (ps.tp != null && (px - ps.tp) * d >= 0) out.push({ pid: id, coin: k, why: 'tp' });
        else if (ps.sl != null && (ps.sl - px) * d >= 0) out.push({ pid: id, coin: k, why: 'sl' });
      }
    }
    return out;
  }

  // 지정가 점검(서버가 시세마다 부른다): rg = { BTC: { lo, hi } } 지난 점검 뒤 체결가 범위(없으면 지금 시세).
  // fills: 가격이 닿은 주문 → lfill, drop: 더는 맞지 않는 주문 → cancel(why)
  function ordersDue(s, rg) {
    const fills = []; const drop = [];
    if (s.status !== 'running') return { fills, drop };
    for (const id of s.order) {
      const p = s.players[id];
      if (p.out != null || !p.orders || !p.orders.length) continue;
      for (const o of p.orders) {
        const cur = p.pos[o.coin];
        if (o.reduce) { if (!cur || cur.side === o.side) { drop.push({ pid: id, oid: o.oid, why: 'closed' }); continue; } }
        else if (p.banned[o.coin]) { drop.push({ pid: id, oid: o.oid, why: 'banned' }); continue; }
        else if (o.lev > maxLev(s, o.coin)) { drop.push({ pid: id, oid: o.oid, why: 'lev' }); continue; }
        else if (cur && cur.side !== o.side) { drop.push({ pid: id, oid: o.oid, why: 'flip' }); continue; }
        // rg: 코인별 { lo, hi } 또는 주문마다 부르는 함수(주문 뒤 체결만 보게). { none: true }면 이번엔 닿은 체결이 없다.
        const r = typeof rg === 'function' ? rg(o) : rg && rg[o.coin]; const px = s.prices[o.coin];
        if (r && r.none) continue;
        const lo = r && r.lo > 0 ? r.lo : px; const hi = r && r.hi > 0 ? r.hi : px;
        if (!(lo > 0 && hi > 0)) continue;
        if (o.side === 'long' ? lo <= o.px : hi >= o.px) fills.push({ pid: id, oid: o.oid, coin: o.coin, at: o.side === 'long' ? lo : hi });
      }
    }
    return { fills, drop };
  }

  // 지금 라운드 정보(화면용): 라운드 번호, 이름, 남길 인원, 살아 있는 인원
  function roundInfo(s) {
    const c = s.cfg;
    if (!c.rounds) return null;
    const R = c.rounds[s.round];
    const alive = s.order.filter((id) => s.players[id].out == null).length;
    return { i: s.round, n: c.rounds.length, R, alive, keep: R.keep, next: c.rounds[s.round + 1] || null };
  }

  // ---- 운영 화면 '경기 설정' (생존전) ----
  // 서버와 화면이 같은 함수로 검사한다. 범위를 벗어난 값은 errors에 적고 가까운 값으로 맞춘다.
  const DEFAULTS = {
    type: 'survival', players: 8, capital: 100000, rank: 'roi', minTrades: 1,
    vote: { bonus: 10000, undo: 1, ban: 1 }, items: { undo: 0, ban: 0 },
    rounds: [
      { min: 8, keep: 4, lev: 20, hot: 0, x500: false },
      { min: 6, keep: 2, lev: 50, hot: 2, x500: false },
      { min: 6, keep: 1, lev: 100, hot: 0, x500: true, xMin: 2, xLev: 500 }
    ]
  };

  function roundName(R, i) {
    const k = R.x500 ? ['데스매치', 'Deathmatch'] : R.hot ? ['핫마켓전', 'Hot market'] : ['기본전', 'Classic'];
    return { ko: (i + 1) + '라운드 · ' + k[0], en: 'Round ' + (i + 1) + ' · ' + k[1] };
  }

  function normalizeOpts(inp, env) {
    const errors = [];
    const all = (env && env.coins && env.coins.length ? env.coins : COINS).slice();
    const o = inp || {};
    const num = (v, d) => (v === '' || v == null || !isFinite(+v) ? d : +v);
    const int = (v, d, lo, hi, what) => {
      let x = Math.round(num(v, d));
      if (!(x >= lo && x <= hi)) { errors.push(what + ': ' + lo + '–' + hi + ' 사이로 정해 주세요'); x = Math.min(hi, Math.max(lo, isFinite(x) ? x : d)); }
      return x;
    };
    const want = Array.isArray(o.coins) ? o.coins.map(String) : all;
    let coins = all.filter((k) => want.includes(k));
    if (!coins.length) { errors.push('코인을 하나 이상 골라 주세요'); coins = all.slice(); }
    const coin = (v, d) => (coins.includes(v) ? v : coins.includes(d) ? d : coins[0]);
    const exec = o.exec === 'testnet' ? 'testnet' : 'paper';
    if (exec === 'testnet' && env && env.execOk === false) errors.push('테스트넷 체결이 설정되지 않았어요(config.json의 exec)');
    const n = int(o.players, DEFAULTS.players, 2, 8, '선수 수');
    const capital = int(o.capital, DEFAULTS.capital, 1000, 10000000, '시작 자금');
    const rank = o.rank === 'equity' ? 'equity' : 'roi';
    const minTrades = int(o.minTrades, DEFAULTS.minTrades, 0, 5, '라운드당 최소 진입');
    const v = o.vote || {}; const it = o.items || {};
    const vote = { bonus: int(v.bonus, 10000, 0, 1000000, '투표 1위 보너스'), undo: int(v.undo, 1, 0, 3, '투표 2위 취소권'), ban: int(v.ban, 1, 0, 3, '투표 3위 밴') };
    const items = { undo: int(it.undo, 0, 0, 3, '모두에게 취소권'), ban: int(it.ban, 0, 0, 3, '모두에게 밴') };
    const src = Array.isArray(o.rounds) && o.rounds.length ? o.rounds : DEFAULTS.rounds;
    if (src.length > 5) errors.push('라운드는 5개까지예요');
    const rounds = []; let alive = n;
    src.slice(0, 5).forEach((r, i) => {
      r = r || {};
      const w = (i + 1) + '라운드 ';
      if (alive <= 1) { errors.push(w + '전에 이미 한 명만 남아요. 라운드를 줄여 주세요'); return; }
      const R = {};
      R.min = int(r.min, 6, 1, 30, w + '시간(분)');
      R.keep = int(r.keep, Math.max(1, alive >> 1), 1, alive - 1, w + '남길 인원');
      R.lev = int(r.lev, 20, 1, 125, w + '최대 배율');
      const hot = num(r.hot, 0);
      if (hot > 0 && !(hot >= 1.5 && hot <= 10)) errors.push(w + '핫마켓 배수는 1.5–10 사이로 정해 주세요');
      R.hot = hot > 0 ? Math.min(10, Math.max(1.5, Math.round(hot * 10) / 10)) : 0;
      R.hotCoin = coin(r.hotCoin, env && env.x2Coin);
      R.x500 = !!r.x500;
      R.xCoin = coin(r.xCoin, env && env.x500Coin);
      if (R.x500) {
        R.xLev = int(r.xLev, Math.max(500, R.lev + 1), R.lev + 1, 1000, w + '막판 최대 배율');
        R.xMin = int(r.xMin, 2, 1, R.min, w + '막판 시간(분)');
      } else { R.xLev = Math.max(R.lev + 1, Math.min(1000, Math.round(num(r.xLev, 500)))); R.xMin = Math.max(1, Math.min(R.min, Math.round(num(r.xMin, 2)))); }
      const nm = roundName(R, i); R.ko = nm.ko; R.en = nm.en;
      rounds.push(R); alive = R.keep;
    });
    if (!rounds.length) { errors.push('라운드를 하나 이상 만들어 주세요'); rounds.push(Object.assign({}, DEFAULTS.rounds[0], { keep: 1, hotCoin: coins[0], xCoin: coins[0], xLev: 500, xMin: 2 }, roundName({}, 0))); }
    const settings = { type: 'survival', exec, players: n, capital, rank, minTrades, vote, items, coins, rounds: rounds.map((R) => ({ min: R.min, keep: R.keep, lev: R.lev, hot: R.hot, hotCoin: R.hotCoin, x500: R.x500, xCoin: R.xCoin, xLev: R.xLev, xMin: R.xMin })) };
    const opts = { type: 'survival', exec, rounds, startCapital: capital, coins, rank, minTrades, vote, itemsAll: items, x2Coin: rounds[0].hotCoin, x500Coin: rounds[0].xCoin };
    return { ok: !errors.length, errors, settings, opts, players: n };
  }

  // 지금 경기 설정에 맞춘 규칙 문장(규칙 화면용)
  function rulesText(s) {
    const c = s.cfg;
    if (!c.rounds) return RULES2;
    const n = s.order.length; let a = n;
    const flow = c.rounds.map((R, i) => { const t = (i + 1) + '라운드 ' + a + '명 → ' + R.keep + '명'; a = R.keep; return t; }).join(', ');
    const set = c.rounds.map((R) => R.ko + ': ' + R.min + '분 · 최대 ' + R.lev + '배' + (R.hot ? ' · 핫마켓 ' + (R.hotCoin || c.x2.coin) + ' 손익 ×' + R.hot + '(라운드 내내)' : '') + (R.x500 ? ' · 마지막 ' + (R.xMin || 2) + '분 ' + (R.xCoin || c.x500.coin) + ' 최대 ' + (R.xLev || c.eventLev) + '배' : '')).join(' / ');
    const V = c.vote; const I = c.itemsAll;
    const out = [
      { k: '생존전 진행', v: n + '명이 ' + c.rounds.length + '라운드를 치러요. ' + flow + '.' },
      { k: '라운드 설정', v: set + '.' },
      { k: '탈락 기준', v: (c.rank === 'roi' ? '라운드 끝 수익률 순이에요. 투표 보너스로 시작 자본이 달라도 같은 기준으로 봐요.' : '라운드 끝 평가자산 순이에요.') + (c.minTrades ? ' 라운드마다 최소 ' + c.minTrades + '번 진입해야 하고, 못 채우면 순위와 상관없이 아래로 가요.' : '') + ' 동점이면 그 라운드 최고 기록이 높은 선수가 남아요.' },
      { k: '라운드마다 새 출발', v: '살아남은 선수는 라운드마다 같은 시작 자본으로 다시 출발해요.' + (V.bonus ? ' 팬 투표 1위 보너스 ' + money(V.bonus) + '는 1라운드에만 붙어요.' : '') + ' 라운드가 끝나는 순간 열린 포지션은 그 시세로 정산해요.' },
      { k: '아이템', v: '팬 투표 ' + [V.bonus ? '1위 시작 자본 +' + money(V.bonus) : '', V.undo ? '2위 거래 취소권 ' + V.undo + '개' : '', V.ban ? '3위 코인 밴 ' + V.ban + '개' : ''].filter(Boolean).join(', ') + '.' + (I && (I.undo || I.ban) ? ' 모든 선수에게 ' + [I.undo ? '거래 취소권 ' + I.undo + '개' : '', I.ban ? '코인 밴 ' + I.ban + '개' : ''].filter(Boolean).join('·') + '.' : '') + ' 운영자는 경기 중에 핫마켓, 고배율 타임, 코인 밴, 시간 추가를 발동할 수 있고 모든 발동은 기록에 남아요.' },
      c.exec === 'testnet'
        ? { k: '체결 방식', v: (c.execVenue || 'Aster') + ' 테스트넷 거래소에 실제 주문을 넣고, 거래소가 알려 준 체결가와 수량으로 기록해요. 평가와 청산은 그 테스트넷 시세로 봐요. 테스트넷 자금이라 실제 돈은 오가지 않아요.' }
        : RULES2[5],
      { k: '주문 종류', v: '시장가, 지정가, 익절·손절을 써요. 지정가는 지금 호가에서 바로 체결되지 않는 가격에만 걸리고, 그 가격에 거래가 닿으면 지정가로 체결돼요(메이커 수수료 ' + (c.makerRate * 100).toFixed(3) + '%, 시장가 ' + (c.feeRate * 100).toFixed(3) + '%). 진입 지정가는 증거금을 잡아 두고, 취소하면 바로 돌려받아요. 라운드가 끝나면 걸어 둔 주문은 모두 취소돼요. 포지션은 25%·50%·전부 단위로 나눠 닫을 수 있어요.' },
      RULES2[6]
    ];
    return out;
  }

  return { VERSION: '0.5', COINS, PRESETS, RULES, RULES2, MIN, DEFAULTS, createMatch, apply, replay, equity, standings, teamStandings, maxLev, liqPrice, upnl, pnlSplit, held, walk, trim, attachBook, roundInfo, normalizeOpts, roundName, rulesText, tpslDue, ordersDue, precheck };
});
