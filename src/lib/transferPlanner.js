// Multi-gameweek transfer planner.
//
// The old suggester (optimizer.js suggestTransfers) compared one player's
// horizon score against another's and charged -4 per extra transfer. That
// misses three things this planner handles:
//   1. Only the XI (plus captain) scores. Upgrading a bench player is worth
//      far less than upgrading a starter, so moves are valued by how much
//      they raise the best XI each week, not by the players' raw totals.
//   2. Rolling a transfer has value. Banking one this week can fund a
//      better double move next week without a hit. The planner searches
//      "roll" as a real option and values free transfers left at the end.
//   3. The 3-per-club limit and the budget apply to the whole squad after
//      every move, including players bought earlier in the plan.
//
// Method: beam search over the next `planWeeks` gameweeks. Each week, every
// kept plan can roll, make 1 move, or make up to `maxPerWeek` moves. The
// best `beamWidth` plans by projected value survive. Squads are then held
// fixed for the rest of the projection horizon, so a move is credited for
// all the weeks it pays off in. This is a heuristic, not an exact MILP: it
// can miss a plan whose first step looks bad on its own.
//
// Free-transfer rules (2024/25 onward): +1 per gameweek, capped at 5. Each
// transfer beyond the free ones costs `hitCost` points.

export const PLANNER_DEFAULTS = {
  planWeeks: 3, // gameweeks in which the plan may make transfers
  maxPerWeek: 3,
  hitCost: 4,
  maxFreeTransfers: 5,
  // Later weeks are worth less: the projections get less reliable and
  // injuries or rotation will change the picture before then.
  weekDecay: 0.85,
  // Charged on every transfer, free or not. Projections carry error, so a
  // move that wins by 0.2 points is noise; this also stops the planner
  // spending a free transfer on a sideways move it would undo later.
  transferFriction: 0.5,
  // Value of the free transfers still banked when the plan ends, by count
  // (index = number banked). Everyone has at least one, so 0 and 1 are 0.
  // Marginal values 2.0 / 1.6 / 1.3 / 1.1 for the 2nd-5th, after published
  // solver research on free-transfer value.
  ftBankValue: [0, 0, 2.0, 3.6, 4.9, 6.0],
  beamWidth: 16,
  // Autosub value of bench slots (1st-3rd outfield, then backup keeper).
  benchWeights: [0.15, 0.05, 0.02],
  benchGkWeight: 0.02,
  poolPerPosition: 18, // candidates per position, by projected points
  poolValuePerPosition: 8, // extra cheap candidates per position, by points per £
};

const FORMATIONS = [];
for (let d = 3; d <= 5; d++) {
  for (let m = 2; m <= 5; m++) {
    const f = 10 - d - m;
    if (f >= 1 && f <= 3) FORMATIONS.push([d, m, f]);
  }
}

const desc = (a, b) => b - a;

function prefix(arr) {
  const out = [0];
  for (const v of arr) out.push(out[out.length - 1] + v);
  return out;
}

/**
 * Projected points for one gameweek from a 15-player squad: best valid XI,
 * plus the captain's points again, plus a small value for bench cover.
 * `w` indexes each player's `pts` array.
 */
export function weekValue(squad, w, opts = PLANNER_DEFAULTS) {
  const by = { 1: [], 2: [], 3: [], 4: [] };
  for (const p of squad) by[p.pos].push(p.pts[w] ?? 0);
  for (const k in by) by[k].sort(desc);
  const [d, m, f] = [prefix(by[2]), prefix(by[3]), prefix(by[4])];
  let best = -Infinity;
  let shape = null;
  for (const [nd, nm, nf] of FORMATIONS) {
    if (nd >= d.length || nm >= m.length || nf >= f.length) continue;
    const v = d[nd] + m[nm] + f[nf];
    if (v > best) {
      best = v;
      shape = [nd, nm, nf];
    }
  }
  if (!shape) return 0;
  const gk = by[1][0] ?? 0;
  // The top player at each position always starts (every formation has at
  // least one of each), so the captain is the best of those four.
  const captain = Math.max(gk, by[2][0] ?? 0, by[3][0] ?? 0, by[4][0] ?? 0);
  const bench = [...by[2].slice(shape[0]), ...by[3].slice(shape[1]), ...by[4].slice(shape[2])].sort(desc);
  let benchPts = (by[1][1] ?? 0) * opts.benchGkWeight;
  opts.benchWeights.forEach((wt, i) => (benchPts += (bench[i] ?? 0) * wt));
  return gk + best + captain + benchPts;
}

/** Decayed projected value of holding `squad` from week index `from` to the end. */
function holdValue(squad, from, nWeeks, opts) {
  let v = 0;
  for (let w = from; w < nWeeks; w++) v += opts.weekDecay ** w * weekValue(squad, w, opts);
  return v;
}

