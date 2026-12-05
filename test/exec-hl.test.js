// node --test · Hyperliquid 테스트넷 어댑터: 지갑 연결(에이전트 승인) → 주문 → 답을 잃어버린 주문 되찾기 → 시험 주문
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const H = require('../hl.js'); const V = require('../evm.js');
const { makeHlExec } = require('../exec-hl.js');
const { startMockHl } = require('./mock-hl.js');
const SYM = { BTC: 'BTC', ETH: 'ETH', SOL: 'SOL' };
const USER_KEY = '0x' + '42'.repeat(32); const USER = V.addressOf(USER_KEY);
// 브라우저 지갑이 돌려주는 65바이트 서명 흉내
const walletSign = (td) => { const g = V.sign(H.userHash(td), USER_KEY); return '0x' + g.r.toString(16).padStart(64, '0') + g.s.toString(16).padStart(64, '0') + g.v.toString(16); };

test('지갑 연결 → 주문 → 잃어버린 답 되찾기 → 시험 주문', async () => {
  const mk = await startMockHl();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlx-'));
  try {
    const ex = makeHlExec({ rest: 'http://127.0.0.1:' + mk.port, symbols: SYM, levCap: 10 }, { dataDir: dir, timeoutMs: 1500 });
    assert.equal(ex.kind, 'hyperliquid'); assert.ok(ex.testnet);
    // 본 지갑 주소 없이 운영자가 등록하면 거절
    assert.equal(ex.setKey('p1', { key: '0x' + '11'.repeat(32) }).ok, false);
    // 선수 지갑 연결: 서버가 에이전트 키를 만들고 지갑이 서명할 데이터를 준다
    const st = ex.agentStart('p2', USER, '0xa4b1');
    assert.ok(st.ok && st.typed.domain.chainId === 42161 && st.typed.message.agentName === 'onchain-clash');
    assert.ok(!JSON.stringify(st).includes('"key"'), 'agent private key never leaves the server');
    // 다른 지갑이 서명하면 거절
    const other = V.sign(H.userHash(st.typed), '0x' + '43'.repeat(32));
    const bad = await ex.agentFinish('p2', '0x' + other.r.toString(16).padStart(64, '0') + other.s.toString(16).padStart(64, '0') + other.v.toString(16));
    assert.equal(bad.reason, 'sig');
    const fin = await ex.agentFinish('p2', walletSign(st.typed));
    assert.ok(fin.ok, JSON.stringify(fin)); assert.ok(ex.has('p2'));
    assert.equal(mk.agents[Object.keys(mk.agents)[0]], USER.toLowerCase());
    const kf = JSON.parse(fs.readFileSync(path.join(dir, 'venue-keys-hl.json'), 'utf8'));
    assert.equal(kf.p2.user, USER.toLowerCase()); assert.equal((fs.statSync(path.join(dir, 'venue-keys-hl.json')).mode & 0o777), 0o600);
    // 준비(레버리지) → 주문
    await ex.prepare('p2');
    const o = await ex.market('p2', 'BTC', 'long', 0.001, false, 100000);
    assert.ok(o.px > 0 && o.qty === 0.001 && o.venueQty === 0.001);
    assert.equal(mk.users[USER.toLowerCase()].pos.BTC, 0.001);
    // $10 미만은 거래소에 보내지 않는다
    await assert.rejects(ex.market('p2', 'SOL', 'long', 0.01, false, 200), /최소 금액/);
    // 답을 잃어버린 주문: cloid로 물어 체결을 되찾는다(두 번 넣지 않음)
    mk.st.dropNext = 1;
    const n0 = mk.st.actions.filter((x) => x === 'order').length;
    const o2 = await ex.market('p2', 'ETH', 'short', 0.01, false, 3500);
    assert.ok(o2.px > 0 && o2.qty === 0.01, JSON.stringify(o2));
    assert.equal(mk.st.actions.filter((x) => x === 'order').length - n0, 1, 'sent once');
    assert.equal(mk.users[USER.toLowerCase()].pos.ETH, -0.01);
    // 줄이기 전용으로 닫기
    const c = await ex.market('p2', 'ETH', 'long', 0.01, true, 3500);
    assert.ok(c.qty === 0.01); assert.equal(mk.users[USER.toLowerCase()].pos.ETH, 0);
    await ex.refresh('p2');
    assert.equal(ex.pos('p2').BTC, 0.001); assert.ok(ex.status().seats.p2.bal > 0);
    // 시험 주문: 포지션이 없는 코인 중 가장 싸게 $10 넘는 것
    const sm = await ex.smoke('p2');
    assert.ok(sm.flat && sm.notional >= 10 && sm.coin !== 'BTC', JSON.stringify(sm));
    // 다른 좌석(에이전트 없음)은 주문 못 함
    await assert.rejects(ex.market('p3', 'BTC', 'long', 0.001, false, 100000), /등록되지/);
  } finally { mk.close(); }
});

