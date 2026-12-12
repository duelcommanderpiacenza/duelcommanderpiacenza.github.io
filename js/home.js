// Home dashboard (the Bacheca): three sections — Eventi (a timeline: the
// latest played events, then the next few, each on its date's circle),
// Classifica (the league in progress — or, between leagues, the latest one's
// final standings) and Più giocati (the bubble charts). Side by side on a
// computer; on touch screens one at a time behind the site's segmented
// control (js/tabs.js). Novità is the header's bell (js/header-news.js).
// Each section fetches and renders on its own, so one failing doesn't block
// the others.

import { Leagues, Events, EventEntries, fetchEventsResults } from "./db.js";
import { computeLeaguePoints, previousLeaguePositions } from "./leaderboard.js";
import { renderBubbleChart, initBubbleChart, colorBubbleRows, ARCHETYPES, ARCHETYPE_COLORS } from "./metagame-chart.js";
import { initChartCarousel } from "./chart-carousel.js";
import { initWhereFilter, inWhere } from "./where-filter.js";
import { escapeHtml, leagueRingHtml, localIso, playerLabel, showError } from "./ui.js";
import { hidePageLoading } from "./page-loading.js";
import { nestedResultsMenu } from "./results-link.js";
import { eventDate, eventKind, timelineRowHtml, whenHtml } from "./event-timeline.js";
import { fetchPlayerBadgesRenderer } from "./player-badges.js";
import { initTabs } from "./tabs.js";
import { leaguePosHtml } from "./history-list.js";
import { archetypeIcon } from "./archetype-icons.js";
import { openLeagueRules, RULES_ICON } from "./league-rules.js";
import { loadRecapData, loadSeasonData, openEventRecap, openSeasonRecap, recapSeen, seasonRecapSeen } from "./event-recap.js";
import { createArtPainter } from "./player-card.js";
import { dueStories } from "./stories.js";
import { locale } from "./locale.js";

// The timeline: how many played events, then upcoming ones (2 and 5 since
// 2026-11-03 — was 3 and 3, then 2 and 4; 7 rows, like the loading
// skeleton's).
const UPCOMING_EVENTS_COUNT = 5;
const LATEST_EVENTS_COUNT = 2;
// External events (played somewhere else) only from this many days before
// their day (and deleted once it's over: migration 030's nightly job).
const EXTERNAL_EVENTS_DAYS = 7;
// How many of the league's standings the Classifica shows.
const LEAGUE_PREVIEW_COUNT = 8;
const TOP_COMMANDERS_COUNT = 6;
const TOP_COMMANDERS_WINDOW_MONTHS = 3;
// Same fixed hue order used by the Commanders page's own chart, so a
// commander reads as the same color there and here.
const CHART_COLORS = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300"];
const OTHER_COLOR = "#9a9a94";

// The decklist (account.html's Decklist tab's icon — the same meaning).
const DECKLIST_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="3" width="13" height="17" rx="2"></rect><path d="M4 7v12a2 2 0 0 0 2 2h9"></path><path d="M11 8h5M11 12h5M11 16h3"></path></svg>';

// "Invia lista" (since 2026-12-05, user): to the Profilo's Decklist tab
// (account.html#decklist — signed out, its sign-in first).
// Its own class, "Liste"'s look (css/1): .results-menu-btn would make
// js/results-link.js open an (empty) menu on it instead of the link.
const SEND_LIST_HTML = `<a class="home-ev-send" href="account.html#decklist">${DECKLIST_ICON}<span>Invia lista</span></a>`;

const LIST_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="9" y1="6" x2="20" y2="6"></line><line x1="9" y1="12" x2="20" y2="12"></line><line x1="9" y1="18" x2="20" y2="18"></line><circle cx="4.5" cy="6" r="1"></circle><circle cx="4.5" cy="12" r="1"></circle><circle cx="4.5" cy="18" r="1"></circle></svg>';

// --- Eventi: the timeline ------------------------------------------------------------

