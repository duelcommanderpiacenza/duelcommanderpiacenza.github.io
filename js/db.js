// Thin, generic Supabase query helpers shared by the public pages and the
// admin CRUD app. Every function throws on error so callers can catch once.

import { sb } from "./supabase-client.js";
import { rememberLinkedPlayers } from "./card-hints.js";
import { localIso } from "./ui.js";

function assertOk({ data, error }) {
  if (error) throw error;
  return data;
}

// PostgREST (Supabase's API) returns at most 1000 rows per response by
// default, silently truncating the rest — fine for a single event's rows,
// not for a batch across many events. Pages through with .range() until a
// short page comes back. `buildQuery` must return a fresh, deterministically
// ordered query (a unique column last) so pages never overlap or skip rows.
const PAGE_SIZE = 1000;
async function selectAllRows(buildQuery) {
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const page = assertOk(await buildQuery().range(from, from + PAGE_SIZE - 1));
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}


// event_entries has two FKs to commanders (commander_id, partner_commander_id
// — an optional partner/background pairing), so PostgREST needs the
// constraint name on both embeds to know which is which.
const COMMANDER_EMBED =
  "commander:commanders!event_entries_commander_id_fkey(id,name,color_identity), partner_commander:commanders!event_entries_partner_commander_id_fkey(id,name,color_identity)";

export const Announcements = {
  // Newest first — the public Bacheca section just lists whatever's here,
  // top to bottom, with no separate pinning/ordering concept.
  list: () => sb.from("announcements").select("*").order("created_at", { ascending: false }).then(assertOk),
  // The public Bacheca's subset: no expiry, or an expiry date (expires_on)
  // that's today or later, local calendar date. Filtered here rather than
  // in the query so it keeps working even on a DB without that column yet
  // (a row lacking expires_on just counts as never expiring).
  listActive: async () => {
    const today = localIso();
    const rows = await Announcements.list();
    return rows.filter((a) => !a.expires_on || a.expires_on >= today);
  },
  create: (row) => sb.from("announcements").insert(row).select().single().then(assertOk),
  update: (id, patch) => sb.from("announcements").update(patch).eq("id", id).select().single().then(assertOk),
  remove: (id) => sb.from("announcements").delete().eq("id", id).then(assertOk),
};

export const Commanders = {
  list: () => sb.from("commanders").select("*").order("name").then(assertOk),
  get: (id) => sb.from("commanders").select("*").eq("id", id).single().then(assertOk),
  create: (row) => sb.from("commanders").insert(row).select().single().then(assertOk),
  update: (id, patch) => sb.from("commanders").update(patch).eq("id", id).select().single().then(assertOk),
  remove: (id) => sb.from("commanders").delete().eq("id", id).then(assertOk),
  // The "Nuovo" badge's cache (migration 027, admin/js/badges-sync.js): exactly
  // `ids` marked new afterwards — the others cleared first, then these set.
  setNew: async (ids) => {
    assertOk(await sb.from("commanders").update({ is_new: false }).eq("is_new", true).select("id"));
    if (ids.length) assertOk(await sb.from("commanders").update({ is_new: true }).in("id", ids).select("id"));
  },
};

// players has two FKs to badges (badge1_id/badge2_id — the manually
// assigned slots), so PostgREST needs the constraint name on each embed to
// know which is which. Up to 2 more badges can show per player, from
// badges.auto_rule via the precomputed PlayerAutoBadges below rather than
// stored on this row.
const BADGE_EMBED =
  "badge1:badges!players_badge1_id_fkey(id,name,description,icon,icon_url,auto_rule), badge2:badges!players_badge2_id_fkey(id,name,description,icon,icon_url,auto_rule)";

export const Badges = {
  list: () => sb.from("badges").select("*").order("name").then(assertOk),
  create: (row) => sb.from("badges").insert(row).select().single().then(assertOk),
  update: (id, patch) => sb.from("badges").update(patch).eq("id", id).select().single().then(assertOk),
  remove: (id) => sb.from("badges").delete().eq("id", id).then(assertOk),
};

// A badge's icon can be either a fixed emoji (badges.icon) or a custom
// uploaded image (badges.icon_url, a public URL into this bucket) — see
// admin/js/badges-admin.js. Kept as its own small object rather than folded
// into Badges since it talks to Supabase Storage, a different API surface
// than the table CRUD above.
const BADGE_ICON_BUCKET = "badge-icons";

export const BadgeIcons = {
  upload: async (file) => {
    const ext = (file.name.split(".").pop() || "png").toLowerCase();
    const path = `${crypto.randomUUID()}.${ext}`;
    const { error } = await sb.storage.from(BADGE_ICON_BUCKET).upload(path, file, { cacheControl: "3600", upsert: false });
    if (error) throw error;
    return sb.storage.from(BADGE_ICON_BUCKET).getPublicUrl(path).data.publicUrl;
  },
  // Best-effort cleanup when a badge's image is replaced or removed —
  // never blocks the caller if it fails (e.g. the URL isn't one of ours).
  remove: async (publicUrl) => {
    const marker = `/${BADGE_ICON_BUCKET}/`;
    const idx = publicUrl?.indexOf(marker) ?? -1;
    if (idx === -1) return;
    const path = publicUrl.slice(idx + marker.length);
    try {
      await sb.storage.from(BADGE_ICON_BUCKET).remove([path]);
    } catch {
      // ignore — an orphaned file in storage is harmless
    }
  },
};

