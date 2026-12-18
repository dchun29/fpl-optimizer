// A from-scratch expected-points model. Instead of leaning on FPL's own
// ep_next figure, this builds points up from underlying attacking output
// (xG/xA per 90), clean-sheet probability derived from team attack/defence
// ratings, bonus-point history, and each player's actual playing-time
// pattern — then projects that across a multi-gameweek horizon so fixture
// swings, doubles, and blanks all feed into the numbers.

const GOAL_PTS = { 1: 10, 2: 6, 3: 5, 4: 4 };
const CS_PTS = { 1: 4, 2: 4, 3: 1, 4: 0 };
const ASSIST_PTS = 3;

// Points for clearing FPL's per-match "defensive contribution" threshold —
// 2 pts to a defender with 10+ combined clearances/blocks/interceptions/
// tackles in that match, or a midfielder/forward with 12+ (the same four
// plus recoveries). FPL's own defensive_contribution_per_90 field already
// applies the right combination of actions for each position, so this only
// needs the position threshold — goalkeepers don't take part in the rule.
const DC_THRESHOLD = { 2: 10, 3: 12, 4: 12 };
const DC_PTS = 2;

// How much each gameweek in the horizon counts toward horizonScore — this
// week fully, then decaying (next-week fixtures/form matter far more than
// week 6's). Shared by projectPlayer and horizonWeightSum so the two never
// drift apart.
const HORIZON_DECAY_WEIGHTS = [1, 0.6, 0.42, 0.3, 0.22, 0.16, 0.12, 0.09];

/**
 * Sum of the decay weights actually used for a given horizon. Dividing
 * horizonScore by this turns it back into a weighted-average points-per-
 * gameweek figure, on the same scale as the single-week `score` — needed
 * to blend the two into one lineup/captain ranking.
 */
export function horizonWeightSum(horizon) {
  let sum = 0;
  for (let i = 0; i < horizon; i++) sum += HORIZON_DECAY_WEIGHTS[i] ?? 0;
  return sum || 1;
}

/**
 * Converts FPL's own official Fixture Difficulty Rating (1 = easiest, 5 =
 * hardest, from the perspective of the team with this fixture) into a
 * multiplier on that team's expected attacking output. FDR bakes in FPL's
 * own analyst judgment of opponent strength, home/away, and current form —
 * and critically, it stays populated even in gameweeks where the granular
 * strength_* fields haven't been computed yet (see buildLeagueAverages),
 * so it's blended in below as an independent signal rather than relying
 * solely on strength ratios that can currently be a flat fallback for
 * every fixture early in a season.
 */
export function fdrToAttackFactor(difficulty) {
  const table = { 1: 1.25, 2: 1.1, 3: 1.0, 4: 0.85, 5: 0.7 };
  return table[difficulty] ?? 1.0;
}

/** Same idea as fdrToAttackFactor, for clean-sheet/conceding difficulty. */
export function fdrToDefenseFactor(difficulty) {
  const table = { 1: 0.75, 2: 0.88, 3: 1.0, 4: 1.15, 5: 1.35 };
  return table[difficulty] ?? 1.0;
}

/** League-average attack/defence strength, used to normalize fixture difficulty. */
export function buildLeagueAverages(teams) {
  const FALLBACK_STRENGTH = 1100; // reasonable mid-table default if a team is missing a field
  // Early in a season (or whenever FPL hasn't computed difficulty yet) these
  // fields come back as 0 rather than omitted/null. Treat non-positive the
  // same as missing so we don't average in a bunch of zeros.
  const safe = (v) => (Number.isFinite(v) && v > 0 ? v : FALLBACK_STRENGTH);
  const n = teams.length || 1;
  const avg = (fn) => teams.reduce((s, t) => s + fn(t), 0) / n;
  const attack = avg((t) => (safe(t.strength_attack_home) + safe(t.strength_attack_away)) / 2);
  const defence = avg((t) => (safe(t.strength_defence_home) + safe(t.strength_defence_away)) / 2);
  return {
    attack: Number.isFinite(attack) ? attack : FALLBACK_STRENGTH,
    defence: Number.isFinite(defence) ? defence : FALLBACK_STRENGTH,
  };
}

