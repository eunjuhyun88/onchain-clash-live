/* Onchain Clash · Hyperliquid 테스트넷 체결 어댑터 · 0.5.8 (2026-12-05)
   exec.js(Aster)와 같은 모양이라 서버는 어느 쪽이든 같은 방식으로 쓴다.
   - 좌석마다 에이전트(API) 키 + 본 지갑 주소. 주문은 에이전트 키로 서명(L1 행동, hl.js), 조회는 본 지갑 주소로.
     키는 서버 data/venue-keys-hl.json(권한 600)에만 남고 화면·기록에는 주소 끝자리만 나온다.
   - 시장가: Hyperliquid에는 시장가가 없어서 SDK처럼 IOC 지정가(기준가 ± slippage)로 넣는다. 결과는 바로 체결 값으로 온다.
   - 응답이 끊겨 결과를 모를 때: 주문마다 붙인 cloid로 다시 물어본다(두 번 넣지 않게).
   - 테스트넷 주소가 아니면 서명 요청을 보내지 않는다.
   - 선수가 지갑을 연결하면(온라인 예선): 서버가 새 에이전트 키를 만들고, 지갑이 '에이전트 승인'에 서명, 서버가 거래소에 전달한다.
     개인키는 화면으로 나가지 않는다. 에이전트 키는 매번 새로 만든다(예전 키를 다시 쓰지 않음). */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const V = require('./evm.js');