export const Players = {
  // (Which players are linked noted for the player pages' loading
  // placeholder — js/card-hints.js.)
  list: () =>
    sb
      .from("players")
      .select(`*, ${BADGE_EMBED}`)
      .order("name")
      .then(assertOk)
      .then((rows) => {
        rememberLinkedPlayers(rows);
        return rows;
      }),
  get: (id) => sb.from("players").select(`*, ${BADGE_EMBED}`).eq("id", id).single().then(assertOk),
  create: (row) => sb.from("players").insert(row).select().single().then(assertOk),
  update: (id, patch) => sb.from("players").update(patch).eq("id", id).select().single().then(assertOk),
  remove: (id) => sb.from("players").delete().eq("id", id).then(assertOk),
};

// Player login (migration 002): the account ↔
// player link (players.user_id, written only by the admin) and a signed-in
// user's own pending request to be linked (player_claims — RLS shows a user
// only their own; the admin sees all, hence the user_id filter).
export const PlayerClaims = {
  linkedPlayer: (userId) =>
    sb.from("players").select("id, name, handle").eq("user_id", userId).maybeSingle().then(assertOk),
  mine: (userId) =>
    sb
      .from("player_claims")
      .select("player_id, created_at, player:players(id, name, handle)")
      .eq("user_id", userId)
      .maybeSingle()
      .then(assertOk),
  // Players no account is linked to yet. One someone else has already
  // requested still shows up — request() then fails with player_requested.
  unlinkedPlayers: () => sb.from("players").select("id, name, handle").is("user_id", null).order("name").then(assertOk),
  // Errors come back with a code as their message (see the migration).
  request: (playerId) => sb.rpc("request_player_claim", { p_player_id: playerId }).then(assertOk),
  cancel: () => sb.rpc("cancel_player_claim").then(assertOk),
};

// A signed-in account's own profile (migration 004):
// one row per account, readable/writable only by its owner (and readable by
// the admin). fav_colors is a WUBRG-ordered string, '' for none.
const PROFILE_SELECT = "*, fav_commander:commanders(id, name, color_identity)";

export const Profiles = {
  mine: (userId) => sb.from("profiles").select(PROFILE_SELECT).eq("user_id", userId).maybeSingle().then(assertOk),
  save: (userId, fields) =>
    sb
      .from("profiles")
      .upsert({ user_id: userId, ...fields, updated_at: new Date().toISOString() })
      .select(PROFILE_SELECT)
      .single()
      .then(assertOk),
};

// The signed-in account's own settings (migration 019's
// user_settings — private, its own row only): the theme picked from the
// footer's button (js/theme.js) and the vibration switch
// (js/haptics-toggle.js), remembered across devices.
export const UserSettings = {
  theme: (userId) =>
    sb
      .from("user_settings")
      .select("theme")
      .eq("user_id", userId)
      .maybeSingle()
      .then(assertOk)
      .then((row) => row?.theme ?? null),
  saveTheme: (userId, theme) =>
    sb
      .from("user_settings")
      .upsert({ user_id: userId, theme, updated_at: new Date().toISOString() })
      .then(assertOk),
  // The vibration switch (js/haptics-toggle.js, migration 024):
  // true / false, null = never chosen.
  haptics: (userId) =>
    sb
      .from("user_settings")
      .select("haptics")
      .eq("user_id", userId)
      .maybeSingle()
      .then(assertOk)
      .then((row) => row?.haptics ?? null),
  // The site's language (js/language.js, migration 033): "it" / "en",
  // null = never chosen.
  language: (userId) =>
    sb
      .from("user_settings")
      .select("language")
      .eq("user_id", userId)
      .maybeSingle()
      .then(assertOk)
      .then((row) => row?.language ?? null),
  saveLanguage: (userId, language) =>
    sb
      .from("user_settings")
      .upsert({ user_id: userId, language, updated_at: new Date().toISOString() })
      .then(assertOk),
  saveHaptics: (userId, on) =>
    sb
      .from("user_settings")
      .upsert({ user_id: userId, haptics: on, updated_at: new Date().toISOString() })
      .then(assertOk),
};

// A player's card on their public page (player.html): the linked account's
// profile, through migration 007's public_player_card() — null
// when there's none to show (not linked, never saved, hidden by its owner,
// blocked account).
export const PlayerCards = {
  get: (playerId) =>
    sb
      .rpc("public_player_card", { p_player_id: playerId })
      .then(assertOk)
      .then((rows) => rows?.[0] ?? null),
  // Every linked player's card, each with its player_id (migration 052,
  // Giocatori). A GET, so sw.js answers it from the last visit's copy like
  // the tables.
  list: () => sb.rpc("public_player_cards", {}, { get: true }).then(assertOk),
};

// Decklists sent by email (account.html): events() — the ones a decklist
// can be sent for, the 2 next (today's included) and the 2 last, open or
// closed (decklist_events(), migration 048), each `upcoming` or not and with
// its league's name as `league.name`; sentEvents() — the events a player
// already sent one for (migration 008's decklist_submissions, the
// list itself is never stored); send() — the send-decklist Edge Function
// (supabase/functions/send-decklist), which checks and emails it. send()
// throws an Error whose message is the function's error code
// (already_sent, event_not_allowed, …).
export const Decklists = {
  events: () =>
    sb
      .rpc("decklist_events")
      .then(assertOk)
      .then((rows) =>
        (rows ?? []).map(({ league_name, ...ev }) => ({ ...ev, league: league_name ? { name: league_name } : null }))
      ),
  sentEvents: (playerId) =>
    sb
      .from("decklist_submissions")
      .select("event_id, sent_at")
      .eq("player_id", playerId)
      .then(assertOk),
  send: async (eventId, decklist) => {
    const { error } = await sb.functions.invoke("send-decklist", { body: { event_id: eventId, decklist } });
    if (!error) return;
    // A refusal from the function itself carries its code in the JSON body.
    let code = "send_failed";
    try {
      code = (await error.context.json())?.error ?? code;
    } catch {
      // Not the function's answer (network, not deployed): the generic code.
    }
    throw new Error(code);
  },
};

