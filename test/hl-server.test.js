// node --test · 서버 + Hyperliquid 테스트넷 체결(흉내 거래소): 선수 지갑 연결 → 테스트넷 경기 → 주문이 거래소 체결값으로 기록
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const { adminToken } = require('./admin-login');
const fs = require('fs'); const os = require('os'); const path = require('path');
const H = require('../hl.js'); const V = require('../evm.js');
const { startMockHl } = require('./mock-hl.js');
const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = []; test.after(() => { for (const p of procs) try { p.kill('SIGKILL'); } catch (e) {} });
async function waitFor(fn, ms, what) { const t = Date.now(); while (Date.now() - t < (ms || 8000)) { try { const v = await fn(); if (v) return v; } catch (e) {} await sleep(100); } throw new Error('timeout: ' + (what || '')); }
const USER_KEY = '0x' + '42'.repeat(32); const USER = V.addressOf(USER_KEY);

test('지갑 연결한 좌석의 주문이 Hyperliquid 테스트넷 체결값으로 기록된다', { timeout: 60000 }, async () => {
  const mk = await startMockHl();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-hls-'));
  const port = 27000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  const p = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--venue', 'sim', '--exec', 'hyperliquid', '--exec-feed', 'sim', '--exec-rest', 'http://127.0.0.1:' + mk.port, '--port', String(port), '--data', data, '--fresh'], { stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  try {
    await waitFor(() => fetch(base + '/api/health').then((r) => r.ok), 10000, 'up');
    const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);
    const P = (u, b) => fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
    const page = await fetch(base + '/player/1').then((r) => r.text());
    assert.ok(/"wallet":\{"label":"Hyperliquid/.test(page), 'player page knows wallet connect is available');
    // 다른 좌석 코드로는 못 함
    assert.equal((await P('/api/hl/agent', { code: codes.seats.p2, seat: 'p1', master: USER, chainId: '0x66eee' })).reason, 'code');
    assert.equal((await P('/api/hl/status', { code: codes.seats.p1, seat: 'p1' })).has, false);
    const a = await P('/api/hl/agent', { code: codes.seats.p1, seat: 'p1', master: USER, chainId: '0x66eee' });
    assert.ok(a.ok && a.typed && a.typed.primaryType === 'HyperliquidTransaction:ApproveAgent', JSON.stringify(a));
    const g = V.sign(H.userHash(a.typed), USER_KEY);
    await sleep(150);
    const f = await P('/api/hl/approve', { code: codes.seats.p1, seat: 'p1', signature: '0x' + g.r.toString(16).padStart(64, '0') + g.s.toString(16).padStart(64, '0') + g.v.toString(16) });
    assert.ok(f.ok, JSON.stringify(f));
    await sleep(150);
    const s1 = await P('/api/hl/status', { code: codes.seats.p1, seat: 'p1' });
    assert.ok(s1.has && s1.via === 'wallet');
    // 테스트넷 경기
    const nw = await P('/api/new', { code: codes.admin, settings: { exec: 'testnet', players: 2, capital: 10000, rounds: [{ min: 3, keep: 1, lev: 20 }] } });
    assert.ok(nw.ok, JSON.stringify(nw));
    await sleep(800);
    assert.ok((await P('/api/act', { code: codes.admin, ev: { type: 'start' } })).ok);
    await sleep(600);
    const r = await P('/api/act', { code: codes.seats.p1, seat: 'p1', ev: { type: 'order', coin: 'BTC', side: 'long', margin: 100, lev: 10 }, cid: 'hlorder0001' });
    assert.ok(r.ok, JSON.stringify(r) + '\n' + out.slice(-800));
    assert.ok(r.fill && r.fill.px > 0, 'exchange fill price');
    const h = await fetch(base + '/api/health').then((x) => x.json());
    const lg = await fetch(`${base}/api/log?id=${h.match.id}&from=0`).then((x) => x.json());
    assert.ok(lg.evs.some((e) => e.type === 'order' && e.pid === 'p1' && e.x && e.x.px === r.fill.px), 'logged with the venue fill');
    assert.ok(mk.users[USER.toLowerCase()].pos.BTC > 0, 'position on the testnet account');
    // 지갑 없는 좌석은 이유와 함께 거절
    await sleep(150);
    assert.equal((await P('/api/act', { code: codes.seats.p2, seat: 'p2', ev: { type: 'order', coin: 'BTC', side: 'long', margin: 100, lev: 10 } })).reason, 'venuekey');
    const mt = await fetch(base + '/api/metrics').then((x) => x.json());
    assert.ok(mt.exec && mt.exec.n >= 1);
  } finally { mk.close(); }
});
