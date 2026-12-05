// node --test · 선수 화면 스킨: 운영자만 바꾸고, 모든 화면에 바로 가고, 다시 켜도 남는다. config.json skins 합치기와 로고 파일
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const { adminToken } = require('./admin-login');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.join(__dirname, '..');
const procs = [];
function start(args) {
  const p = spawn(process.execPath, [path.join(ROOT, 'server.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = ''; p.stdout.on('data', (d) => { p.out += d; }); p.stderr.on('data', (d) => { p.out += d; });
  procs.push(p); return p;
}
async function waitFor(fn, ms, what) { const t = Date.now(); while (Date.now() - t < (ms || 8000)) { try { const v = await fn(); if (v) return v; } catch (e) {} await sleep(100); } throw new Error('timeout: ' + (what || '')); }
function stream(url) {
  const ctrl = new AbortController(); const o = { hello: [], skins: [], close: () => ctrl.abort() };
  (async () => {
    try {
      const r = await fetch(url, { signal: ctrl.signal }); const rd = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const blk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(blk); const da = /^data: (.*)$/m.exec(blk);
          if (!ev || !da) continue;
          const d = JSON.parse(da[1]);
          if (ev[1] === 'hello') o.hello.push(d); else if (ev[1] === 'skin') o.skins.push(d);
        }
      }
    } catch (e) {}
  })();
  return o;
}
const post = async (base, p, body) => { await sleep(140); return fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json()); };
const live = (html) => JSON.parse(/window\.CLASH_LIVE=(\{.*?\})<\/script>/s.exec(html)[1].replace(/\\u003c/g, '<'));
test.after(() => { for (const p of procs) try { p.kill('SIGKILL'); } catch (e) {} });

test('스킨: 운영자만 바꾸고 모든 화면에 가며 다시 켜도 남는다', { timeout: 60000 }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-skin-'));
  const logos = fs.mkdtempSync(path.join(os.tmpdir(), 'clash-logos-'));
  fs.writeFileSync(path.join(logos, 'koto-test.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#f0a"/></svg>');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  cfg.skins = {
    bullet: { hide: true },
    koto: { name: 'Koto', bg: '#101010', fg: '#ff00aa', dark: true, logo: '/logos/koto-test.svg', vars: { '--vacc': '#ff00aa', 'bad key': 'x', '--vink': 'url(javascript:1)' } },
    gmgn: { logo: '/logos/missing.svg', bg: 'red; x', name: 'GMGN Clan' },
    'Bad Id': { name: 'x' }
  };
  const cfgFile = path.join(data, 'cfg.json'); fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const port = 24000 + Math.floor(Math.random() * 2000); const base = 'http://127.0.0.1:' + port;
  const args = ['--venue', 'sim', '--port', String(port), '--data', data, '--config', cfgFile, '--logos', logos];
  let srv = start([...args, '--fresh']);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up');
  const codes = JSON.parse(fs.readFileSync(path.join(data, 'codes.json'), 'utf8')); codes.admin = await adminToken(base);

  // 페이지에 합친 스킨 목록: 뺀 것(bullet)은 없고, 새 것(koto)은 끝에, 틀린 값은 버린다
  const L = live(await fetch(base + '/player/1').then((r) => r.text()));
  const ids = L.skins.map((k) => k.id);
  assert.ok(!ids.includes('bullet'), 'hidden skin is gone');
  assert.ok(ids.includes('hyperliquid') && ids.includes('risex') && ids[0] === 'nouns');
  assert.equal(ids[ids.length - 1], 'koto');
  assert.ok(!ids.includes('Bad Id'));
  const koto = L.skins.find((k) => k.id === 'koto');
  assert.equal(koto.custom, true); assert.equal(koto.logo, '/logos/koto-test.svg');
  assert.deepEqual(koto.vars, { '--vacc': '#ff00aa' }, 'only safe css vars');
  const gm = L.skins.find((k) => k.id === 'gmgn');
  assert.equal(gm.name, 'GMGN Clan'); assert.equal(gm.bg, '#0c0e0d', 'bad colour ignored'); assert.equal(gm.logo, undefined, 'missing logo file ignored');
  assert.equal(L.skin, 'auto');

  // 로고 파일: 그 폴더 안의 그림만, 스크립트는 못 돌게
  const lr = await fetch(base + '/logos/koto-test.svg');
  assert.equal(lr.status, 200); assert.equal(lr.headers.get('content-type'), 'image/svg+xml');
  assert.match(lr.headers.get('content-security-policy') || '', /default-src 'none'/);
  for (const bad of ['/logos/../config.json', '/logos/%2e%2e/config.json', '/logos/x.html', '/logos/.hidden.svg', '/logos/missing.svg']) assert.equal((await fetch(base + bad)).status, 404, bad);

  const S = stream(base + '/api/stream');
  // 경기가 없어도 스킨은 바꿀 수 있다. 선수 코드로는 못 바꾸고, 없는 스킨·뺀 스킨은 안 된다
  assert.equal((await post(base, '/api/act', { code: codes.seats.p1, seat: 'p1', ev: { type: 'skin', kind: 'aster' } })).reason, 'role');
  assert.equal((await post(base, '/api/act', { code: 'nope', ev: { type: 'skin', kind: 'aster' } })).reason, 'code');
  assert.equal((await post(base, '/api/act', { code: codes.admin, ev: { type: 'skin', kind: 'bullet' } })).reason, 'skin');
  assert.equal((await post(base, '/api/act', { code: codes.admin, ev: { type: 'skin', kind: 'binance' } })).reason, 'skin');
  assert.ok((await post(base, '/api/act', { code: codes.admin, ev: { type: 'skin', kind: 'koto' } })).ok);
  await waitFor(() => S.skins.some((x) => x.id === 'koto'), 4000, 'skin event');
  assert.equal(live(await fetch(base + '/admin').then((r) => r.text())).skin, 'koto');
  const sj = JSON.parse(fs.readFileSync(path.join(data, 'skin.json'), 'utf8'));
  assert.equal(sj.id, 'koto'); assert.ok(sj.at > 0, 'operator change time kept');

  // 경기를 만들면 hello에도 실린다
  const nw = await post(base, '/api/new', { code: codes.admin, settings: { players: 2, capital: 10000, rounds: [{ min: 1, keep: 1, lev: 20 }] } });
  assert.ok(nw.ok, JSON.stringify(nw));
  const S2 = stream(base + '/api/stream');
  await waitFor(() => S2.hello.length, 6000, 'hello');
  assert.equal(S2.hello[S2.hello.length - 1].skin, 'koto');
  S.close(); S2.close();

  // 다시 켜도 남는다(경기 기록은 지우지 않고)
  srv.kill('SIGKILL'); await sleep(300);
  srv = start(args);
  await waitFor(() => fetch(base + '/').then((r) => r.ok), 8000, 'server up again');
  assert.equal(live(await fetch(base + '/player/2').then((r) => r.text())).skin, 'koto');
  assert.ok((await post(base, '/api/act', { code: await adminToken(base), ev: { type: 'skin', kind: 'auto' } })).ok);
  assert.equal(live(await fetch(base + '/player/2').then((r) => r.text())).skin, 'auto');
});