// One event on the Bacheca's timeline (js/event-timeline.js, styles.css
// "The Bacheca's events" — the same rows as league.html's): its place
// under the name (text only) — the league; an external's Località - Sito;
// a standalone online one "Online · endstep" —, on the right "Liste"
// (played: its results links in a menu, the card a link to the event) or
// the weekday over the time. Three kinds, each its colour: ours red,
// online (played on endstep — migration 034) endstep's gold and black,
// external (played somewhere else, migration 026) slate blue — never a
// link (it has no page), only upcoming (a past one is deleted, migration
// 030).
// An external event's place: its Località, then its Sito in its own colour
// ("Milano - Il Labirinto"); either alone; "Evento esterno" with neither.
function placeHtml(ev) {
  const venue = ev.venue ? `<span class="home-ev-venue">${escapeHtml(ev.venue)}</span>` : "";
  return ev.location ? `${escapeHtml(ev.location)}${venue ? ` - ${venue}` : ""}` : venue || "Evento esterno";
}

// `canSend`: a decklist can be sent for it — "Invia lista" on its right
// (before the weekday and time, for an upcoming one). A pending one (its day
// passed, not closed yet — migration 051's pending_events(): `league_name`,
// no embed): "Risultati in arrivo" under its name, not a link (its page
// isn't public until it's closed).
function timelineItemHtml(ev, state, today, canSend = false) {
  const league = ev.league?.name ?? ev.league_name;
  const place =
    state === "pending"
      ? "Risultati in arrivo"
      : ev.is_external
        ? placeHtml(ev)
        : league
          ? escapeHtml(league)
          : ev.is_online
            ? "Online · endstep"
            : "Evento";
  // Played: "Liste" (its Moxfield / mtgtop8 / endstep links in a menu).
  const when = state === "pending" ? "" : whenHtml(ev, today);
  const side =
    state === "played"
      ? nestedResultsMenu(ev.results_url, ev.decklists_url, ev.endstep_url)
      : canSend
        ? `<span class="home-ev-side">${SEND_LIST_HTML}${when}</span>`
        : when;
  return timelineRowHtml({
    state,
    kind: eventKind(ev),
    date: eventDate(ev),
    title: escapeHtml(ev.name || league || "Evento"),
    place,
    side,
    href: state === "played" && !ev.is_external ? `event.html?id=${ev.id}` : "",
  });
}

// The page's shared requests, made once per visit (reset by mount).
let shared = new Map();
const once = (key, load) => {
  if (!shared.has(key)) shared.set(key, load());
  return shared.get(key);
};
// Online events (migration 034) on the timeline, and in Più giocati by its
// Dove bar: the rest of the page (Classifica, the stories) reads the live
// ones alone.
const timelineUpcoming = () => once("upcomingWithOnline", () => Events.listUpcoming({ withOnline: true }));
const timelineEvents = () => once("eventsWithOnline", () => Events.list({ withOnline: true }));
const live = (request) => request.then((events) => events.filter((ev) => !ev.is_online));
const upcomingEvents = () => once("upcoming", () => live(timelineUpcoming()));
const allEvents = () => once("events", () => live(timelineEvents()));
// Never fatal: the timeline just shows ours.
const externalEvents = () => once("external", () => Events.listExternal().catch((err) => (console.error(err), [])));
// Nor this (none without migration 051).
const pendingEvents = () => once("pending", () => Events.listPending().catch((err) => (console.error(err), [])));
const openLeague = () => once("openLeague", () => Leagues.getOpen());
const leagueStandings = (league) => once(`standings:${league.id}`, () => loadLeagueStandings(league));

