// node --test · RISEx 테스트넷 어댑터: 새 계정 → 수도꼭지 → 서명 키 등록 → 레버리지 → 시장가 → 잃어버린 답 되찾기 → 시험 주문
// 가짜 거래소가 서명을 실제로 되찾아(ecrecover) 본 계정·서명 키·주문 내용이 맞는지 확인한다
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs'); const os = require('os'); const path = require('path');
const H = require('../hl.js'); const V = require('../evm.js');
const { makeRisexExec, orderHash, packOrder } = require('../exec-risex.js');

const DOMAIN = { name: 'RISEx', version: '1', chainId: 11155931, verifyingContract: '0x6da86f486b5e6536358f5b122dbe184522ca0ee3' };
const ROUTER = '0x980b8621b8e03c3f396e1dc34c00b14d84f2a20f';
const W = 10n ** 18n; const toWei = (x) => (BigInt(Math.round(x * 1e9)) * 10n ** 9n).toString();
const fromHex = (h) => { const b = h.replace(/^0x/, ''); return { r: BigInt('0x' + b.slice(0, 64)), s: BigInt('0x' + b.slice(64, 128)), v: parseInt(b.slice(128), 16) }; };
const from64 = (b64) => { const b = Buffer.from(b64, 'base64'); const s = Buffer.from(b.subarray(32)); const v = s[0] & 0x80 ? 28 : 27; s[0] &= 0x7f; return { r: BigInt('0x' + b.subarray(0, 32).toString('hex')), s: BigInt('0x' + s.toString('hex')), v }; };
const word = (n) => Buffer.from(BigInt(n).toString(16).padStart(64, '0'), 'hex');
const T = {
  RegisterSigner: [{ name: 'account', type: 'address' }, { name: 'signer', type: 'address' }, { name: 'message', type: 'string' }, { name: 'expiration', type: 'uint32' }, { name: 'nonceAnchor', type: 'uint48' }, { name: 'nonceBitmap', type: 'uint8' }],
  VerifySigner: [{ name: 'account', type: 'address' }, { name: 'nonceAnchor', type: 'uint48' }, { name: 'nonceBitmap', type: 'uint8' }],
  VerifyWitness: [{ name: 'account', type: 'address' }, { name: 'target', type: 'address' }, { name: 'hash', type: 'bytes32' }, { name: 'nonceAnchor', type: 'uint48' }, { name: 'nonceBitmap', type: 'uint8' }, { name: 'deadline', type: 'uint32' }],
};
const MK = { 1: { name: 'BTC/USDC', step: 0.000001, tick: 0.1, min: 0.0001, mark: 44000 }, 2: { name: 'ETH/USDC', step: 0.0001, tick: 0.01, min: 0.001, mark: 2000 }, 4: { name: 'SOL/USDC', step: 0.01, tick: 0.001, min: 0.1, mark: 150 } };

