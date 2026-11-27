import { useEffect, useState, useCallback, useMemo } from 'react';
import Header from './components/Header.jsx';
import TeamIdSetup from './components/TeamIdSetup.jsx';
import PitchView from './components/PitchView.jsx';
import BenchStrip from './components/BenchStrip.jsx';
import TransferPlan from './components/TransferPlan.jsx';
import ChipAdvisor from './components/ChipAdvisor.jsx';
import SquadOverrides from './components/SquadOverrides.jsx';
import { getBootstrap, getFixtures, getEntry, getEntryHistory, getEntryPicks, getEntryTransfers, getEventLive, getMyTeam } from './lib/api.js';
import { attachExpectedMinutes, recentFinishedEventIds } from './lib/expectedMinutes.js';
import {
  buildProjectionContext,
  buildScoredSquad,
  selectBestXI,
  pickCaptains,
  findCaptaincyCeiling,
  buildMarket,
  toPlannerSquad,
} from './lib/optimizer.js';
import { planTransfers, deriveFreeTransfers } from './lib/transferPlanner.js';
import { scanFixtureAnomalies, buildChipAdvice } from './lib/chipAdvisor.js';
import {
  deriveSeasons,
  fetchLastSeasonTeamStrength,
  fetchLastSeasonPlayerRates,
  fetchCurrentSeasonGameLogs,
} from './lib/externalData.js';

const STORAGE_KEY = 'fpl_team_id';
const HORIZON = 6;

// --- Manual squad-override + bank storage (see SquadOverrides.jsx) ---
// FPL's public API only exposes a squad once its gameweek has locked, so any
// transfer made since then is invisible to it. Rather than depend on FPL's
// (now broken — see api/my-team.js) authenticated login to see live squad
// state, you log transfers here yourself; they're kept in this browser's
// localStorage, applied on top of the last-known locked squad, and dropped
// automatically once the real picks endpoint catches up (see the
// `forEvent` filtering below).
const overridesKey = (id) => `fpl_overrides_${id}`;
const bankOverrideKey = (id) => `fpl_bank_override_${id}`;

