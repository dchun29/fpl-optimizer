# Matchday: FPL optimizer

Weekly Fantasy Premier League tool. Enter a Team ID and it projects points for every player, picks the best XI, captain and vice, suggests transfers, and flags chip opportunities. Deployed on Vercel at https://fpl-optimizer-lac.vercel.app/ (GitHub repo: dchun29/fpl-optimizer, auto-deploys on push to main).

**Working copy is `C:\dev\fpl` (a git clone).** The old copy in Google Drive (`G:\My Drive\Claude\FPL`) is stale: it predates SquadOverrides, form signals and defensive contributions. Never copy it over the repo.

## Stack
- Vite + React 18 frontend (`src/`), no TypeScript
- Tests: Node's built-in `node:test`, no dependencies (`tests/`: teamStrength, minutes model, transfer planner, Poisson/team-ratings). `npm test` runs `node --test "tests/*.test.js"` (a bare `tests/` directory fails on Node 22).
- Vercel serverless functions in `api/`:
  - `api/fpl.js` proxies the public FPL API (it sends no CORS headers, so the browser can't call it directly)
  - `api/my-team.js` optional; logs in with `FPL_EMAIL` / `FPL_PASSWORD` env vars to get exact sell prices, bank and free transfers. Falls back to estimates if unset. Comments in App.jsx say this login is currently broken.
- `/api/*` only works on Vercel. Locally use `vercel dev`, not `npm run dev`.

## Layout
- `src/lib/projections.js`: expected-points model (xG/xA per 90 shrunk toward last season, clean-sheet probability, bonus, defensive contributions, availability, 6-gameweek horizon with decaying weights). `teamStrength()` holds the strength fallback chain.
- `src/lib/optimizer.js`: best XI over valid formations, captain, transfer search (singles plus paired)
- `src/lib/chipAdvisor.js`: double/blank detection and chip suggestions
- `src/lib/externalData.js`: last-season team/player priors and current-season game logs from the vaastav/Fantasy-Premier-League GitHub mirror
- `src/lib/formSignals.js`: display-only set-piece / form / outlier tags
- `src/components/`: PitchView, BenchStrip, TransferPlan, ChipAdvisor, Header, TeamIdSetup, SquadOverrides (manual transfer log in localStorage), SignalTags
- `src/lib/minutesModel.js`: two-stage expected-minutes model (P(start), P(sub)), logistic on recent starts/minutes; coefficients in `minutesCoefficients.js` (generated, don't hand-edit). `src/lib/expectedMinutes.js` feeds it the last 6 finished `event/{gw}/live` responses in the app and sets `el.xMinsNext`, which `projectPlayer` prefers over season-average minutes.
- `scripts/fetch-history.mjs`, `scripts/backtest.mjs`, `scripts/fit-minutes.mjs` (+ `scripts/lib/history.mjs`): backtest and minutes-model fitting (see below). Data goes to `data/history/` (gitignored).
- `scripts/snapshot.mjs` + `.github/workflows/snapshot.yml`: every 3 h, saves availability flags, news, prices and `ep_next` to the `snapshots` branch (`gw<N>/latest.json` = last pre-deadline state, `daily/<date>.json`). `vercel.json` disables deploys for that branch.

## Commands
- `npm install`, `npm run dev`, `npm run build`, `npm test`
- `npm run fetch-history` then `npm run backtest` (add `-- --strict-fdr` to neutralise FDR)
- `npm run fit-minutes` refits the minutes model on GW2..11 and rewrites `minutesCoefficients.js` (pass a GW number to change the range; `--no-write` to only evaluate). Refit every few gameweeks after `fetch-history`.

## Known issues and gotchas
- Live FPL data (seen GW12, 2026/27) returns `strength_attack_*` and `strength_defence_*` as 0 for every team; only `strength_overall_*` (1-5) is populated. `teamStrength()` treats 0 as missing and falls back: this season -> last season (by team `code`) -> overall 1-5 mapped to 800+100*n -> league average, warning once per team when it reaches overall or league average. Do not remove that. Covered by `tests/teamStrength.test.js`.
- `safeNum()` still zeroes non-finite scores but now `console.warn`s with the player id. A warning there means a bad input upstream; fix the input, don't trust the 0.
- **Transfer replay is effectively a no-op.** App.jsx replays `entry/{id}/transfers` for `nextEvent.id` on top of the locked picks. FPL labels a transfer with the gameweek it takes effect, which matches that filter, but the public endpoint hides pending transfers until the deadline (confirmed GW12: transfers made, none returned). After the deadline the new gameweek's picks already include them. Use SquadOverrides for pre-deadline transfers.
- **Zero-minute players used to project ~1.4 pts** (appearance points floored at 1, clean-sheet/conceded points not scaled by minutes). Before GW10, 220 players with 0 minutes averaged 1.39 projected vs 0.02 actual. Fixed by `minutesScaling`, now on by default (appearance points scale with avg minutes/45, clean sheet and conceded with avg minutes/75). Pass `opts.minutesScaling = false` to `projectPlayer` for the old behavior.
- Sandbox/CI environments may block fantasy.premierleague.com. Test against the deployed `/api/fpl?path=bootstrap-static` from a browser instead.
- Files checked out on Windows have CRLF line endings; scripted find/replace must normalise them.

## Transfer planner (`src/lib/transferPlanner.js`)
- Beam search over the next 3 GWs: each week roll, or make 1-3 moves; squads are then held for the rest of the 6-GW horizon. Moves are valued by the change in best-XI + captain points (bench counts a little), not by the players' raw totals.
- Enforces budget (bought players resell at purchase price) and 3-per-club. FT: +1/GW, cap 5, -4 per extra; 0.5 pt friction per transfer; leftover FTs valued 2.0/1.6/1.3/1.1 for the 2nd-5th.
- FT count comes from `entry/{id}/history` (`deriveFreeTransfers`; Wildcard/Free Hit weeks keep the bank, no +1, conservative), minus SquadOverrides logged for this GW. The dropdown overrides it.
- The old `suggestTransfers` was removed: it ignored the XI, rolling and the club limit. The FT dropdown also had no effect before (stale closure in `load`).
- Checked on team 9292125 for GW13: plan is to roll; the squad already holds the model's top picks. Runs in ~50 ms.

## Backtest findings (run 2026-11-27, GW6-11 of 2026/27)
Method: for each target GW, player stats are rebuilt from `event/{gw}/live` for GW1..gw-1 only; today's team `strength_*` fields are stripped (last-season priors used instead); all ~670 players ranked, no minutes filter. Compared: model (app's `stableScore`), FPL-free baselines form4 (mean points over last 4 GWs) and ppg (points per appearance), both multiplied by fixture count. Metrics: Spearman vs actual points, actual points of the predicted best XI (app's own `selectBestXI`, captain not doubled), actual points of the captain. `ep_next` can't be backtested (no history) and is not used.

Defaults, GW6-11 mean:

| method | Spearman | XI pts | captain pts |
|---|---|---|---|
| model | 0.616 | 45.8 | 5.5 |
| form4 | **0.678** | 43.7 | 3.7 |
| ppg | 0.637 | 40.0 | 1.5 |
| hindsight best | 1.000 | 128.8 | 16.2 |

- **The model loses to both baselines on Spearman in every gameweek.** Mostly the zero-minute bug above.
- Tuned on GW6-9 (grid: `minutesScaling`, `priorMinutesWeight` 0-2400, lineup stability 0-1). Best: `minutesScaling: true`; prior weight and stability barely matter (Spearman moves by <0.002 across them).
- Held-out GW10-11, tuned: model Spearman 0.683 vs form4 0.701 vs ppg 0.652. XI 46.0 vs form4 52.5. Captain 2.0 vs 4.5 (model captained Haaland every week; he scored 2 and 2). **Still behind form4 on held-out data.** Strict-FDR run gives the same picture (0.685 / 52.0 / 5.0).
- Caveats: 2 test gameweeks is a tiny sample; historical injury flags aren't available, so every player is treated as fit. That hurts the model (which relies on flags) more than form4 (which sees injuries as recent zeros). Fixture difficulty is today's published FDR, possibly revised mid-season (hence `--strict-fdr`).
- **With `minutesScaling` on by default** (re-run same day): GW6-11 mean Spearman 0.672 vs form4 0.678 vs ppg 0.637; best-XI and captain points unchanged (45.8 / 5.5), since the fix only moves fringe players. Model beats form4 on Spearman in GW7-8, loses in GW6 and 9-11. Held-out GW10-11: 0.682 vs form4 0.701. For the GW12 squad of team 9292125 it changed no lineup or captain decision.
- **Minutes model added** (same day). Walk-forward (fit on GW2..t-1, predict t, all players): P(start) Brier 0.089 vs 0.107 "started last GW" vs 0.111 season start rate; expected-minutes RMSE 23.0 vs 25.4 season average (the old input) vs 24.7 last-3 average. Better every gameweek 6-11.
- Wiring it in exposed tiny-sample per-90s (a 3-minute cameo with xG/90 12.9 became captain). Fixed by shrinking players with no last-season row toward positional per-90 priors (`POSITION_PRIOR_RATES`, measured on GW1-5 only).
- Result, defaults, GW6-11 mean:

| method | Spearman | XI pts | captain pts |
|---|---|---|---|
| model (minutes model + positional prior) | **0.681** | **48.2** | **5.5** |
| model, season-average minutes | 0.672 | 45.2 | 5.5 |
| form4 | 0.678 | 43.7 | 3.7 |
| ppg | 0.637 | 40.0 | 1.5 |

  Held-out GW10-11: Spearman 0.702 vs form4 0.701 (a tie), XI 55.0 vs 52.5, captain 2.0 vs 4.5 (Haaland blanked twice). The model now edges form on every summary metric over GW6-11 except held-out captaincy, but margins are within noise for 6 gameweeks. Before the positional prior, Spearman was higher (0.690) but captaincy broke (2.3); captain/XI quality was preferred. The tuning grid's "best" (priorMinutesWeight 0) re-breaks captaincy; keep defaults. In the app, the minutes model's season start rate only sees the 6 fetched gameweeks (training used the full season).
- Don't call the model "optimal". It is now level with or slightly ahead of a 4-GW form ranking, not clearly better.

## Model upgrade (2026-12-18, `scripts/research.mjs`)
Data: GW1-10 from the vaastav mirror converted to `data/history/` (the FPL API was unreachable from the sandbox; the mirror stops at GW10). Metric focus moved to **regulars** (60+ min in 2 of the previous 4 GWs, known pre-deadline): all-player Spearman is dominated by separating non-players from players and hides decision quality. Component check showed where points were mis-modelled:
- GK save points were missing (GKs average 0.53/game). Added: Poisson E[floor(saves/3)], saves/90 shrunk to 2.6, scaled by opponent attack.
- Goals-conceded penalty used rate/2; real expectation is E[floor(G/2)] (DEF 0.58 predicted vs 0.32 actual). Now Poisson.
- Defensive-contribution logistic was too generous (MID threshold hits 26% predicted vs 14% actual, FWD 13% vs 1%). Now P(Poisson(dc90) >= threshold) x P(start), which matches hit rates in every rate bucket.
- Appearance points gave a 70%-likely starter the full 2 pts. Now P(play) + P(60+) from the minutes model's pStart/pSub; clean-sheet and conceded points scale by P(60+). Flat -0.15 yellow-card cost per appearance.
- **Team strength now comes from this season's xG** (`buildTeamRatings`: squad xG for, keepers' xG conceded, per game, shrunk 5 games toward last season's rating, home/away x1.07/0.93). Previously fixtures were judged only by last season's FPL ratings plus FDR, i.e. no current-season results at all. CS probability = exp(-expected conceded).
- Lineup stability weight 0.3 -> 0.15.

| GW6-10 mean (regulars) | rank corr | MAE | top-20 actual pts |
|---|---|---|---|
| old model | 0.293 | 2.35 | 4.04 |
| new model | **0.333** | **2.13** | **4.57** |
| form4 | 0.208 | 2.49 | 3.54 |
| FPL `ep_next` (GW13-15, from snapshots, not the same weeks) | ~0.31 | 2.43 | 3.60 |

Per GW the new model beats the old on rank corr in 4/5 (GW6 worse: team ratings had only 5 games), on MAE 5/5, top-20 4/5. Remaining known bias: forwards under-projected ~0.5 but their projected attack points (1.34) match in-match xG (1.31), so that's finishing variance, not model error. Still only roughly level with FPL's own ep_next; don't call it optimal. The vaastav `xP` column is unusable (all zero in GW2 and 6-9).
- Caveat for the January window: `buildTeamRatings` sums a player's season xG into his current team, so a mid-season transfer moves his old club's xG with him.

## Not yet done (highest value first)
See reports/ "FPL points model and transfers" (in the Drive folder) for the research behind this order.
1. Backtest the transfer planner (replay a real squad through GW6-11 with planned transfers vs rolling). Its defaults (friction 0.5, decay 0.85, FT values) are untuned. If a beam search misses plans, swap in an exact MILP (highs-js in a Web Worker, after sertalpbilal/FPL-Optimization-Tools, Apache-2.0).
2. First-half chip planner: first-half chips expire at the GW19 deadline (13:30 GMT, 2 Jan 2027).
3. Once snapshots have accumulated, add availability flags and `ep_next` to the backtest; add fixture-congestion and rest-day features to the minutes model.
4. Odds- or team-xG-based clean-sheet probability instead of the FDR blend; defensive-contribution count model by opponent.
5. Remove or clearly label the transfer replay in App.jsx (no-op, see above).
6. Unit tests for the rest of `projections.js` and `optimizer.js` using a saved bootstrap-static snapshot.
7. Optional: scheduled GitHub Actions job to alert on injuries or the deadline.
