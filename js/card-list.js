// The art-card lists — Comandanti's decks (js/commanders-page.js) and
// Giocatori's players (js/players-page.js): their arts and, on phones, the
// stack.
//
// The arts: Scryfall's art_crop, by card name (its default printing) or by a
// printing's id (a player card's chosen "Versione"), asked in one batched
// request to Scryfall's collection (75 a request — one call per card went
// over Scryfall's 10 a second on a list) and remembered in this browser for
// ART_DAYS (asking took ~1.6s a visit), all dropped together once that old,
// so a changed art comes back. Never rejects: an art not found just isn't
// there (the card keeps its dark backdrop).

const ART_KEY = "commanderArts";
const ART_DAYS = 30;
const arts = new Map();
let artsSince = Date.now();
try {
  const saved = JSON.parse(localStorage.getItem(ART_KEY) ?? "null");
  if (saved && Date.now() - saved.at < ART_DAYS * 864e5) {
    artsSince = saved.at;
    for (const [key, url] of Object.entries(saved.urls)) arts.set(key, url);
  }
} catch {
  // No storage, or an old unreadable value: asked again.
}
// Asked this visit (found or not): never asked twice.
const asked = new Set();

const artKey = (name, print = null) => (print ? `print:${print}` : String(name).toLowerCase());

/** The art's URL if already known (remembered or fetched), else null. */
export const knownArt = (name, print = null) => arts.get(artKey(name, print)) ?? null;

/**
 * Fetches the arts not known yet — `wanted`: [{ name, print? }] — then
 * remembers them. Resolves once they're known (or given up on).
 */
export async function fetchArts(wanted) {
  const missing = new Map();
  for (const { name, print = null } of wanted) {
    if (!name && !print) continue;
    const key = artKey(name, print);
    if (!arts.has(key) && !asked.has(key)) missing.set(key, print ? { id: print } : { name });
  }
  if (!missing.size) return;
  for (const key of missing.keys()) asked.add(key);
  const identifiers = [...missing.values()];
  for (let i = 0; i < identifiers.length; i += 75) {
    try {
      const res = await fetch("https://api.scryfall.com/cards/collection", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ identifiers: identifiers.slice(i, i + 75) }),
      });
      if (!res.ok) continue;
      for (const card of (await res.json()).data ?? []) {
        const url = (card.image_uris ?? card.card_faces?.[0]?.image_uris)?.art_crop;
        if (!url) continue;
        if (missing.has(`print:${card.id}`)) arts.set(`print:${card.id}`, url);
        // By name: under the full name and each face's (a double-faced
        // commander may be stored by its front face's) — only the names
        // asked by name, so a chosen printing never stands for the default.
        for (const name of [card.name, ...(card.card_faces ?? []).map((f) => f.name)]) {
          if (missing.has(name.toLowerCase())) arts.set(name.toLowerCase(), url);
        }
      }
    } catch (err) {
      console.error(err);
    }
  }
  try {
    localStorage.setItem(ART_KEY, JSON.stringify({ at: artsSince, urls: Object.fromEntries(arts) }));
  } catch {
    // No storage: asked again next visit.
  }
}

// Phones (touch, up to 640px): the cards one a row, stacked — each card's
// slot (.cmd-card-slot) sticky (css/5) just under the sub-tabs' sticky row —
// its place measured here (--cmd-stick, STACK_GAP under it) — the next one
// sliding over it; the card being covered shrunk (from its top edge —
// lifted, it peeked out above the next one) and darkened by how much of it
// is covered. Darkened by a brightness filter (`darken: "filter"` — a plain
// art card, cheap) or by the card's own dark overlay (`"overlay"`:
// --stack-dim, css/5 — a player card's layers, foil and frame are costly to
// filter on every frame).
//
// Light on every frame (since 2026-12-03 — measured: every card measured
// each frame, and every card passed still stuck in the pile, invisible but
// a screen layer of its own, made the scrolling heavy, ~10× the plain list's
// frame time with a slowed CPU):
// - Only the cards round the top of the pile are measured: `top` (the
//   last one stuck, the one being covered) is followed from frame to frame —
//   down while the next one is stuck too, up while it's no longer stuck
//   itself — and only it and the next one are read.
// - The cards passed (wholly covered) are released: not sticky any more
//   (inline position: static) and hidden, they just scroll away above —
//   nothing in the page moves, sticky keeping their place in the flow; made
//   sticky again the moment they start being uncovered, scrolling back up.
const STACK_MEDIA = "(max-width: 640px)";
// The cards stop this far under the sub-tabs (user, 2026-12-03: 10px read as
// touching them, their shadow taking most of it).
const STACK_GAP = 18;

