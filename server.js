#!/usr/bin/env node
/* Onchain Clash 현장용 경기 서버 · 0.5 (2026-12-05)
   운영 노트북 한 대 또는 클라우드 샌드박스에서 실행: node server.js   (Node 22 이상, 설치할 것 없음)
   - 거래소 공개 시세·호가·체결을 받아 경기 엔진(engine.js)에 250ms마다 넣고, 모든 화면에 같은 기록을 흘려 준다(SSE).
   - 모든 입력은 data/match-*.jsonl 에 한 줄씩 남는다. 서버가 꺼졌다 켜져도 그 기록으로 그대로 이어 간다.
   - 체결 방식은 경기마다 고른다:
       paper   실제 거래소 호가로 모의 체결(주문·키·자금 없음). 화면이 보낸 가격·시간은 받지 않고 서버가 그 순간 호가를 붙인다.
       testnet Aster 테스트넷에 좌석별 API 지갑으로 실제 주문을 넣고, 거래소가 알려 준 체결가·수량을 기록한다.
               키는 운영 화면에서 등록하면 서버(data/venue-keys.json)에만 남는다. 테스트넷 자금이라 실제 돈은 오가지 않는다.
   옵션: --venue aster|variational|sim|<config의 venues 이름>  --port 8080  --bots(빈 좌석 봇, 모의 체결 리허설)
         --record data/feed.jsonl(Aster 원본 녹화)  --replay data/feed.jsonl [--loop](녹화 재생)
         --follow http://주서버:8080(예비: 기록만 따라 받기)  --resume 파일  --list(종목 이름 보기)
         --online(인터넷에 열 때: 긴 코드, 프록시 뒤 접속자 주소로 잠금)  --fresh(지난 경기 이어 가지 않기)
         --exec-rest URL --exec-feed 이름(테스트넷 주소·시세 바꾸기, 시험용)  상태 확인: GET /api/health
   0.3: 운영 화면 '경기 설정', 경기 중 운영자 아이템, 좌석 링크·코드 재발급·접속 표시.
   0.5: 선수 거래 화면(/player/N), 지정가·익절·손절·부분 청산, 경기별 체결 방식(모의/테스트넷), 테스트넷 계정 관리,
        차트 봉(경기 거래소·Binance·Hyperliquid), 체결 목록·펀딩·24시간 시세. 예전 선수 화면은 /player/N?classic=1 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { monitorEventLoopDelay } = require('perf_hooks');
const os = require('os');
const E = require('./engine.js');
const S = require('./sim.js');
const D = require('./director.js');
const { makeFeed } = require('./feeds.js');
const { makeStore, makeKlines } = require('./candles.js');
const { makeExec } = require('./exec.js');
const { makeHlExec } = require('./exec-hl.js');
const { makeRisexExec } = require('./exec-risex.js');
const { createViewer, fail: vfail, DID_RE, ytLive, MAX_DELAY, makeLimiter } = require('./viewer.js');
const { safeEq, makeTickets, makePool, makeSummary } = require('./live-gate.js');

// ---------- 설정 ----------
const ARGS = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2); const nx = process.argv[i + 1];
  if (nx && !nx.startsWith('--')) { ARGS[k] = nx; i++; } else ARGS[k] = true;
}
const CFG = JSON.parse(fs.readFileSync(ARGS.config || path.join(__dirname, 'config.json'), 'utf8'));
const VENUE_ID = ARGS.venue || CFG.venue;
const V = CFG.venues[VENUE_ID];
if (!V) { console.error('config.json에 없는 거래소예요: ' + VENUE_ID); process.exit(1); }
const PORT = +ARGS.port || CFG.port || 8080;
const DATA = path.resolve(ARGS.data || path.join(__dirname, 'data'));
fs.mkdirSync(DATA, { recursive: true });
const COINS = Object.keys(V.symbols);
// 기록 시각은 한국 시각(서버가 어느 나라에 있든)
const log = (...a) => console.log(new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 19), ...a);
try { fs.writeFileSync(path.join(DATA, 'server.pid'), String(process.pid)); } catch (e) {}

// 테스트넷 체결 설정(config.json의 exec). 시세는 exec.feed 이름의 venues 항목을 쓴다.
// --exec 이름: config.json execs 안의 다른 체결 설정(예: hyperliquid). 없으면 exec
const XSEL = typeof ARGS.exec === 'string' ? ARGS.exec : null;
const XBASE = XSEL ? (CFG.execs || {})[XSEL] : CFG.exec;
if (XSEL && !XBASE) { console.error('config.json execs에 없는 체결 설정이에요: ' + XSEL); process.exit(1); }
const XC = XBASE ? Object.assign({}, XBASE) : null;
if (XC && ARGS['exec-rest']) XC.rest = String(ARGS['exec-rest']);
if (XC && ARGS['exec-feed']) XC.feed = String(ARGS['exec-feed']);
if (XC && ARGS['exec-scale']) XC.scale = +ARGS['exec-scale'];
const EXEC_FEED_ID = XC ? XC.feed || 'asterTestnet' : null;
if (XC && !CFG.venues[EXEC_FEED_ID]) { console.error('exec.feed가 venues에 없어요: ' + EXEC_FEED_ID); process.exit(1); }

// ---------- 코드(운영·심판·좌석) ----------
function newPin(n) {
  const ABC = 'abcdefghjkmnpqrstuvwxyz23456789';
  return ARGS.online ? Array.from({ length: n + 4 }, () => ABC[crypto.randomInt(ABC.length)]).join('') : String(crypto.randomInt(10 ** (n - 1), 10 ** n));
}
function saveCodes(c) {
  fs.writeFileSync(path.join(DATA, 'codes.json'), JSON.stringify(c, null, 2), { mode: 0o600 });
  fs.writeFileSync(path.join(DATA, 'codes.txt'), `심판 코드 ${c.referee}\n` + Object.entries(c.seats).map(([k, v]) => `${k.slice(1)}번 좌석 ${v}`).join('\n') + '\n', { mode: 0o600 });
}
function loadCodes() {
  const f = path.join(DATA, 'codes.json');
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  // 현장 LAN은 외우기 쉬운 숫자, 인터넷에 여는 --online 은 긴 영문·숫자 코드
  const c = { referee: newPin(6), seats: {} };
  for (let i = 1; i <= 8; i++) c.seats['p' + i] = newPin(4);
  saveCodes(c);
  return c;
}

// ---------- 예비 노트북: 주서버 기록을 따라 받기만 ----------
// 기록 묶음에는 번호(from)가 붙어 있다. 빠진 번호는 /api/log로 메우고, 다시 붙을 때는 마지막 번호부터 이어 받는다(Last-Event-ID)
if (ARGS.follow) {
  const base = new URL(ARGS.follow);
  const mod = base.protocol === 'https:' ? require('https') : http;
  let file = null; let mid = null; let have = 0; let busy = false; let cur = null; const queue = [];
  // 주서버가 실시간 줄을 잠가 두었으면 방송 키(BROADCAST_KEY)로 입장권을 받아 붙는다
  let tk = '';
  const tq = (p) => tk ? p + (p.includes('?') ? '&' : '?') + 't=' + encodeURIComponent(tk) : p;
  const ticket = () => new Promise((resolve) => {
    const key = process.env.BROADCAST_KEY; if (!key) return resolve();
    const rq = mod.request(new URL('/api/ticket', base), { method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => { let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; }); r.on('end', () => { try { const j = JSON.parse(b); if (j.ok) tk = j.t; else log('[예비] 입장권 거절 · ' + j.reason); } catch (e) {} resolve(); }); });
    rq.on('error', () => resolve()); rq.end(JSON.stringify({ key }));
  });
  const getJson = (p) => new Promise((resolve, reject) => {
    mod.get(new URL(tq(p), base), (r) => { let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; }); r.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject);
  });
  async function fetchLog(id, from, to) { const out = []; for (let a = from; a < to; a += 2000) { const j = await getJson(`/api/log?id=${id}&from=${a}&to=${Math.min(to, a + 2000)}`); if (!j.ok) throw new Error(j.reason || 'log'); out.push(...j.evs); } return out; }
  const append = (evs) => { if (evs.length) fs.appendFileSync(file, evs.map((x) => JSON.stringify(x)).join('\n') + '\n'); have += evs.length; };
  async function take(d) {
    if (!file || String(d.id) !== String(mid)) return;
    if (d.from > have) append(await fetchLog(mid, have, d.from));
    const skip = have - d.from; if (skip < d.evs.length) append(d.evs.slice(Math.max(0, skip)));
  }
  async function onHello(d) {
    const lg = d.log || await fetchLog(d.id, 0, d.seq);
    mid = d.id; file = path.join(DATA, `mirror-${d.id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ opts: d.opts, id: d.id }) + '\n' + lg.map((x) => JSON.stringify(x)).join('\n') + (lg.length ? '\n' : ''));
    have = lg.length;
    log(`[예비] 경기 ${d.id} 기록 ${have}건 받음 → ${file}`);
  }
  async function drain() {
    if (busy) return; busy = true;
    try { while (queue.length) { const [k, d] = queue.shift(); try { if (k === 'hello') await onHello(d); else await take(Array.isArray(d) ? { id: mid, from: have, evs: d } : d); } catch (e) { log('[예비] 기록 받기 실패 · ' + e.message + ' · 처음부터 다시 받아요'); file = null; if (cur) cur.destroy(); } } } finally { busy = false; }
  }
  const connect = async () => {
    await ticket();
    const headers = file && mid ? { 'last-event-id': `${mid}.${have}` } : {};
    cur = mod.get(new URL(tq('/api/stream?lite=1'), base), { headers }, (res) => {
      if (res.statusCode !== 200) { res.resume(); log('[예비] 주서버가 연결을 거절했어요(' + res.statusCode + ') · BROADCAST_KEY 를 확인해 주세요 · 5초 뒤 다시'); setTimeout(connect, 5000); return; }
      log('[예비] 주서버에 붙었어요 · ' + ARGS.follow);
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (ch) => {
        buf += ch;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(block); const da = /^data: (.*)$/m.exec(block);
          if (!ev || !da) continue;
          if (ev[1] === 'hello' || ev[1] === 'evs' || ev[1] === 'resume') { queue.push([ev[1], JSON.parse(da[1])]); drain(); }
        }
      });
      res.on('end', () => { log('[예비] 주서버 연결이 끊겼어요 · 2초 뒤 다시 붙어요. 주서버가 죽었으면 이 노트북에서 --resume ' + (file || '기록파일') + ' 로 이어서 켜요'); setTimeout(connect, 2000); });
    }).on('error', () => setTimeout(connect, 2000));
  };
  connect();
  return;
}

// ---------- 종목 이름 보기 ----------
if (ARGS.list) {
  (async () => {
    try {
      if (V.type === 'binance') { const r = await fetch((V.rest || 'https://fapi.asterdex.com') + '/fapi/v1/exchangeInfo'); const j = await r.json(); console.log((j.symbols || []).filter((x) => x.status === 'TRADING').map((x) => x.symbol).join(' ')); }
      else if (V.type === 'variational') { const r = await fetch(V.url); const j = await r.json(); console.log((j.listings || []).map((x) => x.ticker).join(' ')); }
      else console.log('이 거래소 종류는 --list 를 지원하지 않아요');
    } catch (e) { console.error('읽지 못했어요: ' + e.message); }
    process.exit(0);
  })();
  return;
}

const CODES = loadCodes();
// 관리자는 운영 코드 대신 아이디·비밀번호로 로그인하고, 바꾼 것은 모두 data/audit.jsonl 에 남는다(admins.js)
const ADMINS = require('./admins').createAdmins({ dir: DATA });
// 운영 화면에서 바꾼 선수 이름(경기 전에만)은 data/names.json 에 남아 다음 경기에도 쓴다
const NAMES_FILE = path.join(DATA, 'names.json');
if (fs.existsSync(NAMES_FILE)) { try { CFG.match.players = JSON.parse(fs.readFileSync(NAMES_FILE, 'utf8')); } catch (e) {} }

// 좌석에 넣은 지갑 주소로 리그 프로필(닉네임·X·스쿼드·리그 순위·수익률)을 가져와 선수 화면과 방송에 띄운다
const LEAGUE_URL = (process.env.LEAGUE_URL || 'https://onchain-clash-league.vercel.app').replace(/\/+$/, '');
const LEAGUE = { at: 0, rows: new Map() };
async function refreshLeague() {
  const get = async (u) => { const r = await fetch(LEAGUE_URL + u, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };
  try {
    const [snap, info] = await Promise.all([get('/snapshot.v1.json'), get('/api/entry').catch(() => ({}))]);
    const sq = new Map(((info && info.squads) || []).map((q) => [q.id, { name: q.name, color: q.color }]));
    const rows = new Map();
    if (!snap.demo) (snap.rows || []).forEach((r, i) => rows.set(String(r.address).toLowerCase(), { nick: r.nick || null, x: r.x || null, squad: sq.get(r.squad) || null, rank: i + 1, of: snap.rows.length, ret: r.chained == null ? null : r.chained, seat: r.seat || null, yt: r.yt || null }));
    LEAGUE.rows = rows; LEAGUE.at = Date.now();
  } catch (e) { log(`[리그] 프로필을 못 가져왔어요: ${e.message}`); }
}
const leagueOf = (addr) => (addr ? Object.assign({ addr }, LEAGUE.rows.get(addr) || {}) : null);

// ---------- 시세(거래소마다 하나씩, 필요할 때 연다) ----------
const feeds = {}; const stores = {}; const klines = {};
// 서버가 만든 봉은 1분마다, 그리고 끌 때 data/candles-<거래소>.json에 남긴다(녹화 재생은 빼고)
const candleFile = (id) => path.join(DATA, 'candles-' + id.replace(/[^\w-]/g, '') + '.json');
function saveCandles() {
  for (const id of Object.keys(stores)) {
    if (id === VENUE_ID && ARGS.replay) continue;
    try { const f = candleFile(id); fs.writeFileSync(f + '.tmp', JSON.stringify(stores[id].dump())); fs.renameSync(f + '.tmp', f); } catch (e) { log('[차트] 봉 저장 실패 · ' + e.message); }
  }
}
setInterval(saveCandles, 60e3).unref();
const tseen = {}; const tAt = {};
function feedFor(id) {
  if (feeds[id]) return feeds[id];
  const v = CFG.venues[id];
  const main = id === VENUE_ID;
  const f = makeFeed(v, { log, record: main && ARGS.record ? path.resolve(ARGS.record) : null, replay: main && ARGS.replay ? path.resolve(ARGS.replay) : null, loop: !!ARGS.loop });
  feeds[id] = f;
  stores[id] = makeStore(Object.keys(v.symbols));
  if (!(main && ARGS.replay)) { try { stores[id].restore(JSON.parse(fs.readFileSync(candleFile(id), 'utf8'))); } catch (e) { /* 처음 켬 */ } }
  klines[id] = makeKlines({ venue: (v.type === 'binance' || v.type === 'hyperliquid' || v.type === 'risex') && v.rest && !(main && ARGS.replay) ? v : null, store: stores[id], chart: CFG.chart });
  tseen[id] = {}; tAt[id] = {};
  f.start();
  if (f.history && !(main && ARGS.replay)) for (const c of Object.keys(v.symbols)) f.history(c).then((l) => stores[id].seed(c, l)).catch((e) => log(`[차트] ${v.label} ${c} 지난 체결을 못 받았어요: ${e.message}`));
  if (!main) log(`[시세] ${v.label} 시세를 열었어요`);
  return f;
}
const mainFeed = feedFor(VENUE_ID);
const exec = XC ? (XC.type === 'hyperliquid' ? makeHlExec : XC.type === 'risex' ? makeRisexExec : makeExec)(XC, { log, dataDir: DATA, allowMainnet: !!ARGS['allow-mainnet-exec'] }) : null;
// 테스트넷 경기 중에는 거래소 연결을 데워 둔다(첫 주문이 TLS 손잡기로 늦지 않게)
setInterval(() => { if (exec && exec.warm && M && M.exec) exec.warm().catch(() => {}); }, 5000).unref();