/**
 * Maps teamId -> eventId -> [{ oppId, isHome, difficulty }], built from
 * upcoming (unfinished) fixtures only. A team missing from an eventId key
 * has a blank; a team with 2+ entries for one eventId has a double.
 */
export function buildFixturesByTeamEvent(fixtures) {
  const map = {};
  for (const f of fixtures) {
    if (f.finished || f.event == null) continue;
    for (const side of ['team_h', 'team_a']) {
      const teamId = f[side];
      const isHome = side === 'team_h';
      const oppId = isHome ? f.team_a : f.team_h;
      const difficulty = isHome ? f.team_h_difficulty : f.team_a_difficulty;
      map[teamId] = map[teamId] || {};
      map[teamId][f.event] = map[teamId][f.event] || [];
      map[teamId][f.event].push({ oppId, isHome, difficulty });
    }
  }
  return map;
}

/** Number of gameweeks played so far this season, for per-game averages. */
export function countFinishedEvents(events) {
  return events.filter((e) => e.finished).length;
}

/**
 * Per-team count of fixtures already played on the pitch (finished, or
 * provisionally finished pending bonus-point confirmation) — not just
 * fixtures FPL has fully confirmed. A single gameweek's ten fixtures are
 * often spread across three or four days, so at any given moment some
 * teams have already played their fixture for the current gameweek while
 * others haven't. Averaging a player's season-to-date minutes/bonus by a
 * single league-wide "games played" number silently doubles the rate for
 * anyone whose team already played, since their season-to-date total
 * already includes that game.
 */
export function buildGamesPlayedByTeam(fixtures) {
  const map = {};
  for (const f of fixtures) {
    if (f.event == null) continue;
    if (!f.finished && !f.finished_provisional) continue;
    map[f.team_h] = (map[f.team_h] || 0) + 1;
    map[f.team_a] = (map[f.team_a] || 0) + 1;
  }
  return map;
}

function computeAvailability(el) {
  if (el.status === 'a') {
    return el.chance_of_playing_next_round == null ? 1 : el.chance_of_playing_next_round / 100;
  }
  if (el.chance_of_playing_next_round != null) return el.chance_of_playing_next_round / 100;
  if (el.status === 'd') return 0.5;
  return 0;
}

function statusLabel(el) {
  if (el.status === 'a') return null;
  const map = { d: 'Doubtful', i: 'Injured', s: 'Suspended', u: 'Unavailable', n: 'Not in squad' };
  const base = map[el.status] || 'Flagged';
  return el.chance_of_playing_next_round != null
    ? `${base} (${el.chance_of_playing_next_round}% chance)`
    : base;
}

function num(v, fallback = 0) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Effective team strength for one side ('attack' | 'defence') and venue
 * ('home' | 'away'). Live FPL data (seen GW12, 2026/27) returns
 * strength_attack_* / strength_defence_* as 0 for every team while
 * strength_overall_* (1-5) is populated, so a non-positive value is treated
 * as missing, never as a real rating. Fallback order:
 *   1. this season's granular rating
 *   2. last season's rating for the same team (by stable cross-season `code`)
 *   3. this season's overall 1-5 rating, mapped onto the ~900-1300 scale
 *      (covers promoted teams, which have no last-season row)
 *   4. `fallback` (the league average)
 */
export function teamStrength(team, kind, venue, lastSeason, fallback = 1100) {
  const pos = (v) => (Number.isFinite(v) && v > 0 ? v : null);
  const direct = pos(team?.[`strength_${kind}_${venue}`]);
  if (direct != null) return direct;
  const last = pos(lastSeason?.[`${kind}_${venue}`]);
  if (last != null) return last;
  const overall = pos(team?.[`strength_overall_${venue}`]);
  if (overall != null) {
    warnStrengthFallback(team, kind, venue, 'overall rating');
    return overall <= 5 ? 800 + overall * 100 : overall;
  }
  warnStrengthFallback(team, kind, venue, 'league average');
  return fallback;
}

