/* Onchain Clash 테스트넷 체결 어댑터 · 0.5 (2026-12-05)
   Aster 선물 v3 API(테스트넷)에 좌석마다 등록한 API 지갑(agent)으로 시장가 주문을 넣는다.
   - 서명: EIP-712(AsterSignTransaction v1, 테스트넷 chainId 714). evm.js가 만든다(설치할 것 없음).
   - 요청: 파라미터를 넣은 순서대로 이어 붙인 문자열 + nonce(마이크로초) + signer 를 서명하고 &signature= 를 붙인다(문서 예시와 같은 방식).
   - 키: 운영자가 운영 화면에서 등록하면 data/venue-keys.json(권한 600)에만 남는다. 화면·기록·로그에는 주소 끝자리만 나온다.
   - 테스트넷 주소가 아니면 서명 요청을 보내지 않는다(--allow-mainnet-exec 로만 풀 수 있게 막아 둠).
   - 크기 비율(scale): 거래소 주문 수량 = 경기 수량 × scale. 테스트넷 잔고가 경기 자본보다 작을 때 줄여서 넣고, 경기 기록은 경기 단위로 남긴다.
   경기 규칙(레버리지·청산·아이템)은 엔진이 정하고, 거래소에서는 체결가와 수량만 받아 온다. */
