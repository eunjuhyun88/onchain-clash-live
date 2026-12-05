// 테스트용 관리자: 서버 자식 프로세스가 물려받도록 ADMIN_USERS를 먼저 넣고, 로그인해 세션 토큰을 받는다
'use strict';
const { hashPassword } = require('../admins');
const ID = 'tester';
const PW = 'test-password-1234';
const h = hashPassword(PW, '00112233445566778899aabbccddeeff');
process.env.ADMIN_USERS = `${ID}:${h.salt}:${h.hash}`;
async function adminToken(base) {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: ID, password: PW }) }).then((x) => x.json());
  if (!r.ok) throw new Error('test admin login failed: ' + r.reason);
  return r.token;
}
module.exports = { ID, PW, adminToken };