// The admin's "Importa da endstep" (admin/js/endstep-import.js, migration
// 038): readTournament(url) — the endstep-import Edge Function
// (supabase/functions/endstep-import), which reads the tournament behind an
// online event's link (throws an Error whose message is its error code, as
// Decklists.send); profileUsernames() — the accounts' endstep usernames
// (profiles.endstep, admin-readable), to find their players;
// replaceResults() — the event's entries and matches replaced in one go
// (replace_event_results); playerKinds() — every entry's player and whether
// its event was online, for the admin's Giocatori filter (Dal vivo /
// Online).
export const Endstep = {
  readTournament: async (url) => {
    const { data, error } = await sb.functions.invoke("endstep-import", { body: { url } });
    if (!error) return data;
    let code = "endstep_failed";
    try {
      code = (await error.context.json())?.error ?? code;
    } catch {
      // Not the function's answer (network, not deployed): "not_deployed".
      code = "not_deployed";
    }
    throw new Error(code);
  },
  profileUsernames: () => sb.from("profiles").select("user_id, endstep").not("endstep", "is", null).then(assertOk),
  replaceResults: (eventId, rounds, entries, matches) =>
    sb
      .rpc("replace_event_results", { p_event_id: eventId, p_rounds: rounds, p_entries: entries, p_matches: matches })
      .then(assertOk),
  playerKinds: () =>
    selectAllRows(() => sb.from("event_entries").select("id, player_id, event:events!inner(is_online)").order("id")),
  // Every commander + partner pair entered so far, in its order — an
  // imported pair is put the way it's usually stored (a pair is one deck
  // only in one order: "A / B" and "B / A" would count as two).
  knownPairs: () =>
    selectAllRows(() =>
      sb
        .from("event_entries")
        .select("id, commander_id, partner_commander_id")
        .not("partner_commander_id", "is", null)
        .order("id")
    ),
};

// The signed-in user's own login account (account.html's "Account" card).
// remove(): migration 006's delete_my_account() — refused for an
// admin (admin_account); its profile and pending request go with it, its
// player is unlinked and kept.
export const MyAccount = {
  isAdmin: () => sb.rpc("is_admin").then(assertOk).then((data) => data === true),
  remove: () => sb.rpc("delete_my_account").then(assertOk),
};

// The admin's user management (migration 003):
// login accounts live in Supabase Auth, out of the API's reach, so it's all
// admin-only database functions (each checks is_admin()). Errors come back
// with a code as their message (see the migration).
export const AdminUsers = {
  list: () => sb.rpc("admin_list_users").then(assertOk),
  approveClaim: (userId) => sb.rpc("admin_approve_claim", { p_user_id: userId }).then(assertOk),
  rejectClaim: (userId) => sb.rpc("admin_reject_claim", { p_user_id: userId }).then(assertOk),
  // playerId null = unlink.
  setPlayer: (userId, playerId) =>
    sb.rpc("admin_set_user_player", { p_user_id: userId, p_player_id: playerId }).then(assertOk),
  setBlocked: (userId, blocked) =>
    sb.rpc("admin_set_user_blocked", { p_user_id: userId, p_blocked: blocked }).then(assertOk),
  remove: (userId) => sb.rpc("admin_delete_user", { p_user_id: userId }).then(assertOk),
};

