import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabaseClient';
import { CollapsibleSection } from '../CollapsibleSection';
import type { Manager, ManagerSeason, Season } from '../../types/database';

interface Props {
  manager: Manager;
}

interface KeeperRow {
  teamName: string;
  isOwnTeam: boolean;
  playerName: string;
  round: number;
}

// 1st, 2nd, 3rd, 4th, 11th, 21st, ...
function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

function resultLabel(ms: ManagerSeason | undefined): string {
  if (!ms) return '';
  const parts: string[] = [];
  if (ms.regular_season_wins != null && ms.regular_season_losses != null) {
    const ties = ms.regular_season_ties ?? 0;
    parts.push(
      ties > 0
        ? `${ms.regular_season_wins}-${ms.regular_season_losses}-${ties}`
        : `${ms.regular_season_wins}-${ms.regular_season_losses}`,
    );
  }
  if (ms.final_standing != null) parts.push(ordinal(ms.final_standing));
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

export function KeeperHistory({ manager }: Props) {
  const [seasons, setSeasons] = useState<Season[]>([]);
  const [selectedSeasonId, setSelectedSeasonId] = useState<string | null>(null);
  const [rows, setRows] = useState<KeeperRow[]>([]);
  const [seasonsLoading, setSeasonsLoading] = useState(true);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [ownFranchiseId, setOwnFranchiseId] = useState<string | null>(null);
  const [ownResultsBySeasonId, setOwnResultsBySeasonId] = useState<Map<string, ManagerSeason>>(new Map());

  useEffect(() => {
    loadSeasons();
    loadOwnFranchise();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manager.league_id]);

  async function loadSeasons() {
    setSeasonsLoading(true);
    // Exclude 'setup' (no real season yet) and 'keepers_open' (keeper selection for that season
    // is still in progress, so its draft_picks/keeper_lineage keeper flags aren't final yet).
    const { data } = await supabase
      .from('seasons')
      .select('*')
      .eq('league_id', manager.league_id)
      .not('status', 'in', '(setup,keepers_open)')
      .order('year', { ascending: false });
    const list = data ?? [];
    setSeasons(list);
    setSelectedSeasonId(list.length > 0 ? list[0].id : null);
    setSeasonsLoading(false);
  }

  // "Own team" is tracked by franchise, not by manager_id, so a manager sees their team's full
  // history even for years before they personally took over the seat — see
  // supabase/migrations/0009_franchises.sql. Any one of the viewer's own manager_seasons rows
  // carries the current franchise_id (they all point at the same one).
  async function loadOwnFranchise() {
    const { data } = await supabase
      .from('manager_seasons')
      .select('franchise_id')
      .eq('manager_id', manager.id)
      .not('franchise_id', 'is', null)
      .limit(1);
    const franchiseId = data?.[0]?.franchise_id ?? null;
    setOwnFranchiseId(franchiseId);

    if (franchiseId) {
      const { data: ownSeasons } = await supabase
        .from('manager_seasons')
        .select('*')
        .eq('franchise_id', franchiseId);
      setOwnResultsBySeasonId(new Map((ownSeasons ?? []).map((ms) => [ms.season_id, ms])));
    } else {
      setOwnResultsBySeasonId(new Map());
    }
  }

  useEffect(() => {
    if (selectedSeasonId) loadYear(selectedSeasonId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSeasonId, ownFranchiseId]);

  async function loadYear(seasonId: string) {
    setRowsLoading(true);
    const [{ data: picks }, { data: managerSeasons }, { data: players }] = await Promise.all([
      supabase.from('draft_picks').select('*').eq('season_id', seasonId).eq('is_keeper_pick', true),
      supabase.from('manager_seasons').select('*').eq('season_id', seasonId),
      supabase.from('players').select('*'),
    ]);

    const teamNameById = new Map((managerSeasons ?? []).map((ms) => [ms.id, ms.team_name]));
    const ownManagerSeasonIds = new Set(
      (managerSeasons ?? [])
        .filter((ms) => ownFranchiseId !== null && ms.franchise_id === ownFranchiseId)
        .map((ms) => ms.id),
    );
    const playerNameById = new Map((players ?? []).map((p) => [p.id, p.full_name]));

    const built: KeeperRow[] = (picks ?? []).map((p) => ({
      teamName: teamNameById.get(p.manager_season_id) ?? '?',
      isOwnTeam: ownManagerSeasonIds.has(p.manager_season_id),
      playerName: playerNameById.get(p.player_id) ?? '?',
      round: p.round,
    }));

    // The viewer's own team always leads the list; everyone else follows alphabetically by
    // team, then by round within a team (lowest round first).
    built.sort((a, b) => {
      if (a.isOwnTeam !== b.isOwnTeam) return a.isOwnTeam ? -1 : 1;
      return a.teamName.localeCompare(b.teamName) || a.round - b.round;
    });

    setRows(built);
    setRowsLoading(false);
  }

  if (!seasonsLoading && seasons.length === 0) return null;

  return (
    <CollapsibleSection
      title="Keeper history"
      description="Which players each team kept, and at what round, in past seasons."
    >
      {seasonsLoading ? (
        <p>Loading...</p>
      ) : (
        <>
          <nav className="tabs">
            {seasons.map((s) => (
              <button
                key={s.id}
                className={s.id === selectedSeasonId ? 'active' : ''}
                onClick={() => setSelectedSeasonId(s.id)}
              >
                {s.year}
                {resultLabel(ownResultsBySeasonId.get(s.id))}
              </button>
            ))}
          </nav>
          {rowsLoading ? (
            <p>Loading...</p>
          ) : rows.length === 0 ? (
            <p>No keeper picks recorded for this season.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Team</th>
                  <th>Player</th>
                  <th>Round</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i} className={r.isOwnTeam ? 'active-row' : ''}>
                    <td>{r.teamName}</td>
                    <td>{r.playerName}</td>
                    <td>{r.round}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </CollapsibleSection>
  );
}