// One warning per team/side/venue/level, so a bad feed is visible in the
// console without flooding it (projectFixture runs thousands of times).
const warnedStrength = new Set();
function warnStrengthFallback(team, kind, venue, level) {
  const key = `${team?.id}:${kind}:${venue}:${level}`;
  if (warnedStrength.has(key)) return;
  warnedStrength.add(key);
  console.warn(
    `teamStrength: ${team?.short_name ?? team?.id ?? 'unknown team'} ${kind}_${venue} missing this season and last; using ${level}`
  );
}

// ---------------------------------------------------------------------------
// Poisson helpers. Clean sheets, the goals-conceded penalty (-1 per 2),
// goalkeeper saves (+1 per 3) and defensive contributions (2 pts at a
// threshold) are all step functions of a count, so their expectation is not
// the linear rate/2 or rate/3 the old model used. Backtest GW6-10: linear
// conceded/2 overstated the DEF penalty 0.58 vs 0.32 actual, and the DC
// logistic put MID threshold hits at 26% vs 14% actual; Poisson tails match
// the observed hit rate in every rate bucket.
// ---------------------------------------------------------------------------
function poissonPmf(k, lambda) {
  let p = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) p *= lambda / i;
  return p;
}

/** P(X >= k) for X ~ Poisson(lambda). */
export function poissonTail(k, lambda) {
  if (lambda <= 0) return k <= 0 ? 1 : 0;
  let cdf = 0;
  for (let i = 0; i < k; i++) cdf += poissonPmf(i, lambda);
  return Math.max(0, 1 - cdf);
}

/** E[floor(X / step)] for X ~ Poisson(lambda) = sum over j>=1 of P(X >= j*step). */
export function expectedFloorDiv(lambda, step) {
  let e = 0;
  for (let j = 1; j <= 15; j++) {
    const t = poissonTail(j * step, lambda);
    e += t;
    if (t < 1e-6) break;
  }
  return e;
}

// Home teams generate ~7% more xG than average, away teams ~7% less
// (2026/27 GW1-10: 1.58 home vs 1.36 away per match).
const VENUE_FACTOR = { home: 1.07, away: 0.93 };
// Games of last-season prior that a team's current-season xG rate is
// shrunk toward; by ~10 games this season's own numbers dominate.
const TEAM_PRIOR_GAMES = 5;
// GK saves per 90 prior (league average for regular keepers).
const GK_SAVES_PRIOR = 2.6;
// P(60+ minutes | started), measured on 2026/27 GW1-10.
const P60_GIVEN_START = 0.936;

/**
 * Per-team attack and defence multipliers from this season's expected
 * goals, relative to the league average (1.0 = average):
 *   att: team xG per game / league xG per team-game  (higher = scores more)
 *   def: team xG conceded per game / league average  (higher = concedes more)
 * xG for is the sum of the squad's expected_goals; xG against is the sum of
 * its goalkeepers' expected_goals_conceded (keepers are on the pitch for
 * essentially every minute). Shrunk toward last season's FPL ratings (or the
 * overall 1-5 rating for promoted teams) by TEAM_PRIOR_GAMES games, so a
 * handful of matches can't swing a team's rating wildly.
 *
 * This replaces last season's static ratings plus FPL's FDR as the fixture
 * signal: FPL's strength_attack/defence fields are 0 all season (see
 * teamStrength), so before this the model never saw a single current-season
 * result when judging a fixture.
 */
export function buildTeamRatings(teams, elements, gamesPlayedByTeam, lastSeasonTeamStrengthByCode = {}, leagueAvg) {
  const xgf = {}, xga = {};
  for (const el of elements) {
    xgf[el.team] = (xgf[el.team] || 0) + num(el.expected_goals);
    if (el.element_type === 1) xga[el.team] = (xga[el.team] || 0) + num(el.expected_goals_conceded);
  }
  let totF = 0, totA = 0, totG = 0;
  for (const t of teams) {
    totF += xgf[t.id] || 0;
    totA += xga[t.id] || 0;
    totG += gamesPlayedByTeam[t.id] || 0;
  }
  const avgF = totG > 0 ? totF / totG : 1.45;
  const avgA = totG > 0 ? totA / totG : 1.45;
  const out = { _leagueXgPerTeamGame: avgF };
  for (const t of teams) {
    const games = gamesPlayedByTeam[t.id] || 0;
    const last = lastSeasonTeamStrengthByCode[t.code];
    const avgStr = (o, kind) => (teamStrength(t, kind, 'home', o, leagueAvg?.[kind]) + teamStrength(t, kind, 'away', o, leagueAvg?.[kind])) / 2;
    const priorAtt = clamp(avgStr(last, 'attack') / (leagueAvg?.attack || 1100), 0.6, 1.6);
    const priorDef = clamp((leagueAvg?.defence || 1100) / avgStr(last, 'defence'), 0.6, 1.6);
    const curAtt = games > 0 ? (xgf[t.id] || 0) / games / avgF : priorAtt;
    const curDef = games > 0 ? (xga[t.id] || 0) / games / avgA : priorDef;
    const w = games / (games + TEAM_PRIOR_GAMES);
    out[t.id] = {
      att: clamp(curAtt * w + priorAtt * (1 - w), 0.4, 2.2),
      def: clamp(curDef * w + priorDef * (1 - w), 0.4, 2.2),
    };
  }
  return out;
}

