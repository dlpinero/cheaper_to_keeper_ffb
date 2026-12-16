// Commissioner-only. Pulls week-14 and week-17 rosters plus the full transaction log
// directly from Yahoo (server-side — this must never be an agent-orchestrated fetch,
// see the project notes) and derives, per player who was on a week-14 roster, who holds
// his keeper right at the end of the season. Supersedes manual screenshot-based week-14
// checkpoint entry entirely: Yahoo's own roster snapshot is the authoritative source.
//
// Keeper-continuity rule applied (see keeper_lineage/player_seasons docs): the week-14
// roster is the checkpoint. After week 14 through the end of playoffs (week 17):
//   - A trade transfers the keeper right to the acquiring team.
//   - A waiver drop kills the keeper right for everyone, permanently — even if the
//     player is traded or re-added later.
//   - A waiver add never creates or restores a keeper right.
// This is derived purely from the transaction log, by simulating each player's holder
// starting from his week-14 team and only reacting to an event whose source team matches
// the currently-tracked holder — no explicit "after week 14" timestamp cutoff is needed,
// since any earlier event for the same player_key belongs to a different team and won't
// match. Once a drop event matches, the player is marked permanently ineligible and no
// further events are processed for him.
//
// Two modes, both driven by `commit`, matching the yahoo-draft-import/yahoo-standings-import
// pattern: commit=false (preview) returns everything needed to build the reconciliation UI
// without writing anything; commit=true requires `team_resolutions` for any Yahoo team that
// didn't auto-match by name, `player_resolutions` for any unmatched player, and
// `manual_resolutions` for any row flagged `needs_review`, then writes `player_seasons` rows
// (upsert on (season_id, player_id), never touching `games_missed_injury` so any injury
// research already entered isn't clobbered).
import {
  corsHeaders,
  findFirstValue,
  findRecordsWithKeys,
  getValidAccessToken,
  json,
  requireCommissioner,
  yahooGet,
} from '../_shared/yahoo.ts';

const CHECKPOINT_WEEK = 14;
const FINAL_WEEK = 17;

interface PlayerResolution {
  player_id?: string;
  create_new?: boolean;
}

interface RosterPlayer {
  player_key: string;
  full_name: string;
  nfl_team: string | null;
  position: string | null;
}

interface PlayerEvent {
  player_key: string;
  type: 'add' | 'drop' | 'trade';
  timestamp: number;
  source_team_key: string | null;
  destination_team_key: string | null;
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
    player_resolutions?: Record<string, PlayerResolution>;
    manual_resolutions?: Record<string, string>;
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
  const playerResolutions = body.player_resolutions ?? {};
  const manualResolutions = body.manual_resolutions ?? {};

  let accessToken: string;
  try {
    accessToken = await getValidAccessToken(adminClient, league_id);
  } catch (res) {
    return res as Response;
  }

  try {
    return await handleReconciliation();
  } catch (res) {
    if (res instanceof Response) return res;
    console.error('yahoo-playoffs-reconciliation uncaught error:', res, (res as Error)?.stack);
    return json({ error: `Unexpected error: ${(res as Error)?.message ?? String(res)}` }, 500);
  }

