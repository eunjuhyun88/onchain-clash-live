/* Onchain Clash · Hyperliquid 서명 도구 · 0.5.8 (2026-12-05)
   설치할 것 없이 Node 내장 기능과 evm.js(keccak·secp256k1)만으로 만든다. 공식 파이썬 SDK와 같은 값을 내는지 test/hl.test.js에서
   SDK 시험 벡터(같은 개인키·같은 주문으로 나온 r·s·v)와 한 자리까지 맞춰 본다.
     pack(value)                      → msgpack 바이트(파이썬 msgpack.packb 기본값과 같은 규칙: 가장 짧은 정수, str8, 순서 유지)
     typedHash(domain, types, primary, message) → EIP-712 해시
     actionHash(action, vault, nonce, expiresAfter) → L1 행동 해시(주문·레버리지 등)
     signL1(action, key, nonce, mainnet, vault, expiresAfter) → { r, s, v } (에이전트 키로 서명)
     userTyped(primary, fields, action) → 지갑이 서명할 EIP-712 데이터(eth_signTypedData_v4에 그대로)
     floatToWire(x), pxWire(px, szDecimals), szFloor(sz, szDecimals)
   테스트넷 주문 전용이다(메인넷 주문은 서버가 막는다). */
'use strict';
const V = require('./evm.js');

// ---------- msgpack ----------
function pack(value) {
  const out = [];
  const u8 = (b) => out.push(b & 0xff);
  const be = (n, bytes) => { for (let i = bytes - 1; i >= 0; i--) out.push(Number((BigInt(n) >> BigInt(8 * i)) & 0xffn)); };
  function enc(v) {
    if (v === null || v === undefined) return u8(0xc0);
    if (v === true) return u8(0xc3);
    if (v === false) return u8(0xc2);
    if (typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v))) {
      const n = BigInt(v);
      if (n >= 0n) {
        if (n < 128n) return u8(Number(n));
        if (n < 256n) { u8(0xcc); return be(n, 1); }
        if (n < 65536n) { u8(0xcd); return be(n, 2); }
        if (n < 4294967296n) { u8(0xce); return be(n, 4); }
        u8(0xcf); return be(n, 8);
      }
      if (n >= -32n) return u8(Number(n) & 0xff);
      if (n >= -128n) { u8(0xd0); return be(n & 0xffn, 1); }
      if (n >= -32768n) { u8(0xd1); return be(n & 0xffffn, 2); }
      if (n >= -2147483648n) { u8(0xd2); return be(n & 0xffffffffn, 4); }
      u8(0xd3); return be(n & 0xffffffffffffffffn, 8);
    }
    if (typeof v === 'number') { u8(0xcb); const b = Buffer.alloc(8); b.writeDoubleBE(v); for (const x of b) out.push(x); return; }
    if (typeof v === 'string') {
      const b = Buffer.from(v, 'utf8'); const n = b.length;
      if (n < 32) u8(0xa0 | n); else if (n < 256) { u8(0xd9); u8(n); } else if (n < 65536) { u8(0xda); be(n, 2); } else { u8(0xdb); be(n, 4); }
      for (const x of b) out.push(x); return;
    }
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
      const n = v.length;
      if (n < 256) { u8(0xc4); u8(n); } else if (n < 65536) { u8(0xc5); be(n, 2); } else { u8(0xc6); be(n, 4); }
      for (const x of v) out.push(x); return;
    }
    if (Array.isArray(v)) {
      const n = v.length;
      if (n < 16) u8(0x90 | n); else if (n < 65536) { u8(0xdc); be(n, 2); } else { u8(0xdd); be(n, 4); }
      for (const x of v) enc(x); return;
    }
    if (typeof v === 'object') {
      const ks = Object.keys(v).filter((k) => v[k] !== undefined); const n = ks.length;
      if (n < 16) u8(0x80 | n); else if (n < 65536) { u8(0xde); be(n, 2); } else { u8(0xdf); be(n, 4); }
      for (const k of ks) { enc(k); enc(v[k]); }
      return;
    }
    throw new Error('msgpack: 넣을 수 없는 값');
  }
  enc(value);
  return Buffer.from(out);
}

