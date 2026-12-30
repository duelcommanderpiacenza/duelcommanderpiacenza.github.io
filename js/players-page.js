import { Players, Events, Leagues, PlayerProgress, PlayerCards, Commanders, fetchEventsResults } from "./db.js";
import { matchRoundOutcome, isBye, isDrop, matchWinRate } from "./leaderboard.js";
import { initScopeFilter } from "./scope-filter.js";
import { fetchTopAutoBadgesByPlayer } from "./player-badges.js";
import { escapeHtml, showError, softFail, isoDateYearsAgo, DEFAULT_DATE_FROM_YEARS, onlinePlayer, uniqueBadges, badgeTooltipAttrs } from "./ui.js";
import { hidePageLoading } from "./page-loading.js";
import { initFilterToggle } from "./filter-toggle.js";
import { initWhereFilter } from "./where-filter.js";
import { savedMetaFilters, rememberMetaFilters, PLAYERS_FILTERS_KEY } from "./meta-filters.js";
import { winrateTrendHtml, eloTrendHtml, latestPresence } from "./history-list.js";
import { applyCardAccents } from "./player-card.js";
import { applyCardCosmetics } from "./card-cosmetics.js";
import { knownArt, fetchArts, initCardStack } from "./card-list.js";
import { initBackToTop } from "./back-to-top.js";

// Each player as their player card (since 2026-12-03, user — the "Carta
// giocatore" of a mockup; js/player-card.js's .player-card, the site's own
// CSS and cosmetics): its frame (Presenze), its art — the linked account's
// card's commander and printing, else the player's most played commander in
// the filters' scope — with its foil (Vittorie), the badges in its top-left
// corner, the name (with the Google picture, if the card shows it) on a line
// of its own with the Podio ribbon behind it, Eventi / Winrate / Elo under
// it. None of the card's links, description, logo, "Dal …", Collezione seal
// or Campione star (no foot). The whole card a link to the player's page.
// The Elo is the player's whole history (js/elo.js), live events only, not
// the filters' scope (nor the Dove bar's) — said on hover.
function renderRow(r) {
  const avatar =
    r.card?.avatar_url && r.card.show_avatar !== false
      ? `<div class="pc-avatar"><img src="${escapeHtml(r.card.avatar_url)}" alt="" referrerpolicy="no-referrer" loading="lazy"></div>`
      : "";
  const badges = r.badges
    .map((b) => {
      const glyph = b.icon_url
        ? `<img src="${escapeHtml(b.icon_url)}" alt="" class="pc-badge-glyph">`
        : `<span class="pc-badge-glyph">${escapeHtml(b.icon ?? "")}</span>`;
      return `<span class="icon-badge pc-badge" ${badgeTooltipAttrs(b)} tabindex="0">${glyph}</span>`;
    })
    .join("");
  const stat = (value, label, extra = "") => `<span class="cmd-card-stat"${extra}><b>${value}</b><small>${label}</small></span>`;
  return `
      <div class="cmd-card-slot">
        <a class="pl-pc" href="player.html?id=${r.id}" data-id="${r.id}">
          <article class="player-card no-description">
            <div class="pc-frame">
              <div class="pc-surface">
                <div class="pc-art" aria-hidden="true"></div>
                <div class="pc-badges">${badges}</div>
                <div class="pc-content">
                  <div class="pc-art-space" aria-hidden="true"></div>
                  <div class="pl-pc-row">
                    <div class="pc-nameplate">${avatar}<div class="pc-nameplate-text"><p class="pc-name">${r.nameHtml}</p></div></div>
                    <span class="pl-pc-stats">${[
                      stat(String(r.eventsPlayed), r.eventsPlayed === 1 ? "Evento" : "Eventi"),
                      stat(`${r.rate}${winrateTrendHtml(r.winRate, r.winRateBefore, r.inLatest)}`, "Winrate"),
                      stat(
                        r.elo === null ? "—" : `${r.elo}${eloTrendHtml(r.elo, r.eloBefore)}`,
                        "Elo",
                        ' title="Elo su tutti gli eventi dal vivo, non cambia con i filtri"'
                      ),
                    ].join("")}</span>
                  </div>
                </div>
              </div>
            </div>
          </article>
        </a>
      </div>`;
}

