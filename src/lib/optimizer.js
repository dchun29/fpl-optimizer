import {
  projectPlayer,
  buildLeagueAverages,
  buildFixturesByTeamEvent,
  buildGamesPlayedByTeam,
  horizonWeightSum,
  buildTeamRatings,
} from './projections.js';
import { deriveSetPieceRoles, computeRecentForm, computeOutlierFlag } from './formSignals.js';

export const POS_LABEL = { 1: 'GKP', 2: 'DEF', 3: 'MID', 4: 'FWD' };

// Lineup/captain decisions blend this week's projection with the 6-week
// outlook, so a one-off spike (or dip) doesn't flip your XI and armband
// every week — this is how much weight the multi-week outlook gets.
// 0 = pick purely on next week's score; 1 = pick purely on the 6-week
// average, ignoring next week's fixture entirely. Transfer suggestions are
// unaffected by this — they already run on the full horizon.
// Backtest GW6-10 (scripts/research.mjs): 0.15 picks a slightly better top
// 20 than 0.3 (4.57 vs 4.43 actual pts) with no loss in rank correlation.
const LINEUP_STABILITY_WEIGHT = 0.15;

const VALID_FORMATIONS = (() => {
  const out = [];
  for (let d = 3; d <= 5; d++) {
    for (let m = 2; m <= 5; m++) {
      const f = 10 - d - m;
      if (f >= 1 && f <= 3) out.push([d, m, f]);
    }
  }
  return out;
})();

function sum(arr) {
  return arr.reduce((s, p) => s + p.stableScore, 0);
}

/**
 * Bundles the per-team/per-gameweek context the projection engine needs,
 * computed once per load. `lastSeasonTeamStrengthByCode` and
 * `lastSeasonPlayerRatesByCode` are optional supplementary signals (see
 * lib/externalData.js) used as a prior/fallback early in a season when this
 * season's own strength ratings and per-90 rates are still thin — omit them
 * (they default to {}) and everything works exactly as before.
 */
export function buildProjectionContext(
  bootstrap,
  fixtures,
  fromEventId,
  horizon = 6,
  lastSeasonTeamStrengthByCode = {},
  lastSeasonPlayerRatesByCode = {},
  gameLogsByElement = {}
) {
  const gamesPlayedByTeam = buildGamesPlayedByTeam(fixtures);
  const leagueAvg = buildLeagueAverages(bootstrap.teams);
  return {
    fixturesByTeamEvent: buildFixturesByTeamEvent(fixtures),
    gamesPlayedByTeam,
    teamsById: Object.fromEntries(bootstrap.teams.map((t) => [t.id, t])),
    leagueAvg,
    // This season's xG for/against per team (see buildTeamRatings). Drives
    // fixture difficulty, clean sheets and GK saves.
    teamRatings: buildTeamRatings(bootstrap.teams, bootstrap.elements, gamesPlayedByTeam, lastSeasonTeamStrengthByCode, leagueAvg),
    fromEventId,
    horizon,
    lastSeasonTeamStrengthByCode,
    lastSeasonPlayerRatesByCode,
    gameLogsByElement,
  };
}

/**
 * The three "next layer" display signals (set-piece duty, recent-form
 * window, single-game outlier flag) for one player — see lib/formSignals.js
 * for what each means and why. These are purely informational: nothing
 * here feeds into score, horizonScore, or stableScore, so they never change
 * a ranking, only what's shown alongside it.
 */
function attachFormSignals(el, ctx) {
  return {
    setPieceRoles: deriveSetPieceRoles(el),
    recentForm: computeRecentForm(ctx.gameLogsByElement[el.id]),
    outlierFlag: computeOutlierFlag(ctx.gameLogsByElement[el.id]),
  };
}

function scoreElement(el, ctx) {
  return projectPlayer(
    el,
    ctx.fixturesByTeamEvent,
    ctx.fromEventId,
    ctx.gamesPlayedByTeam,
    ctx.teamsById,
    ctx.leagueAvg,
    ctx.horizon,
    ctx.lastSeasonTeamStrengthByCode,
    ctx.lastSeasonPlayerRatesByCode,
    { teamRatings: ctx.teamRatings }
  );
}

/**
 * Builds squad player objects (joined + projected) from a picks response.
 * `sellPriceById`, when provided (from the authenticated my-team endpoint),
 * gives each player's exact sell price; otherwise it's approximated as
 * their current market price.
 */
