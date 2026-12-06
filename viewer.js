/* 시청자 기능(/watch): 유튜브 주소·순위 지연 설정, 선수 응원, 예측 투표, 유입 태그(src) 집계.
   경기 엔진·주문·키·운영 상태는 건드리지 않는다. 메모리에 들고 있다가 data/viewer.json 에 저장해서 서버를 다시 켜도 남는다.
   시계는 항상 서버 시계(now). 화면 시계는 믿지 않는다. */
'use strict';
const fs = require('fs');
const path = require('path');

const DID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SRC_RE = /^[a-z0-9][a-z0-9_.-]{0,23}$/;
const YT_RE = /^[A-Za-z0-9_-]{11}$/;
const MAX_DELAY = 300; // 순위 지연 최대 초
const MAX_POLLS = 50;
const MAX_SRC = 200; // 서로 다른 src 태그 수 상한(넘으면 '(other)')

// 사용자에게 보이는 이유. 한국어·영어를 같이 보낸다
const MSG = {
  closed: { ko: '투표가 이미 닫혔어요. 마감 뒤에는 고를 수 없어요.', en: 'This poll is already closed. You can no longer submit an answer.' },
  answered: { ko: '이미 골랐어요. 한 기기에서 한 번만 고를 수 있어요.', en: 'You already answered. Each device can answer once.' },
  poll: { ko: '없는 투표예요.', en: 'That poll does not exist.' },
  option: { ko: '없는 보기예요.', en: 'That option does not exist.' },
  player: { ko: '없는 선수예요.', en: 'That player does not exist.' },
  match: { ko: '지금 열린 경기가 없어요.', en: 'There is no match open right now.' },
  slow: { ko: '너무 빨라요. 잠깐 뒤에 다시 눌러 주세요.', en: 'Too fast. Please try again in a moment.' },
  device: { ko: '기기 번호가 올바르지 않아요.', en: 'The device id is not valid.' },
  delay: { ko: '지연은 0~300초 사이 정수여야 해요.', en: 'Delay must be a whole number from 0 to 300 seconds.' },
  youtube: { ko: '유튜브 영상 ID(11자) 또는 주소를 넣어 주세요.', en: 'Enter an 11 character YouTube video ID or a YouTube link.' },
  question: { ko: '질문(한국어·영어)을 모두 적어 주세요. 200자까지예요.', en: 'Write the question in both Korean and English, up to 200 characters.' },
  options: { ko: '보기는 2~6개이고, 보기마다 한국어·영어를 모두 적어야 해요. 60자까지예요.', en: 'A poll needs 2 to 6 options, each in Korean and English, up to 60 characters.' },
  closeAt: { ko: '마감 시각은 지금보다 뒤여야 해요(최대 7일).', en: 'The close time must be in the future (7 days at most).' },
  full: { ko: '투표가 너무 많아요. 지난 투표를 지워 주세요.', en: 'Too many polls. Please remove an old one.' },
  json: { ko: '요청이 올바르지 않아요.', en: 'The request is not valid.' }
};
const fail = (reason) => ({ ok: false, reason, msg: MSG[reason] || MSG.json });

/** 토큰 버킷: cap개까지 쌓이고 초당 perSec개씩 채워진다. take(key)가 false면 막는다 */
function makeLimiter(cap, perSec, now) {
  const m = new Map();
  let lastGc = 0;
  return {
    take(key) {
      const t = now();
      if (t - lastGc > 60000) { lastGc = t; for (const [k, b] of m) if (t - b.at > 120000) m.delete(k); }
      let b = m.get(key);
      if (!b) { if (m.size >= 50000) m.delete(m.keys().next().value); b = { n: cap, at: t }; m.set(key, b); }
      b.n = Math.min(cap, b.n + ((t - b.at) / 1000) * perSec); b.at = t;
      if (b.n < 1) return false;
      b.n -= 1; return true;
    },
    size: () => m.size
  };
}

/** 유튜브 ID 또는 주소 → 11자 ID, 빈 값은 ''(꺼짐), 틀리면 null */
function parseYoutube(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (YT_RE.test(s)) return s;
  const m = /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:.*&)?v=|live\/|embed\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[?&#/].*)?$/.exec(s);
  return m ? m[1] : null;
}

function cleanSrc(v) {
  if (v == null || v === '') return '(none)';
  const s = String(v).trim().toLowerCase();
  return SRC_RE.test(s) ? s : '(other)';
}

