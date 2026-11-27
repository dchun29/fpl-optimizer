import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { teamStrength } from '../src/lib/projections.js';

// Silence (and count) the fallback warnings teamStrength logs.
const quiet = () => mock.method(console, 'warn', () => {});

test('uses this season\'s granular rating when present', () => {
  const team = { id: 1, strength_attack_home: 1250, strength_overall_home: 4 };
  assert.equal(teamStrength(team, 'attack', 'home', { attack_home: 1100 }, 1000), 1250);
});

test('treats 0 as missing and falls back to last season', () => {
  const team = { id: 2, strength_defence_away: 0, strength_overall_away: 3 };
  assert.equal(teamStrength(team, 'defence', 'away', { defence_away: 1180 }, 1000), 1180);
});

test('a 0 last-season rating is also missing: falls to overall 1-5 mapped to ~900-1300', () => {
  const warn = quiet();
  const team = { id: 3, short_name: 'AAA', strength_attack_home: 0, strength_overall_home: 4 };
  assert.equal(teamStrength(team, 'attack', 'home', { attack_home: 0 }, 1000), 1200);
  assert.equal(teamStrength({ id: 4, strength_overall_away: 1 }, 'attack', 'away', undefined, 1000), 900);
  assert.equal(teamStrength({ id: 5, strength_overall_away: 5 }, 'attack', 'away', undefined, 1000), 1300);
  assert.ok(warn.mock.callCount() >= 1, 'falling back to overall should warn');
  warn.mock.restore();
});

test('overall already on the ~1000+ scale is used as-is', () => {
  const warn = quiet();
  assert.equal(teamStrength({ id: 6, strength_overall_home: 1210 }, 'defence', 'home', undefined, 1000), 1210);
  warn.mock.restore();
});

test('everything missing returns the fallback and warns once per team/side/venue', () => {
  const warn = quiet();
  const team = { id: 7, short_name: 'ZZZ', strength_attack_home: 0, strength_overall_home: 0 };
  assert.equal(teamStrength(team, 'attack', 'home', null, 1111), 1111);
  assert.equal(teamStrength(team, 'attack', 'home', null, 1111), 1111);
  assert.equal(warn.mock.callCount(), 1);
  warn.mock.restore();
});

test('never returns NaN, 0 or a negative for bad inputs', () => {
  const warn = quiet();
  for (const v of [NaN, -5, 0, null, undefined, Infinity, '1200']) {
    const r = teamStrength({ id: 8, strength_attack_away: v, strength_overall_away: v }, 'attack', 'away', { attack_away: v }, 1100);
    assert.ok(Number.isFinite(r) && r > 0, `input ${String(v)} gave ${r}`);
  }
  assert.equal(teamStrength(undefined, 'attack', 'home', undefined, 1100), 1100);
  warn.mock.restore();
});
