-- yahoo_league_key was stored once per league, reused across every season. That caused a real
-- incident (2026-12-02): fetching 2025's standings while the field still held 2026's key silently
-- overwrote 2025's manager_seasons rows with 2026's in-progress record for every team whose name
-- happened to match between the two years. Yahoo's league_key changes every season (it embeds a
-- season-specific game key), so this needs to be a per-season value, not a per-league one.
alter table seasons
  add column yahoo_league_key text;

-- Backfill: carry the league's current key forward onto whichever season it actually belongs to
-- (the most recent season that's actually started — excludes a future season still sitting in
-- 'setup', which wouldn't have a real Yahoo league yet), so the existing 2026 draft-import flow
-- keeps working without the commissioner having to re-enter it.
update seasons s
set yahoo_league_key = l.yahoo_league_key
from leagues l
where s.league_id = l.id
  and l.yahoo_league_key is not null
  and s.year = (
    select max(s2.year) from seasons s2 where s2.league_id = l.id and s2.status <> 'setup'
  );
