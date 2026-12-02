import {
  Players,
  Events,
  EventEntries,
  Matches,
  PlayerAutoBadges,
  EventStandings,
  PlayerCards,
  PlayerProgress,
  PlayerAchievements,
  Achievements,
} from "./db.js";
import { isBye, isDrop, computeEventLeaderboard } from "./leaderboard.js";
import { tallyOutcome, renderWinrateTiles, outcomeFor, scoreLabelFor } from "./winrate.js";
import {
  badgeDiscHtml,
  badgeTooltipAttrs,
  uniqueBadges,
  commanderPairLabel,
  showError,
  softFail,
  onlinePlayer,
} from "./ui.js";
import { hidePageLoading, sectionLoadingHtml } from "./page-loading.js";
import { initTitleFit } from "./page-title-fit.js";
import { renderCommanderCarousel, albumItems, commanderPairKey, openAlbumEffectsInfo } from "./commander-carousel.js";
import { matchGroupsHtml, initScrollFade, setHistoryCount } from "./history-list.js";
import { renderPublicPlayerCard, createArtPainter } from "./player-card.js";
import { initBackToTop } from "./back-to-top.js";
import { renderPlayerLeagueRecap } from "./player-league-recap.js";
import { cardHint, rememberCard, applyCardPlaceholder } from "./card-hints.js";
import { initWhereFilter, inWhere } from "./where-filter.js";
import { rivalsHtml } from "./player-rivals.js";
import { initTabs } from "./tabs.js";
import { achievementState, achievementsListHtml, enableAchievementDetails } from "./achievements.js";
import { playerStatsHtml } from "./player-stats.js";

// Manual (badge1/badge2) and auto badges together — the auto ones are a
// plain read of PlayerAutoBadges, precomputed by admin/js/badges-sync.js
// whenever an event/league closes, not a live js/auto-badges.js
// computation (that would recompute every player's standings/stats just
// to extract this one player's result). Plain icons with their tooltip, not
// links — same as next to names everywhere else.
function playerBadgesHtml(badges) {
  if (!badges.length) return "";
  // In one group (.badge-group) that never splits: when they don't all fit
  // beside the name in the title, they go to the next line together, not
  // one by one.
  return `<span class="badge-group">${badges
    .map((b) => `<span class="icon-badge" ${badgeTooltipAttrs(b)} tabindex="0">${badgeDiscHtml(b)}</span>`)
    .join("")}</span>`;
}

// Storico partite (js/history-list.js): the matches grouped by event (newest
// first, as `rows` already are), with the deck played and the final position
// (`positionByEvent`: event id -> position).
function matchGroupsByEvent(rows, positionByEvent) {
  const groups = new Map(); // event id -> group
  for (const r of rows) {
    const key = r.event?.id ?? "";
    if (!groups.has(key)) {
      groups.set(key, {
        event: r.event,
        // Unlinked: the whole sub-card links to the event.
        subline: r.myCommander ? commanderPairLabel(r.myCommander, r.myPartner, { link: false }) : "",
        position: positionByEvent.get(r.event?.id),
        rounds: [],
      });
    }
    groups.get(key).rounds.push(r);
  }
  return [...groups.values()];
}

// The Obiettivi tab's list (the whole of it, every group — a player with
// no account sees "Sul sito" locked). No data (e.g. migration 047 not run
// on this database): no tab, no section at all.
function renderAchievements(rows, tabs) {
  const listEl = document.getElementById("player-achievements");
  if (!rows) {
    const tab = document.getElementById("player-tab-ach");
    if (tab.classList.contains("is-active")) tabs.select("player-col-album");
    tab.hidden = true;
    document.getElementById("player-col-ach").hidden = true;
    return;
  }
  const state = achievementState(...rows);
  listEl.classList.remove("page-loading");
  listEl.innerHTML = achievementsListHtml(state);
  enableAchievementDetails(listEl, state);
}

// The Statistiche tab (js/player-stats.js: Andamento Elo, the records) —
// nothing to show (no live event): no tab, no section, like Obiettivi.
function renderStats(data, tabs) {
  const html = playerStatsHtml(data);
  if (!html) {
    const tab = document.getElementById("player-tab-stats");
    if (tab.classList.contains("is-active")) tabs.select("player-col-album");
    tab.hidden = true;
    document.getElementById("player-col-stats").hidden = true;
    return;
  }
  const el = document.getElementById("player-stats");
  el.classList.remove("page-loading");
  el.innerHTML = html;
}

