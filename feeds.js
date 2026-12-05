/* Onchain Clash 현장용 시세 어댑터 · 0.5 (2026-12-05)
   거래소마다 받는 방식이 달라도 경기 서버에는 같은 모양으로 넘긴다:
     mark(coin)          → 평가·청산에 쓰는 가격(마크 가격, 없으면 호가 가운데)
     levels(coin, side)  → 'asks' | 'bids' 호가 [[가격, 수량], ...] 좋은 가격부터
     age(coin)           → 마지막으로 새 호가가 들어온 지 몇 ms
     trades(coin, after) → 체결 목록 [{ i, p, q, m(매수자가 메이커=매도 체결), t }] (after 번호 뒤의 것만)
     range(coin)         → 지난번에 부른 뒤 체결가 최저·최고 { lo, hi } (지정가 체결 확인용, 부르면 비운다)
     market(coin)        → { last, idx, fund: { r, T }, d24: { pct, hi, lo, vol, qv } } 시장 정보
   지원: binance(Aster 공개 웹소켓, Bullet처럼 같은 형식인 곳), variational(크기별 견적), ccxt(선택 설치), sim(연습), replay(녹화 재생).
   주문·키·자금은 다루지 않는다. 공개 시세만 읽는다. */
'use strict';
const fs = require('fs');

const now = () => Date.now();
const num = (x) => (typeof x === 'number' ? x : parseFloat(x));

// [["가격","수량"], ...] → [[가격, 수량], ...] 정렬·정리(수량 0 빼고, 매도는 오름차순, 매수는 내림차순)
function toLevels(arr, side, n) {
  const out = [];
  for (const x of arr || []) {
    const p = num(x[0]); const q = num(x[1]);
    if (p > 0 && q > 0) out.push([p, q]);
  }
  out.sort((a, b) => (side === 'asks' ? a[0] - b[0] : b[0] - a[0]));
  return out.slice(0, n || 20);
}

// Variational처럼 '이 금액이면 평균 이 가격' 견적만 주는 곳: 금액 구간별 '한계 가격' 단계로 바꾼다
// q = { size_1k: {bid, ask}, size_100k: {...}, size_1m: {...} } (없는 구간은 건너뜀)
function quoteLevels(q, side) {
  const key = side === 'asks' ? 'ask' : 'bid';
  const tiers = [[1000, q && q.size_1k], [100000, q && q.size_100k], [1000000, q && q.size_1m]].filter(([, x]) => x && num(x[key]) > 0);
  const out = [];
  let pn = 0; let pq = 0;
  for (const [N, x] of tiers) {
    const avg = num(x[key]); const qn = N / avg; const dq = qn - pq; const dn = N - pn;
    if (dq > 0 && dn > 0) out.push([dn / dq, dq]);
    pn = N; pq = qn;
  }
  for (let i = 1; i < out.length; i++) out[i][0] = side === 'asks' ? Math.max(out[i][0], out[i - 1][0]) : Math.min(out[i][0], out[i - 1][0]);
  return out;
}

