// node --test · 0.5 Aster 테스트넷 체결 어댑터(가짜 거래소로 확인)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { makeExec } = require('../exec.js');
const { makeMock } = require('./mock-aster.js');
const V = require('../evm.js');

const SYM = { BTC: 'BTCUSDT', ETH: 'ETHUSDT', SOL: 'SOLUSDT', ASTER: 'ASTERUSDT' };
const newKey = () => '0x' + crypto.randomBytes(32).toString('hex');

test('키 등록: 주소가 안 맞으면 거절, 저장 파일은 권한 600, 상태에는 개인키가 안 나온다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-ex-'));
  const ex = makeExec({ rest: 'http://127.0.0.1:9', symbols: SYM }, { dataDir: dir });
  const k = newKey();
  assert.equal(ex.setKey('p1', { key: k, signer: '0x' + '1'.repeat(40) }).ok, false);
  assert.equal(ex.setKey('p9', { key: k }).ok, false);
  const r = ex.setKey('p1', { key: k, signer: V.addressOf(k) });
  assert.ok(r.ok);
  const st = fs.statSync(path.join(dir, 'venue-keys.json'));
  assert.equal(st.mode & 0o777, 0o600);
  const s = JSON.stringify(ex.status());
  assert.ok(!s.includes(k.slice(2)), 'private key must not appear in status');
  assert.ok(ex.has('p1') && !ex.has('p2'));
  ex.removeKey('p1');
  assert.ok(!ex.has('p1'));
});

test('메인넷 주소에는 서명 요청을 보내지 않는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-ex-'));
  let called = 0;
  const ex = makeExec({ rest: 'https://fapi.asterdex.com', symbols: SYM }, { dataDir: dir, fetch: async () => { called++; throw new Error('should not fetch'); } });
  ex.setKey('p1', { key: newKey() });
  await assert.rejects(() => ex.refresh('p1'), /테스트넷 주소가 아니라서/);
  assert.equal(called, 0);
});

test('가짜 거래소: 계정 준비 → 시장가(크기 비율) → 결과 없는 응답은 조회로 → 맞추기로 0 → 오류는 한국어로', async () => {
  const m = makeMock({ dual: true });
  const port = await m.listen();
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-ex-'));
    const ex = makeExec({ rest: 'http://127.0.0.1:' + port, symbols: SYM, scale: 0.5, levCap: 10 }, { dataDir: dir });
    const key = newKey(); const addr = V.addressOf(key);
    ex.setKey('p1', { key });
    const st = await ex.prepare('p1');
    assert.ok(st.ready); assert.equal(st.bal, 50000);
    assert.equal(m.acct(addr).dual, false, 'one-way mode set');
    assert.equal(m.acct(addr).lev.BTCUSDT, 10);
    m.setPrice('BTCUSDT', 101000);
    const r = await ex.market('p1', 'BTC', 'long', 0.05);
    assert.equal(r.venueQty, 0.025); assert.equal(r.qty, 0.05);
    assert.ok(Math.abs(r.px - 101010.1) < 0.2, 'fill ' + r.px);
    assert.equal(m.pos(addr, 'BTCUSDT'), 0.025);
    // 결과가 비어 있으면(ACK) 주문 조회로 체결값을 받는다
    m.ack(true);
    const r2 = await ex.market('p1', 'ETH', 'short', 0.2);
    assert.equal(r2.venueQty, 0.1); assert.ok(r2.px > 0);
    m.ack(false);
    // 엔진 쪽 목표가 0이면 거래소 포지션을 닫는다
    await ex.align('p1', 'BTC', 0);
    assert.equal(m.pos(addr, 'BTCUSDT'), 0);
    // 엔진 목표 반대 방향: 먼저 0으로, 다음에 연다
    await ex.align('p1', 'ETH', 0.3);
    assert.equal(m.pos(addr, 'ETHUSDT'), 0);
    await ex.align('p1', 'ETH', 0.3);
    assert.equal(m.pos(addr, 'ETHUSDT'), 0.15);
    // 최소 수량보다 작으면 보내지 않는다
    await assert.rejects(() => ex.market('p1', 'BTC', 'long', 0.0001), /최소 수량/);
    m.fail(-2019, 'Margin is insufficient.');
    await assert.rejects(() => ex.market('p1', 'BTC', 'long', 0.05), /증거금이 모자라요/);
    const s2 = await ex.refresh('p1');
    assert.equal(s2.pos.ETH, 0.15);
    // 좌석 작업은 순서대로(동시에 넣어도 엇갈리지 않음)
    const order = [];
    await Promise.all([ex.lock('p1', async () => { await new Promise((r3) => setTimeout(r3, 30)); order.push(1); }), ex.lock('p1', async () => { order.push(2); })]);
    assert.deepEqual(order, [1, 2]);
  } finally { await m.close(); }
});

test('첫 주문 시험: 가장 작은 금액 코인을 최소 수량으로 사고 바로 팔아 0으로 돌아오고, 포지션이 있는 코인은 건드리지 않는다', async () => {
  const m = makeMock({});
  const port = await m.listen();
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-ex-'));
    const logs = [];
    const ex = makeExec({ rest: 'http://127.0.0.1:' + port, symbols: SYM, scale: 0.5, levCap: 10 }, { dataDir: dir, log: (x) => logs.push(x) });
    await assert.rejects(() => ex.smoke('p2'), /등록한 API 지갑이 없어요/);
    const key = newKey(); const addr = V.addressOf(key);
    ex.setKey('p1', { key });
    await ex.prepare('p1');
    const r = await ex.smoke('p1');
    assert.ok(['SOL', 'ASTER'].includes(r.coin), 'cheapest coin ' + r.coin);
    assert.ok(r.qty * r.open.px >= 5, 'meets min notional ' + r.qty * r.open.px);
    assert.ok(r.close && r.close.px > 0 && r.flat, 'closed flat');
    assert.equal(m.pos(addr, r.symbol), 0);
    assert.ok(r.fee > 0, 'fee read from trades ' + r.fee);
    assert.ok(r.open.ms >= 0 && r.close.ms >= 0);
    assert.ok(logs.some((x) => /시험 주문/.test(x)));
    // 이미 포지션이 있는 코인은 건너뛴다: 거래소에 SOL·ASTER를 열어 두면 다음으로 작은 ETH를 쓴다
    await ex.market('p1', 'SOL', 'long', 0.2);
    await ex.market('p1', 'ASTER', 'long', 20);
    const r2 = await ex.smoke('p1');
    assert.equal(r2.coin, 'ETH');
    assert.ok(Math.abs(m.pos(addr, 'SOLUSDT') - 0.1) < 1e-9, 'SOL left alone');
    // 코인을 정하면 그 코인만, 포지션이 있으면 거절
    await assert.rejects(() => ex.smoke('p1', { coin: 'SOL' }), /시험할 수 없어요/);
  } finally { await m.close(); }
});