  async function handleReconciliation(): Promise<Response> {
    const leaguePrefix = `/league/${yahoo_league_key}`;

    // 1. Teams, matched to this season's managers by exact team name (same season as the
    // draft import, so names should already line up — no team_mapping UI needed unless a
    // manager renamed their team mid-season).
    const teamsRaw = await yahooGet(accessToken, `${leaguePrefix}/teams`);
    const teamRecords = findRecordsWithKeys(teamsRaw, ['team_key', 'name']);
    const teamsByKey = new Map<string, string>(); // team_key -> name
    for (const t of teamRecords) teamsByKey.set(String(t.team_key), String(t.name));

    const { data: managerSeasons } = await adminClient
      .from('manager_seasons')
      .select('id, team_name')
      .eq('season_id', season_id);
    const managerSeasonIdByName = new Map((managerSeasons ?? []).map((ms) => [ms.team_name, ms.id as string]));

    const teams = [...teamsByKey.entries()].map(([team_key, name]) => ({
      team_key,
      name,
      matched_manager_season_id: managerSeasonIdByName.get(name) ?? null,
    }));

    function managerSeasonFor(teamKey: string | null): string | null {
      if (!teamKey) return null;
      const name = teamsByKey.get(teamKey);
      const matched = name ? managerSeasonIdByName.get(name) : undefined;
      return matched ?? teamResolutions[teamKey] ?? null;
    }

    // 2. Week-14 (checkpoint) and week-17 (end of playoffs) rosters for every team.
    const week14ByTeam = new Map<string, Map<string, RosterPlayer>>();
    const week17ByTeam = new Map<string, Map<string, RosterPlayer>>();
    for (const teamKey of teamsByKey.keys()) {
      week14ByTeam.set(teamKey, await fetchRoster(teamKey, CHECKPOINT_WEEK));
      week17ByTeam.set(teamKey, await fetchRoster(teamKey, FINAL_WEEK));
    }

    // 3. Full transaction log, flattened to one event per player per transaction.
    const transactionsRaw = await yahooGet(accessToken, `${leaguePrefix}/transactions`);
    const events = parseTransactionEvents(transactionsRaw);
    const eventsByPlayer = new Map<string, PlayerEvent[]>();
    for (const ev of events) {
      const list = eventsByPlayer.get(ev.player_key) ?? [];
      list.push(ev);
      eventsByPlayer.set(ev.player_key, list);
    }
    for (const list of eventsByPlayer.values()) list.sort((a, b) => a.timestamp - b.timestamp);

    // 4. Resolve each week-14-rostered player against our `players` table, same
    // id-then-name matching as yahoo-draft-import.
    const { data: existingPlayers } = await adminClient.from('players').select('*');
    const byYahooId = new Map((existingPlayers ?? []).map((p) => [p.external_yahoo_player_id, p]));
    const byNameLower = new Map((existingPlayers ?? []).map((p) => [p.full_name.toLowerCase(), p]));

    interface Row {
      player_key: string;
      yahoo_name: string;
      nfl_team: string | null;
      position: string | null;
      original_team_key: string;
      original_team_name: string;
      final_team_key: string | null;
      final_team_name: string | null;
      decision: 'unchanged' | 'transferred' | 'dropped';
      eligible: boolean;
      notes: string;
      resolved_player_id: string | null;
      matched_by: 'yahoo_id' | 'name' | null;
      needs_review: boolean;
      review_reason?: string;
    }

    const rows: Row[] = [];
    for (const [origTeamKey, roster] of week14ByTeam.entries()) {
      const origTeamName = teamsByKey.get(origTeamKey) ?? origTeamKey;
      for (const [playerKey, meta] of roster.entries()) {
        const playerEvents = eventsByPlayer.get(playerKey) ?? [];
        let currentHolder: string | null = origTeamKey;
        let droppedByTeam: string | null = null;

        for (const ev of playerEvents) {
          if (ev.type === 'trade' && currentHolder && ev.source_team_key === currentHolder) {
            currentHolder = ev.destination_team_key;
          } else if (ev.type === 'drop' && currentHolder && ev.source_team_key === currentHolder) {
            droppedByTeam = currentHolder;
            currentHolder = null;
            break;
          }
        }

        const idMatch = byYahooId.get(playerKey);
        const nameMatch = byNameLower.get(meta.full_name.toLowerCase());
        const resolvedPlayer = idMatch ?? nameMatch ?? null;

        const today = new Date().toISOString().slice(0, 10);
        let decision: Row['decision'];
        let eligible: boolean;
        let finalTeamKey: string | null;
        let notes: string;

        if (droppedByTeam) {
          decision = 'dropped';
          eligible = false;
          finalTeamKey = droppedByTeam;
          notes = `Week ${CHECKPOINT_WEEK} roster: ${origTeamName}. Dropped to waivers by ${
            teamsByKey.get(droppedByTeam) ?? droppedByTeam
          } after week ${CHECKPOINT_WEEK} — keeper right forfeited, even if re-added later (Yahoo auto-reconciliation, ${today}).`;
        } else if (currentHolder && currentHolder !== origTeamKey) {
          decision = 'transferred';
          eligible = true;
          finalTeamKey = currentHolder;
          notes = `Week ${CHECKPOINT_WEEK} roster: ${origTeamName}. Traded to ${
            teamsByKey.get(currentHolder) ?? currentHolder
          } after week ${CHECKPOINT_WEEK} — keeper right transferred (Yahoo auto-reconciliation, ${today}).`;
        } else {
          decision = 'unchanged';
          eligible = true;
          finalTeamKey = origTeamKey;
          notes = `Week ${CHECKPOINT_WEEK} roster: ${origTeamName}. Held through week ${FINAL_WEEK} — no change (Yahoo auto-reconciliation, ${today}).`;
        }

        let needsReview = false;
        let reviewReason: string | undefined;
        if (decision !== 'dropped') {
          const onFinalRoster = finalTeamKey ? week17ByTeam.get(finalTeamKey)?.has(playerKey) : false;
          if (!onFinalRoster) {
            needsReview = true;
            reviewReason = `Expected on ${
              teamsByKey.get(finalTeamKey ?? '') ?? finalTeamKey
            }'s week ${FINAL_WEEK} roster per the transaction log, but Yahoo doesn't show him there — check manually.`;
          }
        }

        rows.push({
          player_key: playerKey,
          yahoo_name: meta.full_name,
          nfl_team: meta.nfl_team,
          position: meta.position,
          original_team_key: origTeamKey,
          original_team_name: origTeamName,
          final_team_key: finalTeamKey,
          final_team_name: finalTeamKey ? teamsByKey.get(finalTeamKey) ?? finalTeamKey : null,
          decision,
          eligible,
          notes,
          resolved_player_id: resolvedPlayer?.id ?? null,
          matched_by: idMatch ? 'yahoo_id' : nameMatch ? 'name' : null,
          needs_review: needsReview,
          review_reason: reviewReason,
        });
      }
    }

    if (!commit) {
      return json({ teams, rows }, 200);
    }

    // --- Commit path: validate completeness, then write. ---
    const missingTeamMapping = teams.filter((t) => !t.matched_manager_season_id && !teamResolutions[t.team_key]);
    if (missingTeamMapping.length > 0) {
      return json(
        { error: `Missing team mapping for: ${missingTeamMapping.map((t) => t.name).join(', ')}` },
        400,
      );
    }
    const unresolvedPlayers = rows.filter((r) => !r.resolved_player_id && !playerResolutions[r.player_key]);
    if (unresolvedPlayers.length > 0) {
      return json(
        { error: `Missing player resolution for: ${unresolvedPlayers.map((r) => r.yahoo_name).join(', ')}` },
        400,
      );
    }
    const unresolvedReviews = rows.filter((r) => r.needs_review && !manualResolutions[r.player_key]);
    if (unresolvedReviews.length > 0) {
      return json(
        {
          error: `These players need a manual holder before committing: ${unresolvedReviews
            .map((r) => r.yahoo_name)
            .join(', ')}`,
        },
        400,
      );
    }

    const results: { player_key: string; status: 'updated' | 'error'; message?: string }[] = [];
    for (const row of rows) {
      try {
        let playerId = row.resolved_player_id;
        if (!playerId) {
          const resolution = playerResolutions[row.player_key];
          if (resolution?.player_id) {
            playerId = resolution.player_id;
            await adminClient
              .from('players')
              .update({ external_yahoo_player_id: row.player_key })
              .eq('id', playerId);
          } else if (resolution?.create_new) {
            const { data: created, error: createErr } = await adminClient
              .from('players')
              .insert({
                external_yahoo_player_id: row.player_key,
                full_name: row.yahoo_name,
                nfl_team: row.nfl_team,
                position: row.position,
              })
              .select()
              .single();
            if (createErr || !created) throw new Error(createErr?.message ?? 'Could not create player');
            playerId = created.id;
          }
        }
        if (!playerId) throw new Error('No player resolution provided');

        const managerSeasonId = manualResolutions[row.player_key] ?? managerSeasonFor(row.final_team_key);
        if (!managerSeasonId) throw new Error(`Could not resolve a manager for ${row.final_team_name ?? 'this player'}`);

        const { error: upsertErr } = await adminClient.from('player_seasons').upsert(
          {
            season_id,
            manager_season_id: managerSeasonId,
            player_id: playerId,
            roster_continuity_eligible: row.eligible,
            notes: row.notes,
          },
          { onConflict: 'season_id,player_id' },
        );
        if (upsertErr) throw new Error(upsertErr.message);

        results.push({ player_key: row.player_key, status: 'updated' });
      } catch (e) {
        results.push({ player_key: row.player_key, status: 'error', message: (e as Error).message });
      }
    }

    return json({ results }, 200);
  }