// Entries + matches of every event in scope, batched (js/db.js) rather than
// two requests per event — "Tutte le leghe" spans the whole history. Slim:
// the records are counted by player id alone (names come from Players.list).
function fetchEventsData(eventIds) {
  return fetchEventsResults(eventIds, { slim: true });
}

// Each player's match record (wins / draws / losses) over `eventsData`: a
// bye a win, a drop nothing at all.
function playerRecords(eventsData) {
  const recordByPlayer = new Map();
  function ensureRecord(id) {
    if (!recordByPlayer.has(id)) {
      recordByPlayer.set(id, { wins: 0, draws: 0, losses: 0 });
    }
    return recordByPlayer.get(id);
  }
  for (const { matches } of eventsData) {
    for (const m of matches) {
      // A drop isn't a win, a loss, or a match played — it never
      // touches either player's record.
      if (isDrop(m)) continue;
      const r1 = ensureRecord(m.player1_id);
      if (isBye(m)) {
        // A bye has no player2 to also credit/debit — a plain win for
        // player1, nothing further to process for this match.
        r1.wins += 1;
        continue;
      }
      const r2 = ensureRecord(m.player2_id);
      const outcome = matchRoundOutcome(m);
      if (outcome === "player1") {
        r1.wins += 1;
        r2.losses += 1;
      } else if (outcome === "player2") {
        r2.wins += 1;
        r1.losses += 1;
      } else {
        r1.draws += 1;
        r2.draws += 1;
      }
    }
  }
  return recordByPlayer;
}

// Highest value first; a null winRate (no games played) always sorts last
// rather than tying with an actual 0%.
// "Ordina per": the numbers each card shows (since 2026-10-30 — Vittorie,
// not on the cards, dropped). No Elo sorts last too.
const SORTERS = {
  events: (a, b) => b.eventsPlayed - a.eventsPlayed,
  winrate: (a, b) => (b.winRate ?? -1) - (a.winRate ?? -1),
  elo: (a, b) => (b.elo ?? -1) - (a.elo ?? -1),
};

