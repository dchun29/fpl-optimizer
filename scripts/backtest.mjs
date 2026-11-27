#!/usr/bin/env node
// Backtests the real projection model (src/lib/projections.js +
// src/lib/optimizer.js) against two baselines over GW6-11, using only data
// from gameweeks strictly before each target gameweek.
//
//   model     : the app's lineup ranking, stableScore = 0.7*score + 0.3*horizon avg,
//               with expected minutes from lib/minutesModel.js (fitted walk-forward)
//   old-mins  : same, but minutes from the season average (pre-minutes-model)
//   model-1wk : the model's single-gameweek `score` only
//   form4     : mean points over the previous 4 gameweeks (missed weeks count as 0)
//   ppg       : season points per appearance so far
//
// Both baselines are multiplied by the team's fixture count in the target
// gameweek (0 for a blank, 2 for a double) so they aren't penalised for not
// knowing the schedule. Every player in bootstrap is ranked; nobody is
// filtered out by minutes played in the target week.
//
// Metrics per gameweek: Spearman rank correlation of prediction vs actual
// points (all players), actual points of the predicted best XI (picked by
// the app's own selectBestXI, captain not doubled), and actual points of
// the predicted captain. "oracle" is the best possible XI in hindsight.
//
// Tuning: grid-searches priorMinutesWeight and the lineup stability weight
// on GW6-9 (mean Spearman), then reports the held-out GW10-11.
//
// Usage: node scripts/fetch-history.mjs && node scripts/backtest.mjs [--strict-fdr]
//   --strict-fdr  replaces FPL's fixture difficulty with a neutral 3, because the
//                 fixtures file holds today's FDR, which FPL may have revised mid-season.

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  projectPlayer,
  buildLeagueAverages,
  buildFixturesByTeamEvent,
  buildGamesPlayedByTeam,
  horizonWeightSum,
} from '../src/lib/projections.js';
import { selectBestXI, pickCaptains } from '../src/lib/optimizer.js';
import { fitMinutesModel, predictMinutes } from '../src/lib/minutesModel.js';
import { teamFixtureCounts, historyRows } from './lib/history.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'history');
const STRICT_FDR = process.argv.includes('--strict-fdr');
const HORIZON = 6;
const DEFAULT_STABILITY = 0.3; // optimizer.js LINEUP_STABILITY_WEIGHT
const DEFAULT_PRIOR = 300; // projections.js PRIOR_MINUTES_WEIGHT
const DEFAULT_MS = true; // projections.js minutesScaling default
const TUNE_GWS = [6, 7, 8, 9];
const TEST_GWS = [10, 11];

const load = (f) => {
  const p = path.join(DIR, f);
  if (!existsSync(p)) throw new Error(`${p} missing: run node scripts/fetch-history.mjs first`);
  return JSON.parse(readFileSync(p, 'utf8'));
};

const bootstrap = load('bootstrap.json');
const allFixtures = load('fixtures.json');
const lastSeasonTeams = load('last-season-teams.json');
const lastSeasonPlayers = load('last-season-players.json');
const live = {};
for (let gw = 1; gw <= 11; gw++) {
  const data = load(`live-${gw}.json`);
  live[gw] = Object.fromEntries(data.elements.map((e) => [e.id, e.stats]));
}

// Today's bootstrap strength_* fields reflect the current state, not the
// state before each gameweek, so strip them. teamStrength() then falls back
// to last season's ratings (pre-season data, no leakage), then league average.
const teams = bootstrap.teams.map((t) => {
  const out = { ...t };
  for (const k of Object.keys(out)) if (k.startsWith('strength')) out[k] = 0;
  return out;
});
const teamsById = Object.fromEntries(teams.map((t) => [t.id, t]));
const leagueAvg = buildLeagueAverages(teams);

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

/** Fixture list as it looked just before `gw`: earlier fixtures finished, the rest not. */
function fixturesBefore(gw) {
  return allFixtures.map((f) => ({
    ...f,
    finished: f.event != null && f.event < gw,
    finished_provisional: f.event != null && f.event < gw,
    team_h_difficulty: STRICT_FDR ? 3 : f.team_h_difficulty,
    team_a_difficulty: STRICT_FDR ? 3 : f.team_a_difficulty,
  }));
}