// ---------- EIP-712 ----------
const hexBuf = (h) => Buffer.from(String(h).replace(/^0x/i, '').padStart(2, '0'), 'hex');
const word = (n) => { const x = BigInt(n); if (x < 0n) throw new Error('음수는 넣을 수 없어요'); return Buffer.from(x.toString(16).padStart(64, '0'), 'hex'); };
function encodeType(primary, types) {
  const deps = new Set(); const walk = (t) => { for (const f of types[t] || []) { const b = f.type.replace(/\[\]$/, ''); if (types[b] && !deps.has(b) && b !== primary) { deps.add(b); walk(b); } } };
  walk(primary);
  return [primary, ...[...deps].sort()].map((t) => `${t}(${types[t].map((f) => f.type + ' ' + f.name).join(',')})`).join('');
}
function encodeValue(type, v, types) {
  if (types[type]) return hashStruct(type, v, types);
  if (type === 'string') return V.keccak256(Buffer.from(String(v), 'utf8'));
  if (type === 'bytes') return V.keccak256(hexBuf(v));
  if (type === 'bytes32') { const b = Buffer.isBuffer(v) ? v : hexBuf(v); if (b.length !== 32) throw new Error('bytes32 길이'); return b; }
  if (type === 'address') { const b = hexBuf(v); if (b.length !== 20) throw new Error('주소 길이'); return Buffer.concat([Buffer.alloc(12), b]); }
  if (type === 'bool') return word(v ? 1 : 0);
  if (/^uint\d*$/.test(type)) return word(typeof v === 'string' && /^0x/i.test(v) ? BigInt(v) : BigInt(v));
  throw new Error('EIP-712: 모르는 형식 ' + type);
}
function hashStruct(primary, msg, types) {
  const parts = [V.keccak256(encodeType(primary, types))];
  for (const f of types[primary]) parts.push(encodeValue(f.type, msg[f.name], types));
  return V.keccak256(Buffer.concat(parts));
}
const DOMAIN_FIELDS = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
function typedHash(domain, types, primary, message) {
  const all = Object.assign({ EIP712Domain: DOMAIN_FIELDS }, types);
  return V.keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), hashStruct('EIP712Domain', domain, all), hashStruct(primary, message, all)]));
}

// ---------- L1 행동(주문·레버리지): 에이전트 키로 서명 ----------
const ZERO = '0x0000000000000000000000000000000000000000';
function actionHash(action, vault, nonce, expiresAfter) {
  const parts = [pack(action), word(nonce).subarray(24)];
  if (vault) parts.push(Buffer.from([1]), hexBuf(vault)); else parts.push(Buffer.from([0]));
  if (expiresAfter != null) parts.push(Buffer.from([0]), word(expiresAfter).subarray(24));
  return V.keccak256(Buffer.concat(parts));
}
const AGENT_TYPES = { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] };
const EXCHANGE_DOMAIN = { name: 'Exchange', version: '1', chainId: 1337, verifyingContract: ZERO };
// r·s는 SDK처럼 앞자리 0을 빼고 16진수로(거래소가 숫자로 읽는다)
const sigOut = (g) => ({ r: '0x' + g.r.toString(16), s: '0x' + g.s.toString(16), v: g.v });
function signL1(action, key, nonce, mainnet, vault, expiresAfter) {
  const h = actionHash(action, vault || null, nonce, expiresAfter == null ? null : expiresAfter);
  const digest = typedHash(EXCHANGE_DOMAIN, AGENT_TYPES, 'Agent', { source: mainnet ? 'a' : 'b', connectionId: h });
  return sigOut(V.sign(digest, key));
}

// ---------- 지갑 서명(에이전트 승인 등): 지갑이 그대로 서명할 수 있는 모양 ----------
const APPROVE_FIELDS = [{ name: 'hyperliquidChain', type: 'string' }, { name: 'agentAddress', type: 'address' }, { name: 'agentName', type: 'string' }, { name: 'nonce', type: 'uint64' }];
function userTyped(primary, fields, action) {
  const chainId = parseInt(String(action.signatureChainId), 16);
  const message = {}; for (const f of fields) message[f.name] = action[f.name];
  return { domain: { name: 'HyperliquidSignTransaction', version: '1', chainId, verifyingContract: ZERO }, types: { EIP712Domain: DOMAIN_FIELDS, [primary]: fields }, primaryType: primary, message };
}
const userHash = (td) => typedHash(td.domain, { [td.primaryType]: td.types[td.primaryType] }, td.primaryType, td.message);
function signUser(primary, fields, action, key) { return sigOut(V.sign(userHash(userTyped(primary, fields, action)), key)); }

// ---------- 숫자 → 거래소 글자 ----------
// SDK float_to_wire: 소수 8자리로 맞춘 뒤 끝의 0을 뺀다(그 과정에서 값이 바뀌면 거절)
function floatToWire(x) {
  const r = Number(x).toFixed(8);
  if (Math.abs(Number(r) - x) >= 1e-12) throw new Error('자릿수가 너무 많아요: ' + x);
  let s = r.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  if (s === '-0') s = '0';
  return s;
}
// 가격: 유효숫자 5개, 소수는 (6 - 수량 자릿수)까지(무기한 선물)
function pxRound(px, szDecimals) { const d = Math.max(0, 6 - szDecimals); return Number(Number(Number(px).toPrecision(5)).toFixed(d)); }
// 수량: 자릿수에 맞춰 버림
function szFloor(sz, szDecimals) { const m = Math.pow(10, szDecimals); return Math.floor(sz * m + 1e-9) / m; }

module.exports = { pack, typedHash, actionHash, signL1, userTyped, userHash, signUser, floatToWire, pxRound, szFloor, APPROVE_FIELDS, ZERO };