export function buildScoredSquad(picks, elementsById, ctx, sellPriceById = {}) {
  const weightSum = horizonWeightSum(ctx.horizon);
  return picks.map((pick) => {
    const el = elementsById[pick.element];
    const projection = scoreElement(el, ctx);
    const nextFixtures = projection.perEvent[0]?.fixtureCount ?? 0;
    const nextOppId = ctx.fixturesByTeamEvent[el.team]?.[ctx.fromEventId]?.[0]?.oppId;
    const opp = nextOppId ? ctx.teamsById[nextOppId] : null;
    const hasLiveSellPrice = Object.prototype.hasOwnProperty.call(sellPriceById, el.id);
    // horizonScore is a decay-weighted *sum* across 6 gameweeks, so it's not
    // directly comparable to next-week's `score`. Divide back down to a
    // weighted-average points-per-gameweek figure first, then blend.
    const horizonAvg = projection.horizonScore / weightSum;
    const stableScore = projection.score * (1 - LINEUP_STABILITY_WEIGHT) + horizonAvg * LINEUP_STABILITY_WEIGHT;
    return {
      element: el.id,
      webName: el.web_name,
      elementType: el.element_type,
      posLabel: POS_LABEL[el.element_type],
      teamId: el.team,
      teamShort: ctx.teamsById[el.team]?.short_name ?? '',
      nowCost: el.now_cost,
      sellPrice: hasLiveSellPrice ? sellPriceById[el.id] : el.now_cost,
      sellPriceIsLive: hasLiveSellPrice,
      oppShort: opp ? opp.short_name : nextFixtures === 0 ? 'BLANK' : '—',
      wasOriginalCaptain: !!pick.is_captain,
      ...projection,
      ...attachFormSignals(el, ctx),
      stableScore: Math.round(stableScore * 100) / 100,
    };
  });
}

/**
 * Picks the highest-scoring valid formation (3-5 DEF, 2-5 MID, 1-3 FWD) from
 * a 15-man squad. Ranked by `stableScore` (next week blended with the
 * 6-week outlook, see LINEUP_STABILITY_WEIGHT) rather than pure next-week
 * score, so the XI doesn't swing wildly on a single volatile gameweek.
 */
export function selectBestXI(squad) {
  const byPos = { 1: [], 2: [], 3: [], 4: [] };
  for (const p of squad) byPos[p.elementType].push(p);
  for (const k in byPos) byPos[k].sort((a, b) => b.stableScore - a.stableScore);

  const gk = byPos[1][0];
  const benchGk = byPos[1][1];

  let best = null;
  for (const [d, m, f] of VALID_FORMATIONS) {
    if (byPos[2].length < d || byPos[3].length < m || byPos[4].length < f) continue;
    const defs = byPos[2].slice(0, d);
    const mids = byPos[3].slice(0, m);
    const fwds = byPos[4].slice(0, f);
    const total = gk.stableScore + sum(defs) + sum(mids) + sum(fwds);
    if (!best || total > best.total) {
      best = { total, formation: `${d}-${m}-${f}`, defs, mids, fwds };
    }
  }

  const starters = [gk, ...best.defs, ...best.mids, ...best.fwds];
  const starterIds = new Set(starters.map((p) => p.element));
  const benchOutfield = squad
    .filter((p) => !starterIds.has(p.element) && p.elementType !== 1)
    .sort((a, b) => b.stableScore - a.stableScore);

  return { starters, bench: [benchGk, ...benchOutfield], formation: best.formation };
}

/** Captain/vice pick, also ranked by stableScore for the same reason as the XI. */
export function pickCaptains(starters) {
  const sorted = [...starters].sort((a, b) => b.stableScore - a.stableScore);
  return { captain: sorted[0], viceCaptain: sorted[1] };
}

/** Finds the best triple-captain candidate across the horizon: highest single-event ceiling, doubles weighted up. */
export function findCaptaincyCeiling(squad) {
  let best = null;
  for (const p of squad) {
    for (const ev of p.perEvent) {
      if (ev.pts <= 0) continue;
      const ceiling = ev.fixtureCount >= 2 ? ev.pts * 1.05 : ev.pts;
      if (!best || ceiling > best.ceiling) {
        best = { player: p, eventId: ev.eventId, pts: ev.pts, isDouble: ev.fixtureCount >= 2, ceiling };
      }
    }
  }
  return best;
}

/**
 * Every player in the game in the shape lib/transferPlanner.js expects:
 * per-gameweek projected points over the horizon, buy price, club. `ref`
 * keeps the full projection for display (flags, signal tags).
 */
export function buildMarket(allElements, ctx) {
  return allElements.map((el) => {
    const projection = scoreElement(el, ctx);
    const ref = {
      id: el.id,
      webName: el.web_name,
      teamShort: ctx.teamsById[el.team]?.short_name ?? '',
      nowCost: el.now_cost,
      ...projection,
      ...attachFormSignals(el, ctx),
    };
    return {
      id: el.id,
      name: el.web_name,
      pos: el.element_type,
      team: el.team,
      cost: el.now_cost,
      sell: el.now_cost,
      pts: projection.perEvent.map((e) => e.pts),
      ref,
    };
  });
}

/** The scored squad (from buildScoredSquad) in planner shape, selling at sell price. */
export function toPlannerSquad(squad) {
  return squad.map((p) => ({
    id: p.element,
    name: p.webName,
    pos: p.elementType,
    team: p.teamId,
    cost: p.nowCost,
    sell: p.sellPrice,
    pts: p.perEvent.map((e) => e.pts),
    ref: p,
  }));
}