'use strict';
const fs = require('fs');
const path = require('path');
const V = require('./evm.js');
const { kfetch } = require('./net.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (x) => (typeof x === 'number' ? x : parseFloat(x));
// 파이썬 urllib.parse.urlencode 와 같은 인코딩(공백은 +, 그 밖의 예약 문자는 %XX)
const qp = (s) => encodeURIComponent(String(s)).replace(/%20/g, '+').replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const paramString = (o) => Object.entries(o).map(([k, v]) => qp(k) + '=' + qp(v)).join('&');
const mask = (a) => (a ? String(a).slice(0, 6) + '…' + String(a).slice(-4) : '');
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
const decOf = (step) => { const s = String(step); const i = s.indexOf('.'); return i < 0 ? 0 : s.replace(/0+$/, '').length - i - 1; };
function roundStep(q, step) { const st = num(step) || 0; if (!(st > 0)) return q; return Math.floor(q / st + 1e-9) * st; }

// 거래소 오류를 운영자·선수가 읽을 말로
const CODES = {
  '-2019': '테스트넷 계정 증거금이 모자라요. 운영팀에 테스트넷 자금 충전이나 크기 비율 조정을 요청해 주세요',
  '-2018': '테스트넷 계정 잔고가 모자라요',
  '-1121': '테스트넷에 없는 종목이에요',
  '-4164': '주문 금액이 거래소 최소 금액보다 작아요',
  '-4003': '주문 수량이 거래소 최소 수량보다 작아요',
  '-1111': '수량 자릿수가 거래소 규칙과 맞지 않아요',
  '-1022': '서명이 맞지 않아요. API 지갑 개인키를 확인해 주세요',
  '-2015': 'API 지갑이 등록되지 않았거나 권한이 없어요',
  '-2014': 'API 지갑 형식이 맞지 않아요',
  '-1021': '서버 시각이 거래소와 60초 넘게 어긋나요',
  '-4061': '거래소 계정이 양방향 포지션 모드예요. 운영 화면에서 계정 준비를 눌러 주세요',
  '-2022': '줄이기 전용 주문이 거절됐어요(거래소 포지션이 이미 없어요)',
  '-4046': '이미 교차 증거금이에요',
  '-4059': '이미 한 방향 포지션 모드예요',
  '-4227': '거래소가 제때 처리하지 못했어요'
};
class VenueError extends Error {
  constructor(msg, o) { super(msg); Object.assign(this, { code: null, http: 0, uncertain: false }, o || {}); }
}

function makeExec(cfg, opt) {
  opt = opt || {};
  const log = opt.log || (() => {});
  const rest = String(cfg.rest || '').replace(/\/+$/, '');
  const chainId = +cfg.chainId || 714;
  const symbols = cfg.symbols || {};
  const coins = Object.keys(symbols);
  const scale = +cfg.scale > 0 ? +cfg.scale : 1;
  const levCap = Math.max(1, Math.min(125, Math.floor(+cfg.levCap || 20)));
  const testnet = /testnet|127\.0\.0\.1|localhost/i.test(rest);
  const keyFile = path.join(opt.dataDir || '.', 'venue-keys.json');
  const fetchFn = opt.fetch || kfetch; // 연결을 다시 쓰는 요청(주문마다 새 TLS 손잡기 없음)
  let keys = {};
  try { keys = JSON.parse(fs.readFileSync(keyFile, 'utf8')); } catch (e) { keys = {}; }
  const seat = {}; // 좌석별 상태: { bal, avail, pos: {coin: 부호 있는 거래소 수량}, err, at, ready }
  let filters = null; let filtersAt = 0; let filtersBusy = null; let offset = 0; let lastNonce = 0; let warmAt = 0;
  const locks = {};
  const stats = { sent: 0, fail: 0, lastErr: null };

  function saveKeys() {
    fs.writeFileSync(keyFile, JSON.stringify(keys, null, 2), { mode: 0o600 });
    try { fs.chmodSync(keyFile, 0o600); } catch (e) {}
  }
  const S = (k) => seat[k] || (seat[k] = { bal: null, avail: null, pos: {}, err: null, at: 0, ready: false });

  // 같은 좌석의 거래소 작업은 한 번에 하나씩(주문과 맞추기가 엇갈리지 않게)
  function lock(k, fn) {
    const prev = locks[k] || Promise.resolve();
    let release;
    const mine = new Promise((r) => { release = r; });
    locks[k] = prev.then(() => mine);
    return prev.then(async () => { try { return await fn(); } finally { release(); } });
  }
  const busy = {};
  // 이미 작업 중이면 건너뛴다(맞추기 반복용)
  function tryLock(k, fn) {
    if (busy[k]) return null;
    busy[k] = true;
    return lock(k, fn).finally(() => { busy[k] = false; });
  }

  function nonce() {
    const n = Math.max(Math.floor((Date.now() + offset) * 1000), lastNonce + 1);
    lastNonce = n;
    return n;
  }

  async function raw(method, p, url) {
    let r; let txt = '';
    try {
      r = await fetchFn(url, { method, headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'OnchainClash/0.5' }, signal: AbortSignal.timeout(opt.timeoutMs || 8000) });
      txt = await r.text();
    } catch (e) {
      throw new VenueError('테스트넷 거래소에 닿지 않아요 (' + (e.name === 'TimeoutError' ? '응답 시간 초과' : e.message) + ')', { uncertain: method !== 'GET', net: true });
    }
    let j = null;
    try { j = txt ? JSON.parse(txt) : null; } catch (e) { j = null; }
    if (r.status === 429 || r.status === 418) throw new VenueError('거래소 요청 한도에 걸렸어요. 잠시 뒤 다시 해 주세요', { http: r.status });
    if (r.status === 503 || r.status === 504) throw new VenueError('거래소가 결과를 알려 주지 않았어요(처리됐을 수도 있어요)', { http: r.status, uncertain: method !== 'GET' });
    if (!r.ok || (j && typeof j.code === 'number' && j.code < 0)) {
      const code = j && j.code != null ? String(j.code) : null;
      throw new VenueError((code && CODES[code]) || ('거래소가 거절했어요' + (j && j.msg ? ': ' + String(j.msg).slice(0, 120) : ' (HTTP ' + r.status + ')')), { code, http: r.status, venueMsg: j && j.msg });
    }
    return j;
  }

  async function pub(p, q) { return raw('GET', p, rest + p + (q ? '?' + paramString(q) : '')); }

  async function signed(k, method, p, params) {
    if (!testnet && !opt.allowMainnet) throw new VenueError('테스트넷 주소가 아니라서 주문을 막았어요(' + rest + ')');
    const c = keys[k];
    if (!c || !c.key || !c.signer) throw new VenueError(Number(k.slice(1)) + '번 좌석에 테스트넷 API 지갑이 등록되지 않았어요', { code: 'nokey' });
    const o = Object.assign({}, params, { nonce: String(nonce()), signer: c.signer });
    const msg = paramString(o);
    const sig = V.asterSign(msg, c.key, chainId);
    stats.sent++;
    try { return await raw(method, p, rest + p + '?' + msg + '&signature=' + sig); }
    catch (e) { if (e.code !== '-4046' && e.code !== '-4059') { stats.fail++; stats.lastErr = e.message; } throw e; }
  }

  async function syncTime() {
    try {
      const t0 = Date.now(); const j = await pub('/fapi/v3/time'); const t1 = Date.now();
      if (j && j.serverTime) { const d = j.serverTime - (t0 + t1) / 2; offset = Math.abs(d) > 1500 ? d : 0; }
    } catch (e) {}
    return offset;
  }

  // 종목 규칙: 10분이 지났으면 주문을 기다리게 하지 않고 뒤에서 새로 받는다
  async function loadFilters(force) {
    if (filters && !force) { if (Date.now() - filtersAt >= 10 * 60e3 && !filtersBusy) filtersBusy = fetchFilters().catch(() => {}).finally(() => { filtersBusy = null; }); return filters; }
    return fetchFilters();
  }
  // 연결 데우기: 경기 중에는 15초마다 시계 맞추기 요청으로 연결을 살려 둔다(첫 주문이 늦지 않게)
  async function warm() {
    if (Date.now() - warmAt < 15000) return; warmAt = Date.now();
    try { await syncTime(); } catch (e) {}
    if (!filters) loadFilters().catch(() => {});
  }
  async function fetchFilters() {
    const j = await pub('/fapi/v3/exchangeInfo');
    const out = {};
    for (const x of (j && j.symbols) || []) {
      const coin = coins.find((c) => symbols[c] === x.symbol);
      if (!coin) continue;
      const F = {}; for (const f of x.filters || []) F[f.filterType] = f;
      const lot = F.MARKET_LOT_SIZE && num(F.MARKET_LOT_SIZE.stepSize) > 0 ? F.MARKET_LOT_SIZE : F.LOT_SIZE || {};
      out[coin] = { symbol: x.symbol, status: x.status, step: lot.stepSize || '0.001', minQty: num(lot.minQty) || 0, maxQty: num(lot.maxQty) || Infinity, tick: (F.PRICE_FILTER || {}).tickSize || '0.01', minNotional: num((F.MIN_NOTIONAL || {}).notional) || 0 };
    }
    filters = out; filtersAt = Date.now();
    return filters;
  }

  // 거래소 포지션·잔고 새로 읽기
  async function refresh(k) {
    const st = S(k);
    const [pr, bal] = await Promise.all([signed(k, 'GET', '/fapi/v3/positionRisk', {}), signed(k, 'GET', '/fapi/v3/balance', {})]);
    const pos = {};
    for (const x of Array.isArray(pr) ? pr : []) {
      const coin = coins.find((c) => symbols[c] === x.symbol);
      if (coin) pos[coin] = (pos[coin] || 0) + num(x.positionAmt || 0);
    }
    st.pos = pos;
    const u = (Array.isArray(bal) ? bal : []).find((x) => x.asset === 'USDT') || {};
    st.bal = num(u.balance); st.avail = num(u.availableBalance); st.at = Date.now(); st.err = null;
    return st;
  }

  // 계정 준비: 한 방향 포지션 모드, 종목마다 교차 증거금과 레버리지
  async function prepare(k) {
    return lock(k, async () => {
      const st = S(k);
      try {
        await syncTime();
        await loadFilters();
        try {
          const m = await signed(k, 'GET', '/fapi/v3/positionSide/dual', {});
          if (m && (m.dualSidePosition === true || m.dualSidePosition === 'true')) await signed(k, 'POST', '/fapi/v3/positionSide/dual', { dualSidePosition: 'false' });
        } catch (e) { if (e.code !== '-4059') throw e; }
        for (const c of coins) {
          if (!filters[c]) continue;
          try { await signed(k, 'POST', '/fapi/v3/marginType', { symbol: symbols[c], marginType: 'CROSSED' }); } catch (e) { if (e.code !== '-4046') throw e; }
          await signed(k, 'POST', '/fapi/v3/leverage', { symbol: symbols[c], leverage: String(levCap) });
        }
        await refresh(k);
        st.ready = true; st.err = null;
        log(`[테스트넷] ${k.slice(1)}번 좌석 준비 끝 · 잔고 ${Math.round(st.bal || 0)} USDT`);
      } catch (e) { st.ready = false; st.err = e.message; throw e; }
      return st;
    });
  }

  // 시장가: side 'long'이면 사기(BUY), 'short'면 팔기(SELL). qty는 경기 수량. 돌려주는 qty도 경기 수량.
  async function market(k, coin, side, qty, reduceOnly) {
    const F = (await loadFilters())[coin];
    if (!F) throw new VenueError(coin + '은(는) 테스트넷 종목 목록에 없어요', { code: 'symbol' });
    const q = roundStep(qty * scale, F.step);
    if (!(q > 0) || q < F.minQty) throw new VenueError('주문 수량이 거래소 최소 수량(' + F.minQty + ')보다 작아요', { code: 'minqty' });
    const params = { symbol: F.symbol, side: side === 'long' ? 'BUY' : 'SELL', type: 'MARKET', quantity: q.toFixed(decOf(F.step)), newOrderRespType: 'RESULT' };
    if (reduceOnly) params.reduceOnly = 'true';
    const j = await signed(k, 'POST', '/fapi/v3/order', params);
    let px = num(j && j.avgPrice); let ex = num(j && j.executedQty); const id = j && j.orderId;
    // 결과에 체결 값이 없으면 주문을 다시 조회한다
    for (let i = 0; i < 6 && !(px > 0 && ex > 0) && id != null; i++) {
      await sleep(150 * (i + 1));
      try {
        const o = await signed(k, 'GET', '/fapi/v3/order', { symbol: F.symbol, orderId: String(id) });
        px = num(o.avgPrice); ex = num(o.executedQty);
        if (o.status === 'FILLED' || ((o.status === 'CANCELED' || o.status === 'EXPIRED' || o.status === 'REJECTED') && !(ex > 0))) break;
      } catch (e) {}
    }
    if (!(px > 0 && ex > 0)) throw new VenueError('거래소가 체결하지 않았어요(호가가 비었을 수 있어요)', { code: 'nofill', uncertain: true });
    const st = S(k); const d = side === 'long' ? 1 : -1;
    st.pos[coin] = (st.pos[coin] || 0) + d * ex;
    return { px, qty: ex / scale, id: String(id), venueQty: ex };
  }

  // 경기 수량 목표(부호 있음)에 거래소 포지션을 맞춘다: 엔진이 먼저 바뀐 경우(강제청산, 라운드 정산, 취소권)
  async function align(k, coin, targetGame) {
    const F = (await loadFilters())[coin];
    if (!F) return null;
    const st = S(k);
    const cur = st.pos[coin] || 0; let want = targetGame * scale;
    // 방향이 바뀌어야 하면 먼저 0으로 닫고, 나머지는 다음 맞추기에서 연다
    if (cur !== 0 && want !== 0 && Math.sign(want) !== Math.sign(cur)) want = 0;
    const step = num(F.step) || 0;
    const diff = want - cur;
    if (Math.abs(diff) < Math.max(step, F.minQty) * 0.999) return null;
    const reduce = Math.abs(want) < Math.abs(cur);
    const side = diff > 0 ? 'long' : 'short';
    const r = await market(k, coin, side, Math.abs(diff) / scale, reduce);
    log(`[테스트넷] ${k.slice(1)}번 좌석 ${coin} 맞추기 ${side === 'long' ? '+' : '−'}${r.venueQty} → 거래소 ${(st.pos[coin] || 0).toFixed(decOf(F.step))}`);
    return r;
  }

  // 첫 주문 시험: 최소 주문 금액이 가장 작은 코인을 가장 작은 수량으로 사고 바로 판다(줄이기 전용).
  // 이미 포지션이 있는 코인은 건드리지 않는다. 돌려주는 수량·가격은 거래소 값 그대로.
  async function smoke(k, opt) {
    opt = opt || {};
    return lock(k, async () => {
      if (!keys[k] || !keys[k].key) throw new VenueError('이 좌석에는 등록한 API 지갑이 없어요', { code: 'nokey' });
      await syncTime();
      const F = await loadFilters(true);
      const st = await refresh(k);
      const cand = [];
      for (const c of coins) {
        const f = F[c];
        if (!f || f.status !== 'TRADING' || (opt.coin && opt.coin !== c)) continue;
        if (Math.abs(st.pos[c] || 0) > 0) continue;
        let px = num(opt.marks && opt.marks[c]);
        if (!(px > 0)) { try { const t = await pub('/fapi/v3/ticker/price', { symbol: f.symbol }); px = num(t && t.price); } catch (e) { /* 다음 코인 */ } }
        if (!(px > 0)) continue;
        const stepN = num(f.step) || 0;
        let q = Math.max(f.minQty, f.minNotional > 0 ? (f.minNotional * 1.1) / px : 0);
        if (stepN > 0) q = Math.ceil(q / stepN - 1e-9) * stepN;
        cand.push({ coin: c, symbol: f.symbol, px, q: +q.toFixed(decOf(f.step)), notional: q * px });
      }
      if (!cand.length) throw new VenueError(opt.coin ? opt.coin + '은(는) 지금 시험할 수 없어요(포지션이 있거나 거래가 멈췄어요)' : '시험할 코인이 없어요(모두 포지션이 있거나 거래가 멈췄어요)', { code: 'nocoin' });
      cand.sort((a, b) => a.notional - b.notional);
      const c = cand[0];
      if (st.avail != null && c.notional / levCap > st.avail) throw new VenueError(`테스트넷 잔고가 모자라요(필요 ${(c.notional / levCap).toFixed(2)} USDT, 주문 가능 ${num(st.avail).toFixed(2)} USDT)`, { code: 'bal' });
      const t0 = Date.now();
      const o = await market(k, c.coin, 'long', c.q / scale, false);
      const t1 = Date.now();
      let cl = null; let closeErr = null;
      for (let i = 0; i < 2 && !cl; i++) {
        try { cl = await market(k, c.coin, 'short', o.venueQty / scale, true); }
        catch (e) { closeErr = e; await sleep(400); try { await refresh(k); } catch (e2) { /* 다시 시도 */ } if (!(Math.abs(S(k).pos[c.coin] || 0) > 0)) break; }
      }
      const t2 = Date.now();
      try { await refresh(k); } catch (e) { /* 아래에서 남은 수량을 모르는 것으로 */ }
      const left = num(S(k).pos[c.coin] || 0);
      let fee = null;
      try {
        const tr = await signed(k, 'GET', '/fapi/v3/userTrades', { symbol: c.symbol, limit: '20' });
        const ids = new Set([String(o.id), cl ? String(cl.id) : '']);
        const mine = (Array.isArray(tr) ? tr : []).filter((x) => ids.has(String(x.orderId)));
        if (mine.length) fee = mine.reduce((a, x) => a + num(x.commission), 0);
      } catch (e) { /* 수수료는 못 읽어도 된다 */ }
      const out = { coin: c.coin, symbol: c.symbol, qty: o.venueQty, notional: o.venueQty * o.px, open: { px: o.px, id: o.id, ms: t1 - t0 }, close: cl ? { px: cl.px, id: cl.id, ms: t2 - t1 } : null, pnl: cl ? (cl.px - o.px) * o.venueQty : null, fee, flat: Math.abs(left) < 1e-12, left, bal: S(k).bal };
      if (!cl) { const e = new VenueError('샀지만 바로 팔지 못했어요: ' + (closeErr ? closeErr.message : '알 수 없음') + ' · 「테스트넷 포지션 모두 정리」를 눌러 주세요', { code: 'close' }); e.result = out; throw e; }
      log(`[테스트넷] ${k.slice(1)}번 좌석 시험 주문 ${c.symbol} ${o.venueQty} · ${o.px} → ${cl.px}`);
      return out;
    });
  }

  function setKey(k, b) {
    if (!/^p[1-8]$/.test(k)) return { ok: false, err: '좌석을 확인해 주세요' };
    let addr;
    try { addr = V.addressOf(b.key); } catch (e) { return { ok: false, err: e.message }; }
    if (b.signer && isAddr(b.signer) && b.signer.toLowerCase() !== addr) return { ok: false, err: 'API 지갑 주소와 개인키가 맞지 않아요. 개인키에서 나온 주소는 ' + mask(addr) + ' 예요' };
    if (b.user && !isAddr(b.user)) return { ok: false, err: '로그인 지갑 주소 형식이 맞지 않아요' };
    keys[k] = { user: b.user ? String(b.user) : null, signer: addr, key: '0x' + String(b.key).trim().replace(/^0x/i, ''), at: new Date().toISOString() };
    saveKeys();
    const st = S(k); st.ready = false; st.err = null; st.bal = null; st.pos = {};
    log(`[테스트넷] ${k.slice(1)}번 좌석 API 지갑 등록 · ${mask(addr)}`);
    return { ok: true, signer: mask(addr) };
  }
  function removeKey(k) { if (keys[k]) { delete keys[k]; saveKeys(); delete seat[k]; log(`[테스트넷] ${k.slice(1)}번 좌석 API 지갑 지움`); } return { ok: true }; }

  function status() {
    const out = {};
    for (let i = 1; i <= 8; i++) {
      const k = 'p' + i; const c = keys[k]; const st = seat[k];
      out[k] = { has: !!c, signer: c ? mask(c.signer) : null, user: c && c.user ? mask(c.user) : null, bal: st ? st.bal : null, avail: st ? st.avail : null, pos: st ? st.pos : {}, ready: !!(st && st.ready), err: st ? st.err : null, at: st ? st.at : 0 };
    }
    return { label: cfg.label || 'Aster 테스트넷', rest, chainId, testnet, scale, levCap, coins, filters: filters ? Object.fromEntries(Object.entries(filters).map(([c, f]) => [c, { symbol: f.symbol, status: f.status, step: f.step, minQty: f.minQty }])) : null, seats: out, sent: stats.sent, fail: stats.fail, lastErr: stats.lastErr, offset };
  }

  return { kind: 'aster', warm, label: cfg.label || 'Aster 테스트넷', coins, scale, levCap, testnet, has: (k) => !!(keys[k] && keys[k].key), lock, tryLock, prepare, refresh, market, align, smoke, setKey, removeKey, status, loadFilters, syncTime, pos: (k) => S(k).pos, pub };
}

module.exports = { makeExec, VenueError, paramString, roundStep };
