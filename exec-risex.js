/* Onchain Clash · RISEx 테스트넷 체결 어댑터 · 0.5.8 (2026-12-06)
   exec-hl.js와 같은 모양이라 서버는 같은 방식으로 쓴다(developer.rise.trade/reference/integration).
   - 좌석마다 본 계정(account) 키 + 서명 키(signer). 본 계정 키는 처음 한 번(서명 키 등록)에만 쓰고, 주문은 서명 키가 permit에 서명한다.
     본 계정 키를 비워 두면 서버가 새 테스트넷 계정을 만든다. 키는 data/venue-keys-risex.json(권한 600)에만 남고 화면·기록에는 주소 끝자리만 나온다.
   - 테스트 USDC: 테스트넷 수도꼭지(POST /v1/account/deposit)가 계정 등록까지 해 준다. 운영자 지갑이 필요 없다.
   - 시장가: order_type 0 + IOC, price_ticks는 기준가 ± slippage(넘지 않을 가격). 답에 체결 수량·평균가가 바로 온다.
   - 응답이 끊겨 결과를 모를 때: 주문마다 붙인 client_order_id로 주문 내역을 다시 본다(두 번 넣지 않게).
   - 테스트넷 주소가 아니면 서명 요청을 보내지 않는다. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const V = require('./evm.js');
const H = require('./hl.js');
const { kfetch } = require('./net.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (x) => (typeof x === 'number' ? x : parseFloat(x));
const wei = (x) => { const s = String(x == null ? '' : x); if (!/^-?\d+$/.test(s)) return num(s); const n = BigInt(s); const neg = n < 0n; const a = neg ? -n : n; const v = Number(a / 10n ** 18n) + Number(a % 10n ** 18n) / 1e18; return neg ? -v : v; };
const mask = (a) => (a ? String(a).slice(0, 6) + '…' + String(a).slice(-4) : '');
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
class VenueError extends Error { constructor(msg, o) { super(msg); Object.assign(this, { code: null, http: 0, uncertain: false }, o || {}); } }
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
function newKey() { for (;;) { const b = crypto.randomBytes(32); const d = BigInt('0x' + b.toString('hex')); if (d > 0n && d < N) return '0x' + b.toString('hex'); } }
const word = (n) => Buffer.from(BigInt(n).toString(16).padStart(64, '0'), 'hex');
const sig65 = (g) => '0x' + g.r.toString(16).padStart(64, '0') + g.s.toString(16).padStart(64, '0') + g.v.toString(16);
// permit 서명은 base64 64바이트(EIP-2098): v가 28이면 s의 맨 위 비트를 켠다
function sig64(g) { const r = Buffer.from(g.r.toString(16).padStart(64, '0'), 'hex'); const s = Buffer.from(g.s.toString(16).padStart(64, '0'), 'hex'); if (g.v === 28) s[0] |= 0x80; return Buffer.concat([r, s]).toString('base64'); }
const T = {
  RegisterSigner: [{ name: 'account', type: 'address' }, { name: 'signer', type: 'address' }, { name: 'message', type: 'string' }, { name: 'expiration', type: 'uint32' }, { name: 'nonceAnchor', type: 'uint48' }, { name: 'nonceBitmap', type: 'uint8' }],
  VerifySigner: [{ name: 'account', type: 'address' }, { name: 'nonceAnchor', type: 'uint48' }, { name: 'nonceBitmap', type: 'uint8' }],
  VerifyWitness: [{ name: 'account', type: 'address' }, { name: 'target', type: 'address' }, { name: 'hash', type: 'bytes32' }, { name: 'nonceAnchor', type: 'uint48' }, { name: 'nonceBitmap', type: 'uint8' }, { name: 'deadline', type: 'uint32' }],
};
const SEL_ORDER = V.keccak256('RISE_PERPS_PLACE_ORDER_V1');
const SEL_LEV = V.keccak256('RISE_PERPS_UPDATE_LEVERAGE_V1');
// 주문 묶음(uint88): 시장 16 · 수량 32 · 가격 24 · 플래그 8 · 버전 5(=1) · 예약 1
function packOrder(o) {
  const flags = (o.side & 1) | ((o.postOnly ? 1 : 0) << 1) | ((o.reduceOnly ? 1 : 0) << 2) | ((o.stp & 3) << 3) | ((o.orderType & 1) << 5) | ((o.tif & 3) << 6);
  return (BigInt(o.marketId) << 70n) | (BigInt(o.sizeSteps) << 38n) | (BigInt(o.priceTicks) << 14n) | (BigInt(flags) << 6n) | 2n;
}
function orderHash(o) {
  const cid = BigInt(o.clientOrderId || 0);
  return V.keccak256(Buffer.concat([SEL_ORDER, word(0x01 | (cid ? 0x04 : 0)), word(packOrder(o)), word(0), word(cid), word(0)]));
}
function why(msg) {
  const m = String(msg || '');
  if (/not registered|userId 0/i.test(m)) return '거래소가 아직 계정을 등록 중이에요. 몇 초 뒤 다시 눌러 주세요';
  if (/insufficient|margin/i.test(m)) return '테스트넷 계정 증거금이 모자라요. USDC 받기로 채우거나 크기 비율을 줄여 주세요';
  if (/SignerNotAuthorized|session key|signer/i.test(m)) return '서명 키가 등록되지 않았어요. 계정 준비를 다시 눌러 주세요';
  if (/Nonce/i.test(m)) return '서명 순번(nonce)이 어긋났어요. 다시 눌러 주세요';
  if (/band|price.*(range|limit)/i.test(m)) return '기준가에서 너무 먼 가격이라 거래소가 거절했어요';
  if (/min.*size|too small/i.test(m)) return '주문 수량이 거래소 최소 수량보다 작아요';
  if (/reduce/i.test(m)) return '줄이기 전용 주문이 거절됐어요(거래소 포지션이 이미 없어요)';
  return '거래소가 거절했어요: ' + m.slice(0, 140);
}

function makeRisexExec(cfg, opt) {
  opt = opt || {};
  const log = opt.log || (() => {});
  const rest = String(cfg.rest || '').replace(/\/+$/, '');
  const symbols = cfg.symbols || {};
  const coins = Object.keys(symbols);
  const scale = +cfg.scale > 0 ? +cfg.scale : 1;
  const levCap = Math.max(1, Math.min(50, Math.floor(+cfg.levCap || 20)));
  const slip0 = Math.min(0.2, Math.max(0.005, +cfg.slippage || 0.03));
  const mainnet = !/testnet|127\.0\.0\.1|localhost/i.test(rest);
  const testnet = !mainnet;
  const keyFile = path.join(opt.dataDir || '.', 'venue-keys-risex.json');
  const fetchFn = opt.fetch || kfetch;
  let keys = {};
  try { keys = JSON.parse(fs.readFileSync(keyFile, 'utf8')); } catch (e) { keys = {}; }
  const seat = {};
  let filters = null; let filtersAt = 0; let filtersBusy = null; let mids = {}; let midsAt = 0; let warmAt = 0;
  let sys = null; // { domain, router }
  const nonce = {}; // 계정 → { anchor, bit }
  const locks = {}; const busy = {};
  const stats = { sent: 0, fail: 0, lastErr: null };

  const saveKeys = () => { fs.writeFileSync(keyFile, JSON.stringify(keys, null, 2), { mode: 0o600 }); try { fs.chmodSync(keyFile, 0o600); } catch (e) {} };
  const S = (k) => seat[k] || (seat[k] = { bal: null, avail: null, pos: {}, err: null, at: 0, ready: false });
  function lock(k, fn) {
    const prev = locks[k] || Promise.resolve(); let release; const mine = new Promise((r) => { release = r; });
    locks[k] = prev.then(() => mine);
    return prev.then(async () => { try { return await fn(); } finally { release(); } });
  }
  function tryLock(k, fn) { if (busy[k]) return null; busy[k] = true; return lock(k, fn).finally(() => { busy[k] = false; }); }

  async function call(method, p, body, write) {
    if (write && mainnet && !opt.allowMainnet) throw new VenueError('테스트넷 주소가 아니라서 주문을 막았어요(' + rest + ')');
    let r; let txt = '';
    try {
      r = await fetchFn(rest + p, { method, headers: { 'content-type': 'application/json', 'user-agent': 'OnchainClash/0.5.8' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(opt.timeoutMs || 15000) });
      txt = await r.text();
    } catch (e) { throw new VenueError('테스트넷 거래소에 닿지 않아요 (' + (e.name === 'TimeoutError' ? '응답 시간 초과' : e.message) + ')', { uncertain: !!write, net: true }); }
    let j = null; try { j = txt ? JSON.parse(txt) : null; } catch (e) { j = null; }
    if (r.status === 429) throw new VenueError('거래소 요청 한도에 걸렸어요. 잠시 뒤 다시 해 주세요', { http: 429 });
    if (j && j.error && typeof j.error === 'object') j.message = j.message || j.error.message || j.error.code;
    if (r.status >= 500 && !(j && (j.message || j.error))) throw new VenueError('거래소가 결과를 알려 주지 않았어요(처리됐을 수도 있어요)', { http: r.status, uncertain: !!write });
    if (!r.ok || j == null || j.data == null) { const m = j ? j.message || j.error || JSON.stringify(j) : txt; throw new VenueError(write ? why(m) : '거래소가 거절했어요 (HTTP ' + r.status + (m ? ': ' + String(m).slice(0, 120) : '') + ')', { http: r.status, venueMsg: m }); }
    return j.data;
  }
  const get = (p) => call('GET', p, null, false);
  const post = (p, body) => call('POST', p, body, true);

  async function loadSys() {
    if (sys) return sys;
    const [d, c] = await Promise.all([get('/v1/auth/eip712-domain'), get('/v1/system/config')]);
    sys = { domain: { name: d.name, version: d.version, chainId: +d.chain_id, verifyingContract: d.verifying_contract }, router: c.addresses.router };
    return sys;
  }
  // 서명 순번: 처음엔 거래소 anchor + 1, 0번 칸부터. 207칸을 넘거나 어긋나면 거래소에 다시 묻는다
  async function nextNonce(acct, fresh) {
    let n = nonce[acct];
    if (!n || fresh || n.bit > 207) { const s = await get('/v1/nonce-state/' + acct); n = nonce[acct] = { anchor: +s.nonce_anchor + 1, bit: 0 }; }
    return { anchor: n.anchor, bit: n.bit++ };
  }
  async function permit(c, hash) {
    const { domain, router } = await loadSys();
    const { anchor, bit } = await nextNonce(c.acct);
    const deadline = Math.floor(Date.now() / 1000) + 300;
    const dg = H.typedHash(domain, { VerifyWitness: T.VerifyWitness }, 'VerifyWitness', { account: c.acct, target: router, hash, nonceAnchor: anchor, nonceBitmap: bit, deadline });
    return { account: c.acct, signer: c.signer, nonce_anchor: String(anchor), nonce_bitmap_index: bit, deadline, signature: sig64(V.sign(dg, c.sKey)) };
  }
  async function signed(k, p, mk) {
    const c = keys[k];
    if (!c || !c.sKey) throw new VenueError(Number(k.slice(1)) + '번 좌석에 RISEx 계정이 등록되지 않았어요', { code: 'nokey' });
    stats.sent++;
    try { return await post(p, mk(await permit(c, mk.hash))); }
    catch (e) { stats.fail++; stats.lastErr = e.message; if (/Nonce/i.test(String(e.venueMsg || ''))) delete nonce[c.acct]; throw e; }
  }

  // 종목 규칙(/v1/markets): 수량·가격 단위, 최소 수량, 최대 레버리지, 가격 한도. 기준가(mark)도 같이
  async function fetchFilters() {
    const d = await get('/v1/markets');
    for (const [c, a, b] of risexRemap(d.markets, symbols)) log(`[RISEx] ${c} 마켓 ${a}번이 잠겨서 ${b}번으로 옮겼어요`);
    const out = {}; const m2 = {};
    for (const m of d.markets || []) {
      const coin = coins.find((c) => String(symbols[c]) === String(m.market_id)); if (!coin) continue;
      const cf = m.config || {};
      out[coin] = { id: +m.market_id, symbol: cf.name || m.display_name || coin, step: num(cf.step_size), tick: num(cf.step_price), minQty: num(cf.min_order_size), maxLev: +cf.max_leverage || 20, band: num(cf.match_price_band) || 0.05, status: cf.unlocked === false || m.active === false ? 'LOCKED' : m.post_only ? 'POST_ONLY' : m.reduce_only ? 'REDUCE_ONLY' : 'TRADING' };
      const px = num(m.mark_price || m.last_price); if (px > 0) m2[coin] = px;
    }
    filters = out; filtersAt = Date.now(); mids = m2; midsAt = Date.now();
    return filters;
  }
  async function loadFilters(force) {
    if (filters && !force) { if (Date.now() - filtersAt >= 10 * 60e3 && !filtersBusy) filtersBusy = fetchFilters().catch(() => {}).finally(() => { filtersBusy = null; }); return filters; }
    return fetchFilters();
  }
  const loadMids = () => fetchFilters().then(() => mids);
  async function syncTime() { return 0; }
  async function warm() { if (Date.now() - warmAt < 15000) return; warmAt = Date.now(); try { await loadMids(); await loadSys(); } catch (e) {} }

  async function refresh(k) {
    const st = S(k); const c = keys[k];
    if (!c || !c.acct) throw new VenueError('RISEx 계정이 없어요', { code: 'nokey' });
    const [p, b] = await Promise.all([get('/v1/positions?account=' + c.acct), get('/v1/account/cross-margin-balance?account=' + c.acct).catch((e) => { if (/cross margin balance/i.test(String(e.venueMsg || ''))) return { balance: '0' }; throw e; })]); // 한 번도 입금 안 한 계정은 500
    const pos = {};
    for (const x of p.positions || []) { const coin = coins.find((cn) => String(symbols[cn]) === String(x.market_id)); if (coin) pos[coin] = wei(x.size) * (String(x.side) === 'SELL' || String(x.side) === '1' ? -1 : 1); }
    const fresh = st.fillAt || {}; // 포지션 조회는 체결보다 몇 초 늦다: 방금 체결한 코인은 체결값을 그대로 둔다
    for (const cn of Object.keys(fresh)) if (Date.now() - fresh[cn] < 15000) { if (st.pos[cn]) pos[cn] = st.pos[cn]; else delete pos[cn]; }
    st.pos = pos; st.bal = num(b.balance); st.avail = st.bal; st.at = Date.now(); st.err = null;
    return st;
  }
  // 서명 키 등록: 본 계정이 RegisterSigner, 서명 키가 VerifySigner에 같은 순번으로 서명
  async function registerSigner(k) {
    const c = keys[k]; const { domain } = await loadSys();
    const { anchor, bit } = await nextNonce(c.acct, true);
    const expiration = Math.floor(Date.now() / 1000) + 30 * 86400;
    const msg = 'Onchain Clash session key';
    const a = V.sign(H.typedHash(domain, { RegisterSigner: T.RegisterSigner }, 'RegisterSigner', { account: c.acct, signer: c.signer, message: msg, expiration, nonceAnchor: anchor, nonceBitmap: bit }), c.aKey);
    const s = V.sign(H.typedHash(domain, { VerifySigner: T.VerifySigner }, 'VerifySigner', { account: c.acct, nonceAnchor: anchor, nonceBitmap: bit }), c.sKey);
    stats.sent++;
    try { await post('/v1/auth/register-signer', { account: c.acct, signer: c.signer, message: msg, expiration: String(expiration), nonce_anchor: String(anchor), nonce_bitmap_index: bit, account_signature: sig65(a), signer_signature: sig65(s) }); }
    catch (e) { stats.fail++; stats.lastErr = e.message; delete nonce[c.acct]; throw e; }
    c.reg = new Date().toISOString(); saveKeys();
  }
  async function faucet(acct, amount) {
    stats.sent++;
    try { return await post('/v1/account/deposit', { account: acct, amount: String(amount) }); }
    catch (e) { stats.fail++; stats.lastErr = e.message; throw e; }
  }
  async function prepare(k) {
    return lock(k, async () => {
      const st = S(k); const c = keys[k];
      try {
        if (!c) throw new VenueError(Number(k.slice(1)) + '번 좌석에 RISEx 계정이 등록되지 않았어요', { code: 'nokey' });
        const F = await loadFilters(true);
        await refresh(k);
        if (!(st.bal > 0)) { await faucet(c.acct, +cfg.faucet || 1000); log(`[테스트넷] ${k.slice(1)}번 좌석 수도꼭지에서 ${+cfg.faucet || 1000} USDC 받음`); await sleep(2000); }
        if (!c.reg) {
          if (!c.aKey) throw new VenueError('서명 키를 등록하려면 본 계정 개인키가 필요해요', { code: 'nokey' });
          for (let i = 0; ; i++) { try { await registerSigner(k); break; } catch (e) { if (i >= 3 || !/등록 중/.test(e.message)) throw e; await sleep(2000); } }
        }
        for (const coin of coins) {
          const f = F[coin]; if (!f || f.status === 'LOCKED') continue; // 잠긴 마켓은 레버리지도 거절
          const lev = Math.min(levCap, f.maxLev);
          const hash = V.keccak256(Buffer.concat([SEL_LEV, word(f.id), word(lev)]));
          const mk = (pp) => ({ market_id: String(f.id), leverage: String(lev), permit_params: pp }); mk.hash = hash;
          await signed(k, '/v1/account/leverage', mk);
        }
        await refresh(k);
        st.ready = true; st.err = null;
        log(`[테스트넷] ${k.slice(1)}번 좌석 준비 끝 · 잔고 ${Math.round(st.bal || 0)} USDC`);
      } catch (e) { st.ready = false; st.err = e.message; throw e; }
      return st;
    });
  }

  // 시장가(IOC): side 'long'이면 사기. qty는 경기 수량, 돌려주는 qty도 경기 수량
  async function market(k, coin, side, qty, reduceOnly, ref) {
    const F = (await loadFilters())[coin];
    if (!F) throw new VenueError(coin + '은(는) 테스트넷 종목 목록에 없어요', { code: 'symbol' });
    const sizeSteps = Math.floor((qty * scale) / F.step + 1e-9);
    const q = sizeSteps * F.step;
    if (!(sizeSteps > 0) || (!reduceOnly && q < F.minQty - 1e-12)) throw new VenueError('주문 수량이 거래소 최소 수량보다 작아요', { code: 'minqty' });
    let px0 = num(ref);
    if (!(px0 > 0)) { if (Date.now() - midsAt > 2000) { try { await loadMids(); } catch (e) {} } px0 = num(mids[coin]); }
    if (!(px0 > 0)) throw new VenueError('기준가를 몰라 주문하지 못했어요', { code: 'book' });
    const isBuy = side === 'long';
    const slip = Math.min(slip0, F.band * 0.9);
    const priceTicks = isBuy ? Math.ceil((px0 * (1 + slip)) / F.tick) : Math.max(1, Math.floor((px0 * (1 - slip)) / F.tick));
    if (priceTicks >= 1 << 24) throw new VenueError('가격이 거래소 표현 범위를 넘어요', { code: 'book' });
    const cid = BigInt('0x' + crypto.randomBytes(8).toString('hex')) & ((1n << 63n) - 1n) || 1n;
    const o = { marketId: F.id, sizeSteps, priceTicks, side: isBuy ? 0 : 1, postOnly: false, reduceOnly: !!reduceOnly, stp: 0, orderType: 0, tif: 3, clientOrderId: cid };
    const mk = (pp) => ({ market_id: F.id, size_steps: sizeSteps, price_ticks: priceTicks, side: o.side, post_only: false, reduce_only: !!reduceOnly, stp_mode: 0, order_type: 0, time_in_force: 3, client_order_id: String(cid), permit: pp });
    mk.hash = orderHash(o);
    let ex; let avg; let id;
    try {
      const d = await signed(k, '/v1/orders/place', mk);
      ex = wei(d.filled_quantity); avg = wei(d.avg_filled_price); id = String(d.order_id || d.sc_order_id || '');
    } catch (e) {
      if (!e.uncertain) throw e;
      // 결과를 모르면 client_order_id로 주문 내역을 본다
      let found = null;
      for (let i = 0; i < 4 && !found; i++) {
        await sleep(500 * (i + 1));
        try { const h = await get(`/v1/orders?account=${keys[k].acct}&market_id=${F.id}&limit=20`); found = (h.orders || []).find((x) => String(x.client_order_id) === String(cid)) || null; } catch (e2) {}
      }
      if (!found) throw new VenueError('주문이 거래소에 닿지 않았어요. 다시 눌러 주세요', { code: 'nofill' });
      ex = num(found.filled_size); avg = num(found.avg_price); id = String(found.id);
    }
    if (!(ex > 0)) throw new VenueError('거래소가 체결하지 않았어요(호가가 비었거나 가격 한도 밖이에요)', { code: 'nofill' });
    const st = S(k); st.pos[coin] = +((st.pos[coin] || 0) + (isBuy ? 1 : -1) * ex).toFixed(12); (st.fillAt || (st.fillAt = {}))[coin] = Date.now();
    return { px: avg, qty: ex / scale, id, venueQty: ex, cloid: String(cid) };
  }

  async function align(k, coin, targetGame) {
    const F = (await loadFilters())[coin]; if (!F) return null;
    const st = S(k);
    const cur = st.pos[coin] || 0; let want = targetGame * scale;
    if (cur !== 0 && want !== 0 && Math.sign(want) !== Math.sign(cur)) want = 0;
    const diff = want - cur;
    if (Math.abs(diff) < F.step * 0.999) return null;
    const reduce = Math.abs(want) < Math.abs(cur);
    const r = await market(k, coin, diff > 0 ? 'long' : 'short', Math.abs(diff) / scale, reduce);
    log(`[테스트넷] ${k.slice(1)}번 좌석 ${coin} 맞추기 ${diff > 0 ? '+' : '−'}${r.venueQty} → 거래소 ${+(st.pos[coin] || 0).toFixed(8)}`);
    return r;
  }

  // 첫 주문 시험: 가장 싸게 최소 수량(그리고 $11 이상)을 사고 바로 판다(줄이기 전용)
  async function smoke(k, o) {
    o = o || {};
    return lock(k, async () => {
      if (!keys[k] || !keys[k].sKey) throw new VenueError('이 좌석에는 등록한 RISEx 계정이 없어요', { code: 'nokey' });
      const F = await loadFilters(true); const st = await refresh(k);
      const cand = [];
      for (const c of coins) {
        const f = F[c]; if (!f || f.status !== 'TRADING' || (o.coin && o.coin !== c) || Math.abs(st.pos[c] || 0) > 0) continue;
        const px = num((o.marks && o.marks[c]) || mids[c]); if (!(px > 0)) continue;
        const q = Math.max(f.minQty, Math.ceil(11 / px / f.step) * f.step);
        cand.push({ coin: c, symbol: f.symbol, px, q, notional: q * px });
      }
      if (!cand.length) throw new VenueError('시험할 코인이 없어요(모두 포지션이 있거나 기준가가 없어요)');
      cand.sort((a, b) => a.notional - b.notional);
      const c = cand[0];
      if (st.avail != null && c.notional / levCap > st.avail) throw new VenueError(`테스트넷 잔고가 모자라요(필요 ${(c.notional / levCap).toFixed(2)} USDC, 잔고 ${num(st.avail).toFixed(2)} USDC)`);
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

  // 운영자가 등록: 본 계정 개인키(비우면 서버가 새 테스트넷 계정을 만든다). 서명 키는 서버가 새로 만든다
  function setKey(k, b) {
    if (!/^p[1-8]$/.test(k)) return { ok: false, err: '좌석을 확인해 주세요' };
    b = b || {};
    const raw = String(b.key || '').trim();
    const aKey = raw ? '0x' + raw.replace(/^0x/i, '') : newKey();
    let acct; try { acct = V.addressOf(aKey); } catch (e) { return { ok: false, err: e.message }; }
    if (b.user && isAddr(b.user) && String(b.user).toLowerCase() !== acct) return { ok: false, err: '본 계정 주소와 개인키가 맞지 않아요. 개인키에서 나온 주소는 ' + mask(acct) + ' 예요' };
    const sKey = newKey();
    keys[k] = { acct, aKey, signer: V.addressOf(sKey), sKey, reg: null, at: new Date().toISOString(), via: raw ? 'admin' : 'new' };
    saveKeys();
    const st = S(k); st.ready = false; st.err = null; st.bal = null; st.pos = {};
    log(`[테스트넷] ${k.slice(1)}번 좌석 RISEx 계정 ${raw ? '등록' : '새로 만듦'} · ${mask(acct)}`);
    return { ok: true, signer: mask(acct), user: mask(acct), created: !raw };
  }
  function removeKey(k) { if (keys[k]) { delete keys[k]; saveKeys(); delete seat[k]; log(`[테스트넷] ${k.slice(1)}번 좌석 RISEx 계정 지움`); } return { ok: true }; }
  // 테스트 USDC: 수도꼭지(계정당 1초에 한 번)
  async function fundSeat(k, amount) {
    const c = keys[k];
    if (!c) throw new VenueError(Number(k.slice(1)) + '번 좌석에 RISEx 계정이 없어요');
    const amt = +amount;
    if (!(amt > 0 && amt <= 100000)) throw new VenueError('받을 금액을 확인해 주세요(0보다 크고 100,000 이하)');
    await faucet(c.acct, amt);
    log(`[테스트넷] ${k.slice(1)}번 좌석 수도꼭지에서 ${amt} USDC 받음 · ${mask(c.acct)}`);
    await sleep(1500); await refresh(k).catch(() => {});
    return { ok: true, amount: amt };
  }

  function status() {
    const out = {};
    for (let i = 1; i <= 8; i++) { const k = 'p' + i; const c = keys[k]; const st = seat[k]; out[k] = { has: !!c, signer: c ? mask(c.acct) : null, user: c ? mask(c.acct) : null, via: c ? c.via : null, bal: st ? st.bal : null, avail: st ? st.avail : null, pos: st ? st.pos : {}, ready: !!(st && st.ready), err: st ? st.err : null, at: st ? st.at : 0 }; }
    return { kind: 'risex', faucet: true, funder: null, label: cfg.label || 'RISEx 테스트넷', rest, chainId: sys ? sys.domain.chainId : null, testnet, scale, levCap, coins, filters: filters ? Object.fromEntries(Object.entries(filters).map(([c, f]) => [c, { symbol: f.symbol, status: f.status, step: String(f.step), minQty: f.minQty, minNotional: 0, maxLev: f.maxLev }])) : null, seats: out, sent: stats.sent, fail: stats.fail, lastErr: stats.lastErr };
  }

  return { kind: 'risex', warm, label: cfg.label || 'RISEx 테스트넷', coins, scale, levCap, testnet, has: (k) => !!(keys[k] && keys[k].sKey), lock, tryLock, prepare, refresh, market, align, smoke, setKey, removeKey, status, loadFilters, syncTime, pos: (k) => S(k).pos, fundSeat };
}

// RISEx는 종목을 잠그고 같은 이름으로 새 마켓을 열기도 한다(AAVE 10→34, DOGE 5→30).
// 설정한 마켓이 잠겼으면 같은 이름(코인/USDC)의 열린 마켓 중 가장 새 것으로 옮긴다. symbols를 그 자리에서 고치고 옮긴 것을 돌려준다.
function risexRemap(markets, symbols) {
  const moved = [];
  const open = (m) => m && (m.config || {}).unlocked !== false && m.active !== false;
  const byId = {}; for (const m of markets || []) byId[String(m.market_id)] = m;
  for (const c of Object.keys(symbols)) {
    if (open(byId[String(symbols[c])])) continue;
    const alt = (markets || []).filter((m) => open(m) && String((m.config || {}).name || m.display_name || '').toUpperCase() === (c + '/USDC').toUpperCase()).sort((a, b) => +b.market_id - +a.market_id)[0];
    if (alt) { moved.push([c, symbols[c], +alt.market_id]); symbols[c] = +alt.market_id; }
  }
  return moved;
}

module.exports = { makeRisexExec, VenueError, packOrder, orderHash, risexRemap };