  async function fetchRoster(teamKey: string, week: number): Promise<Map<string, RosterPlayer>> {
    const raw = await yahooGet(accessToken, `/team/${teamKey}/roster;week=${week}`);
    const playerRecords = findRecordsWithKeys(raw, ['player_key', 'name']);
    const roster = new Map<string, RosterPlayer>();
    for (const rec of playerRecords) {
      const key = String(rec.player_key);
      roster.set(key, {
        player_key: key,
        full_name: String(findFirstValue(rec.name, 'full') ?? findFirstValue(rec, 'full') ?? ''),
        nfl_team: (findFirstValue(rec, 'editorial_team_abbr') as string) ?? null,
        position: (findFirstValue(rec, 'display_position') as string) ?? null,
      });
    }
    return roster;
  }
});

/**
 * Yahoo's transactions collection is keyed "0".."N" (+ "count") under `transactions`,
 * each value `{transaction: [...]}` where the array mixes flat meta fields
 * (transaction_key, type, status, timestamp, ...) with a `{players: {...}}` sibling —
 * merging the array's plain-object elements (same technique as findRecordsWithKeys)
 * gives one object with both the meta fields AND the `players` collection attached.
 * Each player entry is `{player: [attrsArray, {transaction_data: [...] | {...}}]}` —
 * attrsArray merges the same way a roster/draft player's attributes do.
 */