// 경기 설정(생존전): 운영 화면에서 정한 값은 data/settings.json, 저장한 프리셋은 data/presets.json
const ENV = { coins: COINS, x2Coin: CFG.match.x2Coin, x500Coin: CFG.match.x500Coin, execOk: !!exec };
const SET_FILE = path.join(DATA, 'settings.json');
const PRESET_FILE = path.join(DATA, 'presets.json');
const BASE_SET = Object.assign({}, E.DEFAULTS, { capital: CFG.match.capital || E.DEFAULTS.capital }, CFG.match.settings || {});
let CUR = E.normalizeOpts(BASE_SET, ENV).settings;
if (fs.existsSync(SET_FILE)) { try { const r = E.normalizeOpts(JSON.parse(fs.readFileSync(SET_FILE, 'utf8')), ENV); if (r.ok) CUR = r.settings; } catch (e) {} }
const readPresets = () => { try { return JSON.parse(fs.readFileSync(PRESET_FILE, 'utf8')); } catch (e) { return []; } };
const builtinPresets = () => (CFG.presets || []).map((x) => ({ name: x.name, builtin: true, settings: E.normalizeOpts(x.settings, ENV).settings }));

// ---------- 경기 ----------
let M = null; // { id, opts, s, file, bots, feedId, feed, exec }
let pending = []; // 이번 묶음에 화면으로 보낼 이벤트
let lastFt = 0;
const F = () => (M ? M.feed : mainFeed);
const levels = (coin, side) => F().levels(coin, side);

function apply(ev) {
  const r = E.apply(M.s, ev);
  if (r.ok) { fs.appendFileSync(M.file, JSON.stringify(ev) + '\n'); pending.push(ev); }
  return r;
}

function matchOpts(type, capital) {
  const pr = E.PRESETS[type] || E.PRESETS.survival;
  const names = CFG.match.players || [];
  const sv = type === 'survival' ? E.normalizeOpts(Object.assign({}, CUR, capital ? { capital } : {}), ENV) : null;
  const tn = !!(sv && sv.opts.exec === 'testnet' && exec);
  const fid = tn ? EXEC_FEED_ID : VENUE_ID;
  const vv = CFG.venues[fid]; const feed = feedFor(fid);
  const players = Array.from({ length: sv ? sv.players : pr.n }, (_, i) => {
    const nm = names[i] || ['선수 ' + (i + 1), 'Player ' + (i + 1)];
    const pf = leagueOf(nm[2]);
    return { id: 'p' + (i + 1), name: (pf && pf.nick) || nm[0], en: (pf && pf.nick) || nm[1] || nm[0], pf, team: type === 'allstar' ? (CFG.match.teams || [['불장', 'Bulls'], ['곰장', 'Bears'], ['횡보', 'Crabs'], ['펌핑', 'Pumps']])[i >> 1][0] : null, role: type === 'duel' ? (i ? '크리에이터' : '챌린저') : '' };
  });
  const coins = Object.keys(vv.symbols);
  const prices = {};
  for (const c of coins) { const m = feed.mark(c); if (m > 0) prices[c] = m; }
  const fee = vv.feeRate != null ? vv.feeRate : 0.0002;
  const o = { type, players, prices, coins, startCapital: capital || CFG.match.capital || 100000, feeRate: fee, makerRate: vv.makerRate != null ? vv.makerRate : fee / 2, x2Coin: CFG.match.x2Coin, x500Coin: CFG.match.x500Coin, venue: vv.label, venueEn: vv.labelEn || vv.label, quote: vv.quote || (vv.type === 'hyperliquid' || vv.type === 'variational' || vv.type === 'risex' ? 'USDC' : vv.type === 'bullet' ? 'USD' : 'USDT'), feedId: fid, ft0: Date.now() };
  if (sv) {
    Object.assign(o, sv.opts, { players, prices, feeRate: o.feeRate, makerRate: o.makerRate, venue: o.venue, venueEn: o.venueEn, quote: o.quote, feedId: fid, ft0: o.ft0 });
    o.coins = sv.opts.coins.filter((c) => coins.includes(c));
    o.exec = tn ? 'testnet' : 'paper';
    o.execVenue = tn ? exec.label : null;
    for (const k of Object.keys(prices)) if (!o.coins.includes(k)) delete prices[k];
  }
  return o;
}