/** Player record rebuilt from GW1..gw-1 live stats only. */
function elementBefore(base, gw) {
  let minutes = 0, bonus = 0, xg = 0, xa = 0, dc = 0, pts = 0, apps = 0;
  for (let g = 1; g < gw; g++) {
    const s = live[g][base.id];
    if (!s) continue;
    minutes += s.minutes;
    bonus += s.bonus;
    xg += num(s.expected_goals);
    xa += num(s.expected_assists);
    dc += num(s.defensive_contribution);
    pts += s.total_points;
    if (s.minutes > 0) apps++;
  }
  const per90 = (v) => (minutes > 0 ? (v / minutes) * 90 : 0);
  return {
    id: base.id,
    code: base.code,
    web_name: base.web_name,
    team: base.team, // current team: no mid-season window has opened yet in 2026/27
    element_type: base.element_type,
    // Historical injury/availability flags aren't in the data, so every
    // player is treated as available. Applies to all methods equally.
    status: 'a',
    chance_of_playing_next_round: null,
    minutes,
    bonus,
    expected_goals_per_90: per90(xg),
    expected_assists_per_90: per90(xa),
    defensive_contribution_per_90: per90(dc),
    _pts: pts,
    _apps: apps,
  };
}

function form4(base, gw) {
  let sum = 0;
  for (let g = Math.max(1, gw - 4); g < gw; g++) sum += live[g][base.id]?.total_points ?? 0;
  return sum / Math.min(4, gw - 1);
}

/** Average ranks (ties share the mean rank). */
function ranks(values) {
  const idx = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const r = new Array(values.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k][1]] = avg;
    i = j + 1;
  }
  return r;
}

function spearman(a, b) {
  const ra = ranks(a), rb = ranks(b);
  const n = a.length;
  const ma = ra.reduce((s, v) => s + v, 0) / n, mb = rb.reduce((s, v) => s + v, 0) / n;
  let num_ = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    num_ += (ra[i] - ma) * (rb[i] - mb);
    da += (ra[i] - ma) ** 2;
    db += (rb[i] - mb) ** 2;
  }
  return num_ / Math.sqrt(da * db);
}

/** Runs one target gameweek; returns per-player predictions for every method. */
const gwCache = {};
const fxCount = teamFixtureCounts(allFixtures);

/**
 * Minutes model fitted walk-forward: only on target gameweeks 2..gw-1, so
 * the prediction for gw never sees gw's own minutes.
 */
function minutesModelBefore(gw) {
  const samples = [];
  for (let t = 2; t < gw; t++) {
    for (const el of bootstrap.elements) {
      const fx = fxCount[el.team]?.[t] ?? 0;
      if (!fx) continue;
      const s = live[t][el.id];
      samples.push({
        history: historyRows(el.id, el.team, live, fxCount, t),
        target: { fixtures: fx, minutes: s?.minutes ?? 0, starts: s?.starts ?? 0 },
      });
    }
  }
  return fitMinutesModel(samples);
}

function prepareGw(gw) {
  if (gwCache[gw]) return gwCache[gw];
  const fixtures = fixturesBefore(gw);
  const ctx = {
    fixturesByTeamEvent: buildFixturesByTeamEvent(fixtures),
    gamesPlayedByTeam: buildGamesPlayedByTeam(fixtures),
  };
  const minutesCoef = minutesModelBefore(gw);
  const players = bootstrap.elements.map((base) => {
    const el = elementBefore(base, gw);
    el.xMinsNext = predictMinutes(historyRows(base.id, base.team, live, fxCount, gw), minutesCoef).xMins;
    const nFix = ctx.fixturesByTeamEvent[el.team]?.[gw]?.length ?? 0;
    return {
      el,
      nFix,
      actual: live[gw][base.id]?.total_points ?? 0,
      form4: form4(base, gw) * nFix,
      ppg: (el._apps > 0 ? el._pts / el._apps : 0) * nFix,
    };
  });
  return (gwCache[gw] = { ctx, players });
}

function modelScores(gw, priorMinutesWeight, stability, minutesScaling = DEFAULT_MS, useMinutesModel = true) {
  const { ctx, players } = prepareGw(gw);
  const wsum = horizonWeightSum(HORIZON);
  return players.map((p) => {
    const proj = projectPlayer(
      p.el, ctx.fixturesByTeamEvent, gw, ctx.gamesPlayedByTeam, teamsById, leagueAvg,
      HORIZON, lastSeasonTeams, lastSeasonPlayers, { priorMinutesWeight, minutesScaling, useMinutesModel }
    );
    return {
      oneWeek: proj.score,
      stable: proj.score * (1 - stability) + (proj.horizonScore / wsum) * stability,
    };
  });
}