// Online leagues and events (migration 034: played on endstep.cc) are, for
// now, shown only on the Bacheca's timeline, Leghe & Eventi, their league's
// and their own page — so Leagues.list(), Events.list() / listUpcoming() and
// every site-wide entries / matches query below leave them out, unless asked
// with `withOnline` (those pages, the admin). get() / listByLeague() keep
// them: they're the league's and the event's own pages.
export const Leagues = {
  // Newest-created first, so a just-added league/topdeck shows up front
  // rather than wherever it happens to fall alphabetically.
  list: ({ withOnline = false } = {}) => {
    const query = sb.from("leagues").select("*");
    return (withOnline ? query : query.eq("is_online", false)).order("created_at", { ascending: false }).then(assertOk);
  },
  get: (id) => sb.from("leagues").select("*").eq("id", id).single().then(assertOk),
  // The "current" league featured on the homepage: the most recently
  // created live league that's still open. Returns null if none is open.
  // Series (no_points: Topdeck) never power this — they have no points
  // leaderboard; nor do online leagues.
  getOpen: () =>
    sb
      .from("leagues")
      .select("*")
      .eq("is_open", true)
      .eq("no_points", false)
      .eq("is_online", false)
      .order("created_at", { ascending: false })
      .limit(1)
      .then(({ data, error }) => {
        if (error) throw error;
        return data?.[0] ?? null;
      }),
  create: (row) => sb.from("leagues").insert(row).select().single().then(assertOk),
  update: (id, patch) => sb.from("leagues").update(patch).eq("id", id).select().single().then(assertOk),
  remove: (id) => sb.from("leagues").delete().eq("id", id).then(assertOk),
  // At most one open league of each kind — the kind being `{ no_points,
  // is_online }`: live league, Serie Topdeck, online league, Serie online —
  // is open at a time (one of each together is fine): call before opening
  // one (flipping an existing row's is_open true) so it's the only *other
  // row of that same kind* left open.
  closeOtherOpenOfType: ({ no_points, is_online }, exceptId) =>
    sb
      .from("leagues")
      .update({ is_open: false })
      .eq("is_open", true)
      .eq("no_points", no_points)
      .eq("is_online", is_online)
      .neq("id", exceptId)
      .then(assertOk),
  // Same, for creating a brand new row — it doesn't exist yet to "except",
  // and a new league/topdeck defaults to open, so every other open row of
  // that same kind must be closed *before* the insert (a plain insert would
  // otherwise violate leagues_only_one_open_idx the instant another row of
  // that kind is still open).
  closeAllOpenOfType: ({ no_points, is_online }) =>
    sb
      .from("leagues")
      .update({ is_open: false })
      .eq("is_open", true)
      .eq("no_points", no_points)
      .eq("is_online", is_online)
      .then(assertOk),
  // Total events in a league, open and closed — including an open one RLS
  // hides from anonymous visitors (see league_event_count in
  // supabase/schema.sql). Falls back to `visibleCount` (the caller's own
  // Events.listByLeague length) if the function isn't available, e.g. not
  // yet created on this DB, rather than failing the whole page.
  eventCount: (id, visibleCount) =>
    sb.rpc("league_event_count", { p_league_id: id }).then(({ data, error }) => {
      if (error) {
        console.error(error);
        return visibleCount;
      }
      return data;
    }),
};

// External events (migration 026: played somewhere else, only announced on
// the Bacheca) are left out of list() and listUpcoming() — so out of every
// page but the Bacheca, which reads them with listExternal() — and kept in
// the admin's listStandalone(). On a database without the column yet
// (migration 026 not run: Postgres' "undefined column", 42703) the query is
// made again without that filter — there are no external events there.
// `withOnline`: online events too (see Leagues above), left out otherwise.
function notExternal(build, withOnline = false) {
  const online = (query) => (withOnline ? query : query.eq("is_online", false));
  return build((query) => online(query.eq("is_external", false))).then((result) =>
    result.error?.code === "42703" ? build((query) => query) : result
  );
}

// The league embedded in an event: what tells a series (no_points) and an
// online one apart.
const EVENT_LEAGUE_EMBED = "league:leagues(id,name,is_open,no_points,is_online)";

export const Events = {
  list: ({ withOnline = false } = {}) =>
    notExternal(
      (scope) =>
        scope(sb.from("events").select(`*, ${EVENT_LEAGUE_EMBED}`)).order("event_date", {
          ascending: false,
          nullsFirst: false,
        }),
      withOnline
    ).then(assertOk),
  // The public Bacheca's "Prossimi eventi" card: soonest-first, across every
  // league/standalone, from today onward — only still-open events (a closed
  // one has already been played, however recent its date, so it belongs in
  // "Ultimi eventi" instead, not here).
  listUpcoming: ({ withOnline = false } = {}) =>
    notExternal(
      (scope) =>
        scope(sb.from("events").select(`*, ${EVENT_LEAGUE_EMBED}`))
          .eq("is_open", true)
          .gte("event_date", localIso())
          .order("event_date", { ascending: true }),
      withOnline
    ).then(assertOk),
  // Every closed live event, oldest first (on the same day the one created
  // first — the Elo's order, js/elo.js), just its id, date and creation time:
  // player.html's "Presenze di fila" (the events attended in a row).
  listPlayed: () =>
    notExternal((scope) =>
      scope(sb.from("events").select("id, event_date, created_at"))
        .eq("is_open", false)
        .order("event_date", { ascending: true })
        .order("created_at", { ascending: true })
    ).then(assertOk),
  // The events whose day has passed but that aren't closed yet (results to
  // come — the Bacheca's timeline): pending_events(), migration 051, since
  // RLS hides them; { id, name, event_date, start_time, is_online,
  // league_name }, oldest first.
  listPending: () => sb.rpc("pending_events").then(assertOk),
  // Every external event (the Bacheca's timeline picks the upcoming ones and
  // the past ones with a link), newest first. None without migration 026.
  listExternal: () =>
    sb
      .from("events")
      .select("*")
      .eq("is_external", true)
      .order("event_date", { ascending: false, nullsFirst: false })
      .then((result) => (result.error?.code === "42703" ? [] : assertOk(result))),
  listByLeague: (leagueId) =>
    sb
      .from("events")
      .select(`*, ${EVENT_LEAGUE_EMBED}`)
      .eq("league_id", leagueId)
      .order("event_date", { ascending: false, nullsFirst: false })
      .then(assertOk),
  get: (id) =>
    sb.from("events").select(`*, ${EVENT_LEAGUE_EMBED}`).eq("id", id).single().then(assertOk),
  // Standalone events aren't part of any league (league_id is null).
  listStandalone: () =>
    sb
      .from("events")
      .select("*")
      .is("league_id", null)
      .order("event_date", { ascending: false, nullsFirst: false })
      .then(assertOk),
  // Just the top 8 of these events (migration 045: `top8_after` —
  // js/leaderboard.js) — for a page holding only an embed without it. [] on
  // a database without the column yet (42703).
  listTop8: (ids) =>
    ids.length === 0
      ? Promise.resolve([])
      : sb
          .from("events")
          .select("id, top8_after")
          .in("id", ids)
          .then((result) => (result.error?.code === "42703" ? [] : assertOk(result))),
  create: (row) => sb.from("events").insert(row).select().single().then(assertOk),
  update: (id, patch) => sb.from("events").update(patch).eq("id", id).select().single().then(assertOk),
  remove: (id) => sb.from("events").delete().eq("id", id).then(assertOk),
};