function parseTransactionEvents(raw: unknown): PlayerEvent[] {
  const events: PlayerEvent[] = [];
  const container = findFirstValue(raw, 'transactions') as Record<string, unknown> | undefined;
  if (!container) return events;

  const count = Number(container.count ?? 0);
  for (let i = 0; i < count; i++) {
    const entry = container[String(i)] as { transaction?: unknown[] } | undefined;
    const txArr = entry?.transaction;
    if (!Array.isArray(txArr)) continue;

    const plainItems = txArr.filter((item) => item && typeof item === 'object' && !Array.isArray(item));
    const meta = Object.assign({}, ...(plainItems as Record<string, unknown>[])) as {
      status?: string;
      timestamp?: string | number;
      players?: Record<string, unknown>;
    };
    if (meta.status !== 'successful') continue;
    const timestamp = Number(meta.timestamp ?? 0);

    const playersCollection = meta.players;
    if (!playersCollection) continue;
    const playerCount = Number(playersCollection.count ?? 0);
    for (let j = 0; j < playerCount; j++) {
      const playerEntry = playersCollection[String(j)] as { player?: unknown[] } | undefined;
      const playerNode = playerEntry?.player;
      if (!Array.isArray(playerNode)) continue;

      const attrRecords = findRecordsWithKeys(playerNode, ['player_key']);
      const playerKey = attrRecords[0] ? String(attrRecords[0].player_key) : null;
      if (!playerKey) continue;

      let txData = findFirstValue(playerNode, 'transaction_data');
      if (Array.isArray(txData)) txData = txData[0];
      const data = txData as
        | {
            type?: string;
            source_team_key?: string;
            destination_team_key?: string;
          }
        | undefined;
      if (!data?.type || (data.type !== 'add' && data.type !== 'drop' && data.type !== 'trade')) continue;

      events.push({
        player_key: playerKey,
        type: data.type,
        timestamp,
        source_team_key: data.source_team_key ?? null,
        destination_team_key: data.destination_team_key ?? null,
      });
    }
  }
  return events;
}
