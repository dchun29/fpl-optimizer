import { test } from 'node:test';
import assert from 'node:assert/strict';
import { minutesFeatures, predictMinutes, fitMinutesModel } from '../src/lib/minutesModel.js';
import { MINUTES_COEFFICIENTS } from '../src/lib/minutesCoefficients.js';
import { attachExpectedMinutes, recentFinishedEventIds } from '../src/lib/expectedMinutes.js';

const starter = Array.from({ length: 6 }, () => ({ fixtures: 1, minutes: 90, starts: 1 }));
const benched = [
  ...Array.from({ length: 3 }, () => ({ fixtures: 1, minutes: 90, starts: 1 })),
  ...Array.from({ length: 3 }, () => ({ fixtures: 1, minutes: 0, starts: 0 })),
];
const unused = Array.from({ length: 6 }, () => ({ fixtures: 1, minutes: 0, starts: 0 }));

test('regular starter projects most of a match; dropped and unused players project little', () => {
  const s = predictMinutes(starter, MINUTES_COEFFICIENTS);
  const b = predictMinutes(benched, MINUTES_COEFFICIENTS);
  const u = predictMinutes(unused, MINUTES_COEFFICIENTS);
  assert.ok(s.pStart > 0.8 && s.xMins > 65, JSON.stringify(s));
  assert.ok(b.pStart < s.pStart && b.xMins < s.xMins, 'recent drop lowers P(start)');
  assert.ok(u.pStart < 0.1 && u.xMins < 10, JSON.stringify(u));
});

test('probabilities are valid and pSub never exceeds 1 - pStart', () => {
  for (const h of [starter, benched, unused, [], undefined]) {
    const p = predictMinutes(h, MINUTES_COEFFICIENTS);
    assert.ok(p.pStart >= 0 && p.pStart <= 1 && p.pSub >= 0 && p.pStart + p.pSub <= 1 + 1e-9);
    assert.ok(Number.isFinite(p.xMins) && p.xMins >= 0 && p.xMins <= 95);
  }
});

test('blank gameweeks are ignored, not read as dropped', () => {
  const withBlank = [...starter.slice(0, 5), { fixtures: 0, minutes: 0, starts: 0 }];
  assert.deepEqual(minutesFeatures(withBlank), minutesFeatures(starter.slice(0, 5)));
});

test('fitMinutesModel learns that recent starters start', () => {
  const samples = [];
  for (let i = 0; i < 200; i++) {
    samples.push({ history: starter, target: { fixtures: 1, minutes: 90, starts: 1 } });
    samples.push({ history: unused, target: { fixtures: 1, minutes: 0, starts: 0 } });
  }
  const coef = fitMinutesModel(samples);
  assert.ok(predictMinutes(starter, coef).pStart > 0.9);
  assert.ok(predictMinutes(unused, coef).pStart < 0.1);
});

test('attachExpectedMinutes uses finished gameweeks and team fixture counts', () => {
  const events = [1, 2, 3].map((id) => ({ id, finished: id < 3 }));
  assert.deepEqual(recentFinishedEventIds(events), [1, 2]);
  const fixtures = [
    { event: 1, team_h: 1, team_a: 2 },
    { event: 2, team_h: 1, team_a: 2 },
  ];
  const live = {
    1: { elements: [{ id: 10, stats: { minutes: 90, starts: 1 } }] },
    2: { elements: [{ id: 10, stats: { minutes: 90, starts: 1 } }] },
  };
  const els = [{ id: 10, team: 1 }, { id: 11, team: 2 }];
  assert.equal(attachExpectedMinutes(els, fixtures, live), 2);
  assert.ok(els[0].xMinsNext > els[1].xMinsNext);
  assert.equal(attachExpectedMinutes(els, fixtures, {}), 0);
});
