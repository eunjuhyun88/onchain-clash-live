/* Onchain Clash · EVM 서명 도구 · 0.5 (2026-12-05)
   설치할 것 없이 Node 내장 기능(BigInt, crypto HMAC)만으로 쓴다.
     keccak256(bytes)            → 32바이트 해시(이더리움 keccak, SHA3와 패딩이 다르다)
     sign(hash32, key)           → { r, s, v } secp256k1 ECDSA, RFC 6979 결정적 k, low-s, v = 27|28
     recover(hash32, sig)        → 서명한 주소(0x… 소문자)
     addressOf(key)              → 개인키의 주소(0x… 소문자)
     asterDigest(msg, chainId)   → Aster v3 API 서명용 EIP-712 해시
                                    domain { name: 'AsterSignTransaction', version: '1', chainId, verifyingContract: 0x0 }
                                    type Message(string msg)
     asterSign(msg, key, chainId)→ '0x' + r(32) + s(32) + v(1) 16진 문자열
   테스트넷 주문 서명 전용이다. 계산 결과는 test/evm.test.js에서 ethers가 만든 값과 한 자리까지 맞춰 본다. */
'use strict';
const crypto = require('crypto');

// ---------- keccak-256 ----------
const M64 = (1n << 64n) - 1n;
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
];
// rho 회전량(레인 x + 5y 순서)
const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64);

function keccakF(A) {
  const C = new Array(5); const B = new Array(25);
  for (let r = 0; r < 24; r++) {
    for (let x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
    for (let x = 0; x < 5; x++) {
      const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) A[y + x] ^= D;
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        const i = x + 5 * y;
        B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[i], ROT[i]);
      }
    }
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) A[y + x] = B[y + x] ^ (~B[y + ((x + 1) % 5)] & M64 & B[y + ((x + 2) % 5)]);
    }
    A[0] ^= RC[r];
  }
}

function keccak256(data) {
  const msg = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  const rate = 136;
  const padLen = rate - (msg.length % rate);
  const buf = Buffer.alloc(msg.length + padLen);
  msg.copy(buf);
  buf[msg.length] ^= 0x01;
  buf[buf.length - 1] ^= 0x80;
  const A = new Array(25).fill(0n);
  for (let off = 0; off < buf.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) A[i] ^= buf.readBigUInt64LE(off + i * 8);
    keccakF(A);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(A[i], i * 8);
  return out;
}

// ---------- secp256k1 ----------
const P = 2n ** 256n - 2n ** 32n - 977n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];
const md = (a, m) => { const r = a % m; return r < 0n ? r + m : r; };
function inv(a, m) {
  let [r0, r1] = [md(a, m), m]; let [s0, s1] = [1n, 0n];
  while (r1 !== 0n) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; }
  if (r0 !== 1n) throw new Error('not invertible');
  return md(s0, m);
}
const ZERO = [0n, 1n, 0n]; // 무한원점(자코비안 z = 0)
function dbl(Q) {
  const [X, Y, Z] = Q;
  if (Z === 0n || Y === 0n) return ZERO;
  const YY = (Y * Y) % P; const S = (4n * X * YY) % P; const M = (3n * X * X) % P;
  const X3 = md(M * M - 2n * S, P);
  const Y3 = md(M * (S - X3) - 8n * YY * YY, P);
  const Z3 = (2n * Y * Z) % P;
  return [X3, Y3, Z3];
}
function add(A, B) {
  if (A[2] === 0n) return B;
  if (B[2] === 0n) return A;
  const Z1Z1 = (A[2] * A[2]) % P; const Z2Z2 = (B[2] * B[2]) % P;
  const U1 = (A[0] * Z2Z2) % P; const U2 = (B[0] * Z1Z1) % P;
  const S1 = (A[1] * B[2] * Z2Z2) % P; const S2 = (B[1] * A[2] * Z1Z1) % P;
  if (U1 === U2) return S1 === S2 ? dbl(A) : ZERO;
  const H = md(U2 - U1, P); const R = md(S2 - S1, P);
  const HH = (H * H) % P; const HHH = (H * HH) % P; const V = (U1 * HH) % P;
  const X3 = md(R * R - HHH - 2n * V, P);
  const Y3 = md(R * (V - X3) - S1 * HHH, P);
  const Z3 = (A[2] * B[2] * H) % P;
  return [X3, Y3, Z3];
}
function affine(Q) {
  if (Q[2] === 0n) return null;
  const zi = inv(Q[2], P); const zi2 = (zi * zi) % P;
  return [(Q[0] * zi2) % P, (Q[1] * zi2 * zi) % P];
}
function mul(Pt, k) {
  let R = ZERO; let A = [Pt[0], Pt[1], 1n];
  while (k > 0n) { if (k & 1n) R = add(R, A); A = dbl(A); k >>= 1n; }
  return R;
}
// G 곱셈은 4비트 창 표를 한 번 만들어 쓴다(서명마다 덧셈 64번)
let GT = null;
function gTable() {
  if (GT) return GT;
  GT = [];
  let base = [G[0], G[1], 1n];
  for (let w = 0; w < 64; w++) {
    const row = [ZERO]; let acc = ZERO;
    for (let j = 1; j < 16; j++) { acc = add(acc, base); row.push(acc); }
    GT.push(row);
    for (let i = 0; i < 4; i++) base = dbl(base);
  }
  return GT;
}
function mulG(k) {
  const T = gTable(); let R = ZERO;
  for (let w = 0; w < 64; w++) { const d = Number((k >> BigInt(4 * w)) & 15n); if (d) R = add(R, T[w][d]); }
  return R;
}

