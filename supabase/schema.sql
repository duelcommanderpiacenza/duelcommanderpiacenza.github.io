-- Duel Commander Piacenza — events & leagues tracker
-- Run this in the Supabase SQL editor for your project.
-- This file is checked into the repo as documentation of the DB schema;
-- it is NOT auto-deployed by anything.
--
-- The whole schema from scratch, for a NEW project (it drops and recreates
-- every table: never run it on a database with real data). A change to an
-- existing database goes through supabase/migrations/ (see its README) and
-- is then folded in here. The "Added after the initial schema; on an
-- existing DB run just …" notes below are history from before that process.

create extension if not exists pgcrypto;

drop table if exists user_settings cascade;
drop table if exists decklist_submissions cascade;
drop table if exists user_activity cascade;
drop table if exists event_standings cascade;
drop table if exists player_badges_auto cascade;
drop table if exists player_progress cascade;
drop table if exists announcements cascade;
drop table if exists matches cascade;
drop table if exists event_entries cascade;
drop table if exists events cascade;
drop table if exists leagues cascade;
drop table if exists player_claims cascade;
drop table if exists players cascade;
drop table if exists badges cascade;
drop table if exists profiles cascade;
drop table if exists commanders cascade;
drop table if exists admins cascade;
drop type if exists deck_archetype;

create type deck_archetype as enum ('aggro', 'control', 'combo', 'tempo', 'midrange');

-- Who the admin is: signed in AND listed here. Being signed in alone isn't
-- enough, since players can sign up too — every admin-only policy below
-- checks is_admin(). RLS on with no policies: nobody reads or writes it
-- through the API, only is_admin() (security definer) and the SQL editor.
-- Added by migration 001. After a fresh setup, add the
-- admin account(s):
--   insert into admins (user_id) select id from auth.users where email = 'admin@example.com';
create table admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table admins enable row level security;

create or replace function is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from admins where user_id = auth.uid());
$$;

grant execute on function is_admin() to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table announcements ( -- short club announcements shown on the Bacheca homepage; the section
    -- there is hidden entirely whenever this table is empty
  id uuid primary key default gen_random_uuid(),
  title text not null,
  body text not null,
  created_at timestamptz not null default now(),
  expires_on date -- optional: shown on the Bacheca up to and including this day, hidden afterwards
    -- (null = never expires). Added after the initial schema; on an existing DB run just:
    -- alter table announcements add column expires_on date;
);

create table commanders (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  color_identity text not null default '', -- subset of the letters W U B R G, e.g. "BR"
  is_banned boolean not null default false, -- shows the "Bannato" badge next to the commander on the public site
  is_new boolean not null default false, -- the "Nuovo" badge: first seen in a closed event within the month before
    -- the latest closed one; a derived cache, set only by the admin's syncAutoBadges. Added by migration 027.
  created_at timestamptz not null default now()
);

create table badges ( -- small icon + name a player can be tagged with (e.g. "Campione", trophy icon)
  id uuid primary key default gen_random_uuid(),
  name text not null unique, -- shown as the tooltip when hovering the icon next to a player's name
  -- Optional hover text of the badge icon next to player names (js/ui.js's badgeTooltipAttrs);
  -- when empty, the name is shown instead. Not used by badges.html, whose cards show the name
  -- plus a text generated from auto_rule. Added after the initial schema; on an existing DB:
  -- alter table badges add column description text;
  description text,
  -- Exactly one of these two is set: icon is a fixed emoji from the admin's
  -- pool, icon_url is a custom PNG/JPG/WEBP the admin uploaded to the
  -- "badge-icons" Supabase Storage bucket (see js/db.js's BadgeIcons and
  -- admin/js/badges-admin.js). The rendering side (js/players-page.js) just
  -- checks which one is present.
  icon text,
  icon_url text,
  -- Auto-assignment: null means this badge is manual-only (assignable via
  -- the two fixed dropdowns on the players form). A non-null rule instead
  -- computes who currently holds this badge from match/league data
  -- (js/auto-badges.js) — not live on every view, though: recomputed and
  -- cached into player_badges_auto (below) only when an event/league
  -- closes (admin/js/badges-sync.js), which is the only time the
  -- underlying data actually changes. Add new rule strings to the check
  -- constraint below as more are defined.
  auto_rule text,
  -- Higher wins when a player would qualify for more auto badges than
  -- there are slots (2). Manually assigned badges (badge1/badge2 on
  -- players) always display before any auto badge, regardless of this.
  priority integer not null default 0,
  created_at timestamptz not null default now(),
  constraint badges_icon_present check (icon is not null or icon_url is not null),
  -- Several rules were added after the initial schema; on an existing DB, replace the
  -- constraint (drop + add) with this same list rather than re-running this file.
  constraint badges_auto_rule_valid check (
    auto_rule is null or auto_rule in (
      'league_winner', 'top8_streak', 'league_rank_1', 'league_rank_2', 'league_rank_3',
      'highest_winrate', 'most_matches_played', 'most_commanders_played', 'completionist',
      'most_byes', 'most_drops', 'commander_loyalty', 'most_draws',
      'unbeaten_streak', 'highest_elo', 'giant_slayer'
    )
  )
);

create table players (
  id uuid primary key default gen_random_uuid(),
  name text not null,      -- duplicates allowed (homonyms)
  handle text,              -- optional disambiguator shown next to the name when it collides
  -- Up to 2 *manually* assigned badges, each its own nullable slot (not a
  -- join table) since the admin UI is literally two fixed dropdowns. A
  -- player can show up to 2 more on top of these, from badges.auto_rule —
  -- see player_badges_auto below, not stored on this row.
  badge1_id uuid,
  badge2_id uuid,
  -- The login account linked to this player (player_claims below): at most
  -- one each way. Written only by the admin (players_admin_update).
  user_id uuid unique references auth.users(id) on delete set null,
  endstep text, -- the player's endstep.cc username: set in the admin's Giocatori form or remembered by an
    -- "Importa da endstep" (admin/js/endstep-import.js), which finds the player by it. Migration 038.
  created_at timestamptz not null default now(),
  constraint players_badge1_id_fkey foreign key (badge1_id) references badges(id) on delete set null,
  constraint players_badge2_id_fkey foreign key (badge2_id) references badges(id) on delete set null,
  constraint players_badges_distinct check (badge1_id <> badge2_id)
);

-- One player per endstep username (case and outer spaces ignored). Migration 038.
create unique index players_endstep_unique on players (lower(btrim(endstep))) where endstep is not null;

create table leagues (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  is_open boolean not null default true, -- true while ongoing; the "current" league shown on the homepage
  no_points boolean not null default false, -- a series with no points leaderboard ("Serie Topdeck", or
    -- "Serie online" when is_online): same shape as a league (a bucket of events), listed alongside leagues,
    -- but never powers the homepage. Was is_topdeck until migration 034.
  is_online boolean not null default false, -- played online on endstep.cc (results entered by hand, like the
    -- live ones); its events' is_online follows it (events_online_from_league below). Migration 034.
  is_topdeck boolean generated always as (no_points) stored, -- the old name, a read-only copy for browsers
    -- still running scripts from before migration 034; to be dropped by a later migration.
  created_at timestamptz not null default now()
);

create table events (
  id uuid primary key default gen_random_uuid(),
  name text, -- optional for a Topdeck event: left blank, the public site shows the date as its title instead
  event_date date,
  start_time time, -- optional; shown alongside the date wherever it's displayed if set — also what lets a
    -- future event surface on the public Bacheca's "Prossimi eventi" card before it's actually been played
    -- (see events_public_read below)
  league_id uuid references leagues(id) on delete cascade, -- null = standalone event, not part of any league
  rounds integer not null default 1, -- number of turns/rounds, set manually by the admin
  is_open boolean not null default true, -- while open, the event's data is admin-only; closing it publishes it
  results_url text, -- optional link to the event's top decks on mtgtop8, shown as a small red "Top 8" pill next to
    -- the event name on the public site; editable any time, closed events included. http(s) only — it's
    -- rendered as a public link, so a javascript: URL must never get in.
    -- Added after the initial schema; on an existing DB (don't re-run this file, it wipes everything):
    --   alter table events add column results_url text
    --     constraint events_results_url_http check (results_url ~* '^https?://');
  decklists_url text, -- optional link to the event's decklists on Moxfield, shown as the white Moxfield-logo half
    -- of that same pill (or alone, as a round logo button, with no results_url). Same rules as results_url.
    -- Added after the initial schema; on an existing DB:
    --   alter table events add column decklists_url text
    --     constraint events_decklists_url_http check (decklists_url ~* '^https?://');
  created_at timestamptz not null default now(),
  first_closed_at timestamptz, -- set the first time it's closed (its "Risultati online" announcement made then —
    -- events_notify_first_close below); never again, however often it's reopened. Added by migration 022.
  is_external boolean not null default false, -- an event played somewhere else, only announced on the Bacheca:
    -- standalone, no entries / matches, never closed (events_external_* below). Added by migration 026.
  location text, -- an external event's "Località" (optional). Added by migration 026.
  venue text, -- an external event's "Sito" (optional): where in the town — a shop, a club; shown after the
    -- Località ("Milano - Il Labirinto"). Added by migration 031.
  is_online boolean not null default false, -- played online on endstep.cc: a league event's always its
    -- league's (events_online_from_league below), a standalone one's set in the admin. Shown for now only on
    -- the Bacheca's timeline, Leghe & Eventi, its league's and its own page (js/db.js leaves it out of the
    -- rest). Added by migration 034.
  endstep_url text, -- an online event's link to its event on endstep.cc (optional, set in the admin only for an
    -- online one), in the event's "Liste" menu with the other two links. Same rules as results_url. Added by
    -- migration 036.
  top8_after integer, -- the top 8 (quarterfinals, semifinals, final between the Swiss top 8): how many Swiss
    -- rounds come before it, the rounds after them its stages (js/leaderboard.js top8Stage); null = no top 8.
    -- Set by the admin's "+ Top 8" tab. Added by migration 045. No split column: a closed event whose top 8
    -- has no final won counts as split at its last stage (top8SplitPlayers; migration 046 dropped top8_split).
  constraint events_unique_name_per_league unique (league_id, name), -- same name OK across leagues, not within one
  constraint events_external_standalone check (not is_external or league_id is null),
  constraint events_external_open check (not is_external or is_open),
  constraint events_external_not_online check (not (is_external and is_online)),
  constraint events_results_url_http check (results_url ~* '^https?://'),
  constraint events_decklists_url_http check (decklists_url ~* '^https?://'),
  constraint events_endstep_url_http check (endstep_url ~* '^https?://'),
  constraint events_top8_after_valid check (top8_after is null or (top8_after >= 1 and top8_after < rounds))
);

