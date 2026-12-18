import { test } from 'node:test';
import assert from 'node:assert/strict';
import { poissonTail, expectedFloorDiv, buildTeamRatings } from '../src/lib/projections.js';

const close = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test('poissonTail matches closed forms', () => {
  close(poissonTail(0, 2), 1);
  close(poissonTail(1, 2), 1 - Math.exp(-2));
  close(poissonTail(2, 1), 1 - Math.exp(-1) * 2);
  assert.equal(poissonTail(3, 0), 0);
});

test('expectedFloorDiv is below the linear rate/step and approaches it for large rates', () => {
  // E[floor(G/2)] for G ~ Poisson(1.35): the old model used 1.35/2 = 0.675.
  const e = expectedFloorDiv(1.35, 2);
  assert.ok(e < 0.675 && e > 0.3, `got ${e}`);
  close(expectedFloorDiv(1.35, 2), poissonTail(2, 1.35) + poissonTail(4, 1.35) + poissonTail(6, 1.35) + poissonTail(8, 1.35), 1e-4);
  // floor(X/3) loses (X mod 3)/3 on average, ~1/3 when the rate is large.
  assert.ok(Math.abs(expectedFloorDiv(30, 3) - (30 / 3 - 1 / 3)) < 0.05);
});

test('buildTeamRatings: average team is ~1, better attack and leakier defence show up', () => {
  const teams = [1, 2, 3].map((id) => ({ id, code: id, strength_overall_home: 3, strength_overall_away: 3 }));
  const els = [
    { team: 1, element_type: 4, expected_goals: '30' }, { team: 1, element_type: 1, expected_goals_conceded: '10' },
    { team: 2, element_type: 4, expected_goals: '15' }, { team: 2, element_type: 1, expected_goals_conceded: '15' },
    { team: 3, element_type: 4, expected_goals: '15' }, { team: 3, element_type: 1, expected_goals_conceded: '35' },
  ];
  const r = buildTeamRatings(teams, els, { 1: 20, 2: 20, 3: 20 }, {}, { attack: 1100, defence: 1100 });
  assert.ok(r[1].att > r[2].att && r[2].att === r[3].att);
  assert.ok(r[3].def > r[2].def && r[2].def > r[1].def);
  close(r._leagueXgPerTeamGame, 1.0);
});

test('buildTeamRatings with no games falls back to the prior', () => {
  const teams = [{ id: 1, code: 9, strength_overall_home: 3, strength_overall_away: 3 }];
  const r = buildTeamRatings(teams, [], {}, { 9: { attack_home: 1320, attack_away: 1320, defence_home: 1100, defence_away: 1100 } }, { attack: 1100, defence: 1100 });
  close(r[1].att, 1.2);
  close(r[1].def, 1.0);
});