function base(coins) {
  const st = {};
  for (const c of coins) st[c] = { mark: 0, tMark: 0, bids: [], asks: [], tBook: 0, tr: [], seq: 0, lo: 0, hi: 0, last: 0, idx: 0, fund: null, d24: null };
  const mid = (c) => { const b = st[c]; return b.bids.length && b.asks.length ? (b.bids[0][0] + b.asks[0][0]) / 2 : 0; };
  return {
    st,
    mark(c) { const b = st[c]; if (!b) return 0; return b.mark > 0 && now() - b.tMark < 3000 ? b.mark : mid(c) || b.mark; },
    levels(c, side) { const b = st[c]; return b ? b[side] : []; },
    age(c) { const b = st[c]; return b && b.tBook ? now() - b.tBook : Infinity; },
    ages() { const o = {}; for (const c of coins) { const a = this.age(c); o[c] = Number.isFinite(a) ? a : 99999; } return o; },
    // 체결 한 건 넣기(어댑터들이 쓴다). m: 매수자가 메이커 = 매도 주문이 체결시킨 거래
    pushTrade(c, p, q, m, t) {
      const b = st[c];
      if (!b || !(p > 0) || !(q > 0)) return;
      b.seq++; b.last = p;
      b.tr.push({ i: b.seq, p, q, m: !!m, t: t || now() });
      if (b.tr.length > 400) b.tr.splice(0, b.tr.length - 400);
      b.lo = b.lo > 0 ? Math.min(b.lo, p) : p; b.hi = Math.max(b.hi, p);
    },
    trades(c, after) { const b = st[c]; if (!b) return []; return after ? b.tr.filter((x) => x.i > after) : b.tr.slice(); },
    lastSeq(c) { const b = st[c]; return b ? b.seq : 0; },
    range(c) { const b = st[c]; if (!b || !(b.lo > 0)) return null; const r = { lo: b.lo, hi: b.hi }; b.lo = 0; b.hi = 0; return r; },
    market(c) { const b = st[c]; return b ? { last: b.last || mid(c), idx: b.idx, fund: b.fund, d24: b.d24 } : null; }
  };
}

// ---- Binance 선물 형식(Aster: wss://fstream.asterdex.com). 묶음 스트림 하나에 호가 20단계(100ms)와 마크 가격(1초)
function binanceFeed(v, opt) {
  const coins = Object.keys(v.symbols);
  const F = base(coins);
  const sym = {};
  for (const c of coins) sym[v.symbols[c].toLowerCase()] = c;
  const streams = coins.map((c) => { const s = v.symbols[c].toLowerCase(); return `${s}@depth20@100ms/${s}@markPrice@1s/${s}@aggTrade/${s}@ticker`; }).join('/');
  // 웹소켓 주소가 여러 개면(테스트넷처럼 문서에 둘이 나올 때) 연결이 한 번도 안 열리면 다음 주소로 넘어간다
  const bases = [v.ws || 'wss://fstream.asterdex.com'].concat(v.wsAlt || []);
  let bi = 0;
  let url = bases[0] + '/stream?streams=' + streams;
  const rec = opt.record ? fs.createWriteStream(opt.record, { flags: 'a' }) : null;
  const lastRec = {};
  let ws = null; let latest = null; let back = 1000; let stopped = false; let renew = null; let msgs = 0;
  function handle(m) {
    const d = m && (m.data || m);
    if (!d || !d.s) return;
    const c = sym[String(d.s).toLowerCase()];
    if (!c) return;
    const b = F.st[c]; const t = now();
    if (d.e === 'depthUpdate') { b.bids = toLevels(d.b, 'bids', 20); b.asks = toLevels(d.a, 'asks', 20); b.tBook = t; }
    else if (d.e === 'markPriceUpdate') {
      const p = num(d.p); if (p > 0) { b.mark = p; b.tMark = t; }
      const i = num(d.i); if (i > 0) b.idx = i;
      if (d.r != null && isFinite(num(d.r))) b.fund = { r: num(d.r), T: +d.T || 0 };
    } else if (d.e === 'aggTrade') F.pushTrade(c, num(d.p), num(d.q), d.m, +d.T || t);
    else if (d.e === '24hrTicker') b.d24 = { pct: num(d.P), chg: num(d.p), hi: num(d.h), lo: num(d.l), vol: num(d.v), qv: num(d.q), last: num(d.c) };
    else return;
    msgs++;
    if (rec) { const k = c + d.e; if (d.e !== 'depthUpdate' || !lastRec[k] || t - lastRec[k] >= 250) { lastRec[k] = t; rec.write(JSON.stringify({ ts: t, m: { data: d } }) + '\n'); } }
  }
  // 새 연결이 열리면 그쪽으로 갈아타고 옛 연결은 2초 뒤 닫는다. 쓰던 연결이나 가장 최근 시도가 끊기면 다시 붙는다.
  function connect() {
    if (stopped) return;
    if (typeof WebSocket !== 'function') throw new Error('이 Node에는 WebSocket이 없어요. Node 22 이상으로 실행해 주세요');
    url = bases[bi] + '/stream?streams=' + streams;
    const w = new WebSocket(url);
    latest = w;
    let opened = false;
    w.onopen = () => { opened = true; back = 1000; opt.log && opt.log(`[시세] ${v.label} 연결됨${bases.length > 1 ? ' · ' + bases[bi] : ''}`); const old = ws; ws = w; if (old && old !== w) setTimeout(() => { try { old.close(); } catch (e) {} }, 2000); };
    w.onmessage = (e) => { try { handle(JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString())); } catch (err) {} };
    w.onclose = () => {
      if (stopped || (w !== ws && w !== latest)) return;
      if (w === ws) ws = null;
      if (!opened && bases.length > 1) bi = (bi + 1) % bases.length;
      opt.log && opt.log(`[시세] ${v.label} 끊김 · ${back / 1000}초 뒤 다시 연결`);
      setTimeout(connect, back); back = Math.min(back * 2, 10000);
    };
    w.onerror = () => {};
  }
  return Object.assign(F, {
    label: v.label, coins, handle,
    start() {
      connect();
      // 한 연결은 24시간 뒤 끊긴다: 20시간마다 새 연결을 먼저 열고 옛 연결을 닫는다
      renew = setInterval(() => { opt.log && opt.log('[시세] 24시간 끊김 전에 연결을 새로 열어요'); connect(); }, 20 * 3600 * 1000);
    },
    stop() { stopped = true; clearInterval(renew); for (const w of [ws, latest]) { try { w && w.close(); } catch (e) {} } if (rec) rec.end(); },
    info: () => ({ venue: v.label, url, msgs })
  });
}

