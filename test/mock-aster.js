// 테스트용 가짜 Aster 선물 v3 거래소: 서명(EIP-712)을 실제처럼 검사하고 시장가 주문을 정해 둔 가격에 체결한다.
// node test/mock-aster.js 로 따로 띄울 수도 있다(포트를 출력).
'use strict';
const http = require('http');
const V = require('../evm.js');

const SYMS = {
  BTCUSDT: { step: '0.001', minQty: '0.001', tick: '0.1' },
  ETHUSDT: { step: '0.001', minQty: '0.001', tick: '0.01' },
  SOLUSDT: { step: '0.01', minQty: '0.01', tick: '0.001' },
  ASTERUSDT: { step: '1', minQty: '1', tick: '0.00001' }
};

function makeMock(o) {
  o = o || {};
  const chainId = o.chainId || 714;
  const price = Object.assign({ BTCUSDT: 100000, ETHUSDT: 3500, SOLUSDT: 200, ASTERUSDT: 1.2 }, o.price || {});
  const acct = {}; // signer → { pos: {sym: qty}, entry: {sym: px}, bal, dual }
  const orders = {}; let oid = 1000;
  const seen = new Set();
  const calls = [];
  let failNext = null; let ack = !!o.ack;
  const A = (signer) => acct[signer] || (acct[signer] = { pos: {}, entry: {}, bal: o.balance || 50000, dual: !!o.dual, lev: {} });
  const send = (res, code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
  const err = (res, code, msg, http) => send(res, http || 400, { code, msg });

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    calls.push({ method: req.method, path: p });
    if (p === '/fapi/v3/time') return send(res, 200, { serverTime: Date.now() });
    if (p === '/fapi/v3/exchangeInfo') {
      return send(res, 200, { symbols: Object.entries(SYMS).map(([s, f]) => ({ symbol: s, status: 'TRADING', filters: [{ filterType: 'PRICE_FILTER', tickSize: f.tick }, { filterType: 'LOT_SIZE', stepSize: f.step, minQty: f.minQty, maxQty: '100000000' }, { filterType: 'MARKET_LOT_SIZE', stepSize: f.step, minQty: f.minQty, maxQty: '100000000' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] })) });
    }
    if (p === '/fapi/v3/ticker/price') { const sy = u.searchParams.get('symbol'); return SYMS[sy] ? send(res, 200, { symbol: sy, price: String(price[sy]), time: Date.now() }) : err(res, -1121, 'Invalid symbol.'); }
    // 서명 검사: 쿼리 문자열에서 &signature= 앞부분이 서명한 메시지다
    const raw = req.url.slice(req.url.indexOf('?') + 1);
    const at = raw.lastIndexOf('&signature=');
    if (at < 0) return err(res, -1102, "Mandatory parameter 'signature' was not sent.");
    const msg = raw.slice(0, at); const sig = raw.slice(at + 11);
    const q = Object.fromEntries(new URLSearchParams(msg));
    let who;
    try { who = V.recover(V.asterDigest(msg, chainId), sig); } catch (e) { return err(res, -1022, 'Signature for this request is not valid.'); }
    if (!q.signer || who !== q.signer.toLowerCase()) return err(res, -1022, 'Signature for this request is not valid.');
    const nonce = +q.nonce;
    if (!(Math.abs(nonce / 1000 - Date.now()) < 60000)) return err(res, -1021, 'Nonce outside of the recvWindow.');
    if (seen.has(q.signer + nonce)) return err(res, -1021, 'Duplicate nonce.');
    seen.add(q.signer + nonce);
    if (failNext) { const f = failNext; failNext = null; return err(res, f.code, f.msg, f.http); }
    const a = A(who);
    if (p === '/fapi/v3/positionSide/dual') {
      if (req.method === 'GET') return send(res, 200, { dualSidePosition: a.dual });
      a.dual = q.dualSidePosition === 'true'; return send(res, 200, { code: 200, msg: 'success' });
    }
    if (p === '/fapi/v3/marginType') return err(res, -4046, 'No need to change margin type.');
    if (p === '/fapi/v3/leverage') { a.lev[q.symbol] = +q.leverage; return send(res, 200, { leverage: +q.leverage, symbol: q.symbol, maxNotionalValue: '1000000' }); }
    if (p === '/fapi/v3/balance') return send(res, 200, [{ asset: 'USDT', balance: String(a.bal), availableBalance: String(a.bal), crossUnPnl: '0' }]);
    if (p === '/fapi/v3/positionRisk') return send(res, 200, Object.keys(SYMS).map((s) => ({ symbol: s, positionAmt: String(a.pos[s] || 0), entryPrice: String(a.entry[s] || 0), markPrice: String(price[s]), positionSide: 'BOTH' })));
    if (p === '/fapi/v3/userTrades') return send(res, 200, Object.values(orders).filter((x) => x.symbol === q.symbol && x.owner === who).map((x) => ({ orderId: x.orderId, symbol: x.symbol, side: x.side, price: x.avgPrice, qty: x.executedQty, commission: String(+x.avgPrice * +x.executedQty * 0.0004), commissionAsset: 'USDT' })));
    if (p === '/fapi/v3/order' && req.method === 'GET') { const x = orders[q.orderId]; return x ? send(res, 200, x) : err(res, -2013, 'Order does not exist.'); }
    if (p === '/fapi/v3/order' && req.method === 'POST') {
      const s = q.symbol; const f = SYMS[s];
      if (!f) return err(res, -1121, 'Invalid symbol.');
      if (a.dual) return err(res, -4061, "Order's position side does not match user's setting.");
      if (q.type !== 'MARKET') return err(res, -1116, 'Invalid orderType.');
      const qty = +q.quantity;
      if (!(qty >= +f.minQty)) return err(res, -4003, 'Quantity less than zero.');
      const stepN = Math.round(qty / +f.step);
      if (Math.abs(stepN * +f.step - qty) > 1e-9) return err(res, -1111, 'Precision is over the maximum defined for this asset.');
      const d = q.side === 'BUY' ? 1 : -1; const cur = a.pos[s] || 0;
      if (q.reduceOnly === 'true' && (cur === 0 || Math.sign(cur) === d || qty > Math.abs(cur) + 1e-12)) return err(res, -2022, 'ReduceOnly Order is rejected.');
      const px = Math.round(price[s] * (1 + d * 0.0001) / +f.tick) * +f.tick;
      const next = Math.round((cur + d * qty) * 1e8) / 1e8;
      if (Math.sign(next) === Math.sign(cur) && Math.abs(next) > Math.abs(cur)) a.entry[s] = (a.entry[s] * Math.abs(cur) + px * qty) / Math.abs(next);
      else if (Math.sign(next) !== Math.sign(cur)) a.entry[s] = next ? px : 0;
      a.pos[s] = next;
      const id = ++oid;
      const full = { orderId: id, symbol: s, status: 'FILLED', side: q.side, type: 'MARKET', origQty: q.quantity, executedQty: q.quantity, avgPrice: px.toFixed(8), cumQuote: String(px * qty), reduceOnly: q.reduceOnly === 'true', updateTime: Date.now() };
      orders[id] = full; full.owner = who;
      if (ack || q.newOrderRespType !== 'RESULT') return send(res, 200, Object.assign({}, full, { status: 'NEW', executedQty: '0', avgPrice: '0.00000' }));
      return send(res, 200, full);
    }
    return err(res, -1000, 'Unknown path ' + p, 404);
  });
  return {
    server,
    listen: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))),
    close: () => new Promise((r) => server.close(r)),
    setPrice: (s, px) => { price[s] = px; },
    fail: (code, msg, http) => { failNext = { code, msg, http }; },
    ack: (on) => { ack = !!on; },
    pos: (signer, s) => { const a = acct[String(signer).toLowerCase()]; return a ? a.pos[s] || 0 : 0; },
    acct: (signer) => acct[String(signer).toLowerCase()],
    calls
  };
}

if (require.main === module) {
  const m = makeMock();
  m.listen().then((port) => console.log('mock aster on http://127.0.0.1:' + port));
}
module.exports = { makeMock, SYMS };
