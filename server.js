#!/usr/bin/env node
/* Onchain Clash 현장용 경기 서버 · 0.3 (2026-12-05)
   운영 노트북 한 대에서 실행: node server.js            (Node 22 이상, 설치할 것 없음)
   - 거래소 공개 시세·호가를 받아 경기 엔진(engine.js)에 250ms마다 넣고, 모든 화면에 같은 기록을 흘려 준다(SSE).
   - 선수 주문은 서버가 그 순간 호가를 붙여 체결한다. 화면이 보낸 호가·시간은 받지 않는다.
   - 모든 입력은 data/match-*.jsonl 에 한 줄씩 남는다. 서버가 꺼졌다 켜져도 그 기록으로 그대로 이어 간다.
   - 주문·지갑·API 키·자금은 다루지 않는다(페이퍼 경기).
   옵션: --venue aster|variational|sim|<config의 venues 이름>  --port 8080  --bots(빈 좌석 봇, 리허설)
         --record data/feed.jsonl(Aster 원본 녹화)  --replay data/feed.jsonl [--loop](녹화 재생)
         --follow http://주서버:8080(예비 노트북: 기록만 따라 받기)  --resume 파일(예비 기록으로 이어서 주서버 되기)  --list(그 거래소 종목 이름 보기)
         --online(인터넷에 열 때: 긴 코드, 프록시 뒤 접속자 주소로 잠금)  상태 확인: GET /api/health
   0.3: 운영 화면 '경기 설정'(라운드·탈락 기준·최소 진입·투표·아이템, 프리셋), 경기 중 운영자 아이템,
        좌석 링크(코드 포함)·코드 재발급·접속 표시. 기록 시각은 한국 시각. */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const E = require('./engine.js');
const S = require('./sim.js');
const { makeFeed } = require('./feeds.js');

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

// ---------- 코드(운영·심판·좌석) ----------
function loadCodes() {
  const f = path.join(DATA, 'codes.json');
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  // 현장 LAN은 외우기 쉬운 숫자, 인터넷에 여는 --online 은 긴 영문·숫자 코드
  const ABC = 'abcdefghjkmnpqrstuvwxyz23456789';
  const pin = (n) => (ARGS.online ? Array.from({ length: n + 4 }, () => ABC[crypto.randomInt(ABC.length)]).join('') : String(crypto.randomInt(10 ** (n - 1), 10 ** n)));
  const c = { admin: pin(6), referee: pin(6), seats: {} };
  for (let i = 1; i <= 8; i++) c.seats['p' + i] = pin(4);
  saveCodes(c);
  return c;
}
function newPin(n) {
  const ABC = 'abcdefghjkmnpqrstuvwxyz23456789';
  return ARGS.online ? Array.from({ length: n + 4 }, () => ABC[crypto.randomInt(ABC.length)]).join('') : String(crypto.randomInt(10 ** (n - 1), 10 ** n));
}
function saveCodes(c) {
  fs.writeFileSync(path.join(DATA, 'codes.json'), JSON.stringify(c, null, 2));
  fs.writeFileSync(path.join(DATA, 'codes.txt'), `운영 코드 ${c.admin}\n심판 코드 ${c.referee}\n` + Object.entries(c.seats).map(([k, v]) => `${k.slice(1)}번 좌석 ${v}`).join('\n') + '\n');
}

