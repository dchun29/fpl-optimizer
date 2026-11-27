// Two-stage expected-minutes model: P(start) and P(sub appearance | no
// start), each a logistic regression on recent playing-time features, then
// expected minutes = P(start) * minutes-per-start + P(sub) * minutes-per-sub.
//
// Why: the backtest showed the projection's biggest weakness was minutes.
// It used a season-long average (minutes / team games), so a player dropped
// three weeks ago still looked like a starter, and a 4-gameweek form
// average (which implicitly tracks recent minutes) out-ranked it.
//
// Inputs are per-gameweek history rows, oldest first, for gameweeks where
// the player's team had at least one fixture (blank gameweeks are skipped,
// so they don't read as "dropped"):
//   { fixtures, minutes, starts }
// Coefficients are fitted by scripts/fit-minutes.mjs and stored in
// minutesCoefficients.js. Pure functions, no I/O, safe in browser and Node.

export const FEATURE_NAMES = [
  'bias',
  'startedLast', // start share in the most recent team gameweek
  'startRate3', // start share over the last 3 team gameweeks
  'startRate5',
  'minsShare3', // minutes / (90 * fixtures) over the last 3
  'appearedLast', // any minutes in the most recent team gameweek
  'seasonStartRate',
  'noHistory', // 1 when there is no history at all (new signing, GW1)
];

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** Feature vector from history rows (oldest first). */
export function minutesFeatures(history) {
  const h = (history || []).filter((r) => r && r.fixtures > 0);
  if (!h.length) return [1, 0, 0, 0, 0, 0, 0, 1];
  const last = (n) => h.slice(-n);
  const startShare = (rows) =>
    rows.reduce((s, r) => s + Math.min(r.starts, r.fixtures), 0) / rows.reduce((s, r) => s + r.fixtures, 0);
  const minsShare = (rows) =>
    clamp01(rows.reduce((s, r) => s + r.minutes, 0) / rows.reduce((s, r) => s + 90 * r.fixtures, 0));
  const lastRow = h[h.length - 1];
  return [
    1,
    startShare([lastRow]),
    startShare(last(3)),
    startShare(last(5)),
    minsShare(last(3)),
    lastRow.minutes > 0 ? 1 : 0,
    startShare(h),
    0,
  ];
}

const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const dot = (w, x) => w.reduce((s, wi, i) => s + wi * x[i], 0);

/**
 * Average minutes in the player's recent starts and sub appearances,
 * shrunk toward league-wide means so one early substitution doesn't define
 * a player.
 */
function minutesPerAppearance(history, coef) {
  let startMins = 0, starts = 0, subMins = 0, subs = 0;
  for (const r of (history || []).slice(-6)) {
    if (!r || r.fixtures !== 1) continue; // doubles can't be split per match
    if (r.starts > 0) {
      startMins += r.minutes;
      starts++;
    } else if (r.minutes > 0) {
      subMins += r.minutes;
      subs++;
    }
  }
  const k = 2; // pseudo-appearances at the league mean
  return {
    perStart: (startMins + k * coef.meanMinsPerStart) / (starts + k),
    perSub: (subMins + k * coef.meanMinsPerSub) / (subs + k),
  };
}

/**
 * Per-fixture prediction for the next gameweek:
 * { pStart, pSub, xMins } where pSub is the unconditional probability of a
 * sub appearance, and xMins the expected minutes in one fixture.
 */
export function predictMinutes(history, coef) {
  const x = minutesFeatures(history);
  const pStart = sigmoid(dot(coef.start, x));
  const pSub = (1 - pStart) * sigmoid(dot(coef.subGivenNoStart, x));
  const { perStart, perSub } = minutesPerAppearance(history, coef);
  return { pStart, pSub, xMins: pStart * perStart + pSub * perSub };
}

/**
 * Fits a logistic regression by batch gradient descent with a small L2
 * penalty (bias unpenalised). rows: [{ x: number[], y: 0|1 }]. No
 * dependencies, fast enough for a few thousand rows.
 */
export function fitLogistic(rows, { iters = 3000, lr = 0.5, l2 = 1e-3 } = {}) {
  const d = rows[0].x.length;
  const w = new Array(d).fill(0);
  const n = rows.length;
  for (let it = 0; it < iters; it++) {
    const g = new Array(d).fill(0);
    for (const { x, y } of rows) {
      const err = sigmoid(dot(w, x)) - y;
      for (let j = 0; j < d; j++) g[j] += err * x[j];
    }
    for (let j = 0; j < d; j++) w[j] -= lr * (g[j] / n + (j === 0 ? 0 : l2 * w[j]));
  }
  return w;
}

/**
 * Builds training rows and fits both stages from per-player histories.
 * samples: [{ history (rows before the target GW), target: { fixtures, minutes, starts } }]
 * Only single-fixture targets are used, so start/sub are unambiguous.
 */
export function fitMinutesModel(samples) {
  const startRows = [], subRows = [];
  let startMins = 0, nStart = 0, subMins = 0, nSub = 0;
  for (const { history, target } of samples) {
    if (target.fixtures !== 1) continue;
    const x = minutesFeatures(history);
    const started = target.starts > 0 ? 1 : 0;
    startRows.push({ x, y: started });
    if (!started) subRows.push({ x, y: target.minutes > 0 ? 1 : 0 });
    if (started) {
      startMins += target.minutes;
      nStart++;
    } else if (target.minutes > 0) {
      subMins += target.minutes;
      nSub++;
    }
  }
  return {
    features: FEATURE_NAMES,
    start: fitLogistic(startRows),
    subGivenNoStart: fitLogistic(subRows),
    meanMinsPerStart: nStart ? startMins / nStart : 85,
    meanMinsPerSub: nSub ? subMins / nSub : 20,
    trainedOn: { startRows: startRows.length, subRows: subRows.length },
  };
}
