import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabaseClient';
import type { League, ManagerSeason, Player, Season } from '../../types/database';

interface Props {
  league: League;
  season: Season | null;
}

interface PreviewTeam {
  team_key: string;
  name: string;
  matched_manager_season_id: string | null;
}

interface PreviewRow {
  player_key: string;
  yahoo_name: string;
  nfl_team: string | null;
  position: string | null;
  original_team_name: string;
  final_team_name: string | null;
  decision: 'unchanged' | 'transferred' | 'dropped';
  eligible: boolean;
  resolved_player_id: string | null;
  matched_by: 'yahoo_id' | 'name' | null;
  needs_review: boolean;
  review_reason?: string;
}

interface ResultRow {
  player_key: string;
  status: 'updated' | 'error';
  message?: string;
}

export function PlayoffsReconciliationPanel({ league, season }: Props) {
  const [managerSeasons, setManagerSeasons] = useState<ManagerSeason[]>([]);
  const [players, setPlayers] = useState<Player[]>([]);
  const [preview, setPreview] = useState<{ teams: PreviewTeam[]; rows: PreviewRow[] } | null>(null);
  const [teamResolutions, setTeamResolutions] = useState<Record<string, string>>({});
  const [playerResolutions, setPlayerResolutions] = useState<Record<string, string>>({});
  const [manualResolutions, setManualResolutions] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<ResultRow[] | null>(null);

  useEffect(() => {
    if (!season) return;
    supabase
      .from('manager_seasons')
      .select('*')
      .eq('season_id', season.id)
      .eq('is_active', true)
      .then(({ data }) => setManagerSeasons(data ?? []));
    supabase
      .from('players')
      .select('*')
      .order('full_name')
      .then(({ data }) => setPlayers(data ?? []));
  }, [season]);

  async function fetchReconciliation() {
    if (!season?.yahoo_league_key) return;
    setError(null);
    setResults(null);
    setLoading(true);
    const { data, error: fnError } = await supabase.functions.invoke('yahoo-playoffs-reconciliation', {
      body: {
        league_id: league.id,
        season_id: season.id,
        yahoo_league_key: season.yahoo_league_key,
        commit: false,
      },
    });
    setLoading(false);
    if (fnError || (data && 'error' in data)) {
      setError(
        (data && 'error' in data && (data as { error: string }).error) ||
          (fnError instanceof Error ? fnError.message : 'Could not fetch playoffs reconciliation from Yahoo'),
      );
      return;
    }
    setPreview(data);
    setTeamResolutions({});
    setPlayerResolutions({});
    setManualResolutions({});
  }

  const unresolvedTeams = preview?.teams.filter((t) => !t.matched_manager_season_id) ?? [];
  const unresolvedPlayers = preview?.rows.filter((r) => !r.resolved_player_id) ?? [];
  const needsReviewRows = preview?.rows.filter((r) => r.needs_review) ?? [];
  const teamsComplete = unresolvedTeams.every((t) => teamResolutions[t.team_key]);
  const playersComplete = unresolvedPlayers.every((r) => playerResolutions[r.player_key]);
  const reviewsComplete = needsReviewRows.every((r) => manualResolutions[r.player_key]);
  const readyToCommit = !!preview && teamsComplete && playersComplete && reviewsComplete;

  async function runCommit() {
    if (!preview || !season?.yahoo_league_key) return;
    setError(null);
    setLoading(true);
    const resolutions: Record<string, { player_id?: string; create_new?: boolean }> = {};
    for (const [playerKey, value] of Object.entries(playerResolutions)) {
      resolutions[playerKey] = value === '__create_new__' ? { create_new: true } : { player_id: value };
    }
    const { data, error: fnError } = await supabase.functions.invoke('yahoo-playoffs-reconciliation', {
      body: {
        league_id: league.id,
        season_id: season.id,
        yahoo_league_key: season.yahoo_league_key,
        commit: true,
        team_resolutions: teamResolutions,
        player_resolutions: resolutions,
        manual_resolutions: manualResolutions,
      },
    });
    setLoading(false);
    if (fnError || (data && 'error' in data)) {
      setError(
        (data && 'error' in data && (data as { error: string }).error) ||
          (fnError instanceof Error ? fnError.message : 'Reconciliation commit failed'),
      );
      return;
    }
    setResults(data.results);
    setPreview(null);
  }

  if (!season) return <p>Select a season on the Seasons tab first.</p>;

  if (season.status !== 'playoffs_complete') {
    return (
      <section>
        <h2>Playoffs Reconciliation — {season.year}</h2>
        <p>
          This season is currently <strong>{season.status}</strong>. Playoffs Reconciliation only
          becomes available once the Seasons tab marks it <strong>playoffs_complete</strong> — the
          week-14/week-17 roster snapshots and the transaction log it reads only mean what the
          keeper-continuity rule expects once the season has actually finished.
        </p>
      </section>
    );
  }

  return (
    <section>
      <h2>Playoffs Reconciliation — {season.year}</h2>
      <p>
        Pulls every team's week 14 roster (the keeper-eligibility checkpoint) and week 17 roster
        (end of playoffs) directly from Yahoo, along with the full transaction log, and works out
        who holds each player's keeper right: unchanged, traded away (right transfers to the new
        team), or dropped to waivers (right is forfeited for good, even if re-added later). Run
        this once the playoffs are complete — it writes <code>player_seasons</code> rows and never
        touches injury-exemption data already entered.
      </p>
      {error && <p className="error">{error}</p>}
      {!season.yahoo_league_key && (
        <p>This season has no Yahoo league key yet — set it on the Yahoo Import tab first.</p>
      )}
      <button onClick={fetchReconciliation} disabled={!season.yahoo_league_key || loading}>
        {loading ? 'Fetching...' : 'Fetch Week 14/17 Rosters + Transactions'}
      </button>

      {preview && (
        <>
          {unresolvedTeams.length > 0 && (
            <>
              <h3>Resolve renamed teams</h3>
              <table>
                <thead>
                  <tr>
                    <th>Yahoo team</th>
                    <th>Manager</th>
                  </tr>
                </thead>
                <tbody>
                  {unresolvedTeams.map((t) => (
                    <tr key={t.team_key}>
                      <td>{t.name}</td>
                      <td>
                        <select
                          value={teamResolutions[t.team_key] ?? ''}
                          onChange={(e) =>
                            setTeamResolutions((m) => ({ ...m, [t.team_key]: e.target.value }))
                          }
                        >
                          <option value="">Select manager</option>
                          {managerSeasons.map((ms) => (
                            <option key={ms.id} value={ms.id}>
                              {ms.team_name}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}

          <h3>Keeper continuity ({preview.rows.length} players)</h3>
          <table>
            <thead>
              <tr>
                <th>Player</th>
                <th>Pos</th>
                <th>Week 14 team</th>
                <th>Decision</th>
                <th>Final team</th>
                <th>Eligible</th>
                <th>Resolution</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((r) => (
                <tr key={r.player_key}>
                  <td>{r.yahoo_name}</td>
                  <td>{r.position ?? ''}</td>
                  <td>{r.original_team_name}</td>
                  <td>
                    {r.decision}
                    {r.needs_review ? ' ⚠' : ''}
                  </td>
                  <td>{r.final_team_name ?? '—'}</td>
                  <td>{r.eligible ? 'Yes' : 'No'}</td>
                  <td>
                    {!r.resolved_player_id && (
                      <select
                        value={playerResolutions[r.player_key] ?? ''}
                        onChange={(e) =>
                          setPlayerResolutions((m) => ({ ...m, [r.player_key]: e.target.value }))
                        }
                      >
                        <option value="">Resolve...</option>
                        <option value="__create_new__">Create new player: {r.yahoo_name}</option>
                        {players.map((pl) => (
                          <option key={pl.id} value={pl.id}>
                            Match to existing: {pl.full_name}
                          </option>
                        ))}
                      </select>
                    )}
                    {r.needs_review && (
                      <div>
                        <p className="error">{r.review_reason}</p>
                        <select
                          value={manualResolutions[r.player_key] ?? ''}
                          onChange={(e) =>
                            setManualResolutions((m) => ({ ...m, [r.player_key]: e.target.value }))
                          }
                        >
                          <option value="">Confirm holder...</option>
                          {managerSeasons.map((ms) => (
                            <option key={ms.id} value={ms.id}>
                              {ms.team_name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <button onClick={runCommit} disabled={!readyToCommit || loading}>
            {loading ? 'Committing...' : 'Commit Keeper Eligibility'}
          </button>
          {!teamsComplete && <p>Resolve every renamed team before committing.</p>}
          {teamsComplete && !playersComplete && <p>Resolve every unmatched player before committing.</p>}
          {teamsComplete && playersComplete && !reviewsComplete && (
            <p>Confirm a holder for every flagged player before committing.</p>
          )}
        </>
      )}

      {results && (
        <>
          <h3>Commit results</h3>
          <p>
            {results.filter((r) => r.status === 'updated').length} updated,{' '}
            {results.filter((r) => r.status === 'error').length} errors
          </p>
          <ul>
            {results
              .filter((r) => r.status === 'error')
              .map((r) => (
                <li key={r.player_key}>
                  {r.player_key}: {r.message}
                </li>
              ))}
          </ul>
        </>
      )}
    </section>
  );
}