/** Projects one player's points for a single fixture. */
function projectFixture(el, fixture, teamsById, leagueAvg, avgMinsPerGame, lastSeasonTeamStrengthByCode = {}, opts = {}) {
  const pos = el.element_type;
  const oppTeam = teamsById[fixture.oppId];
  const ownTeam = teamsById[el.team];
  if (!oppTeam || !ownTeam) return { pts: 0, csProb: 0 };

  const ownVenue = fixture.isHome ? 'home' : 'away';
  const oppVenue = fixture.isHome ? 'away' : 'home';
  const oppLast = lastSeasonTeamStrengthByCode[oppTeam.code];
  const ownLast = lastSeasonTeamStrengthByCode[ownTeam.code];

  const oppDefence = teamStrength(oppTeam, 'defence', oppVenue, oppLast, leagueAvg.defence);
  const oppAttack = teamStrength(oppTeam, 'attack', oppVenue, oppLast, leagueAvg.attack);
  const ownDefence = teamStrength(ownTeam, 'defence', ownVenue, ownLast, leagueAvg.defence);

  const strengthAttackAdj = clamp(leagueAvg.defence / (oppDefence || leagueAvg.defence), 0.7, 1.4);
  const strengthCsDifficulty = clamp(
    (oppAttack / leagueAvg.attack) * (leagueAvg.defence / (ownDefence || leagueAvg.defence)),
    0.5,
    2.2
  );

  // Blend in FPL's own FDR alongside the strength-ratio estimate above —
  // see fdrToAttackFactor/fdrToDefenseFactor for why this matters early in
  // a season when strength_* is still flat for every team.
  let attackAdj = clamp((strengthAttackAdj + fdrToAttackFactor(fixture.difficulty)) / 2, 0.6, 1.5);
  const csDifficulty = clamp((strengthCsDifficulty + fdrToDefenseFactor(fixture.difficulty)) / 2, 0.5, 2.4);
  let csProb = clamp(0.3 / csDifficulty, 0.03, 0.65);
  let expConceded = clamp(1.35 * csDifficulty, 0.3, 3.2);
  // Opponent attacking threat relative to average, for GK saves.
  let oppAttackMult = clamp(csDifficulty, 0.5, 2);

  // Current-season xG ratings (buildTeamRatings) replace the static
  // last-season strength + FDR blend when the caller supplies them.
  const tr = opts.teamRatings;
  if (tr && tr[ownTeam.id] && tr[oppTeam.id]) {
    const own = tr[ownTeam.id], opp = tr[oppTeam.id];
    const ownV = VENUE_FACTOR[ownVenue], oppV = VENUE_FACTOR[oppVenue];
    attackAdj = clamp(opp.def * ownV, 0.5, 1.8);
    oppAttackMult = clamp(opp.att * oppV, 0.4, 2.2);
    expConceded = clamp((tr._leagueXgPerTeamGame || 1.45) * opp.att * own.def * oppV, 0.2, 4);
    csProb = Math.exp(-expConceded);
  }
  const poissonDefence = opts.poissonDefence !== false;

  const minsFactor = clamp(avgMinsPerGame / 90, 0, 1.05);
  const xG90 = num(el.expected_goals_per_90);
  const xA90 = num(el.expected_assists_per_90);

  const xGExp = xG90 * minsFactor * attackAdj;
  const xAExp = xA90 * minsFactor * attackAdj;
  const attackPts = xGExp * GOAL_PTS[pos] + xAExp * ASSIST_PTS;

  const startFactor = clamp(avgMinsPerGame / 75, 0, 1);
  // Scale appearance and clean-sheet/conceded points by how much the player
  // actually plays. Without this, a player with 0 minutes all season still
  // projected ~1.4 pts (1 appearance point plus an unscaled clean sheet);
  // the backtest (scripts/backtest.mjs) showed that badly hurt rankings.
  // Pass opts.minutesScaling = false to get the old behavior.
  const ms = opts.minutesScaling !== false;
  const appearFactor = ms ? clamp(avgMinsPerGame / 45, 0, 1) : 1;
  const csFactor = ms ? startFactor : 1;

  // Appearance points: 1 for playing, +1 for 60+. With the minutes model's
  // P(start)/P(sub) (el.pStart/el.pSub), use those probabilities directly;
  // the old step function gave a 70%-likely starter the full 2 points.
  // Clean-sheet and conceded points also need 60+ minutes, so they scale by
  // P(60+) instead of avg minutes / 75.
  const hasP = opts.appearanceFromProbabilities !== false && Number.isFinite(el.pStart) && Number.isFinite(el.pSub);
  const pPlay = hasP ? el.pStart + (1 - el.pStart) * el.pSub : null;
  const p60 = hasP ? el.pStart * P60_GIVEN_START : null;
  const csScale = hasP ? p60 : csFactor;

  const csComponent = csProb * CS_PTS[pos] * csScale;
  const concededPenalty =
    pos === 1 || pos === 2
      ? -(poissonDefence ? expectedFloorDiv(expConceded, 2) : expConceded / 2) * csScale
      : 0;

  const appearancePts = hasP ? pPlay + p60 : (startFactor >= 0.8 ? 2 : 1 + startFactor) * appearFactor;

  // Goalkeeper saves: 1 pt per 3 saves. Rate scales with the opponent's
  // attack. Previously missing entirely (GKs averaged 0.53 save pts/game).
  let savePts = 0;
  if (pos === 1 && opts.gkSaves !== false) {
    const saves90 = num(el.saves_per_90, GK_SAVES_PRIOR);
    const lambda = saves90 * oppAttackMult * clamp(avgMinsPerGame / 90, 0, 1);
    savePts = expectedFloorDiv(lambda, 3);
  }

  const blendFactor = clamp(pos >= 3 ? attackAdj : csProb / 0.3, 0.5, 1.5);
  const bonusPerGame = num(el.bonusPerGame);
  const bonusComponent = bonusPerGame * blendFactor;

  // Real defensive-contribution points are all-or-nothing per match (2 pts
  // if that game's action count clears the threshold, 0 if not), but only a
  // season-long average rate is available here — so the chance of clearing
  // the threshold in any one match is modeled as a logistic curve centered
  // on the threshold itself: a player averaging exactly the threshold is
  // roughly a coin flip each game, comfortably above it a near-lock, and
  // well below it a long shot rather than a flat zero (some games run
  // hotter than a player's average). Scaled by minsFactor since a
  // part-game appearance rarely racks up a full match's worth of actions.
  const dcThreshold = DC_THRESHOLD[pos];
  const dc90 = num(el.defensive_contribution_per_90);
  // Poisson version (default): the match count is ~Poisson with mean dc90
  // scaled by expected minutes. Fits observed hit rates by rate bucket.
  let defContribComponent;
  if (opts.poissonDC !== false) {
    // Conditional on starting (a sub rarely reaches the threshold), so scale
    // the probability by P(start) rather than shrinking the per-match rate.
    const pStartish = hasP ? el.pStart : clamp(avgMinsPerGame / 80, 0, 1);
    defContribComponent = dcThreshold ? DC_PTS * poissonTail(dcThreshold, dc90) * pStartish : 0;
  } else {
    const dcProb = dcThreshold ? 1 / (1 + Math.exp(-(dc90 - dcThreshold) / (dcThreshold * 0.35))) : 0;
    defContribComponent = DC_PTS * dcProb * minsFactor;
  }

  // Yellow cards (-1) average 0.15 per 60+ minute appearance for outfield
  // players (2026/27 GW1-10); a flat cost keeps the level honest.
  const cardPenalty = opts.cardPenalty !== false && pos !== 1 ? -0.15 * (hasP ? pPlay : appearFactor) : 0;

  const pts = Math.max(
    0,
    appearancePts + attackPts + csComponent + concededPenalty + bonusComponent + defContribComponent + savePts + cardPenalty
  );
  return { pts, csProb, attackPts, csComponent, concededPenalty, bonusComponent, appearancePts, defContribComponent, savePts };
}

