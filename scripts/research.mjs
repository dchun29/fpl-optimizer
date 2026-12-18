#!/usr/bin/env node
// Research harness: compares the app's projection model against FPL's own
// expected points (xP, ep_this as recorded by the vaastav mirror) and simple
// baselines, on the decision-relevant pool rather than all ~670 players.
//
// Pool: "regulars" = players who played 60+ minutes in at least 2 of the 4
// gameweeks before the target (known before the deadline, no leakage).
// Metrics per method, averaged over target GWs:
//   rhoAll   Spearman vs actual, every player (the old backtest metric)
//   rhoReg   Spearman among regulars (what transfer/lineup choices hinge on)
//   mae      mean absolute error among regulars (only for point-scale methods)
//   bias     mean(pred - actual) among regulars, by position
//   top20    mean actual points of the method's top-20 regulars
//   cap      actual points of the method's #1 player (captain proxy)
//
// Usage: node scripts/research.mjs [firstGw=6] [lastGw=10]

import path from 'node:path';
import {
  projectPlayer,
  buildLeagueAverages,
  buildFixturesByTeamEvent,
  buildGamesPlayedByTeam,
  horizonWeightSum,
  buildTeamRatings,
} from '../src/lib/projections.js';
import { fitMinutesModel, predictMinutes } from '../src/lib/minutesModel.js';
import { load, teamFixtureCounts, historyRows } from './lib/history.mjs';

const FIRST = Number(process.argv[2] ?? 6);
const LAST = Number(process.argv[3] ?? 10);
const HORIZON = 6;

const bootstrap = load('bootstrap.json');
const allFixtures = load('fixtures.json');
const lastSeasonTeams = load('last-season-teams.json');
const lastSeasonPlayers = load('last-season-players.json');
const live = {};
for (let gw = 1; gw <= LAST; gw++) live[gw] = Object.fromEntries(load(`live-${gw}.json`).elements.map((e) => [e.id, e.stats]));

const teams = bootstrap.teams.map((t) => {
  const o = { ...t };
  for (const k of Object.keys(o)) if (k.startsWith('strength')) o[k] = 0;
  return o;
});
const teamsById = Object.fromEntries(teams.map((t) => [t.id, t]));
const leagueAvg = buildLeagueAverages(teams);
const fxCount = teamFixtureCounts(allFixtures);
const num = (v) => (Number.isFinite(+v) ? +v : 0);

export function fixturesBefore(gw) {
  return allFixtures.map((f) => ({ ...f, finished: f.event != null && f.event < gw, finished_provisional: f.event != null && f.event < gw }));
}

function elementBefore(base, gw) {
  let minutes = 0, bonus = 0, xg = 0, xa = 0, dc = 0, pts = 0, apps = 0, saves = 0, xgc = 0;
  for (let g = 1; g < gw; g++) {
    const s = live[g][base.id];
    if (!s) continue;
    minutes += s.minutes; bonus += s.bonus; xg += num(s.expected_goals); xa += num(s.expected_assists);
    dc += num(s.defensive_contribution); pts += s.total_points; saves += num(s.saves); xgc += num(s.expected_goals_conceded);
    if (s.minutes > 0) apps++;
  }
  const per90 = (v) => (minutes > 0 ? (v / minutes) * 90 : 0);
  return {
    id: base.id, code: base.code, web_name: base.web_name, team: base.team, element_type: base.element_type,
    status: 'a', chance_of_playing_next_round: null, minutes, bonus,
    expected_goals_per_90: per90(xg), expected_assists_per_90: per90(xa), defensive_contribution_per_90: per90(dc),
    saves, expected_goals: xg, expected_goals_conceded: xgc, _pts: pts, _apps: apps,
  };
}

function minutesModelBefore(gw) {
  const samples = [];
  for (let t = 2; t < gw; t++) {
    for (const el of bootstrap.elements) {
      const fx = fxCount[el.team]?.[t] ?? 0;
      if (!fx) continue;
      const s = live[t][el.id];
      samples.push({ history: historyRows(el.id, el.team, live, fxCount, t), target: { fixtures: fx, minutes: s?.minutes ?? 0, starts: s?.starts ?? 0 } });
    }
  }
  return fitMinutesModel(samples);
}

export function prepare(gw) {
  const fixtures = fixturesBefore(gw);
  const ctx = { fixturesByTeamEvent: buildFixturesByTeamEvent(fixtures), gamesPlayedByTeam: buildGamesPlayedByTeam(fixtures) };
  const coef = minutesModelBefore(gw);
  const out = {
    ctx,
    players: bootstrap.elements.map((base) => {
      const el = elementBefore(base, gw);
      const pm = predictMinutes(historyRows(base.id, base.team, live, fxCount, gw), coef);
      el.xMinsNext = pm.xMins; el.pStart = pm.pStart; el.pSub = pm.pSub;
      const nFix = fxCount[el.team]?.[gw] ?? 0;
      let f4 = 0, sixty = 0;
      for (let g = Math.max(1, gw - 4); g < gw; g++) {
        f4 += live[g][base.id]?.total_points ?? 0;
        if ((live[g][base.id]?.minutes ?? 0) >= 60) sixty++;
      }
      const s = live[gw][base.id];
      return {
        el, nFix, regular: sixty >= 2,
        actual: s?.total_points ?? 0,
        xP: num(s?.xP),
        form4: (f4 / Math.min(4, gw - 1)) * nFix,
        ppg: (el._apps ? el._pts / el._apps : 0) * nFix,
      };
    }),
  };
  ctx.teamRatings = buildTeamRatings(teams, out.players.map((p) => p.el), ctx.gamesPlayedByTeam, lastSeasonTeams, leagueAvg);
  return out;
}