// ---- Hyperliquid(wss://api.hyperliquid.xyz/ws): 코인마다 호가(l2Book, 20단계)·체결(trades)·마크·오라클·펀딩·24시간(activeAssetCtx)
// 호가는 바뀔 때만 오므로, 연결이 살아 있고 그 코인 소식이 1분 안에 있었으면 조용한 호가도 살아 있는 것으로 본다.
// 24시간 고가·저가는 공개 정보 주소(1시간 봉 24개)를 5분마다 읽는다. 펀딩은 1시간마다.
function hyperliquidFeed(v, opt) {
  const coins = Object.keys(v.symbols);
  const F = base(coins);
  const byName = {};
  for (const c of coins) byName[v.symbols[c]] = c;
  const wsUrl = v.ws || 'wss://api.hyperliquid.xyz/ws';
  const rest = String(v.rest || 'https://api.hyperliquid.xyz').replace(/\/+$/, '');
  const rec = opt.record ? fs.createWriteStream(opt.record, { flags: 'a' }) : null;
  const lastRec = {};
  let ws = null; let back = 1000; let stopped = false; let open = false; let lastMsg = 0; let msgs = 0;
  const timers = [];
  const nextHour = (t) => Math.floor(t / 3600e3) * 3600e3 + 3600e3;
  function handle(m) {
    if (!m || !m.channel || m.data == null) return;
    const ch = m.channel; const d = m.data; const t = now();
    if (ch === 'l2Book') {
      const c = byName[d.coin]; if (!c || !Array.isArray(d.levels)) return;
      const b = F.st[c];
      b.bids = toLevels((d.levels[0] || []).map((x) => [x.px, x.sz]), 'bids', 20);
      b.asks = toLevels((d.levels[1] || []).map((x) => [x.px, x.sz]), 'asks', 20);
      b.tBook = t;
    } else if (ch === 'trades') {
      for (const x of Array.isArray(d) ? d : []) {
        const c = byName[x.coin]; if (!c) continue;
        // side: 'B' 매수 쪽이 체결시킴, 'A' 매도 쪽이 체결시킴 → m(매수자가 메이커) = 'A'
        F.pushTrade(c, num(x.px), num(x.sz), x.side === 'A', +x.time || t);
        F.st[c].tTouch = t;
      }
    } else if (ch === 'activeAssetCtx') {
      const c = byName[d.coin]; const x = d.ctx; if (!c || !x) return;
      const b = F.st[c]; const mk = num(x.markPx);
      if (mk > 0) { b.mark = mk; b.tMark = t; }
      const o = num(x.oraclePx); if (o > 0) b.idx = o;
      if (x.funding != null && isFinite(num(x.funding))) b.fund = { r: num(x.funding), T: nextHour(t), h: 1 };
      const pd = num(x.prevDayPx); const last = num(x.midPx) || mk;
      if (pd > 0 && last > 0) b.d24 = Object.assign({}, b.d24, { pct: (last / pd - 1) * 100, chg: last - pd, qv: num(x.dayNtlVlm) || 0, vol: num(x.dayBaseVlm) || (mk > 0 ? (num(x.dayNtlVlm) || 0) / mk : 0), last });
      b.tTouch = t;
    } else return;
    msgs++;
    if (rec) { const k = ch + (d.coin || ''); if (ch !== 'l2Book' || !lastRec[k] || t - lastRec[k] >= 250) { lastRec[k] = t; rec.write(JSON.stringify({ ts: t, m }) + '\n'); } }
  }
  F.age = (c) => {
    const b = F.st[c]; if (!b || !b.tBook) return Infinity;
    const a = now() - b.tBook; if (a < 3000) return a;
    const touched = Math.max(b.tBook, b.tTouch || 0);
    return open && now() - lastMsg < 2000 && now() - touched < 60000 ? 1000 : a;
  };
  function connect() {
    if (stopped) return;
    if (typeof WebSocket !== 'function') throw new Error('이 Node에는 WebSocket이 없어요. Node 22 이상으로 실행해 주세요');
    const w = new WebSocket(wsUrl);
    ws = w;
    w.onopen = () => {
      open = true; back = 1000; lastMsg = now();
      for (const c of coins) for (const type of ['l2Book', 'trades', 'activeAssetCtx']) w.send(JSON.stringify({ method: 'subscribe', subscription: { type, coin: v.symbols[c] } }));
      opt.log && opt.log(`[시세] ${v.label} 연결됨 · 코인 ${coins.length}개`);
    };
    w.onmessage = (e) => { lastMsg = now(); try { handle(JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString())); } catch (err) { /* 모르는 메시지 */ } };
    w.onclose = () => {
      if (w !== ws) return;
      open = false;
      if (stopped) return;
      opt.log && opt.log(`[시세] ${v.label} 끊김 · ${back / 1000}초 뒤 다시 연결`);
      setTimeout(connect, back); back = Math.min(back * 2, 10000);
    };
    w.onerror = () => {};
  }
  async function refresh24() {
    if (typeof fetch !== 'function') return;
    for (const c of coins) {
      if (stopped) return;
      try {
        const end = now();
        const r = await fetch(rest + '/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'candleSnapshot', req: { coin: v.symbols[c], interval: '1h', startTime: end - 24 * 3600e3, endTime: end } }) });
        const rows = await r.json();
        if (Array.isArray(rows) && rows.length) {
          let hi = 0; let lo = Infinity;
          for (const k of rows) { hi = Math.max(hi, num(k.h)); lo = Math.min(lo, num(k.l)); }
          if (hi > 0 && lo < Infinity) F.st[c].d24 = Object.assign({}, F.st[c].d24, { hi, lo });
        }
      } catch (e) { /* 다음 차례에 */ }
      await new Promise((res) => setTimeout(res, 150));
    }
  }
  return Object.assign(F, {
    label: v.label, coins, handle,
    start() {
      connect();
      timers.push(setInterval(() => { try { if (ws && ws.readyState === 1) ws.send('{"method":"ping"}'); } catch (e) { /* 다음 차례에 */ } }, 30000));
      timers.push(setTimeout(refresh24, 2000), setInterval(refresh24, 5 * 60e3));
    },
    stop() { stopped = true; for (const x of timers) { clearInterval(x); clearTimeout(x); } try { ws && ws.close(); } catch (e) { /* 이미 닫힘 */ } if (rec) rec.end(); },
    info: () => ({ venue: v.label, url: wsUrl, msgs, open })
  });
}