// The latest played events, then the upcoming ones — in time order.
async function renderTimeline(el, signal) {
  try {
    const [upcoming, all, external, pendingRows] = await Promise.all([timelineUpcoming(), timelineEvents(), externalEvents(), pendingEvents()]);
    // External events (played somewhere else) among ours by date: only from
    // today to EXTERNAL_EVENTS_DAYS ahead (a past one is deleted the night
    // after its day — migration 030 — and hidden here from midnight).
    const today = localIso();
    const until = new Date();
    until.setDate(until.getDate() + EXTERNAL_EVENTS_DAYS);
    const when = (ev) => `${ev.event_date ?? ""}T${ev.start_time ?? ""}`;
    const dated = external.filter((ev) => ev.event_date && ev.event_date >= today && ev.event_date <= localIso(until));
    // Soonest first, across every league / standalone; RLS lets a future
    // open event through (see events_public_read in supabase/schema.sql).
    // On the same day ours (neither external nor online) come first, whatever
    // the time — so the next one, highlighted, is ours if that day has one.
    const ours = (ev) => (ev.is_external || ev.is_online ? 1 : 0);
    const next = [...upcoming, ...dated]
      .sort(
        (a, b) =>
          (a.event_date ?? "").localeCompare(b.event_date ?? "") ||
          ours(a) - ours(b) ||
          when(a).localeCompare(when(b)),
      )
      .slice(0, UPCOMING_EVENTS_COUNT);
    // The past ones: the closed (published) ones and those played but not
    // closed yet (since 2026-12-05, user — RLS hides them: pending_events();
    // not one already among the upcoming, just past Rome's midnight) — the
    // latest LATEST_EVENTS_COUNT of them together, so the timeline keeps its
    // length (user: 2 past, the rest upcoming).
    const upcomingIds = new Set(upcoming.map((ev) => ev.id));
    const pending = pendingRows
      .filter((ev) => ev.event_date < today && !upcomingIds.has(ev.id))
      .map((ev) => ({ ...ev, pending: true }));
    const past = [...all.filter((ev) => !ev.is_open), ...pending]
      .sort((a, b) => when(b).localeCompare(when(a)))
      .slice(0, LATEST_EVENTS_COUNT);
    // "Invia lista" on the events the Profilo's Decklist tab offers
    // (js/decklist-form.js setEvents — of the database's decklist_events(),
    // only the next one and the previous one; user, 2026-12-08): the next
    // live event and the latest past one, closed or not; never online or
    // external.
    const liveOf = (ev) => !ev.is_external && !ev.is_online;
    const sendable = new Set([
      ...upcoming.filter(liveOf).slice(0, 1).map((ev) => ev.id),
      ...[...all.filter((ev) => liveOf(ev) && !ev.is_open && ev.event_date < today), ...pending.filter(liveOf)]
        .sort((a, b) => b.event_date.localeCompare(a.event_date))
        .slice(0, 1)
        .map((ev) => ev.id),
    ]);
    if (next.length === 0 && past.length === 0) {
      el.innerHTML = '<p class="page-empty">Nessun evento ancora.</p>';
      return;
    }
    // In time order, top to bottom (like league.html's): the latest played
    // ones (the oldest of them first), then the upcoming ones (the next one
    // first). No "Oggi" row between them since 2026-11-23 (user's choice):
    // the line, red up to the next event, and the cards tell them apart.
    const items = [
      ...past.map((ev) => (ev.pending ? timelineItemHtml(ev, "pending", today, sendable.has(ev.id)) : timelineItemHtml(ev, "played", today))).reverse(),
      ...next.map((ev, i) => timelineItemHtml(ev, i === 0 ? "next" : "future", today, sendable.has(ev.id))),
    ];
    el.innerHTML = `<ol class="home-ev-list">${items.join("")}</ol>`;
    fitTimelineNames(el, signal);
  } catch (err) {
    showError(el, err);
  }
}

// The smallest an event's name is shrunk to; still longer, it's cut ("…").
const TL_NAME_MIN_PX = 12;

// An event's name too long for its card shrunk to fit its line (only as
// much as it needs) instead of being cut with "…". Measured again whenever
// the timeline's width changes — a rotation, or its tab shown (inside a
// hidden tab there's nothing to measure). `signal`: stops with the page.
function fitTimelineNames(el, signal) {
  const fit = () => {
    for (const name of el.querySelectorAll(".home-ev-name")) {
      name.style.fontSize = "";
      const room = name.clientWidth;
      // .home-ev-name is one line (nowrap): scrollWidth is its whole text.
      if (!room || name.scrollWidth <= room) continue;
      const base = parseFloat(getComputedStyle(name).fontSize);
      name.style.fontSize = `${Math.max(TL_NAME_MIN_PX, Math.floor((base * room * 10) / name.scrollWidth) / 10)}px`;
    }
  };
  const observer = new ResizeObserver(fit);
  observer.observe(el);
  signal?.addEventListener("abort", () => observer.disconnect(), { once: true });
}

// --- Classifica ----------------------------------------------------------------------