function createViewer(opts) {
  const o = opts || {};
  const now = o.now || Date.now;
  const file = o.file || null;
  const S = { cfg: { ytKo: '', ytEn: '', delaySec: 0 }, mid: null, cheers: {}, polls: [], seq: 1, src: {} };
  if (file) {
    try {
      const f = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (f.cfg) { S.cfg.ytKo = parseYoutube(f.cfg.ytKo) || ''; S.cfg.ytEn = parseYoutube(f.cfg.ytEn) || ''; const d = Number(f.cfg.delaySec); if (Number.isInteger(d) && d >= 0 && d <= MAX_DELAY) S.cfg.delaySec = d; }
      S.mid = f.mid == null ? null : String(f.mid);
      for (const [k, v] of Object.entries(f.cheers || {})) if (DID_RE.test(k) && /^p[1-8]$/.test(v)) S.cheers[k] = v;
      S.polls = Array.isArray(f.polls) ? f.polls.slice(-MAX_POLLS) : [];
      S.seq = Math.max(1, +f.seq || 1);
      for (const [k, v] of Object.entries(f.src || {})) if (Number.isFinite(v) && v > 0) S.src[k] = Math.floor(v);
    } catch (e) { /* 처음이거나 못 읽으면 빈 상태 */ }
  }
  let timer = null;
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!file) return;
    try { fs.writeFileSync(file + '.tmp', JSON.stringify(S)); fs.renameSync(file + '.tmp', file); } catch (e) { /* 저장 실패는 다음에 다시 */ }
  }
  function save() { if (file && !timer) { timer = setTimeout(flush, 1000); if (timer.unref) timer.unref(); } }

  const ipLim = makeLimiter(o.ipCap || 20, o.ipPerSec || 2, now);
  const devLim = makeLimiter(o.devCap || 6, o.devPerSec || 0.5, now);
  const readLim = makeLimiter(o.readCap || 30, o.readPerSec || 3, now);

  const counts = () => { const c = {}; for (const pid of Object.values(S.cheers)) c[pid] = (c[pid] || 0) + 1; return c; };
  const isClosed = (p, t) => t >= p.closeAt;
  function pollPub(p, did, t) {
    const closed = isClosed(p, t);
    const mine = did && p.answers[did] != null ? p.answers[did] : null;
    const o2 = { id: p.id, q: p.q, options: p.options, closeAt: p.closeAt, closed, mine, resolved: p.correct != null, correct: p.correct };
    if (closed) {
      const c = p.options.map(() => 0);
      for (const v of Object.values(p.answers)) c[v]++;
      o2.counts = c; o2.total = c.reduce((a, b) => a + b, 0);
    }
    if (closed && p.correct != null && mine != null) o2.right = mine === p.correct;
    return o2;
  }

  return {
    flush,
    cfg: () => Object.assign({}, S.cfg),
    // 경기가 바뀌면 응원은 새로 센다(투표는 경기와 상관없이 이어진다)
    matchSeen(mid) { const m = mid == null ? null : String(mid); if (m !== S.mid) { S.mid = m; S.cheers = {}; save(); } },
    limit: { ip: (k) => ipLim.take(k), dev: (k) => devLim.take(k), read: (k) => readLim.take(k) },
    hit(src) { let k = cleanSrc(src); if (!(k in S.src) && Object.keys(S.src).length >= MAX_SRC) k = '(other)'; S.src[k] = (S.src[k] || 0) + 1; save(); return k; },
    srcCounts: () => Object.assign({}, S.src),
    setConfig(b) {
      const next = Object.assign({}, S.cfg);
      if (b.ytKo !== undefined) { const v = parseYoutube(b.ytKo); if (v === null) return fail('youtube'); next.ytKo = v; }
      if (b.ytEn !== undefined) { const v = parseYoutube(b.ytEn); if (v === null) return fail('youtube'); next.ytEn = v; }
      if (b.delaySec !== undefined) {
        const raw = typeof b.delaySec === 'string' ? b.delaySec.trim() : b.delaySec;
        const d = typeof raw === 'string' && !/^\d{1,3}$/.test(raw) ? NaN : Number(raw);
        if (raw === '' || raw === null || !Number.isInteger(d) || d < 0 || d > MAX_DELAY) return fail('delay');
        next.delaySec = d;
      }
      S.cfg = next; save();
      return { ok: true, cfg: Object.assign({}, next) };
    },
    cheer(did, pid, validPids) {
      if (!DID_RE.test(String(did || ''))) return fail('device');
      if (!validPids) return fail('match');
      if (!validPids.includes(pid)) return fail('player');
      S.cheers[did] = pid; save();
      return { ok: true, mine: pid, cheers: counts() };
    },
    myCheer: (did) => S.cheers[did] || null,
    cheers: counts,
    createPoll(b) {
      const t = now();
      const q = { ko: String((b.qKo != null ? b.qKo : '')).trim(), en: String((b.qEn != null ? b.qEn : '')).trim() };
      if (!q.ko || !q.en || q.ko.length > 200 || q.en.length > 200) return fail('question');
      const raw = Array.isArray(b.options) ? b.options : [];
      const options = raw.map((x) => ({ ko: String((x && x.ko) || '').trim(), en: String((x && x.en) || '').trim() }));
      if (options.length < 2 || options.length > 6 || options.some((x) => !x.ko || !x.en || x.ko.length > 60 || x.en.length > 60)) return fail('options');
      let closeAt = Number(b.closeAt);
      if (!(closeAt > t) && b.closeMin != null) closeAt = t + Number(b.closeMin) * 60000;
      if (!Number.isFinite(closeAt) || closeAt <= t || closeAt > t + 7 * 86400e3) return fail('closeAt');
      if (S.polls.length >= MAX_POLLS) return fail('full');
      const p = { id: 'q' + S.seq++, q, options, closeAt: Math.floor(closeAt), createdAt: t, correct: null, answers: {} };
      S.polls.push(p); save();
      return { ok: true, poll: pollPub(p, null, t) };
    },
    answer(did, pollId, opt) {
      if (!DID_RE.test(String(did || ''))) return fail('device');
      const p = S.polls.find((x) => x.id === pollId);
      if (!p) return fail('poll');
      const t = now();
      if (isClosed(p, t)) return fail('closed'); // 마감 시각은 서버 시계로만 정한다
      if (!Number.isInteger(opt) || opt < 0 || opt >= p.options.length) return fail('option');
      if (p.answers[did] != null) return fail('answered');
      p.answers[did] = opt; save();
      return { ok: true, poll: pollPub(p, did, t) };
    },
    closePoll(pollId) {
      const p = S.polls.find((x) => x.id === pollId); if (!p) return fail('poll');
      const t = now(); if (!isClosed(p, t)) p.closeAt = t;
      save(); return { ok: true };
    },
    resolvePoll(pollId, opt) {
      const p = S.polls.find((x) => x.id === pollId); if (!p) return fail('poll');
      if (!Number.isInteger(opt) || opt < 0 || opt >= p.options.length) return fail('option');
      const t = now(); if (!isClosed(p, t)) p.closeAt = t; // 정답을 정하면 투표는 닫힌다
      p.correct = opt; save(); return { ok: true };
    },
    removePoll(pollId) {
      const i = S.polls.findIndex((x) => x.id === pollId); if (i < 0) return fail('poll');
      S.polls.splice(i, 1); save(); return { ok: true };
    },
    // 시청자에게 보여 주는 전체 상태(기기별 내 선택 포함)
    state(did) {
      const t = now();
      return { ok: true, now: t, cfg: Object.assign({}, S.cfg), cheers: counts(), mine: did ? S.cheers[did] || null : null, polls: S.polls.slice(-10).map((p) => pollPub(p, did, t)) };
    },
    // 방송·실시간 줄에 싣는 기기 없는 요약
    pub: () => ({ cheers: counts(), cfg: Object.assign({}, S.cfg) }),
    // 운영 화면: 모든 투표(집계는 마감 전에도 운영자는 본다)와 src 집계
    admin() {
      const t = now();
      return {
        ok: true, now: t, cfg: Object.assign({}, S.cfg), cheers: counts(), src: Object.assign({}, S.src),
        polls: S.polls.map((p) => {
          const c = p.options.map(() => 0); for (const v of Object.values(p.answers)) c[v]++;
          return Object.assign(pollPub(p, null, t), { counts: c, total: c.reduce((a, b) => a + b, 0) });
        })
      };
    }
  };
}

module.exports = { createViewer, makeLimiter, fail, parseYoutube, cleanSrc, MSG, DID_RE, MAX_DELAY };
