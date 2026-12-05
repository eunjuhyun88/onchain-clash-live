// node --test test/  · 시세 어댑터 검증(거래소에 붙지 않고, 문서·실제 응답 모양으로 만든 메시지로)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('../engine.js');
const { makeFeed, toLevels, quoteLevels } = require('../feeds.js');
const near = (a, b, eps, m) => assert.ok(Math.abs(a - b) < eps, (m || '') + ' got ' + a + ' want ' + b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Variational 공개 통계(metadata/v2/stats)의 실제 응답 한 종목(2026-12-04 XAG-SWAP)
const XAG = { ticker: 'XAG-SWAP', contract_type: 'swap', name: 'Swap on Silver Spot', mark_price: '43.3931', volume_24h: '21845404.389861',
  quotes: { updated_at: '2026-12-04T10:17:34.409768602Z', base: { bid: '43.3507', ask: '43.3741' }, size_1k: { bid: '43.3507', ask: '43.3741' }, size_100k: { bid: '43.3309', ask: '43.3741' }, size_1m: { bid: '43.303', ask: '43.3895' } } };

test('호가 정리: 문자열을 숫자로, 수량 0 빼고, 매도 오름차순·매수 내림차순', () => {
  assert.deepEqual(toLevels([['101', '1'], ['100', '2'], ['102', '0']], 'asks'), [[100, 2], [101, 1]]);
  assert.deepEqual(toLevels([['99', '1'], ['100', '2']], 'bids'), [[100, 2], [99, 1]]);
});

test('Variational 크기별 견적을 한계 가격 단계로 바꾸고, 그 단계로 걸으면 견적과 같은 평균가', () => {
  const a = quoteLevels(XAG.quotes, 'asks'); const b = quoteLevels(XAG.quotes, 'bids');
  assert.equal(a.length, 3); assert.equal(b.length, 3);
  for (let i = 1; i < 3; i++) { assert.ok(a[i][0] >= a[i - 1][0]); assert.ok(b[i][0] <= b[i - 1][0]); }
  const w = E.walk(a, 'buy', { usd: 1000000 }, 43.39);
  near(w.vwap, 43.3895, 1e-9, '$1M 평균 = size_1m 매도 견적');
  const w2 = E.walk(b, 'sell', { usd: 100000 }, 43.39);
  near(w2.vwap, 43.3309, 1e-9, '$100K 평균 = size_100k 매수 견적');
});

test('Aster(바이낸스 형식) 묶음 스트림: 호가 20단계와 마크 가격을 코인별로 받는다', () => {
  const f = makeFeed({ label: 'Aster', type: 'binance', symbols: { BTC: 'BTCUSDT', ASTER: 'ASTERUSDT' } }, {});
  f.handle({ stream: 'btcusdt@depth20@100ms', data: { e: 'depthUpdate', E: 1, T: 1, s: 'BTCUSDT', U: 1, u: 2, pu: 0, b: [['99990.0', '1.5'], ['99980.0', '2']], a: [['100010.0', '0.8'], ['100020.0', '3']] } });
  f.handle({ stream: 'btcusdt@markPrice@1s', data: { e: 'markPriceUpdate', E: 2, s: 'BTCUSDT', p: '100001.25', i: '100000', P: '0', r: '0.0001', T: 0 } });
  f.handle({ stream: 'ethusdt@depth20@100ms', data: { e: 'depthUpdate', s: 'ETHUSDT', b: [['1', '1']], a: [['2', '1']] } });
  assert.deepEqual(f.levels('BTC', 'asks')[0], [100010, 0.8]);
  assert.deepEqual(f.levels('BTC', 'bids')[0], [99990, 1.5]);
  assert.equal(f.mark('BTC'), 100001.25);
  assert.ok(f.age('BTC') < 1000);
  assert.equal(f.age('ASTER'), Infinity, '아직 안 들어온 코인은 늦음');
  assert.deepEqual(f.levels('ETH', 'asks'), [], '설정에 없는 코인은 무시');
});

test('Variational 응답 전체를 넣으면 설정한 종목만 골라 호가와 마크 가격을 채운다', () => {
  const f = makeFeed({ label: 'Variational', type: 'variational', url: 'x', symbols: { XAG: 'XAG-SWAP', BTC: 'BTC-PERP' } }, {});
  const n = f.handle({ total_volume_24h: '1', num_markets: 2, listings: [XAG, { ticker: 'DOGE-PERP', mark_price: '0.2' }] });
  assert.equal(n, 1);
  assert.equal(f.mark('XAG'), 43.3931);
  assert.equal(f.levels('XAG', 'asks').length, 3);
  assert.equal(f.age('BTC'), Infinity);
});

test('CCXT(설치했을 때): watchOrderBook으로 받은 호가를 같은 모양으로', async () => {
  let calls = 0;
  class Fake { constructor() {} async watchOrderBook(sym) { calls++; await sleep(20); return { bids: [[99, 2], [98, 1]], asks: [[101, 1], [102, 4]] }; } async close() {} }
  const f = makeFeed({ label: 'Hyperliquid', type: 'ccxt', id: 'hyperliquid', symbols: { BTC: 'BTC/USDC:USDC' } }, { ccxt: { pro: { hyperliquid: Fake } } });
  f.start(); await sleep(120); await f.stop();
  assert.ok(calls >= 2);
  assert.deepEqual(f.levels('BTC', 'asks')[0], [101, 1]);
  assert.equal(f.mark('BTC'), 100, '마크 가격이 없으면 호가 가운데');
  assert.throws(() => makeFeed({ type: 'ccxt', id: 'nope', symbols: { BTC: 'X' } }, { ccxt: { pro: {} } }), /웹소켓 지원이 없어요/);
});

test('녹화 재생: 녹화한 원본 메시지를 같은 간격으로 다시 흘린다', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
  const file = path.join(tmp, 'feed.jsonl'); const t0 = 1796400000000;
  const lines = [];
  for (let i = 0; i < 5; i++) lines.push({ ts: t0 + i * 100, m: { data: { e: 'depthUpdate', s: 'BTCUSDT', b: [[String(99990 + i), '1']], a: [[String(100010 + i), '1']] } } });
  fs.writeFileSync(file, lines.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const f = makeFeed({ label: 'Aster', type: 'binance', symbols: { BTC: 'BTCUSDT' } }, { replay: file });
  f.start(); await sleep(700); f.stop();
  assert.equal(f.levels('BTC', 'asks')[0][0], 100014, '마지막 녹화 메시지까지 반영');
  assert.equal(f.info().at, 5);
});

test('Hyperliquid: 호가(l2Book)·체결·마크·오라클·펀딩(1시간)·24시간을 읽고, 조용한 호가도 연결이 살아 있으면 살아 있는 것으로 본다', () => {
  const v = { label: 'Hyperliquid', type: 'hyperliquid', symbols: { BTC: 'BTC', kPEPE: 'kPEPE' } };
  const f = makeFeed(v, {});
  // 문서의 메시지 모양(WsBook, WsTrade, WsActiveAssetCtx)
  f.handle({ channel: 'l2Book', data: { coin: 'BTC', time: 1, levels: [[{ px: '44500', sz: '1.2', n: 3 }, { px: '44499', sz: '0.5', n: 1 }], [{ px: '44501', sz: '0.7', n: 2 }, { px: '44502', sz: '2', n: 4 }]] } });
  assert.deepEqual(f.levels('BTC', 'bids'), [[44500, 1.2], [44499, 0.5]]);
  assert.deepEqual(f.levels('BTC', 'asks'), [[44501, 0.7], [44502, 2]]);
  f.handle({ channel: 'trades', data: [{ coin: 'BTC', side: 'B', px: '44501', sz: '0.1', time: 5, hash: '0x', tid: 1 }, { coin: 'BTC', side: 'A', px: '44500', sz: '0.2', time: 6, hash: '0x', tid: 2 }] });
  const tr = f.trades('BTC');
  assert.equal(tr.length, 2); assert.equal(tr[0].m, false, 'B: 매수가 체결시킴 → 매수자는 테이커'); assert.equal(tr[1].m, true);
  f.handle({ channel: 'activeAssetCtx', data: { coin: 'BTC', ctx: { markPx: '44500.5', oraclePx: '44490', funding: '0.0000125', prevDayPx: '44000', midPx: '44500.5', dayNtlVlm: '1000000000', dayBaseVlm: '22500', openInterest: '1' } } });
  assert.equal(f.mark('BTC'), 44500.5);
  const mk = f.market('BTC');
  assert.equal(mk.idx, 44490); near(mk.fund.r, 0.0000125, 1e-12); assert.equal(mk.fund.h, 1);
  assert.ok(mk.fund.T > Date.now() && mk.fund.T - Date.now() <= 3600e3, '다음 정각');
  near(mk.d24.pct, (44500.5 / 44000 - 1) * 100, 1e-9); assert.equal(mk.d24.qv, 1e9); assert.equal(mk.d24.vol, 22500);
  assert.ok(f.age('BTC') < 3000); assert.equal(f.age('kPEPE'), Infinity, '아직 소식 없는 코인');
  f.handle({ channel: 'pong' });
  f.handle({ channel: 'l2Book', data: { coin: 'NOPE', levels: [[], []] } });
});

test('차트 봉: Hyperliquid 경기 거래소는 candleSnapshot으로 지난 봉을 받고, 1분보다 짧은 봉은 서버가 만든 봉', async () => {
  const { makeStore, makeKlines } = require('../candles.js');
  const store = makeStore(['BTC', 'kPEPE']);
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 5; i++) store.add('BTC', 44000 + i, 0.1, (now - 5 + i) * 1000);
  const calls = [];
  const fakeFetch = async (url, opt) => {
    calls.push({ url, body: JSON.parse(opt.body) });
    const rows = Array.from({ length: 300 }, (_, i) => ({ t: (now - (300 - i) * 60) * 1000, o: '44000', h: '44100', l: '43900', c: '44050', v: '12.5' }));
    return { ok: true, status: 200, json: async () => rows, text: async () => JSON.stringify(rows) };
  };
  const k = makeKlines({ venue: { type: 'hyperliquid', label: 'Hyperliquid 테스트넷', rest: 'https://api.hyperliquid-testnet.xyz', symbols: { BTC: 'BTC', kPEPE: 'kPEPE' } }, store, fetch: fakeFetch });
  assert.ok(k.sources().includes('venue'));
  const r = await k.get('venue', 'kPEPE', 60, 300);
  assert.equal(r.ok, true); assert.equal(r.src, 'venue'); assert.equal(r.bars.length, 300);
  assert.equal(calls[0].url, 'https://api.hyperliquid-testnet.xyz/info');
  assert.equal(calls[0].body.type, 'candleSnapshot'); assert.equal(calls[0].body.req.coin, 'kPEPE'); assert.equal(calls[0].body.req.interval, '1m');
  const s1 = await k.get('venue', 'BTC', 1, 100);
  assert.equal(s1.src, 'local', '1초 봉은 서버가 만든 봉');
  assert.equal(calls.length, 1, '1초 봉은 거래소에 묻지 않음');
});