async function loadLeagueStandings(league) {
  // A still-open (or future) event has no results yet: only the closed ones
  // count as played. The league's total event count (open ones included,
  // even those hidden from visitors) for computeLeaguePoints's best-results
  // cap and the progress. The league's events from the page's shared list
  // of every event (the timeline's — already on its way, no request of its
  // own); the count asked meanwhile, falling back to them (null until known).
  const countRequest = Leagues.eventCount(league.id, null);
  const leagueEvents = (await allEvents()).filter((ev) => ev.league_id === league.id);
  const closed = leagueEvents.filter((ev) => !ev.is_open);
  const [eventsData, count] = await Promise.all([fetchEventsResults(closed), countRequest]);
  const scheduledEvents = count ?? leagueEvents.length;
  return {
    league,
    // Between leagues (the latest one closed): its final standings, the
    // full-attendance bonus included — as league.html's.
    standings: computeLeaguePoints(eventsData, { leagueClosed: !league.is_open, scheduledEvents }),
    // Each player's place before the league's latest event (the ▲ / ▼),
    // only shown while it runs.
    before: previousLeaguePositions(eventsData, closed, { scheduledEvents }),
    played: closed.length,
    scheduled: Math.max(scheduledEvents, closed.length),
  };
}

// The league's name (a link to league.html) — "Conclusa" when it's over —
// with its progress ring on its right; the top LEAGUE_PREVIEW_COUNT as
// sub-cards like league.html's Classifica, each a link to the player, then
// "Classifica completa" and "Regolamento" (js/league-rules.js) under them:
// position chip (while the league runs, with its change since the latest
// event — leaguePosHtml), name + badges, points; a finished league's winner in gold
// with a trophy. The name is plain text inside (a link can't hold another);
// .history-name is where js/me-highlight.js puts "Tu".
function standingsHtml({ league, standings: allStandings, before, played, scheduled }, badgesFor, finished) {
  const href = `league.html?id=${league.id}`;
  const standings = allStandings.slice(0, LEAGUE_PREVIEW_COUNT);
  const head = `
      <div class="home-panel-head">
        ${TROPHY_ICON}<a class="home-panel-title" href="${href}">${escapeHtml(league.name)}</a>
        ${finished ? '<span class="home-finished-chip">Conclusa</span>' : ""}
        ${leagueRingHtml(played, scheduled, { small: true })}
      </div>`;
  // "Regolamento" under the list, beside "Classifica completa" (since
  // 2026-10-30 — it was on the name's line, where the ring is now).
  const rules = `<button type="button" class="section-link dashboard-league-rules" data-league-rules aria-haspopup="dialog">${RULES_ICON}<span>Regolamento</span></button>`;
  if (standings.length === 0) return `${head}<p class="page-empty">Nessun dato per la classifica.</p><p class="dashboard-league-more-row">${rules}</p>`;
  return `${head}
      <ol class="dashboard-standings">
        ${standings
          .map((s, i) => {
            const winner = finished && i === 0;
            const inner = `
            <div class="history-lead">
              ${
                finished
                  ? `<span class="history-pos${i === 0 ? " is-first" : ""}${winner ? " is-winner" : ""}">${winner ? "🏆" : `${i + 1}°`}</span>`
                  : leaguePosHtml(i + 1, before, s.player?.id)
              }
              <span class="dashboard-standings-name">
                <span class="dashboard-standings-name-text history-name">${playerLabel(s.player, { link: false })}</span><span class="dashboard-standings-badges">${badgesFor(s.player)}</span>
              </span>
            </div>
            <div class="dashboard-standings-points">
              <span class="history-stat-value">${s.points}</span>
              <span class="history-stat-label">Punti</span>
            </div>`;
            const cls = `history-item history-split dashboard-standing${winner ? " is-winner" : ""}`;
            return `
        <li>${s.player?.id ? `<a class="${cls}" href="player.html?id=${s.player.id}">${inner}</a>` : `<div class="${cls}">${inner}</div>`}</li>`;
          })
          .join("")}
      </ol>
      <p class="dashboard-league-more-row"><a class="section-link dashboard-league-more" href="${href}">${LIST_ICON}<span>Classifica completa</span></a>${rules}</p>`;
}