function newMatch(type, capital) {
  if (M && (M.s.status === 'running' || M.s.status === 'paused' || M.s.status === 'break')) { apply({ type: 'abort' }); flush(); }
  pending = [];
  const id = Date.now();
  const opts = matchOpts(type, capital);
  const file = path.join(DATA, `match-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ opts, id }) + '\n');
  fs.writeFileSync(path.join(DATA, 'current.json'), JSON.stringify({ file }));
  const fid = opts.feedId || VENUE_ID;
  limSeen.clear(); limHit.clear();
  M = { id, opts, s: E.createMatch(opts), file, feedId: fid, feed: feedFor(fid), exec: opts.exec === 'testnet', bots: ARGS.bots && opts.exec !== 'testnet' ? S.bots(id % 100000, E.createMatch(opts).order) : null };
  lastFt = Math.max(lastFt, opts.ft0);
  log(`[경기] 새 경기 ${E.PRESETS[type] ? E.PRESETS[type].ko : type} · ${opts.players.length}명 · ${opts.venue}${M.exec ? ' · 테스트넷 체결' : ' · 모의 체결'}`);
  flowAttach();
  CAM = D.create(Date.now()); D.quiet(CAM, M.s, Date.now());
  hello();
}

// 기록 파일로 이어서 켜기(서버 재시작·예비 노트북 넘겨받기)
function resume(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x));
  const head = lines.shift();
  const s = E.createMatch(head.opts);
  let n = 0;
  for (const ev of lines) { const r = E.apply(s, ev); if (!r.ok) { log(`[복구] ${n}번째 기록에서 멈춤(${ev.type}: ${r.reason}) · 그 앞까지 이어 가요`); break; } n++; }
  const out = file.includes('match-') ? file : path.join(DATA, `match-${head.id}.jsonl`);
  if (out !== file || n < lines.length) fs.writeFileSync(out, JSON.stringify(head) + '\n' + lines.slice(0, n).map((x) => JSON.stringify(x)).join('\n') + (n ? '\n' : ''));
  fs.writeFileSync(path.join(DATA, 'current.json'), JSON.stringify({ file: out }));
  const fid = head.opts.feedId && CFG.venues[head.opts.feedId] ? head.opts.feedId : VENUE_ID;
  const tn = head.opts.exec === 'testnet';
  if (tn && !exec) log('[복구] 테스트넷 체결 경기인데 config.json에 exec가 없어요. 주문은 막히고 기록은 그대로 보여 줘요');
  M = { id: head.id, opts: head.opts, s, file: out, feedId: fid, feed: feedFor(fid), exec: tn, bots: ARGS.bots && !tn ? S.bots(head.id % 100000, s.order) : null };
  lastFt = Math.max(lastFt, s.ft || 0);
  if (s.status === 'running') { if (E.apply(s, { type: 'pause', why: 'feed' }).ok) fs.appendFileSync(out, JSON.stringify({ type: 'pause', why: 'feed' }) + '\n'); }
  log(`[복구] 경기 ${head.id} 기록 ${n}건으로 이어 가요 · 상태 ${s.status}${s.status === 'paused' ? ' (운영 화면에서 재개를 눌러요)' : ''}`);
  flowAttach();
  CAM = D.create(Date.now()); D.quiet(CAM, M.s, Date.now());
}

// ---------- 테스트넷 체결 ----------
const pend = new Map(); // 진행 중인 거래소 작업(같은 익절·손절·지정가를 두 번 보내지 않게) → 다시 해도 되는 시각
const busyNow = (k) => { const t = pend.get(k); return t != null && (t === 0 || Date.now() < t); };
const venueFail = (e) => ({ ok: false, reason: e && e.code === 'nokey' ? 'venuekey' : 'venue', msg: e && e.message });

// 시장가 진입: 엔진 검사 → 거래소 주문 → 거래소 체결값으로 기록
function venueOrder(ev) {
  const pre = E.precheck(M.s, ev);
  if (!pre.ok) return Promise.resolve(pre);
  if (!exec.has(ev.pid)) return Promise.resolve({ ok: false, reason: 'venuekey' });
  return exec.lock(ev.pid, async () => {
    const pre2 = E.precheck(M.s, ev);
    if (!pre2.ok) return pre2;
    const lv = M.feed.levels(ev.coin, ev.side === 'long' ? 'asks' : 'bids');
    const ref = lv && lv[0] ? lv[0][0] : M.feed.mark(ev.coin);
    if (!(ref > 0)) return { ok: false, reason: 'book' };
    // 명목금액이 넘지 않게 0.3% 여유를 두고 수량을 정한다
    const qty = (pre2.margin * pre2.lev) / (ref * 1.003);
    let r;
    const x0 = performance.now();
    try { r = await exec.market(ev.pid, ev.coin, ev.side, qty, false, ref); } catch (e) { ring(MET.exec, performance.now() - x0); log(`[테스트넷] ${ev.pid} ${ev.coin} 진입 실패 · ${e.message}`); return venueFail(e); }
    ring(MET.exec, performance.now() - x0);
    const full = { type: 'order', pid: ev.pid, coin: ev.coin, side: ev.side, margin: pre2.margin, lev: pre2.lev, t: M.s.t, x: { px: r.px, qty: r.qty, id: r.id } };
    const a = apply(full);
    if (!a.ok) { log(`[테스트넷] 거래소는 체결됐지만 경기 기록이 거절했어요(${a.reason}) · 맞추기로 되돌려요`); return a; }
    log(`[테스트넷] ${ev.pid} ${ev.coin} ${ev.side} ${pre2.lev}x 체결 ${r.px} × ${r.venueQty}`);
    flush();
    return { ok: true, fill: { px: r.px, qty: r.qty, id: r.id } };
  });
}

// 닫기(선수·익절·손절): 거래소에 줄이기 전용 시장가 → 거래소 체결값으로 기록
function venueClose(pid, coin, frac, why) {
  const key = pid + '|' + coin;
  if (busyNow(key)) return Promise.resolve({ ok: false, reason: 'busy' });
  if (!exec.has(pid)) return Promise.resolve({ ok: false, reason: 'venuekey' });
  pend.set(key, 0);
  let failed = false;
  return exec.lock(pid, async () => {
    const pre = E.precheck(M.s, { type: 'close', pid, coin, frac });
    if (!pre.ok) return pre;
    const ps = M.s.players[pid].pos[coin];
    const fullClose = !(frac > 0 && frac < 0.999);
    let qty = fullClose ? ps.qty : ps.qty * frac;
    if (fullClose) { const xp = Math.abs(exec.pos(pid)[coin] || 0) / exec.scale; if (xp > 0 && Math.abs(xp - ps.qty) / ps.qty < 0.01) qty = xp; }
    let r;
    const x0 = performance.now();
    const lvc = M.feed.levels(coin, ps.side === 'long' ? 'bids' : 'asks'); const refc = lvc && lvc[0] ? lvc[0][0] : M.feed.mark(coin);
    try { r = await exec.market(pid, coin, ps.side === 'long' ? 'short' : 'long', qty, true, refc); ring(MET.exec, performance.now() - x0); } catch (e) { ring(MET.exec, performance.now() - x0); failed = true; log(`[테스트넷] ${pid} ${coin} ${why ? (why === 'tp' ? '익절' : '손절') : '닫기'} 실패 · ${e.message}`); return venueFail(e); }
    const ev = { type: 'close', pid, coin, t: M.s.t, x: { px: r.px, qty: r.qty, id: r.id } };
    if (!fullClose) ev.frac = frac;
    if (why) ev.why = why;
    const a = apply(ev);
    if (!a.ok) { log(`[테스트넷] 닫기 체결은 됐지만 경기 기록이 거절했어요(${a.reason}) · 맞추기로 맞춰요`); return a; }
    flush();
    return { ok: true, fill: { px: r.px, qty: r.qty, id: r.id } };
  }).finally(() => { if (failed) pend.set(key, Date.now() + 2000); else pend.delete(key); });
}

// 지정가가 닿았을 때(테스트넷): 그 순간 거래소에 시장가로 넣고 실제 체결값으로 lfill
function venueLimitFill(d) {
  const key = 'L' + d.oid;
  if (busyNow(key) || !exec.has(d.pid)) return;
  pend.set(key, 0);
  let failed = false;
  exec.lock(d.pid, async () => {
    const p = M.s.players[d.pid]; const o = p && p.orders.find((x) => x.oid === d.oid);
    if (!o || M.s.status !== 'running') return;
    const ps = p.pos[o.coin];
    const qty = o.reduce ? Math.min(o.qty, ps ? ps.qty : 0) : o.qty;
    if (!(qty > 0)) return;
    let r;
    try { r = await exec.market(d.pid, o.coin, o.side, qty, !!o.reduce, M.feed.mark(o.coin)); } catch (e) { failed = true; log(`[테스트넷] ${d.pid} 지정가 ${o.coin} 체결 실패 · ${e.message}`); return; }
    const a = apply({ type: 'lfill', pid: d.pid, oid: o.oid, t: M.s.t, x: { px: r.px, qty: r.qty, id: r.id } });
    if (!a.ok) log(`[테스트넷] 지정가 체결 기록 거절(${a.reason}) · 맞추기로 맞춰요`);
    flush();
  }).catch(() => { failed = true; }).finally(() => { if (failed) pend.set(key, Date.now() + 2000); else pend.delete(key); });
}

// 맞추기: 엔진이 먼저 바뀐 것(강제청산·라운드 정산·취소권·새 경기)을 거래소 포지션에 옮긴다.
// 테스트넷 경기에 있는 좌석은 엔진 포지션, 나머지는 0이 목표. 좌석 작업이 진행 중이면 건너뛴다.
const rec = {};
let recAt = 0;
function reconcile() {
  if (!exec || !M) return;
  const now = Date.now();
  if (now - recAt < 1000) return;
  recAt = now;
  for (let i = 1; i <= 8; i++) {
    const k = 'p' + i;
    if (!exec.has(k)) continue;
    const st = rec[k] || (rec[k] = { next: 0, fails: 0, refreshAt: 0, err: null });
    if (now < st.next) continue;
    const every = M.exec ? 5000 : 15000;
    const job = exec.tryLock(k, async () => {
      if (Date.now() - st.refreshAt > every) { await exec.refresh(k); st.refreshAt = Date.now(); }
      const p = M.exec ? M.s.players[k] : null;
      for (const c of exec.coins) {
        const ps = p && p.pos[c];
        await exec.align(k, c, ps ? ps.qty * (ps.side === 'long' ? 1 : -1) : 0);
      }
      st.fails = 0; st.err = null;
    });
    if (job) job.catch((e) => {
      st.fails++; st.err = e.message; st.next = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(st.fails, 5));
      st.refreshAt = 0;
      if (st.fails <= 2 || st.fails % 10 === 0) log(`[테스트넷] ${i}번 좌석 맞추기 실패(${st.fails}번째) · ${e.message}`);
    });
  }
}

// ---------- 지정가 체결 확인 ----------
// 주문마다 '걸린 뒤 들어온 체결'만 본다(걸기 전 체결로 채워지는 일이 없게). 체결 목록이 없는 거래소는 마크 가격.
const limSeen = new Map(); const limHit = new Map();
function limRange(o) {
  const f = M.feed;
  if (limHit.has(o.oid)) { const at = limHit.get(o.oid); return { lo: at, hi: at }; }
  if (!f.trades || !f.lastSeq) return null;
  if (!limSeen.has(o.oid)) { limSeen.set(o.oid, f.lastSeq(o.coin)); return { none: true }; }
  const tr = f.trades(o.coin, limSeen.get(o.oid));
  if (!tr.length) return f.lastSeq(o.coin) ? { none: true } : null;
  limSeen.set(o.oid, tr[tr.length - 1].i);
  let lo = Infinity; let hi = -Infinity;
  for (const t of tr) { if (t.p < lo) lo = t.p; if (t.p > hi) hi = t.p; }
  // 한 번 닿은 주문은 체결될 때까지 닿은 것으로 둔다(테스트넷 주문이 실패해 다시 할 때)
  if (o.side === 'long' ? lo <= o.px : hi >= o.px) limHit.set(o.oid, o.side === 'long' ? lo : hi);
  return { lo, hi };
}
function limPlaced(pid, coin) {
  const p = M.s.players[pid]; const o = p && p.orders[p.orders.length - 1];
  if (o && o.coin === coin && M.feed.lastSeq) limSeen.set(o.oid, M.feed.lastSeq(coin));
}

// ---------- 250ms 시계 ----------
let lastT = Date.now();
let tradeBuf = {};
function feedTrades() {
  // 열린 모든 시세: 체결로 1초 봉을 만들고, 체결이 뜸하면 마크 가격으로 이어 간다
  const now = Date.now();
  for (const id of Object.keys(feeds)) {
    const f = feeds[id]; const st = stores[id];
    for (const c of Object.keys(CFG.venues[id].symbols)) {
      const tr = f.trades ? f.trades(c, tseen[id][c] || 0) : [];
      if (tr.length) {
        tseen[id][c] = tr[tr.length - 1].i; tAt[id][c] = now;
        for (const x of tr) st.add(c, x.p, x.q, x.t);
        if (M && M.feedId === id) (tradeBuf[c] = tradeBuf[c] || []).push(...tr.map((x) => [x.p, +x.q.toPrecision(6), x.m ? 1 : 0, x.t]));
      } else if (!tAt[id][c] || now - tAt[id][c] > 2000) {
        const m = f.mark(c);
        if (m > 0 && f.age(c) < 5000) st.add(c, m, 0, now);
      }
    }
  }
}
function loop() {
  const t = Date.now(); const dt = Math.min(2000, t - lastT); lastT = t;
  feedTrades();
  if (!M) return;
  const s = M.s; const feed = M.feed;
  const cs = s.cfg.coins;
  const ages = feed.ages();
  const worst = Math.max(...cs.map((c) => (ages[c] != null ? ages[c] : 99999)));
  if (s.status === 'running' && worst > 10000) { apply({ type: 'pause', why: 'feed' }); log('[시세] 10초 넘게 안 들어와 경기 시계를 멈췄어요'); }
  if (s.status === 'running' || s.status === 'setup' || s.status === 'break') {
    const px = {};
    for (const c of cs) if (ages[c] <= 3000) { const m = feed.mark(c); if (m > 0) px[c] = m; }
    lastFt = Math.max(lastFt + 1, t);
    if (Object.keys(px).length || s.status === 'running') apply({ type: 'tick', t: s.status === 'running' ? s.t + dt : s.t, px, ft: lastFt });
  }
  if (s.status === 'running') {
    // 익절·손절: 닿으면 시장가로 닫는다
    for (const d of E.tpslDue(s)) {
      if (M.exec) { venueClose(d.pid, d.coin, 1, d.why); continue; }
      if (ages[d.coin] > 3000) continue;
      const ev = { type: 'close', pid: d.pid, coin: d.coin, why: d.why, t: s.t };
      E.attachBook(s, ev, levels);
      const r = apply(ev);
      if (r.ok) log(`[${d.why === 'tp' ? '익절' : '손절'}] ${d.pid} ${d.coin}`);
    }
    // 지정가: 맞지 않게 된 주문은 거두고, 가격이 닿은 주문은 체결
    const due = E.ordersDue(s, limRange);
    for (const d of due.drop) apply({ type: 'cancel', pid: d.pid, oid: d.oid, why: d.why });
    for (const d of due.fills) {
      if (M.exec) { venueLimitFill(d); continue; }
      const r = apply({ type: 'lfill', pid: d.pid, oid: d.oid, at: d.at });
      if (r.ok) log(`[지정가] ${d.pid} ${d.coin} 체결`);
    }
  }
  if (M.bots && M.s.status === 'running') {
    for (const a of S.decide(E, M.s, M.bots)) {
      if (ages[a.coin] > 3000 && (a.type === 'order' || a.type === 'close')) continue;
      a.t = M.s.t;
      E.attachBook(M.s, a, levels);
      apply(a);
    }
  }
  flowTick();
  reconcile();
  flush();
  if (D.tick(E, M.s, CAM, Date.now())) camSend();
}

// ---------- 화면으로 흘려 보내기(SSE) ----------
const clients = new Set();
const seatConns = {}; // 좌석별 열린 화면 수(접속 표시용, 코드 없음)
const lastAct = {}; // 좌석별 마지막 입력 시각
// 좌석별 접속 수·마지막 입력·왕복(핑)·실시간 줄 지연(화면이 /api/ping으로 알려 준 값)
function presence() {
  const o = {}; const now = Date.now();
  for (let i = 1; i <= 8; i++) { const k = 'p' + i; o[k] = { n: seatConns[k] || 0, ago: lastAct[k] ? Math.round((now - lastAct[k]) / 1000) : null }; }
  const at = {};
  for (const c of clients) if (c.seat && o[c.seat] && c.pingAt && now - c.pingAt < 20000 && (!at[c.seat] || c.pingAt > at[c.seat])) { at[c.seat] = c.pingAt; o[c.seat].rtt = c.rtt; o[c.seat].lag = c.lag; }
  return o;
}
// 받아 가지 못해 쌓이는 화면은 끊는다(다시 붙으면 마지막 번호부터 이어 받는다). 한 화면이 서버 메모리를 다 먹지 않게
const SSE_MAX_BUF = 4 * 1024 * 1024;
const NET = { drops: 0, resumes: 0, hellos: 0, logReqs: 0, dups: 0 };
function sseRaw(res, event, str, id) {
  if (res.destroyed) return;
  if (res.writableLength > SSE_MAX_BUF) { NET.drops++; log(`[연결] 받지 못하고 쌓인 화면 하나를 끊었어요(${Math.round(res.writableLength / 1e6)}MB) · 다시 붙으면 이어 받아요`); try { res.destroy(); } catch (e) {} return; }
  try { res.write((id ? 'id: ' + id + '\n' : '') + 'event: ' + event + '\ndata: ' + str + '\n\n'); } catch (e) {}
}
function sse(res, event, data, id) { sseRaw(res, event, JSON.stringify(data), id); }
// 화면마다 보는 코인만 보낸다: 선수 거래 화면은 ?book=코인으로 열고 코인을 바꾸면 /api/watch. 보는 코인이 없는 화면(운영·방송·예전 화면)은 모든 코인.
// 같은 내용은 한 번만 글로 바꿔 여러 화면에 보낸다.
function pick(o, w) { if (!w) return o; const r = {}; if (o[w] !== undefined) r[w] = o[w]; return r; }
function sendPicked(event, o) {
  const cache = new Map();
  for (const c of clients) {
    if (c.lite) continue;
    const k = c.watch || '*'; let str = cache.get(k);
    if (str === undefined) { str = JSON.stringify(pick(o, c.watch)); cache.set(k, str); }
    if (c.watch && str === '{}') continue;
    sseRaw(c, event, str);
  }
}
// 기록 묶음에는 경기 번호(id)와 첫 기록의 번호(from)를 붙인다. 화면은 번호로 겹친 것을 거르고 빠진 것을 메운다.
// SSE id(경기.다음 번호)를 같이 보내서, 끊겼다 다시 붙는 화면은 Last-Event-ID로 빠진 것만 받는다
function flush() {
  if (!pending.length) return;
  const evs = pending; pending = [];
  if (!M) return;
  const n = M.s.log.length;
  const str = JSON.stringify({ id: M.id, from: n - evs.length, w: Date.now(), evs });
  const eid = M.id + '.' + n;
  for (const c of clients) sseRaw(c, 'evs', str, eid);
}
// 처음 붙는 화면: 기록이 길면 싣지 않고, 화면이 /api/log로 나눠(압축해서) 받는다
const HELLO_INLINE = +ARGS['hello-inline'] > 0 ? +ARGS['hello-inline'] : 1500; // 시험용으로 --hello-inline 숫자
function helloData() {
  const n = M.s.log.length;
  const d = { id: M.id, seq: n, opts: M.opts, venue: M.opts.venue || V.label, exec: M.exec ? { label: exec ? exec.label : 'Aster 테스트넷', scale: exec ? exec.scale : 1 } : null, server: E.VERSION, flow: flowPub(), theme: themeOf(M.feedId), skin: SKIN.id, skinAt: SKIN.at, cam: camPub(), viewer: VIEW.pub() };
  if (n <= HELLO_INLINE) d.log = M.s.log;
  return d;
}
function hello(res) {
  const str = JSON.stringify(helloData()); const eid = M.id + '.' + M.s.log.length;
  if (res) { NET.hellos++; sseRaw(res, 'hello', str, eid); } else for (const c of clients) { NET.hellos++; sseRaw(c, 'hello', str, eid); }
}
const coinsNow = () => (M ? M.s.cfg.coins : COINS);
// 선수 화면 색: 경기 거래소 분위기(로고 없이 색만). config venues.X.theme / themeVars
const themeOf = (fid) => { const v = CFG.venues[fid] || {}; const vars = {}; for (const [k, x] of Object.entries(v.themeVars || {})) if (/^--[a-z0-9-]{1,24}$/.test(k) && /^[#a-zA-Z0-9(),.% -]{1,40}$/.test(String(x))) vars[k] = String(x); return { id: /^[a-z0-9]{1,20}$/.test(v.theme || '') ? v.theme : 'nouns', label: v.label || '', vars }; };
function bookSnap() { const o = {}; const f = F(); for (const c of coinsNow()) o[c] = { asks: (f.levels(c, 'asks') || []).slice(0, 15), bids: (f.levels(c, 'bids') || []).slice(0, 15) }; return o; }
function mktSnap() {
  const o = {}; const f = F();
  for (const c of coinsNow()) { const m = f.market ? f.market(c) : null; o[c] = Object.assign({ mark: f.mark(c) }, m || {}); }
  return o;
}
function recentTrades() { const o = {}; const f = F(); if (!f.trades) return o; for (const c of coinsNow()) o[c] = f.trades(c).slice(-40).map((x) => [x.p, +x.q.toPrecision(6), x.m ? 1 : 0, x.t]); return o; }
setInterval(() => { if (clients.size) { const pr = presence(); for (const c of clients) sse(c, 'presence', pr); } }, 2000);
// 호가: 0.1초마다, 바뀐 화면에만 보낸다. 코인 하나를 보는 선수 화면은 그 코인만, 전부 보는 예전 화면은 0.3초마다.
// 체결 줄도 같이 0.1초마다(예전에는 0.25초)
let bookTick = 0;
setInterval(() => {
  if (!clients.size) return;
  bookTick++;
  feedTrades();
  const f = F(); const one = new Map(); let all = null;
  const strOf = (coin) => { let x = one.get(coin); if (x === undefined) { x = JSON.stringify({ [coin]: { asks: (f.levels(coin, 'asks') || []).slice(0, 15), bids: (f.levels(coin, 'bids') || []).slice(0, 15) } }); one.set(coin, x); } return x; };
  for (const c of clients) {
    if (c.lite) continue;
    let x;
    if (c.watch) x = strOf(c.watch);
    else { if (bookTick % 3) continue; if (all === null) all = JSON.stringify(bookSnap()); x = all; }
    if (x === c.lastBook) continue;
    c.lastBook = x; sseRaw(c, 'book', x);
  }
  if (Object.keys(tradeBuf).length) { const tb = tradeBuf; tradeBuf = {}; sendPicked('trades', tb); }
}, 100);
setInterval(() => { if (clients.size) { const m = JSON.stringify(mktSnap()); for (const c of clients) if (!c.lite) sseRaw(c, 'mkt', m); } }, 1000);
setInterval(() => { const f = F(); const d = { age: f.ages(), venue: M ? M.opts.venue : V.label, info: f.info ? f.info() : null }; for (const c of clients) sse(c, 'feed', d); }, 1000);

// ---------- 방송 연출: 서버가 장면을 정하고 모든 방송 화면이 따라간다 ----------
let CAM = D.create(Date.now());
const camPub = () => Object.assign(D.pub(CAM), { now: Date.now() });
function camSend() { const x = JSON.stringify(camPub()); for (const c of clients) sseRaw(c, 'cam', x); }
const CAM_KINDS = new Set(['auto', 'step', ...D.SCENES]);
function camEv(w, ev) {
  if (w.role !== 'admin') return { ok: false, reason: 'role' };
  const kind = String(ev.kind || '');
  if (!CAM_KINDS.has(kind)) return { ok: false, reason: 'cam' };
  if (ev.target && !M.s.players[ev.target]) return { ok: false, reason: 'target' };
  D.pick(E, M.s, CAM, { scene: kind, pid: ev.target || null, step: +ev.n || 0 }, Date.now());
  camSend();
  log(`[방송] 장면 · ${kind}${ev.target ? ' ' + ev.target : ''}`);
  return { ok: true };
}

// ---------- 지표: 주문 처리 시간, 거래소 왕복, 서버가 밀린 정도(이벤트 루프 지연) ----------
const MET = { act: [], exec: [] };
function ring(a, v) { a.push(v); if (a.length > 2000) a.splice(0, a.length - 2000); }
function pstat(a) {
  if (!a.length) return null;
  const x = [...a].sort((p, q) => p - q); const at = (k) => +x[Math.min(x.length - 1, Math.floor(k * x.length))].toFixed(2);
  return { n: a.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: +x[x.length - 1].toFixed(2) };
}
const LOOP = monitorEventLoopDelay({ resolution: 10 }); LOOP.enable();
let loopLast = null; // 지난 30초
// 재는 간격(10ms)이 값에 같이 들어 있어서 뺀다 → 실제로 밀린 시간
const loopNow = () => { const x = (v) => Math.max(0, +(v / 1e6 - 10).toFixed(1)); return { p50: x(LOOP.percentile(50)), p99: x(LOOP.percentile(99)), max: x(LOOP.max) }; };
setInterval(() => { loopLast = loopNow(); LOOP.reset(); }, 30000).unref();

// ---------- 누가 무엇을 할 수 있나 ----------
const CAS_EV = new Set(['start', 'pause', 'resume', 'next', 'end', 'abort']);
const PLAYER_EV = new Set(['order', 'close', 'limit', 'cancel', 'tpsl', 'undo', 'ban']);
const ADMIN_EV = new Set(['config', 'toggle', 'x2coin', 'x500coin', 'capital', 'grant', 'vote', 'start', 'pause', 'resume', 'next', 'end', 'abort', 'x2', 'item', 'order', 'close', 'limit', 'cancel', 'tpsl', 'undo', 'ban']);
const KEYS = ['type', 'pid', 'coin', 'side', 'margin', 'lev', 'target', 'ranks', 'item', 'n', 'ev', 'on', 'minutes', 'baseLev', 'amount', 'kind', 'mult', 'sec', 'frac', 'tp', 'sl', 'px', 'reduce', 'oid', 'at'];
function clean(ev) {
  const o = {};
  for (const k of KEYS) if (ev[k] != null && ev[k] !== '') o[k] = ev[k];
  for (const k of ['margin', 'lev', 'n', 'minutes', 'baseLev', 'amount', 'mult', 'sec', 'frac', 'tp', 'sl', 'px', 'at']) if (o[k] != null) { o[k] = Number(o[k]); if (!isFinite(o[k])) delete o[k]; }
  if (o.ranks) o.ranks = Array.isArray(o.ranks) ? o.ranks.slice(0, 3).map(String) : [];
  for (const k of ['type', 'pid', 'coin', 'side', 'target', 'item', 'ev', 'kind']) if (o[k] != null) o[k] = String(o[k]).slice(0, 24);
  if (o.on != null) o.on = !!o.on;
  if (o.reduce != null) o.reduce = !!o.reduce;
  if (o.oid != null) o.oid = o.oid === 'all' ? 'all' : Number(o.oid);
  return o;
}
// 코드를 5분 안에 20번 넘게 틀린 주소는 5분 동안 막는다
const misses = {};
// 접속한 사람의 주소. 클라우드에서는 앞단 프록시가 모든 요청을 대신 보내서 소켓 주소가 전부 같아요.
// --online 에서는 프록시가 붙여 주는 진짜 주소를 쓰고, 그 값이 없으면 잠금을 걸지 않아요(온라인 코드는 8~10자라 대입이 안 돼요).
function clientIp(req) {
  const peer = req.socket.remoteAddress || '';
  if (!ARGS.online) return peer;
  const h = req.headers;
  const v = String(h['x-vercel-forwarded-for'] || h['x-real-ip'] || h['x-forwarded-for'] || '').split(',')[0].trim();
  return v ? v.slice(0, 64) : null;
}
function who(code, seat, ip) {
  code = String(code || '');
  const t = Date.now(); const m = ip === null ? [] : (misses[ip] || (misses[ip] = []));
  while (m.length && t - m[0] > 300000) m.shift();
  if (m.length > 20) return { role: 'locked' };
  const a = code ? ADMINS.session(code) : null;
  if (a) return { role: 'admin', admin: a };
  if (seat && CODES.seats[seat] && code === CODES.seats[seat]) return { role: 'player', pid: seat };
  m.push(t);
  return null;
}
const bucket = {};
function tooFast(key) { const t = Date.now(); const b = (bucket[key] = (bucket[key] || []).filter((x) => t - x < 1000)); b.push(t); return b.length > 8; }

// 같은 주문을 두 번 넣지 않게: 화면이 누를 때마다 만든 번호(cid). 답을 못 받아 다시 보내도 처음 결과를 돌려준다(2분 기억)
const CIDS = new Map();
setInterval(() => { const t = Date.now(); for (const [k, v] of CIDS) if (t - v.at > 120000) CIDS.delete(k); }, 30000).unref();
async function act(body, ip) {
  const w = who(body.code, body.seat, ip);
  if (!w) return { ok: false, reason: 'code' };
  if (w.role === 'locked') return { ok: false, reason: 'locked' };
  const cid = typeof body.cid === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(body.cid) ? body.cid : null;
  if (w.role === 'admin') return auditAct(w, body, cid);
  if (!cid) return actAs(w, body);
  const k = (w.pid || w.role) + '|' + cid;
  const hit = CIDS.get(k);
  if (hit) { NET.dups++; return Object.assign({}, await hit.p, { dup: true }); }
  const pr = actAs(w, body);
  CIDS.set(k, { at: Date.now(), p: pr });
  if (CIDS.size > 5000) CIDS.delete(CIDS.keys().next().value);
  return pr;
}
// 관리자가 보낸 경기 조작은 결과와 함께 감사 기록에 남긴다(같은 cid 재전송은 처음 결과만)
async function auditAct(w, body, cid) {
  const k = 'admin|' + cid;
  const hit = cid && CIDS.get(k);
  if (hit) { NET.dups++; return Object.assign({}, await hit.p, { dup: true }); }
  const pr = actAs(w, body).then((r) => { ADMINS.audit(w.admin, 'act', { ev: clean(body.ev || {}), match: M ? M.id : null, ok: !!r.ok, reason: r.reason || null }); return r; }, (e) => { ADMINS.audit(w.admin, 'act', { ev: clean(body.ev || {}), match: M ? M.id : null, ok: false, reason: 'error' }); throw e; });
  if (cid) CIDS.set(k, { at: Date.now(), p: pr });
  return pr;
}
// 답에 그 사이 생긴 기록을 같이 싣는다: 실시간 줄이 앞단 프록시에서 늦게 와도 화면이 바로 바뀌게(겹친 것은 화면이 번호로 거른다)
function withDelta(r, b) {
  const o = Object.assign({}, r);
  if (!M) return o;
  const n = M.s.log.length; const have = Math.floor(+b.have);
  if (String(b.mid) === String(M.id) && have >= 0 && have <= n) {
    if (n - have <= 400) o.d = { id: M.id, from: have, w: Date.now(), evs: M.s.log.slice(have) };
    else o.behind = true;
  }
  o.seq = n;
  return o;
}
async function actAs(w, body) {
  const ev = clean(body.ev || {});
  if (ev.type === 'skin') { if (tooFast(w.pid || 'admin')) return { ok: false, reason: 'slow' }; return skinEv(w, ev); }
  if (!M) return { ok: false, reason: 'status' };
  if (ev.type === 'ready' || ev.type === 'flow') { if (tooFast(w.pid || 'admin')) return { ok: false, reason: 'slow' }; return flowEv(w, ev); }
  if (ev.type === 'cam') { if (tooFast(w.pid || 'admin')) return { ok: false, reason: 'slow' }; return camEv(w, ev); }
  if (w.role === 'player') { if (!PLAYER_EV.has(ev.type)) return { ok: false, reason: 'role' }; ev.pid = w.pid; if (M.bots && M.bots.b[w.pid]) M.bots.b[w.pid].human = true; }
  else if (!ADMIN_EV.has(ev.type)) return { ok: false, reason: 'role' };
  // 운영자 두 명이 같은 화면을 보고 동시에 눌러도 한 번만: 화면이 본 상태(expect)와 지금이 다르면 거절
  if (w.role === 'admin' && CAS_EV.has(ev.type) && body.expect && typeof body.expect === 'object') {
    const x = body.expect;
    if ((x.status != null && String(x.status) !== M.s.status) || (x.round != null && +x.round !== M.s.round)) return { ok: false, reason: 'stale', status: M.s.status, round: M.s.round };
  }
  if (tooFast(w.pid || 'admin')) return { ok: false, reason: 'slow' };
  const cs = M.s.cfg.coins;
  if (ev.type === 'order' || ev.type === 'close' || ev.type === 'limit') {
    if (!cs.includes(ev.coin)) return { ok: false, reason: 'coin' };
    if (M.feed.age(ev.coin) > 3000) return { ok: false, reason: 'stale' };
  }
  // 주문과 같이 보낸 익절·손절은 체결 뒤에 따로 건다
  const tp = ev.type === 'order' ? ev.tp : null; const sl = ev.type === 'order' ? ev.sl : null;
  if (ev.type === 'order') { delete ev.tp; delete ev.sl; }
  let r;
  if (M.exec && (ev.type === 'order' || ev.type === 'close')) {
    if (!exec) return { ok: false, reason: 'venue', msg: '이 서버에는 테스트넷 체결 설정이 없어요' };
    r = ev.type === 'order' ? await venueOrder(ev) : await venueClose(ev.pid, ev.coin, ev.frac != null ? ev.frac : 1, null);
  } else {
    if (ev.type === 'order' || ev.type === 'close') {
      E.attachBook(M.s, ev, levels);
      if (!ev.ob && (ev.type === 'order' || (M.s.players[ev.pid] && M.s.players[ev.pid].pos[ev.coin]))) return { ok: false, reason: 'book' };
    }
    if (ev.type === 'limit') E.attachBook(M.s, ev, levels);
    if (ev.type === 'close') delete ev.why;
    ev.t = M.s.t;
    r = apply(ev);
    if (r.ok && ev.type === 'limit') limPlaced(ev.pid, ev.coin);
  }
  if (r.ok && (tp || sl)) {
    const t2 = apply({ type: 'tpsl', pid: ev.pid, coin: ev.coin, tp: tp || null, sl: sl || null });
    if (!t2.ok) r = Object.assign({}, r, { warn: t2.reason });
  }
  if (r.ok && w.role === 'player') lastAct[w.pid] = Date.now();
  if (r.ok) { log(`[입력] ${w.role === 'admin' ? '운영' : ev.pid} ${ev.type}${ev.kind ? ' ' + ev.kind : ''}${ev.coin ? ' ' + ev.coin : ''}${ev.side ? ' ' + ev.side : ''}${ev.lev ? ' ' + ev.lev + 'x' : ''}${ev.px ? ' @' + ev.px : ''}`); flush(); }
  return { ok: r.ok, reason: r.reason, msg: r.msg, warn: r.warn, fill: r.fill };
}

// ---------- 경기 진행: 준비 확인 · 예약 시작 · 라운드 사이 자동 ----------
// 점수와 상관없는 운영 정보라 엔진 기록에는 넣지 않는다. 서버 시계로 때가 되면 시작·다음 라운드 이벤트를 넣는다
const FLOW_FILE = path.join(DATA, 'flow.json');
const FLOW = { mid: null, st: null, startAt: null, ready: {}, err: null, failAt: 0, breakSec: 90, auto: false, cd: 10 };
try { const f = JSON.parse(fs.readFileSync(FLOW_FILE, 'utf8')); if (f.breakSec >= 0 && f.breakSec <= 600) FLOW.breakSec = f.breakSec; FLOW.auto = !!f.auto; Object.assign(FLOW, { mid: f.mid || null, ready: f.ready || {}, startAt: f.startAt || null }); } catch (e) {}
function flowSave() { try { fs.writeFileSync(FLOW_FILE, JSON.stringify({ mid: FLOW.mid, startAt: FLOW.startAt, ready: FLOW.ready, breakSec: FLOW.breakSec, auto: FLOW.auto })); } catch (e) {} }
// 새 경기 또는 서버를 다시 켰을 때. 같은 경기면 준비 표시는 두고, 지난 예약은 5초 넘게 남은 것만 살린다
function flowAttach() {
  if (FLOW.mid !== M.id) { FLOW.mid = M.id; FLOW.ready = {}; FLOW.startAt = null; }
  else if (!(FLOW.startAt > Date.now() + 5000)) FLOW.startAt = null;
  FLOW.st = M.s.status; FLOW.err = null; FLOW.failAt = 0;
  flowSave();
}
// 준비를 받는 좌석: 살아 있는 선수. 봇 리허설에서는 사람이 앉은 좌석만
function flowSeats() { const s = M.s; return s.order.filter((id) => s.players[id].out == null && (!M.bots || (M.bots.b[id] && M.bots.b[id].human))); }
const flowAllReady = () => { const ids = flowSeats(); return ids.length > 0 && ids.every((id) => FLOW.ready[id]); };
function flowPub() {
  const st = M ? M.s.status : null;
  return { mid: FLOW.mid, now: Date.now(), startAt: FLOW.startAt, kind: st === 'setup' ? 'start' : st === 'break' ? 'next' : null, cd: FLOW.cd, breakSec: FLOW.breakSec, auto: FLOW.auto, ready: Object.keys(FLOW.ready), need: M ? flowSeats() : [], err: FLOW.err };
}
function flowSend() { if (!M) return; const d = flowPub(); for (const c of clients) sse(c, 'flow', d); }
setInterval(() => { if (clients.size) flowSend(); }, 5000); // 화면 시계 맞추기
const FLOW_WHY = { prices: '시세가 아직 다 안 들어왔어요', status: '지금 상태에서는 시작할 수 없어요' };
function flowTick() {
  if (!M) return;
  const s = M.s; const st = s.status; const now = Date.now();
  if (FLOW.mid !== M.id) flowAttach();
  if (st !== FLOW.st) {
    const prev = FLOW.st; FLOW.st = st; FLOW.err = null; FLOW.failAt = 0;
    if (st === 'break') {
      FLOW.ready = {};
      FLOW.startAt = FLOW.breakSec > 0 ? now + FLOW.breakSec * 1000 : null;
      if (FLOW.startAt) log(`[진행] 라운드 사이 · ${FLOW.breakSec}초 뒤 다음 라운드 자동 시작`);
    } else if (st === 'running' && (prev === 'setup' || prev === 'break')) { FLOW.startAt = null; FLOW.ready = {}; }
    else if (st !== 'setup') FLOW.startAt = null;
    flowSave(); flowSend();
  }
  if (st !== 'setup' && st !== 'break') return;
  if (FLOW.auto && !FLOW.startAt && flowAllReady()) {
    FLOW.startAt = now + FLOW.cd * 1000; flowSave(); flowSend();
    log(`[진행] 모두 준비 · ${FLOW.cd}초 뒤 ${st === 'setup' ? '시작' : '다음 라운드'}`);
  }
  if (FLOW.startAt && now >= FLOW.startAt) {
    const r = apply({ type: st === 'setup' ? 'start' : 'next' });
    if (r.ok) { log(`[진행] 예약대로 ${st === 'setup' ? '경기 시작' : '다음 라운드 시작'}`); flush(); return; }
    // 시세가 늦으면 30초 동안 다시 해 보고, 그래도 안 되면 예약을 거둔다
    if (!FLOW.failAt) { FLOW.failAt = now; FLOW.err = r.reason; log(`[진행] 예약 시작을 못 했어요(${FLOW_WHY[r.reason] || r.reason}) · 30초 동안 다시 해요`); flowSend(); }
    else if (now - FLOW.failAt > 30000) { FLOW.startAt = null; FLOW.failAt = 0; flowSave(); flowSend(); log('[진행] 예약을 거뒀어요 · 운영 화면에서 다시 시작해 주세요'); }
  }
}
// 선수 '준비'와 운영자 '진행' 입력
function flowEv(w, ev) {
  const s = M.s; const st = s.status; const now = Date.now();
  if (ev.type === 'ready') {
    if (w.role !== 'player') return { ok: false, reason: 'role' };
    const p = s.players[w.pid];
    if (st !== 'setup' && st !== 'break') return { ok: false, reason: 'status' };
    if (!p || p.out != null) return { ok: false, reason: 'player' };
    if (M.bots && M.bots.b[w.pid]) M.bots.b[w.pid].human = true;
    if (ev.on === false) delete FLOW.ready[w.pid]; else FLOW.ready[w.pid] = now;
    lastAct[w.pid] = now;
    log(`[진행] ${w.pid} ${ev.on === false ? '준비 취소' : '준비 완료'} · ${Object.keys(FLOW.ready).length}/${flowSeats().length}`);
    flowSave(); flowSend();
    return { ok: true };
  }
  if (w.role !== 'admin') return { ok: false, reason: 'role' };
  const k = ev.kind; const wait = st === 'setup' || st === 'break';
  if (k === 'brk') { const v = Math.round(ev.sec); if (!(v >= 0 && v <= 600)) return { ok: false, reason: 'sec' }; FLOW.breakSec = v; }
  else if (k === 'auto') FLOW.auto = !!ev.on;
  else if (k === 'reset') FLOW.ready = {};
  else if (k === 'cancel') { FLOW.startAt = null; FLOW.err = null; FLOW.failAt = 0; }
  else if (k === 'in' || k === 'at' || k === 'add') {
    if (!wait) return { ok: false, reason: 'status' };
    let at;
    if (k === 'in') at = now + Math.max(FLOW.cd, Math.round(ev.sec || 0)) * 1000;
    else if (k === 'at') at = Math.round(ev.at);
    else { if (!FLOW.startAt) return { ok: false, reason: 'nosched' }; at = Math.max(now + FLOW.cd * 1000, FLOW.startAt + Math.round(ev.sec || 0) * 1000); }
    if (!(at >= now + FLOW.cd * 1000 - 500) || at > now + 24 * 3600 * 1000) return { ok: false, reason: 'when' };
    FLOW.startAt = at; FLOW.err = null; FLOW.failAt = 0;
  } else return { ok: false, reason: 'ev' };
  log(`[진행] 운영 ${k}${FLOW.startAt ? ' · ' + new Date(FLOW.startAt).toLocaleTimeString('ko-KR', { hour12: false }) + ' 시작 예약' : ''}`);
  flowSave(); flowSend();
  return { ok: true };
}

// ---------- 선수 화면 스킨(거래소 이름표) ----------
// 이름표를 누르면 선수 화면이 그 거래소 느낌의 색으로 바뀐다. 진짜 로고는 넣지 않고 이름과 색만 쓴다.
// 색은 각 회사에 보낸 제안서의 색을 따랐다. 스폰서가 준 로고 파일과 색은 config.json의 skins가 먼저다.
// 운영자가 고른 스킨이 모든 선수 화면의 기본값('auto'면 경기 거래소 색). 선수는 자기 화면에서 따로 바꿀 수 있다
const SKIN_BASE = [
  { id: 'nouns', name: 'Nouns Korea', bg: '#ffc110', fg: '#141414', dark: false },
  { id: 'hyperliquid', name: 'Hyperliquid', bg: '#061a1f', fg: '#97fce4', dark: true },
  { id: 'aster', name: 'Aster', bg: '#0d0b09', fg: '#ff9f43', dark: true },
  { id: 'variational', name: 'Variational', bg: '#0e1016', fg: '#6fc3ff', dark: true },
  { id: 'bullet', name: 'Bullet', bg: '#10191e', fg: '#ff5a4f', dark: true },
  { id: 'gmgn', name: 'GMGN', bg: '#0c0e0d', fg: '#3fd68f', dark: true },
  { id: 'risex', name: 'RISEx', bg: '#e4eef9', fg: '#1d5fae', dark: false }
];
const LOGO_DIR = path.resolve(typeof ARGS.logos === 'string' ? ARGS.logos : path.join(__dirname, 'public', 'logos')); // --logos 폴더로 바꿀 수 있어요
const LOGO_RE = /^\/logos\/([a-z0-9][a-z0-9._-]{0,60})\.(png|svg|webp|jpe?g)$/i;
const LOGO_TYPES = { png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
const HEXC = /^#[0-9a-fA-F]{3,8}$/;
const cssVars = (o) => { const vars = {}; for (const [k, x] of Object.entries(o && typeof o === 'object' ? o : {})) if (/^--[a-z0-9-]{1,24}$/.test(k) && /^[#a-zA-Z0-9(),.% -]{1,40}$/.test(String(x))) vars[k] = String(x); return vars; };
const BRAND_DIR = path.join(DATA, 'logos');
const BRAND_FILE = path.join(DATA, 'brand.json');
let BRAND = {}; try { BRAND = JSON.parse(fs.readFileSync(BRAND_FILE, 'utf8')) || {}; } catch (e) { BRAND = {}; }
const logoPath = (name) => { for (const dir of [BRAND_DIR, LOGO_DIR]) { const f = path.join(dir, name); if (f.startsWith(dir + path.sep) && fs.existsSync(f)) return f; } return null; };
function skinsAll() {
  const X = {}; const C = CFG.skins && typeof CFG.skins === 'object' ? CFG.skins : {};
  for (const id of new Set([...Object.keys(C), ...Object.keys(BRAND)])) X[id] = Object.assign({}, C[id] || {}, BRAND[id] || {});
  const out = SKIN_BASE.map((k) => Object.assign({}, k));
  for (const [id, v] of Object.entries(X)) {
    if (!/^[a-z0-9]{1,20}$/.test(id) || !v || typeof v !== 'object') continue;
    let k = out.find((x) => x.id === id);
    if (!k) { k = { id, name: id, bg: '#141414', fg: '#ffffff', dark: true, custom: true }; out.push(k); }
    if (typeof v.name === 'string' && v.name.trim()) k.name = v.name.trim().slice(0, 30);
    if (HEXC.test(v.bg || '')) k.bg = v.bg;
    if (HEXC.test(v.fg || '')) k.fg = v.fg;
    if (typeof v.dark === 'boolean') k.dark = v.dark;
    for (const f of ['logo', 'icon']) { const lm = typeof v[f] === 'string' ? LOGO_RE.exec(v[f]) : null; if (lm && logoPath(lm[1] + '.' + lm[2])) k[f] = v[f]; }
    const vars = cssVars(v.vars); if (Object.keys(vars).length) k.vars = vars;
    if (v.hide === true) k.hide = true;
  }
  return out.filter((k) => !k.hide);
}
const SKIN_FILE = path.join(DATA, 'skin.json');
const SKIN = { id: 'auto', at: 0 };
const skinOk = (id) => id === 'auto' || skinsAll().some((k) => k.id === id);
try { const f = JSON.parse(fs.readFileSync(SKIN_FILE, 'utf8')); if (skinOk(f.id)) { SKIN.id = f.id; SKIN.at = +f.at || 0; } } catch (e) {}
function skinEv(w, ev) {
  if (w.role !== 'admin') return { ok: false, reason: 'role' };
  const id = String(ev.kind || '');
  if (!skinOk(id)) return { ok: false, reason: 'skin' };
  SKIN.id = id; SKIN.at = Date.now();
  try { fs.writeFileSync(SKIN_FILE, JSON.stringify({ id, at: SKIN.at })); } catch (e) {}
  for (const c of clients) sse(c, 'skin', { id, at: SKIN.at });
  log(`[화면] 선수 화면 스킨 · ${id === 'auto' ? '자동(경기 거래소 색)' : id}`);
  return { ok: true };
}

// 운영 화면에서 로고 올리기: 그림 파일만(SVG는 스크립트·바깥 주소가 없는 것만), 600KB까지
function sniffImage(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  const head = buf.toString('utf8', 0, Math.min(buf.length, 2048)).replace(/^\uFEFF/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'svg';
  return null;
}
function svgUnsafe(txt) {
  if (/<script|<foreignObject|<iframe|<embed|<object|<!ENTITY|javascript:|data:text\/html/i.test(txt)) return true;
  if (/\son[a-z]+\s*=/i.test(txt)) return true;
  if (/(?:xlink:)?href\s*=\s*["']\s*(?!#|data:image\/)/i.test(txt)) return true;
  if (/url\(\s*["']?\s*(?!#|data:image\/)/i.test(txt)) return true;
  return false;
}
function brandEv(b) {
  const id = String(b.id || '');
  if (!skinsAll().some((k) => k.id === id) && !SKIN_BASE.some((k) => k.id === id)) return { ok: false, reason: 'skin' };
  const cur = Object.assign({}, BRAND[id] || {});
  if (b.remove) {
    const rm = b.remove === 'all' ? ['logo', 'icon', 'bg', 'fg', 'name'] : b.remove === 'files' ? ['logo', 'icon'] : [String(b.remove)];
    for (const f of rm) { const om = typeof cur[f] === 'string' ? LOGO_RE.exec(cur[f]) : null; const of = om ? path.join(BRAND_DIR, om[1] + '.' + om[2]) : null; if (of && fs.existsSync(of)) try { fs.unlinkSync(of); } catch (e) {} delete cur[f]; }
  }
  if (b.colors && typeof b.colors === 'object') { for (const f of ['bg', 'fg']) if (b.colors[f] != null) { if (!HEXC.test(String(b.colors[f]))) return { ok: false, reason: 'color' }; cur[f] = String(b.colors[f]); } }
  if (typeof b.name === 'string' && b.name.trim()) cur.name = b.name.trim().slice(0, 30);
  if (b.file) {
    const kind = b.kind === 'icon' ? 'icon' : 'logo';
    const m = /^data:([a-z/+.-]{3,40});base64,([A-Za-z0-9+/=]+)$/.exec(String(b.file));
    if (!m) return { ok: false, reason: 'file' };
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 600 * 1024) return { ok: false, reason: 'big' };
    const ext = sniffImage(buf);
    if (!ext) return { ok: false, reason: 'type' };
    if (ext === 'svg' && svgUnsafe(buf.toString('utf8'))) return { ok: false, reason: 'svg' };
    fs.mkdirSync(BRAND_DIR, { recursive: true });
    const name = `${id}-${kind}-${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10)}.${ext}`;
    fs.writeFileSync(path.join(BRAND_DIR, name), buf, { mode: 0o644 });
    const old = cur[kind]; cur[kind] = '/logos/' + name;
    if (old && old !== cur[kind]) { const om = LOGO_RE.exec(old); const of = om ? path.join(BRAND_DIR, om[1] + '.' + om[2]) : null; if (of && fs.existsSync(of)) try { fs.unlinkSync(of); } catch (e) {} }
  }
  if (Object.keys(cur).length) BRAND[id] = cur; else delete BRAND[id];
  fs.writeFileSync(BRAND_FILE, JSON.stringify(BRAND, null, 2));
  const list = skinsAll();
  for (const c of clients) sse(c, 'skins', { skins: list });
  log(`[화면] ${id} 로고·색 바꿈`);
  return { ok: true, skins: list };
}

// ---------- 시청자(/watch): 응원·예측 투표·유튜브 주소·순위 지연·src 집계 ----------
// 경기 엔진 기록과 주문·키·운영 상태에는 닿지 않는다. 설정·응원·투표는 data/viewer.json 에 저장한다(viewer.js)
// 지금 경기 좌석 선수가 리그 프로필에 유튜브 채널을 적었으면 시청 페이지 방송 목록에 자동으로 붙는다(라이브 중일 때만 보인다)
const seatStreams = () => (M ? M.s.order : []).map((id) => { const p = M.s.players[id]; const r = p && p.pf && p.pf.addr ? LEAGUE.rows.get(String(p.pf.addr).toLowerCase()) : null; return r && r.yt ? { name: r.nick || p.name, yt: r.yt } : null; }).filter(Boolean);
const VIEW = createViewer({ file: path.join(DATA, 'viewer.json'), auto: seatStreams });
let viewerLast = '';
function viewerSend() {
  if (M) VIEW.matchSeen(M.id);
  const x = JSON.stringify(VIEW.pub());
  if (x === viewerLast) return;
  viewerLast = x;
  for (const c of clients) sseRaw(c, 'viewer', x);
}
setInterval(viewerSend, 3000).unref();
// 응원은 몰려 들어온다: 0.25초에 한 번만 운영·방송 화면으로 보낸다
let viewerTimer = null;
function viewerSoon() { if (!viewerTimer) viewerTimer = setTimeout(() => { viewerTimer = null; viewerSend(); }, 250); }
// 유튜브 채널로 넣은 방송: 1분마다 채널의 /live 를 읽어 지금 라이브 영상으로 바꾼다(로그인·API 키 없음). 채널이 없으면 아무것도 읽지 않는다
let ytBusy = false;
async function ytTick() {
  if (ytBusy) return; ytBusy = true;
  try { if (await VIEW.refreshLive((ref) => ytLive(ref))) viewerSend(); } catch (e) { log('[시청] 유튜브 라이브 확인 실패 · ' + e.message); } finally { ytBusy = false; }
}
setInterval(ytTick, 60000).unref(); ytTick();
// 기기 번호: 쿠키(httpOnly)가 있으면 그것, 없으면 화면이 localStorage에서 보낸 값, 둘 다 없으면 새로 만든다
function viewerId(req, bodyDid) {
  const ck = /(?:^|;\s*)oc_did=([A-Za-z0-9_-]{16,64})(?:;|$)/.exec(String(req.headers.cookie || ''));
  if (ck) return ck[1];
  if (DID_RE.test(String(bodyDid || ''))) return String(bodyDid);
  return crypto.randomBytes(18).toString('base64url');
}

// ---------- 실시간 줄 입장권 · 시청자 1초 요약 (live-gate.js) ----------
// 실시간 줄은 운영·선수·방송 화면만(입장권). 시청자는 리그 사이트가 CDN으로 1초 캐시하는 요약(/api/summary)만 읽는다
// 서명 키는 data/ticket.key 에 두어 서버를 다시 켜도 입장권이 살아 있다
const TICKET_KEY = (() => {
  const f = path.join(DATA, 'ticket.key');
  try { const k = fs.readFileSync(f, 'utf8').trim(); if (k.length >= 32) return k; } catch (e) {}
  const k = crypto.randomBytes(32).toString('base64url'); fs.writeFileSync(f, k, { mode: 0o600 }); return k;
})();
const TICKETS = makeTickets(TICKET_KEY);
// 입장권 없는 연결(심판 화면·예전 화면): 전체 STREAM_PUBLIC(기본 150), 주소당 4. 0이면 완전히 잠금. 좌석 표시는 입장권으로만
const PUB_POOL = makePool(Math.max(0, Number.isFinite(+process.env.STREAM_PUBLIC) && process.env.STREAM_PUBLIC !== '' ? +process.env.STREAM_PUBLIC : 150), 4);
const SUM_LIM = makeLimiter(600, 300, Date.now);
const PER_TICKET = 4; const ticketConns = new Map();
// 리그 사이트(시청자 앞단)와 나눈 비밀값. 정해 두면 요약·응원·투표는 이 값을 가진 요청만 받는다
const LIVE_SECRET = process.env.LIVE_ORIGIN_SECRET || '';
const fromLeague = (req) => !!LIVE_SECRET && safeEq(String(req.headers['x-live-secret'] || ''), LIVE_SECRET);
// 시청자 요청 전체 한도(초당 VIEWER_RPS, 기본 1000·순간 2배): 넘치면 곧바로 429로 돌려 운영·선수 요청이 줄 서지 않게 한다
const VIEWER_RPS = Math.max(1, +process.env.VIEWER_RPS || 1000);
const VIEW_GATE = makeLimiter(VIEWER_RPS * 2, VIEWER_RPS, Date.now);
// 시청자 같은 누름(cid) 기억은 운영·선수 주문 기억(CIDS)과 따로: 시청자가 몰려도 주문 중복 막이가 밀려나지 않게. 기기·종류마다 마지막 하나(2분)
const VCIDS = new Map();
setInterval(() => { const t = Date.now(); for (const [k, v] of VCIDS) if (t - v.at > 120000) VCIDS.delete(k); }, 30000).unref();
const SUMMARY = makeSummary({ match: () => M, standings: E.standings, roundName: E.roundName, maxDelaySec: MAX_DELAY, viewer: () => { if (M) VIEW.matchSeen(M.id); return VIEW.state(null); } });
setInterval(() => SUMMARY.tick(), 1000).unref();

// ---------- 페이지 ----------
const APP = fs.readFileSync(path.join(__dirname, 'public', 'app.html'), 'utf8');
const TERM_FILE = path.join(__dirname, 'public', 'terminal.html');
const TERM = fs.existsSync(TERM_FILE) ? fs.readFileSync(TERM_FILE, 'utf8') : null;
const CHECK_FILE = path.join(__dirname, 'public', 'check.html');
const CHECK = fs.existsSync(CHECK_FILE) ? fs.readFileSync(CHECK_FILE, 'utf8') : null;
const WATCH_FILE = path.join(__dirname, 'public', 'watch.html');
const WATCH = fs.existsSync(WATCH_FILE) ? fs.readFileSync(WATCH_FILE, 'utf8') : null;
const FONT_DIR = path.join(__dirname, 'public', 'fonts');
const FONT_TYPES = { woff2: 'font/woff2', css: 'text/css; charset=utf-8', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8' };

// 현장 점검(/api/check): 서버에서 거래소·차트 시세 원본에 닿는지 본다. 비밀값 없음, 10초 동안은 같은 결과를 돌려준다
let checkCache = null;
async function serverCheck() {
  if (checkCache && Date.now() - checkCache.at < 10000) return checkCache.out;
  // state: ok 정상 · warn 쓸 수는 있지만 확인 필요 · bad 안 됨
  const t = async (name, fn) => {
    const t0 = Date.now();
    try { const note = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('5초 안에 답이 없어요')), 5000))]); return { name, state: 'ok', ms: Date.now() - t0, note: note || '' }; }
    catch (e) { return { name, state: e.warn ? 'warn' : 'bad', ms: Date.now() - t0, note: String(e.message || e).replace(/\(?fetch failed\)?/g, '(연결 안 됨 · 서버의 인터넷·방화벽을 확인해 주세요)').replace(/^\((.*)\)$/, '$1').slice(0, 180) }; }
  };
  const warn = (msg) => Object.assign(new Error(msg), { warn: true });
  const getJ = async (url) => { const r = await fetch(url, { headers: { accept: 'application/json' } }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };
  const id = M ? M.feedId : VENUE_ID; const coin = coinsNow()[0];
  const kl = async (src) => {
    const r = await klines[id].get(src, coin, 60, 30);
    if (!r || r.ok === false) throw new Error((r && (r.note || r.reason)) || '봉을 못 받았어요');
    const n = (r.bars || []).length;
    if (src === 'venue' && r.src === 'local') {
      if (!klines[id].sources().includes('venue')) return `이 시세는 서버가 직접 봉을 만들어요 · ${coin} 1분봉 ${n}개`;
      throw warn((r.note || '거래소 봉을 못 받았어요') + ' · 서버가 만든 봉으로 보여 줘요');
    }
    return `${coin} 1분봉 ${n}개`;
  };
  const rows = [];
  const f = F(); const ages = f.ages(); const late = coinsNow().filter((c) => !(ages[c] <= 3000));
  rows.push({ name: '경기 시세 받기 · ' + (M ? M.opts.venue : V.label), state: late.length ? 'bad' : 'ok', ms: 0, note: late.length ? '3초 넘게 안 온 코인 ' + late.join(', ') : `코인 ${coinsNow().length}개 모두 3초 안에 들어와요` });
  const jobs = [t('차트 봉 · 경기 거래소', () => kl('venue')), t('차트 봉 · Binance 선물', () => kl('binance')), t('차트 봉 · Hyperliquid', () => kl('hyperliquid'))];
  const vv = CFG.venues[id] || {};
  if (vv.type === 'hyperliquid') jobs.push(t(vv.label + ' 연결', async () => {
    const r = await fetch(String(vv.rest).replace(/\/+$/, '') + '/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'meta' }) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); const live = new Set((j.universe || []).filter((x) => !x.isDelisted).map((x) => x.name));
    const want = Object.keys(vv.symbols); const miss = want.filter((c) => !live.has(vv.symbols[c]));
    if (miss.length) throw warn('거래소에 없는 코인 ' + miss.join(', '));
    return `경기 코인 ${want.length}개 모두 거래 중`;
  }));
  else if (vv.type === 'binance' && vv.rest) jobs.push(t(vv.label + ' 연결', async () => { const j = await getJ(vv.rest + '/fapi/v3/time'); return '서버 시각 차이 ' + Math.round(j.serverTime - Date.now()) + 'ms'; }));
  if (exec) jobs.push(t((exec.label || 'Aster 테스트넷') + ' 연결', async () => {
    const off = await exec.syncTime(); const fl = await exec.loadFilters(true);
    const ok = Object.values(fl).filter((x) => x.status === 'TRADING').map((x) => x.symbol);
    if (!ok.length) throw new Error('테스트넷에 경기 종목이 없어요');
    return `종목 ${ok.join(' · ')} 거래 중${off ? ' · 시계 보정 ' + off + 'ms' : ''}`;
  }));
  if (exec && EXEC_FEED_ID && CFG.venues[EXEC_FEED_ID]) jobs.push(t((exec.label || 'Aster 테스트넷') + ' 시세 (웹소켓)', async () => {
    // 테스트넷 경기는 이 시세로 평가·청산해요. 처음 열면 몇 초 걸릴 수 있어요
    feedFor(EXEC_FEED_ID);
    const ff = feeds[EXEC_FEED_ID]; const cs = Object.keys(CFG.venues[EXEC_FEED_ID].symbols || {});
    for (let i = 0; i < 18; i++) { const a = ff.ages(); if (cs.length && cs.every((c) => a[c] <= 3000)) return `코인 ${cs.length}개 모두 3초 안에 들어와요`; await new Promise((r) => setTimeout(r, 250)); }
    const a = ff.ages(); throw new Error('시세가 안 들어온 코인 ' + cs.filter((c) => !(a[c] <= 3000)).join(', '));
  }));
  rows.push(...(await Promise.all(jobs)));
  const out = { ok: true, now: Date.now(), version: E.VERSION, venue: M ? M.opts.venue : V.label, exec: exec ? { label: exec.label, testnet: exec.testnet, keys: Object.values(exec.status().seats).filter((x) => x.has).length } : null, rows };
  checkCache = { at: Date.now(), out };
  return out;
}
const ALL = ['admin', 'player', 'broadcast-ko', 'broadcast-en', 'referee', 'rules'];
function inject(html, live) {
  const tag = `<script>window.CLASH_LIVE=${JSON.stringify(Object.assign({ venue: M ? M.opts.venue : V.label, venueEn: M ? M.opts.venueEn : V.labelEn || V.label, bots: !!ARGS.bots, theme: themeOf(M ? M.feedId : VENUE_ID), skins: skinsAll(), skin: SKIN.id, skinAt: SKIN.at, wallet: exec && exec.agentStart && exec.testnet ? { label: exec.label } : null }, live)).replace(/</g, '\\u003c')}</script>`;
  const i = html.indexOf('<script>');
  return html.slice(0, i) + tag + html.slice(i);
}
const page = (live) => inject(APP, live);
function index(req) {
  const ips = Object.values(os.networkInterfaces()).flat().filter((x) => x && x.family === 'IPv4' && !x.internal).map((x) => x.address);
  // 클라우드에서는 접속한 주소(https) 그대로, 현장에서는 이 노트북의 LAN 주소로 링크를 보여 줘요
  const host = String(req.headers.host || '');
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http';
  const local = /^(localhost|127\.)/i.test(host);
  const base = host && !local && /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) ? `${proto}://${host}` : `http://${ips[0] || 'localhost'}:${PORT}`;
  const where = ARGS.online ? '인터넷에 열려 있어요. 운영·좌석 코드는 필요한 사람에게만 따로 보내 주세요.' : '같은 와이파이·LAN에서만 열어요.';
  const row = (h, t, n) => `<li><a href="${h}">${t}</a> <code>${base}${h}</code>${n || ''}</li>`;
  const mode = M ? (M.exec ? `${exec ? exec.label : '테스트넷'} 주문 체결` : '실제 호가 모의 체결') : '';
  const NOG = '<svg viewBox="0 0 16 6" width="46" height="17" aria-hidden="true"><path fill="#e8502a" d="M3 0h6v6H3zM10 0h6v6h-6zM9 2h1v1H9zM0 2h3v1H1v2H0z"/><path fill="#fff" d="M4 1h2v4H4zM11 1h2v4h-2z"/><path fill="#111" d="M6 1h2v4H6zM13 1h2v4h-2z"/></svg>';
  const css = ':root{color-scheme:light dark;--bg:light-dark(#f2f3f6,#141414);--pan:light-dark(#fff,#1f2023);--ink:light-dark(#141414,#f5f5f5);--mut:light-dark(#5b5d64,#a9abb3);--line:light-dark(#e3e4e8,#2f3136)}'
    + '*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 "Noto Sans KR",-apple-system,"Apple SD Gothic Neo",system-ui,sans-serif}'
    + 'header{background:#ffc110;color:#141414}header div,main{max-width:820px;margin:0 auto;padding:18px 16px}header div{display:flex;align-items:center;gap:12px}'
    + 'h1{margin:0;font:900 30px/1 "Londrina Solid","Do Hyeon",sans-serif;letter-spacing:.01em}header p{margin:0 0 0 auto;font-size:14px;font-weight:500;text-align:right}'
    + 'main>p{margin:0 0 14px;color:var(--mut);font-size:15px}section{background:var(--pan);border:1px solid var(--line);border-radius:14px;padding:6px 16px;margin:0 0 12px}'
    + 'h2{margin:10px 0 4px;font:400 21px/1.3 "Do Hyeon","Noto Sans KR",sans-serif}ul{list-style:none;margin:0;padding:0}li{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;padding:9px 0;border-top:1px solid var(--line)}'
    + 'li:first-child{border-top:0}a{color:var(--ink);font-weight:700;text-decoration:none;border-bottom:2px solid #ffc110}a:hover{background:#fff3cc;color:#141414}'
    + 'code{font:13px ui-monospace,Menlo,monospace;background:var(--bg);padding:2px 6px;border-radius:6px;overflow-wrap:anywhere}small{color:var(--mut);font-size:13px}'
    + '@media(max-width:560px){header p{display:none}}';
  const sec = (h, items) => `<section><h2>${h}</h2><ul>${items}</ul></section>`;
  return `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Onchain Clash 경기 서버</title>`
    + `<link rel="stylesheet" href="/fonts/fonts.css"><style>${css}</style>`
    + `<header><div>${NOG}<h1>Onchain Clash</h1><p>Nouns Onchain World Seoul</p></div></header><main>`
    + `<p>시세: ${M ? M.opts.venue : V.label}${ARGS.replay ? ' (녹화 재생)' : ''}${mode ? ' · ' + mode : ''}${ARGS.bots ? ' · 빈 좌석은 봇' : ''}. ${where}</p>`
    + sec('운영·심판', row('/admin', '운영 화면', '<small>관리자 로그인 필요</small>') + row('/referee', '심판석'))
    + sec('시청자', row('/watch', '시청 페이지', '<small>유튜브 + 실시간 순위 + 응원·예측 투표. 주소 끝에 ?src=이름 을 붙이면 유입을 세요</small>'))
    + sec('방송 (OBS 브라우저 소스 1920×1080)', row('/broadcast/ko?obs=1', '방송 KO', '<small>어두운 판은 주소 끝에 &amp;theme=dark</small>') + row('/broadcast/en?obs=1', '방송 EN', '<small>상승 초록·하락 빨강</small>'))
    + sec('선수 거래 화면', Array.from({ length: 8 }, (_, i) => row('/player/' + (i + 1), (i + 1) + '번 좌석', '<small>좌석 코드 필요</small>')).join(''))
    // 리그 사이트(참가·리더보드·규칙). 결승 생중계 페이지가 이 서버의 방송 KO/EN 화면을 넣어 보여 줘요
    + sec('리그 사이트', [['/league', '리더보드', ''], ['/live', '결승 생중계 페이지', '<small>이 서버의 방송 화면을 넣어 보여 줘요</small>']].map(([h, t, n]) => `<li><a href="https://onchain-clash-league.vercel.app${h}">${t}</a> <code>https://onchain-clash-league.vercel.app${h}</code>${n}</li>`).join(''))
    + `</main></html>`;
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > max) { reject(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function venueStatus() {
  const st = exec.status();
  for (const [k, r] of Object.entries(rec)) if (st.seats[k]) st.seats[k].sync = { fails: r.fails, err: r.err };
  const fid = EXEC_FEED_ID; const f = feeds[fid];
  st.feed = { id: fid, label: CFG.venues[fid].label, open: !!f, prices: f ? Object.fromEntries(Object.keys(CFG.venues[fid].symbols).map((c) => [c, f.mark(c) || 0])) : null, ages: f ? f.ages() : null };
  st.main = { label: V.label, prices: Object.fromEntries(COINS.map((c) => [c, mainFeed.mark(c) || 0])) };
  // 크기 비율 추천: 잔고의 절반으로 가장 큰 라운드 명목금액을 받칠 수 있게
  const maxLev = Math.max(...CUR.rounds.map((R) => Math.max(R.lev, R.x500 ? R.xLev : 0)));
  const bals = Object.values(st.seats).filter((x) => x.has && x.bal > 0).map((x) => x.bal);
  st.recommend = bals.length ? { minBal: Math.min(...bals), capital: CUR.capital, maxLev, scale: Math.min(1, +((Math.min(...bals) * st.levCap * 0.5) / (CUR.capital * maxLev)).toPrecision(2)) } : null;
  st.match = M ? { exec: M.exec, status: M.s.status } : null;
  return st;
}

const LOGC = new Map(); // 압축해 둔 꽉 찬 기록 묶음: `${경기}.${from}` → gzip
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const html = (s) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(s); };
  let json = (o, code) => { res.writeHead(code || 200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  const p = u.pathname;
  if (p.startsWith('/fonts/')) {
    // 글꼴 파일(서버에 같이 넣은 것): 이름은 영문 소문자·숫자·-·. 만
    const m2 = /^\/fonts\/([a-z0-9][a-z0-9.-]*)\.(woff2|css|txt|md)$/i.exec(p);
    const fp = m2 ? path.join(FONT_DIR, m2[1] + '.' + m2[2]) : null;
    if (!fp || !fp.startsWith(FONT_DIR + path.sep) || !fs.existsSync(fp)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': FONT_TYPES[m2[2].toLowerCase()], 'cache-control': m2[2] === 'woff2' ? 'public, max-age=604800' : 'no-cache', 'access-control-allow-origin': '*' });
    return fs.createReadStream(fp).pipe(res);
  }
  if (p.startsWith('/logos/')) {
    // 스폰서가 준 로고 파일(public/logos). 그림으로만 쓰고, SVG 안의 스크립트는 돌지 않게 막는다
    const lm = LOGO_RE.exec(p);
    const fp = lm ? logoPath(lm[1] + '.' + lm[2]) : null;
    if (!fp) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': LOGO_TYPES[lm[2].toLowerCase()], 'cache-control': 'public, max-age=3600', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-content-type-options': 'nosniff' });
    return fs.createReadStream(fp).pipe(res);
  }
  if (p === '/') return html(index(req));
  if (p === '/favicon.ico') { res.writeHead(204, { 'cache-control': 'public, max-age=86400' }); return res.end(); } // 방송 화면 콘솔에 404가 안 남게
  if (p === '/check' && CHECK) return html(CHECK);
  if (p === '/api/check' && req.method === 'GET') { try { return json(await serverCheck()); } catch (e) { return json({ ok: false, reason: 'error', note: e.message }); } }
  if (p === '/admin') return html(page({ role: 'admin', views: ALL }));
  if (p === '/referee') return html(page({ role: 'referee', views: ['referee', 'broadcast-ko', 'rules'] }));
  let m = /^\/broadcast\/(ko|en)$/.exec(p);
  if (m) return html(page({ role: 'broadcast', views: ['broadcast-' + m[1]], obs: u.searchParams.get('obs') === '1' }));
  m = /^\/player\/([1-8])$/.exec(p);
  if (m) {
    if (TERM && u.searchParams.get('classic') !== '1') return html(inject(TERM, { role: 'player', seat: 'p' + m[1], chart: CFG.chart || null }));
    return html(page({ role: 'player', seat: 'p' + m[1], views: ['player', 'rules'] }));
  }
  const wm = /^\/watch(?:\/([A-Za-z0-9_-]{1,40}))?$/.exec(p);
  if (wm && WATCH && req.method === 'GET') {
    VIEW.hit(u.searchParams.get('src'));
    // 시청자 앞단이 정해져 있으면 리그 사이트의 생중계 화면으로(여기 서버는 운영·선수·방송만 받는다)
    if (LIVE_SECRET) { res.writeHead(302, { location: LEAGUE_URL + '/live' + (u.search || ''), 'cache-control': 'no-store' }); return res.end(); }
    return html(inject(WATCH, { role: 'watch', matchId: wm[1] || null, league: LEAGUE_URL }));
  }
  if (p.startsWith('/api/viewer/') && p !== '/api/viewer/admin') {
    // 시청자 요청: 코드도 없고 경기·주문·키·운영 상태에는 닿지 않는다. 주소·기기별 토큰 버킷으로 속도를 막고 본문은 1KB까지
    if (LIVE_SECRET && !fromLeague(req)) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end('{"ok":false,"reason":"origin"}'); }
    if (!VIEW_GATE.take('*')) { NET.shed = (NET.shed || 0) + 1; res.writeHead(429, { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '1' }); return res.end('{"ok":false,"reason":"slow"}'); }
    // 리그 사이트를 거쳐 온 요청은 리그가 알려 준 시청자 주소로 센다(비밀값이 맞을 때만 믿는다)
    const fwd = LIVE_SECRET ? String(req.headers['x-viewer-ip'] || '').slice(0, 64) : '';
    const ip = fwd || clientIp(req) || req.socket.remoteAddress || 'x';
    const vj = (o, code, id) => { res.writeHead(code || 200, Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, id ? { 'set-cookie': `oc_did=${id}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : ''}` } : {})); res.end(JSON.stringify(o)); };
    if (p === '/api/viewer/state' && req.method === 'GET') {
      if (!VIEW.limit.read(ip)) return vj(vfail('slow'), 429);
      const did = viewerId(req, u.searchParams.get('did'));
      if (M) VIEW.matchSeen(M.id);
      return vj(Object.assign(VIEW.state(did), { id: did, mid: M ? M.id : null }), 200, did);
    }
    if (req.method === 'POST' && (p === '/api/viewer/cheer' || p === '/api/viewer/answer')) {
      if (!VIEW.limit.ip(ip)) return vj(vfail('slow'), 429);
      if (+req.headers['content-length'] > 1000) return vj(vfail('json'), 413);
      let b; try { b = await readBody(req, 1000); } catch (e) { return vj(vfail('json'), 400); }
      const did = viewerId(req, b.did);
      if (!VIEW.limit.dev(did)) return vj(vfail('slow'), 429, did);
      // 같은 누름(cid)을 다시 보내면 처음 결과를 그대로(네트워크 재시도·두 번 클릭)
      const cid = typeof b.cid === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(b.cid) ? b.cid : null;
      const vk = p + '|' + did; const last = cid && VCIDS.get(vk);
      const hit = last && last.cid === cid ? last : null;
      if (hit) { NET.dups++; return vj(Object.assign({}, hit.r, { dup: true }), 200, did); }
      if (M) VIEW.matchSeen(M.id);
      const r = p === '/api/viewer/cheer' ? VIEW.cheer(did, String(b.pid || ''), M ? Object.keys(M.s.players) : null) : VIEW.answer(did, String(b.poll || ''), b.opt);
      if (r.ok && p === '/api/viewer/cheer') viewerSoon();
      const out = Object.assign(r, { id: did });
      if (cid) { VCIDS.delete(vk); VCIDS.set(vk, { cid, at: Date.now(), r: out }); if (VCIDS.size > 200000) VCIDS.delete(VCIDS.keys().next().value); }
      return vj(out, 200, did);
    }
    res.writeHead(404); return res.end('not found');
  }
  if (p === '/api/ticket' && req.method === 'POST') {
    // 실시간 줄 입장권. 관리자·선수는 코드(틀리면 잠금 횟수에 들어감), 예비 노트북·OBS는 방송 키(BROADCAST_KEY)
    // 관리자는 방송 화면용 입장권(kind: 'broadcast', 최대 3일)을 받아 OBS 주소에 넣을 수 있다
    const ip = clientIp(req);
    let b; try { b = await readBody(req, 2000); } catch (e) { return json({ ok: false, reason: 'json' }, 400); }
    if (typeof b.key === 'string') {
      const m = ip === null ? [] : (misses[ip] || (misses[ip] = [])); const t = Date.now();
      while (m.length && t - m[0] > 300000) m.shift();
      if (m.length > 20) return json({ ok: false, reason: 'locked' }, 429);
      if (!process.env.BROADCAST_KEY || !safeEq(b.key, process.env.BROADCAST_KEY)) { m.push(t); return json({ ok: false, reason: 'code' }, 403); }
      return json(Object.assign({ ok: true }, TICKETS.issue('broadcast', null)));
    }
    const w = who(b.code, /^p[1-8]$/.test(String(b.seat || '')) ? String(b.seat) : null, ip);
    if (w && w.role === 'locked') return json({ ok: false, reason: 'locked' }, 429);
    if (!w) return json({ ok: false, reason: 'code' }, 403);
    if (w.role === 'admin' && b.kind === 'broadcast') {
      const days = Math.max(1, Math.min(3, Math.floor(+b.days || 1)));
      ADMINS.audit(w.admin, 'ticket', { kind: 'broadcast', days });
      return json(Object.assign({ ok: true }, TICKETS.issue('broadcast', null, days * 86400e3)));
    }
    return json(Object.assign({ ok: true }, w.role === 'admin' ? TICKETS.issue('admin', null) : TICKETS.issue('player', w.pid)));
  }
  if (p === '/api/summary' && req.method === 'GET') {
    // 시청자 요약(순위·수익률·작은 차트·응원·투표, 지연 적용). 1초에 한 번만 만들고 같은 내용이면 304
    if (LIVE_SECRET && !fromLeague(req)) return json({ ok: false, reason: 'origin' }, 403);
    // 직접 받는 경우(리그 프록시 없이): 1초에 한 번 만든 글이라 싸지만, 한 주소가 퍼붓는 것은 막는다(현장 와이파이처럼 한 주소에 여럿이 있어도 되게 넉넉히)
    if (!LIVE_SECRET && !SUM_LIM.take(clientIp(req) || req.socket.remoteAddress || 'x')) return json({ ok: false, reason: 'slow' }, 429);
    const c = SUMMARY.get(u.searchParams.get('live') === '1');
    if (req.headers['if-none-match'] === c.etag) { res.writeHead(304, { etag: c.etag, 'cache-control': 'no-cache' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache', etag: c.etag });
    return res.end(c.str);
  }
  if (p === '/api/stream') {
    // 입장권이 있으면 그 역할로, 없으면 작은 공용 자리(가벼운 줄만). 선수 입장권은 그 좌석으로만 붙는다
    const tk = TICKETS.check(u.searchParams.get('t'));
    const gip = clientIp(req) || req.socket.remoteAddress || 'x';
    let pooled = false;
    if (tk) {
      const c = ticketConns.get(tk.j) || 0;
      if (c >= PER_TICKET) { res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '5' }); return res.end('too many'); }
      ticketConns.set(tk.j, c + 1);
    } else if (u.searchParams.has('t')) { res.writeHead(401, { 'content-type': 'text/plain' }); return res.end('ticket'); }
    else if (!PUB_POOL.take(gip)) { res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '10' }); return res.end('full'); }
    else pooled = true;
    // 앞단 프록시가 모아 보내지 않게(no-transform, x-accel-buffering), 처음 2KB를 채워 바로 열리게
    req.socket.setNoDelay(true); req.socket.setKeepAlive(true, 30000); req.socket.setTimeout(0);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(':' + ' '.repeat(2048) + '\nretry: 1500\n\n');
    clients.add(res);
    const seat = tk && tk.r === 'player' ? tk.s : tk && tk.r === 'admin' && /^p[1-8]$/.test(u.searchParams.get('seat') || '') ? u.searchParams.get('seat') : null;
    if (seat) seatConns[seat] = (seatConns[seat] || 0) + 1;
    res.seat = seat;
    // lite=1: 호가·체결·시장 정보 없이(방송·운영·심판·예비 노트북). book=코인: 그 코인만(선수 화면)
    res.lite = u.searchParams.get('lite') === '1';
    const bk = u.searchParams.get('book'); res.watch = bk && coinsNow().includes(bk) ? bk : null;
    res.sid = crypto.randomBytes(9).toString('base64url');
    sse(res, 'sid', { sid: res.sid, t: Date.now() });
    if (M) {
      const lm = /^(\d+)\.(\d+)$/.exec(String(req.headers['last-event-id'] || ''));
      const n = M.s.log.length;
      if (lm && lm[1] === String(M.id) && +lm[2] <= n && n - +lm[2] <= 4000) {
        // 다시 붙은 화면: 마지막으로 받은 번호 뒤부터만
        NET.resumes++;
        sse(res, 'resume', { id: M.id, from: +lm[2], w: Date.now(), evs: M.s.log.slice(+lm[2]), flow: flowPub(), skin: SKIN.id, skinAt: SKIN.at, cam: camPub(), viewer: VIEW.pub() }, M.id + '.' + n);
      } else hello(res);
      if (!res.lite) { const b0 = JSON.stringify(pick(bookSnap(), res.watch)); res.lastBook = b0; sseRaw(res, 'book', b0); sse(res, 'mkt', mktSnap()); sse(res, 'trades', pick(recentTrades(), res.watch)); }
      sse(res, 'presence', presence());
    }
    req.on('close', () => {
      clients.delete(res); if (seat) seatConns[seat] = Math.max(0, (seatConns[seat] || 1) - 1);
      if (pooled) PUB_POOL.give(gip);
      if (tk) { const c = (ticketConns.get(tk.j) || 1) - 1; if (c > 0) ticketConns.set(tk.j, c); else ticketConns.delete(tk.j); }
    });
    return;
  }
  if (p === '/api/ping') {
    // 왕복 재기와 시계 맞추기. 화면이 지난 왕복·실시간 줄 지연을 같이 알려 주면 운영 화면 좌석 표에 나온다
    const sid = String(u.searchParams.get('sid') || '');
    if (sid) for (const c of clients) if (c.sid === sid) { const rt = parseFloat(u.searchParams.get('rtt')); const lg = parseFloat(u.searchParams.get('lag')); if (rt >= 0 && rt < 60000) c.rtt = Math.round(rt); if (lg >= 0 && lg < 600000) c.lag = Math.round(lg); c.pingAt = Date.now(); break; }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end('{"t":' + Date.now() + '}');
  }
  if (p === '/api/log' && req.method === 'GET') {
    // 기록 나눠 받기(한 번에 2,000건): 처음 붙는 화면의 긴 기록, 빠진 번호 메우기. 꽉 찬 묶음은 압축해 기억해 둔다
    NET.logReqs++;
    if (!TICKETS.check(u.searchParams.get('t')) && !VIEW.limit.read(clientIp(req) || req.socket.remoteAddress || 'x')) return json({ ok: false, reason: 'slow' }, 429);
    if (!M) return json({ ok: false, reason: 'status' });
    if (String(u.searchParams.get('id') || '') !== String(M.id)) return json({ ok: false, reason: 'match' });
    const n = M.s.log.length;
    const from = Math.max(0, Math.floor(+u.searchParams.get('from') || 0));
    const to = Math.min(n, from + 2000, u.searchParams.has('to') ? Math.floor(+u.searchParams.get('to')) : n);
    if (!(to >= from) || from > n) return json({ ok: false, reason: 'range' });
    const full = from % 2000 === 0 && to === from + 2000; const key = M.id + '.' + from;
    let buf = full ? LOGC.get(key) : null; let gz = !!buf;
    if (!buf) {
      const raw = Buffer.from(JSON.stringify({ ok: true, id: M.id, from, evs: M.s.log.slice(from, to) }));
      if (full || raw.length > 8192) { buf = zlib.gzipSync(raw, { level: 6 }); gz = true; if (full) { LOGC.set(key, buf); if (LOGC.size > 64) LOGC.delete(LOGC.keys().next().value); } } else buf = raw;
    }
    if (gz && !/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) { buf = zlib.gunzipSync(buf); gz = false; }
    res.writeHead(200, Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store', vary: 'accept-encoding' }, gz ? { 'content-encoding': 'gzip' } : {}));
    return res.end(buf);
  }
  if (p === '/api/metrics' && req.method === 'GET') {
    // 지연·부하(코드·비밀값 없음): 주문 처리 시간, 거래소 왕복, 이벤트 루프 지연, 좌석별 왕복·실시간 줄 지연
    const mu = process.memoryUsage();
    return json({ ok: true, version: E.VERSION, upSec: Math.round(process.uptime()), act: pstat(MET.act), exec: pstat(MET.exec), loopMs: loopLast || loopNow(), viewers: clients.size, seats: presence(), net: NET, events: M ? M.s.log.length : 0, memMB: { rss: Math.round(mu.rss / 1e6), heap: Math.round(mu.heapUsed / 1e6) } });
  }
  if (p === '/api/watch' && req.method === 'POST') {
    // 이 화면이 보는 코인 바꾸기(호가·체결만 그 코인으로). 코드 없음: 자기 연결에만 영향
    let b;
    try { b = await readBody(req, 2000); } catch (e) { return json({ ok: false, reason: 'json' }, 400); }
    let c = null; for (const x of clients) if (x.sid && x.sid === String(b.sid || '')) { c = x; break; }
    if (!c) return json({ ok: false, reason: 'sid' });
    const coin = String(b.coin || '');
    if (!coinsNow().includes(coin)) return json({ ok: false, reason: 'coin' });
    c.watch = coin; const b0 = JSON.stringify(pick(bookSnap(), coin)); c.lastBook = b0; sseRaw(c, 'book', b0); sse(c, 'trades', pick(recentTrades(), coin));
    return json({ ok: true });
  }
  if (p === '/api/klines' && req.method === 'GET') {
    // 차트 봉: src = venue(경기 거래소) | binance | hyperliquid, tf = 초(1·5·15·60·300·900·3600·14400)
    const coin = String(u.searchParams.get('coin') || '');
    if (!coinsNow().includes(coin)) return json({ ok: false, reason: 'coin' }, 400);
    const src = String(u.searchParams.get('src') || 'venue');
    const id = M ? M.feedId : VENUE_ID;
    try { return json(await klines[id].get(src === 'venue' ? 'venue' : src, coin, +u.searchParams.get('tf') || 60, +u.searchParams.get('limit') || 300)); }
    catch (e) { return json({ ok: false, reason: 'error', note: e.message }); }
  }
  if (p === '/api/settings' && req.method === 'GET') {
    // 경기 설정과 프리셋(비밀값 없음)
    return json({ ok: true, current: CUR, presets: builtinPresets().concat(readPresets()), coins: COINS, defaults: E.normalizeOpts(BASE_SET, ENV).settings, exec: exec ? { label: exec.label, scale: exec.scale, kind: exec.kind || 'aster' } : null });
  }
  if (p === '/api/health') {
    // 상태 확인용(코드·선수 정보 없음): 시세 지연, 경기 상태, 보고 있는 화면 수, 체결 방식
    const f = F(); const ages = f.ages();
    const xs = exec ? exec.status() : null;
    return json({ ok: true, version: E.VERSION, venue: M ? M.opts.venue : V.label, feedOk: coinsNow().every((c) => ages[c] <= 3000), feedAgeMs: ages, match: M ? { id: M.id, status: M.s.status, round: M.s.round, exec: M.exec ? 'testnet' : 'paper' } : null, exec: xs ? { label: xs.label, testnet: xs.testnet, seatsWithKeys: Object.values(xs.seats).filter((x) => x.has).length, sent: xs.sent, fail: xs.fail } : null, viewers: clients.size, upSec: Math.round(process.uptime()) });
  }
  if (req.method === 'POST' && (p === '/api/login' || p === '/api/logout' || p === '/api/whoami')) {
    // 관리자 로그인: 아이디·비밀번호 → 30일 세션 토큰. whoami는 화면을 열 때 토큰이 아직 살아 있는지 본다. 틀린 시도는 좌석 코드와 같은 잠금(5분 20번)에 같이 센다
    const ip = clientIp(req);
    let b; try { b = await readBody(req, 2000); } catch (e) { return json({ ok: false, reason: 'json' }, 400); }
    if (p === '/api/logout') return json({ ok: ADMINS.logout(String(b.code || '')) });
    if (p === '/api/whoami') { const id = ADMINS.session(String(b.code || '')); return json({ ok: !!id, id }); }
    const t = Date.now(); const m = ip === null ? [] : (misses[ip] || (misses[ip] = []));
    while (m.length && t - m[0] > 300000) m.shift();
    if (m.length > 20) return json({ ok: false, reason: 'locked' });
    const token = ADMINS.login(b.id, b.password, ip);
    if (!token) { m.push(t); return json({ ok: false, reason: 'login' }); }
    return json({ ok: true, token, id: ADMINS.session(token) });
  }
  // 관리자가 부른 변경 요청은 답과 함께 감사 기록에 남긴다(자주 다시 읽는 상태 조회는 빼고)
  const auditJson = (w, b) => {
    if (!w || w.role !== 'admin' || p === '/api/venue' || p === '/api/hl/status') return;
    const raw = json;
    json = (o, c) => { ADMINS.audit(w.admin, p, { body: Object.assign({}, b, { code: undefined }), ok: !!(o && o.ok), reason: (o && (o.reason || o.msg)) || null }); return raw(o, c); };
  };
  if (req.method === 'POST' && p.startsWith('/api/hl/')) {
    // 선수 지갑 연결: 좌석 코드(또는 운영 코드 + 좌석)로. 개인키는 서버에서 만들고 화면으로 나가지 않는다
    if (!exec || !exec.agentStart) return json({ ok: false, reason: 'noexec', msg: '이 서버는 Hyperliquid 테스트넷 체결로 켜져 있지 않아요' });
    const ip = clientIp(req);
    let b; try { b = await readBody(req, 4000); } catch (e) { return json({ ok: false, reason: 'json' }, 400); }
    const seatK = /^p[1-8]$/.test(String(b.seat || '')) ? String(b.seat) : null;
    const w = who(b.code, seatK, ip);
    if (w && w.role === 'locked') return json({ ok: false, reason: 'locked' });
    if (!w || !seatK || (w.role !== 'admin' && w.pid !== seatK)) return json({ ok: false, reason: 'code' });
    auditJson(w, b);
    if (tooFast('hl' + seatK)) return json({ ok: false, reason: 'slow' });
    if (p === '/api/hl/status') {
      // 연결된 지갑이면 테스트넷 잔고를 새로 읽어 함께 준다(선수 화면이 '잔고 없음'을 미리 알려 주려고)
      if (exec.status().seats[seatK].has) await exec.refresh(seatK).catch(() => {});
      const x = exec.status().seats[seatK];
      return json({ ok: true, has: x.has, via: x.via, user: x.user, signer: x.signer, bal: x.bal, avail: x.avail, label: exec.label });
    }
    if (p === '/api/hl/agent') return json(exec.agentStart(seatK, String(b.master || ''), String(b.chainId || '')));
    if (p === '/api/hl/approve') {
      const r = await exec.agentFinish(seatK, String(b.signature || ''));
      if (r.ok) exec.prepare(seatK).catch((e) => log(`[테스트넷] ${seatK.slice(1)}번 좌석 계정 준비 실패 · ${e.message}`));
      return json(r);
    }
    return json({ ok: false, reason: 'path' }, 404);
  }
  if (req.method === 'POST' && p === '/api/brand') {
    const ip = clientIp(req);
    let b;
    try { b = await readBody(req, 900000); } catch (e) { return json({ ok: false, reason: 'big' }, 413); }
    const w = who(b.code, null, ip);
    if (w && w.role === 'locked') return json({ ok: false, reason: 'locked' });
    if (!w || w.role !== 'admin') return json({ ok: false, reason: 'code' });
    auditJson(w, Object.assign({}, b, { file: b.file ? '[file ' + String(b.file).length + 'B]' : undefined }));
    try { return json(brandEv(b)); } catch (e) { log('[오류] 로고 저장 · ' + e.message); return json({ ok: false, reason: 'error' }); }
  }
  if (req.method === 'POST' && p === '/api/viewer/admin') {
    // 시청 페이지 설정·예측 투표 운영. 관리자만. 읽기(state)만 빼고 모두 감사 기록에 남는다
    const ip = clientIp(req);
    let b; try { b = await readBody(req, 6000); } catch (e) { return json({ ok: false, reason: 'json' }, 400); }
    const w = who(b.code, null, ip);
    if (w && w.role === 'locked') return json({ ok: false, reason: 'locked' });
    if (!w || w.role !== 'admin') return json({ ok: false, reason: 'code' });
    const op = String(b.op || 'state');
    if (op === 'state') return json(VIEW.admin());
    auditJson(w, b);
    const pid = String(b.poll || '');
    let r;
    if (op === 'config') r = VIEW.setConfig(b);
    else if (op === 'poll') r = VIEW.createPoll(b);
    else if (op === 'close') r = VIEW.closePoll(pid);
    else if (op === 'resolve') r = VIEW.resolvePoll(pid, b.opt);
    else if (op === 'remove') r = VIEW.removePoll(pid);
    else return json({ ok: false, reason: 'op' });
    if (r.ok) { log(`[시청] ${w.admin} · ${op}${pid ? ' ' + pid : ''}`); viewerSend(); }
    if (r.ok && op === 'config') await ytTick(); // 새 채널은 바로 확인해서 운영 화면에 상태를 보여준다
    return json(Object.assign({}, r, { state: VIEW.admin() }));
  }
  const POSTS = ['/api/act', '/api/new', '/api/names', '/api/presets', '/api/seats', '/api/venue', '/api/venue/keys', '/api/venue/prepare', '/api/venue/flatten', '/api/venue/smoke', '/api/venue/fund'];
  if (req.method === 'POST' && POSTS.includes(p)) {
    const ip = clientIp(req);
    let b;
    try { b = await readBody(req, 20000); } catch (e) { return json({ ok: false, reason: 'json' }, 400); }
    if (p === '/api/act') {
      const t0 = performance.now(); let r;
      try { r = await act(b, ip); } catch (e) { log('[오류] 주문 처리 · ' + e.message); r = { ok: false, reason: 'error' }; }
      ring(MET.act, performance.now() - t0);
      return json(withDelta(r, b));
    }
    const w = who(b.code, null, ip);
    if (w && w.role === 'locked') return json({ ok: false, reason: 'locked' });
    if (!w || w.role !== 'admin') return json({ ok: false, reason: 'code' });
    auditJson(w, b);
    if (p.startsWith('/api/venue')) {
      if (!exec) return json({ ok: false, reason: 'noexec', msg: 'config.json에 exec(테스트넷 체결) 설정이 없어요' });
      if (p === '/api/venue') { feedFor(EXEC_FEED_ID); return json({ ok: true, status: venueStatus() }); }
      if (p === '/api/venue/smoke') {
        // 첫 주문 시험: 그 좌석 계정으로 가장 작은 수량을 사고 바로 판다. 테스트넷 경기가 진행 중이면 막는다
        const k = String(b.seat || '');
        if (!/^p[1-8]$/.test(k)) return json({ ok: false, msg: '좌석을 골라 주세요' });
        if (M && M.exec && !['setup', 'done'].includes(M.s.status)) return json({ ok: false, msg: '테스트넷 경기가 진행 중이라 시험 주문을 막았어요. 경기가 끝난 뒤나 시작 전에 눌러 주세요', status: venueStatus() });
        feedFor(EXEC_FEED_ID);
        const ff = feeds[EXEC_FEED_ID]; const marks = {};
        if (ff) for (const c of COINS) { const v = ff.mark(c); if (v > 0) marks[c] = v; }
        try {
          const r = await exec.smoke(k, { marks, coin: b.coin ? String(b.coin) : null });
          log(`[테스트넷] ${k.slice(1)}번 좌석 첫 주문 시험 · ${r.coin} ${r.qty} · 산 ${r.open.px} · 판 ${r.close.px} · ${r.open.ms + r.close.ms}ms${r.flat ? '' : ' · 포지션 남음'}`);
          return json({ ok: true, result: r, status: venueStatus() });
        } catch (e) { log(`[테스트넷] ${k.slice(1)}번 좌석 첫 주문 시험 실패 · ${e.message}`); return json({ ok: false, msg: e.message, code: e.code, status: venueStatus() }); }
      }
      if (p === '/api/venue/fund') {
        // 테스트 USDC: 운영자 지갑 등록·지우기, 좌석으로 보내기(Hyperliquid 테스트넷만)
        if (!exec.fundSeat) return json({ ok: false, msg: '이 거래소는 서버에서 테스트 자금을 보낼 수 없어요' });
        if (b.remove) { exec.removeFunder(); return json({ ok: true, status: venueStatus() }); }
        if (b.key) { const r = exec.setFunder(String(b.key)); if (r.ok) await exec.funderRefresh(); return json(Object.assign(r, { status: venueStatus() })); }
        const k = String(b.seat || '');
        if (!/^p[1-8]$/.test(k)) return json({ ok: false, msg: '좌석을 골라 주세요' });
        try { const r = await exec.fundSeat(k, b.amount); return json(Object.assign(r, { status: venueStatus() })); }
        catch (e) { log(`[테스트넷] ${k.slice(1)}번 좌석 USDC 보내기 실패 · ${e.message}`); return json({ ok: false, msg: e.message, status: venueStatus() }); }
      }
      if (p === '/api/venue/keys') {
        const k = String(b.seat || '');
        if (b.remove) { exec.removeKey(k); return json({ ok: true, status: venueStatus() }); }
        const r = exec.setKey(k, { key: String(b.key || ''), signer: b.signer ? String(b.signer).trim() : null, user: b.user ? String(b.user).trim() : null });
        return json(Object.assign(r, { status: venueStatus() }));
      }
      if (p === '/api/venue/prepare') {
        feedFor(EXEC_FEED_ID);
        const seats = b.seat ? [String(b.seat)] : Array.from({ length: 8 }, (_, i) => 'p' + (i + 1)).filter((k) => exec.has(k));
        const errs = {};
        await Promise.all(seats.map((k) => exec.prepare(k).catch((e) => { errs[k] = e.message; })));
        return json({ ok: !Object.keys(errs).length, errors: errs, status: venueStatus() });
      }
      if (p === '/api/venue/flatten') {
        if (M && M.exec && (M.s.status === 'running' || M.s.status === 'paused')) return json({ ok: false, reason: 'running', msg: '테스트넷 경기가 진행 중이에요. 경기를 끝내거나 중단한 뒤 정리해 주세요' });
        const errs = {};
        await Promise.all(Array.from({ length: 8 }, (_, i) => 'p' + (i + 1)).filter((k) => exec.has(k)).map((k) => exec.lock(k, async () => { await exec.refresh(k); for (const c of exec.coins) await exec.align(k, c, 0); }).catch((e) => { errs[k] = e.message; })));
        return json({ ok: !Object.keys(errs).length, errors: errs, status: venueStatus() });
      }
    }
    if (p === '/api/names') {
      if (!M || M.s.status !== 'setup') return json({ ok: false, reason: 'started' });
      const list = (Array.isArray(b.names) ? b.names : []).slice(0, 8).map((x) => [String((x && x[0]) || '').trim().slice(0, 16), String((x && x[1]) || '').trim().slice(0, 16), String((x && x[2]) || '').trim().toLowerCase()]);
      if (!list.length || list.some((x) => !x[0])) return json({ ok: false, reason: 'amount' });
      if (list.some((x) => x[2] && !/^0x[0-9a-f]{40}$/.test(x[2]))) return json({ ok: false, reason: 'address' });
      const all = (CFG.match.players || []).slice();
      list.forEach((x, i) => { all[i] = x[2] ? [x[0], x[1] || x[0], x[2]] : [x[0], x[1] || x[0]]; });
      if (list.some((x) => x[2])) await refreshLeague();
      if (!M || M.s.status !== 'setup') return json({ ok: false, reason: 'started' });
      CFG.match.players = all;
      fs.writeFileSync(NAMES_FILE, JSON.stringify(all, null, 2));
      newMatch(M.s.cfg.type, M.s.cfg.startCapital);
      return json({ ok: true });
    }
    if (p === '/api/seats') {
      // 좌석 코드 보기(관리자 로그인 필요). 코드는 data/codes.json 에 고정, 화면에서 새로 발급하지 않는다
      return json({ ok: true, seats: CODES.seats, referee: CODES.referee });
    }
    if (p === '/api/presets') {
      const name = String(b.name || '').trim().slice(0, 30);
      if (!name) return json({ ok: false, reason: 'name' });
      if (builtinPresets().some((x) => x.name === name)) return json({ ok: false, reason: 'builtin' });
      let list = readPresets().filter((x) => x.name !== name);
      if (!b.remove) {
        const r = E.normalizeOpts(b.settings, ENV);
        if (!r.ok) return json({ ok: false, reason: 'settings', errors: r.errors });
        list.push({ name, settings: r.settings });
        list = list.slice(-20);
      }
      fs.writeFileSync(PRESET_FILE, JSON.stringify(list, null, 2));
      return json({ ok: true, presets: builtinPresets().concat(list) });
    }
    if (b.expect && typeof b.expect === 'object' && b.expect.mid != null && String(b.expect.mid) !== String(M ? M.id : null)) return json({ ok: false, reason: 'stale', mid: M ? M.id : null });
    if (b.settings) {
      // 운영 화면 '경기 설정'으로 새 생존전 열기
      const r = E.normalizeOpts(b.settings, ENV);
      if (!r.ok) return json({ ok: false, reason: 'settings', errors: r.errors });
      CUR = r.settings;
      fs.writeFileSync(SET_FILE, JSON.stringify(CUR, null, 2));
      newMatch('survival', null);
      const missing = CUR.exec === 'testnet' ? Array.from({ length: CUR.players }, (_, i) => 'p' + (i + 1)).filter((k) => !exec.has(k)).map((k) => k.slice(1)) : [];
      return json({ ok: true, current: CUR, warn: missing.length ? '테스트넷 API 지갑이 없는 좌석: ' + missing.join(', ') + '번. 이 좌석은 주문할 수 없어요' : null });
    }
    if (!E.PRESETS[b.type]) return json({ ok: false, reason: 'type' });
    newMatch(b.type, Math.max(1000, Math.min(10000000, +b.capital || 0)) || null);
    return json({ ok: true });
  }
  res.writeHead(404); res.end('not found');
});