function evaluate(gw, preds) {
  const { players } = prepareGw(gw);
  const actual = players.map((p) => p.actual);
  const pool = players.map((p, i) => ({
    element: p.el.id,
    elementType: p.el.element_type,
    webName: p.el.web_name,
    stableScore: preds[i],
    actual: p.actual,
  }));
  const { starters } = selectBestXI(pool);
  const { captain } = pickCaptains(starters);
  return {
    rho: spearman(preds, actual),
    xi: starters.reduce((s, p) => s + p.actual, 0),
    cap: captain.actual,
    capName: captain.webName,
  };
}

function runMethods(gw, prior, stability, ms) {
  const { players } = prepareGw(gw);
  const m = modelScores(gw, prior, stability, ms);
  const old = modelScores(gw, prior, stability, ms, false);
  return {
    model: evaluate(gw, m.map((x) => x.stable)),
    'model-1wk': evaluate(gw, m.map((x) => x.oneWeek)),
    'old-mins': evaluate(gw, old.map((x) => x.stable)),
    form4: evaluate(gw, players.map((p) => p.form4)),
    ppg: evaluate(gw, players.map((p) => p.ppg)),
    oracle: evaluate(gw, players.map((p) => p.actual)),
  };
}

const fmt = (v, d = 3) => (typeof v === 'number' ? v.toFixed(d) : String(v));
const METHODS = ['model', 'model-1wk', 'old-mins', 'form4', 'ppg', 'oracle'];

function report(title, gws, prior, stability, ms = DEFAULT_MS) {
  console.log(`\n=== ${title} (priorMinutesWeight=${prior}, stability=${stability}, minutesScaling=${ms}) ===`);
  console.log('GW  method      spearman  XI pts  captain');
  const totals = Object.fromEntries(METHODS.map((k) => [k, { rho: 0, xi: 0, cap: 0 }]));
  for (const gw of gws) {
    const r = runMethods(gw, prior, stability, ms);
    for (const k of METHODS) {
      const x = r[k];
      totals[k].rho += x.rho; totals[k].xi += x.xi; totals[k].cap += x.cap;
      console.log(`${String(gw).padEnd(3)} ${k.padEnd(11)} ${fmt(x.rho).padStart(8)}  ${String(x.xi).padStart(6)}  ${String(x.cap).padStart(3)} ${x.capName}`);
    }
  }
  console.log('--- mean');
  for (const k of METHODS) {
    const t = totals[k], n = gws.length;
    console.log(`    ${k.padEnd(11)} ${fmt(t.rho / n).padStart(8)}  ${fmt(t.xi / n, 1).padStart(6)}  ${fmt(t.cap / n, 1).padStart(5)}`);
  }
  return totals;
}

console.log(`Backtest ${STRICT_FDR ? '(strict: FDR neutralised to 3)' : '(using current published FDR)'}`);
console.log(`League-average strength used: ${JSON.stringify(leagueAvg)}; last-season teams: ${Object.keys(lastSeasonTeams).length}`);
const promoted = teams.filter((t) => !lastSeasonTeams[t.code]).map((t) => t.short_name);
if (promoted.length) console.warn(`WARN: no last-season rating for ${promoted.join(', ')}; teamStrength falls back to league average`);

report('Defaults, all GWs', [...TUNE_GWS, ...TEST_GWS], DEFAULT_PRIOR, DEFAULT_STABILITY);

// Tune on GW6-9 by mean Spearman of the app's ranking.
let best = null;
console.log('\n=== Tuning grid on GW6-9 (mean spearman / mean XI pts) ===');
for (const ms of [true]) {
  for (const prior of [0, 150, 300, 600, 1200, 2400]) {
    for (const stability of [0, 0.3, 0.6, 1]) {
      let rho = 0, xi = 0;
      for (const gw of TUNE_GWS) {
        const e = evaluate(gw, modelScores(gw, prior, stability, ms).map((x) => x.stable));
        rho += e.rho; xi += e.xi;
      }
      rho /= TUNE_GWS.length; xi /= TUNE_GWS.length;
      console.log(`ms=${ms ? 1 : 0} prior=${String(prior).padEnd(5)} stability=${String(stability).padEnd(4)} rho=${fmt(rho)} xi=${fmt(xi, 1)}`);
      if (!best || rho > best.rho) best = { prior, stability, ms, rho };
    }
  }
}
console.log(`best on GW6-9: minutesScaling=${best.ms} prior=${best.prior} stability=${best.stability} (rho ${fmt(best.rho)})`);

report('Held-out GW10-11, defaults', TEST_GWS, DEFAULT_PRIOR, DEFAULT_STABILITY);
report('Held-out GW10-11, tuned', TEST_GWS, best.prior, best.stability, best.ms);