// The league in progress (a Topdeck series has no standings — its events
// are on the timeline); none: the latest finished league's final standings,
// "Conclusa".
async function renderStandings(el) {
  try {
    let league = await openLeague();
    let finished = false;
    if (!league) {
      league = (await Leagues.list()).find((l) => !l.is_open && !l.no_points) ?? null;
      finished = Boolean(league);
    }
    if (!league) {
      el.innerHTML = '<p class="page-empty">Nessuna lega ancora.</p>';
      return;
    }
    const [data, badgesFor] = await Promise.all([leagueStandings(league), fetchPlayerBadgesRenderer()]);
    el.innerHTML = standingsHtml(data, badgesFor, finished);
    el.querySelector("[data-league-rules]")?.addEventListener("click", openLeagueRules);
  } catch (err) {
    showError(el, err);
  }
}

// --- Più giocati ---------------------------------------------------------------------

// The Più giocati charts' entries since `cutoffIso`, live and online (the
// Dove bar picks), reused from this browser for CHART_CACHE_MS
// (localStorage "homeCharts3": the cutoff, when, the rows) — a reload or a
// return to the Bacheca within it skips the request. Any storage problem:
// just fetched. ("homeCharts" / "homeCharts2", the keys before the rows
// carried the colour identities / the online ones, are dropped.)
const CHART_CACHE_KEY = "homeCharts3";
const CHART_CACHE_MS = 5 * 60 * 1000;
try {
  localStorage.removeItem("homeCharts");
  localStorage.removeItem("homeCharts2");
} catch {
  // No storage: nothing to drop.
}
async function chartEntries(cutoffIso) {
  try {
    const cached = JSON.parse(localStorage.getItem(CHART_CACHE_KEY) ?? "null");
    if (cached?.cutoff === cutoffIso && Date.now() - cached.at < CHART_CACHE_MS) return cached.rows;
  } catch {
    // Unreadable: fetched below.
  }
  const rows = await EventEntries.listForChartsSince(cutoffIso, { withOnline: true });
  try {
    localStorage.setItem(CHART_CACHE_KEY, JSON.stringify({ cutoff: cutoffIso, at: Date.now(), rows }));
  } catch {
    // Full / private mode: not kept, no matter.
  }
  return rows;
}

// Dal vivo / Online / Tutto above the charts (js/where-filter.js — user,
// 2026-11-16): the page's own choice, Dal vivo to start with, shown only
// when the window has entries of both kinds; a change redraws the charts
// from the same rows (no request).
async function renderCommandersSection(el, signal) {
  const where = initWhereFilter({ signal, remember: false });
  try {
    const cutoff = new Date();
    cutoff.setMonth(cutoff.getMonth() - TOP_COMMANDERS_WINDOW_MONTHS);
    const cutoffIso = localIso(cutoff);
    // Only the window's entries, already date-filtered by the database —
    // kept in this browser for a few minutes (chartEntries), the charts'
    // slowest part, since they change only when an event is published.
    const allEntries = await chartEntries(cutoffIso);
    if (signal?.aborted) return;
    where.setEvents(allEntries.map((e) => e.event).filter(Boolean));
    drawCharts(el, allEntries.filter((e) => inWhere(where.value, e.event ?? {})));
    where.onChange(() => drawCharts(el, allEntries.filter((e) => inWhere(where.value, e.event ?? {}))));
  } catch (err) {
    showError(el, err);
  }
}