test('메인넷 주소면 주문·지갑 연결을 막는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlm-'));
  let called = 0;
  const ex = makeHlExec({ rest: 'https://api.hyperliquid.xyz', symbols: SYM }, { dataDir: dir, fetch: async (u, i) => { called++; if (/info/.test(u)) return { status: 200, ok: true, text: async () => JSON.stringify({ universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] }) }; throw new Error('should not reach exchange'); } });
  assert.equal(ex.testnet, false);
  ex.setKey('p1', { key: '0x' + '11'.repeat(32), user: USER });
  await assert.rejects(ex.market('p1', 'BTC', 'long', 0.001, false, 100000), /테스트넷 주소가 아니라서/);
  const st = ex.agentStart('p1', USER, '0x1');
  assert.equal((await ex.agentFinish('p1', walletSign(st.typed))).reason, 'mainnet');
});

test('테스트 USDC 나눠 주기: 운영자 지갑 서명(usdSend)이 운영자 주소로 복원되고, 메인넷이면 보내지 않는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlf-'));
  const FKEY = '0x' + '33'.repeat(32); const sent = [];
  const ok = (j) => ({ status: 200, ok: true, text: async () => JSON.stringify(j) });
  const ex = makeHlExec({ rest: 'https://api.hyperliquid-testnet.xyz', symbols: SYM }, { dataDir: dir, fetch: async (u, i) => {
    const b = JSON.parse(i.body);
    if (/exchange/.test(u)) { sent.push(b); return ok({ status: 'ok', response: { type: 'default' } }); }
    return ok({ withdrawable: '500', marginSummary: { accountValue: '500' }, assetPositions: [] });
  } });
  await assert.rejects(ex.fundSeat('p1', 100), /운영자 지갑을 먼저/);
  assert.equal(ex.setFunder(FKEY).ok, true);
  assert.equal(fs.statSync(path.join(dir, 'venue-keys-hl.json')).mode & 0o777, 0o600);
  await assert.rejects(ex.fundSeat('p1', 100), /본 지갑 주소가 없어요/);
  ex.setKey('p1', { key: '0x' + '11'.repeat(32), user: USER });
  await assert.rejects(ex.fundSeat('p1', 0), /금액/);
  assert.equal((await ex.fundSeat('p1', 250)).amount, 250);
  const b = sent[0];
  assert.deepEqual([b.action.type, b.action.destination, b.action.amount, b.action.hyperliquidChain, b.nonce], ['usdSend', USER.toLowerCase(), '250', 'Testnet', b.action.time]);
  const F = [{ name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'time', type: 'uint64' }];
  assert.equal(V.recover(H.userHash(H.userTyped('HyperliquidTransaction:UsdSend', F, b.action)), { r: BigInt(b.signature.r), s: BigInt(b.signature.s), v: b.signature.v }), V.addressOf(FKEY));
  assert.equal(ex.status().funder.bal, 500);
  assert.ok(!JSON.stringify(ex.status()).includes('33333333'));
  // 메인넷 주소면 보내지 않는다
  const em = makeHlExec({ rest: 'https://api.hyperliquid.xyz', symbols: SYM }, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-')), fetch: async () => { throw new Error('should not reach'); } });
  em.setFunder(FKEY); em.setKey('p1', { key: '0x' + '11'.repeat(32), user: USER });
  await assert.rejects(em.fundSeat('p1', 10), /테스트넷 주소가 아니라서/);
});
