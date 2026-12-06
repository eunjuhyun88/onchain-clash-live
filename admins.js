// 관리자 계정·로그인·감사 기록(OPS-4)
// - 관리자마다 아이디·비밀번호(scrypt 해시만 저장). 데이터 폴더 admins.json 또는 환경변수 ADMIN_USERS("아이디:salt:hash,…", 서버에 셸이 없는 배포용)
// - 로그인하면 30일짜리 세션 토큰. 화면은 이 토큰을 예전 운영 코드 자리에 넣어 보낸다.
//   세션은 sessions.json에 토큰 해시로만 남겨 서버를 다시 켜도 이어진다. 계정을 지우면 그 세션도 끝난다
// - 감사 기록 audit.jsonl: 한 줄에 { t, admin, action, detail, prev, hash }, hash = sha256(prev + 이 줄 내용). 한 줄이라도 고치거나 빼면 verify가 그 줄을 짚는다
// 명령: node admins.js add 아이디 [--data 폴더] · node admins.js hash 아이디 · node admins.js verify [--data 폴더]
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const GENESIS = '0'.repeat(64);
const SESSION_MS = 30 * 24 * 3600e3;
const ID_RE = /^[a-z0-9_.-]{2,32}$/;
const SECRET_RE = /code|key|secret|pass|priv|sig|token|mnemonic/i;

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') };
}
function parseEnv(s) {
  const out = {};
  for (const part of String(s || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const [id, salt, hash] = part.split(':');
    if (ID_RE.test(id || '') && salt && /^[0-9a-f]{64}$/.test(hash || '')) out[id] = { salt, hash };
  }
  return out;
}
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
/** 감사 기록에 남길 값: 코드·키·비밀번호·서명 같은 칸은 지우고, 너무 긴 값은 자른다 */
function scrub(v, depth = 0) {
  if (v == null || typeof v !== 'object') return typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…' : v;
  if (depth > 3) return '…';
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => scrub(x, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) o[k] = SECRET_RE.test(k) ? '[redacted]' : scrub(x, depth + 1);
  return o;
}

function createAdmins({ dir, env = process.env.ADMIN_USERS, now = Date.now }) {
  const file = path.join(dir, 'admins.json');
  const auditFile = path.join(dir, 'audit.jsonl');
  const users = () => Object.assign(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}, parseEnv(env));
  const sessFile = path.join(dir, 'sessions.json');
  const sessions = new Map(fs.existsSync(sessFile) ? Object.entries(JSON.parse(fs.readFileSync(sessFile, 'utf8'))) : []);
  const saveSessions = () => {
    for (const [k, s] of sessions) if (s.exp < now()) sessions.delete(k);
    fs.writeFileSync(sessFile + '.tmp', JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
    fs.renameSync(sessFile + '.tmp', sessFile);
  };
  let last = GENESIS;
  if (fs.existsSync(auditFile)) {
    const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean);
    if (lines.length) last = JSON.parse(lines.at(-1)).hash;
  }
  function audit(admin, action, detail) {
    const body = { t: new Date(now()).toISOString(), admin, action, detail: scrub(detail), prev: last };
    const row = Object.assign(body, { hash: sha(last + JSON.stringify(body)) });
    fs.appendFileSync(auditFile, JSON.stringify(row) + '\n', { mode: 0o600 });
    last = row.hash;
    return row;
  }
  return {
    count: () => Object.keys(users()).length,
    login(id, pw, ip) {
      id = String(id || '').toLowerCase();
      const u = users()[id];
      const ok = !!u && crypto.timingSafeEqual(Buffer.from(hashPassword(pw, u.salt).hash, 'hex'), Buffer.from(u.hash, 'hex'));
      audit(ok ? id : null, ok ? 'login' : 'login-failed', { id, ip: ip || null });
      if (!ok) return null;
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(sha(token), { id, exp: now() + SESSION_MS });
      saveSessions();
      return token;
    },
    session(token) {
      const k = sha(String(token || ''));
      const s = sessions.get(k);
      if (!s) return null;
      if (s.exp < now() || !users()[s.id]) { sessions.delete(k); saveSessions(); return null; }
      return s.id;
    },
    logout(token) { const id = this.session(token); if (id) { sessions.delete(sha(String(token))); saveSessions(); audit(id, 'logout', {}); } return !!id; },
    audit
  };
}

/** 체인 검사: { ok, rows } 또는 { ok: false, line, reason } */
function verifyAudit(file) {
  if (!fs.existsSync(file)) return { ok: true, rows: 0 };
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let r; try { r = JSON.parse(lines[i]); } catch (e) { return { ok: false, line: i + 1, reason: 'json' }; }
    const { hash, ...body } = r;
    if (body.prev !== prev) return { ok: false, line: i + 1, reason: 'prev' };
    if (sha(prev + JSON.stringify(body)) !== hash) return { ok: false, line: i + 1, reason: 'hash' };
    prev = hash;
  }
  return { ok: true, rows: lines.length, head: prev };
}

function readSecret(q) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) { let b = ''; process.stdin.on('data', (d) => { b += d; }).on('end', () => resolve(b.split('\n')[0])); return; }
    process.stdout.write(q); const rl = require('readline').createInterface({ input: process.stdin, output: null, terminal: true });
    rl.question('', (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

if (require.main === module) {
  (async () => {
    const [cmd, id] = process.argv.slice(2);
    const di = process.argv.indexOf('--data');
    const dir = path.resolve(di > 0 ? process.argv[di + 1] : path.join(__dirname, 'data'));
    if (cmd === 'verify') { const r = verifyAudit(path.join(dir, 'audit.jsonl')); console.log(r.ok ? `감사 기록 정상 · ${r.rows}줄 · 마지막 해시 ${r.head || GENESIS}` : `감사 기록이 ${r.line}번째 줄에서 깨졌어요 (${r.reason})`); process.exit(r.ok ? 0 : 1); }
    if (!['add', 'hash'].includes(cmd) || !ID_RE.test(String(id || ''))) { console.error('쓰는 법: node admins.js add 아이디 | hash 아이디 | verify  (아이디: 영문 소문자·숫자·_.- 2~32자)'); process.exit(1); }
    const pw = await readSecret('비밀번호(12자 이상): ');
    if (String(pw).length < 12) { console.error('비밀번호는 12자 이상이어야 해요'); process.exit(1); }
    const h = hashPassword(pw);
    if (cmd === 'hash') { console.log(`${id}:${h.salt}:${h.hash}`); return; }
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'admins.json');
    const all = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
    all[id] = h;
    fs.writeFileSync(f, JSON.stringify(all, null, 2), { mode: 0o600 });
    console.log(`관리자 ${id} 저장 · ${f} (서버를 다시 켤 필요 없어요)`);
  })();
}

module.exports = { GENESIS, createAdmins, verifyAudit, hashPassword, parseEnv, scrub };
