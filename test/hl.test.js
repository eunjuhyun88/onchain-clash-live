// node --test · Hyperliquid 서명: 공식 파이썬 SDK 시험 벡터(같은 개인키·같은 행동)와 r·s·v가 같아야 한다
const test = require('node:test');
const assert = require('node:assert');
const H = require('../hl.js');
const V = require('../evm.js');
const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123';
const big = (h) => BigInt(h);
const same = (sig, r, s, v) => { assert.equal(big(sig.r), big(r)); assert.equal(big(sig.s), big(s)); assert.equal(sig.v, v); };
const wire = (o, a) => ({ a, b: o.isBuy, p: H.floatToWire(o.px), s: H.floatToWire(o.sz), r: o.reduce, t: o.t });
const act = (orders) => ({ type: 'order', orders, grouping: 'na' });

test('msgpack: 파이썬 msgpack 규칙(가장 짧은 정수·str8·순서)', () => {
  assert.equal(H.pack({ a: 1 }).toString('hex'), '81a16101');
  assert.equal(H.pack(200).toString('hex'), 'ccc8');
  assert.equal(H.pack(70000).toString('hex'), 'ce00011170');
  assert.equal(H.pack(1677777606040).toString('hex'), 'cf' + (1677777606040).toString(16).padStart(16, '0'));
  assert.equal(H.pack(-1).toString('hex'), 'ff');
  assert.equal(H.pack('x'.repeat(40)).subarray(0, 2).toString('hex'), 'd928');
  assert.equal(H.pack([true, false, null]).toString('hex'), '93c3c2c0');
});

test('SDK 벡터: 실제 주문의 연결 해시(phantom agent)', () => {
  const a = act([wire({ isBuy: true, px: 1670.1, sz: 0.0147, reduce: false, t: { limit: { tif: 'Ioc' } } }, 4)]);
  assert.equal('0x' + H.actionHash(a, null, 1677777606040, null).toString('hex'), '0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908');
});

test('SDK 벡터: L1 행동 서명(dummy, 본넷·테스트넷, 금고 주소)', () => {
  const a = { type: 'dummy', num: 100000000000 };
  same(H.signL1(a, KEY, 0, true), '0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298', '0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8', 27);
  same(H.signL1(a, KEY, 0, false), '0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510', '0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613', 28);
  const vault = '0x1719884eb866cb12b2287399b15f7db5e7d775ea';
  same(H.signL1(a, KEY, 0, true, vault), '0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239', '0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c', 28);
  same(H.signL1(a, KEY, 0, false, vault), '0xe281d2fb5c6e25ca01601f878e4d69c965bb598b88fac58e475dd1f5e56c362b', '0x7ddad27e9a238d045c035bc606349d075d5c5cd00a6cd1da23ab5c39d4ef0f60', 27);
});

test('SDK 벡터: 주문 서명(GTC, 자산 1, 수량 100 @ 100)', () => {
  const a = act([wire({ isBuy: true, px: 100, sz: 100, reduce: false, t: { limit: { tif: 'Gtc' } } }, 1)]);
  same(H.signL1(a, KEY, 0, true), '0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e', '0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e', 28);
  same(H.signL1(a, KEY, 0, false), '0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54', '0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5', 27);
});

test('SDK 벡터: 지갑 서명(UsdSend, 테스트넷 0x66eee) → 같은 형식으로 에이전트 승인', () => {
  const fields = [{ name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'time', type: 'uint64' }];
  const a = { destination: '0x5e9ee1089755c3435139848e47e6635505d5a13a', amount: '1', time: 1687816341423, signatureChainId: '0x66eee', hyperliquidChain: 'Testnet' };
  same(H.signUser('HyperliquidTransaction:UsdSend', fields, a, KEY), '0x637b37dd731507cdd24f46532ca8ba6eec616952c56218baeff04144e4a77073', '0x11a6a24900e6e314136d2592e2f8d502cd89b7c15b198e1bee043c9589f9fad7', 27);
  // 에이전트 승인: 지갑이 서명한 것을 서버가 복원해 본 지갑 주소와 맞춰 본다
  const ap = { type: 'approveAgent', agentAddress: V.addressOf('0x' + '11'.repeat(32)), agentName: 'onchain-clash', nonce: 1765000000000, signatureChainId: '0xa4b1', hyperliquidChain: 'Testnet' };
  const td = H.userTyped('HyperliquidTransaction:ApproveAgent', H.APPROVE_FIELDS, ap);
  assert.equal(td.domain.chainId, 42161); assert.ok(td.types.EIP712Domain);
  const sig = H.signUser('HyperliquidTransaction:ApproveAgent', H.APPROVE_FIELDS, ap, KEY);
  assert.equal(V.recover(H.userHash(td), { r: BigInt(sig.r), s: BigInt(sig.s), v: sig.v }), V.addressOf(KEY));
});

test('숫자 → 거래소 글자, 가격·수량 맞추기', () => {
  assert.equal(H.floatToWire(1670.1), '1670.1'); assert.equal(H.floatToWire(100), '100'); assert.equal(H.floatToWire(0.0147), '0.0147'); assert.equal(H.floatToWire(-0), '0');
  assert.throws(() => H.floatToWire(0.123456789));
  assert.equal(H.pxRound(97123.456, 5), 97123); // 유효숫자 5개
  assert.equal(H.pxRound(1.234567, 0), 1.2346); // 6자리까지지만 유효숫자 5개
  assert.equal(H.pxRound(0.000123456, 0), 0.000123);
  assert.equal(H.szFloor(0.0123456, 4), 0.0123); assert.equal(H.szFloor(1.29999999999, 2), 1.3);
});