// An entries / matches query with an inner-joined `event` left to the
// live events (see Leagues above), unless `withOnline`.
const liveOnly = (query, withOnline) => (withOnline ? query : query.eq("event.is_online", false));

export const EventEntries = {
  // Every entry of the whole history (matchups page, auto-badge rules) —
  // paged past the 1000-row cap, which a year of weekly events outgrows.
  listAll: () =>
    selectAllRows(() =>
      sb
        .from("event_entries")
        .select(`*, player:players(id,name,handle,endstep), ${COMMANDER_EMBED}`)
        .order("id")
    ),
  // Bacheca's "Più giocati" charts: just the commanders (with their colour
  // identity, the partner's too — the colours chart) and archetype of every
  // live entry whose event falls on/after `sinceIso` (YYYY-MM-DD) —
  // filtered by the database (inner join on the event) rather than
  // downloading every entry ever and filtering in the browser, so the
  // payload stays the same size however long the club's history grows.
  // Online ones too with `withOnline` (the Bacheca's Dove bar), each
  // row's event.is_online telling them apart.
  listForChartsSince: (sinceIso, { withOnline = false } = {}) =>
    selectAllRows(() => {
      const query = sb
        .from("event_entries")
        .select(`id, archetype, ${COMMANDER_EMBED}, event:events!inner(event_date,is_online)`)
        .gte("event.event_date", sinceIso);
      return (withOnline ? query : query.eq("event.is_online", false)).order("id");
    }),
  listByEvent: (eventId) =>
    sb
      .from("event_entries")
      .select(`*, player:players(id,name,handle,endstep), ${COMMANDER_EMBED}`)
      .eq("event_id", eventId)
      .then(assertOk),
  // (Online events' left out — see Leagues above — unless `withOnline`: the
  // admin's check before deleting a player.)
  listByPlayer: (playerId, { withOnline = false } = {}) =>
    liveOnly(
      sb
        .from("event_entries")
        .select(`*, event:events!inner(id,name,event_date,is_open,is_online,league:leagues(id,name)), ${COMMANDER_EMBED}`)
        .eq("player_id", playerId),
      withOnline
    ).then(assertOk),
  // Entries where this commander appears in EITHER seat (primary or
  // partner) — a commander's own page should reflect every appearance.
  // (Online ones left out unless `withOnline`, as listByPlayer.)
  listByCommander: (commanderId, { withOnline = false } = {}) =>
    liveOnly(
      sb
        .from("event_entries")
        .select(`*, player:players(id,name,handle,endstep), event:events!inner(id,name,event_date,is_open,is_online), ${COMMANDER_EMBED}`)
        .or(`commander_id.eq.${commanderId},partner_commander_id.eq.${commanderId}`),
      withOnline
    ).then(assertOk),
  // Batch lookup across several events at once (e.g. every event a given
  // commander was played in), used to find each entrant's commander without
  // one request per event.
  listByEvents: (eventIds) =>
    sb
      .from("event_entries")
      .select(`*, player:players(id,name,handle,endstep), ${COMMANDER_EMBED}`)
      .in("event_id", eventIds)
      .then(assertOk),
  // Who played which event, nothing else — every entry the visitor can see
  // (closed events), paged past the row cap: the Leghe & Eventi page counts
  // players per event / league from it (js/events-page.js).
  listPlayersByEvent: () =>
    selectAllRows(() => sb.from("event_entries").select("event_id, player_id").order("id")),
  // Same as listByEvents, but paged past the row cap and deterministically
  // ordered — for fetchEventsResults below, which may span a whole league.
  // `columns`: its lighter selection, when given (fetchEventsResults' slim).
  listByEventsForStandings: (eventIds, columns = `*, player:players(id,name,handle,endstep), ${COMMANDER_EMBED}`) =>
    selectAllRows(() =>
      sb
        .from("event_entries")
        .select(columns)
        .in("event_id", eventIds)
        .order("id")
    ),
  create: (row) => sb.from("event_entries").insert(row).select().single().then(assertOk),
  update: (id, patch) => sb.from("event_entries").update(patch).eq("id", id).select().single().then(assertOk),
  remove: (id) => sb.from("event_entries").delete().eq("id", id).then(assertOk),
};

// Leghe & Eventi's numbers, counted by the database (migration
// 021) instead of downloading every entry and match: per
// event its players and matches; per league its distinct players
// (league_id null = the standalone events). RLS applies as for the tables
// (visitors: closed events only). Throw if the views aren't there yet —
// js/events-page.js then counts the old way.
export const EventCounts = {
  list: () => selectAllRows(() => sb.from("event_counts").select("event_id, players, matches").order("event_id")),
};

export const LeaguePlayerCounts = {
  list: () => sb.from("league_player_counts").select("league_id, players").then(assertOk),
};

