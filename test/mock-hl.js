// 시험용 Hyperliquid 테스트넷 흉내: 서명을 실제로 복원해 승인된 에이전트인지 보고, IOC 주문을 중간가로 채운다
'use strict';
const http = require('http');
const H = require('../hl.js');
const V = require('../evm.js');
function startMockHl(opt) {
  opt = opt || {};
  const universe = [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }, { name: 'SOL', szDecimals: 2, maxLeverage: 20 }];
  const mids = { BTC: '100000', ETH: '3500', SOL: '200' };
  const agents = {}; // 에이전트 주소 → 본 지갑
  const users = {}; // 본 지갑 → { pos: {coin: szi}, value }
  const orders = {}; // cloid → { oid, user, coin, sz, px, filled }
  const fills = {}; // user → [{ oid, px, sz }]
  const seen = []; let oid = 1000; const st = { dropNext: 0, actions: [] };
  const U = (u) => users[u] || (users[u] = { pos: {}, value: 1000 });
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
      const j = JSON.parse(b || '{}'); const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/info') {
        if (j.type === 'meta') return send({ universe });
        if (j.type === 'allMids') return send(mids);
        if (j.type === 'clearinghouseState') { const u = U(j.user); return send({ assetPositions: Object.entries(u.pos).filter(([, v]) => v).map(([coin, szi]) => ({ position: { coin, szi: String(szi) } })), marginSummary: { accountValue: String(u.value) }, withdrawable: String(u.value) }); }
        if (j.type === 'orderStatus') { const o = orders[j.oid]; if (!o) return send({ status: 'unknownOid' }); return send({ status: 'order', order: { status: 'filled', order: { oid: o.oid, origSz: String(o.sz), sz: '0', limitPx: String(o.px) } } }); }
        if (j.type === 'userFills') return send(fills[j.user] || []);
        return send(null);
      }
      if (req.url === '/exchange') {
        const a = j.action; st.actions.push(a.type);
        if (a.type === 'approveAgent') {
          const td = H.userTyped('HyperliquidTransaction:ApproveAgent', H.APPROVE_FIELDS, a);
          const who = V.recover(H.userHash(td), { r: BigInt(j.signature.r), s: BigInt(j.signature.s), v: j.signature.v });
          agents[a.agentAddress.toLowerCase()] = who; U(who);
          return send({ status: 'ok', response: { type: 'default' } });
        }
        // L1: 서명에서 에이전트 주소를 복원 → 승인된 에이전트인가
        const h = H.actionHash(a, null, j.nonce, null);
        const dg = H.typedHash({ name: 'Exchange', version: '1', chainId: 1337, verifyingContract: H.ZERO }, { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] }, 'Agent', { source: 'b', connectionId: h });
        let ag; try { ag = V.recover(dg, { r: BigInt(j.signature.r), s: BigInt(j.signature.s), v: j.signature.v }); } catch (e) { return send({ status: 'err', response: 'bad sig' }); }
        const user = agents[ag];
        if (!user) return send({ status: 'err', response: `User or API Wallet ${ag} does not exist.` });
        if (seen.includes(ag + ':' + j.nonce)) return send({ status: 'err', response: 'Invalid nonce: duplicate' });
        seen.push(ag + ':' + j.nonce);
        if (a.type === 'updateLeverage') return send({ status: 'ok', response: { type: 'default' } });
        if (a.type === 'order') {
          const w = a.orders[0]; const coin = universe[w.a].name; const mid = +mids[coin]; const px = +w.p; const sz = +w.s;
          if (w.b ? px < mid : px > mid) return send({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Order could not immediately match against any resting orders.' }] } } });
          const u = U(user); const cur = u.pos[coin] || 0;
          if (w.r && (cur === 0 || Math.sign(cur) === (w.b ? 1 : -1))) return send({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Reduce only order would increase position.' }] } } });
          const fillPx = mid * (w.b ? 1.0001 : 0.9999); const id = ++oid;
          u.pos[coin] = +(cur + (w.b ? sz : -sz)).toFixed(8);
          orders[w.c] = { oid: id, user, coin, sz, px: fillPx }; (fills[user] = fills[user] || []).push({ oid: id, px: String(fillPx), sz: String(sz) });
          if (st.dropNext > 0) { st.dropNext--; req.socket.destroy(); return; } // 처리하고 답은 잃어버린다
          return send({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: String(sz), avgPx: String(fillPx), oid: id } }] } } });
        }
        return send({ status: 'err', response: 'unknown action' });
      }
      res.writeHead(404); res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close(), st, users, agents })));
}
module.exports = { startMockHl };