function startMock() {
  const st = { accts: {}, used: new Set(), places: 0, dropNext: 0, orders: [], calls: [] };
  const A = (a) => st.accts[a.toLowerCase()] || (st.accts[a.toLowerCase()] = { bal: 0, signers: new Set(), pos: {}, lev: {} });
  const ok = (res, data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data })); };
  const no = (res, msg, code) => { res.writeHead(code || 400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: msg })); };
  function checkPermit(p, hash) {
    const acct = p.account.toLowerCase(); const key = acct + ':' + p.nonce_anchor + ':' + p.nonce_bitmap_index;
    if (st.used.has(key)) return 'NonceUsed';
    const who = V.recover(H.typedHash(DOMAIN, { VerifyWitness: T.VerifyWitness }, 'VerifyWitness', { account: p.account, target: ROUTER, hash, nonceAnchor: +p.nonce_anchor, nonceBitmap: p.nonce_bitmap_index, deadline: p.deadline }), from64(p.signature));
    if (!A(acct).signers.has(who)) return 'SignerNotAuthorized(' + who + ')';
    st.used.add(key); return null;
  }
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
      const u = new URL(req.url, 'http://x'); const p = u.pathname; const b = body ? JSON.parse(body) : {};
      st.calls.push(p);
      if (p === '/v1/auth/eip712-domain') return ok(res, { name: 'RISEx', version: '1', chain_id: '11155931', verifying_contract: DOMAIN.verifyingContract });
      if (p === '/v1/system/config') return ok(res, { addresses: { router: ROUTER, auth: DOMAIN.verifyingContract } });
      if (p === '/v1/markets') return ok(res, { markets: Object.entries(MK).map(([id, m]) => ({ market_id: id, mark_price: String(m.mark), config: { name: m.name, step_size: String(m.step), step_price: String(m.tick), min_order_size: String(m.min), max_leverage: '50', match_price_band: '0.05', unlocked: true } })) });
      if (p.startsWith('/v1/nonce-state/')) return ok(res, { nonce_anchor: '0', current_bitmap_index: 0 });
      if (p === '/v1/account/deposit') { A(b.account).bal += +b.amount; return ok(res, { success: true }); }
      if (p === '/v1/auth/register-signer') {
        const a = V.recover(H.typedHash(DOMAIN, { RegisterSigner: T.RegisterSigner }, 'RegisterSigner', { account: b.account, signer: b.signer, message: b.message, expiration: +b.expiration, nonceAnchor: +b.nonce_anchor, nonceBitmap: b.nonce_bitmap_index }), fromHex(b.account_signature));
        const s = V.recover(H.typedHash(DOMAIN, { VerifySigner: T.VerifySigner }, 'VerifySigner', { account: b.account, nonceAnchor: +b.nonce_anchor, nonceBitmap: b.nonce_bitmap_index }), fromHex(b.signer_signature));
        if (a !== b.account.toLowerCase() || s !== b.signer.toLowerCase()) return no(res, 'bad signature');
        A(b.account).signers.add(s); return ok(res, { success: true, status: 1 });
      }
      if (p === '/v1/account/leverage') {
        const e = checkPermit(b.permit_params, V.keccak256(Buffer.concat([V.keccak256('RISE_PERPS_UPDATE_LEVERAGE_V1'), word(+b.market_id), word(+b.leverage)])));
        if (e) return no(res, 'FailedPrecondition: ' + e);
        A(b.permit_params.account).lev[b.market_id] = +b.leverage; return ok(res, { transaction_hash: '0x1' });
      }
      if (p === '/v1/orders/place') {
        const o = { marketId: b.market_id, sizeSteps: b.size_steps, priceTicks: b.price_ticks, side: b.side, postOnly: b.post_only, reduceOnly: b.reduce_only, stp: b.stp_mode, orderType: b.order_type, tif: b.time_in_force, clientOrderId: BigInt(b.client_order_id || 0) };
        const e = checkPermit(b.permit, orderHash(o));
        if (e) return no(res, 'FailedPrecondition: PlaceOrder reverted: ' + e);
        if (b.order_type !== 0 || b.time_in_force !== 3) return no(res, 'market orders require FOK or IOC');
        const m = MK[b.market_id]; const ac = A(b.permit.account); const size = b.size_steps * m.step;
        const cur = ac.pos[b.market_id] || 0; const sign = b.side ? -1 : 1;
        let fill = size; if (b.reduce_only) fill = Math.min(size, Math.abs(cur)); if (b.reduce_only && Math.sign(cur) === sign) fill = 0;
        const px = m.mark * (1 + sign * 0.001); const lim = b.price_ticks * m.tick;
        if (b.side ? px < lim : px > lim) fill = 0;
        ac.pos[b.market_id] = +(cur + sign * fill).toFixed(9); st.places++;
        const id = '0x' + String(st.places).padStart(48, '0');
        st.orders.push({ id, client_order_id: b.client_order_id, filled_size: String(fill), avg_price: String(px), market_id: String(b.market_id) });
        if (st.dropNext > 0) { st.dropNext--; res.writeHead(502); return res.end(''); }
        return ok(res, { order_id: id, filled_quantity: toWei(fill), avg_filled_price: toWei(px), message: fill ? 'Order fully filled' : 'Order cancelled' });
      }
      if (p === '/v1/orders') return ok(res, { orders: st.orders.slice().reverse() });
      if (p === '/v1/positions') { const ac = A(u.searchParams.get('account')); return ok(res, { positions: Object.entries(ac.pos).filter(([, q]) => q).map(([id, q]) => ({ market_id: id, size: toWei(Math.abs(q)), side: q > 0 ? 'BUY' : 'SELL' })) }); }
      if (p === '/v1/account/cross-margin-balance') { const ac = A(u.searchParams.get('account')); if (!ac.bal) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: 'Internal', message: 'failed to get cross margin balance' } })); } return ok(res, { balance: String(ac.bal) }); }
      no(res, 'not found', 404);
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: srv.address().port, st, A, close: () => srv.close() })));
}

test('RISEx 주문 묶음: 문서 예시(시장 1, 200단계, 550248틱, 매수 postOnly 지정가 GTC)', () => {
  // 문서 pack_order(1, 200, 550248, 0, 1, 0, 0, 1, 0)
  const v = packOrder({ marketId: 1, sizeSteps: 200, priceTicks: 550248, side: 0, postOnly: true, reduceOnly: false, stp: 0, orderType: 1, tif: 0 });
  const flags = (1 << 1) | (1 << 5);
  assert.equal(v, (1n << 70n) | (200n << 38n) | (550248n << 14n) | (BigInt(flags) << 6n) | 2n);
});