export const Matches = {
  // Every match of the whole history (matchups page, auto-badge rules) —
  // paged past the 1000-row cap, which ~5 months of weekly events outgrow.
  listAll: () =>
    selectAllRows(() =>
      sb
        .from("matches")
        .select(
          "*, player1:players!matches_player1_id_fkey(id,name,handle,endstep), player2:players!matches_player2_id_fkey(id,name,handle,endstep)"
        )
        .order("id")
    ),
  listByEvent: (eventId) =>
    sb
      .from("matches")
      .select(
        "*, player1:players!matches_player1_id_fkey(id,name,handle,endstep), player2:players!matches_player2_id_fkey(id,name,handle,endstep)"
      )
      .eq("event_id", eventId)
      .order("round")
      .order("created_at")
      .then(assertOk),
  // Same rows and shape as listByEvent, for several events in one request
  // (paged past the row cap) — for fetchEventsResults below. Unlike
  // listByEvents, no event/league embed: callers already know the event.
  // Which event each match belongs to, nothing else — every match the
  // visitor can see (closed events), paged past the row cap: the Leghe &
  // Eventi page counts a league's matches from it (js/events-page.js).
  listEventIds: () => selectAllRows(() => sb.from("matches").select("event_id").order("id")),
  // `columns`: its lighter selection, when given (fetchEventsResults' slim).
  listByEventsForStandings: (
    eventIds,
    columns = "*, player1:players!matches_player1_id_fkey(id,name,handle,endstep), player2:players!matches_player2_id_fkey(id,name,handle,endstep)"
  ) =>
    selectAllRows(() =>
      sb
        .from("matches")
        .select(columns)
        .in("event_id", eventIds)
        .order("round")
        .order("created_at")
        .order("id")
    ),
  // Batch lookup across several events at once (e.g. every event a given
  // commander was played in), with the event/league embedded so callers can
  // group or scope-filter without a per-event round trip.
  listByEvents: (eventIds) =>
    sb
      .from("matches")
      .select(
        "*, event:events(id,name,event_date,league_id,is_online,top8_after,league:leagues(id,name)), player1:players!matches_player1_id_fkey(id,name,handle,endstep), player2:players!matches_player2_id_fkey(id,name,handle,endstep)"
      )
      .in("event_id", eventIds)
      .then(assertOk),
  // (Online events' left out, as EventEntries.listByPlayer, unless
  // `withOnline`: the player page, with its Dove bar.)
  listByPlayer: async (playerId, { withOnline = false } = {}) => {
    const live = (query) => (withOnline ? query : query.eq("event.is_online", false));
    const [asP1, asP2] = await Promise.all([
      live(
        sb
          .from("matches")
          .select(
            "*, event:events!inner(id,name,event_date,league_id,is_online,top8_after,league:leagues(id,name)), player2:players!matches_player2_id_fkey(id,name,handle,endstep)"
          )
          .eq("player1_id", playerId)
      ).then(assertOk),
      live(
        sb
          .from("matches")
          .select(
            "*, event:events!inner(id,name,event_date,league_id,is_online,top8_after,league:leagues(id,name)), player1:players!matches_player1_id_fkey(id,name,handle,endstep)"
          )
          .eq("player2_id", playerId)
      ).then(assertOk),
    ]);
    return { asP1, asP2 };
  },
  create: (row) => sb.from("matches").insert(row).select().single().then(assertOk),
  update: (id, patch) => sb.from("matches").update(patch).eq("id", id).select().single().then(assertOk),
  remove: (id) => sb.from("matches").delete().eq("id", id).then(assertOk),
};

const EVENT_IDS_PER_REQUEST = 100;

// fetchEventsResults' `slim`: the entries' and matches' own columns only —
// who played what, and the scores — no player embeds (each one a join per
// row in the database), for the pages that name players from their own
// Players.list() or not at all (Giocatori, the Meta pages). Enough for
// leaderboard.js's isBye / isDrop / matchRoundOutcome and stats.js's
// computeGroupedStats. `commanders` adds the entries' commander embeds
// (name, colours) back — Comandanti's colours chart, Matchups' names.
// manual_rank: Confronto's places in an online event (computeEventLeaderboard
// — the event_standings cache has the live ones only).
const SLIM_ENTRY_COLUMNS = "id, event_id, player_id, commander_id, partner_commander_id, archetype, manual_rank";
const SLIM_MATCH_COLUMNS = "id, event_id, round, player1_id, player2_id, player1_wins, draws, player2_wins, is_drop";

/**
 * Entries + matches for several events in two requests (rather than two per
 * event; two per 100 events for a very long list), grouped back per event in
 * `eventIds`' own order — the
 * `[{ entries, matches }, ...]` shape computeLeaguePoints/computeLeagueSummary
 * take. An event with no rows still gets its (empty) slot, so the array's
 * length always equals the number of events. Given the events' rows rather
 * than their ids, each slot carries its row too (`event`) — what
 * js/leaderboard.js reads an event's top 8 from (migration 045): pass the
 * rows wherever standings are computed.
 * @param {Array<string|Object>} events - the events' ids, or their rows.
 * @param {{slim?: boolean, commanders?: boolean}} [options] - slim: the lighter rows
 *   (see SLIM_ENTRY_COLUMNS); commanders: with them, the entries' commanders too.
 */
