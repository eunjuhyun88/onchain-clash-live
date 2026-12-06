'use strict';
// 실시간 줄(/api/stream) 입장권과 시청자용 1초 요약(/api/summary).
// 운영·선수·방송(OBS) 화면만 입장권을 받아 실시간 줄에 붙고, 수천 명 시청자는 요약만 읽는다(리그 사이트가 CDN으로 1초 캐시)
const crypto = require('crypto');

// 비밀값 비교: 길이·내용과 상관없이 같은 시간(해시를 비교)
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = crypto.createHash('sha256').update(a).digest(); const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

// 입장권: { r: 역할, s: 좌석, e: 만료, j: 번호 } 을 HMAC으로 서명. 서버만 아는 키라 화면이 꾸며 낼 수 없다
function makeTickets(key, now = Date.now) {
  const sign = (s) => crypto.createHmac('sha256', key).update(s).digest('base64url');
  return {
    issue(role, seat, ttlMs = 12 * 3600e3) {
      const body = Buffer.from(JSON.stringify({ r: role, s: seat || null, e: now() + ttlMs, j: crypto.randomBytes(6).toString('base64url') })).toString('base64url');
      return { t: body + '.' + sign(body), exp: now() + ttlMs };
    },
    check(t) {
      const s = String(t || '');
      const i = s.indexOf('.');
      if (i < 1 || s.length > 400) return null;
      const body = s.slice(0, i); const sig = s.slice(i + 1); const want = sign(body);
      if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
      let o; try { o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return null; }
      return o && o.e > now() ? o : null;
    },
  };
}

// 입장권 없는 연결 자리: 전체 total, 주소당 perIp. 꽉 차면 거절(예전 화면 호환용, 0이면 완전히 잠금)
function makePool(total, perIp) {
  const by = new Map(); let n = 0;
  return {
    take(ip) { const k = ip || '?'; const c = by.get(k) || 0; if (n >= total || c >= perIp) return false; by.set(k, c + 1); n++; return true; },
    give(ip) { const k = ip || '?'; const c = by.get(k) || 0; if (c <= 1) by.delete(k); else by.set(k, c - 1); n = Math.max(0, n - 1); },
    size: () => n,
  };
}

// 시청자 요약: 순위·수익률·작은 차트(10초마다 최근 60점)·응원·방송 설정·투표.
// 순위는 운영 화면에서 정한 지연(스포일러 방지)만큼 늦게 내보낸다. 기기 번호·주문·키·지갑은 싣지 않는다
function makeSummary(o) {
  const now = o.now || Date.now;
  const SPARK_N = 60; const SPARK_MS = 10000;
  let mid = null; let spark = {}; let sparkAt = 0;
  let ring = []; // 1초마다 찍은 순위 { at, board }
  let cache = [null, null]; // [지연 적용, 지연 없음(시청자가 스포일러 방지를 끈 경우)]
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  function board(m) {
    const s = m.s; const t = now();
    const R = s.cfg && s.cfg.rounds && s.cfg.rounds[s.round];
    const rows = o.standings(s);
    if (t - sparkAt >= SPARK_MS) {
      sparkAt = t;
      for (const r of rows) { const a = spark[r.id] || (spark[r.id] = []); a.push(r4(r.roi)); if (a.length > SPARK_N) a.shift(); }
    }
    return {
      status: s.status, round: R ? o.roundName(R, s.round) : null,
      rows: rows.map((r) => ({ id: r.id, name: r.name, en: r.en || null, roi: r4(r.roi), rank: r.rank, out: r.out == null ? null : r.out, spark: (spark[r.id] || []).slice() })),
    };
  }
  // 1초마다 부른다: 순위를 찍어 지연 고리에 넣는다
  function tick() {
    const m = o.match();
    if (!m) { mid = null; ring = []; return; }
    if (String(m.id) !== String(mid)) { mid = m.id; spark = {}; sparkAt = 0; ring = []; }
    const t = now();
    ring.push({ at: t, seq: m.s.log.length, board: board(m) });
    const keep = (o.maxDelaySec + 5) * 1000;
    while (ring.length > 2 && t - ring[1].at > keep) ring.shift();
    cache = [null, null];
  }
  function pickBoard(delaySec) {
    if (!ring.length) return null;
    if (!(delaySec > 0)) return ring[ring.length - 1];
    const cut = now() - delaySec * 1000; let p = null;
    for (const b of ring) { if (b.at <= cut) p = b; else break; }
    return p;
  }
  // 같은 1초 안의 요청은 만들어 둔 글을 그대로(ETag 포함). raw: 지연 없이(스포일러 방지를 끈 시청자)
  function get(raw) {
    const t = now(); const k = raw ? 1 : 0;
    if (cache[k] && t - cache[k].at < 1000) return cache[k];
    const m = o.match(); const v = o.viewer();
    const delay = raw ? 0 : v.cfg.delaySec || 0;
    const b = m && String(m.id) === String(mid) ? pickBoard(delay) : null;
    const body = {
      ok: true, v: 1, now: t, mid: m ? m.id : null, seq: b ? b.seq : 0, late: delay,
      status: b ? b.board.status : m ? 'wait' : 'none', round: b ? b.board.round : null, rows: b ? b.board.rows : [],
      cheers: v.cheers, cfg: v.cfg, live: v.live || {}, polls: v.polls,
    };
    const str = JSON.stringify(body);
    cache[k] = { at: t, str, etag: '"' + crypto.createHash('sha1').update(str).digest('base64url').slice(0, 16) + '"' };
    return cache[k];
  }
  return { tick, get };
}

module.exports = { safeEq, makeTickets, makePool, makeSummary };
