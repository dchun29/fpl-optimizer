import SignalTags from './SignalTags.jsx';

const fmtCost = (tenths) => `£${(tenths / 10).toFixed(1)}m`;
const fmtPts = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`;

function MoveRow({ move, first }) {
  const { out, in: inn } = move;
  return (
    <div className="transfer-row" style={{ marginTop: first ? 0 : 12 }}>
      <div className="transfer-side out">
        <div className="label">Out</div>
        <div className="pname">{out.name}</div>
        <div className="psub">
          {out.ref.teamShort} · {fmtCost(out.sell)}
        </div>
        <SignalTags player={out.ref} />
      </div>
      <div className="transfer-arrow">→</div>
      <div className="transfer-side in">
        <div className="label">In</div>
        <div className="pname">{inn.name}</div>
        <div className="psub">
          {inn.ref.teamShort} · {fmtCost(inn.cost)}
        </div>
        <SignalTags player={inn.ref} />
      </div>
    </div>
  );
}

function WeekCard({ week, isFirst }) {
  const n = week.moves.length;
  const cautions = week.moves
    .map((m) => m.in.ref.outlierFlag && `${m.in.name}'s output is ${m.in.ref.outlierFlag.sharePct}% from one game (GW${m.in.ref.outlierFlag.round}).`)
    .filter(Boolean);
  return (
    <div className="transfer-card" style={isFirst ? undefined : { opacity: 0.8 }}>
      <div className="transfer-plan-label">
        GW{week.eventId} · {week.ftBefore} free transfer{week.ftBefore === 1 ? '' : 's'}
        {isFirst ? ' · this week' : ' · provisional'}
        {week.hitCost > 0 && <span className="hit-badge">−{week.hitCost} hit</span>}
      </div>
      {n === 0 ? (
        <div className="transfer-reason">Roll the transfer: nothing on the market beats saving it.</div>
      ) : (
        week.moves.map((m, i) => <MoveRow key={`${m.out.id}-${m.in.id}`} move={m} first={i === 0} />)
      )}
      {cautions.length > 0 && <div className="transfer-caution">{cautions.join(' ')} Worth a second look.</div>}
    </div>
  );
}

/**
 * Shows the multi-week plan from lib/transferPlanner.js. Only the first
 * week is a recommendation; later weeks show where the plan is heading and
 * will change as projections update.
 */
export default function TransferPlan({ plans, freeTransfers, freeTransferNote }) {
  if (!plans) return null;
  const { best, noHit } = plans;
  const first = best.weeks[0]?.eventId;
  const last = best.weeks[best.weeks.length - 1]?.eventId;

  return (
    <div>
      <div className="transfer-gain" style={{ marginBottom: 12 }}>
        {freeTransfers} free transfer{freeTransfers === 1 ? '' : 's'} ({freeTransferNote}). Plan for GW{first}
        {last !== first ? `–${last}` : ''}: {best.transfers} transfer{best.transfers === 1 ? '' : 's'}
        {best.hits > 0 ? `, −${best.hits} in hits` : ', no hits'}, {fmtPts(best.gain)} pts vs keeping your squad.
      </div>

      {best.transfers === 0 ? (
        <div className="no-transfers">
          No move beats rolling over the next few gameweeks. Bank the transfer; you'll have{' '}
          {best.ftEnd} by GW{last + 1}.
        </div>
      ) : (
        best.weeks.map((w, i) => <WeekCard key={w.eventId} week={w} isFirst={i === 0} />)
      )}

      {noHit && (
        <div className="transfer-reason">
          Without any hits, the best plan is {fmtPts(noHit.gain)} pts ({noHit.transfers} transfer
          {noHit.transfers === 1 ? '' : 's'}), so the hits add {(best.gain - noHit.gain).toFixed(1)} pts net.
          {noHit.weeks[0]?.moves.length
            ? ` This week it would do ${noHit.weeks[0].moves.map((m) => `${m.out.name} → ${m.in.name}`).join(', ')}.`
            : ' This week it would roll.'}
        </div>
      )}

      <div className="section-note" style={{ marginTop: 8 }}>
        Points are projected XI points (captain included) over the next 6 gameweeks, with later weeks
        discounted, after hits and a 0.5 pt margin per transfer. Re-check before each deadline: only
        this week's moves are binding.
      </div>
    </div>
  );
}