export async function fetchEventsResults(events, { slim = false, commanders = false } = {}) {
  if (events.length === 0) return [];
  const eventIds = events.map((ev) => (typeof ev === "string" ? ev : ev.id));
  // The ids travel in the request URL (`event_id=in.(…)`, ~37 chars each):
  // a whole-history scope (Giocatori/Comandanti/Archetipi's "Tutte le
  // leghe") grows every week, so it's split into chunks well under common
  // URL length limits rather than one ever-longer request.
  const entryColumns = commanders ? `${SLIM_ENTRY_COLUMNS}, ${COMMANDER_EMBED}` : SLIM_ENTRY_COLUMNS;
  const chunks = [];
  for (let i = 0; i < eventIds.length; i += EVENT_IDS_PER_REQUEST) chunks.push(eventIds.slice(i, i + EVENT_IDS_PER_REQUEST));
  const [entryChunks, matchChunks] = await Promise.all([
    Promise.all(chunks.map((ids) => EventEntries.listByEventsForStandings(ids, slim ? entryColumns : undefined))),
    Promise.all(chunks.map((ids) => Matches.listByEventsForStandings(ids, slim ? SLIM_MATCH_COLUMNS : undefined))),
  ]);
  const entriesByEvent = groupByEvent(entryChunks.flat());
  const matchesByEvent = groupByEvent(matchChunks.flat());
  return eventIds.map((id, i) => ({
    entries: entriesByEvent.get(id) ?? [],
    matches: matchesByEvent.get(id) ?? [],
    ...(typeof events[i] === "string" ? {} : { event: events[i] }),
  }));
}

function groupByEvent(rows) {
  const byEvent = new Map();
  for (const row of rows) {
    if (!byEvent.has(row.event_id)) byEvent.set(row.event_id, []);
    byEvent.get(row.event_id).push(row);
  }
  return byEvent;
}

/**
 * Every closed event's entries + matches from `fromIso` (YYYY-MM-DD) on —
 * every closed event's when null (online events' left out unless
 * `withOnline`: see Leagues above) — filtered by the database on the event's
 * date (an inner join, like EventEntries.listForChartsSince), so it needs no
 * event ids first: started with a page's own first requests. Slim rows
 * (fetchEventsResults' slim), each with a small `event` ({ event_date,
 * is_open, is_online }) from the join. For the Meta pages' default scope
 * (js/meta-filters.js prefetchMetaResults) and Confronto.
 * @returns {Promise<{entriesByEvent: Map, matchesByEvent: Map}>} rows by event id.
 */
export async function fetchClosedResultsSince(fromIso, { commanders = false, withOnline = false } = {}) {
  const join = "event:events!inner(event_date,is_open,is_online)";
  const entryColumns = `${commanders ? `${SLIM_ENTRY_COLUMNS}, ${COMMANDER_EMBED}` : SLIM_ENTRY_COLUMNS}, ${join}`;
  const scoped = (query) => {
    const closed = liveOnly(query.eq("event.is_open", false), withOnline);
    return fromIso ? closed.gte("event.event_date", fromIso) : closed;
  };
  const [entries, matches] = await Promise.all([
    selectAllRows(() => scoped(sb.from("event_entries").select(entryColumns)).order("id")),
    selectAllRows(() =>
      scoped(sb.from("matches").select(`${SLIM_MATCH_COLUMNS}, ${join}`))
        .order("round")
        .order("created_at")
        .order("id")
    ),
  ]);
  return { entriesByEvent: groupByEvent(entries), matchesByEvent: groupByEvent(matches) };
}

/**
 * One league's closed events' entries + matches, by the league's id alone —
 * an inner join on the event (its league, closed), so it starts as soon as
 * the league is known, alongside its events, rather than after them
 * (player.html's league recap, js/player-league-recap.js: two rounds of
 * requests instead of three). The same rows and order as fetchEventsResults'
 * (full, not slim: the players embedded), paged.
 * @returns {Promise<{entriesByEvent: Map, matchesByEvent: Map}>} rows by event id.
 */
export async function fetchLeagueResults(leagueId) {
  const join = "event:events!inner(league_id,is_open)";
  const scoped = (query) => query.eq("event.league_id", leagueId).eq("event.is_open", false);
  const [entries, matches] = await Promise.all([
    selectAllRows(() =>
      scoped(sb.from("event_entries").select(`*, player:players(id,name,handle,endstep), ${COMMANDER_EMBED}, ${join}`)).order("id")
    ),
    selectAllRows(() =>
      scoped(
        sb
          .from("matches")
          .select(
            `*, player1:players!matches_player1_id_fkey(id,name,handle,endstep), player2:players!matches_player2_id_fkey(id,name,handle,endstep), ${join}`
          )
      )
        .order("round")
        .order("created_at")
        .order("id")
    ),
  ]);
  return { entriesByEvent: groupByEvent(entries), matchesByEvent: groupByEvent(matches) };
}

// Precomputed auto-badge assignments (badges.auto_rule) — recomputed and
// fully replaced by admin/js/badges-sync.js whenever an event or league is
// closed (the only moments the underlying match/standings data actually
// changes), rather than live-computed on every page view. See that file
// and js/auto-badges.js for the "why" — this is just the storage.
export const PlayerAutoBadges = {
  // badge.priority is included so callers that need only a top-N subset
  // (js/players-page.js) can sort for it themselves — Postgres/PostgREST
  // don't guarantee row order without an explicit order() on the query,
  // and there's no direct column on this join table itself to order by.
  list: () =>
    sb.from("player_badges_auto").select("player_id, badge:badges(id,name,description,icon,icon_url,priority,auto_rule)").then(assertOk),
  listByPlayer: (playerId) =>
    sb
      .from("player_badges_auto")
      .select("badge:badges(id,name,description,icon,icon_url,priority,auto_rule)")
      .eq("player_id", playerId)
      .then(assertOk),
  // Full replace, not a diff — simplest correct way to keep this in sync
  // with computeAutoBadgeAssignments's own from-scratch recomputation, and
  // it only ever runs on the relatively rare "an event/league just closed"
  // event, not on every page load, so the extra round-trip doesn't matter.
  replaceAll: async (rows) => {
    // neq against an all-zero UUID (guaranteed to never be a real row's
    // id) rather than not(...,"is",null) — the more common/battle-tested
    // Supabase idiom for "delete every row", used here since PlayerAutoBadges
    // is a plain join table with no other single column to filter on.
    assertOk(await sb.from("player_badges_auto").delete().neq("player_id", "00000000-0000-0000-0000-000000000000"));
    if (rows.length === 0) return;
    assertOk(await sb.from("player_badges_auto").insert(rows));
  },
};