// In-app page (js/router.js): mounted by the router on this page's <main>
// (data-page), on first load and after each in-app navigation; `signal`
// aborts when the page is left.
export async function mount({ signal = new AbortController().signal } = {}) {
  const listEl = document.getElementById("players-list");
  const searchInput = document.getElementById("players-search");
  const leagueSelect = document.getElementById("players-league-filter");
  const eventSelect = document.getElementById("players-event-filter");
  const dateFromInput = document.getElementById("players-date-from");
  const sortSelect = document.getElementById("players-sort");
  // A long list: a round button back to the top once scrolled down.
  initBackToTop({ signal });
  // Dal vivo / Online / Tutto (js/where-filter.js): the scope filter offers
  // and reports only the events played that way.
  const where = initWhereFilter({ signal });

  let allPlayers = [];
  let eventDateById = new Map();
  let lastScopeEventIds = [];
  let lastRows = [];
  // Auto-badge rules are absolute ("the current league", "the last 3
  // months"), not scoped to whatever this page's own filters are set to —
  // read once, globally, rather than re-fetched on every filter change.
  let autoBadgesByPlayer = new Map();
  // Each player's progress row (player_progress: the card's cosmetics, the
  // Elo — js/elo.js, the whole history), read once, whatever the filters.
  let progressByPlayer = new Map();
  // The linked players' cards (public_player_cards(), one request), asked
  // with the first round and waited for before the list is drawn: drawn
  // first (redrawn when they came), a linked player showed their most played
  // commander's art for a moment before their card's own (user, 2026-12-03).
  // And the commanders' names (the cards' art without a card).
  let cardByPlayer = new Map();
  let cardsReady = Promise.resolve();
  let commanderName = new Map();
  // The filters' leagues and events (js/scope-filter.js), loaded with the rest.
  let allLeagues = [];
  let allEvents = [];

  // Everything before the stats in one round: the players, the events
  // (dates; the filters' list too), the leagues, the automatic badges and
  // the Elo ratings.
  const cardsRequest = PlayerCards.list();
  cardsRequest.catch(() => {});
  try {
    const [players, events, leagues, autoBadges, progressRows, commanders] = await Promise.all([
      Players.list(),
      Events.list({ withOnline: true }),
      Leagues.list({ withOnline: true }),
      // Not fatal if this fails — the page still works with just the
      // manually assigned badges.
      softFail(fetchTopAutoBadgesByPlayer(), new Map()),
      // Nor this: "—" for every Elo, no cosmetics.
      softFail(PlayerProgress.listAll(), []),
      softFail(Commanders.list(), []),
    ]);
    if (signal.aborted) return;
    if (players.length === 0) {
      listEl.innerHTML = '<p class="page-empty">Nessun giocatore inserito ancora.</p>';
      hidePageLoading(signal);
      return;
    }
    allPlayers = players;
    allLeagues = leagues;
    allEvents = events;
    autoBadgesByPlayer = autoBadges;
    progressByPlayer = new Map(progressRows.map((r) => [r.player_id, r]));
    commanderName = new Map(commanders.map((c) => [c.id, c.name]));
    // Never failing: a card not read is just none (the most played
    // commander's art). Without the one-request function (a database still
    // before migration 052): one call per linked player.
    cardsReady = cardsRequest
      .then(
        (rows) => rows.map((card) => [card.player_id, card]),
        () =>
          Promise.all(
            players.filter((p) => p.user_id).map((p) => PlayerCards.get(p.id).then((card) => [p.id, card], () => [p.id, null]))
          )
      )
      .then((cards) => {
        cardByPlayer = new Map(cards.filter(([, card]) => card));
      });
    eventDateById = new Map(events.map((e) => [e.id, e.event_date]));
    // The Dove bar only when there are both live and online events.
    where.setEvents(events);
  } catch (err) {
    showError(listEl, err);
    hidePageLoading(signal);
    return;
  }

  // The date filter narrows whichever event ids the league/event scope
  // filter last reported, rather than replacing it — the two combine.
  function effectiveEventIds() {
    const from = dateFromInput.value;
    if (!from) return lastScopeEventIds;
    return lastScopeEventIds.filter((id) => {
      const d = eventDateById.get(id);
      return d && d >= from;
    });
  }

  // The search box only re-filters the already-computed rows (no new
  // network/stat work), so it can react live on every keystroke. Players
  // with no events in the current scope are always dropped, filtered or
  // not — an empty "—" row isn't useful either way.
  function renderList(animate = true) {
    const term = searchInput.value.trim().toLowerCase();
    const base = lastRows.filter((r) => r.eventsPlayed > 0);
    // Players with data in the filters' scope (Lega/Evento/Dal), in the
    // search box's placeholder (like Comandanti's) — the search doesn't
    // change it, it only looks within them.
    searchInput.placeholder = `Cerca tra ${base.length} ${base.length === 1 ? "giocatore" : "giocatori"}…`;
    const filtered = term ? base.filter((r) => r.searchText.includes(term)) : base;
    const sorter = SORTERS[sortSelect.value] ?? SORTERS.events;
    const visible = [...filtered].sort((a, b) => sorter(a, b) || a.nameHtml.localeCompare(b.nameHtml));
    listEl.innerHTML =
      visible.length === 0
        ? `<p class="page-empty">${term ? "Nessun giocatore corrisponde alla ricerca." : "Nessun giocatore ha ancora dati registrati."}</p>`
        : `<div class="cmd-cards${animate ? "" : " no-entrance-anim"}">${visible.map(renderRow).join("")}</div>`;
    dressCards(visible);
    stack.update();
  }

  // The cards dressed by the card's own code — colours (applyCardAccents),
  // cosmetics (applyCardCosmetics; no foot here, so no seal / star) — and,
  // to keep the page light: each card's art set only once it's near the
  // screen (a background image isn't loaded lazily by the browser: all of
  // them were downloaded at once), the arts not known yet asked in one
  // request (js/card-list.js); a card's looping foil paused while it's off
  // screen (.is-off).
  let artObserver = null;
  let fxObserver = null;
  const paintArt = (artEl) => {
    const url = knownArt(artEl.dataset.name, artEl.dataset.print || null);
    if (!url || !artEl.isConnected) return;
    artEl.style.backgroundImage = `url("${url}")`;
    artEl.classList.add("is-loaded");
    artEl.dataset.painted = "1";
  };
  // Two arts a frame at most: Scryfall's answer used to paint every card
  // near the screen in one frame (~80 ms with a slowed CPU — a stutter
  // just when a first scroll tends to start; user, 2026-12-03).
  const paintQueue = [];
  let paintFrame = 0;
  const drainPaints = () => {
    paintFrame = 0;
    for (let n = 0; n < 2 && paintQueue.length; n++) paintArt(paintQueue.shift());
    if (paintQueue.length) paintFrame = requestAnimationFrame(drainPaints);
  };
  const queuePaint = (artEl) => {
    if (artEl.dataset.painted || paintQueue.includes(artEl)) return;
    paintQueue.push(artEl);
    if (!paintFrame) paintFrame = requestAnimationFrame(drainPaints);
  };
  function dressCards(visible) {
    paintQueue.length = 0;
    artObserver?.disconnect();
    fxObserver?.disconnect();
    artObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.dataset.near = "1";
          // Known: queued (and no longer watched); not yet: painted when
          // Scryfall answers (below).
          if (knownArt(e.target.dataset.name, e.target.dataset.print || null)) {
            queuePaint(e.target);
            artObserver.unobserve(e.target);
          }
        }
      },
      { rootMargin: "600px 0px" }
    );
    fxObserver = new IntersectionObserver((entries) => entries.forEach((e) => e.target.classList.toggle("is-off", !e.isIntersecting)), {
      rootMargin: "100px 0px",
    });
    const byId = new Map(visible.map((r) => [r.id, r]));
    const wanted = [];
    for (const a of listEl.querySelectorAll(".pl-pc")) {
      const r = byId.get(a.dataset.id);
      const cardEl = a.querySelector(".player-card");
      applyCardAccents(cardEl, r.card?.fav_colors || null);
      applyCardCosmetics(cardEl, r.progress);
      const artEl = cardEl.querySelector(".pc-art");
      const name = r.card?.commander_name ?? r.commander;
      if (name) {
        const print = r.card?.commander_name ? r.card.card_print ?? null : null;
        artEl.dataset.name = name;
        if (print) artEl.dataset.print = print;
        wanted.push({ name, print });
        artObserver.observe(artEl);
      }
      fxObserver.observe(a);
    }
    // The arts not known yet, then painted on the cards already near.
    fetchArts(wanted).then(() => {
      if (signal.aborted) return;
      for (const artEl of listEl.querySelectorAll('.pc-art[data-near]:not([data-painted])')) queuePaint(artEl);
    });
  }
  signal.addEventListener("abort", () => {
    artObserver?.disconnect();
    fxObserver?.disconnect();
  });
  const stack = initCardStack(listEl, signal, { darken: "overlay" });

  async function render(eventIds) {
    listEl.innerHTML = '<p class="page-loading">Caricamento...</p>';
    try {
      const [eventsData] = await Promise.all([fetchEventsData(eventIds), cardsReady]);

      const entriesByPlayer = new Map();
      for (const { entries } of eventsData) {
        for (const e of entries) {
          if (!entriesByPlayer.has(e.player_id)) entriesByPlayer.set(e.player_id, []);
          entriesByPlayer.get(e.player_id).push(e);
        }
      }

      const recordByPlayer = playerRecords(eventsData);
      // The trend arrow: the winrate before the player's own latest event in
      // scope — the whole record minus that event's.
      const latestOf = latestPresence(eventIds, eventsData, eventDateById, (d) => d.entries.map((e) => e.player_id));
      const recordsPerEvent = eventsData.map((d) => playerRecords([d]));
      const rateOf = (record) => (record ? matchWinRate(record.wins, record.draws, record.losses) : null);
      const rateBefore = (id) => {
        const i = latestOf.get(id);
        const all = recordByPlayer.get(id);
        if (i === undefined || !all) return null;
        const ev = recordsPerEvent[i].get(id) ?? { wins: 0, draws: 0, losses: 0 };
        return rateOf({ wins: all.wins - ev.wins, draws: all.draws - ev.draws, losses: all.losses - ev.losses });
      };

      // Under "Online": everyone by their endstep username (js/ui.js
      // onlinePlayer), no badges (live achievements).
      const online = where.value === "online";
      lastRows = allPlayers.map((p) => {
        const shownAs = online ? onlinePlayer(p) : p;
        const playerEntries = entriesByPlayer.get(p.id) ?? [];
        const eventsPlayed = new Set(playerEntries.map((e) => e.event_id)).size;
        // The most played commander in scope (the card's art without a card).
        const byCommander = new Map();
        for (const e of playerEntries) if (e.commander_id) byCommander.set(e.commander_id, (byCommander.get(e.commander_id) ?? 0) + 1);
        const topCommander = [...byCommander].sort((x, y) => y[1] - x[1])[0]?.[0];
        const record = recordByPlayer.get(p.id) ?? { wins: 0, draws: 0, losses: 0 };
        const played = record.wins + record.draws + record.losses;
        const winRate = matchWinRate(record.wins, record.draws, record.losses);
        return {
          id: p.id,
          searchText: `${shownAs.name} ${shownAs.handle ?? ""}`.toLowerCase(),
          nameHtml: shownAs.handle ? `${escapeHtml(shownAs.name)} (${escapeHtml(shownAs.handle)})` : escapeHtml(shownAs.name),
          badges: online ? [] : uniqueBadges([p.badge1, p.badge2, ...(autoBadgesByPlayer.get(p.id) ?? [])]),
          card: cardByPlayer.get(p.id) ?? null,
          progress: progressByPlayer.get(p.id) ?? null,
          commander: topCommander ? commanderName.get(topCommander) ?? null : null,
          eventsPlayed,
          wins: record.wins,
          draws: record.draws,
          losses: record.losses,
          winRate,
          winRateBefore: rateBefore(p.id),
          inLatest: latestOf.has(p.id),
          rate: winRate === null ? "—" : `${winRate.toFixed(1)}%`,
          elo: progressByPlayer.get(p.id)?.elo ?? null,
          eloBefore: progressByPlayer.get(p.id)?.elo_before ?? null,
        };
      });

      renderList();
    } catch (err) {
      showError(listEl, err);
    } finally {
      hidePageLoading(signal);
    }
  }

  // Default "Dal": the last DEFAULT_DATE_FROM_YEARS years (js/ui.js) — set before the
  // first load, so that load already fetches only that window. Or the
  // filters as last set here or on Confronto (shared, js/meta-filters.js).
  const savedFilters = savedMetaFilters(PLAYERS_FILTERS_KEY);
  dateFromInput.value = savedFilters ? savedFilters.dateFrom : isoDateYearsAgo(DEFAULT_DATE_FROM_YEARS);
  rememberMetaFilters({ leagueSelect, eventSelect, dateFromInput }, PLAYERS_FILTERS_KEY);
  initFilterToggle("players-filter-toggle", "players-filter-panel");

  searchInput.addEventListener("input", () => renderList(false));
  sortSelect.addEventListener("change", () => renderList());
  dateFromInput.addEventListener("change", () => render(effectiveEventIds()));

  initScopeFilter({
    leagueSelect,
    eventSelect,
    where,
    initial: savedFilters,
    leagues: allLeagues,
    events: allEvents,
    onChange: (eventIds) => {
      lastScopeEventIds = eventIds;
      render(effectiveEventIds());
    },
  });
}