// Breakdown keys projectFixture returns; the backtest reads them via opts.components.
const COMPONENT_KEYS = ['appearancePts', 'attackPts', 'csComponent', 'concededPenalty', 'bonusComponent', 'defContribComponent', 'savePts'];

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

// How much weight last season's per-90 rate carries relative to this
// season's own sample, expressed in minutes: at 0 minutes played this
// season the projection leans entirely on the prior; by a couple of this
// many minutes in, this season's own (increasingly reliable) sample
// dominates. Keeps 1-2 gameweeks of noise from wildly over/understating a
// player's real level before there's enough of a track record to trust.
const PRIOR_MINUTES_WEIGHT = 300;

// Minutes-weighted per-90 averages by position (1 GK, 2 DEF, 3 MID, 4 FWD),
// measured on 2026/27 GW1-5 so the GW6-11 backtest never sees its own weeks.
// Used as the shrinkage prior for players with no last-season data.
const POSITION_PRIOR_RATES = {
  1: { xG90: 0, xA90: 0.003, dc90: 0 },
  2: { xG90: 0.066, xA90: 0.06, dc90: 7.63 },
  3: { xG90: 0.168, xA90: 0.13, dc90: 8.14 },
  4: { xG90: 0.453, xA90: 0.062, dc90: 4.27 },
};

