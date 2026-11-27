// Glue between the FPL API and lib/minutesModel.js for the app: turns the
// last few finished gameweeks' event/{gw}/live data into per-player
// history rows and attaches el.xMinsNext (expected minutes per fixture),
// which projectPlayer then prefers over the season-average minutes.

import { predictMinutes } from './minutesModel.js';
import { MINUTES_COEFFICIENTS } from './minutesCoefficients.js';

// Features look back at most 5 team gameweeks (plus a season start rate,
// which here covers this window). Six covers one blank gameweek.
export const MINUTES_LOOKBACK = 6;

/** fixtureCount[teamId][gw]. */
function teamFixtureCounts(fixtures) {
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

/**
 * Ids of the most recent finished gameweeks to fetch. An in-progress
 * gameweek is skipped: players whose team hasn't kicked off yet would read
 * as "didn't start".
 */
export function recentFinishedEventIds(events, n = MINUTES_LOOKBACK) {
  return events
    .filter((e) => e.finished)
    .map((e) => e.id)
    .sort((a, b) => a - b)
    .slice(-n);
}

/**
 * Mutates each element in `elements`, setting xMinsNext, pStart and pSub.
 * liveByEvent: { [gw]: event/{gw}/live response }. Returns how many
 * elements got a prediction (0 means the caller should warn).
 */
export function attachExpectedMinutes(elements, fixtures, liveByEvent) {
  const gws = Object.keys(liveByEvent).map(Number).sort((a, b) => a - b);
  if (!gws.length) return 0;
  const fxCount = teamFixtureCounts(fixtures);
  const statsByGw = {};
  for (const gw of gws) {
    statsByGw[gw] = Object.fromEntries((liveByEvent[gw]?.elements || []).map((e) => [e.id, e.stats]));
  }
  let n = 0;
  for (const el of elements) {
    const history = [];
    for (const gw of gws) {
      const fx = fxCount[el.team]?.[gw] ?? 0;
      if (!fx) continue;
      const s = statsByGw[gw][el.id];
      history.push({ fixtures: fx, minutes: s?.minutes ?? 0, starts: s?.starts ?? 0 });
    }
    const p = predictMinutes(history, MINUTES_COEFFICIENTS);
    if (!Number.isFinite(p.xMins)) {
      console.warn(`expectedMinutes: non-finite prediction for element ${el.id} ${el.web_name}; using season average`);
      continue;
    }
    el.xMinsNext = p.xMins;
    el.pStart = p.pStart;
    el.pSub = p.pSub;
    n++;
  }
  return n;
}