// A player's progress (migration 011): the numbers behind the
// player card's cosmetics (js/card-cosmetics.js), and the Elo rating
// (js/elo.js, migration 035). get() → the row or null (no results yet, or
// the table not created on this DB — callers treat a failure the same: a
// card without cosmetics); every column, so a database without migration
// 035 still answers (just no `elo` / `elo_before`). listElo(): every rated
// player's { player_id, elo, elo_before } (Giocatori). replaceAll(): the
// admin's full rebuild (admin/js/badges-sync.js), like EventStandings.replaceAll.
export const PlayerProgress = {
  get: (playerId) => sb.from("player_progress").select("*").eq("player_id", playerId).maybeSingle().then(assertOk),
  listElo: () =>
    selectAllRows(() =>
      sb.from("player_progress").select("player_id, elo, elo_before").not("elo", "is", null).order("player_id")
    ),
  // Every player's whole row: Giocatori's player cards (their cosmetics,
  // js/card-cosmetics.js) and their Elo, in one request.
  listAll: () => selectAllRows(() => sb.from("player_progress").select("*").order("player_id")),
  replaceAll: async (rows) => {
    assertOk(await sb.from("player_progress").delete().neq("player_id", "00000000-0000-0000-0000-000000000000"));
    for (let i = 0; i < rows.length; i += 500) {
      assertOk(await sb.from("player_progress").insert(rows.slice(i, i + 500)));
    }
  },
};

// Cached final standings of every closed event (supabase/schema.sql's
// event_standings) — recomputed and fully replaced by
// admin/js/badges-sync.js, read by player.html so a player's position in
// each event comes from their own few rows, not every attended event's full
// entries + matches.
export const EventStandings = {
  // Every column (event_id, position, points, wins / draws / losses, and
  // elo_before / elo_after / best_win_elo / best_win_opponent — migration
  // 049: player.html's Statistiche), so a database without 049 still answers.
  listByPlayer: (playerId) =>
    selectAllRows(() =>
      sb
        .from("event_standings")
        .select("*")
        .eq("player_id", playerId)
        .order("event_id")
    ),
  // Every closed event's positions (compare.html: any two players' places
  // in the events they shared), paged — ~20 rows per event.
  listAll: () =>
    selectAllRows(() => sb.from("event_standings").select("event_id, player_id, position").order("event_id").order("player_id")),
  // Full replace, like PlayerAutoBadges.replaceAll. Inserted in batches so
  // one request never carries the whole history (~20 rows per event).
  replaceAll: async (rows) => {
    assertOk(await sb.from("event_standings").delete().neq("player_id", "00000000-0000-0000-0000-000000000000"));
    for (let i = 0; i < rows.length; i += 500) {
      assertOk(await sb.from("event_standings").insert(rows.slice(i, i + 500)));
    }
  },
};

// A player's achievements earned by playing (migration 047's
// player_achievements, computed by js/achievement-progress.js): one row per
// achievement reached — its level, its count (for the progress toward the
// next level) and the date of the event that reached it. replaceAll(): the
// admin's full rebuild (admin/js/badges-sync.js), like PlayerProgress.
export const PlayerAchievements = {
  // How many rows (none yet: the sync hasn't run since migration 047).
  count: () =>
    sb
      .from("player_achievements")
      .select("player_id", { count: "exact", head: true })
      .then(({ count, error }) => {
        if (error) throw error;
        return count ?? 0;
      }),
  listByPlayer: (playerId) =>
    sb.from("player_achievements").select("key, level, value, unlocked_at").eq("player_id", playerId).then(assertOk),
  replaceAll: async (rows) => {
    assertOk(await sb.from("player_achievements").delete().neq("player_id", "00000000-0000-0000-0000-000000000000"));
    for (let i = 0; i < rows.length; i += 500) {
      assertOk(await sb.from("player_achievements").insert(rows.slice(i, i + 500)));
    }
  },
};

// The rest of the achievements (migration 047): mine() — the signed-in
// account's, in one call (its linked player's, its site ones — recorded
// first if newly earned — and the ones already shown: rows of kind
// "player" / "site" / "seen"); siteOf() — the site ones of the account
// linked to a player (player.html), key and date; markSeen() — the unlocks
// just shown, so they're never shown again (on any device).
export const Achievements = {
  mine: () => sb.rpc("my_achievements").then(assertOk),
  siteOf: (playerId) => sb.rpc("site_achievements_of", { p_player_id: playerId }).then(assertOk),
  markSeen: async (userId, items) => {
    if (!items.length) return;
    const rows = items.map(({ key, level }) => ({ user_id: userId, key, level }));
    assertOk(await sb.from("achievements_seen").upsert(rows, { onConflict: "user_id,key,level", ignoreDuplicates: true }));
  },
};