// The three charts over `entries`, drawn into a fresh element each time (the
// bubble charts' listeners go with the one they replace); the carousel
// given `el` itself, so it drops its previous ‹ • ›.
function drawCharts(el, entries) {
  try {
    // Primary commander only, same as the Commanders page's own chart —
    // counting the partner too would let one appearance count twice and
    // push the shares past 100%. Archetypes counted over the same entries
    // (one per entry), same as the Archetipi page's own Metashare chart.
    // (The archetypes' shares over the entries with one: an entry imported
    // from endstep has none until the admin sets it — migration 038.)
    const counts = new Map(); // commander id -> { name, count }
    const archetypeCounts = new Map(ARCHETYPES.map((a) => [a, 0]));
    let total = 0;
    let withArchetype = 0;
    for (const e of entries) {
      if (!e.commander) continue;
      total += 1;
      const key = e.commander.id;
      if (!counts.has(key)) counts.set(key, { id: key, name: e.commander.name, count: 0 });
      counts.get(key).count += 1;
      if (archetypeCounts.has(e.archetype)) {
        archetypeCounts.set(e.archetype, archetypeCounts.get(e.archetype) + 1);
        withArchetype += 1;
      }
    }

    if (total === 0) {
      el.innerHTML = '<p class="page-empty">Nessun dato per il grafico.</p>';
      return;
    }

    const ranked = Array.from(counts.values()).sort((a, b) => b.count - a.count);
    const top = ranked.slice(0, TOP_COMMANDERS_COUNT);
    const otherCount = ranked.slice(TOP_COMMANDERS_COUNT).reduce((sum, r) => sum + r.count, 0);

    // The commanders as bubbles with their art, each a link to its page.
    const chartRows = top.map((r, i) => ({
      label: r.name,
      share: (r.count / total) * 100,
      color: CHART_COLORS[i],
      href: `commander.html?id=${r.id}`,
      card: r.name,
    }));
    if (otherCount > 0) chartRows.push({ label: "Altri", share: (otherCount / total) * 100, color: OTHER_COLOR, bubble: false });

    // The archetypes as flat bubbles, each a link to its page.
    const archetypeRows = ARCHETYPES.map((a) => ({
      label: a,
      share: withArchetype ? (archetypeCounts.get(a) / withArchetype) * 100 : 0,
      color: ARCHETYPE_COLORS[a],
      href: `archetype.html?id=${a}`,
      icon: archetypeIcon(a, "bubble-icon"),
    })).sort((a, b) => b.share - a.share);

    // The same whole-block carousel as the Comandanti/Archetipi charts
    // (js/chart-carousel.js): two side by side once the card is wide
    // enough (.chart-carousel-host in styles.css — the full width on a
    // computer), else one at a time. Each slide carries its own title,
    // "(ultimi 3 mesi)" and "Vedi tutti"; the ‹ • › controls under the card.
    // The colours (colorBubbleRows: each colour's share of the decks playing
    // it, the partner's colours included) third, "Vedi tutti" to Comandanti
    // — its "Colori più giocati" chart.
    const periodLabel = `(ultimi ${TOP_COMMANDERS_WINDOW_MONTHS} mesi)`;
    const seeAll = (href) => `<a class="section-link" href="${href}">Vedi tutti</a>`;
    const body = document.createElement("div");
    el.replaceChildren(body);
    body.innerHTML = `
      <div class="chart-grid">
        ${renderBubbleChart(chartRows, "Nessun dato per il grafico.", "Commander più giocati", {
          subtitle: periodLabel,
          footer: seeAll("commanders.html"),
        })}
        ${renderBubbleChart(archetypeRows, "Nessun dato per il grafico.", "Archetipi più giocati", {
          subtitle: periodLabel,
          footer: seeAll("archetypes.html"),
        })}
        ${renderBubbleChart(colorBubbleRows(entries), "Nessun dato per il grafico.", "Colori più giocati", {
          subtitle: periodLabel,
          footer: seeAll("commanders.html"),
        })}
      </div>`;
    initBubbleChart(body);
    initChartCarousel(el, { navAfter: document.getElementById("dashboard-charts-card") });
  } catch (err) {
    showError(el, err);
  }
}

// In-app page (js/router.js): mounted by the router on this page's <main>
// (data-page), on first load and after each in-app navigation; `signal`
// aborts when the page is left. Two steps: the page is shown once Eventi and
// Classifica have settled (success or already-shown error); Più giocati —
// the slowest, its data and the commanders' art — keeps its own shimmering
// placeholder (index.html .home-charts-sk) until its charts are in.
// --- Recap -------------------------------------------------------------------------

// The recaps due (events played in the last RECAP_DAYS days, seasons over
// in the last SEASON_DAYS, below) on top — story bubbles (its
// winner's commander art in a turning red-gold ring — grey once watched,
// js/event-recap.js recapSeen —, "Nuovo · Recap", the event, who won with
// what; the whole card a button) opening its recap's stories. Nothing when there's none
// (or it can't be read).
const RECAP_DAYS = 7;
const PLAY_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"></path></svg>';

// Whether a recap card is likely before anything loads — for the loading
// skeleton's card placeholder (.sk-recap; index.html's inline script makes
// the same guess before the first paint): what the last visit saw, kept in
// localStorage "homeRecapHint" — the last day its recap card was due
// ("until"), and the next event's date then ("next"), which may have been
// played since (within RECAP_DAYS).
const HINT_KEY = "homeRecapHint";

