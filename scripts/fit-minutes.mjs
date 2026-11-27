#!/usr/bin/env node
// Fits and evaluates the expected-minutes model (src/lib/minutesModel.js).
//
// 1. Walk-forward evaluation: for each target GW 6..last, fit on targets
//    2..GW-1 only, predict GW, compare with baselines.
//      start:   Brier score and log loss of P(start) vs "started last team GW"
//               (smoothed) and season start rate.
//      minutes: RMSE of expected minutes vs season minutes per team game (what
//               projections.js used before) and last-3 average.
//    Every player in bootstrap is included, single-fixture targets only.
// 2. Final fit on all targets 2..last, written to src/lib/minutesCoefficients.js.
//
// Usage: node scripts/fit-minutes.mjs [lastGw=11] [--no-write]

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { fitMinutesModel, predictMinutes, FEATURE_NAMES } from '../src/lib/minutesModel.js';
import { load, loadLive, teamFixtureCounts, historyRows } from './lib/history.mjs';

const lastGw = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 11);
const WRITE = !process.argv.includes('--no-write');

const bootstrap = load('bootstrap.json');
const fixtures = load('fixtures.json');
const live = loadLive(lastGw);
const fxCount = teamFixtureCounts(fixtures);

function samplesFor(gw) {
  const out = [];
  for (const el of bootstrap.elements) {
    const fx = fxCount[el.team]?.[gw] ?? 0;
    if (!fx) continue;
    const s = live[gw]?.[el.id];
    out.push({
      el,
      history: historyRows(el.id, el.team, live, fxCount, gw),
      target: { fixtures: fx, minutes: s?.minutes ?? 0, starts: s?.starts ?? 0 },
    });
  }
  return out;
}

const brier = (p, y) => (p - y) ** 2;
const logloss = (p, y) => {
  const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return -(y * Math.log(q) + (1 - y) * Math.log(1 - q));
};

console.log('Walk-forward evaluation (fit on GW2..t-1, predict t; single-fixture targets)');
console.log('GW  n    Brier:model  lastGW  season | logloss:model  lastGW | RMSE mins:model seasonAvg  last3');
const tot = { n: 0, bm: 0, bl: 0, bs: 0, lm: 0, ll: 0, mm: 0, ms: 0, m3: 0 };
for (let t = 6; t <= lastGw; t++) {
  const train = [];
  for (let g = 2; g < t; g++) train.push(...samplesFor(g));
  const coef = fitMinutesModel(train);
  const acc = { n: 0, bm: 0, bl: 0, bs: 0, lm: 0, ll: 0, mm: 0, ms: 0, m3: 0 };
  for (const { history, target } of samplesFor(t)) {
    if (target.fixtures !== 1) continue;
    const y = target.starts > 0 ? 1 : 0;
    const p = predictMinutes(history, coef);
    const last = history[history.length - 1];
    // Smoothed so the baseline isn't punished for certainty it never claimed.
    const pLast = last ? 0.05 + 0.9 * Math.min(1, last.starts / last.fixtures) : 0.1;
    const games = history.reduce((s, r) => s + r.fixtures, 0);
    const pSeason = games ? history.reduce((s, r) => s + Math.min(r.starts, r.fixtures), 0) / games : 0.1;
    const seasonAvg = games ? history.reduce((s, r) => s + r.minutes, 0) / games : 0;
    const l3 = history.slice(-3);
    const l3g = l3.reduce((s, r) => s + r.fixtures, 0);
    const last3 = l3g ? l3.reduce((s, r) => s + r.minutes, 0) / l3g : 0;
    acc.n++;
    acc.bm += brier(p.pStart, y); acc.bl += brier(pLast, y); acc.bs += brier(pSeason, y);
    acc.lm += logloss(p.pStart, y); acc.ll += logloss(pLast, y);
    acc.mm += (p.xMins - target.minutes) ** 2;
    acc.ms += (seasonAvg - target.minutes) ** 2;
    acc.m3 += (last3 - target.minutes) ** 2;
  }
  for (const k in acc) tot[k] += acc[k];
  const f = (v) => (v / acc.n).toFixed(4);
  const m = (v) => Math.sqrt(v / acc.n).toFixed(2);
  console.log(`${String(t).padEnd(3)} ${String(acc.n).padEnd(4)} ${f(acc.bm).padStart(11)}  ${f(acc.bl)}  ${f(acc.bs)} | ${f(acc.lm).padStart(13)}  ${f(acc.ll)} | ${m(acc.mm).padStart(14)}  ${m(acc.ms).padStart(9)}  ${m(acc.m3).padStart(5)}`);
}
{
  const f = (v) => (v / tot.n).toFixed(4);
  const m = (v) => Math.sqrt(v / tot.n).toFixed(2);
  console.log(`all ${String(tot.n).padEnd(4)} ${f(tot.bm).padStart(11)}  ${f(tot.bl)}  ${f(tot.bs)} | ${f(tot.lm).padStart(13)}  ${f(tot.ll)} | ${m(tot.mm).padStart(14)}  ${m(tot.ms).padStart(9)}  ${m(tot.m3).padStart(5)}`);
}

const all = [];
for (let g = 2; g <= lastGw; g++) all.push(...samplesFor(g));
const coef = fitMinutesModel(all);
const round = (v) => Math.round(v * 10000) / 10000;
console.log('\nFinal fit on GW2..' + lastGw, JSON.stringify(coef.trainedOn));
console.log('feature           P(start)   P(sub|no start)');
FEATURE_NAMES.forEach((n, i) => console.log(`${n.padEnd(16)} ${round(coef.start[i]).toFixed(4).padStart(9)}  ${round(coef.subGivenNoStart[i]).toFixed(4).padStart(9)}`));
console.log(`mean minutes per start ${coef.meanMinsPerStart.toFixed(1)}, per sub ${coef.meanMinsPerSub.toFixed(1)}`);

if (WRITE) {
  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', 'minutesCoefficients.js');
  const body = {
    fittedOn: `2026/27 GW2-${lastGw} targets`,
    features: FEATURE_NAMES,
    start: coef.start.map(round),
    subGivenNoStart: coef.subGivenNoStart.map(round),
    meanMinsPerStart: Math.round(coef.meanMinsPerStart * 10) / 10,
    meanMinsPerSub: Math.round(coef.meanMinsPerSub * 10) / 10,
  };
  writeFileSync(
    out,
    `// Generated by scripts/fit-minutes.mjs. Do not edit by hand; re-run the script.\nexport const MINUTES_COEFFICIENTS = ${JSON.stringify(body, null, 2)};\n`
  );
  console.log(`wrote ${out}`);
}
