-- 051 (2026-12-05): the Bacheca's timeline shows the events whose day has
-- passed but that the admin hasn't closed yet — results still to come — with
-- an "Invia lista" button on them (user). events_public_read hides such an
-- event from visitors (a past open event isn't public; its entries and
-- matches never are until it's closed), so this security-definer function
-- hands out only what the timeline needs: the event's name, date, time,
-- whether it's online, its league's name. No entries, no matches, no results.
-- External events aren't included (never closed: the timeline has its own
-- way for them). "Today" is Rome's, like decklist_events() and the site's
-- own dates (js/ui.js localIso).
-- Safe to run again. Rollback: 051_pending_events_rollback.sql.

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