test('RISEx 테스트넷: 새 계정 → 수도꼭지·서명 키·레버리지 → 시장가 → 잃어버린 답 되찾기 → 시험 주문 → 메인넷 막기', async () => {
  const mk = await startMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rx-'));
  try {
    const ex = makeRisexExec({ rest: 'http://127.0.0.1:' + mk.port, symbols: { BTC: 1, ETH: 2, SOL: 4 }, levCap: 10 }, { dataDir: dir, timeoutMs: 1500 });
    assert.equal(ex.kind, 'risex'); assert.ok(ex.testnet);
    // 키 없이 등록하면 서버가 새 계정을 만든다. 파일은 권한 600, 상태에는 개인키가 없다
    const r = ex.setKey('p1', {}); assert.ok(r.ok && r.created);
    const kf = path.join(dir, 'venue-keys-risex.json');
    assert.equal(fs.statSync(kf).mode & 0o777, 0o600);
    const saved = JSON.parse(fs.readFileSync(kf, 'utf8')).p1;
    assert.ok(!JSON.stringify(ex.status()).includes(saved.aKey.slice(2, 20)) && !JSON.stringify(ex.status()).includes(saved.sKey.slice(2, 20)));
    // 주소가 안 맞으면 거절
    assert.equal(ex.setKey('p2', { key: '0x' + '11'.repeat(32), user: '0x' + '22'.repeat(20) }).ok, false);
    // 준비: 잔고 0이면 수도꼭지 → 서명 키 등록 → 코인마다 레버리지
    await ex.prepare('p1');
    const ac = mk.A(saved.acct);
    assert.equal(ac.bal, 1000); assert.ok(ac.signers.has(saved.signer)); assert.deepEqual(ac.lev, { 1: 10, 2: 10, 4: 10 });
    assert.ok(ex.status().seats.p1.ready && ex.status().seats.p1.bal === 1000);
    // 시장가: 서명 키 permit이 거래소에서 되찾아지고 체결값이 그대로 온다
    const o = await ex.market('p1', 'BTC', 'long', 0.0005, false, 44000);
    assert.ok(Math.abs(o.qty - 0.0005) < 1e-12 && Math.abs(o.px - 44044) < 1e-6, JSON.stringify(o));
    assert.equal(ac.pos[1], 0.0005);
    // 최소 수량보다 작으면 보내지 않는다
    const n0 = mk.st.places;
    await assert.rejects(ex.market('p1', 'SOL', 'long', 0.05, false, 150), /최소 수량/);
    assert.equal(mk.st.places, n0);
    // 답을 잃어버린 주문: client_order_id로 되찾는다(두 번 넣지 않음)
    mk.st.dropNext = 1;
    const o2 = await ex.market('p1', 'ETH', 'short', 0.01, false, 2000);
    assert.ok(Math.abs(o2.qty - 0.01) < 1e-12 && o2.px > 0, JSON.stringify(o2));
    assert.equal(mk.st.places - n0, 1, 'sent once'); assert.equal(ac.pos[2], -0.01);
    // 맞추기로 0
    await ex.refresh('p1'); assert.equal(ex.pos('p1').ETH, -0.01);
    await ex.align('p1', 'ETH', 0); assert.equal(ac.pos[2], 0);
    // 시험 주문: 포지션이 없는 코인 중 가장 싼 것, 사고 바로 팔아 0
    const sm = await ex.smoke('p1');
    assert.ok(sm.flat && sm.coin !== 'BTC' && sm.notional >= 11 - 1e-6, JSON.stringify(sm));
    // 수도꼭지
    await ex.fundSeat('p1', 500); assert.equal(ac.bal, 1500);
    // 같은 서명 순번을 두 번 쓰지 않았다(가짜 거래소가 NonceUsed로 막는다) → 여기까지 오류 없음
    // 등록 안 된 좌석은 주문 못 함
    await assert.rejects(ex.market('p3', 'BTC', 'long', 0.001, false, 44000), /등록되지/);
    // 메인넷 주소면 서명 요청을 보내지 않는다
    const calls = mk.st.calls.length;
    const exm = makeRisexExec({ rest: 'https://api.rise.trade', symbols: { BTC: 1 } }, { dataDir: dir, fetch: () => { throw new Error('no network'); } });
    assert.ok(!exm.testnet);
    await assert.rejects(exm.fundSeat('p1', 10), /테스트넷 주소가 아니라서/);
    assert.equal(mk.st.calls.length, calls);
  } finally { mk.close(); }
});
