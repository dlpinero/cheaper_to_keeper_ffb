import { CollapsibleSection } from '../CollapsibleSection';

/** Static reference text — not season-dependent, so it's always shown regardless of whether
 *  keeper selection is currently open for any season. Kept in sync with the actual engine
 *  behavior in src/engine/ (escalation.ts, rounds1to3Exemption.ts, injuryExemption.ts,
 *  rosterContinuity.ts, validateSelection.ts), not just the original Yahoo commissioner notes. */
export function KeeperRules() {
  return (
    <CollapsibleSection title="Keeper rules" defaultCollapsed>
      <ul>
        <li>
          To be eligible to keep a player, you must have held them continuously on your roster
          from the last day of the regular season through the end of the playoffs.
        </li>
        <li>You may normally keep up to <strong>2 players</strong> per year.</li>
        <li>
          A <strong>3rd keeper slot</strong> opens up only if that extra player qualifies for the
          injury exemption below — you can't use a 3rd slot for any other reason.
        </li>
        <li>
          <strong>Injury exemption:</strong> a player who missed 8 or more games to injury during
          the season qualifies. An approved exemption freezes that player's round for this keeper
          year only — normal escalation (below) picks back up the following year from that same
          frozen round.
        </li>
        <li>
          <strong>Escalation:</strong> keeping a player moves their draft slot up the following
          year:
          <ul>
            <li>Rounds 4 through 7 move up 1 round (e.g. round 7 → round 6).</li>
            <li>Round 8 and later move up 2 rounds (e.g. round 8 → round 6).</li>
          </ul>
        </li>
        <li>
          <strong>Rounds 1-3 are exempt from normal keeper status.</strong> A player whose slot is
          round 1, 2, or 3 — whether from the original draft, a prior injury-exemption keep, or
          escalation landing there — can only be kept by re-qualifying for the injury exemption
          that same year. This is never a one-time unlock; it's checked fresh every single year.
        </li>
        <li>
          <strong>Undrafted players:</strong> if you kept a player who went undrafted, next year's
          keeper slot is 2 rounds lower than their projected average draft position (ADP) (e.g. an
          ADP of round 2 slots them at round 4).
        </li>
      </ul>
    </CollapsibleSection>
  );
}