function clubCounts(squad) {
  const c = {};
  for (const p of squad) c[p.team] = (c[p.team] || 0) + 1;
  return c;
}

/** Applies [{out, in}] moves; returns null if the budget or 3-per-club rule breaks. */
function applyMoves(state, moves) {
  let bank = state.bank;
  const outIds = new Set(moves.map((mv) => mv.out.id));
  const squad = state.squad.filter((p) => !outIds.has(p.id));
  for (const mv of moves) {
    bank += mv.out.sell - mv.in.cost;
    // A player bought during the plan sells back at what we paid (ignores
    // price changes, which are small over a few weeks).
    squad.push({ ...mv.in, sell: mv.in.cost });
  }
  if (bank < 0) return null;
  const counts = clubCounts(squad);
  if (Object.values(counts).some((n) => n > 3)) return null;
  return { squad, bank };
}

function squadKey(squad) {
  return squad
    .map((p) => p.id)
    .sort((a, b) => a - b)
    .join(',');
}

/**
 * Candidate move sets for one week: singles, then pairs and triples built
 * from the best singles. Each is scored by the exact change in hold value.
 */
function generateMoves(state, w, pool, nWeeks, opts) {
  const base = holdValue(state.squad, w, nWeeks, opts);
  const inSquad = new Set(state.squad.map((p) => p.id));
  const counts = clubCounts(state.squad);
  const quick = (p) => {
    let v = 0;
    for (let i = w; i < nWeeks; i++) v += opts.weekDecay ** i * (p.pts[i] ?? 0);
    return v;
  };

  const singles = [];
  for (const out of state.squad) {
    const budget = out.sell + state.bank;
    const outQuick = quick(out);
    const options = [];
    for (const cand of pool[out.pos]) {
      if (inSquad.has(cand.id) || cand.cost > budget) continue;
      if (cand.team !== out.team && (counts[cand.team] || 0) >= 3) continue;
      options.push({ cand, q: quick(cand) - outQuick });
    }
    options.sort((a, b) => b.q - a.q);
    for (const { cand } of options.slice(0, 3)) {
      const moves = [{ out, in: cand }];
      const next = applyMoves(state, moves);
      if (!next) continue;
      const gain = holdValue(next.squad, w, nWeeks, opts) - base;
      if (gain > 0) singles.push({ moves, gain });
    }
  }
  singles.sort((a, b) => b.gain - a.gain);

  const all = [...singles.slice(0, 8)];
  let level = singles.slice(0, 12);
  for (let size = 2; size <= opts.maxPerWeek; size++) {
    const seen = new Set();
    const combos = [];
    for (const a of level) {
      for (const s of singles.slice(0, 12)) {
        const mv = s.moves[0];
        if (a.moves.some((x) => x.out.id === mv.out.id || x.in.id === mv.in.id)) continue;
        const moves = [...a.moves, mv];
        const key = moves
          .map((x) => `${x.out.id}>${x.in.id}`)
          .sort()
          .join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        const next = applyMoves(state, moves);
        if (!next) continue;
        const gain = holdValue(next.squad, w, nWeeks, opts) - base;
        if (gain > 0) combos.push({ moves, gain });
      }
    }
    combos.sort((a, b) => b.gain - a.gain);
    level = combos.slice(0, 8);
    all.push(...level);
  }
  return all;
}

/** Picks the transfer-market shortlist: best projected per position, plus cheap value picks. */
export function buildPool(market, nWeeks, opts = PLANNER_DEFAULTS) {
  const total = (p) => {
    let v = 0;
    for (let i = 0; i < nWeeks; i++) v += opts.weekDecay ** i * (p.pts[i] ?? 0);
    return v;
  };
  const pool = { 1: [], 2: [], 3: [], 4: [] };
  for (const pos of [1, 2, 3, 4]) {
    const rows = market.filter((p) => p.pos === pos).map((p) => ({ p, v: total(p) }));
    const byPts = [...rows].sort((a, b) => b.v - a.v).slice(0, opts.poolPerPosition);
    const byValue = [...rows]
      .filter((r) => r.v > 0)
      .sort((a, b) => b.v / b.p.cost - a.v / a.p.cost)
      .slice(0, opts.poolValuePerPosition);
    const ids = new Set();
    for (const { p } of [...byPts, ...byValue]) {
      if (ids.has(p.id)) continue;
      ids.add(p.id);
      pool[pos].push(p);
    }
  }
  return pool;
}

