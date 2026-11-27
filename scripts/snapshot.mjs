#!/usr/bin/env node
// Saves a trimmed bootstrap-static snapshot (availability flags, news,
// prices, ownership, FPL's ep_next) so future backtests can use what was
// known before each deadline. These fields are overwritten by FPL every
// week, so they can't be recovered later.
//
// Writes into <outDir>:
//   gw<next>/latest.json   overwritten by each run before the deadline, so the
//                          last pre-deadline run is what remains (git history
//                          keeps the rest)
//   daily/<YYYY-MM-DD>.json one per UTC day
//
// Usage: node scripts/snapshot.mjs <outDir>
// Run by .github/workflows/snapshot.yml every 3 hours. Tries the FPL API
// directly, then the deployed proxy (CI networks sometimes block FPL).

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: node scripts/snapshot.mjs <outDir>');
  process.exit(2);
}

const SOURCES = [
  (p) => `https://fantasy.premierleague.com/api/${p}/`,
  (p) => `https://fpl-optimizer-lac.vercel.app/api/fpl?path=${encodeURIComponent(p)}`,
];

async function get(p) {
  let lastErr;
  for (const url of SOURCES.map((s) => s(p))) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (fpl-snapshot)' } });
      if (res.ok) return await res.json();
      lastErr = new Error(`${url}: HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    console.warn(`WARN: ${lastErr.message}; trying next source`);
  }
  throw lastErr;
}

const ELEMENT_FIELDS = [
  'id', 'code', 'web_name', 'team', 'element_type', 'status',
  'chance_of_playing_next_round', 'chance_of_playing_this_round', 'news', 'news_added',
  'now_cost', 'selected_by_percent', 'ep_next', 'ep_this', 'form', 'minutes', 'starts',
  'total_points', 'transfers_in_event', 'transfers_out_event',
  'penalties_order', 'corners_and_indirect_freekicks_order', 'direct_freekicks_order',
];
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));

const b = await get('bootstrap-static');
const next = b.events.find((e) => e.is_next);
const now = new Date();
const snapshot = {
  fetchedAt: now.toISOString(),
  nextEvent: next?.id ?? null,
  deadline: next?.deadline_time ?? null,
  hoursToDeadline: next ? Math.round(((new Date(next.deadline_time) - now) / 36e5) * 10) / 10 : null,
  events: b.events.map((e) => pick(e, ['id', 'deadline_time', 'finished', 'is_current', 'is_next'])),
  teams: b.teams.map((t) => pick(t, Object.keys(t).filter((k) => k === 'id' || k === 'code' || k === 'short_name' || k.startsWith('strength')))),
  elements: b.elements.map((e) => pick(e, ELEMENT_FIELDS)),
};

const missing = ELEMENT_FIELDS.filter((k) => !(k in (b.elements[0] || {})));
if (missing.length) console.warn(`WARN: bootstrap elements lack fields: ${missing.join(', ')}`);

const json = JSON.stringify(snapshot);
const files = [`daily/${now.toISOString().slice(0, 10)}.json`];
// FPL keeps is_next on the old gameweek for a while after its deadline, so
// only update the pre-deadline file while the deadline is still ahead.
if (next && snapshot.hoursToDeadline > 0) files.push(`gw${next.id}/latest.json`);
for (const f of files) {
  const p = path.join(outDir, f);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, json);
}
console.log(`snapshot: GW${snapshot.nextEvent}, ${snapshot.hoursToDeadline}h to deadline, ${snapshot.elements.length} players, ${(json.length / 1024).toFixed(0)} KB -> ${files.join(', ')}`);