-- Postgres treats every NULL as distinct for a plain unique constraint, so
-- events_unique_name_per_league above doesn't actually stop two standalone
-- (league_id is null) events from sharing a name — this partial index covers
-- that case specifically, for the ordinary ones. An external event only
-- needs to differ from the other external ones in name, date, Località or
-- Sito (the same "Qualifier" in two towns, or on two dates; empty values
-- equal). Both since migration 031 (before: every standalone name unique).
create unique index events_unique_standalone_name on events (name) where league_id is null and not is_external;
create unique index events_unique_external on events (name, event_date, location, venue) nulls not distinct where is_external;

create table event_entries ( -- a player's commander(s) + archetype for one event
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references events(id) on delete cascade,
  player_id uuid not null references players(id) on delete restrict,
  commander_id uuid not null,
  partner_commander_id uuid, -- optional partner/background commander; entry reads as "Commander / Partner"
  archetype deck_archetype, -- empty only for an entry imported from endstep (migration 038: endstep
    -- doesn't know it), until the admin sets it; the admin's form requires it for a live event
  bonus_points integer not null default 0, -- manual one-off league-point adjustment (e.g. a special-tournament bonus)
  manual_rank integer, -- admin override for this player's place within their tied-on-points group in the
    -- event standings (lower = better); null everywhere the computed MTG tiebreakers are left as-is
  created_at timestamptz not null default now(),
  constraint event_entries_commander_id_fkey foreign key (commander_id) references commanders(id) on delete restrict,
  constraint event_entries_partner_commander_id_fkey foreign key (partner_commander_id) references commanders(id) on delete restrict,
  constraint event_entries_partner_distinct check (partner_commander_id is null or partner_commander_id <> commander_id),
  constraint event_entries_one_per_player unique (event_id, player_id)
);

create table player_badges_auto ( -- precomputed badges.auto_rule assignments — see admin/js/badges-sync.js.
    -- Recomputed and fully replaced (delete-all then reinsert) whenever an
    -- event or league is closed in the admin, rather than live-computed on
    -- every page view (js/auto-badges.js's own computation is expensive:
    -- several rules independently re-fetch overlapping match/event data).
    -- No id/created_at — this is pure derived cache, not a record of anything.
  player_id uuid not null references players(id) on delete cascade,
  badge_id uuid not null references badges(id) on delete cascade,
  primary key (player_id, badge_id)
);

create table matches ( -- one round pairing between two players, scored as a best-of-3 game count
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references events(id) on delete cascade,
  round integer not null default 1,
  player1_id uuid not null,
  player2_id uuid, -- null = a bye (is_drop false) or a drop (is_drop true) — player1 has no opponent this round
  player1_wins integer not null default 0,
  draws integer not null default 0,
  player2_wins integer not null default 0,
  -- player1 left the event as of this round: not a win, loss, or game played,
  -- excluded from every leaderboard/winrate calculation — kept only as a
  -- record so the round history shows it and the admin form stops offering
  -- that player in later rounds of the same event. Mutually exclusive with a
  -- bye (player2_id null with is_drop false).
  is_drop boolean not null default false,
  created_at timestamptz not null default now(),
  constraint matches_player1_id_fkey foreign key (player1_id) references players(id) on delete restrict,
  constraint matches_player2_id_fkey foreign key (player2_id) references players(id) on delete restrict,
  constraint matches_players_distinct check (player1_id <> player2_id),
  -- 0-0-0 is valid (no games played, e.g. an intentional draw) and scores
  -- as a draw. Loosened from "between 1 and 3" after the initial schema; on
  -- an existing DB (don't re-run this file, it wipes everything):
  --   alter table matches drop constraint matches_score_valid;
  --   alter table matches add constraint matches_score_valid check (
  --     player1_wins >= 0 and draws >= 0 and player2_wins >= 0
  --     and (player1_wins + draws + player2_wins) <= 3);
  -- A best-of-3 also means at most 2 wins each (migration 025).
  constraint matches_score_valid check (
    player1_wins >= 0 and draws >= 0 and player2_wins >= 0
    and player1_wins <= 2 and player2_wins <= 2
    and (player1_wins + draws + player2_wins) <= 3
  )
);

-- At most one open league of each kind — live league, Serie Topdeck (live,
-- no points), online league, Serie online (online, no points) — but one of
-- each may be open together. A partial unique index on (no_points,
-- is_online), scoped to the open rows, gives exactly that. The app closes
-- whatever else is open *of that same kind* before opening one, but this is
-- the actual guarantee. (On is_topdeck alone until migration 034.)
create unique index leagues_only_one_open_idx on leagues (no_points, is_online) where is_open;

create index events_league_id_idx on events (league_id);
create index event_entries_event_id_idx on event_entries (event_id);
create index event_entries_commander_id_idx on event_entries (commander_id);
create index event_entries_partner_commander_id_idx on event_entries (partner_commander_id);
create index matches_event_id_idx on matches (event_id);

-- Deletion rules for published data. Players and commanders are already
-- undeletable while any entry/match references them (the ON DELETE RESTRICT
-- foreign keys above), closed events included. A league, though, would
-- cascade its events away with it (events.league_id ON DELETE CASCADE) —
-- silently wiping published results — so deleting one is refused while it
-- has any closed event; its open (unpublished) events still cascade as
-- before. The admin also checks this up front for a clearer message
-- (admin/js/leagues-admin.js). Added after the initial schema; on an
-- existing DB, run just this function + trigger (don't re-run this file,
-- it wipes everything).
create or replace function leagues_block_delete_with_closed_events() returns trigger
language plpgsql as $$
begin
  if exists (select 1 from events where league_id = old.id and not is_open) then
    raise exception 'La lega ha eventi chiusi e non può essere eliminata.';
  end if;
  return old;
end;
$$;

create trigger leagues_block_delete_with_closed_events
  before delete on leagues
  for each row execute function leagues_block_delete_with_closed_events();

-- A league event's is_online is always its league's (migration 034): set on
-- every insert and league change, whatever the admin sent...
create or replace function events_online_from_league() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.league_id is not null then
    select is_online into new.is_online from leagues where id = new.league_id;
  end if;
  return new;
end;
$$;

create trigger events_online_from_league
  before insert or update of league_id, is_online on events
  for each row execute function events_online_from_league();

-- ...and passed on to its events when the league's own flag changes.
create or replace function leagues_online_to_events() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update events set is_online = new.is_online where league_id = new.id and is_online <> new.is_online;
  return new;
end;
$$;

create trigger leagues_online_to_events
  after update of is_online on leagues
  for each row when (old.is_online is distinct from new.is_online)
  execute function leagues_online_to_events();

-- "Importa da endstep" (admin/js/endstep-import.js): an open online event's
-- entries and matches replaced in one transaction (all or nothing), admin
-- only; an archetype or a league bonus already set for a player is kept
-- (the import has none). p_entries: [{ player_id, commander_id,
-- partner_commander_id, manual_rank }]; p_matches: [{ round, player1_id,
-- player2_id, player1_wins, draws, player2_wins, is_drop }] (is_drop: the
-- drops, false when not given — migration 039). Migration 038.
create or replace function replace_event_results(
  p_event_id uuid, p_rounds integer, p_entries jsonb, p_matches jsonb
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'not allowed';
  end if;
  if not exists (select 1 from events where id = p_event_id and is_online and is_open) then
    raise exception 'the event must be online and open';
  end if;

  create temp table replace_event_results_kept on commit drop as
    select player_id, archetype, bonus_points from event_entries where event_id = p_event_id;

  delete from matches where event_id = p_event_id;
  delete from event_entries where event_id = p_event_id;

  insert into event_entries (event_id, player_id, commander_id, partner_commander_id, archetype, bonus_points, manual_rank)
  select p_event_id, (e->>'player_id')::uuid, (e->>'commander_id')::uuid, (e->>'partner_commander_id')::uuid,
    k.archetype, coalesce(k.bonus_points, 0), (e->>'manual_rank')::integer
  from jsonb_array_elements(p_entries) e
  left join replace_event_results_kept k on k.player_id = (e->>'player_id')::uuid;

  insert into matches (event_id, round, player1_id, player2_id, player1_wins, draws, player2_wins, is_drop)
  select p_event_id, (m->>'round')::integer, (m->>'player1_id')::uuid, (m->>'player2_id')::uuid,
    (m->>'player1_wins')::integer, (m->>'draws')::integer, (m->>'player2_wins')::integer,
    coalesce((m->>'is_drop')::boolean, false)
  from jsonb_array_elements(p_matches) m;

  -- The rounds replaced: no top 8 any more (migration 045).
  update events set rounds = greatest(coalesce(p_rounds, 1), 1), top8_after = null where id = p_event_id;
end;
$$;

revoke all on function replace_event_results(uuid, integer, jsonb, jsonb) from public, anon;
grant execute on function replace_event_results(uuid, integer, jsonb, jsonb) to authenticated;

-- Every event's first close makes a "Novità" of its own (js/header-news.js):
-- "Risultati online: <event>", linked to it (announcements.event_id, shown
-- only while the event is closed — announcements_public_read below), gone
-- after 5 days (expires_on: the closing day + 4; the nightly cron job below
-- deletes it). Stamped on events.first_closed_at, so reopening and closing
-- again never makes another. Added by migration 022.
alter table announcements add column event_id uuid unique references events(id) on delete cascade;

create or replace function events_notify_first_close() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  label text;
  league_name text;
begin
  if old.is_open and not new.is_open and new.first_closed_at is null then
    new.first_closed_at := now();
    select name into league_name from leagues where id = new.league_id;
    -- A Topdeck event can have no name: its date instead, as on the site.
    label := coalesce(nullif(trim(new.name), ''), to_char(new.event_date, 'DD/MM/YYYY'), 'Evento');
    insert into announcements (title, body, event_id, expires_on)
    values (
      'Risultati online: ' || label,
      concat_ws(' · ', league_name, to_char(new.event_date, 'DD/MM/YYYY')),
      new.id,
      current_date + 4
    )
    on conflict (event_id) do nothing;
  end if;
  return new;
end;
$$;

create trigger events_notify_first_close
  before update of is_open on events
  for each row execute function events_notify_first_close();

-- A league's total event count, open and closed alike — the X in the league
-- score's best-(X−1)-results rule (js/leaderboard.js's computeLeaguePoints).
-- events_public_read below hides an open event from anonymous visitors once
-- its date has passed (played, not yet closed), so counting visible rows on
-- the public site would come up short; security definer lets this count
-- every row while exposing nothing but the number itself. Added after the
-- initial schema; on an existing DB, run just this function + grant (don't
-- re-run this file, it wipes everything).
create or replace function league_event_count(p_league_id uuid) returns integer
language sql stable security definer set search_path = public as $$
  select count(*)::integer from events where league_id = p_league_id;
$$;

grant execute on function league_event_count(uuid) to anon, authenticated;

-- The events whose day has passed but that the admin hasn't closed yet, for
-- the Bacheca's timeline ("Risultati in arrivo", "Invia lista" — migration
-- 051): events_public_read hides them from visitors, so this hands out only
-- name, date, time, online or not and the league's name — never entries,
-- matches or results. External events left out; "today" is Rome's.
create or replace function pending_events()
returns table (
  id uuid,
  name text,
  event_date date,
  start_time time,
  is_online boolean,
  league_name text
)
language sql stable security definer set search_path = public as $$
  select e.id, e.name, e.event_date, e.start_time, e.is_online, l.name
  from events e
  left join leagues l on l.id = e.league_id
  where e.is_open
    and not e.is_external
    and e.event_date < (now() at time zone 'Europe/Rome')::date
  order by e.event_date, e.start_time nulls last, e.id;
$$;

grant execute on function pending_events() to anon, authenticated;

-- Cached final standings of every closed event, one row per player per
-- event — a pure derived cache like player_badges_auto: recomputed from the
-- matches (js/leaderboard.js's computeEventLeaderboard, same tiebreakers as
-- event.html) and fully replaced by admin/js/badges-sync.js on every
-- event/league/badge change. Lets player.html show a player's position in
-- each event from their own few rows instead of downloading every attended
-- event's full entries + matches. Added after the initial schema; on an
-- existing DB, run just this block (don't re-run this file, it wipes
-- everything). Public read gated to closed events, same as event_entries.
create table event_standings (
  event_id uuid not null references events(id) on delete cascade,
  player_id uuid not null references players(id) on delete cascade,
  position integer not null, -- 1 = winner
  points integer not null,   -- match points: 3 win / 1 draw / 0 loss
  wins integer not null,
  draws integer not null,
  losses integer not null,
  elo_before integer,        -- the player's Elo at the event's start (migration 049; null: no rated match in it)
  elo_after integer,         -- ... and at its end
  best_win_elo integer,      -- the highest Elo (at the time) among the opponents beaten in it (null: no win)
  best_win_opponent uuid references players(id) on delete set null, -- ... that opponent
  primary key (event_id, player_id)
);

create index event_standings_player_idx on event_standings (player_id);

alter table event_standings enable row level security;
create policy "event_standings_admin_insert" on event_standings for insert with check (is_admin());
create policy "event_standings_admin_update" on event_standings for update using (is_admin());
create policy "event_standings_admin_delete" on event_standings for delete using (is_admin());
create policy "event_standings_public_read" on event_standings for select
  using (
    is_admin()
    or exists (select 1 from events e where e.id = event_standings.event_id and e.is_open = false)
  );

-- Player progress, the numbers behind the player card's cosmetics (events
-- played, matches won, top 8s in events of 20+ players, distinct commander
-- pairs, names of the real leagues won) — a pure derived cache like
-- event_standings: computed by js/card-progress.js and fully replaced by
-- admin/js/badges-sync.js on every event/league/badge change. Public read
-- (it only summarises public results). migration 011. Also each player's
-- Elo rating (js/elo.js, the same sync; migration 035): now and at the start
-- of their latest event, null with no rated match.
create table player_progress (
  player_id uuid primary key references players(id) on delete cascade,
  events_played integer not null default 0,
  matches_won integer not null default 0,
  big_top8s integer not null default 0,   -- top 8s in events with 20+ players
  commanders integer not null default 0,  -- distinct commander + partner pairs
  leagues_won text[] not null default '{}', -- names of the real leagues won
  elo integer,                            -- Elo rating now (migration 035)
  elo_before integer                      -- ... at the start of their latest event
);