function loadOverrides(id) {
  try {
    const raw = JSON.parse(localStorage.getItem(overridesKey(id)) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveOverrides(id, list) {
  localStorage.setItem(overridesKey(id), JSON.stringify(list));
}

function loadBankOverride(id) {
  const raw = localStorage.getItem(bankOverrideKey(id));
  if (raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function saveBankOverride(id, tenthsOrNull) {
  if (tenthsOrNull == null) {
    localStorage.removeItem(bankOverrideKey(id));
  } else {
    localStorage.setItem(bankOverrideKey(id), String(tenthsOrNull));
  }
}

export default function App() {
  const [teamId, setTeamId] = useState(() => localStorage.getItem(STORAGE_KEY) || '');
  const [status, setStatus] = useState('idle'); // idle | loading | ready | error
  const [error, setError] = useState('');
  const [data, setData] = useState(null);
  // null = use the count derived from your transfer history.
  const [manualFreeTransfers, setManualFreeTransfers] = useState(null);

  const load = useCallback(async (id) => {
    setStatus('loading');
    setError('');
    try {
      const [bootstrap, fixtures, entry] = await Promise.all([
        getBootstrap(),
        getFixtures(),
        getEntry(id),
      ]);

      const events = bootstrap.events;
      const currentEvent = events.find((e) => e.is_current) || [...events].reverse().find((e) => e.finished);
      const nextEvent = events.find((e) => e.is_next) || currentEvent;

      if (!currentEvent) {
        throw new Error('No completed gameweek found yet this season — check back once GW1 kicks off.');
      }

      // Last season's team ratings and player xG/xA rates (from a public
      // community mirror of FPL's own historical data) supplement this
      // season's own numbers early on, when FPL hasn't populated granular
      // team strength yet and every player's own sample is still tiny — see
      // lib/externalData.js. Best-effort: resolves to {} on any failure, so
      // a slow/unreachable GitHub never blocks loading the team.
      // Current-season per-gameweek game logs (lib/externalData.js) add a
      // "next layer" of context on top of the projection itself: set-piece
      // duty, recent-form trend, and a flag for a season average that's
      // secretly one big outlier game — see lib/formSignals.js. Same
      // best-effort contract as the other two fetches.
      const seasons = deriveSeasons(bootstrap);
      // The last few finished gameweeks' live data feeds the expected-minutes
      // model (lib/expectedMinutes.js). Best-effort: on failure projections
      // fall back to season-average minutes, with a console warning.
      const liveEventIds = recentFinishedEventIds(events);
      const [picksResp, lastSeasonTeamStrengthByCode, lastSeasonPlayerRatesByCode, gameLogsByElement, liveByEvent, history] =
        await Promise.all([
          getEntryPicks(id, currentEvent.id),
          fetchLastSeasonTeamStrength(seasons.previous),
          fetchLastSeasonPlayerRates(seasons.previous),
          fetchCurrentSeasonGameLogs(seasons.current),
          Promise.all(
            liveEventIds.map((gw) =>
              getEventLive(gw)
                .then((d) => [gw, d])
                .catch((e) => {
                  console.warn(`event/${gw}/live unavailable for the minutes model:`, e);
                  return null;
                })
            )
          ).then((pairs) => Object.fromEntries(pairs.filter(Boolean))),
          getEntryHistory(id).catch((e) => {
            console.warn('entry history unavailable; free transfers default to 1:', e);
            return null;
          }),
        ]);
      const withMinutes = attachExpectedMinutes(bootstrap.elements, fixtures, liveByEvent);
      if (!withMinutes) console.warn('Minutes model unavailable; projections use season-average minutes');
      const elementsById = Object.fromEntries(bootstrap.elements.map((e) => [e.id, e]));

      const ctx = buildProjectionContext(
        bootstrap,
        fixtures,
        nextEvent.id,
        HORIZON,
        lastSeasonTeamStrengthByCode,
        lastSeasonPlayerRatesByCode,
        gameLogsByElement
      );

      // Try to get exact sell prices / bank / free-transfer count from the
      // authenticated my-team endpoint. Falls back cleanly if credentials
      // aren't configured or login fails — the app still works either way.
      const myTeam = await getMyTeam(id);
      const isLive = myTeam.ok;

      const sellPriceById = isLive
        ? Object.fromEntries(myTeam.data.picks.map((p) => [p.element, p.selling_price]))
        : {};

      // Manual transfers logged for a gameweek that hasn't locked in yet
      // (i.e. still ahead of currentEvent) are applied on top of the
      // last-known picks here. One that's now behind currentEvent should
      // already be reflected in picksResp for real, so it's dropped — this
      // also self-prunes the stored list without you having to clear it by
      // hand each week.
      const allOverrides = loadOverrides(id);
      const activeOverrides = allOverrides.filter((o) => o.forEvent > currentEvent.id);
      if (activeOverrides.length !== allOverrides.length) saveOverrides(id, activeOverrides);

      // The public picks endpoint only returns the last LOCKED gameweek's
      // squad, so transfers already made for the upcoming gameweek are
      // missing from it. With a live login, my-team already reflects them.
      // Without one, replay this week's transfers from the public transfers
      // endpoint on top of the locked squad. Manual overrides are applied
      // after this; one that duplicates a replayed transfer is a no-op,
      // because its outId is no longer in the squad.
      const effectivePicks = (isLive ? myTeam.data.picks : picksResp.picks).map((p) => ({ ...p }));
      let replayedTransfers = [];
      let replayBankDelta = 0;
      if (!isLive) {
        try {
          const all = await getEntryTransfers(id);
          replayedTransfers = all
            .filter((t) => t.event === nextEvent.id)
            .sort((a, b) => new Date(a.time) - new Date(b.time));
        } catch (e) {
          console.warn('Transfer replay unavailable; using last locked squad:', e);
        }
        for (const t of replayedTransfers) {
          const pick = effectivePicks.find((p) => p.element === t.element_out);
          if (!pick) {
            console.warn('Transfer replay: element_out not in squad', t);
            continue;
          }
          pick.element = t.element_in;
          pick.is_captain = false;
          pick.is_vice_captain = false;
          // element_out_cost is the actual sell price, element_in_cost the
          // purchase price (tenths of £m).
          replayBankDelta += t.element_out_cost - t.element_in_cost;
          sellPriceById[t.element_in] = t.element_in_cost;
        }
      }

      for (const o of activeOverrides) {
        const idx = effectivePicks.findIndex((p) => p.element === o.outId);
        if (idx !== -1) {
          effectivePicks[idx] = { ...effectivePicks[idx], element: o.inId, is_captain: false, is_vice_captain: false };
        }
      }

      const manualBank = loadBankOverride(id);
      const estimatedBank = isLive
        ? myTeam.data.transfers.bank
        : (picksResp.entry_history?.bank ?? 0) + replayBankDelta;
      const bank = manualBank != null ? manualBank : estimatedBank;

      // Free transfers for the planner. The live login knows exactly. Otherwise
      // rebuild the count from the public history, minus any transfers you've
      // logged as already made for this gameweek (the public API hides those).
      const liveFreeTransfers = isLive ? myTeam.data.transfers.limit : null;
      const historyFreeTransfers = deriveFreeTransfers(history, nextEvent.id);
      const pendingCount = activeOverrides.filter((o) => o.forEvent === nextEvent.id).length;
      const derivedFreeTransfers =
        typeof liveFreeTransfers === 'number'
          ? liveFreeTransfers
          : historyFreeTransfers != null
            ? Math.max(0, historyFreeTransfers - pendingCount)
            : null;

      const squad = buildScoredSquad(effectivePicks, elementsById, ctx, sellPriceById);
      const { starters, bench, formation } = selectBestXI(squad);
      const { captain, viceCaptain } = pickCaptains(starters);
      const captaincyCeiling = findCaptaincyCeiling(squad);
      const market = buildMarket(bootstrap.elements, ctx);

      const anomalies = scanFixtureAnomalies(ctx.fixturesByTeamEvent, nextEvent.id, HORIZON, ctx.teamsById);
      const chipAdvice = buildChipAdvice(squad, anomalies, captaincyCeiling, HORIZON);

      setData({
        teamName: entry.name,
        gwLabel: `Gameweek ${nextEvent.id}`,
        nextEventId: nextEvent.id,
        deadlineIso: nextEvent.deadline_time,
        starters,
        bench,
        fullSquad: squad,
        formation,
        captain,
        viceCaptain,
        market,
        derivedFreeTransfers,
        freeTransferSource: typeof liveFreeTransfers === 'number' ? 'account' : historyFreeTransfers != null ? 'history' : null,
        pendingCount,
        chipAdvice,
        bank,
        bankIsManual: manualBank != null,
        isLive,
        overrides: activeOverrides,
        replayedTransferCount: replayedTransfers.length,
        allElements: bootstrap.elements,
        teamsById: ctx.teamsById,
      });
      setStatus('ready');
    } catch (err) {
      setError(err.message || 'Something went wrong loading your team.');
      setStatus('error');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (teamId) load(teamId);
  }, [teamId, load]);

  const freeTransfers = manualFreeTransfers ?? data?.derivedFreeTransfers ?? 1;

  // Re-plans when the free-transfer count changes, without refetching.
  const plans = useMemo(() => {
    if (!data) return null;
    const args = {
      squad: toPlannerSquad(data.fullSquad),
      market: data.market,
      bank: data.bank,
      freeTransfers,
      fromEvent: data.nextEventId,
    };
    const t0 = performance.now();
    const best = planTransfers(args);
    // The best plan that never takes a hit, shown when the main plan does.
    const noHit = best.hits > 0 ? planTransfers({ ...args, options: { hitCost: Infinity } }) : null;
    console.info(`transfer planner: ${Math.round(performance.now() - t0)} ms`);
    return { best, noHit };
  }, [data, freeTransfers]);

  const handleSubmitTeamId = (id) => {
    localStorage.setItem(STORAGE_KEY, id);
    setTeamId(id);
  };

  const handleReset = () => {
    localStorage.removeItem(STORAGE_KEY);
    setTeamId('');
    setData(null);
    setStatus('idle');
  };

  const handleAddOverride = (outId, inId) => {
    if (!data) return;
    const outName = data.fullSquad.find((p) => p.element === outId)?.webName ?? `#${outId}`;
    const inName = data.allElements.find((e) => e.id === inId)?.web_name ?? `#${inId}`;
    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      forEvent: data.nextEventId,
      outId,
      outName,
      inId,
      inName,
    };
    saveOverrides(teamId, [...data.overrides, record]);
    load(teamId);
  };

  const handleRemoveOverride = (id) => {
    if (!data) return;
    saveOverrides(teamId, data.overrides.filter((o) => o.id !== id));
    load(teamId);
  };

  const handleBankChange = (tenthsOrNull) => {
    saveBankOverride(teamId, tenthsOrNull);
    load(teamId);
  };

  if (!teamId) {
    return <TeamIdSetup onSubmit={handleSubmitTeamId} error={status === 'error' ? error : ''} />;
  }

  if (status === 'loading' || !data) {
    return (
      <div className="state-wrap">
        <div className="spinner" />
        Pulling your squad, fixtures, and underlying stats…
      </div>
    );
  }

  if (status === 'error') {
    return (
      <>
        <Header teamName="" gwLabel="Matchday" onReset={handleReset} />
        <div className="error-box">{error}</div>
      </>
    );
  }

  return (
    <>
      <Header
        teamName={data.teamName}
        gwLabel={data.gwLabel}
        deadlineIso={data.deadlineIso}
        onReset={handleReset}
      />

      <SquadOverrides
        squad={data.fullSquad}
        allElements={data.allElements}
        teamsById={data.teamsById}
        overrides={data.overrides}
        bankTenths={data.bank}
        bankIsManual={data.bankIsManual}
        nextEventLabel={data.gwLabel}
        onAdd={handleAddOverride}
        onRemove={handleRemoveOverride}
        onBankChange={handleBankChange}
      />

      <div className="section">
        <div className="section-head">
          <h2 className="section-title">Starting XI</h2>
          <span className="section-note">{data.formation}</span>
        </div>
      </div>
      <PitchView starters={data.starters} captain={data.captain} viceCaptain={data.viceCaptain} />
      <div className="formation-label">
        Captain <b style={{ color: 'var(--amber)' }}>{data.captain.webName}</b> · Vice{' '}
        {data.viceCaptain.webName}
      </div>

      <div className="section">
        <div className="section-head">
          <h2 className="section-title">Bench</h2>
        </div>
      </div>
      <BenchStrip bench={data.bench} />

      <div className="controls-row">
        <div className="ft-input">
          Free transfers
          <select
            value={manualFreeTransfers ?? 'auto'}
            onChange={(e) => setManualFreeTransfers(e.target.value === 'auto' ? null : Number(e.target.value))}
          >
            <option value="auto">
              Auto ({data.derivedFreeTransfers ?? '?'})
            </option>
            {[0, 1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </div>
        <span className="section-note">
          Bank £{(data.bank / 10).toFixed(1)}m{data.bankIsManual ? ' (manual)' : ''}
        </span>
        <span className="section-note" style={{ color: data.isLive ? 'var(--turf-bright)' : 'var(--chalk-dim)' }}>
          {data.isLive ? '● Live prices from your account' : '○ Estimated prices'}
        </span>
        {data.replayedTransferCount > 0 && (
          <span className="section-note" style={{ color: 'var(--amber)' }}>
            Includes {data.replayedTransferCount} transfer{data.replayedTransferCount > 1 ? 's' : ''} made for{' '}
            {data.gwLabel}
          </span>
        )}
      </div>

      <div className="section">
        <div className="section-head">
          <h2 className="section-title">Transfer Suggestions</h2>
          <span className="section-note">next {HORIZON} GWs</span>
        </div>
        <TransferPlan
          plans={plans}
          freeTransfers={freeTransfers}
          freeTransferNote={
            manualFreeTransfers != null
              ? 'set by you'
              : data.freeTransferSource === 'account'
                ? 'from your account'
                : data.freeTransferSource === 'history'
                  ? `from your transfer history${data.pendingCount ? `, minus ${data.pendingCount} already made` : ''}`
                  : 'history unavailable; assuming 1'
          }
        />
      </div>

      <div className="section">
        <div className="section-head">
          <h2 className="section-title">Chip Strategy</h2>
        </div>
        <ChipAdvisor advice={data.chipAdvice} />
      </div>

      <div className="footer-note">
        Projections are built from scratch off underlying stats — xG/xA per 90, defensive-
        contribution points, bonus-point history, and clean-sheet probability derived from each
        team's attack/defence ratings — rather than FPL's own point estimate, then projected
        across the next {HORIZON}{' '}
        gameweeks to weigh fixture swings, doubles, and blanks. Early in a season, when this
        year's own team ratings and player samples are still thin, projections also draw on
        FPL's official fixture difficulty ratings and last season's team and player data as a
        prior — both fade out automatically as this season's own numbers fill in. Set-piece
        duty, recent-form trend, and single-game-outlier flags are shown alongside players as
        extra context — they don't change any score or ranking, just what you see next to it.{' '}
        Player prices always reflect today's market (that part of FPL's API needs no login);
        what your account login would normally add — exact sell prices, bank, and same-week
        transfer visibility — isn't available right now (see the "Squad adjustments" box above
        to log transfers by hand instead).{' '}
        This is a planning aid built on public data, not a guarantee — always sanity-check
        flagged players and confirmed lineups before the deadline.
      </div>
    </>
  );
}