/** Blends a current-season per-90 rate toward a prior, weighted down as current-season minutes accumulate. */
function shrink(currentRate, currentMinutes, priorRate, priorWeight = PRIOR_MINUTES_WEIGHT) {
  if (priorRate == null) return currentRate;
  const w = priorWeight / (priorWeight + Math.max(0, currentMinutes));
  return currentRate * (1 - w) + priorRate * w;
}

/**
 * Full projection for one player: score for the immediate next event
 * (summed across both fixtures if it's a double, zero if it's a blank),
 * plus a decay-weighted score across the horizon for transfer/chip
 * decisions, plus a breakdown for the top-contributing factor.
 */
export function projectPlayer(
  el,
  fixturesByTeamEvent,
  fromEvent,
  gamesPlayedByTeam,
  teamsById,
  leagueAvg,
  horizon = 6,
  lastSeasonTeamStrengthByCode = {},
  lastSeasonPlayerRatesByCode = {},
  // Optional tuning overrides, used by scripts/backtest.mjs. The app never
  // passes this, so defaults are the production behavior.
  opts = {}
) {
  const availability = computeAvailability(el);
  const minutesTotal = num(el.minutes);
  const bonusTotal = num(el.bonus);
  // Use this player's own team's games-played count, not a single league-wide
  // number — mid-gameweek, some teams have already played their fixture and
  // some haven't (see buildGamesPlayedByTeam).
  const gamesPlayed = gamesPlayedByTeam[el.team] || 0;
  // Expected minutes per fixture. Prefer the recent-form minutes model
  // (lib/minutesModel.js, attached by the caller as el.xMinsNext) over the
  // season-long average: a player dropped three weeks ago is not a 75-minute
  // starter. Backtest: 23.0 vs 25.4 minutes RMSE (scripts/fit-minutes.mjs).
  const seasonAvgMins = gamesPlayed > 0 ? minutesTotal / gamesPlayed : (availability || 0) * 75;
  const avgMinsPerGame =
    opts.useMinutesModel !== false && Number.isFinite(el.xMinsNext) ? el.xMinsNext : seasonAvgMins;

  // Shrink this season's own (possibly tiny-sample) xG/xA/defensive-
  // contribution per-90 toward last season's rate for the same player (by
  // stable cross-season `code`), so early-season projections aren't
  // whipsawed by one big or blank game.
  // Players with no last-season row (new to the league) shrink toward a
  // positional average instead, so a 3-minute cameo with one big chance
  // (xG/90 of 12.9) doesn't project as the best player in the game.
  const priorRates =
    lastSeasonPlayerRatesByCode[el.code] ?? (opts.positionPrior !== false ? POSITION_PRIOR_RATES[el.element_type] : undefined);
  const priorWeight = opts.priorMinutesWeight ?? PRIOR_MINUTES_WEIGHT;
  const shrunkXG90 = shrink(num(el.expected_goals_per_90), minutesTotal, priorRates?.xG90, priorWeight);
  const shrunkXA90 = shrink(num(el.expected_assists_per_90), minutesTotal, priorRates?.xA90, priorWeight);
  const shrunkDC90 = shrink(num(el.defensive_contribution_per_90), minutesTotal, priorRates?.dc90, priorWeight);

  const savesTotal = num(el.saves, NaN);
  const saves90 = Number.isFinite(savesTotal) && minutesTotal > 0 ? (savesTotal / minutesTotal) * 90 : num(el.saves_per_90, GK_SAVES_PRIOR);
  el = {
    ...el,
    saves_per_90: el.element_type === 1 ? shrink(saves90, minutesTotal, GK_SAVES_PRIOR, priorWeight * 2) : 0,
    bonusPerGame: gamesPlayed > 0 ? bonusTotal / gamesPlayed : 0,
    expected_goals_per_90: shrunkXG90,
    expected_assists_per_90: shrunkXA90,
    defensive_contribution_per_90: shrunkDC90,
  };

  const teamFixtures = fixturesByTeamEvent[el.team] || {};
  const weights = HORIZON_DECAY_WEIGHTS;

  let nextEventPts = 0;
  let horizonScore = 0;
  let bestSingleFixturePts = 0;
  let nextFixtures = [];
  const perEvent = [];

  for (let i = 0; i < horizon; i++) {
    const eventId = fromEvent + i;
    const fixturesThisEvent = teamFixtures[eventId] || [];
    let eventPts = 0;
    fixturesThisEvent.forEach((fx, idx) => {
      const proj = projectFixture(el, fx, teamsById, leagueAvg, avgMinsPerGame, lastSeasonTeamStrengthByCode, opts);
      const discount = idx === 0 ? 1 : 0.85; // slight rotation-risk discount on 2nd+ fixture in a double
      eventPts += proj.pts * discount;
      if (i === 0 && opts.components) {
        for (const k of COMPONENT_KEYS) opts.components[k] = (opts.components[k] ?? 0) + (proj[k] ?? 0) * discount * availability;
      }
      bestSingleFixturePts = Math.max(bestSingleFixturePts, proj.pts);
    });
    perEvent.push({ eventId, pts: eventPts * availability, fixtureCount: fixturesThisEvent.length });
    if (i === 0) {
      nextEventPts = eventPts * availability;
      nextFixtures = fixturesThisEvent;
    }
    horizonScore += eventPts * availability * (weights[i] ?? 0);
  }

  return {
    score: safeNum(Math.round(nextEventPts * 100) / 100, el, 'score'),
    horizonScore: safeNum(Math.round(horizonScore * 100) / 100, el, 'horizonScore'),
    isDoubleNext: nextFixtures.length >= 2,
    isBlankNext: nextFixtures.length === 0,
    availability,
    hasFlag: el.status !== 'a',
    statusLabel: statusLabel(el),
    perEvent: perEvent.map((e) => ({ ...e, pts: safeNum(e.pts, el, `perEvent[${e.eventId}]`) })),
  };
}

/**
 * Final safety net: never let a NaN/Infinity escape into the UI. A
 * non-finite value means an upstream input is bad (this is how the
 * zero-strength bug stayed hidden), so warn loudly instead of silently
 * turning it into a plausible-looking 0.
 */
function safeNum(v, el, field) {
  if (Number.isFinite(v)) return v;
  console.warn(`safeNum: non-finite ${field} (${v}) for element ${el?.id} ${el?.web_name ?? ''}; using 0`);
  return 0;
}