alter table player_progress enable row level security;
create policy "player_progress_admin_insert" on player_progress for insert with check (is_admin());
create policy "player_progress_admin_update" on player_progress for update using (is_admin());
create policy "player_progress_admin_delete" on player_progress for delete using (is_admin());
create policy "player_progress_public_read" on player_progress for select using (true);

-- Nightly cleanup of expired announcements (pg_cron): deletes every row
-- whose expires_on is before today, at 03:15 UTC — the night after its last
-- day, by which time the Bacheca has already stopped showing it (js/db.js's
-- Announcements.listActive hides it from local midnight). Added after the
-- initial schema, already scheduled on the live DB; to stop it:
-- select cron.unschedule('delete-expired-announcements');
create extension if not exists pg_cron;

select cron.schedule(
  'delete-expired-announcements',
  '15 3 * * *',
  $$delete from announcements where expires_on < current_date$$
);

-- Nightly cleanup of past external events (pg_cron): every external event
-- whose day is over (event_date before today), at 03:20 UTC — they're only
-- announced on the Bacheca, with nothing of their own to keep (no entries /
-- matches). One without a date stays. Added by migration 030; to stop it:
-- select cron.unschedule('delete-past-external-events');
select cron.schedule(
  'delete-past-external-events',
  '20 3 * * *',
  $$delete from events where is_external and event_date < current_date$$
);