// How long the page, ready, still waits for the league recap (its own
// requests, one round more than the page's) before showing without it.
const RECAP_WAIT_MS = 600;

// In-app page (js/router.js): mounted by the router on this page's <main>
// (data-page), on first load and after each in-app navigation; `signal`
// aborts when the page is left.
export async function mount({ signal = new AbortController().signal } = {}) {
  const id = new URLSearchParams(window.location.search).get("id");
  const titleEl = document.getElementById("player-title");
  const commandersEl = document.getElementById("player-commanders");
  document.getElementById("album-help").addEventListener("click", openAlbumEffectsInfo);
  const overallEl = document.getElementById("player-winrate-overall");
  const matchesEl = document.getElementById("player-matches");
  // The hero's backdrop (styles.css .profile-hero-art): the card's
  // background art, else the player's most played commander's.
  const paintHeroArt = createArtPainter(document.getElementById("player-hero-art"));

  // Album / Obiettivi / Statistiche / Storico partite: tabs on phones and
  // touch screens (the CSS hides them on a computer: two by two — the
  // Album | Statistiche, Obiettivi | Storico partite), like
  // commander.html's;
  // Storico partite the whole list there (no scrolling inside), hence the
  // back-to-top button.
  const tabs = initTabs(document.querySelector(".player-tabs"));
  initBackToTop({ signal });
  // Dal vivo / Online / Tutto (js/where-filter.js — the page's own choice,
  // Dal vivo to start with, user 2026-11-16): which of the player's events
  // the numbers, the Album and Storico partite count. Shown only for
  // a player with both live and online events; one with online events only
  // has no bar and their online events counted. The badges, the card and
  // the Elo stay live only; the league recap (the live league) is hidden
  // under "Online".
  // Its place: on touch screens at the top of the sheet under the hero (as
  // in the page); elsewhere moved into the hero, between the name and the
  // numbers (user, 2026-11-16).
  const whereBar = document.querySelector("main .where-filter");
  if (whereBar && !document.documentElement.classList.contains("nav-mobile")) {
    document.querySelector("#player-hero .profile-hero-stats")?.prepend(whereBar);
  }
  const where = initWhereFilter({ signal, remember: false });
  const recapEl = document.getElementById("player-league-recap");
  const rivalsEl = document.getElementById("player-rivals");

  if (!id) {
    titleEl.textContent = "Giocatore non trovato";
    hidePageLoading(signal);
    return;
  }

  // The league recap under the hero: its own requests, alongside the rest
  // (never throws). The page waits for it when it shows — at most
  // RECAP_WAIT_MS more —, so it appears with the rest (user, 2026-11-25:
  // it arrived after it).
  const recapDone = renderPlayerLeagueRecap(recapEl, id, { signal });

  try {
    // Seven independent requests (each needs only the id), all started at
    // once rather than one after another — then used in this order, so the
    // title still shows as soon as the player's own row arrives. The no-op
    // catches only mark the badges, entries and matches requests as handled,
    // should the player request fail first and leave them never awaited;
    // awaiting them below still throws as usual. The linked account's card,
    // when there's one to show, is never fatal: the page works the same
    // without it.
    const playerRequest = Players.get(id);
    const autoBadgesRequest = PlayerAutoBadges.listByPlayer(id);
    const entriesRequest = EventEntries.listByPlayer(id, { withOnline: true });
    const cardRequest = softFail(PlayerCards.get(id), null);
    // The card's cosmetics (js/card-cosmetics.js) and the hero's Elo — never
    // fatal either: no progress just means a card without them, no Elo tile.
    const progressRequest = softFail(PlayerProgress.get(id), null);
    // Storico partite's final positions (cached standings — never fatal: an
    // event missing from them is computed below) and the player's matches.
    const standingsRequest = softFail(EventStandings.listByPlayer(id), []);
    const matchesRequest = Matches.listByPlayer(id, { withOnline: true });
    autoBadgesRequest.catch(() => {});
    entriesRequest.catch(() => {});
    matchesRequest.catch(() => {});
    // Obiettivi (js/achievements.js): the ones earned by playing and, for a
    // linked account, its site ones — their own tab, filled whenever they
    // arrive, never holding the page up (live events only, whatever the
    // Dove bar says: they're computed that way).
    softFail(Promise.all([PlayerAchievements.listByPlayer(id), Achievements.siteOf(id)]), null).then((rows) => {
      if (!signal.aborted) renderAchievements(rows, tabs);
    });
    // Statistiche (js/player-stats.js): every played event in order (the
    // attendance run) and every player's Elo (the ranking) — never fatal:
    // without them, those parts are left out.
    const playedRequest = softFail(Events.listPlayed(), []);
    const ratingsRequest = softFail(PlayerProgress.listElo(), []);

    // The loading placeholder's hero (styles.css .sk-hero) makes room for
    // the card when there'll be one, so the page arrives at the size it's
    // shown at. Known for sure only once the card request answers (a
    // function call, never cached), so meanwhile js/card-hints.js's guess
    // (already applied from the first frame) — what this browser saw last
    // time, else whether the player is linked — and failing that the
    // player's own row (linked: a card). Corrected, and remembered, when
    // the answer comes.
    const hint = cardHint(id);

    const player = await playerRequest;
    if (signal.aborted) return;
    if (hint === null) applyCardPlaceholder(Boolean(player.user_id));
    // Known before the title is drawn (started alongside, so barely a wait):
    // with a card shown, the badges are on the card, not after the name.
    const card = await cardRequest;
    if (signal.aborted) return;
    applyCardPlaceholder(Boolean(card));
    rememberCard(id, Boolean(card));
    const nameLabel = player.handle ? `${player.name} (${player.handle})` : player.name;
    // Not fatal if this fails — the page still works with just the
    // manually assigned badges, so it's kept out of this try/catch.
    let autoBadges = [];
    try {
      // The player list caps this to a few (highest priority first); this
      // page shows every auto badge a player has, uncapped — still sorted
      // the same way, just not sliced.
      autoBadges = (await autoBadgesRequest)
        .map((r) => r.badge)
        .filter(Boolean)
        .sort((a, b) => b.priority - a.priority);
    } catch (err) {
      console.error(err);
    }
    const playerBadges = uniqueBadges([player.badge1, player.badge2, ...autoBadges]);
    // The badges beside the name, not in it (#player-title-badges): the
    // name alone is fitted to its line, the badges
    // going to the next line together when they don't fit beside it.
    titleEl.textContent = nameLabel;
    document.title = `${nameLabel} - Duel Commander Piacenza`;
    document.getElementById("player-title-badges").innerHTML = card ? "" : playerBadgesHtml(playerBadges);
    // Same as the other detail pages: on phones, fits the name to one line
    // and keeps the back button vertically centered on it.
    initTitleFit(titleEl, { signal });

    const entries = await entriesRequest;
    if (signal.aborted) return;
    // The bar only with both kinds among the player's (closed) events.
    where.setEvents(entries.map((e) => e.event).filter(Boolean));
    const inScope = (event) => inWhere(where.value, event ?? {});

    // The card, once the year of the player's first event ("Dal …") is
    // known: in the hero's left column (without one, the text takes the
    // whole width — .is-no-card).
    if (card) {
      const firstDate = entries.reduce((min, e) => {
        const d = e.event?.event_date;
        return d && (!min || d < min) ? d : min;
      }, null);
      const cardWrapEl = document.getElementById("player-page-card");
      renderPublicPlayerCard(cardWrapEl, card, {
        name: nameLabel,
        since: firstDate ? firstDate.slice(0, 4) : null,
        // The same badges as next to the title.
        badges: playerBadges,
        progress: await progressRequest,
      });
      cardWrapEl.hidden = false;
      document.getElementById("player-hero").classList.remove("is-no-card");
    }

    // The hero's art: the card's, else the most played commander (in the
    // scope the page opens on).
    const openingList = albumItems(entries.filter((e) => inScope(e.event)));
    paintHeroArt(card?.commander_name ?? openingList[0]?.commander.name ?? null, card?.card_print ?? null);

    // The player's final position in each event they entered (Storico
    // partite's per-event chip). Read from the cached standings (EventStandings, rebuilt by the
    // admin on every event change) — just this player's own few rows.
    // Any event not in the cache yet (table not created on this DB, not
    // yet rebuilt since the event closed, or an open event only a logged-in
    // admin can see) falls back to computing it here from that event's full
    // entries + matches, same as before the cache existed.
    const historyEventIds = [...new Set(entries.map((e) => e.event_id))];
    const standingByEvent = new Map(); // event id -> { position, wins, draws, losses }
    for (const row of await standingsRequest) standingByEvent.set(row.event_id, row);
    const uncachedIds = historyEventIds.filter((eventId) => !standingByEvent.has(eventId));

    const { asP1, asP2 } = await matchesRequest;
    if (signal.aborted) return;
    const rawMatches = [...asP1.map((m) => ({ m, viewerIsP1: true })), ...asP2.map((m) => ({ m, viewerIsP1: false }))];
    // Storico partite: newest first.
    rawMatches.sort((a, b) => {
      const dateCompare = (b.m.event?.event_date ?? "").localeCompare(a.m.event?.event_date ?? "");
      return dateCompare !== 0 ? dateCompare : (b.m.round ?? 0) - (a.m.round ?? 0);
    });

    // One row per match. `entryByEventPlayer`: every entry of the events
    // played, for the opponents' decks — empty before the second round.
    const entryByEvent = new Map(entries.map((e) => [e.event_id, e]));
    const buildRows = (entryByEventPlayer) =>
      rawMatches.map(({ m, viewerIsP1 }) => {
        const opponent = viewerIsP1 ? m.player2 : m.player1;
        const opponentId = viewerIsP1 ? m.player2_id : m.player1_id;
        const myEntry = entryByEvent.get(m.event_id);
        const oppEntry = entryByEventPlayer.get(`${m.event_id}_${opponentId}`);
        return {
          event: m.event,
          round: m.round,
          // An online match's opponent by their endstep username.
          opponent: m.event?.is_online ? onlinePlayer(opponent) : opponent,
          opponentId,
          isBye: isBye(m),
          isDrop: isDrop(m),
          outcome: outcomeFor(m, viewerIsP1),
          scoreLabel: isBye(m) ? "Bye" : isDrop(m) ? "Drop" : scoreLabelFor(m, viewerIsP1),
          myCommander: myEntry?.commander ?? null,
          myPartner: myEntry?.partner_commander ?? null,
          oppCommander: oppEntry?.commander ?? null,
          oppPartner: oppEntry?.partner_commander ?? null,
        };
      });
    // The numbers need only the player's own matches and entries: filled in
    // now; Storico partite (the opponents' decks, the final positions) after
    // the second round.
    const ownRows = buildRows(new Map());
    const progress = await progressRequest;
    if (signal.aborted) return;
    const elo = progress?.elo ?? null;

    // The Album: one card per commander + partner pair, most played
    // first (js/commander-carousel.js albumItems), in the Dove bar's scope;
    // its Winrate tile each pair's match record, counted like the hero's
    // tiles — a drop is skipped, a bye counts as a win.
    function renderAlbum() {
      const carousel = renderCommanderCarousel(commandersEl, albumItems(entries.filter((e) => inScope(e.event))));
      const recordsByPair = new Map();
      for (const r of ownRows) {
        if (!r.myCommander || r.isDrop || !inScope(r.event)) continue;
        const key = commanderPairKey(r.myCommander, r.myPartner);
        if (!recordsByPair.has(key)) recordsByPair.set(key, { wins: 0, draws: 0, losses: 0 });
        tallyOutcome(recordsByPair.get(key), r.outcome);
      }
      carousel.setRecords(recordsByPair);
    }

    // The hero's numbers, in the Dove bar's scope: a drop isn't a win, a
    // loss, or a match played — skipped entirely; a bye counts as a played
    // match won, same as any other match win. Events: entries (an event
    // counts even if the player dropped before playing a round). The Elo
    // (js/elo.js, cached in player_progress — live events only, so "—" under
    // "Online": the tiles stay the same, nothing moves): the number alone,
    // no trend arrow here (user's choice — the Giocatori list has it); no
    // tile before the player has a rating.
    function renderNumbers(scope = where.value) {
      const counted = (event) => inWhere(scope, event ?? {});
      const bucket = { wins: 0, draws: 0, losses: 0 };
      for (const r of ownRows) if (!r.isDrop && counted(r.event)) tallyOutcome(bucket, r.outcome);
      const eloTile = elo === null ? [] : [["Elo", scope === "online" ? "—" : elo]];
      renderWinrateTiles(overallEl, bucket, {
        extra: [...eloTile, ["Eventi", entries.filter((e) => counted(e.event)).length]],
      });
    }

    // With the bar: the numbers as tall as the tallest of the three scopes'
    // (they wrap differently — "0-2-0" is narrower than "24-12-4"), so the
    // hero keeps its height on a change and the bar under it never moves
    // (user).
    // Measured again when the hero's width changes.
    const barShown = !document.querySelector("main .where-filter")?.hidden;
    function holdNumbersHeight() {
      if (!barShown) return;
      overallEl.style.minHeight = "";
      let tallest = 0;
      for (const scope of ["live", "online", "all"]) {
        renderNumbers(scope);
        tallest = Math.max(tallest, overallEl.offsetHeight);
      }
      renderNumbers();
      overallEl.style.minHeight = `${tallest}px`;
    }
    let heroWidth = 0;
    const heroResize = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width);
      if (width === heroWidth) return;
      heroWidth = width;
      holdNumbersHeight();
    });
    heroResize.observe(document.getElementById("player-hero"));
    signal.addEventListener("abort", () => heroResize.disconnect(), { once: true });

    // Storico partite, once the second round is in (null before).
    let historyRows = null;
    let positionByEvent = new Map();
    function renderHistory() {
      if (!historyRows) return;
      const rows = historyRows.filter((r) => inScope(r.event));
      matchesEl.innerHTML = matchGroupsHtml(matchGroupsByEvent(rows, positionByEvent));
      initScrollFade(matchesEl);
      setHistoryCount("player-matches-count", rows.length);
    }

    // The league recap is the live league's: not under "Online".
    const syncRecap = () => recapEl.classList.toggle("is-where-hidden", where.value === "online");

    // Obiettivi and Statistiche are live only: under "Online" just the Album
    // and Storico partite (user, 2026-12-02) — tabs and sections hidden by a
    // class (css/3), not [hidden], which stands for "nothing to show".
    const tabsEl = document.querySelector(".player-tabs");
    function syncSections() {
      const online = where.value === "online";
      tabsEl.classList.toggle("is-where-online", online);
      document.querySelector(".player-lists").classList.toggle("is-where-online", online);
      if (online && tabsEl.querySelector(":is(#player-tab-ach, #player-tab-stats).is-active")) tabs.select("player-col-album");
    }

    // Bestia nera / Vittima preferita / Vecchia conoscenza (js/player-rivals.js),
    // in the Dove bar's scope; hidden when nobody qualifies.
    function renderRivals() {
      const html = rivalsHtml(ownRows.filter((r) => inScope(r.event)), id);
      rivalsEl.innerHTML = html;
      rivalsEl.hidden = !html;
    }

    renderAlbum();
    renderNumbers();
    renderRivals();
    syncRecap();
    syncSections();
    where.onChange(() => {
      renderNumbers();
      renderAlbum();
      renderRivals();
      renderHistory();
      syncRecap();
      syncSections();
    });

    // The second (last) round, together: the entries of the events played
    // (the opponents' decks), and — only for events missing from the cached
    // standings — those events' full results, to compute the position. The
    // page is shown meanwhile, Storico partite shimmering.
    const eventIds = [...new Set(rawMatches.map(({ m }) => m.event_id))];
    if (eventIds.length || uncachedIds.length) {
      matchesEl.innerHTML = sectionLoadingHtml(5);
      await Promise.race([recapDone, new Promise((resolve) => setTimeout(resolve, RECAP_WAIT_MS))]);
      if (signal.aborted) return;
      hidePageLoading(signal);
    }
    const [eventEntries, [historyEntries, historyMatches, historyTop8]] = await Promise.all([
      eventIds.length ? EventEntries.listByEvents(eventIds) : [],
      uncachedIds.length
        ? Promise.all([EventEntries.listByEvents(uncachedIds), Matches.listByEvents(uncachedIds), Events.listTop8(uncachedIds)])
        : [[], [], []],
    ]);
    if (signal.aborted) return;
    for (const eventId of uncachedIds) {
      const standings = computeEventLeaderboard(
        historyMatches.filter((m) => m.event_id === eventId),
        historyEntries.filter((e) => e.event_id === eventId),
        historyTop8.find((ev) => ev.id === eventId)
      );
      const index = standings.findIndex((s) => s.player?.id === id);
      if (index === -1) continue;
      const s = standings[index];
      standingByEvent.set(eventId, { position: index + 1, wins: s.wins, draws: s.draws, losses: s.losses });
    }
    historyRows = buildRows(new Map(eventEntries.map((e) => [`${e.event_id}_${e.player_id}`, e])));
    positionByEvent = new Map([...standingByEvent].map(([eventId, s]) => [eventId, s.position]));
    renderHistory();

    const entryCounts = new Map();
    for (const e of eventEntries) entryCounts.set(e.event_id, (entryCounts.get(e.event_id) ?? 0) + 1);
    const [played, ratings] = await Promise.all([playedRequest, ratingsRequest]);
    if (signal.aborted) return;
    renderStats({ rows: ownRows, entries, standings: standingByEvent, played, entryCounts, ratings }, tabs);
  } catch (err) {
    showError(document.getElementById("player-content"), err);
  } finally {
    hidePageLoading(signal);
  }
}
