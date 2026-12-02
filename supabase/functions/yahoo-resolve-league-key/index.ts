// Commissioner-only. Resolves the Yahoo league_key for a given season year automatically, instead
// of requiring the commissioner to manually find it (game_key + numeric league ID both change
// every season on Yahoo, even for the "same" continuing private league — see the 2026-12-02
// incident in CLAUDE.md where a stale, manually-entered key for one season silently overwrote
// another season's data).
//
// Two-step Yahoo lookup, both shape-agnostic via findRecordsWithKeys (no hardcoded nesting path):
//   1. GET /users;use_login=1/games -> every game (season) the user has ever played, each with its
//      own game_key + code + season. Filter to code === 'nfl' && season === the requested year to
//      get that year's game_key.
//   2. GET /users;use_login=1/games;game_keys={game_key}/leagues -> every league the user is in for
//      that season. Match by league name (our leagues.name) since the numeric league ID isn't
//      stable across years; if ambiguous or no match, return candidates instead of guessing.
//
// commit=false (default): resolve and return the key (+ candidates if ambiguous) without writing.
// commit=true: also requires season_id, writes seasons.yahoo_league_key on success.
import {
  corsHeaders,
  findRecordsWithKeys,
  getValidAccessToken,
  json,
  requireCommissioner,
  yahooGet,
} from '../_shared/yahoo.ts';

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

  let body: { league_id?: string; season_id?: string; year?: number; commit?: boolean };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const { league_id, season_id, year, commit } = body;
  if (!league_id || !year) {
    return json({ error: 'league_id and year are required' }, 400);
  }
  if (commit && !season_id) {
    return json({ error: 'season_id is required to commit' }, 400);
  }

  let accessToken: string;
  try {
    accessToken = await getValidAccessToken(adminClient, league_id);
  } catch (res) {
    return res as Response;
  }

  try {
    return await handleResolve();
  } catch (res) {
    if (res instanceof Response) return res;
    console.error('yahoo-resolve-league-key uncaught error:', res, (res as Error)?.stack);
    return json({ error: `Unexpected error: ${(res as Error)?.message ?? String(res)}` }, 500);
  }

  async function handleResolve(): Promise<Response> {
    const { data: league } = await adminClient.from('leagues').select('name').eq('id', league_id).maybeSingle();
    const leagueName = (league?.name ?? '').trim().toLowerCase();

    const gamesRaw = await yahooGet(accessToken, '/users;use_login=1/games');
    const games = findRecordsWithKeys(gamesRaw, ['game_key', 'code', 'season']);
    const match = games.find((g) => g.code === 'nfl' && String(g.season) === String(year));
    if (!match) {
      return json(
        { error: `No Yahoo NFL season found for ${year} in this Yahoo account.` },
        404,
      );
    }
    const gameKey = String(match.game_key);

    const leaguesRaw = await yahooGet(accessToken, `/users;use_login=1/games;game_keys=${gameKey}/leagues`);
    const leagues = findRecordsWithKeys(leaguesRaw, ['league_key', 'name']);
    if (leagues.length === 0) {
      return json({ error: `No Yahoo leagues found for ${year} (game key ${gameKey}).` }, 404);
    }

    const exactMatch = leagues.find((l) => String(l.name).trim().toLowerCase() === leagueName);
    const resolved = exactMatch ?? (leagues.length === 1 ? leagues[0] : null);

    if (!resolved) {
      return json(
        {
          error: `Could not uniquely resolve the Yahoo league for ${year} — ${leagues.length} leagues found.`,
          candidates: leagues.map((l) => ({ league_key: l.league_key, name: l.name })),
        },
        409,
      );
    }

    const leagueKey = String(resolved.league_key);

    if (!commit) {
      return json({ league_key: leagueKey, matched_name: resolved.name }, 200);
    }

    const { error: updateErr } = await adminClient
      .from('seasons')
      .update({ yahoo_league_key: leagueKey })
      .eq('id', season_id);
    if (updateErr) {
      return json({ error: updateErr.message }, 500);
    }

    return json({ league_key: leagueKey, matched_name: resolved.name, saved: true }, 200);
  }
});