-- ---------------------------------------------------------------------------
-- Row Level Security: public read (with the open/closed publishing rule
-- below), admin-only write. "Admin" = is_admin() (listed in the admins
-- table above), not just signed in: players can sign up and sign in too,
-- and get no write access from that alone.
--
-- Publishing rule: a league is visible whether it's open or closed (an
-- ongoing league still shows on the public site). An *event*'s data
-- (its entries and matches) is only visible to everyone else once the
-- event itself is closed — admins always see everything, open or closed,
-- so they can keep editing it before publishing.
-- ---------------------------------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array['announcements', 'commanders', 'players', 'badges', 'leagues', 'events', 'event_entries', 'matches', 'player_badges_auto']
  loop
    execute format('alter table %I enable row level security;', t);
    execute format('create policy "%I_admin_insert" on %I for insert with check (is_admin());', t, t);
    execute format('create policy "%I_admin_update" on %I for update using (is_admin());', t, t);
    execute format('create policy "%I_admin_delete" on %I for delete using (is_admin());', t, t);
  end loop;
end $$;

-- An event's own announcement (migration 022) only while the event is closed.
create policy "announcements_public_read" on announcements for select
  using (
    event_id is null
    or exists (select 1 from events e where e.id = announcements.event_id and not e.is_open)
  );
create policy "commanders_public_read" on commanders for select using (true);
create policy "players_public_read" on players for select using (true);
create policy "badges_public_read" on badges for select using (true);
create policy "leagues_public_read" on leagues for select using (true);