function recapLikely() {
  try {
    const hint = JSON.parse(localStorage.getItem(HINT_KEY) || "null");
    const today = isoDaysAgo(0);
    return Boolean(hint && ((hint.until && today <= hint.until) || (hint.next && hint.next <= today && hint.next >= isoDaysAgo(RECAP_DAYS))));
  } catch {
    return false;
  }
}

function rememberRecapHint(until, next) {
  try {
    localStorage.setItem(HINT_KEY, JSON.stringify({ until, next }));
  } catch {
    // No storage: no guess next time.
  }
}

function isoDaysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return localIso(d);
}

// A season just over: a closed league (not a Topdeck series) whose last
// event was within SEASON_DAYS — its season recap (js/event-recap.js
// openSeasonRecap), beside the events' own.
const SEASON_DAYS = 14;

const plusDays = (iso, days) => {
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() + days);
  return localIso(d);
};

// The closed real leagues whose last played event is on or after `cutoff`:
// [{ id, last }], newest first.
function recentSeasons(events, cutoff) {
  const lastByLeague = new Map();
  for (const e of events) {
    if (e.is_open || !e.event_date || !e.league || e.league.is_open || e.league.no_points) continue;
    if ((lastByLeague.get(e.league_id) ?? "") < e.event_date) lastByLeague.set(e.league_id, e.event_date);
  }
  return [...lastByLeague.entries()]
    .filter(([, d]) => d >= cutoff)
    .sort((a, b) => b[1].localeCompare(a[1]))
    .map(([id, last]) => ({ id, last }));
}

// Every recap due now: each event played in the last RECAP_DAYS, each
// season over in the last SEASON_DAYS — with what its card / bubble shows.
// Not yet watched first, then newest first. A failed one is left out.
async function dueRecaps(events) {
  const eventItems = events
    .filter((e) => !e.is_open && e.event_date && e.event_date >= isoDaysAgo(RECAP_DAYS))
    .map(async (e) => {
      const data = await loadRecapData(e.id);
      if (!data.winner) return null;
      return {
        date: e.event_date,
        until: plusDays(e.event_date, RECAP_DAYS),
        seenId: e.id,
        seen: recapSeen(e.id),
        kicker: "Nuovo · Recap",
        short: "Recap",
        title: data.name,
        // Under its name in the bar (a computer): its league and day.
        sub: [e.league?.name, shortDay(e.event_date)].filter(Boolean).join(" · "),
        line: `Vince ${escapeHtml(data.winner.player?.name)} con ${escapeHtml(data.winnerCommander)}`,
        art: data.winnerCommander,
        open: () => openEventRecap(e.id),
      };
    });
  const seasonItems = recentSeasons(events, isoDaysAgo(SEASON_DAYS)).map(async ({ id, last }) => {
    const data = await loadSeasonData(id);
    if (!data.champion) return null;
    return {
      date: last,
      until: plusDays(last, SEASON_DAYS),
      seenId: `league:${id}`,
      seen: seasonRecapSeen(id),
      kicker: "Nuovo · Recap della stagione",
      short: "Stagione",
      title: data.name,
      sub: "Recap della stagione",
      line: `Campione ${escapeHtml(data.champion.player?.name)} con ${escapeHtml(data.championCommander)}`,
      art: data.championCommander,
      open: () => openSeasonRecap(id),
    };
  });
  const settled = await Promise.allSettled([...eventItems, ...seasonItems]);
  return settled
    .map((r) => (r.status === "fulfilled" ? r.value : null))
    .filter(Boolean)
    .sort((a, b) => a.seen - b.seen || a.date.localeCompare(b.date));
}

// The sections' headings' icons on a computer (the touch screens' tabs'
// own): a trophy before the league's name (Eventi's calendar: index.html).
const TROPHY_ICON =
  '<svg class="home-head-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 21h8M12 17v4"></path><path d="M7 4h10v5a5 5 0 0 1-10 0Z"></path><path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3"></path></svg>';

const RING_HTML = `<span class="recap-ring"><span class="recap-ring-art"></span><span class="recap-ring-play">${PLAY_ICON}</span></span>`;

// "25 ott": a recap's day, under its name in the bar.
const shortDay = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString(locale(), { day: "numeric", month: "short" }).replace(".", "");

