'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createAdmins, verifyAudit, hashPassword, parseEnv, scrub, GENESIS } = require('../admins');

test('관리자: 아이디·비밀번호 로그인, 세션 유지·만료, 로그아웃', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-'));
  const h = hashPassword('correct-horse-battery');
  let t = 1e12;
  const A = createAdmins({ dir, env: `alice:${h.salt}:${h.hash},BAD:x:y`, now: () => t });
  assert.equal(A.count(), 1);
  assert.equal(A.login('alice', 'wrong', '1.2.3.4'), null);
  assert.equal(A.login('mallory', 'x', '1.2.3.4'), null);
  const tok = A.login('ALICE', 'correct-horse-battery', '1.2.3.4');
  assert.match(tok, /^[0-9a-f]{48}$/);
  assert.equal(A.session(tok), 'alice');
  assert.equal(A.session('nope'), null);
  // 서버를 다시 켜도 세션이 이어지고, 파일에는 토큰이 아니라 해시만 남는다
  assert.equal(createAdmins({ dir, env: `alice:${h.salt}:${h.hash}`, now: () => t }).session(tok), 'alice');
  assert.ok(!fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8').includes(tok));
  assert.equal(createAdmins({ dir, env: '', now: () => t }).session(tok), null); // 계정을 지우면 세션도 끝
  t += 30 * 24 * 3600e3 + 1;
  assert.equal(A.session(tok), null);
  const tok2 = A.login('alice', 'correct-horse-battery');
  assert.ok(A.logout(tok2));
  assert.equal(A.session(tok2), null);
  const rows = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map((r) => r.action), ['login-failed', 'login-failed', 'login', 'login', 'logout']);
  assert.equal(rows[0].admin, null);
  assert.equal(rows[0].prev, GENESIS);
  assert.ok(!JSON.stringify(rows).includes('correct-horse'));
});

test('감사 기록: 해시체인, 고치거나 빼면 그 줄을 짚는다, 다시 열어도 이어진다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-'));
  const A = createAdmins({ dir, env: '' });
  A.audit('alice', 'act', { ev: { type: 'ban', coin: 'BTC' } });
  A.audit('alice', '/api/venue/keys', { body: { seat: 'p1', key: '0xsecret', signature: 'sig' } });
  const B = createAdmins({ dir, env: '' });
  B.audit('bob', 'act', { ev: { type: 'pause' } });
  const file = path.join(dir, 'audit.jsonl');
  const v = verifyAudit(file);
  assert.equal(v.ok, true); assert.equal(v.rows, 3);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('0xsecret') && raw.includes('[redacted]'));
  const lines = raw.trim().split('\n');
  fs.writeFileSync(file, [lines[0], lines[1].replace('alice', 'bob'), lines[2]].join('\n') + '\n');
  assert.deepEqual(verifyAudit(file), { ok: false, line: 2, reason: 'hash' });
  fs.writeFileSync(file, [lines[0], lines[2]].join('\n') + '\n');
  assert.deepEqual(verifyAudit(file), { ok: false, line: 2, reason: 'prev' });
});

test('감사 기록 정리: 비밀 칸 지우기·긴 값 자르기, 환경변수 형식 검사', () => {
  assert.deepEqual(scrub({ code: 'c', privateKey: 'k', a: { password: 'p', ok: 1 } }), { code: '[redacted]', privateKey: '[redacted]', a: { password: '[redacted]', ok: 1 } });
  assert.equal(scrub('x'.repeat(300)).length, 201);
  assert.deepEqual(Object.keys(parseEnv('ok_1:s:' + 'a'.repeat(64) + ', x:s:short')), ['ok_1']);
});
