// Shared loaders for the backtest scripts: reads data/history/ (written by
// scripts/fetch-history.mjs) and builds per-player gameweek histories in
// the shape src/lib/minutesModel.js expects.

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'history');

export function load(f) {
  const p = path.join(DIR, f);
  if (!existsSync(p)) throw new Error(`${p} missing: run node scripts/fetch-history.mjs first`);
  return JSON.parse(readFileSync(p, 'utf8'));
}

/** live[gw][elementId] = stats, for every live-<gw>.json on disk up to maxGw. */
export function loadLive(maxGw) {
  const live = {};
  for (let gw = 1; gw <= maxGw; gw++) {
    if (!existsSync(path.join(DIR, `live-${gw}.json`))) continue;
    live[gw] = Object.fromEntries(load(`live-${gw}.json`).elements.map((e) => [e.id, e.stats]));
  }
  return live;
}

/** fixtureCount[teamId][gw] = number of fixtures that team has in that gameweek. */
export function teamFixtureCounts(fixtures) {
  const out = {};
  for (const f of fixtures) {
    if (f.event == null) continue;
    for (const t of [f.team_h, f.team_a]) {
      out[t] = out[t] || {};
      out[t][f.event] = (out[t][f.event] || 0) + 1;
    }
  }
  return out;
}

/** History rows (oldest first) for gameweeks fromGw..toGw-1 in which the team played. */
export function historyRows(elementId, teamId, live, fixtureCount, toGw, fromGw = 1) {
  const rows = [];
  for (let g = fromGw; g < toGw; g++) {
    const fx = fixtureCount[teamId]?.[g] ?? 0;
    if (!fx || !live[g]) continue;
    const s = live[g][elementId];
    rows.push({ gw: g, fixtures: fx, minutes: s?.minutes ?? 0, starts: s?.starts ?? 0 });
  }
  return rows;
}