const H = require('./hl.js');
const { kfetch } = require('./net.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (x) => (typeof x === 'number' ? x : parseFloat(x));
const mask = (a) => (a ? String(a).slice(0, 6) + '…' + String(a).slice(-4) : '');
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
class VenueError extends Error { constructor(msg, o) { super(msg); Object.assign(this, { code: null, http: 0, uncertain: false }, o || {}); } }
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
function newKey() { for (;;) { const b = crypto.randomBytes(32); const d = BigInt('0x' + b.toString('hex')); if (d > 0n && d < N) return '0x' + b.toString('hex'); } }
// 거래소 오류를 읽을 말로
function why(msg) {
  const m = String(msg || '');
  if (/Insufficient margin|insufficient/i.test(m)) return '테스트넷 계정 증거금이 모자라요. 테스트넷 자금 충전이나 크기 비율 조정을 요청해 주세요';
  if (/minimum value of \$10|Order must have minimum value/i.test(m)) return '주문 금액이 거래소 최소 금액($10)보다 작아요';
  if (/User or API Wallet .* does not exist|does not exist/i.test(m)) return '에이전트(API) 지갑이 승인되지 않았거나 본 지갑 주소가 맞지 않아요';
  if (/could not immediately match|No liquidity/i.test(m)) return '거래소 호가가 비어서 체결되지 않았어요';
  if (/Reduce only order would increase position/i.test(m)) return '줄이기 전용 주문이 거절됐어요(거래소 포지션이 이미 없어요)';
  if (/Invalid nonce|nonce/i.test(m)) return '서버 시각이 맞지 않아요(nonce)';
  return '거래소가 거절했어요: ' + m.slice(0, 140);
}

function makeHlExec(cfg, opt) {
  opt = opt || {};
  const log = opt.log || (() => {});
  const rest = String(cfg.rest || '').replace(/\/+$/, '');
  const symbols = cfg.symbols || {};
  const coins = Object.keys(symbols);
  const scale = +cfg.scale > 0 ? +cfg.scale : 1;
  const levCap = Math.max(1, Math.min(50, Math.floor(+cfg.levCap || 20)));
  const slip = Math.min(0.2, Math.max(0.005, +cfg.slippage || 0.05));
  const mainnet = !/testnet|127\.0\.0\.1|localhost/i.test(rest);
  const testnet = !mainnet;
  const keyFile = path.join(opt.dataDir || '.', 'venue-keys-hl.json');
  const fetchFn = opt.fetch || kfetch;
  let keys = {};
  try { keys = JSON.parse(fs.readFileSync(keyFile, 'utf8')); } catch (e) { keys = {}; }
  const seat = {};
  let filters = null; let filtersAt = 0; let filtersBusy = null; let mids = {}; let midsAt = 0; let warmAt = 0;
  const lastNonce = {};
  const locks = {}; const busy = {};
  const stats = { sent: 0, fail: 0, lastErr: null };
  const pendAgents = new Map(); // 지갑 연결 중: 좌석 → { master, key, addr, nonce, chainId, at }

  const saveKeys = () => { fs.writeFileSync(keyFile, JSON.stringify(keys, null, 2), { mode: 0o600 }); try { fs.chmodSync(keyFile, 0o600); } catch (e) {} };
  const S = (k) => seat[k] || (seat[k] = { bal: null, avail: null, pos: {}, err: null, at: 0, ready: false });
  function lock(k, fn) {
    const prev = locks[k] || Promise.resolve(); let release; const mine = new Promise((r) => { release = r; });
    locks[k] = prev.then(() => mine);
    return prev.then(async () => { try { return await fn(); } finally { release(); } });
  }
  function tryLock(k, fn) { if (busy[k]) return null; busy[k] = true; return lock(k, fn).finally(() => { busy[k] = false; }); }

  async function post(p, body, write) {
    if (write && mainnet && !opt.allowMainnet) throw new VenueError('테스트넷 주소가 아니라서 주문을 막았어요(' + rest + ')');
    let r; let txt = '';
    try {
      r = await fetchFn(rest + p, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'OnchainClash/0.5.8' }, body: JSON.stringify(body), signal: AbortSignal.timeout(opt.timeoutMs || 8000) });
      txt = await r.text();
    } catch (e) { throw new VenueError('테스트넷 거래소에 닿지 않아요 (' + (e.name === 'TimeoutError' ? '응답 시간 초과' : e.message) + ')', { uncertain: !!write, net: true }); }
    let j = null; try { j = txt ? JSON.parse(txt) : null; } catch (e) { j = null; }
    if (r.status === 429) throw new VenueError('거래소 요청 한도에 걸렸어요. 잠시 뒤 다시 해 주세요', { http: 429 });
    if (r.status >= 500) throw new VenueError('거래소가 결과를 알려 주지 않았어요(처리됐을 수도 있어요)', { http: r.status, uncertain: !!write });
    if (!r.ok || j == null) throw new VenueError('거래소가 거절했어요 (HTTP ' + r.status + (txt ? ': ' + txt.slice(0, 120) : '') + ')', { http: r.status });
    if (write && j.status && j.status !== 'ok') throw new VenueError(why(typeof j.response === 'string' ? j.response : JSON.stringify(j.response)), { venueMsg: j.response });
    return j;
  }
  const info = (body) => post('/info', body, false);
  function nonceFor(addr) { const n = Math.max(Date.now(), (lastNonce[addr] || 0) + 1); lastNonce[addr] = n; return n; }
  async function act(k, action) {
    const c = keys[k];
    if (!c || !c.key) throw new VenueError(Number(k.slice(1)) + '번 좌석에 에이전트(API) 지갑이 등록되지 않았어요', { code: 'nokey' });
    const nonce = nonceFor(c.signer);
    const signature = H.signL1(action, c.key, nonce, mainnet, null, null);
    stats.sent++;
    try { return await post('/exchange', { action, nonce, signature, vaultAddress: null, expiresAfter: null }, true); }
    catch (e) { stats.fail++; stats.lastErr = e.message; throw e; }
  }

  // 종목 규칙: 자산 번호·수량 자릿수·최대 레버리지(meta). 10분 지나면 뒤에서 새로
  async function fetchFilters() {
    const j = await info({ type: 'meta' });
    const out = {};
    (j && j.universe || []).forEach((u, i) => { const coin = coins.find((c) => symbols[c] === u.name); if (coin) out[coin] = { asset: i, symbol: u.name, szDecimals: +u.szDecimals || 0, maxLev: +u.maxLeverage || 20, onlyIsolated: !!u.onlyIsolated, status: u.isDelisted ? 'DELISTED' : 'TRADING' }; });
    filters = out; filtersAt = Date.now();
    return filters;
  }
  async function loadFilters(force) {
    if (filters && !force) { if (Date.now() - filtersAt >= 10 * 60e3 && !filtersBusy) filtersBusy = fetchFilters().catch(() => {}).finally(() => { filtersBusy = null; }); return filters; }
    return fetchFilters();
  }
  async function loadMids() { const j = await info({ type: 'allMids' }); if (j && typeof j === 'object') { mids = j; midsAt = Date.now(); } return mids; }
  async function syncTime() { return 0; } // Hyperliquid nonce는 ms 시각(서버 시계가 맞으면 된다)
  // 연결 데우기: 경기 중 15초마다 가벼운 조회로 연결을 살려 두고 기준가를 받아 둔다
  async function warm() { if (Date.now() - warmAt < 15000) return; warmAt = Date.now(); try { await loadMids(); } catch (e) {} if (!filters) loadFilters().catch(() => {}); }

  async function refresh(k) {
    const st = S(k); const c = keys[k];
    if (!c || !c.user) throw new VenueError('본 지갑 주소가 없어요', { code: 'nokey' });
    const j = await info({ type: 'clearinghouseState', user: c.user });
    const pos = {};
    for (const ap of (j && j.assetPositions) || []) { const p = ap.position || ap; const coin = coins.find((x) => symbols[x] === p.coin); if (coin) pos[coin] = num(p.szi) || 0; }
    st.pos = pos; st.bal = num(j && j.marginSummary && j.marginSummary.accountValue); st.avail = num(j && j.withdrawable); st.at = Date.now(); st.err = null;
    return st;
  }
  async function prepare(k) {
    return lock(k, async () => {
      const st = S(k);
      try {
        const F = await loadFilters(true);
        for (const c of coins) { const f = F[c]; if (!f) continue; await act(k, { type: 'updateLeverage', asset: f.asset, isCross: !f.onlyIsolated, leverage: Math.min(levCap, f.maxLev) }); }
        await refresh(k);
        st.ready = true; st.err = null;
        log(`[테스트넷] ${k.slice(1)}번 좌석 준비 끝 · 계정 가치 ${Math.round(st.bal || 0)} USDC`);
      } catch (e) { st.ready = false; st.err = e.message; throw e; }
      return st;
    });
  }

  // 시장가(IOC): side 'long'이면 사기. qty는 경기 수량, 돌려주는 qty도 경기 수량. ref는 서버가 아는 기준가(없으면 거래소 중간가)
  async function market(k, coin, side, qty, reduceOnly, ref) {
    const F = (await loadFilters())[coin];
    if (!F) throw new VenueError(coin + '은(는) 테스트넷 종목 목록에 없어요', { code: 'symbol' });
    const q = H.szFloor(qty * scale, F.szDecimals);
    if (!(q > 0)) throw new VenueError('주문 수량이 거래소 최소 단위보다 작아요', { code: 'minqty' });
    let px0 = num(ref);
    if (!(px0 > 0)) { if (Date.now() - midsAt > 2000) { try { await loadMids(); } catch (e) {} } px0 = num(mids[F.symbol]); }
    if (!(px0 > 0)) throw new VenueError('기준가를 몰라 주문하지 못했어요', { code: 'book' });
    if (!reduceOnly && q * px0 < 10) throw new VenueError('주문 금액이 거래소 최소 금액($10)보다 작아요', { code: 'minqty' });
    const isBuy = side === 'long';
    const px = H.pxRound(px0 * (isBuy ? 1 + slip : 1 - slip), F.szDecimals);
    const cloid = '0x' + crypto.randomBytes(16).toString('hex');
    const wire = { a: F.asset, b: isBuy, p: H.floatToWire(px), s: H.floatToWire(q), r: !!reduceOnly, t: { limit: { tif: 'Ioc' } }, c: cloid };
    let j;
    try { j = await act(k, { type: 'order', orders: [wire], grouping: 'na' }); }
    catch (e) {
      if (!e.uncertain) throw e;
      // 결과를 모르면 cloid로 다시 물어본다: 체결됐으면 내 체결 내역에서 평균가를, 거래소가 모르는 주문이면 들어가지 않은 것
      j = null; let unknown = 0;
      for (let i = 0; i < 3 && !j; i++) {
        await sleep(300 * (i + 1));
        let o = null; try { o = await info({ type: 'orderStatus', user: keys[k].user, oid: cloid }); } catch (e2) { continue; }
        if (o && o.status === 'unknownOid') { unknown++; continue; }
        const od = o && o.order; if (!od || !od.order) continue;
        const done = num(od.order.origSz) - num(od.order.sz);
        if (done > 0) {
          let avg = num(od.order.limitPx);
          try { const fl = await info({ type: 'userFills', user: keys[k].user }); const mine = (Array.isArray(fl) ? fl : []).filter((x) => String(x.oid) === String(od.order.oid)); const sz = mine.reduce((a, x) => a + num(x.sz), 0); if (sz > 0) avg = mine.reduce((a, x) => a + num(x.px) * num(x.sz), 0) / sz; } catch (e3) {}
          j = { status: 'ok', response: { data: { statuses: [{ filled: { totalSz: String(done), avgPx: String(avg), oid: od.order.oid } }] } } };
        } else if (od.status && od.status !== 'open') throw new VenueError('거래소가 체결하지 않았어요(' + od.status + ')', { code: 'nofill' });
      }
      if (!j && unknown >= 3) throw new VenueError('주문이 거래소에 닿지 않았어요. 다시 눌러 주세요', { code: 'nofill' });
      if (!j) throw e;
    }
    const st0 = j && j.response && j.response.data && j.response.data.statuses && j.response.data.statuses[0];
    if (!st0) throw new VenueError('거래소 답을 읽지 못했어요', { uncertain: true });
    if (st0.error) throw new VenueError(why(st0.error), { venueMsg: st0.error });
    const f = st0.filled;
    if (!f || !(num(f.totalSz) > 0)) throw new VenueError('거래소가 체결하지 않았어요(호가가 비었을 수 있어요)', { code: 'nofill' });
    const ex = num(f.totalSz); const avg = num(f.avgPx);
    const st = S(k); st.pos[coin] = (st.pos[coin] || 0) + (isBuy ? 1 : -1) * ex;
    return { px: avg, qty: ex / scale, id: String(f.oid), venueQty: ex, cloid };
  }

  async function align(k, coin, targetGame) {
    const F = (await loadFilters())[coin]; if (!F) return null;
    const st = S(k);
    const cur = st.pos[coin] || 0; let want = targetGame * scale;
    if (cur !== 0 && want !== 0 && Math.sign(want) !== Math.sign(cur)) want = 0;
    const step = Math.pow(10, -F.szDecimals); const diff = want - cur;
    if (Math.abs(diff) < step * 0.999) return null;
    const reduce = Math.abs(want) < Math.abs(cur);
    const r = await market(k, coin, diff > 0 ? 'long' : 'short', Math.abs(diff) / scale, reduce);
    log(`[테스트넷] ${k.slice(1)}번 좌석 ${coin} 맞추기 ${diff > 0 ? '+' : '−'}${r.venueQty} → 거래소 ${(st.pos[coin] || 0).toFixed(F.szDecimals)}`);
    return r;
  }

  // 첫 주문 시험: 가장 싸게 $10 넘는 코인을 사고 바로 판다(줄이기 전용)
  async function smoke(k, o) {
    o = o || {};
    return lock(k, async () => {
      if (!keys[k] || !keys[k].key) throw new VenueError('이 좌석에는 등록한 에이전트(API) 지갑이 없어요', { code: 'nokey' });
      const F = await loadFilters(true); await loadMids(); const st = await refresh(k);
      const cand = [];
      for (const c of coins) {
        const f = F[c]; if (!f || f.status !== 'TRADING' || (o.coin && o.coin !== c) || Math.abs(st.pos[c] || 0) > 0) continue;
        const px = num((o.marks && o.marks[c]) || mids[f.symbol]); if (!(px > 0)) continue;
        const m = Math.pow(10, f.szDecimals); const q = Math.ceil((11 / px) * m) / m;
        cand.push({ coin: c, symbol: f.symbol, px, q, notional: q * px });
      }
      if (!cand.length) throw new VenueError('시험할 코인이 없어요(모두 포지션이 있거나 기준가가 없어요)');
      cand.sort((a, b) => a.notional - b.notional);
      const c = cand[0];
      if (st.avail != null && c.notional / levCap > st.avail) throw new VenueError(`테스트넷 잔고가 모자라요(필요 ${(c.notional / levCap).toFixed(2)} USDC, 주문 가능 ${num(st.avail).toFixed(2)} USDC)`);
      const t0 = Date.now(); const op = await market(k, c.coin, 'long', c.q / scale, false, c.px); const t1 = Date.now();
      let cl = null; let closeErr = null;
      for (let i = 0; i < 2 && !cl; i++) { try { cl = await market(k, c.coin, 'short', op.venueQty / scale, true, c.px); } catch (e) { closeErr = e; await sleep(400); try { await refresh(k); } catch (e2) {} if (!(Math.abs(S(k).pos[c.coin] || 0) > 0)) break; } }
      const t2 = Date.now();
      try { await refresh(k); } catch (e) {}
      const left = num(S(k).pos[c.coin] || 0);
      const out = { coin: c.coin, symbol: c.symbol, qty: op.venueQty, notional: op.venueQty * op.px, open: { px: op.px, id: op.id, ms: t1 - t0 }, close: cl ? { px: cl.px, id: cl.id, ms: t2 - t1 } : null, pnl: cl ? (cl.px - op.px) * op.venueQty : null, fee: null, flat: Math.abs(left) < 1e-12, left, bal: S(k).bal };
      if (!cl) { const e = new VenueError('샀지만 바로 팔지 못했어요: ' + (closeErr ? closeErr.message : '알 수 없음') + ' · 「테스트넷 포지션 모두 정리」를 눌러 주세요', { code: 'close' }); e.result = out; throw e; }
      log(`[테스트넷] ${k.slice(1)}번 좌석 시험 주문 ${c.symbol} ${op.venueQty} · ${op.px} → ${cl.px} (${t1 - t0}ms / ${t2 - t1}ms)`);
      return out;
    });
  }

  // 운영자가 등록: 에이전트 개인키 + 본 지갑 주소(user)
  function setKey(k, b) {
    if (!/^p[1-8]$/.test(k)) return { ok: false, err: '좌석을 확인해 주세요' };
    let addr; try { addr = V.addressOf(b.key); } catch (e) { return { ok: false, err: e.message }; }
    if (b.signer && isAddr(b.signer) && b.signer.toLowerCase() !== addr) return { ok: false, err: '에이전트 지갑 주소와 개인키가 맞지 않아요. 개인키에서 나온 주소는 ' + mask(addr) + ' 예요' };
    if (!b.user || !isAddr(b.user)) return { ok: false, err: 'Hyperliquid는 본 지갑(로그인 지갑) 주소가 꼭 필요해요(포지션·잔고 조회용)' };
    keys[k] = { user: String(b.user).toLowerCase(), signer: addr, key: '0x' + String(b.key).trim().replace(/^0x/i, ''), at: new Date().toISOString(), via: b.via || 'admin' };
    saveKeys();
    const st = S(k); st.ready = false; st.err = null; st.bal = null; st.pos = {};
    log(`[테스트넷] ${k.slice(1)}번 좌석 에이전트 지갑 등록 · ${mask(addr)} → 본 지갑 ${mask(b.user)}${b.via === 'wallet' ? ' (선수가 지갑으로 승인)' : ''}`);
    return { ok: true, signer: mask(addr) };
  }
  // ---------- 테스트 USDC 나눠 주기: 운영자 지갑(본 지갑 개인키) → 좌석 본 지갑으로 usdSend ----------
  // 테스트넷 drip은 메인넷 입금 기록이 있는 주소만 받을 수 있어서, 운영자 지갑 하나만 받아 두고 좌석에 보낸다
  const SEND_FIELDS = [{ name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'time', type: 'uint64' }];
  const fund = { bal: null, at: 0, err: null };
  function setFunder(key) {
    let addr; try { addr = V.addressOf(key); } catch (e) { return { ok: false, err: e.message }; }
    keys._fund = { key: '0x' + String(key).trim().replace(/^0x/i, ''), addr, at: new Date().toISOString() };
    saveKeys(); fund.bal = null; fund.err = null;
    log(`[테스트넷] 운영자 지갑 등록 · ${mask(addr)}`);
    return { ok: true, addr: mask(addr) };
  }
  function removeFunder() { if (keys._fund) { delete keys._fund; saveKeys(); log('[테스트넷] 운영자 지갑 지움'); } return { ok: true }; }
  async function funderRefresh() {
    const f = keys._fund; if (!f) return null;
    try { const j = await info({ type: 'clearinghouseState', user: f.addr }); fund.bal = num(j && j.withdrawable); fund.err = null; }
    catch (e) { fund.err = e.message; }
    fund.at = Date.now(); return fund.bal;
  }
  async function fundSeat(k, amount) {
    const f = keys._fund; const c = keys[k];
    if (!f) throw new VenueError('운영자 지갑을 먼저 등록해 주세요');
    if (!c || !c.user) throw new VenueError(Number(k.slice(1)) + '번 좌석에 본 지갑 주소가 없어요');
    const amt = +amount;
    if (!(amt > 0 && amt <= 100000)) throw new VenueError('보낼 금액을 확인해 주세요(0보다 크고 100,000 이하)');
    const time = nonceFor(f.addr);
    const action = { type: 'usdSend', signatureChainId: '0x66eee', hyperliquidChain: mainnet ? 'Mainnet' : 'Testnet', destination: c.user, amount: String(amt), time };
    const signature = H.signUser('HyperliquidTransaction:UsdSend', SEND_FIELDS, action, f.key);
    stats.sent++;
    try { await post('/exchange', { action, nonce: time, signature }, true); }
    catch (e) { stats.fail++; stats.lastErr = e.message; throw e; }
    log(`[테스트넷] ${k.slice(1)}번 좌석에 ${amt} USDC 보냄 · ${mask(f.addr)} → ${mask(c.user)}`);
    await Promise.all([funderRefresh(), refresh(k).catch(() => {})]);
    return { ok: true, amount: amt };
  }
  function removeKey(k) { if (keys[k]) { delete keys[k]; saveKeys(); delete seat[k]; log(`[테스트넷] ${k.slice(1)}번 좌석 에이전트 지갑 지움`); } return { ok: true }; }

  // ---------- 선수 지갑 연결(온라인 예선) ----------
  // 1) 서버가 새 에이전트 키를 만들고 지갑이 서명할 '에이전트 승인' 데이터를 돌려준다(개인키는 서버에만)
  function agentStart(k, master, chainIdHex) {
    if (!/^p[1-8]$/.test(k)) return { ok: false, reason: 'seat' };
    if (!isAddr(master)) return { ok: false, reason: 'addr' };
    const cid = /^0x[0-9a-f]{1,8}$/i.test(String(chainIdHex || '')) ? '0x' + parseInt(chainIdHex, 16).toString(16) : '0x66eee';
    const key = newKey(); const addr = V.addressOf(key); const nonce = Date.now();
    const action = { type: 'approveAgent', agentAddress: addr, agentName: 'onchain-clash', nonce, signatureChainId: cid, hyperliquidChain: mainnet ? 'Mainnet' : 'Testnet' };
    pendAgents.set(k, { master: master.toLowerCase(), key, addr, action, at: Date.now() });
    return { ok: true, typed: H.userTyped('HyperliquidTransaction:ApproveAgent', H.APPROVE_FIELDS, action), agent: mask(addr) };
  }
  // 2) 지갑 서명을 받아 본 지갑이 맞는지 확인하고 거래소에 전달 → 성공하면 좌석에 등록
  async function agentFinish(k, sigHex) {
    const p = pendAgents.get(k);
    if (!p || Date.now() - p.at > 5 * 60e3) return { ok: false, reason: 'expired', msg: '지갑 연결 시간이 지났어요. 다시 눌러 주세요' };
    if (mainnet && !opt.allowMainnet) return { ok: false, reason: 'mainnet', msg: '테스트넷에서만 지갑을 연결할 수 있어요' };
    const h = String(sigHex || '').replace(/^0x/i, '');
    if (!/^[0-9a-f]{130}$/i.test(h)) return { ok: false, reason: 'sig', msg: '서명 형식이 맞지 않아요' };
    const sig = { r: '0x' + BigInt('0x' + h.slice(0, 64)).toString(16), s: '0x' + BigInt('0x' + h.slice(64, 128)).toString(16), v: parseInt(h.slice(128), 16) < 27 ? parseInt(h.slice(128), 16) + 27 : parseInt(h.slice(128), 16) };
    let who; try { who = V.recover(H.userHash(H.userTyped('HyperliquidTransaction:ApproveAgent', H.APPROVE_FIELDS, p.action)), { r: BigInt(sig.r), s: BigInt(sig.s), v: sig.v }); } catch (e) { return { ok: false, reason: 'sig', msg: '서명을 확인하지 못했어요' }; }
    if (who !== p.master) return { ok: false, reason: 'sig', msg: '서명한 지갑이 연결한 지갑과 달라요' };
    try { await post('/exchange', { action: p.action, nonce: p.action.nonce, signature: sig, vaultAddress: null, expiresAfter: null }, true); }
    catch (e) { return { ok: false, reason: 'venue', msg: e.message }; }
    pendAgents.delete(k);
    const r = setKey(k, { key: p.key, user: p.master, via: 'wallet' });
    return r.ok ? { ok: true, agent: mask(p.addr), master: mask(p.master) } : { ok: false, reason: 'key', msg: r.err };
  }

  function status() {
    const out = {};
    for (let i = 1; i <= 8; i++) { const k = 'p' + i; const c = keys[k]; const st = seat[k]; out[k] = { has: !!c, signer: c ? mask(c.signer) : null, user: c && c.user ? mask(c.user) : null, via: c ? c.via || 'admin' : null, bal: st ? st.bal : null, avail: st ? st.avail : null, pos: st ? st.pos : {}, ready: !!(st && st.ready), err: st ? st.err : null, at: st ? st.at : 0 }; }
    if (keys._fund && Date.now() - fund.at > 15000) { fund.at = Date.now(); funderRefresh().catch(() => {}); }
    const funder = keys._fund ? { addr: mask(keys._fund.addr), bal: fund.bal, err: fund.err } : null;
    return { kind: 'hyperliquid', funder, label: cfg.label || 'Hyperliquid 테스트넷', rest, chainId: null, testnet, scale, levCap, coins, filters: filters ? Object.fromEntries(Object.entries(filters).map(([c, f]) => [c, { symbol: f.symbol, status: f.status, step: String(Math.pow(10, -f.szDecimals)), minQty: Math.pow(10, -f.szDecimals), minNotional: 10, maxLev: f.maxLev }])) : null, seats: out, sent: stats.sent, fail: stats.fail, lastErr: stats.lastErr };
  }

  return { kind: 'hyperliquid', warm, label: cfg.label || 'Hyperliquid 테스트넷', coins, scale, levCap, testnet, has: (k) => !!(keys[k] && keys[k].key), lock, tryLock, prepare, refresh, market, align, smoke, setKey, removeKey, status, loadFilters, syncTime, pos: (k) => S(k).pos, agentStart, agentFinish, setFunder, removeFunder, fundSeat, funderRefresh };
}

module.exports = { makeHlExec, VenueError };