// ---------- 예비 노트북: 주서버 기록을 따라 받기만 ----------
if (ARGS.follow) {
  const url = new URL('/api/stream', ARGS.follow);
  let file = null; let opened = 0;
  const connect = () => {
    http.get(url, (res) => {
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
          if (ev[1] === 'hello') {
            const d = JSON.parse(da[1]);
            file = path.join(DATA, `mirror-${d.id}.jsonl`);
            fs.writeFileSync(file, JSON.stringify({ opts: d.opts, id: d.id }) + '\n' + d.log.map((x) => JSON.stringify(x)).join('\n') + (d.log.length ? '\n' : ''));
            opened = d.log.length;
            log(`[예비] 경기 ${d.id} 기록 ${opened}건 받음 → ${file}`);
          } else if (ev[1] === 'evs' && file) {
            const evs = JSON.parse(da[1]);
            if (evs.length) fs.appendFileSync(file, evs.map((x) => JSON.stringify(x)).join('\n') + '\n');
          }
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
// 운영 화면에서 바꾼 선수 이름(경기 전에만)은 data/names.json 에 남아 다음 경기에도 쓴다
const NAMES_FILE = path.join(DATA, 'names.json');
if (fs.existsSync(NAMES_FILE)) { try { CFG.match.players = JSON.parse(fs.readFileSync(NAMES_FILE, 'utf8')); } catch (e) {} }
// 경기 설정(생존전): 운영 화면에서 정한 값은 data/settings.json, 저장한 프리셋은 data/presets.json
const ENV = { coins: Object.keys(V.symbols), x2Coin: CFG.match.x2Coin, x500Coin: CFG.match.x500Coin };
const SET_FILE = path.join(DATA, 'settings.json');
const PRESET_FILE = path.join(DATA, 'presets.json');
const BASE_SET = Object.assign({}, E.DEFAULTS, { capital: CFG.match.capital || E.DEFAULTS.capital }, CFG.match.settings || {});
let CUR = E.normalizeOpts(BASE_SET, ENV).settings;
if (fs.existsSync(SET_FILE)) { try { const r = E.normalizeOpts(JSON.parse(fs.readFileSync(SET_FILE, 'utf8')), ENV); if (r.ok) CUR = r.settings; } catch (e) {} }
const readPresets = () => { try { return JSON.parse(fs.readFileSync(PRESET_FILE, 'utf8')); } catch (e) { return []; } };
const builtinPresets = () => (CFG.presets || []).map((x) => ({ name: x.name, builtin: true, settings: E.normalizeOpts(x.settings, ENV).settings }));
const feed = makeFeed(V, { log, record: ARGS.record ? path.resolve(ARGS.record) : null, replay: ARGS.replay ? path.resolve(ARGS.replay) : null, loop: !!ARGS.loop });
const levels = (coin, side) => feed.levels(coin, side);

// ---------- 경기 ----------
let M = null; // { id, opts, s, file, bots }
let pending = []; // 이번 묶음에 화면으로 보낼 이벤트
let lastFt = 0;

function apply(ev) {
  const r = E.apply(M.s, ev);
  if (r.ok) { fs.appendFileSync(M.file, JSON.stringify(ev) + '\n'); pending.push(ev); }
  return r;
}

function matchOpts(type, capital) {
  const pr = E.PRESETS[type] || E.PRESETS.survival;
  const names = CFG.match.players || [];
  const sv = type === 'survival' ? E.normalizeOpts(Object.assign({}, CUR, capital ? { capital } : {}), ENV) : null;
  const players = Array.from({ length: sv ? sv.players : pr.n }, (_, i) => {
    const nm = names[i] || ['선수 ' + (i + 1), 'Player ' + (i + 1)];
    return { id: 'p' + (i + 1), name: nm[0], en: nm[1] || nm[0], team: type === 'allstar' ? (CFG.match.teams || [['불장', 'Bulls'], ['곰장', 'Bears'], ['횡보', 'Crabs'], ['펌핑', 'Pumps']])[i >> 1][0] : null, role: type === 'duel' ? (i ? '크리에이터' : '챌린저') : '' };
  });
  const prices = {};
  for (const c of COINS) { const m = feed.mark(c); if (m > 0) prices[c] = m; }
  const o = { type, players, prices, coins: COINS, startCapital: capital || CFG.match.capital || 100000, feeRate: V.feeRate != null ? V.feeRate : 0.0002, x2Coin: CFG.match.x2Coin, x500Coin: CFG.match.x500Coin, venue: V.label, ft0: Date.now() };
  if (sv) { Object.assign(o, sv.opts, { players, prices, feeRate: o.feeRate, venue: o.venue, ft0: o.ft0 }); for (const k of Object.keys(prices)) if (!o.coins.includes(k)) delete prices[k]; }
  return o;
}

function newMatch(type, capital) {
  if (M && (M.s.status === 'running' || M.s.status === 'paused' || M.s.status === 'break')) { apply({ type: 'abort' }); flush(); }
  const id = Date.now();
  const opts = matchOpts(type, capital);
  const file = path.join(DATA, `match-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ opts, id }) + '\n');
  fs.writeFileSync(path.join(DATA, 'current.json'), JSON.stringify({ file }));
  M = { id, opts, s: E.createMatch(opts), file, bots: ARGS.bots ? S.bots(id % 100000, E.createMatch(opts).order) : null };
  lastFt = Math.max(lastFt, opts.ft0);
  log(`[경기] 새 경기 ${E.PRESETS[type] ? E.PRESETS[type].ko : type} · ${opts.players.length}명 · ${V.label}`);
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
  if (out !== file) fs.writeFileSync(out, JSON.stringify(head) + '\n' + lines.slice(0, n).map((x) => JSON.stringify(x)).join('\n') + (n ? '\n' : ''));
  fs.writeFileSync(path.join(DATA, 'current.json'), JSON.stringify({ file: out }));
  M = { id: head.id, opts: head.opts, s, file: out, bots: ARGS.bots ? S.bots(head.id % 100000, s.order) : null };
  lastFt = Math.max(lastFt, s.ft || 0);
  if (s.status === 'running') { E.apply(s, { type: 'pause', why: 'feed' }) .ok && fs.appendFileSync(out, JSON.stringify({ type: 'pause', why: 'feed' }) + '\n'); }
  log(`[복구] 경기 ${head.id} 기록 ${n}건으로 이어 가요 · 상태 ${s.status}${s.status === 'paused' ? ' (운영 화면에서 재개를 눌러요)' : ''}`);
}

// ---------- 250ms 시계 ----------
let lastT = Date.now();
function loop() {
  const t = Date.now(); const dt = Math.min(2000, t - lastT); lastT = t;
  if (!M) return;
  const s = M.s;
  const ages = feed.ages();
  const worst = Math.max(...COINS.map((c) => ages[c]));
  if (s.status === 'running' && worst > 10000) { apply({ type: 'pause', why: 'feed' }); log('[시세] 10초 넘게 안 들어와 경기 시계를 멈췄어요'); }
  if (s.status === 'running' || s.status === 'setup' || s.status === 'break') {
    const px = {};
    for (const c of COINS) if (ages[c] <= 3000) { const m = feed.mark(c); if (m > 0) px[c] = m; }
    lastFt = Math.max(lastFt + 1, t);
    if (Object.keys(px).length || s.status === 'running') apply({ type: 'tick', t: s.status === 'running' ? s.t + dt : s.t, px, ft: lastFt });
  }
  if (M.bots && M.s.status === 'running') {
    for (const a of S.decide(E, M.s, M.bots)) {
      if (ages[a.coin] > 3000 && (a.type === 'order' || a.type === 'close')) continue;
      a.t = M.s.t;
      E.attachBook(M.s, a, levels);
      apply(a);
    }
  }
  flush();
}

// ---------- 화면으로 흘려 보내기(SSE) ----------
const clients = new Set();
const seatConns = {}; // 좌석별 열린 화면 수(접속 표시용, 코드 없음)
const lastAct = {}; // 좌석별 마지막 입력 시각
function presence() { const o = {}; for (let i = 1; i <= 8; i++) { const k = 'p' + i; o[k] = { n: seatConns[k] || 0, ago: lastAct[k] ? Math.round((Date.now() - lastAct[k]) / 1000) : null }; } return o; }
setInterval(() => { if (clients.size) { const pr = presence(); for (const c of clients) sse(c, 'presence', pr); } }, 2000);
function sse(res, event, data) { try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) {} }
function flush() { if (!pending.length) return; const evs = pending; pending = []; for (const c of clients) sse(c, 'evs', evs); }
function hello(res) { const d = { id: M.id, opts: M.opts, log: M.s.log, venue: V.label }; if (res) sse(res, 'hello', d); else for (const c of clients) sse(c, 'hello', d); }
function bookSnap() { const o = {}; for (const c of COINS) o[c] = { asks: (feed.levels(c, 'asks') || []).slice(0, 10), bids: (feed.levels(c, 'bids') || []).slice(0, 10) }; return o; }
setInterval(() => { if (clients.size) { const b = bookSnap(); for (const c of clients) sse(c, 'book', b); } }, 500);
setInterval(() => { const f = { age: feed.ages(), venue: V.label, info: feed.info ? feed.info() : null }; for (const c of clients) sse(c, 'feed', f); }, 1000);

// ---------- 누가 무엇을 할 수 있나 ----------
const PLAYER_EV = new Set(['order', 'close', 'undo', 'ban']);
const ADMIN_EV = new Set(['config', 'toggle', 'x2coin', 'x500coin', 'capital', 'grant', 'vote', 'start', 'pause', 'resume', 'next', 'end', 'abort', 'x2', 'item', 'order', 'close', 'undo', 'ban']);
const KEYS = ['type', 'pid', 'coin', 'side', 'margin', 'lev', 'target', 'ranks', 'item', 'n', 'ev', 'on', 'minutes', 'baseLev', 'amount', 'kind', 'mult', 'sec'];
function clean(ev) {
  const o = {};
  for (const k of KEYS) if (ev[k] != null) o[k] = ev[k];
  for (const k of ['margin', 'lev', 'n', 'minutes', 'baseLev', 'amount', 'mult', 'sec']) if (o[k] != null) o[k] = Number(o[k]);
  if (o.ranks) o.ranks = Array.isArray(o.ranks) ? o.ranks.slice(0, 3).map(String) : [];
  for (const k of ['type', 'pid', 'coin', 'side', 'target', 'item', 'ev', 'kind']) if (o[k] != null) o[k] = String(o[k]).slice(0, 24);
  if (o.on != null) o.on = !!o.on;
  return o;
}
// 코드를 5분 안에 20번 넘게 틀린 주소는 5분 동안 막는다
const misses = {};
// 접속한 사람의 주소. 클라우드에서는 앞단 프록시(Vercel·Caddy·Render)가 모든 요청을 대신 보내서
// 소켓 주소가 전부 같아요. 그대로 쓰면 누가 코드를 20번 틀리는 순간 모두가 잠기니, --online 에서는
// 프록시가 붙여 주는 진짜 주소를 쓰고, 그 값이 없으면 잠금을 걸지 않아요(온라인 코드는 8~10자라 대입이 안 돼요).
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
  if (code && code === CODES.admin) return { role: 'admin' };
  if (seat && CODES.seats[seat] && code === CODES.seats[seat]) return { role: 'player', pid: seat };
  m.push(t);
  return null;
}
const bucket = {};
function tooFast(key) { const t = Date.now(); const b = (bucket[key] = (bucket[key] || []).filter((x) => t - x < 1000)); b.push(t); return b.length > 8; }

function act(body, ip) {
  if (!M) return { ok: false, reason: 'status' };
  const w = who(body.code, body.seat, ip);
  if (!w) return { ok: false, reason: 'code' };
  if (w.role === 'locked') return { ok: false, reason: 'locked' };
  const ev = clean(body.ev || {});
  if (w.role === 'player') { if (!PLAYER_EV.has(ev.type)) return { ok: false, reason: 'role' }; ev.pid = w.pid; if (M.bots && M.bots.b[w.pid]) M.bots.b[w.pid].human = true; }
  else if (!ADMIN_EV.has(ev.type)) return { ok: false, reason: 'role' };
  if (tooFast(w.pid || 'admin')) return { ok: false, reason: 'slow' };
  if (ev.type === 'order' || ev.type === 'close') {
    if (!COINS.includes(ev.coin)) return { ok: false, reason: 'coin' };
    if (feed.age(ev.coin) > 3000) return { ok: false, reason: 'stale' };
    E.attachBook(M.s, ev, levels);
    if (!ev.ob && (ev.type === 'order' || M.s.players[ev.pid] && M.s.players[ev.pid].pos[ev.coin])) return { ok: false, reason: 'book' };
  }
  const r = apply(ev);
  if (r.ok && w.role === 'player') lastAct[w.pid] = Date.now();
  if (r.ok) { log(`[입력] ${w.role === 'admin' ? '운영' : ev.pid} ${ev.type}${ev.kind ? ' ' + ev.kind : ''}${ev.coin ? ' ' + ev.coin : ''}${ev.side ? ' ' + ev.side : ''}${ev.lev ? ' ' + ev.lev + 'x' : ''}`); flush(); }
  return r;
}

// ---------- 페이지 ----------
const APP = fs.readFileSync(path.join(__dirname, 'public', 'app.html'), 'utf8');
const ALL = ['admin', 'player', 'broadcast-ko', 'broadcast-en', 'referee', 'rules'];
function page(live) {
  const tag = `<script>window.CLASH_LIVE=${JSON.stringify(Object.assign({ venue: V.label, bots: !!ARGS.bots }, live)).replace(/</g, '\\u003c')}</script>`;
  const i = APP.indexOf('<script>');
  return APP.slice(0, i) + tag + APP.slice(i);
}
function index(req) {
  const ips = Object.values(os.networkInterfaces()).flat().filter((x) => x && x.family === 'IPv4' && !x.internal).map((x) => x.address);
  // 클라우드에서는 접속한 주소(https) 그대로, 현장에서는 이 노트북의 LAN 주소로 링크를 보여 줘요
  const host = String(req.headers.host || '');
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http';
  const local = /^(localhost|127\.)/i.test(host);
  const base = host && !local && /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) ? `${proto}://${host}` : `http://${ips[0] || 'localhost'}:${PORT}`;
  const where = ARGS.online ? '인터넷에 열려 있어요. 운영·좌석 코드는 필요한 사람에게만 따로 보내 주세요.' : '같은 와이파이·LAN에서만 열어요.';
  const row = (h, t, n) => `<li><a href="${h}">${t}</a> <code>${base}${h}</code>${n ? ' · ' + n : ''}</li>`;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Onchain Clash 경기 서버</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:760px;margin:32px auto;padding:0 16px}code{font-size:13px;background:#eef2f6;padding:2px 6px;border-radius:5px}li{margin:6px 0}</style><h1>Onchain Clash 경기 서버</h1><p>시세: ${V.label}${ARGS.replay ? ' (녹화 재생)' : ''}${ARGS.bots ? ' · 빈 좌석은 봇' : ''}. ${where}</p><h2>운영·심판</h2><ul>${row('/admin', '운영 화면', '운영 코드 필요')}${row('/referee', '심판석')}</ul><h2>방송(OBS 브라우저 소스 1920×1080)</h2><ul>${row('/broadcast/ko?obs=1', '방송 KO')}${row('/broadcast/en?obs=1', '방송 EN')}</ul><h2>선수 좌석</h2><ul>${Array.from({ length: 8 }, (_, i) => row('/player/' + (i + 1), (i + 1) + '번 좌석', '좌석 코드 필요')).join('')}</ul>`;
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const html = (s) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(s); };
  const json = (o, code) => { res.writeHead(code || 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  const p = u.pathname;
  if (p === '/') return html(index(req));
  if (p === '/admin') return html(page({ role: 'admin', views: ALL }));
  if (p === '/referee') return html(page({ role: 'referee', views: ['referee', 'broadcast-ko', 'rules'] }));
  let m = /^\/broadcast\/(ko|en)$/.exec(p);
  if (m) return html(page({ role: 'broadcast', views: ['broadcast-' + m[1]], obs: u.searchParams.get('obs') === '1' }));
  m = /^\/player\/([1-8])$/.exec(p);
  if (m) return html(page({ role: 'player', seat: 'p' + m[1], views: ['player', 'rules'] }));
  if (p === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 1500\n\n');
    clients.add(res);
    const seat = /^p[1-8]$/.test(u.searchParams.get('seat') || '') ? u.searchParams.get('seat') : null;
    if (seat) seatConns[seat] = (seatConns[seat] || 0) + 1;
    if (M) { hello(res); sse(res, 'book', bookSnap()); sse(res, 'presence', presence()); }
    req.on('close', () => { clients.delete(res); if (seat) seatConns[seat] = Math.max(0, (seatConns[seat] || 1) - 1); });
    return;
  }
  if (p === '/api/settings' && req.method === 'GET') {
    // 경기 설정과 프리셋(비밀값 없음)
    return json({ ok: true, current: CUR, presets: builtinPresets().concat(readPresets()), coins: COINS, defaults: E.normalizeOpts(BASE_SET, ENV).settings });
  }
  if (p === '/api/health') {
    // 상태 확인용(코드·선수 정보 없음): 시세 지연, 경기 상태, 보고 있는 화면 수
    const ages = feed.ages();
    return json({ ok: true, venue: V.label, feedOk: COINS.every((c) => ages[c] <= 3000), feedAgeMs: ages, match: M ? { id: M.id, status: M.s.status, round: M.s.round } : null, viewers: clients.size, upSec: Math.round(process.uptime()) });
  }
  if (req.method === 'POST' && (p === '/api/act' || p === '/api/new' || p === '/api/names' || p === '/api/presets' || p === '/api/seats')) {
    const ip = clientIp(req);
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', () => {
      let b = {};
      try { b = JSON.parse(body || '{}'); } catch (e) { return json({ ok: false, reason: 'json' }, 400); }
      if (p === '/api/act') return json(act(b, ip));
      const w = who(b.code, null, ip);
      if (w && w.role === 'locked') return json({ ok: false, reason: 'locked' });
      if (!w || w.role !== 'admin') return json({ ok: false, reason: 'code' });
      if (p === '/api/names') {
        if (!M || M.s.status !== 'setup') return json({ ok: false, reason: 'started' });
        const list = (Array.isArray(b.names) ? b.names : []).slice(0, 8).map((x) => [String((x && x[0]) || '').trim().slice(0, 16), String((x && x[1]) || '').trim().slice(0, 16)]);
        if (!list.length || list.some((x) => !x[0])) return json({ ok: false, reason: 'amount' });
        const all = (CFG.match.players || []).slice();
        list.forEach((x, i) => { all[i] = [x[0], x[1] || x[0]]; });
        CFG.match.players = all;
        fs.writeFileSync(NAMES_FILE, JSON.stringify(all, null, 2));
        newMatch(M.s.cfg.type, M.s.cfg.startCapital);
        return json({ ok: true });
      }
      if (p === '/api/seats') {
        // 좌석 코드 보기·새로 발급(운영 코드 필요). 바꾸면 그 좌석의 예전 코드는 바로 막혀요.
        if (b.rotate) {
          const k = String(b.rotate);
          if (!/^p[1-8]$/.test(k)) return json({ ok: false, reason: 'player' });
          CODES.seats[k] = newPin(4); saveCodes(CODES);
          log(`[코드] ${k.slice(1)}번 좌석 코드를 새로 발급했어요`);
        }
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
      if (b.settings) {
        // 운영 화면 '경기 설정'으로 새 생존전 열기
        const r = E.normalizeOpts(b.settings, ENV);
        if (!r.ok) return json({ ok: false, reason: 'settings', errors: r.errors });
        CUR = r.settings;
        fs.writeFileSync(SET_FILE, JSON.stringify(CUR, null, 2));
        newMatch('survival', null);
        return json({ ok: true, current: CUR });
      }
      if (!E.PRESETS[b.type]) return json({ ok: false, reason: 'type' });
      newMatch(b.type, Math.max(1000, Math.min(10000000, +b.capital || 0)) || null);
      return json({ ok: true });
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});

// ---------- 시작 ----------
feed.start();
if (ARGS.resume) resume(path.resolve(ARGS.resume));
else {
  const cur = path.join(DATA, 'current.json');
  if (fs.existsSync(cur) && !ARGS.fresh) { try { resume(JSON.parse(fs.readFileSync(cur, 'utf8')).file); } catch (e) { log('[복구] 지난 경기를 못 읽어 새로 열어요 · ' + e.message); } }
}
setInterval(loop, 250);
server.listen(PORT, () => {
  log(`Onchain Clash 경기 서버 · http://localhost:${PORT} · 시세 ${V.label}${ARGS.replay ? ' (녹화 재생)' : ''}`);
  log(`운영 코드 ${CODES.admin} · 좌석 코드는 ${path.join(DATA, 'codes.txt')}`);
  // 시세가 모든 코인에 들어오면 첫 경기를 연다(지난 경기를 이어 가는 중이면 그대로)
  if (!M) {
    const t0 = Date.now(); let warned = false;
    const wait = setInterval(() => {
      if (COINS.every((c) => feed.mark(c) > 0)) { clearInterval(wait); const ty = CFG.match.type || 'survival'; newMatch(ty, ty === 'survival' ? null : CFG.match.capital); return; }
      if (!warned && Date.now() - t0 > 15000) { warned = true; log('[시세] 15초째 시세가 안 들어온 코인: ' + COINS.filter((c) => !(feed.mark(c) > 0)).join(', ') + ' · 인터넷 연결과 config.json의 symbols 이름을 확인해 주세요(--list로 이름 보기)'); }
    }, 300);
  }
});
process.on('SIGINT', () => { log('끝내요 · 기록은 ' + (M ? M.file : DATA) + ' 에 남아 있어요'); feed.stop(); process.exit(0); });
