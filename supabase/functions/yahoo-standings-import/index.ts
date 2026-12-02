// Commissioner-only. Two modes, both driven by `commit`:
//   commit=false (preview): fetch Yahoo's league standings for the given league/season and
//     match each Yahoo team to an existing `manager_seasons` row for that season by exact
//     team name (same season, so names should already match — no team_mapping UI step needed
//     like the draft import's, since there's no new identity to establish here). Returns every
//     team's record/rank plus match status WITHOUT writing anything.
//   commit=true: same fetch, but requires `team_resolutions` (Yahoo team name -> our
//     manager_season_id) for any team that didn't auto-match by name, then writes
//     regular_season_wins/losses/ties and final_standing onto each matched manager_seasons row.
//
// NOTE on Yahoo's JSON shape: confirmed against a live league (2026-12-02). A team's standings
// data (`team_standings`, containing `rank` and `outcome_totals.{wins,losses,ties}`) arrives as a
// sibling element of the team's attribute array, not nested inside it — e.g.
// `team[2].team_standings.outcome_totals` — so findFirstValue scoped to one team's own array
// finds it directly, no merge-then-filter dance like the draft-import team-parsing needed.
// `outcome_totals.ties` can arrive as a bare number (0) while wins/losses arrive as numeric
// strings — Number(...) everything to normalize.
import { corsHeaders, findFirstValue, getValidAccessToken, json, requireCommissioner, yahooGet } from '../_shared/yahoo.ts';

interface TeamStanding {
  team_key: string;
  name: string;
  wins: number | null;
  losses: number | null;
  ties: number | null;
  rank: number | null;
  matched_manager_season_id: string | null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  let auth;
  try {
    auth = await requireCommissioner(req);
  } catch (res) {
    return res as Response;
  }
  const { adminClient } = auth;

  let body: {
    league_id?: string;
    season_id?: string;
    yahoo_league_key?: string;
    commit?: boolean;
    team_resolutions?: Record<string, string>;
  };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const { league_id, season_id, yahoo_league_key, commit } = body;
  if (!league_id || !season_id || !yahoo_league_key) {
    return json({ error: 'league_id, season_id, and yahoo_league_key are required' }, 400);
  }
  const teamResolutions = body.team_resolutions ?? {};

  let accessToken: string;
  try {
    accessToken = await getValidAccessToken(adminClient, league_id);
  } catch (res) {
    return res as Response;
  }

  try {
    return await handleImport();
  } catch (res) {
    if (res instanceof Response) return res;
    console.error('yahoo-standings-import uncaught error:', res, (res as Error)?.stack);
    return json({ error: `Unexpected error: ${(res as Error)?.message ?? String(res)}` }, 500);
  }

  async function handleImport(): Promise<Response> {
    const standingsRaw = await yahooGet(accessToken, `/league/${yahoo_league_key}/standings`);

    const teamsCollection = (findFirstValue(standingsRaw, 'teams') ?? {}) as Record<string, unknown>;
    const teamCount = Number(teamsCollection.count ?? 0);
    const teamArrays: unknown[] = [];
    for (let i = 0; i < teamCount; i++) {
      const entry = teamsCollection[String(i)] as { team?: unknown } | undefined;
      if (entry?.team) teamArrays.push(entry.team);
    }

    const { data: managerSeasons } = await adminClient
      .from('manager_seasons')
      .select('id, team_name')
      .eq('season_id', season_id);
    const managerSeasonIdByName = new Map((managerSeasons ?? []).map((ms) => [ms.team_name, ms.id as string]));

    const numberOrNull = (v: unknown): number | null => (v === undefined || v === null ? null : Number(v));

    const standings: TeamStanding[] = teamArrays.map((teamNode) => {
      const name = String(findFirstValue(teamNode, 'name') ?? '');
      const outcomeTotals = findFirstValue(teamNode, 'outcome_totals') as
        | { wins?: unknown; losses?: unknown; ties?: unknown }
        | undefined;
      return {
        team_key: String(findFirstValue(teamNode, 'team_key') ?? ''),
        name,
        wins: numberOrNull(outcomeTotals?.wins),
        losses: numberOrNull(outcomeTotals?.losses),
        ties: numberOrNull(outcomeTotals?.ties),
        rank: numberOrNull(findFirstValue(teamNode, 'rank')),
        matched_manager_season_id: managerSeasonIdByName.get(name) ?? null,
      };
    });

    if (!commit) {
      return json({ standings }, 200);
    }

    // --- Commit path: validate every team resolves to a manager_season, then write. ---
    const unresolved = standings.filter((s) => !s.matched_manager_season_id && !teamResolutions[s.name]);
    if (unresolved.length > 0) {
      return json(
        { error: `Missing manager mapping for: ${unresolved.map((s) => s.name).join(', ')}` },
        400,
      );
    }

    const results: { team_name: string; status: 'updated' | 'error'; message?: string }[] = [];
    for (const s of standings) {
      const managerSeasonId = s.matched_manager_season_id ?? teamResolutions[s.name];
      try {
        const { error: updateErr } = await adminClient
          .from('manager_seasons')
          .update({
            regular_season_wins: s.wins,
            regular_season_losses: s.losses,
            regular_season_ties: s.ties,
            final_standing: s.rank,
          })
          .eq('id', managerSeasonId);
        if (updateErr) throw new Error(updateErr.message);
        results.push({ team_name: s.name, status: 'updated' });
      } catch (e) {
        results.push({ team_name: s.name, status: 'error', message: (e as Error).message });
      }
    }

    return json({ results }, 200);
  }
});