// ---------- 시작 ----------
if (ARGS.resume) resume(path.resolve(ARGS.resume));
else {
  const cur = path.join(DATA, 'current.json');
  if (fs.existsSync(cur) && !ARGS.fresh) { try { resume(JSON.parse(fs.readFileSync(cur, 'utf8')).file); } catch (e) { log('[복구] 지난 경기를 못 읽어 새로 열어요 · ' + e.message); } }
}
setInterval(loop, 250);
// 리그 프로필: 켤 때 한 번, 그 뒤 5분마다. 켤 때 아무 입력 없는 경기 전이고 좌석에 지갑이 있으면 프로필을 담아 다시 연다
refreshLeague().then(() => { if (M && M.s.status === 'setup' && (CFG.match.players || []).some((x) => x && x[2]) && fs.readFileSync(M.file, 'utf8').trim().split('\n').length === 1) newMatch(M.s.cfg.type, M.s.cfg.startCapital); });
setInterval(refreshLeague, 5 * 60e3).unref();
// 앞단 프록시(클라우드·Caddy)가 연결을 다시 쓰다가 서버가 먼저 끊어 502가 나지 않게
server.keepAliveTimeout = 65000; server.headersTimeout = 66000;
server.listen(PORT, () => {
  log(`Onchain Clash 경기 서버 ${E.VERSION} · http://localhost:${PORT} · 시세 ${V.label}${ARGS.replay ? ' (녹화 재생)' : ''}${exec ? ' · 테스트넷 체결 준비됨(' + exec.label + ')' : ''}`);
  log(`관리자 ${ADMINS.count()}명${ADMINS.count() ? '' : ' (없어요: node admins.js add 아이디 로 만들어 주세요)'} · 감사 기록 ${path.join(DATA, 'audit.jsonl')} · 좌석 코드는 ${path.join(DATA, 'codes.txt')}`);
  // 시세가 모든 코인에 들어오면 첫 경기를 연다(지난 경기를 이어 가는 중이면 그대로)
  if (!M) {
    const t0 = Date.now(); let warned = false;
    const wait = setInterval(() => {
      if (M) { clearInterval(wait); return; } // 그 사이 운영자가 경기를 만들었으면 덮지 않는다
      if (COINS.every((c) => mainFeed.mark(c) > 0)) { clearInterval(wait); const ty = CFG.match.type || 'survival'; newMatch(ty, ty === 'survival' ? null : CFG.match.capital); return; }
      if (!warned && Date.now() - t0 > 15000) { warned = true; log('[시세] 15초째 시세가 안 들어온 코인: ' + COINS.filter((c) => !(mainFeed.mark(c) > 0)).join(', ') + ' · 인터넷 연결과 config.json의 symbols 이름을 확인해 주세요(--list로 이름 보기)'); }
    }, 300);
  }
});
// 끌 때: 화면들에 알리고(다시 붙기), 기록은 이미 줄마다 저장돼 있다
let closing = false;
function shutdown() {
  if (closing) return; closing = true;
  log('끝내요 · 기록은 ' + (M ? M.file : DATA) + ' 에 남아 있어요');
  for (const c of clients) { try { c.write('event: bye\ndata: {}\n\n'); c.end(); } catch (e) {} }
  try { server.close(); } catch (e) {}
  for (const f of Object.values(feeds)) { try { f.stop(); } catch (e) {} }
  saveCandles();
  VIEW.flush();
  setTimeout(() => process.exit(0), 200);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// 한 요청의 오류로 경기 서버 전체가 꺼지지 않게(기록하고 계속 돈다)
process.on('unhandledRejection', (e) => log('[오류] 처리 안 된 작업 · ' + ((e && e.message) || e)));
process.on('uncaughtException', (e) => log('[오류] ' + ((e && e.stack) || e)));