// ---- Variational: 공개 통계 주소를 몇 초마다 읽어 크기별 견적을 호가 단계로 바꾼다(IP당 10초에 10번 제한)
function variationalFeed(v, opt) {
  const coins = Object.keys(v.symbols);
  const F = base(coins);
  const want = {};
  for (const c of coins) want[v.symbols[c]] = c;
  let timer = null; let polls = 0; let fails = 0;
  function handle(json) {
    const list = Array.isArray(json) ? json : json && (json.listings || json.markets || json.data);
    if (!Array.isArray(list)) return 0;
    const t = now(); let n = 0;
    for (const L of list) {
      const c = want[L && L.ticker];
      if (!c) continue;
      const b = F.st[c]; const p = num(L.mark_price);
      if (p > 0) { b.mark = p; b.tMark = t; }
      const q = L.quotes || {};
      const asks = quoteLevels(q, 'asks'); const bids = quoteLevels(q, 'bids');
      if (asks.length && bids.length) { b.asks = asks; b.bids = bids; b.tBook = t; n++; }
    }
    return n;
  }
  async function poll() {
    try {
      const r = await fetch(v.url, { headers: { accept: 'application/json' } });
      if (r.status === 429) { fails++; opt.log && opt.log('[시세] Variational 요청 제한 · 잠시 쉬어요'); return; }
      handle(await r.json()); polls++; fails = 0;
    } catch (e) { fails++; if (fails % 5 === 1) opt.log && opt.log('[시세] Variational 읽기 실패 · ' + e.message); }
  }
  return Object.assign(F, {
    label: v.label, coins, handle,
    start() { poll(); timer = setInterval(poll, Math.max(1500, v.pollMs || 3000)); },
    stop() { clearInterval(timer); },
    info: () => ({ venue: v.label, url: v.url, polls })
  });
}

