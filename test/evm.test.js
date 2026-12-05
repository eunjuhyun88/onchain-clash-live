// node --test · 0.5 테스트넷 주문 서명(keccak-256, secp256k1, Aster EIP-712)
// 기대값은 ethers v6(keccak256, Wallet.signTypedData)로 만든 값이다. 키는 Aster API 문서의 예시 키(공개된 데모 값).
const test = require('node:test');
const assert = require('node:assert');
const V = require('../evm.js');

const KEY = '0x4fd0a42218f3eae43a6ce26d22544e986139a01e5b34a62db53757ffca81bae1';
const SIGNER = '0x21cf8ae13bb72632562c6fff438652ba1a151bb0';

test('keccak-256: 빈 값, 짧은 값, 블록 경계(135·136바이트), 두 블록, 한글', () => {
  const cases = [
    ['', 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'],
    ['abc', '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45'],
    ['a'.repeat(135), '34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446'],
    ['a'.repeat(136), 'a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e'],
    ['a'.repeat(200), '96ea54061def936c4be90b518992fdc6f12f535068a256229aca54267b4d084d'],
    ['한글 메시지', '585ea86f174be1cb90c2f2332062e6d7939686d8675f42a94c179b06988104e3']
  ];
  for (const [m, h] of cases) assert.equal(V.keccak256(m).toString('hex'), h, JSON.stringify(m.slice(0, 12)));
});

test('개인키 → 주소: Aster 문서 예시의 signer 주소가 나온다', () => {
  assert.equal(V.addressOf(KEY), SIGNER);
  assert.throws(() => V.addressOf('0x1234'), /64자리/);
});

test('Aster v3 EIP-712: 해시와 서명이 ethers와 같고, 서명에서 주소를 되찾는다', () => {
  const vec = [
    { msg: 'symbol=ASTERUSDT&type=LIMIT&side=BUY&timeInForce=GTC&quantity=20&price=0.5&nonce=1748310859508867&signer=0x21cF8Ae13Bb72632562c6Fff438652Ba1a151bb0', chainId: 714, digest: '9dcd200534ea4cd58f431d0445a26170e5d4c436e4f0e30317cbe98916285c58', sig: '0x798abbc1eb6244bdf530e3890383494679aecf574a0d65cd79ed48b151df2e182cafc9a2b055701c9c0dbc091898f6c3eae29307ca554f3ab97c8b860de35bef1c' },
    { msg: 'symbol=BTCUSDT&side=SELL&type=MARKET&quantity=0.012&newOrderRespType=RESULT&reduceOnly=true&nonce=1764900000000001&signer=0x21cF8Ae13Bb72632562c6Fff438652Ba1a151bb0', chainId: 714, digest: '2f60aa679ffcb51bb6287bc79587e9a01a675dd6e03d2ec0d4a8b40309ac9eb1', sig: '0x4d2adfff6f937a250199e78d370aeebde9a9b9e89308e24ae0ba1d400d2cfe445892144b18ca81979cb34814ec21004ad66cb5d6a98bb323d76e97e4bc8f85391b' },
    { msg: '', chainId: 714, digest: '3c6dc53f15840ca05819779cfc8a72bf7ec4371074bb8f8bafe5e88852f69c5f', sig: '0x5046942ca21714fb297e0050499b2edec4d195ffb46a97db3eac276e01a5923d4d46071a63aee262256c58e8b5144c8899ded6dd6e04c6bbfe6e2479493d59041b' },
    { msg: 'symbol=ASTERUSDT&type=LIMIT&side=BUY&timeInForce=GTC&quantity=20&price=0.5&nonce=1748310859508867&signer=0x21cF8Ae13Bb72632562c6Fff438652Ba1a151bb0', chainId: 1666, digest: 'ed6fe2804fb7a74d857c73d838ce3722b0f44d2c023c24bca0acb2bdf0d56267', sig: '0xd82a6784f5eff00b95ecb88145cf7a5fa6803ea6f67e0217262073da628750a742bb3ba555af418320e55029afe358957808d4f810d73ea663d9c91852cd6d941c' }
  ];
  for (const x of vec) {
    const d = V.asterDigest(x.msg, x.chainId);
    assert.equal(d.toString('hex'), x.digest, 'digest ' + x.chainId);
    assert.equal(V.asterSign(x.msg, KEY, x.chainId), x.sig, 'sig ' + x.chainId);
    assert.equal(V.recover(d, x.sig), SIGNER, 'recover');
  }
  // 메시지가 한 글자라도 바뀌면 다른 주소가 나온다(서버가 거절할 서명)
  const d2 = V.asterDigest(vec[0].msg.replace('20', '21'), 714);
  assert.notEqual(V.recover(d2, vec[0].sig), SIGNER);
});
