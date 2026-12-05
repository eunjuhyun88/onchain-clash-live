/* Onchain Clash 방송 연출(디렉터) · 0.5.8 (2026-12-05)
   방송 장면(전체·선수·지표·아이템전·순위표·라운드 결과)을 고르는 규칙 하나를 서버와 데모가 같이 쓴다.
   - 현장: 서버가 이 규칙을 돌리고 장면이 바뀔 때마다 모든 방송 화면(KO·EN·OBS·운영 미리보기)에 보낸다.
     운영자가 장면·선수를 고르면 서버로 가서 모든 방송 화면이 같이 바뀐다.
   - 데모(서버 없음): 화면이 이 규칙을 직접 돌린다.
   자동 연출: 전체 → 선수 → 선수 → 지표를 돌고, 큰 사건(아이템·강제청산·고배율 진입 등)이 나오면 그 장면으로 끼어든다.
   선수 화면은 돌 때마다 다음 선수로(포지션이 있는 선수 먼저). 시간 단위는 ms(서버는 Date.now(), 데모는 performance.now()). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClashDirector = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const SEQ = ['grid', 'pov', 'pov', 'stats'];
  const DUR = { grid: 10000, pov: 8000, stats: 10000, item: 9000, board: 10000, round: 12000 };
  // 끼어들기 우선순위(클수록 먼저)
  const CUT = { ban: 6, undo: 6, aban: 6, liq: 5, big: 4, sweep: 4, x2: 3, x500: 3, boost: 3, time: 2, rstart: 9, start: 9 };
  const SCENES = ['grid', 'pov', 'stats', 'item', 'board', 'round'];

  function create(now) {
    return { mode: 'auto', scene: 'grid', pid: null, why: 'auto', item: null, lastItem: null, pend: null, pendAt: 0, at: now || 0, dur: DUR.grid, seq: 0, lastN: 0, lastCut: -1e9 };
  }
  function cut(c, scene, now, why, extra) {
    c.scene = scene; c.at = now; c.dur = DUR[scene]; c.why = why;
    if (extra) Object.assign(c, extra);
  }
  const alive = (E, s) => E.standings(s).filter((r) => r.out == null);
  // 다음 선수: 포지션이 있는 선수 먼저, 순위 순서로 돈다
  function nextPov(E, s, c) {
    const rows = alive(E, s); if (!rows.length) return c.pid;
    const pool = rows.filter((r) => Object.keys(s.players[r.id].pos).length);
    const list = pool.length ? pool : rows; const i = list.findIndex((r) => r.id === c.pid);
    return list[(i + 1) % list.length].id;
  }
  function step(E, s, c, d) {
    const rows = alive(E, s); if (!rows.length) return c.pid;
    const i = rows.findIndex((r) => r.id === c.pid);
    return rows[((i < 0 ? 0 : i) + d + rows.length) % rows.length].id;
  }
  // 지난 사건은 끼어들기에 쓰지 않는다(경기를 이어 켜거나 화면이 처음 붙을 때)
  function quiet(c, s, now) {
    for (const n of s.notes) if (n.kind === 'ban' || n.kind === 'undo') c.lastItem = n;
    c.lastN = s.notes.length ? s.notes[s.notes.length - 1].n : 0;
    c.pend = null; c.at = now;
  }
  const key = (c) => [c.mode, c.scene, c.pid, c.why, c.item ? c.item.n : '', c.at, c.seq].join('|');

  // 한 번 돌리기: 장면이 바뀌면 true
  function tick(E, s, c, now) {
    const k0 = key(c);
    const ns = s.notes;
    if (!c.pid || !s.players[c.pid] || s.players[c.pid].out != null) { const r = alive(E, s)[0] || E.standings(s)[0]; c.pid = r ? r.id : null; }
    for (let i = ns.length - 1; i >= 0 && ns[i].n > c.lastN; i--) {
      const n = ns[i]; const pr = CUT[n.kind];
      if ((n.kind === 'ban' || n.kind === 'undo') && (!c.lastItem || n.n > c.lastItem.n)) c.lastItem = n;
      if (pr && (!c.pend || pr > CUT[c.pend.kind])) { c.pend = n; c.pendAt = now; }
    }
    if (ns.length) c.lastN = ns[ns.length - 1].n;
    if (c.mode !== 'auto' || (s.status !== 'running' && s.status !== 'paused')) { c.pend = null; return key(c) !== k0; }
    if (c.pend && now - c.pendAt > 6000) c.pend = null;
    // 아이템은 2.5초 뒤 바로, 나머지 사건은 4초 뒤에, 그리고 앞선 끼어들기에서 12초가 지났을 때만. 라운드 시작은 바로
    const isItem = c.pend && (c.pend.kind === 'ban' || c.pend.kind === 'undo' || c.pend.kind === 'aban'); const isRound = c.pend && (c.pend.kind === 'rstart' || c.pend.kind === 'start');
    if (c.pend && (isRound || (isItem ? now - c.at >= 2500 : now - c.at >= 4000 && now - (c.lastCut || -1e9) >= 12000))) {
      const n = c.pend;
      c.pend = null; c.lastCut = now;
      if (n.kind === 'ban' || n.kind === 'undo') cut(c, 'item', now, n.kind, { item: n });
      else if (n.kind === 'aban' && n.x && s.players[n.x.target]) cut(c, 'pov', now, 'aban', { pid: n.x.target });
      else if ((n.kind === 'liq' || n.kind === 'big' || n.kind === 'sweep') && s.players[n.pid]) cut(c, 'pov', now, n.kind, { pid: n.pid });
      else if (n.kind === 'rstart' || n.kind === 'start') { c.seq = 0; cut(c, 'grid', now, 'rstart'); }
      else cut(c, 'grid', now, n.kind);
      return true;
    }
    if (s.status === 'running' && now - c.at >= c.dur) {
      c.seq = (c.seq + 1) % SEQ.length;
      const sc = SEQ[c.seq];
      cut(c, sc, now, 'auto', sc === 'pov' ? { pid: nextPov(E, s, c) } : null);
    }
    return key(c) !== k0;
  }

  // 운영자 선택: { scene: 'auto' | 장면, pid, step: ±1 }
  function pick(E, s, c, cmd, now) {
    if (cmd.scene === 'auto') { c.mode = 'auto'; c.seq = 0; cut(c, 'grid', now, 'auto'); }
    else if (cmd.scene === 'step') { c.pid = step(E, s, c, cmd.step > 0 ? 1 : -1); if (c.scene !== 'pov') { c.mode = 'manual'; cut(c, 'pov', now, 'pick'); } else c.at = now; }
    else if (SCENES.includes(cmd.scene)) {
      c.mode = 'manual';
      if (cmd.pid && s.players[cmd.pid]) c.pid = cmd.pid;
      cut(c, cmd.scene, now, 'pick', cmd.scene === 'item' ? { item: c.lastItem } : null);
    }
    c.pend = null;
  }

  // 서버가 화면에 보내는 모양(사건은 번호로)
  function pub(c) { return { mode: c.mode, scene: c.scene, pid: c.pid, why: c.why, itemN: c.item ? c.item.n : null, lastItemN: c.lastItem ? c.lastItem.n : null, at: c.at, dur: c.dur, seq: c.seq }; }
  // 화면: 서버가 보낸 장면을 내 시계로 옮겨 담는다(now = 서버가 보낸 시각, local = 지금 내 시각)
  function load(c, s, p, local) {
    const find = (n) => (n == null ? null : s.notes.find((x) => x.n === n) || null);
    Object.assign(c, { mode: p.mode, scene: p.scene, pid: p.pid, why: p.why, dur: p.dur, seq: p.seq, pend: null });
    c.at = local - Math.max(0, (p.now || p.at) - p.at);
    c.item = find(p.itemN); c.lastItem = find(p.lastItemN) || c.lastItem; c.itemN = p.itemN; c.lastN = s.notes.length ? s.notes[s.notes.length - 1].n : 0;
  }

  return { SEQ, DUR, CUT, SCENES, create, cut, tick, pick, quiet, nextPov, step, pub, load };
});