// ---- CCXT(선택): npm i ccxt 를 해 두면 CCXT가 지원하는 거래소의 공개 호가를 같은 방식으로 받는다(Hyperliquid, Lighter 등)
function ccxtFeed(v, opt) {
  let lib = opt.ccxt;
  if (!lib) { try { lib = require('ccxt'); } catch (e) { throw new Error('CCXT가 없어요. 이 폴더에서 npm i ccxt 를 먼저 실행해 주세요'); } }
  const Cls = lib.pro && lib.pro[v.id];
  if (!Cls) throw new Error(`CCXT에 '${v.id}' 웹소켓 지원이 없어요`);
  const ex = new Cls({ enableRateLimit: true });
  const coins = Object.keys(v.symbols);
  const F = base(coins);
  let stopped = false; let ups = 0;
  async function loop(c) {
    let back = 1000;
    while (!stopped) {
      try {
        const ob = await ex.watchOrderBook(v.symbols[c], 20);
        const b = F.st[c];
        b.bids = toLevels(ob.bids, 'bids', 20); b.asks = toLevels(ob.asks, 'asks', 20); b.tBook = now(); ups++; back = 1000;
      } catch (e) {
        if (stopped) return;
        opt.log && opt.log(`[시세] ${v.label} ${c} 호가 오류 · ${e.message}`);
        await new Promise((r) => setTimeout(r, back)); back = Math.min(back * 2, 10000);
      }
    }
  }
  return Object.assign(F, {
    label: v.label, coins,
    start() { for (const c of coins) loop(c); },
    async stop() { stopped = true; try { await ex.close(); } catch (e) {} },
    info: () => ({ venue: v.label, ccxt: v.id, ups })
  });
}