export function modelScore(p, ctx, gw, opts = {}, stability = 0.3) {
  const proj = projectPlayer(p.el, ctx.fixturesByTeamEvent, gw, ctx.gamesPlayedByTeam, opts.teamsById ?? teamsById, leagueAvg, HORIZON, lastSeasonTeams, lastSeasonPlayers, opts);
  return { one: proj.score, stable: proj.score * (1 - stability) + (proj.horizonScore / horizonWeightSum(HORIZON)) * stability };
}

function ranks(v) {
  const idx = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]);
  const r = new Array(v.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
}
export function spearman(a, b) {
  const ra = ranks(a), rb = ranks(b), n = a.length;
  const ma = ra.reduce((s, x) => s + x, 0) / n, mb = rb.reduce((s, x) => s + x, 0) / n;
  let c = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { c += (ra[i] - ma) * (rb[i] - mb); da += (ra[i] - ma) ** 2; db += (rb[i] - mb) ** 2; }
  return c / Math.sqrt(da * db);
}

export function metrics(players, pred) {
  const reg = players.map((p, i) => [p, pred[i]]).filter(([p]) => p.regular);
  const sorted = [...reg].sort((a, b) => b[1] - a[1]);
  const bias = {};
  for (const pos of [1, 2, 3, 4]) {
    const r = reg.filter(([p]) => p.el.element_type === pos);
    bias[pos] = r.reduce((s, [p, x]) => s + x - p.actual, 0) / r.length;
  }
  return {
    rhoAll: spearman(pred, players.map((p) => p.actual)),
    rhoReg: spearman(reg.map((x) => x[1]), reg.map((x) => x[0].actual)),
    mae: reg.reduce((s, [p, x]) => s + Math.abs(x - p.actual), 0) / reg.length,
    bias,
    top20: sorted.slice(0, 20).reduce((s, [p]) => s + p.actual, 0) / 20,
    cap: sorted[0][0].actual,
    capName: sorted[0][0].el.web_name,
  };
}

const prepCache = {};
export function runAll(methods, gws = range(FIRST, LAST)) {
  const agg = {};
  for (const gw of gws) {
    const { ctx, players } = (prepCache[gw] ??= prepare(gw));
    for (const [name, fn] of Object.entries(methods)) {
      const m = metrics(players, players.map((p) => fn(p, ctx, gw)));
      const a = (agg[name] ??= { rhoAll: 0, rhoReg: 0, mae: 0, top20: 0, cap: 0, bias: { 1: 0, 2: 0, 3: 0, 4: 0 }, caps: [] });
      for (const k of ['rhoAll', 'rhoReg', 'mae', 'top20', 'cap']) a[k] += m[k] / gws.length;
      for (const k of [1, 2, 3, 4]) a.bias[k] += m.bias[k] / gws.length;
      a.caps.push(`${m.capName}:${m.cap}`);
    }
  }
  console.log(`GW${gws[0]}-${gws.at(-1)}  method              rhoAll rhoReg   MAE  top20   cap | bias GK   DEF   MID   FWD | captains`);
  for (const [k, a] of Object.entries(agg)) {
    const f = (v, d = 3) => v.toFixed(d);
    console.log(`  ${k.padEnd(26)} ${f(a.rhoAll)}  ${f(a.rhoReg)}  ${f(a.mae, 2)}  ${f(a.top20, 2)}  ${f(a.cap, 1)} | ${[1, 2, 3, 4].map((p) => f(a.bias[p], 2).padStart(5)).join(' ')} | ${a.caps.join(' ')}`);
  }
  return agg;
}
export const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

if (import.meta.url === `file://${path.resolve(process.argv[1])}`) {
  const OLD = { poissonDefence: false, poissonDC: false, gkSaves: false, appearanceFromProbabilities: false, cardPenalty: false };
  const m = (o) => (p, ctx, gw) => modelScore(p, ctx, gw, o).stable;
  runAll({
    'old model (as deployed)': m(OLD),
    '+ poisson DC': m({ ...OLD, poissonDC: true }),
    '+ poisson conceded': m({ ...OLD, poissonDefence: true }),
    '+ GK saves': m({ ...OLD, gkSaves: true }),
    '+ appearance from P': m({ ...OLD, appearanceFromProbabilities: true }),
    'all 4 fixes': m({}),
    'all 4 + xG team ratings': (p, ctx, gw) => modelScore(p, ctx, gw, { teamRatings: ctx.teamRatings }).stable,
    'all + ratings, 1-week': (p, ctx, gw) => modelScore(p, ctx, gw, { teamRatings: ctx.teamRatings }).one,
    'all + ratings, stab 0.15': (p, ctx, gw) => modelScore(p, ctx, gw, { teamRatings: ctx.teamRatings }, 0.15).stable,
    'all + ratings + FDR (no tr)': m({}),
    form4: (p) => p.form4,
    ppg: (p) => p.ppg,
    oracle: (p) => p.actual,
  });
}
