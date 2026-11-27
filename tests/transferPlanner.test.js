import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weekValue, planTransfers, deriveFreeTransfers } from '../src/lib/transferPlanner.js';

// A legal 15: 2 GK, 5 DEF, 5 MID, 3 FWD, spread over clubs 1-8, £100m total.
let nextId = 1;
const mk = (pos, team, pts, cost = 65) => ({ id: nextId++, name: `p${nextId}`, pos, team, cost, sell: cost, pts });
const flat = (v, n = 6) => Array(n).fill(v);

function baseSquad() {
  nextId = 1;
  return [
    mk(1, 1, flat(4), 50), mk(1, 2, flat(1), 40),
    mk(2, 1, flat(4), 55), mk(2, 2, flat(4), 55), mk(2, 3, flat(4), 50), mk(2, 4, flat(3), 45), mk(2, 5, flat(1), 40),
    mk(3, 3, flat(5), 80), mk(3, 4, flat(5), 80), mk(3, 5, flat(4), 70), mk(3, 6, flat(4), 65), mk(3, 7, flat(2), 50),
    mk(4, 6, flat(6), 90), mk(4, 7, flat(5), 85), mk(4, 8, flat(2), 50),
  ];
}

test('weekValue = best XI + captain bonus + small bench value', () => {
  const sq = baseSquad();
  const v = weekValue(sq, 0);
  // Best XI: GK 4; DEF 4,4,4 (3-5-2? compare) ... just check bounds.
  // XI points without captain must be >= 3-4-3 total of 4+12+18+13 = 47.
  assert.ok(v >= 47 + 6, `value ${v}`); // captain is the 6-pt forward
  assert.ok(v < 47 + 6 + 2, `bench adds little: ${v}`);
});

test('no market improvement: the plan is to roll', () => {
  const sq = baseSquad();
  const plan = planTransfers({ squad: sq, market: sq, bank: 0, freeTransfers: 1, fromEvent: 13 });
  assert.equal(plan.transfers, 0);
  assert.equal(plan.hits, 0);
  assert.equal(plan.ftEnd, 4);
  assert.ok(Math.abs(plan.gain) < 1e-9);
});

test('an injured starter gets replaced with a free transfer', () => {
  const sq = baseSquad();
  sq[12].pts = flat(0); // star forward ruled out
  const star = mk(4, 9, flat(6), 90);
  const plan = planTransfers({ squad: sq, market: [...sq, star], bank: 0, freeTransfers: 1, fromEvent: 13 });
  const first = plan.weeks[0].moves;
  assert.equal(first.length, 1);
  assert.equal(first[0].out.id, sq[12].id);
  assert.equal(first[0].in.id, star.id);
  assert.equal(plan.hits, 0);
  assert.ok(plan.gain > 10);
});

test('a bench-only upgrade is not worth a free transfer', () => {
  const sq = baseSquad();
  const benchDefUpgrade = mk(2, 9, flat(2.5), 40); // better than the 1-pt DEF, still benched
  const plan = planTransfers({ squad: sq, market: [...sq, benchDefUpgrade], bank: 0, freeTransfers: 1, fromEvent: 13 });
  assert.equal(plan.transfers, 0);
});

test('a small edge does not justify a -4 hit', () => {
  const sq = baseSquad();
  sq[12].pts = flat(0);
  sq[13].pts = flat(4.5);
  const a = mk(4, 9, flat(6), 90);
  const b = mk(4, 10, flat(5), 85); // +0.5/wk over the 4.5 forward
  const plan = planTransfers({ squad: sq, market: [...sq, a, b], bank: 0, freeTransfers: 1, fromEvent: 13 });
  assert.equal(plan.hits, 0);
  assert.ok(plan.weeks[0].moves.some((m) => m.in.id === a.id));
});

test('respects budget and the 3-per-club limit', () => {
  const sq = baseSquad();
  sq[12].pts = flat(0);
  const tooDear = mk(4, 9, flat(9), 200);
  const club1 = mk(4, 1, flat(8), 90); // club 1 already has a GK and a DEF... add a third
  sq[4].team = 1; // now three from club 1
  const ok = mk(4, 11, flat(5.5), 90);
  const plan = planTransfers({ squad: sq, market: [...sq, tooDear, club1, ok], bank: 0, freeTransfers: 1, fromEvent: 13 });
  const bought = plan.weeks.flatMap((w) => w.moves.map((m) => m.in.id));
  assert.ok(!bought.includes(tooDear.id), 'over budget');
  assert.ok(!bought.includes(club1.id), 'would be a 4th club-1 player');
  assert.ok(bought.includes(ok.id));
});

test('banks transfers to make a double move later without a hit', () => {
  const sq = baseSquad();
  // Two starters who only drop off from week 2 onward.
  sq[13].pts = [5, 0, 0, 0, 0, 0];
  sq[9].pts = [4, 0, 0, 0, 0, 0];
  const fwd = mk(4, 9, flat(5), 85);
  const mid = mk(3, 10, flat(4), 70);
  const plan = planTransfers({ squad: sq, market: [...sq, fwd, mid], bank: 0, freeTransfers: 1, fromEvent: 13 });
  assert.equal(plan.hits, 0);
  assert.equal(plan.transfers, 2);
});

test('deriveFreeTransfers follows +1 per week, cap 5, and chip weeks', () => {
  const row = (event, event_transfers) => ({ event, event_transfers });
  // GW1 start; rolls GW2-3, uses 1 in GW4 -> GW5 has 3.
  const h = { current: [row(1, 0), row(2, 0), row(3, 0), row(4, 1)], chips: [] };
  assert.equal(deriveFreeTransfers(h, 5), 3);
  // Long roll caps at 5.
  const long = { current: Array.from({ length: 10 }, (_, i) => row(i + 1, 0)), chips: [] };
  assert.equal(deriveFreeTransfers(long, 11), 5);
  // A hit leaves 1 for next week.
  assert.equal(deriveFreeTransfers({ current: [row(1, 0), row(2, 3)], chips: [] }, 3), 1);
  // Wildcard week: 12 transfers don't touch the banked count.
  const wc = { current: [row(1, 0), row(2, 0), row(3, 12)], chips: [{ name: 'wildcard', event: 3 }] };
  assert.equal(deriveFreeTransfers(wc, 4), 2);
  // Joined late: free transfers start from the first gameweek played.
  assert.equal(deriveFreeTransfers({ current: [row(8, 0)], chips: [] }, 9), 1);
  assert.equal(deriveFreeTransfers({}, 9), null);
});