// ---- 연습용 가짜 시세(인터넷 없이 리허설): 호가 가운데 근처에서 체결을 만들고 펀딩·24시간 값도 흉내 낸다
function simFeed(v, opt) {
  const S = opt.sim || require('./sim.js');
  const coins = Object.keys(v.symbols);
  const F = S.feed(v.seed || 20270129, v.start || null);
  const B = base(coins);
  const r = S.rng((v.seed || 20270129) + 7);
  const open = {}; let t = 0; let timer = null;
  function step() {
    F.step(250); t = now();
    const px = F.now();
    for (const c of coins) {
      const b = B.st[c]; const m = px[c];
      if (!(m > 0)) continue;
      b.mark = m; b.tMark = t; b.tBook = t; b.idx = m * (1 + (r() - 0.5) * 0.0004);
      b.bids = F.levels(c, 'bids', 20); b.asks = F.levels(c, 'asks', 20);
      if (!open[c]) open[c] = { o: m, hi: m, lo: m, vol: 0 };
      const k = Math.floor(r() * 4);
      for (let j = 0; j < k; j++) {
        const buy = r() < 0.5; const lv = buy ? b.asks[0] : b.bids[0];
        const p = lv ? lv[0] : m; const q = (50 + r() * 4000) / m;
        B.pushTrade(c, p, q, !buy, t);
        const o = open[c]; o.hi = Math.max(o.hi, p); o.lo = Math.min(o.lo, p); o.vol += q;
      }
      const o = open[c];
      b.d24 = { pct: (m / o.o - 1) * 100, chg: m - o.o, hi: o.hi, lo: o.lo, vol: o.vol, qv: o.vol * m, last: m };
      b.fund = { r: 0.0001, T: Math.ceil(t / (8 * 3600e3)) * 8 * 3600e3 };
    }
  }
  return Object.assign(B, {
    label: v.label, coins,
    start() { step(); timer = setInterval(step, 250); },
    stop() { clearInterval(timer); },
    mark: (c) => (B.st[c] ? B.st[c].mark : 0),
    levels: (c, side) => F.levels(c, side, 20),
    age: () => (t ? now() - t : Infinity),
    ages() { const o = {}; for (const c of coins) o[c] = t ? now() - t : 99999; return o; },
    info: () => ({ venue: v.label, sim: true })
  });
}

// ---- 녹화 재생: --record 로 남긴 Aster 원본 메시지를 같은 간격으로 다시 흘린다(모의 경기를 몇 번이고 똑같이)
function replayFeed(v, opt) {
  const lines = fs.readFileSync(opt.replay, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x));
  if (!lines.length) throw new Error('녹화 파일이 비어 있어요: ' + opt.replay);
  const inner = v.type === 'hyperliquid' ? hyperliquidFeed(v, { log: opt.log }) : binanceFeed(v, { log: opt.log });
  let i = 0; let timer = null; let t0 = 0; const r0 = lines[0].ts;
  return Object.assign(inner, {
    start() {
      t0 = now();
      timer = setInterval(() => {
        const until = r0 + (now() - t0) * (opt.speed || 1);
        while (i < lines.length && lines[i].ts <= until) inner.handle(lines[i++].m);
        if (i >= lines.length && opt.loop) { i = 0; t0 = now(); }
      }, 100);
    },
    stop() { clearInterval(timer); },
    info: () => ({ venue: v.label + ' (녹화 재생)', at: i, of: lines.length })
  });
}

function makeFeed(v, opt) {
  opt = opt || {};
  if (opt.replay) return replayFeed(v, opt);
  if (v.type === 'binance') return binanceFeed(v, opt);
  if (v.type === 'hyperliquid') return hyperliquidFeed(v, opt);
  if (v.type === 'variational') return variationalFeed(v, opt);
  if (v.type === 'ccxt') return ccxtFeed(v, opt);
  if (v.type === 'sim') return simFeed(v, opt);
  throw new Error('모르는 시세 종류: ' + v.type);
}

module.exports = { makeFeed, toLevels, quoteLevels };