export function initCardStack(listEl, signal, { darken = "filter" } = {}) {
  const media = matchMedia(STACK_MEDIA);
  const touch = document.documentElement.classList.contains("nav-mobile");
  let raf = 0;
  // The pile's state, for the slots on the page: the top card's index, how
  // many are released (all those before `released`), the card styled last.
  let slots = [];
  let top = 0;
  let released = 0;
  let styled = null;

  const unstyle = (card) => {
    card.style.removeProperty("transform");
    card.style.removeProperty("filter");
    card.style.removeProperty("--stack-dim");
    card.style.removeProperty("visibility");
  };
  const release = (i) => {
    slots[i].style.position = "static";
    unstyle(slots[i].firstElementChild);
    slots[i].firstElementChild.style.visibility = "hidden";
  };
  const restore = (i) => {
    slots[i].style.removeProperty("position");
    unstyle(slots[i].firstElementChild);
  };
  const reset = () => {
    for (let i = 0; i < released; i++) restore(i);
    if (styled) unstyle(styled);
    top = 0;
    released = 0;
    styled = null;
  };

  const update = () => {
    raf = 0;
    const on = touch && media.matches;
    listEl.classList.toggle("is-stacked", on);
    // A redrawn list (filters, search, sort): new slots, nothing styled.
    const now = listEl.querySelectorAll(".cmd-card-slot");
    if (now[0] !== slots[0] || now.length !== slots.length) {
      if (slots[0]?.isConnected) reset();
      slots = [...now];
      top = 0;
      released = 0;
      styled = null;
    }
    if (!on || !slots.length) {
      if (released || styled) reset();
      return;
    }
    const row = document.querySelector("main .meta-row");
    const stick = row ? (parseFloat(getComputedStyle(row).top) || 0) + row.offsetHeight + STACK_GAP : STACK_GAP;
    listEl.style.setProperty("--cmd-stick", `${stick}px`);

    // Reads: the top card, followed from where it was (a fast flick: a few
    // steps more, this frame only). A released card's place is its own, in
    // the flow — above the line, as if stuck.
    // Where a stuck card is on screen: the line, moved with the list while
    // its entrance still slides it (entrance-fade-up's translateY — the
    // stuck cards a few px lower then, not seen as stuck).
    const grid = slots[0].parentElement;
    const transform = grid ? getComputedStyle(grid).transform : "none";
    const line = stick + (transform && transform !== "none" ? new DOMMatrixReadOnly(transform).m42 : 0);
    const stuck = (i) => slots[i].getBoundingClientRect().top <= line + 0.5;
    if (top >= slots.length) top = slots.length - 1;
    while (top + 1 < slots.length && stuck(top + 1)) top += 1;
    while (top > 0 && !stuck(top)) top -= 1;
    const next = top + 1 < slots.length ? slots[top + 1].getBoundingClientRect().top : Infinity;
    const cover = Math.max(0, Math.min(1, 1 - (next - line) / (slots[top].offsetHeight || 1)));

    // Writes: the cards before the top one released, those after it (back
    // above the line, scrolling up) sticky again; the top one shrunk and
    // darkened — hidden once wholly covered.
    // (The card styled last cleared first: released after, it stays hidden.)
    const card = slots[top].firstElementChild;
    if (styled && styled !== card) unstyle(styled);
    styled = null;
    for (let i = released; i < top; i++) release(i);
    for (let i = top; i < released; i++) restore(i);
    released = top;
    if (cover > 0) {
      card.style.transform = `scale(${(1 - 0.07 * cover).toFixed(3)})`;
      if (darken === "overlay") card.style.setProperty("--stack-dim", (0.4 * cover).toFixed(3));
      else card.style.filter = `brightness(${(1 - 0.4 * cover).toFixed(3)})`;
      card.style.visibility = cover >= 1 ? "hidden" : "";
      styled = card;
    } else {
      unstyle(card);
    }
  };
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(update);
  };
  // Every frame for SETTLE_MS: after the list is drawn and after the router
  // puts the scroll back (going back to the list) the cards only reach their
  // places once the page's transition and the list's entrance are over —
  // with no scroll then, the pile stayed as it was: back to a card 30 down,
  // every card above it stuck at the top, visible, their arts fading in one
  // over another — seconds of flicker (user, 2026-12-04).
  const SETTLE_MS = 1200;
  let settleUntil = 0;
  const settle = () => {
    const loop = !settleUntil;
    settleUntil = performance.now() + SETTLE_MS;
    if (!loop) return;
    const step = () => {
      if (signal.aborted || performance.now() > settleUntil) {
        settleUntil = 0;
        return;
      }
      update();
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  if (touch) {
    addEventListener("scroll", schedule, { passive: true, signal });
    addEventListener("resize", schedule, { signal });
    media.addEventListener("change", schedule, { signal });
    document.addEventListener("app:scroll-restored", settle, { signal });
  }
  return { update: () => (touch ? settle() : schedule()) };
}
