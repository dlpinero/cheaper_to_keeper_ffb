-- Regular-season record (weeks 1-14, the same cutoff already used for the keeper-eligibility
-- roster checkpoint) and final playoff standing for a manager's season. Both nullable: not
-- known until the commissioner enters them, independently of each other (the regular-season
-- record is known once week 14 ends; the final standing only once the playoffs finish).
alter table manager_seasons
  add column regular_season_wins smallint,
  add column regular_season_losses smallint,
  add column regular_season_ties smallint,
  add column final_standing smallint;
