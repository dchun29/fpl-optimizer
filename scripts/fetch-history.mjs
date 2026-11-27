#!/usr/bin/env node
// Downloads everything the backtest needs into data/history/:
//   bootstrap.json        current bootstrap-static (player ids, positions, teams, codes)
//   fixtures.json         full season fixture list
//   live-<gw>.json        event/<gw>/live for each finished gameweek (per-player stats + points)
//   last-season-teams.json / last-season-players.json
//                         last season's team ratings and player per-90 rates, fetched with the
//                         app's own lib/externalData.js so the backtest sees the same prior.
//
// Usage: node scripts/fetch-history.mjs [lastGw=11]
// Hits fantasy.premierleague.com directly. Re-running overwrites the files.

import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  deriveSeasons,
  fetchLastSeasonTeamStrength,
  fetchLastSeasonPlayerRates,
} from '../src/lib/externalData.js';

const BASE = 'https://fantasy.premierleague.com/api';
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'history');
const lastGw = Number(process.argv[2] ?? 11);

async function get(p) {
  const res = await fetch(`${BASE}/${p}`, { headers: { 'User-Agent': 'Mozilla/5.0 (fpl-backtest)' } });
  if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`);
  return res.json();
}

async function save(name, data) {
  await writeFile(path.join(OUT, name), JSON.stringify(data));
  console.log(`saved ${name}`);
}

await mkdir(OUT, { recursive: true });

const bootstrap = await get('bootstrap-static/');
await save('bootstrap.json', bootstrap);
await save('fixtures.json', await get('fixtures/'));

for (let gw = 1; gw <= lastGw; gw++) {
  const ev = bootstrap.events.find((e) => e.id === gw);
  if (!ev?.finished) {
    console.warn(`WARN: GW${gw} is not finished; skipping`);
    continue;
  }
  await save(`live-${gw}.json`, await get(`event/${gw}/live/`));
}

const seasons = deriveSeasons(bootstrap);
const teams = await fetchLastSeasonTeamStrength(seasons.previous);
const players = await fetchLastSeasonPlayerRates(seasons.previous);
if (!Object.keys(teams).length) console.warn(`WARN: no last-season team ratings for ${seasons.previous}`);
if (!Object.keys(players).length) console.warn(`WARN: no last-season player rates for ${seasons.previous}`);
await save('last-season-teams.json', teams);
await save('last-season-players.json', players);
console.log(`done: seasons ${JSON.stringify(seasons)}, ${Object.keys(teams).length} teams, ${Object.keys(players).length} players`);
