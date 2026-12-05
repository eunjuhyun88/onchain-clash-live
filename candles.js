/* Onchain Clash 차트 봉 · 0.5 (2026-12-05)
   - 경기 거래소 시세로 1초 봉을 서버에서 직접 만든다(최근 3시간). 1초·5초·15초 봉과 REST가 없는 거래소는 이걸 쓴다.
   - 1분 이상은 거래소 REST 봉을 받아 온다: 경기 거래소(Binance 형식 REST, Hyperliquid, RISEx), Binance 선물, Hyperliquid.
     받아 온 봉은 몇 초 동안 기억해 두고 같은 요청을 여러 화면이 보내도 한 번만 가져온다.
   봉 모양: { t: 초, o, h, l, c, v } 오래된 것부터. */
'use strict';

const TF = { 1: null, 5: null, 15: null, 60: '1m', 300: '5m', 900: '15m', 3600: '1h', 14400: '4h' };
const KEEP = 3 * 3600;

function makeStore(coins) {
  const S = {};
  for (const c of coins) S[c] = [];
  // 1초 봉에 가격 하나 넣기. q가 없으면(마크 가격) 거래량 없이 고가·저가·종가만 움직인다.
  function add(c, p, q, tMs) {
    const a = S[c] || (S[c] = []);
    if (!(p > 0)) return;
    const t = Math.floor((tMs || Date.now()) / 1000);
    const last = a[a.length - 1];
    if (last && last.t === t) { last.h = Math.max(last.h, p); last.l = Math.min(last.l, p); last.c = p; last.v += q || 0; return; }
    if (last && t < last.t) return;
    a.push({ t, o: last ? last.c : p, h: Math.max(p, last ? last.c : p), l: Math.min(p, last ? last.c : p), c: p, v: q || 0 });
    if (a.length > KEEP + 60) a.splice(0, a.length - KEEP);
  }
  function bars(c, tf, limit) {
    const a = S[c] || []; const out = [];
    for (const b of a) {
      const t = b.t - (b.t % tf);
      const o = out[out.length - 1];
      if (o && o.t === t) { o.h = Math.max(o.h, b.h); o.l = Math.min(o.l, b.l); o.c = b.c; o.v += b.v; }
      else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
    }
    return out.slice(-(limit || 300));
  }
  // 지난 체결로 앞쪽 봉 채우기(오래된 것부터 { p, q, t(ms) }). 이미 쌓인 봉보다 앞선 것만 쓴다.
  function seed(c, list) {
    const old = S[c] || []; const first = old.length ? old[0].t : Infinity;
    S[c] = [];
    for (const x of list || []) if (Math.floor(x.t / 1000) < first) add(c, x.p, x.q, x.t);
    S[c] = S[c].concat(old).slice(-KEEP);
  }
  // 서버를 다시 켜도 봉이 남게: 파일로 쓰고 읽기. 최근 KEEP초만 되살린다
  function dump() { const o = {}; for (const c of Object.keys(S)) o[c] = S[c].map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]); return o; }
  function restore(o, nowMs) {
    const from = Math.floor((nowMs || Date.now()) / 1000) - KEEP;
    for (const c of Object.keys(S)) {
      const rows = (o && Array.isArray(o[c]) ? o[c] : []).filter((r) => Array.isArray(r) && r[0] >= from && r[4] > 0);
      if (rows.length && !S[c].length) S[c] = rows.map((r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] || 0 }));
    }
  }
  return { add, bars, seed, dump, restore, size: (c) => (S[c] || []).length };
}

const n = (x) => +x;
async function getJSON(url, init, f) {
  const r = await (f || fetch)(url, Object.assign({ signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } }, init || {}));
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// Binance 형식 REST(Aster, Binance 선물): [[열린 시각 ms, o, h, l, c, v, ...], ...]
const binanceRows = (rows) => (Array.isArray(rows) ? rows : []).map((k) => ({ t: Math.floor(k[0] / 1000), o: n(k[1]), h: n(k[2]), l: n(k[3]), c: n(k[4]), v: n(k[5]) })).filter((b) => b.o > 0);