-- A closed event is fully published as usual; an open one is also readable
-- once its own date is today or later, so it can surface as a bare
-- date/time/name "save the date" preview on the public Bacheca before it's
-- actually been played — event_entries/matches stay gated to is_open =
-- false regardless (see below), so no results ever leak early this way.
-- An external event (migration 026) whatever its date: the Bacheca shows
-- the past ones too (with their links); it's never closed.
create policy "events_public_read" on events for select
  using (is_open = false or event_date >= current_date or is_external or is_admin());

create policy "event_entries_public_read" on event_entries for select
  using (
    is_admin()
    or exists (select 1 from events e where e.id = event_entries.event_id and e.is_open = false)
  );

create policy "matches_public_read" on matches for select
  using (
    is_admin()
    or exists (select 1 from events e where e.id = matches.event_id and e.is_open = false)
  );

create policy "player_badges_auto_public_read" on player_badges_auto for select using (true);

-- ---------------------------------------------------------------------------
-- Player login: an account asks to be linked to a player (players.user_id),
-- the admin approves or rejects. Pending requests live here — at most one
-- per account and one per player. Users read only their own and write only
-- through the two functions below, which check every rule first. Added by
-- migration 002.
-- ---------------------------------------------------------------------------

create table player_claims (
  user_id uuid primary key references auth.users(id) on delete cascade,
  player_id uuid not null unique references players(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table player_claims enable row level security;

create policy "player_claims_read_own" on player_claims for select
  using (user_id = auth.uid() or is_admin());

create policy "player_claims_admin_delete" on player_claims for delete
  using (is_admin());

-- Errors are codes js/account-page.js translates: not_signed_in,
-- already_linked, request_pending, player_not_found, player_taken,
-- player_requested.
create or replace function request_player_claim(p_player_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'not_signed_in';
  end if;
  if exists (select 1 from players where user_id = uid) then
    raise exception 'already_linked';
  end if;
  if exists (select 1 from player_claims where user_id = uid) then
    raise exception 'request_pending';
  end if;
  if not exists (select 1 from players where id = p_player_id) then
    raise exception 'player_not_found';
  end if;
  if exists (select 1 from players where id = p_player_id and user_id is not null) then
    raise exception 'player_taken';
  end if;
  if exists (select 1 from player_claims where player_id = p_player_id) then
    raise exception 'player_requested';
  end if;
  insert into player_claims (user_id, player_id) values (uid, p_player_id);
exception
  when unique_violation then
    raise exception 'player_requested';
end $$;

create or replace function cancel_player_claim() returns void
language sql security definer set search_path = public as $$
  delete from player_claims where user_id = auth.uid();
$$;

revoke execute on function request_player_claim(uuid) from public, anon;
revoke execute on function cancel_player_claim() from public, anon;
grant execute on function request_player_claim(uuid) to authenticated;
grant execute on function cancel_player_claim() to authenticated;

-- ---------------------------------------------------------------------------
-- Player login: the admin's user management (admin "Utenti" tab). Login
-- accounts live in auth.users, out of the API's reach, so it's all these
-- admin-only functions — each checks is_admin() first and raises not_admin
-- otherwise. Errors are codes admin/js/users-admin.js translates. Added by
-- migration 003.
-- ---------------------------------------------------------------------------

-- Each signed-in account's last visit to the site (admin_list_users()'s
-- last_seen_at, the Utenti tab's "Ultimo accesso"). Added by
-- migration 020.
create table user_activity (
  user_id uuid primary key references auth.users(id) on delete cascade,
  last_seen_at timestamptz not null default now()
);

-- No policies: nobody reads or writes it directly — touch_last_seen() below
-- writes the caller's own row, admin_list_users() reads it for the admin.
alter table user_activity enable row level security;

-- The signed-in caller was just on the site: their row's time set to now.
create or replace function touch_last_seen() returns void
language sql volatile security definer set search_path = public as $$
  insert into user_activity (user_id, last_seen_at)
  select auth.uid(), now()
  where auth.uid() is not null
  on conflict (user_id) do update set last_seen_at = excluded.last_seen_at;
$$;

revoke execute on function touch_last_seen() from public, anon;
grant execute on function touch_last_seen() to authenticated;

-- Every account: sign-in method(s), dates (and the last visit,
-- user_activity), admin/blocked, linked player, pending request. Newest
-- accounts first.
create or replace function admin_list_users()
returns table (
  user_id uuid,
  email text,
  providers text,
  created_at timestamptz,
  last_sign_in_at timestamptz,
  last_seen_at timestamptz,
  is_admin boolean,
  is_blocked boolean,
  player_id uuid,
  player_name text,
  player_handle text,
  claim_player_id uuid,
  claim_player_name text,
  claim_player_handle text,
  claim_created_at timestamptz
)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
-- (The output columns above share names with table columns — user_id,
-- created_at, … — inside the query, a bare name means the table's column.)
begin
  if not is_admin() then
    raise exception 'not_admin';
  end if;
  return query
    select
      u.id,
      u.email::text,
      coalesce((select string_agg(p, ', ') from jsonb_array_elements_text(u.raw_app_meta_data -> 'providers') p), ''),
      u.created_at,
      u.last_sign_in_at,
      act.last_seen_at,
      exists (select 1 from admins a where a.user_id = u.id),
      coalesce(u.banned_until > now(), false),
      lp.id,
      lp.name,
      lp.handle,
      cp.id,
      cp.name,
      cp.handle,
      c.created_at
    from auth.users u
    left join user_activity act on act.user_id = u.id
    left join players lp on lp.user_id = u.id
    left join player_claims c on c.user_id = u.id
    left join players cp on cp.id = c.player_id
    order by u.created_at desc;
end $$;

-- Approves an account's pending request: links it to the requested player,
-- removing that player's link to any other account and this account's link
-- to any other player (one each way) — and gives it a default card if it
-- has none (give_default_card, below with profiles; migration 028).
create or replace function admin_approve_claim(p_user_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_player_id uuid;
begin
  if not is_admin() then
    raise exception 'not_admin';
  end if;
  select player_id into v_player_id from player_claims where user_id = p_user_id;
  if v_player_id is null then
    raise exception 'claim_not_found';
  end if;
  delete from player_claims where user_id = p_user_id;
  update players set user_id = null where user_id = p_user_id or id = v_player_id;
  update players set user_id = p_user_id where id = v_player_id;
  perform give_default_card(p_user_id, v_player_id);
end $$;

create or replace function admin_reject_claim(p_user_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'not_admin';
  end if;
  delete from player_claims where user_id = p_user_id;
end $$;

-- Links an account to a player directly (p_player_id), or unlinks it
-- (p_player_id null). Moving a player away from another account is allowed:
-- the admin can change any link at any time. Any pending request of this
-- account, or for this player, is dropped — it's been decided.
create or replace function admin_set_user_player(p_user_id uuid, p_player_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'not_admin';
  end if;
  if not exists (select 1 from auth.users where id = p_user_id) then
    raise exception 'user_not_found';
  end if;
  if p_player_id is not null and not exists (select 1 from players where id = p_player_id) then
    raise exception 'player_not_found';
  end if;
  delete from player_claims where user_id = p_user_id or player_id = p_player_id;
  update players set user_id = null where user_id = p_user_id or id = p_player_id;
  if p_player_id is not null then
    update players set user_id = p_user_id where id = p_player_id;
    perform give_default_card(p_user_id, p_player_id);
  end if;
end $$;

-- Blocks (or unblocks) an account. Blocked = Supabase Auth's own ban date,
-- set far in the future: no new sign-in, no session renewal. Its saved
-- sessions are also deleted, so it's signed out at the latest when its
-- current access token expires (up to an hour).
create or replace function admin_set_user_blocked(p_user_id uuid, p_blocked boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'not_admin';
  end if;
  if exists (select 1 from admins where user_id = p_user_id) then
    raise exception 'admin_account';
  end if;
  update auth.users
    set banned_until = case when p_blocked then now() + interval '100 years' else null end
    where id = p_user_id;
  if not found then
    raise exception 'user_not_found';
  end if;
  if p_blocked then
    delete from auth.sessions where user_id = p_user_id;
  end if;
end $$;

-- Deletes an account for good. Its player stays (results are the player's,
-- not the account's) and is just unlinked; its pending request goes with it.
create or replace function admin_delete_user(p_user_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'not_admin';
  end if;
  if exists (select 1 from admins where user_id = p_user_id) then
    raise exception 'admin_account';
  end if;
  delete from auth.users where id = p_user_id;
  if not found then
    raise exception 'user_not_found';
  end if;
end $$;

-- Signed-in accounts only (each function also checks is_admin() itself).
revoke execute on function admin_list_users() from public, anon;
revoke execute on function admin_approve_claim(uuid) from public, anon;
revoke execute on function admin_reject_claim(uuid) from public, anon;
revoke execute on function admin_set_user_player(uuid, uuid) from public, anon;
revoke execute on function admin_set_user_blocked(uuid, boolean) from public, anon;
revoke execute on function admin_delete_user(uuid) from public, anon;
grant execute on function admin_list_users() to authenticated;
grant execute on function admin_approve_claim(uuid) to authenticated;
grant execute on function admin_reject_claim(uuid) to authenticated;
grant execute on function admin_set_user_player(uuid, uuid) to authenticated;
grant execute on function admin_set_user_blocked(uuid, boolean) to authenticated;
grant execute on function admin_delete_user(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Player login: each account's own profile (account.html, "Profilo") — one
-- row per account, not per player, so it's there before any player claim is
-- approved and stays with the person if the admin moves the link. Only its
-- owner writes it; the owner and the admin read it. Added by
-- migration 004.
-- ---------------------------------------------------------------------------

create table profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  -- One line, at most 50 characters, since migration 012
  -- (140 since 006, 500 before).
  description text check (char_length(description) <= 50 and description !~ '[\r\n]'),
  -- Favourite colors as a WUBRG-ordered string ('' = none, 'UB', 'WUBRG'…);
  -- the check allows only that order, each color at most once.
  fav_colors text not null default '' check (fav_colors ~ '^W?U?B?R?G?$'),
  fav_commander_id uuid references commanders(id) on delete set null,
  -- The card whose art is the card's background (any Magic card, by name —
  -- looked up on Scryfall), since migration 014;
  -- fav_commander_id above is the older favourite commander, no longer
  -- written (cleared on save), only a fallback for cards saved before 014.
  fav_card text check (char_length(fav_card) between 1 and 200),
  -- Which printing's art (a Scryfall card id), picked on account.html's
  -- "Versione"; null = Scryfall's default printing of fav_card. Added by
  -- migration 015.
  fav_card_print uuid,
  -- (fav_archetype, the favourite archetype, dropped by
  -- migration 013.)
  -- Whether the player card shows the Google picture (false: the initial).
  -- Added by migration 005.
  show_avatar boolean not null default true,
  -- Whether the card is shown on the player's page (public_player_card()
  -- below). Added by migration 007.
  show_on_player_page boolean not null default true,
  -- The owner's usernames, shown as links on the card (the site builds the
  -- links). Added by migration 010; endstep (endstep.cc) by 032.
  instagram text check (instagram ~ '^[A-Za-z0-9._]{1,30}$'),
  moxfield text check (moxfield ~ '^[A-Za-z0-9_-]{1,40}$'),
  archidekt text check (archidekt ~ '^[A-Za-z0-9_.-]{1,40}$'),
  endstep text check (endstep ~ '^[A-Za-z0-9_.-]{1,40}$'),
  updated_at timestamptz not null default now()
);

alter table profiles enable row level security;

create policy "profiles_read_own" on profiles for select
  using (user_id = auth.uid() or is_admin());

create policy "profiles_insert_own" on profiles for insert
  with check (user_id = auth.uid());

create policy "profiles_update_own" on profiles for update
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- A default card for an account just linked to its player (called by
-- admin_approve_claim / admin_set_user_player), if it has none: the
-- background is the player's most played commander (closed events, either
-- seat; ties: the most recently played, then by name), no photo, shown on
-- the player's page. Set once, never recomputed — from then on an ordinary
-- card. None for a player with no results. Added by migration 028 (which
-- also gave one to the accounts already linked).
create or replace function give_default_card(p_user_id uuid, p_player_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_name text;
begin
  if exists (select 1 from profiles where user_id = p_user_id) then
    return;
  end if;
  select c.name into v_name
  from (
    select ee.commander_id as commander_id, e.event_date
    from event_entries ee join events e on e.id = ee.event_id
    where ee.player_id = p_player_id and not e.is_open
    union all
    select ee.partner_commander_id, e.event_date
    from event_entries ee join events e on e.id = ee.event_id
    where ee.player_id = p_player_id and not e.is_open and ee.partner_commander_id is not null
  ) played
  join commanders c on c.id = played.commander_id
  group by c.id, c.name
  order by count(*) desc, max(played.event_date) desc nulls last, c.name
  limit 1;
  if v_name is null then
    return;
  end if;
  insert into profiles (user_id, fav_card, show_avatar)
  values (p_user_id, v_name, false)
  on conflict (user_id) do nothing;
end $$;

-- Only for the functions below (they run as its owner), never called directly.
revoke execute on function give_default_card(uuid, uuid) from public, anon, authenticated;

-- The card of the account linked to a player, for everyone (player.html) —
-- profiles itself stays private. Nothing when the player isn't linked, the
-- account never saved its card (no profiles row before the first save), its
-- owner hides it, or the account is blocked. The Google picture only when
-- shown on the card; has_picture tells "hidden by the owner" (no circle)
-- from "no Google picture" (the initial). Added by
-- migration 007; the card's links since
-- 010; no archetype since 013; commander_name is the background card's
-- name since 014 (fav_card, else the old favourite commander's), with its
-- printing (card_print) since 015, endstep since 032; the picture from the
-- Google identity (set by Google, not editable by its user like the
-- metadata), only a Google picture address, since 044.
create or replace function public_player_card(p_player_id uuid)
returns table (
  description text,
  fav_colors text,
  show_avatar boolean,
  has_picture boolean,
  avatar_url text,
  commander_name text,
  card_print uuid,
  instagram text,
  moxfield text,
  archidekt text,
  endstep text
)
language sql stable security definer set search_path = public as $$
  select
    pr.description,
    pr.fav_colors,
    pr.show_avatar,
    g.avatar_url is not null,
    case when pr.show_avatar then g.avatar_url end,
    coalesce(pr.fav_card, c.name),
    -- Only with the card it belongs to (not with an old favourite commander).
    case when pr.fav_card is not null then pr.fav_card_print end,
    pr.instagram,
    pr.moxfield,
    pr.archidekt,
    pr.endstep
  from players p
  join profiles pr on pr.user_id = p.user_id
  join auth.users u on u.id = p.user_id
  left join commanders c on c.id = pr.fav_commander_id
  -- The Google picture: set by Google, and only one of its addresses.
  left join lateral (
    select i.identity_data ->> 'avatar_url' as avatar_url
    from auth.identities i
    where i.user_id = u.id
      and i.provider = 'google'
      and i.identity_data ->> 'avatar_url' ~ '^https://lh[0-9]+\.googleusercontent\.com/'
    limit 1
  ) g on true
  where p.id = p_player_id
    and pr.show_on_player_page
    and not coalesce(u.banned_until > now(), false);
$$;

grant execute on function public_player_card(uuid) to anon, authenticated;

-- Every linked player's card at once (Giocatori): public_player_card() for
-- each. Ordered, so an unchanged answer stays the same (sw.js compares it
-- with its stored copy). Added by migration 052.
create or replace function public_player_cards()
returns table (
  player_id uuid,
  description text,
  fav_colors text,
  show_avatar boolean,
  has_picture boolean,
  avatar_url text,
  commander_name text,
  card_print uuid,
  instagram text,
  moxfield text,
  archidekt text,
  endstep text
)
language sql stable set search_path = public as $$
  select p.id, c.*
  from players p
  cross join lateral public_player_card(p.id) c
  where p.user_id is not null
  order by p.id;
$$;

grant execute on function public_player_cards() to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Player login: a user deletes their own login account (account.html). Its
-- profile and pending request go with it, its player is unlinked (and kept).
-- Not for admin accounts. Added by
-- migration 006.
-- ---------------------------------------------------------------------------

-- Errors are codes js/account-page.js translates: not_signed_in, admin_account.
create or replace function delete_my_account() returns void
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'not_signed_in';
  end if;
  if is_admin() then
    raise exception 'admin_account';
  end if;
  delete from auth.users where id = uid;
end $$;

revoke execute on function delete_my_account() from public, anon;
grant execute on function delete_my_account() to authenticated;

-- ---------------------------------------------------------------------------
-- Decklists sent by email (account.html → the send-decklist Edge Function):
-- only *that* a player sent one for an event, never the list — up to two
-- per player and event (attempt 1, 2; 009); the admin deletes a row to allow
-- another. Written only by the function (service role). Added by
-- migration 008.
-- ---------------------------------------------------------------------------

create table decklist_submissions (
  player_id uuid not null references players(id) on delete cascade,
  event_id uuid not null references events(id) on delete cascade,
  -- The account that sent it (the link can move to another account later).
  user_id uuid references auth.users(id) on delete set null,
  sent_at timestamptz not null default now(),
  -- 1st or 2nd send for that event (migration 009).
  attempt smallint not null default 1 check (attempt between 1 and 2),
  primary key (player_id, event_id, attempt)
);

alter table decklist_submissions enable row level security;

create policy "decklist_submissions_read_own" on decklist_submissions for select
  using (
    is_admin()
    or exists (select 1 from players p where p.id = decklist_submissions.player_id and p.user_id = auth.uid())
  );

create policy "decklist_submissions_admin_delete" on decklist_submissions for delete
  using (is_admin());

-- The events a decklist can be sent for: the 2 next (today's included) and
-- the 2 last, by Piacenza's date, open or closed — never an external or
-- online one. account.html offers these (js/db.js's Decklists.events) and
-- the send-decklist function accepts only these. Security definer: an open
-- event whose date has passed (results not entered yet) is hidden by
-- events' RLS. Added by migration 048.
create or replace function decklist_events()
returns table (
  id uuid,
  name text,
  event_date date,
  league_name text,
  upcoming boolean
)
language sql stable security definer set search_path = public as $$
  with today as (select (now() at time zone 'Europe/Rome')::date as d),
  pool as (
    select e.* from events e
    where not e.is_external and not e.is_online
  ),
  picked as (
    (select p.*, true as upcoming from pool p, today t
      where p.event_date >= t.d order by p.event_date, p.created_at, p.id limit 2)
    union all
    (select p.*, false as upcoming from pool p, today t
      where p.event_date < t.d order by p.event_date desc, p.created_at desc, p.id limit 2)
  )
  select p.id, p.name, p.event_date, l.name, p.upcoming
  from picked p
  left join leagues l on l.id = p.league_id
  order by p.upcoming desc, case when p.upcoming then p.event_date end, p.event_date desc;
$$;

revoke execute on function decklist_events() from public, anon;
grant execute on function decklist_events() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Settings remembered per account — the site's theme ('light', 'dark' or
-- 'system'), picked from the footer's theme button (js/theme.js), and the
-- vibration switch (js/haptics-toggle.js, Android phones). null = never
-- chosen (the browser's own choice stays). Private: each account its own
-- row. Not a profiles column: a profiles row means "has a player card"
-- (saved, or the default one given at linking — give_default_card).
-- Added by migration 019; haptics, and theme
-- nullable, by 024_haptics_setting.sql.
-- ---------------------------------------------------------------------------

create table user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  theme text check (theme in ('light', 'dark', 'system')),
  haptics boolean,
  -- The site's language (js/language.js), null = never chosen (Italian).
  -- Added by migration 033.
  language text check (language in ('it', 'en')),
  updated_at timestamptz not null default now()
);

alter table user_settings enable row level security;

create policy "user_settings_read_own" on user_settings for select
  using (user_id = auth.uid());

create policy "user_settings_insert_own" on user_settings for insert
  with check (user_id = auth.uid());

create policy "user_settings_update_own" on user_settings for update
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Leghe & Eventi's numbers (js/events-page.js): per event its players and
-- matches, per league its distinct players (league_id null = the standalone
-- events; the live ones only — online standalone events aren't listed
-- there, migration 034) — read instead of every entry and match.
-- security_invoker: the tables' RLS applies as for a direct query
-- (visitors: closed events only). Added by migration 021.
-- ---------------------------------------------------------------------------

create view event_counts with (security_invoker = true) as
select
  e.id as event_id,
  (select count(*) from event_entries ee where ee.event_id = e.id)::int as players,
  (select count(*) from matches m where m.event_id = e.id)::int as matches
from events e;

create view league_player_counts with (security_invoker = true) as
select
  e.league_id,
  count(distinct ee.player_id)::int as players
from event_entries ee
join events e on e.id = ee.event_id
where e.league_id is not null or not e.is_online
group by e.league_id;

grant select on event_counts, league_player_counts to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Achievements ("Obiettivi"; js/achievements.js). player_achievements: the
-- ones earned by playing — a derived cache like player_progress, computed by
-- js/achievement-progress.js and fully replaced by the admin's sync, public
-- read. account_achievements: the three earned on the site (Collegato,
-- Prima decklist by my_achievements(); Carta creata by a trigger on the
-- owner's own save of the card). achievements_seen: the unlocks already
-- shown to an account (js/achievement-toast.js). Added by migration 047.
-- ---------------------------------------------------------------------------

create table player_achievements (
  player_id uuid not null references players(id) on delete cascade,
  key text not null,
  -- The level reached (1 for a single achievement).
  level smallint not null check (level >= 1),
  -- The count behind a tiered one (events, wins…), for the progress
  -- toward the next level; null for a single one.
  value integer,
  -- The date of the event where that level was reached.
  unlocked_at date not null,
  primary key (player_id, key)
);

alter table player_achievements enable row level security;
create policy "player_achievements_admin_insert" on player_achievements for insert with check (is_admin());
create policy "player_achievements_admin_update" on player_achievements for update using (is_admin());
create policy "player_achievements_admin_delete" on player_achievements for delete using (is_admin());
create policy "player_achievements_public_read" on player_achievements for select using (true);

create table account_achievements (
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null check (key in ('collegato', 'carta_creata', 'prima_decklist')),
  unlocked_at timestamptz not null default now(),
  primary key (user_id, key)
);

-- No policies: only the functions below (security definer) touch it.
alter table account_achievements enable row level security;

create table achievements_seen (
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null,
  level smallint not null default 1,
  seen_at timestamptz not null default now(),
  primary key (user_id, key, level)
);

alter table achievements_seen enable row level security;
create policy "achievements_seen_read_own" on achievements_seen for select using (user_id = auth.uid());
create policy "achievements_seen_insert_own" on achievements_seen for insert with check (user_id = auth.uid());

-- Records an account's site achievements whose fact is there (none twice):
-- Collegato (linked to a player) and Prima decklist (one sent — dated by
-- the first). Normally called on each visit (my_achievements, below), so
-- "now" is when it happened, near enough; p_backfill (this migration's own
-- run over the accounts that already exist): the account's creation for
-- Collegato instead (the link itself has no date). Carta creata isn't
-- here: every linked account gets a default card (give_default_card), so a
-- profiles row proves nothing — it's recorded when the owner saves the
-- card (record_card_saved, below). Never called directly.
create or replace function record_site_achievements(p_user_id uuid, p_backfill boolean default false)
returns void
language plpgsql security definer set search_path = public as $$
declare
  t timestamptz;
begin
  if exists (select 1 from players p where p.user_id = p_user_id) then
    select case when p_backfill then u.created_at else now() end into t from auth.users u where u.id = p_user_id;
    insert into account_achievements (user_id, key, unlocked_at)
    values (p_user_id, 'collegato', coalesce(t, now())) on conflict do nothing;
  end if;
  select min(d.sent_at) into t from decklist_submissions d where d.user_id = p_user_id;
  if t is not null then
    insert into account_achievements (user_id, key, unlocked_at)
    values (p_user_id, 'prima_decklist', t) on conflict do nothing;
  end if;
end $$;

revoke execute on function record_site_achievements(uuid, boolean) from public, anon, authenticated;

-- Carta creata: the card saved by its owner (account.html — any save of the
-- profiles row by the signed-in account itself). The default card given at
-- linking (give_default_card, run by the admin's approval) is written by
-- another account, so it doesn't count.
create or replace function record_card_saved() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.user_id = auth.uid() then
    insert into account_achievements (user_id, key) values (new.user_id, 'carta_creata') on conflict do nothing;
  end if;
  return new;
end $$;

revoke execute on function record_card_saved() from public, anon, authenticated;

create trigger profiles_record_card_saved
  after insert or update on profiles
  for each row execute function record_card_saved();

-- The signed-in account's achievements, in one call (js/achievement-toast.js,
-- account.html's "Obiettivi"): first the site ones whose fact is there now
-- are recorded (record_site_achievements), then returned:
--   kind 'player' — the linked player's player_achievements rows;
--   kind 'site'   — the account's site ones (level 1);
--   kind 'seen'   — every (key, level) already shown to this account.
create or replace function my_achievements()
returns table (kind text, key text, level smallint, value integer, unlocked_at timestamptz)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  uid uuid := auth.uid();
  pid uuid;
begin
  if uid is null then
    raise exception 'not_signed_in';
  end if;
  select p.id into pid from players p where p.user_id = uid;
  perform record_site_achievements(uid);

  return query
    select 'player'::text, pa.key, pa.level, pa.value, pa.unlocked_at::timestamptz
    from player_achievements pa where pid is not null and pa.player_id = pid
    union all
    select 'site'::text, a.key, 1::smallint, null::integer, a.unlocked_at
    from account_achievements a where a.user_id = uid
    union all
    select 'seen'::text, s.key, s.level, null::integer, s.seen_at
    from achievements_seen s where s.user_id = uid;
end $$;

revoke execute on function my_achievements() from public, anon;
grant execute on function my_achievements() to authenticated;

-- The site achievements of the account linked to a player (player.html's
-- "Obiettivi"): key and date only. Nothing for an unlinked player or a
-- blocked account.
create or replace function site_achievements_of(p_player_id uuid)
returns table (key text, unlocked_at timestamptz)
language sql stable security definer set search_path = public as $$
  select a.key, a.unlocked_at
  from players p
  join account_achievements a on a.user_id = p.user_id
  join auth.users u on u.id = p.user_id
  where p.id = p_player_id
    and not coalesce(u.banned_until > now(), false);
$$;

grant execute on function site_achievements_of(uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Storage: the badge-icons bucket (custom badge pictures uploaded from the
-- admin — js/db.js BadgeIcons; badges.icon_url holds their public URL).
-- Public to read; written by admins only, PNG / JPEG / WebP of at most
-- 300 KB (badges-admin.js MAX_ICON_FILE_BYTES). Made in the dashboard at
-- first, with "signed in" as the only check — is_admin() since migration
-- 043.
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('badge-icons', 'badge-icons', true, 307200, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "badge-icons_public_read" on storage.objects;
drop policy if exists "badge-icons_admin_insert" on storage.objects;
drop policy if exists "badge-icons_admin_update" on storage.objects;
drop policy if exists "badge-icons_admin_delete" on storage.objects;

create policy "badge-icons_public_read" on storage.objects
  for select using (bucket_id = 'badge-icons');
create policy "badge-icons_admin_insert" on storage.objects
  for insert with check (bucket_id = 'badge-icons' and public.is_admin());
create policy "badge-icons_admin_update" on storage.objects
  for update using (bucket_id = 'badge-icons' and public.is_admin())
  with check (bucket_id = 'badge-icons' and public.is_admin());
create policy "badge-icons_admin_delete" on storage.objects
  for delete using (bucket_id = 'badge-icons' and public.is_admin());