/**
 * Plans transfers over the next `planWeeks` gameweeks.
 *
 * squad:  15 players {id, name, pos, team, cost, sell, pts[]}, where pts[i]
 *         is the projection for gameweek fromEvent + i.
 * market: every player in the game, same shape (sell is ignored).
 * Returns { weeks, gain, hits, transfers, ftEnd, value, holdValue }, where
 * gain is projected points over holding the current squad, net of hits.
 */
export function planTransfers({ squad, market, bank, freeTransfers, fromEvent, options = {} }) {
  const opts = { ...PLANNER_DEFAULTS, ...options };
  const nWeeks = Math.max(...squad.map((p) => p.pts.length));
  const planWeeks = Math.min(opts.planWeeks, nWeeks);
  const pool = buildPool(market, nWeeks, opts);
  const ftValue = (ft) => opts.ftBankValue[Math.min(ft, opts.ftBankValue.length - 1)] ?? 0;

  // banked: decayed points from finished plan weeks, minus hits and friction.
  let beam = [{ squad, bank, ft: freeTransfers, banked: 0, weeks: [], hits: 0 }];

  for (let w = 0; w < planWeeks; w++) {
    const children = [];
    for (const st of beam) {
      const options = [{ moves: [] }, ...generateMoves(st, w, pool, nWeeks, opts)];
      for (const { moves } of options) {
        const n = moves.length;
        const hitCount = Math.max(0, n - st.ft);
        if (hitCount > 0 && !Number.isFinite(opts.hitCost)) continue;
        const next = n ? applyMoves(st, moves) : { squad: st.squad, bank: st.bank };
        if (!next) continue;
        const cost = hitCount * opts.hitCost + n * opts.transferFriction;
        const ft = Math.min(opts.maxFreeTransfers, Math.max(0, st.ft - n) + 1);
        const banked = st.banked - cost + opts.weekDecay ** w * weekValue(next.squad, w, opts);
        children.push({
          squad: next.squad,
          bank: next.bank,
          ft,
          banked,
          hits: st.hits + hitCount * opts.hitCost,
          weeks: [
            ...st.weeks,
            { eventId: fromEvent + w, ftBefore: st.ft, moves, hitCost: hitCount * opts.hitCost },
          ],
          // Score to rank plans mid-search: what's banked, plus holding this
          // squad for the remaining weeks, plus the free transfers in hand.
          score: banked + holdValue(next.squad, w + 1, nWeeks, opts) + ftValue(ft),
        });
      }
    }
    children.sort((a, b) => b.score - a.score);
    const seen = new Set();
    beam = [];
    for (const c of children) {
      const key = `${squadKey(c.squad)}#${c.ft}`;
      if (seen.has(key)) continue;
      seen.add(key);
      beam.push(c);
      if (beam.length >= opts.beamWidth) break;
    }
  }

  const best = beam[0];
  // The do-nothing baseline: same squad, roll every free transfer.
  let ft = freeTransfers;
  for (let w = 0; w < planWeeks; w++) ft = Math.min(opts.maxFreeTransfers, ft + 1);
  const baseline = holdValue(squad, 0, nWeeks, opts) + ftValue(ft);
  const round = (v) => Math.round(v * 10) / 10;
  return {
    weeks: best.weeks,
    transfers: best.weeks.reduce((s, wk) => s + wk.moves.length, 0),
    hits: best.hits,
    ftEnd: best.ft,
    value: round(best.score),
    baseline: round(baseline),
    gain: round(best.score - baseline),
  };
}

/**
 * Free transfers available for the next gameweek, rebuilt from the public
 * entry history (entry/{id}/history). Rules from 2024/25: one free transfer
 * for GW2, +1 per gameweek after, capped at 5; transfers beyond the free
 * ones are hits. Wildcard and Free Hit weeks keep the banked count.
 * Returns null if the history can't be read.
 *
 * This can't see transfers already made for the upcoming gameweek (the
 * public API hides them until the deadline), so subtract those yourself.
 */
export function deriveFreeTransfers(history, nextEventId, max = 5) {
  const rows = history?.current;
  if (!Array.isArray(rows)) return null;
  const chipWeeks = new Set(
    (history.chips || []).filter((c) => c.name === 'wildcard' || c.name === 'freehit').map((c) => c.event)
  );
  const byEvent = Object.fromEntries(rows.map((r) => [r.event, r]));
  const first = Math.min(...rows.map((r) => r.event));
  if (!Number.isFinite(first)) return null;
  // Transfers before your first gameweek are unlimited; one free after it.
  let ft = 1;
  for (let gw = first + 1; gw < nextEventId; gw++) {
    if (chipWeeks.has(gw)) continue; // banked transfers carry through unchanged
    const made = byEvent[gw]?.event_transfers ?? 0;
    ft = Math.min(max, Math.max(0, ft - made) + 1);
  }
  return ft;
}