function makeKlines(o) {
  const f = o.fetch || fetch;
  const cache = new Map();
  const srcs = {
    venue: o.venue && o.venue.rest ? { label: o.venue.label, sym: (c) => o.venue.symbols[c], kind: o.venue.type || 'binance' } : null,
    binance: { label: 'Binance', sym: (c) => (o.chart && o.chart.binance && o.chart.binance[c]) || c + 'USDT' },
    hyperliquid: { label: 'Hyperliquid', sym: (c) => (o.chart && o.chart.hyperliquid && o.chart.hyperliquid[c]) || c }
  };
  async function remote(src, coin, tf, limit) {
    const iv = TF[tf];
    if (src === 'venue' && srcs.venue.kind === 'hyperliquid') {
      // Hyperliquid(본넷·테스트넷): /info candleSnapshot. 1분보다 짧은 봉은 없어서 서버가 만든 봉을 써요(get에서)
      const end = Date.now(); const start = end - limit * tf * 1000;
      const rows = await getJSON(o.venue.rest.replace(/\/+$/, '') + '/info', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ type: 'candleSnapshot', req: { coin: srcs.venue.sym(coin), interval: iv, startTime: start, endTime: end } }) }, f);
      return (Array.isArray(rows) ? rows : []).map((k) => ({ t: Math.floor(k.t / 1000), o: n(k.o), h: n(k.h), l: n(k.l), c: n(k.c), v: n(k.v) })).filter((b) => b.o > 0);
    }
    if (src === 'venue' && srcs.venue.kind === 'risex') {
      // RISEx: /v1/markets/id/{id}/trading-view-data (시각·간격은 나노초). 4시간 봉은 없어서 1시간 봉 넷을 묶는다.
      // 거래가 없던 칸은 빠져 있으니 앞 봉 종가로 채운다. 거래가 드문 테스트넷은 설정(candles: "mark")으로 마크 가격 봉을 쓴다
      const step = tf === 14400 ? 3600 : tf;
      const end = Math.floor(Date.now() / 1000); const start = end - limit * tf;
      const ps = o.venue.candles === 'mark' ? '&price_source=PRICE_SOURCE_MARK' : '';
      const url = `${o.venue.rest.replace(/\/+$/, '')}/v1/markets/id/${encodeURIComponent(srcs.venue.sym(coin))}/trading-view-data?interval=${step}000000000&from=${start}000000000&to=${end}000000000${ps}`;
      const j = await getJSON(url, null, f);
      const rows = ((j && j.data && j.data.data) || []).map((k) => ({ t: Math.floor(n(k.time) / 1e9), o: n(k.open), h: n(k.high), l: n(k.low), c: n(k.close), v: n(k.volume) || 0 })).filter((b) => b.o > 0 && b.c > 0).sort((a, b) => a.t - b.t);
      const out = [];
      for (const b of rows) {
        const t = b.t - (b.t % tf); const x = out[out.length - 1];
        if (x && x.t === t) { x.h = Math.max(x.h, b.h); x.l = Math.min(x.l, b.l); x.c = b.c; x.v += b.v; continue; }
        while (out.length && out[out.length - 1].t + tf < t) { const p = out[out.length - 1]; out.push({ t: p.t + tf, o: p.c, h: p.c, l: p.c, c: p.c, v: 0 }); }
        out.push(Object.assign({}, b, { t }));
      }
      const nowT = end - (end % tf);
      while (out.length && out[out.length - 1].t < nowT) { const p = out[out.length - 1]; out.push({ t: p.t + tf, o: p.c, h: p.c, l: p.c, c: p.c, v: 0 }); }
      for (const b of out) { b.h = Math.max(b.h, b.o, b.c); b.l = Math.min(b.l, b.o, b.c); }
      return out.slice(-limit);
    }
    if (src === 'venue') {
      const base = o.venue.rest.replace(/\/+$/, ''); const sym = srcs.venue.sym(coin);
      let lastErr = null;
      for (const v of ['v1', 'v3']) {
        try { return binanceRows(await getJSON(`${base}/fapi/${v}/klines?symbol=${encodeURIComponent(sym)}&interval=${iv}&limit=${limit}`, null, f)); } catch (e) { lastErr = e; }
      }
      throw lastErr;
    }
    if (src === 'binance') return binanceRows(await getJSON(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(srcs.binance.sym(coin))}&interval=${iv}&limit=${limit}`, null, f));
    if (src === 'hyperliquid') {
      const end = Date.now(); const start = end - limit * tf * 1000;
      const rows = await getJSON('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ type: 'candleSnapshot', req: { coin: srcs.hyperliquid.sym(coin), interval: iv, startTime: start, endTime: end } }) }, f);
      return (Array.isArray(rows) ? rows : []).map((k) => ({ t: Math.floor(k.t / 1000), o: n(k.o), h: n(k.h), l: n(k.l), c: n(k.c), v: n(k.v) })).filter((b) => b.o > 0);
    }
    throw new Error('src');
  }
  // 봉 가져오기: 기억해 둔 값이 있으면 그대로, 없으면 한 번만 가져온다
  async function get(src, coin, tf, limit) {
    tf = TF[tf] !== undefined ? +tf : 60;
    limit = Math.max(30, Math.min(1000, +limit || 300));
    if (!srcs[src]) src = 'local';
    if (src === 'local' || !TF[tf]) {
      if (src !== 'venue' && src !== 'local') return { ok: false, reason: 'tf', note: '1분보다 짧은 봉은 경기 거래소 차트에서만 볼 수 있어요' };
      return { ok: true, src: 'local', tf, bars: o.store.bars(coin, tf, limit) };
    }
    const key = src + '|' + coin + '|' + tf + '|' + limit;
    // 못 받았을 때: 경기 거래소는 서버가 만든 봉으로, 다른 곳은 이유를 알려 준다(10초 동안 다시 묻지 않음)
    const fallback = (msg) => (src === 'venue'
      ? { ok: true, src: 'local', tf, bars: o.store.bars(coin, tf, limit), note: '거래소 봉을 못 받아 서버가 만든 봉을 보여 줘요' }
      : { ok: false, reason: 'remote', note: srcs[src].label + ' 봉을 받지 못했어요' + (msg ? ' (' + msg + ')' : '') });
    const hit = cache.get(key);
    if (hit && hit.err && Date.now() - hit.at < 10000) return fallback(hit.err);
    // 받아 둔 봉이 있으면 바로 돌려주고(코인을 바꿀 때 기다리지 않게), 4초가 지났으면 뒤에서 새로 받는다.
    // 경기 거래소 봉은 서버가 만든 최근 봉으로 끝부분을 채워 늘 최신으로
    if (hit && hit.bars) {
      if (Date.now() - hit.at >= 4000 && !hit.busy && Date.now() - hit.at < 600000) refresh(key, src, coin, tf, limit, hit);
      if (Date.now() - hit.at < 600000) return { ok: true, src, label: srcs[src].label, tf, bars: src === 'venue' ? mergeLocal(hit.bars, coin, tf, limit) : hit.bars };
    }
    if (hit && hit.p && Date.now() - hit.at < 4000) return hit.p;
    const p = remote(src, coin, tf, limit).then((bars) => { cache.set(key, { at: Date.now(), bars }); return { ok: true, src, label: srcs[src].label, tf, bars }; }, (e) => {
      cache.set(key, { at: Date.now(), err: e.message || 'error' });
      return fallback(e.message);
    });
    cache.set(key, { at: Date.now(), p });
    return p;
  }
  function refresh(key, src, coin, tf, limit, hit) {
    hit.busy = true;
    remote(src, coin, tf, limit).then((bars) => cache.set(key, { at: Date.now(), bars }), () => { hit.busy = false; hit.at = Date.now() - 2000; });
  }
  // 거래소에서 받은 봉 + 서버가 체결로 만든 최근 봉(같은 시각이면 서버 것으로 끝을 갱신)
  function mergeLocal(bars, coin, tf, limit) {
    const loc = o.store.bars(coin, tf, 30) || [];
    if (!loc.length || !bars.length) return bars;
    const out = bars.slice(); const lastT = out[out.length - 1].t;
    for (const b of loc) {
      if (b.t < lastT) continue;
      if (b.t === lastT) { const x = out[out.length - 1]; out[out.length - 1] = { t: x.t, o: x.o, h: Math.max(x.h, b.h), l: Math.min(x.l, b.l), c: b.c, v: Math.max(x.v, b.v) }; }
      else out.push(b);
    }
    return out.slice(-limit);
  }
  return { get, sources: () => Object.keys(srcs).filter((k) => srcs[k]) };
}

module.exports = { makeStore, makeKlines, TF };