// The recaps as a row of compact bubbles, like a social app's stories (one
// or several alike — since 2026-10-28 also a single one, which was a wide
// card): the ring with the art and just its kind under it ("Recap" /
// "Stagione" — the name only in its aria-label, since 2026-10-28). On a
// computer (option A3 of a mockup, 2026-10-30) the row is one white bar the
// whole width, the stories its equal parts: the ring, then its kind, name
// and `sub` beside it (.recap-bubble-name / -sub, hidden on touch screens).
function recapBubblesHtml(items) {
  return `
      <div class="recap-bubbles" role="list">${items
        .map(
          (item) => `
        <button type="button" class="recap-bubble${item.seen ? " is-seen" : ""}" role="listitem" data-recap="${escapeHtml(item.seenId)}" aria-label="${escapeHtml(
            `${item.kicker.replace("Nuovo · ", "")}: ${item.title}`
          )}">
          ${RING_HTML}
          <span class="recap-bubble-text">
            <small>${item.short}</small>
            <b class="recap-bubble-name">${escapeHtml(item.title)}</b>
            ${item.sub ? `<span class="recap-bubble-sub">${escapeHtml(item.sub)}</span>` : ""}
          </span>
        </button>`
        )
        .join("")}
      </div>`;
}

async function renderRecapCard(el, signal) {
  try {
    const [events, upcoming] = await Promise.all([allEvents(), upcomingEvents().catch(() => [])]);
    // The recaps and the other stories (js/stories.js: a new video, the
    // month's meta) in one row: not yet watched first, the watched ones
    // last — each group in chronological order, oldest first (a social
    // app's stories).
    const [recaps, others] = await Promise.all([dueRecaps(events), dueStories()]);
    const items = [...recaps, ...others].sort((a, b) => a.seen - b.seen || a.date.localeCompare(b.date));
    // For the next visit's loading skeleton (recapLikely): the last day any
    // not yet watched one is due (the watched ones aren't shown, below).
    const next = upcoming[0]?.event_date ?? null;
    const unseen = items.filter((i) => !i.seen);
    rememberRecapHint(unseen.length ? unseen.map((i) => i.until).sort().at(-1) : null, next);
    // All watched (user's request, 2026-11-07): no bar, the rest of the page
    // moves up. A recap stays on its event's page ("▶ Recap").
    if (signal.aborted || !unseen.length) return;
    el.innerHTML = recapBubblesHtml(items);
    el.hidden = false;
    for (const item of items) {
      const btn = el.querySelector(`[data-recap="${CSS.escape(item.seenId)}"]`);
      // A commander's art, or (a video) its thumbnail.
      const ring = btn.querySelector(".recap-ring-art");
      if (item.thumb) {
        ring.style.backgroundImage = `url("${item.thumb}")`;
        ring.classList.add("is-loaded");
      } else if (item.art) createArtPainter(ring)(item.art.split(" / ")[0]);
      btn.addEventListener("click", item.open);
    }
    // Watching the last one not yet seen hides the bar there and then,
    // behind the stories' player (it marks a story seen as it opens), so the
    // page has moved up by the time it's closed.
    document.addEventListener(
      "recap:seen",
      (e) => {
        el.querySelector(`[data-recap="${CSS.escape(e.detail)}"]`)?.classList.add("is-seen");
        if (el.querySelector(".recap-bubble:not(.is-seen)")) return;
        el.hidden = true;
        rememberRecapHint(null, next);
      },
      { signal }
    );
  } catch (err) {
    console.error(err);
  }
}

export function mount({ signal = new AbortController().signal } = {}) {
  shared = new Map();
  // The skeleton's recap placeholder (in-app navigation: the inline script
  // in index.html doesn't run then).
  const skRecap = document.querySelector(".sk-page.is-home .sk-recap");
  if (skRecap) skRecap.hidden = !recapLikely();
  initTabs(document.querySelector(".home-tabs"));
  renderCommandersSection(document.getElementById("dashboard-commanders-content"), signal);
  return Promise.allSettled([
    renderTimeline(document.getElementById("home-timeline"), signal),
    renderStandings(document.getElementById("dashboard-leagues-content")),
    renderRecapCard(document.getElementById("home-recap"), signal),
  ]).then(() => hidePageLoading(signal));
}
