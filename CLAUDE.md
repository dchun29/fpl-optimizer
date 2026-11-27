# Matchday: FPL optimizer

Weekly Fantasy Premier League tool. Enter a Team ID and it projects points for every player, picks the best XI, captain and vice, suggests transfers, and flags chip opportunities. Deployed on Vercel at https://fpl-optimizer-lac.vercel.app/ (GitHub repo: dchun29/fpl-optimizer, auto-deploys on push to main).

**Working copy is `C:\dev\fpl` (a git clone).** The old copy in Google Drive (`G:\My Drive\Claude\FPL`) is stale: it predates SquadOverrides, form signals and defensive contributions. Never copy it over the repo.

## Stack
- Vite + React 18 frontend (`src/`), no TypeScript
- Tests: Node's built-in `node:test`, no dependencies (`tests/`)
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
- `src/components/`: PitchView, BenchStrip, TransferSuggestions, ChipAdvisor, Header, TeamIdSetup, SquadOverrides (manual transfer log in localStorage), SignalTags
- `scripts/fetch-history.mjs`, `scripts/backtest.mjs`: backtest (see below). Data goes to `data/history/` (gitignored).

## Commands
- `npm install`, `npm run dev`, `npm run build`, `npm test`
- `npm run fetch-history` then `npm run backtest` (add `-- --strict-fdr` to neutralise FDR)

## Known issues and gotchas
- Live FPL data (seen GW12, 2026/27) returns `strength_attack_*` and `strength_defence_*` as 0 for every team; only `strength_overall_*` (1-5) is populated. `teamStrength()` treats 0 as missing and falls back: this season -> last season (by team `code`) -> overall 1-5 mapped to 800+100*n -> league average, warning once per team when it reaches overall or league average. Do not remove that. Covered by `tests/teamStrength.test.js`.
- `safeNum()` still zeroes non-finite scores but now `console.warn`s with the player id. A warning there means a bad input upstream; fix the input, don't trust the 0.
- **Transfer replay is effectively a no-op.** App.jsx replays `entry/{id}/transfers` for `nextEvent.id` on top of the locked picks. FPL labels a transfer with the gameweek it takes effect, which matches that filter, but the public endpoint hides pending transfers until the deadline (confirmed GW12: transfers made, none returned). After the deadline the new gameweek's picks already include them. Use SquadOverrides for pre-deadline transfers.
- **Zero-minute players used to project ~1.4 pts** (appearance points floored at 1, clean-sheet/conceded points not scaled by minutes). Before GW10, 220 players with 0 minutes averaged 1.39 projected vs 0.02 actual. Fixed by `minutesScaling`, now on by default (appearance points scale with avg minutes/45, clean sheet and conceded with avg minutes/75). Pass `opts.minutesScaling = false` to `projectPlayer` for the old behavior.
- Sandbox/CI environments may block fantasy.premierleague.com. Test against the deployed `/api/fpl?path=bootstrap-static` from a browser instead.
- Files checked out on Windows have CRLF line endings; scripted find/replace must normalise them.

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
- Don't call the model "optimal". On this evidence a plain 4-GW form ranking is at least as good.

## Not yet done (highest value first)
1. Try blending the model with form4, and a recent-minutes rotation signal; the model has no notion of recent rotation.
2. Record availability flags each gameweek (snapshot bootstrap before each deadline) so future backtests can include injuries.
3. Remove or clearly label the transfer replay in App.jsx (no-op, see above).
4. Unit tests for the rest of `projections.js` and `optimizer.js` using a saved bootstrap-static snapshot.
5. Optional: scheduled GitHub Actions job to alert on injuries or the deadline.