const toBig = (b) => BigInt('0x' + (Buffer.from(b).toString('hex') || '0'));
const to32 = (x) => Buffer.from(x.toString(16).padStart(64, '0'), 'hex');
function keyOf(key) {
  const h = String(key || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-f]{64}$/i.test(h)) throw new Error('개인키는 0x로 시작하는 64자리 16진수예요');
  const d = BigInt('0x' + h);
  if (d <= 0n || d >= N) throw new Error('쓸 수 없는 개인키예요');
  return d;
}

// RFC 6979 (HMAC-SHA256): 같은 키·같은 해시면 늘 같은 k
function rfc6979(d, h1) {
  const x = to32(d); const h = to32(md(toBig(h1), N));
  let V = Buffer.alloc(32, 1); let K = Buffer.alloc(32, 0);
  const hm = (k, ...parts) => crypto.createHmac('sha256', k).update(Buffer.concat(parts)).digest();
  K = hm(K, V, Buffer.from([0]), x, h); V = hm(K, V);
  K = hm(K, V, Buffer.from([1]), x, h); V = hm(K, V);
  for (;;) {
    V = hm(K, V);
    const k = toBig(V);
    if (k >= 1n && k < N) return k;
    K = hm(K, V, Buffer.from([0])); V = hm(K, V);
  }
}

function sign(hash, key) {
  const d = keyOf(key); const z = md(toBig(hash), N);
  const k = rfc6979(d, hash);
  const R = affine(mulG(k));
  const r = md(R[0], N);
  let s = md(inv(k, N) * (z + r * d), N);
  if (r === 0n || s === 0n) throw new Error('서명을 만들지 못했어요');
  let rec = (R[1] & 1n ? 1 : 0) | (R[0] >= N ? 2 : 0);
  if (s > N >> 1n) { s = N - s; rec ^= 1; }
  return { r, s, v: 27 + rec };
}

function pubAddress(Q) {
  const A = affine(Q);
  return '0x' + keccak256(Buffer.concat([to32(A[0]), to32(A[1])])).subarray(12).toString('hex');
}
function addressOf(key) { return pubAddress(mulG(keyOf(key))); }

function recover(hash, sig) {
  let r; let s; let v;
  if (typeof sig === 'string') {
    const h = sig.replace(/^0x/i, '');
    if (!/^[0-9a-f]{130}$/i.test(h)) throw new Error('서명 길이가 맞지 않아요');
    r = BigInt('0x' + h.slice(0, 64)); s = BigInt('0x' + h.slice(64, 128)); v = parseInt(h.slice(128), 16);
  } else ({ r, s, v } = sig);
  if (v >= 27) v -= 27;
  if (!(r > 0n && r < N && s > 0n && s < N) || v < 0 || v > 3) throw new Error('잘못된 서명이에요');
  const x = r + (v & 2 ? N : 0n);
  if (x >= P) throw new Error('잘못된 서명이에요');
  const y2 = md(x * x * x + 7n, P);
  let y = 1n; let b = y2; let e = (P + 1n) / 4n;
  while (e > 0n) { if (e & 1n) y = (y * b) % P; b = (b * b) % P; e >>= 1n; }
  if ((y * y) % P !== y2) throw new Error('잘못된 서명이에요');
  if (Number(y & 1n) !== (v & 1)) y = P - y;
  const z = md(toBig(hash), N); const ri = inv(r, N);
  const Q = add(mul([x, y], md(s * ri, N)), mul(G, md(-z * ri, N)));
  if (Q[2] === 0n) throw new Error('잘못된 서명이에요');
  return pubAddress(Q);
}

// ---------- Aster v3 EIP-712 ----------
const TYPE_DOMAIN = keccak256('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');
const TYPE_MSG = keccak256('Message(string msg)');
const DOM = {};
function domainSep(chainId) {
  if (DOM[chainId]) return DOM[chainId];
  DOM[chainId] = keccak256(Buffer.concat([TYPE_DOMAIN, keccak256('AsterSignTransaction'), keccak256('1'), to32(BigInt(chainId)), Buffer.alloc(32)]));
  return DOM[chainId];
}
function asterDigest(msg, chainId) {
  const sh = keccak256(Buffer.concat([TYPE_MSG, keccak256(String(msg))]));
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSep(chainId), sh]));
}
function asterSign(msg, key, chainId) {
  const g = sign(asterDigest(msg, chainId), key);
  return '0x' + to32(g.r).toString('hex') + to32(g.s).toString('hex') + g.v.toString(16).padStart(2, '0');
}

module.exports = { keccak256, sign, recover, addressOf, asterDigest, asterSign };
