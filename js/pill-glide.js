// The chosen item's pill moves to the new one instead of jumping (user,
// 2026-12-23 — as the house's sites do, home-server's kit/casa.js "Pill
// glide"): a ghost pill goes from the old spot to the new one, the front edge
// first with a little overshoot, the back edge after it, while the real item
// stays unfilled until the ghost lands (styles.css "Pill glide").
//
// Every switcher is listed in GROUPS; it's watched for its chosen item
// changing, so their own handlers know nothing of this. A new .profile-tabs or
// .where-filter needs nothing. Nothing with reduced motion.

// box: the switcher; items: its choices; on: whether one is chosen.
// click: glides only on a click inside it (not when a page's script paints a
// saved choice at load); without it any change does (the navigation bars,
// which also change on back / forward).
// redrawn: the whole switcher is written again on a change (js/moxfield.js),
// so its choice is remembered on the element around it, by data-kind.
// pill: on touch screens the bars' pill is this child's ::before, not the item.
const pressed = (el) => el.getAttribute("aria-pressed") === "true";
const active = (el) => el.classList.contains("is-active");
const GROUPS = [
  { box: ".profile-tabs", items: ".profile-tab", on: active, click: true },
  { box: ".where-filter", items: ".where-opt", on: active, click: true },
  { box: ".cmp-seg", items: "button", on: pressed, click: true },
  { box: ".social-chips", items: ".social-chip", on: active, click: true, redrawn: true },
  { box: ".site-nav-inner", items: ".nav-link", on: (el) => el.dataset.nav === document.body.dataset.activeNav },
  { box: ".tab-bar", items: ".tab-bar-link", on: (el) => el.classList.contains("is-current"), pill: ".tab-bar-icon" },
  { box: ".admin-tabs-inner", items: ".admin-tab", on: active, pill: ".admin-tab-icon-wrap" },
];

const last = new WeakMap(); // box -> its chosen item, as last seen
const runs = new WeakMap(); // box -> ends the glide in progress
let clicked = null; // { target, time }
// The Meta pages' tabs are links, each page with its own copy: the one chosen
// on the page being left, by href (null once no such tabs are on screen).
let metaHref = null;

const pillOf = (group, item) => {
  const child = group.pill && document.documentElement.classList.contains("nav-mobile") && item.querySelector(group.pill);
  return child ? { el: child, pseudo: "::before" } : { el: item, pseudo: null };
};

function glide(group, box, from, to) {
  runs.get(box)?.();
  const a = pillOf(group, from);
  const b = pillOf(group, to);
  const q = box.getBoundingClientRect();
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { l: r.left - q.left - box.clientLeft + box.scrollLeft, t: r.top - q.top - box.clientTop + box.scrollTop, w: r.width, h: r.height };
  };
  const ra = rect(a.el);
  const rb = rect(b.el);
  if (!ra.w || !rb.w) return;

  // (No transitions first: the old item's fill would still be fading out.)
  box.classList.add("pg-run");
  const style = getComputedStyle(b.el, b.pseudo);
  const look = { backgroundColor: style.backgroundColor, backgroundImage: style.backgroundImage, boxShadow: style.boxShadow, borderRadius: style.borderRadius };
  const startColor = a.pseudo ? getComputedStyle(a.el, a.pseudo).backgroundColor : look.backgroundColor;
  // Text / icon colours: the chosen one's turns only as the pill arrives.
  const on = getComputedStyle(b.el).color;
  const off = getComputedStyle(a.el).color;
  to.classList.add("pg-on");

  const keep = { position: box.style.position, top: box.style.top, isolation: box.style.isolation };
  if (getComputedStyle(box).position === "static") {
    // (top too: a switcher made static again keeps its sticky 'top' — the
    // Meta pages' on touch screens — which would push it down meanwhile.)
    box.style.position = "relative";
    box.style.top = "auto";
  }
  box.style.isolation = "isolate";
  const ghost = document.createElement("i");
  ghost.className = "pg-ghost";
  ghost.setAttribute("aria-hidden", "true");
  Object.assign(ghost.style, look);
  box.append(ghost);

  const width = box.clientWidth;
  const forward = rb.l > ra.l;
  const front = { duration: 300, easing: "cubic-bezier(.25,1.25,.4,1)", fill: "both" };
  const back = { duration: 420, delay: 40, easing: "cubic-bezier(.2,0,0,1)", fill: "both" };
  const moves = [
    ghost.animate([{ left: `${ra.l}px` }, { left: `${rb.l}px` }], forward ? back : front),
    ghost.animate([{ right: `${width - ra.l - ra.w}px` }, { right: `${width - rb.l - rb.w}px` }], forward ? front : back),
    ghost.animate([{ top: `${ra.t}px`, height: `${ra.h}px` }, { top: `${rb.t}px`, height: `${rb.h}px` }], back),
    ghost.animate([{ backgroundColor: startColor }, { backgroundColor: look.backgroundColor }], back),
  ];
  const tint = { duration: 180, delay: 90, fill: "backwards" };
  const tints = [b.el.animate([{ color: off }, { color: on }], tint), a.el.animate([{ color: on }, { color: off }], tint)];

  let over = false;
  const done = () => {
    if (over) return;
    over = true;
    runs.delete(box);
    ghost.remove();
    for (const t of tints) t.cancel();
    // (pg-settle: the real fill comes back at once, not by its own fade.)
    box.classList.add("pg-settle");
    box.classList.remove("pg-run");
    to.classList.remove("pg-on");
    Object.assign(box.style, keep);
    requestAnimationFrame(() => requestAnimationFrame(() => box.classList.remove("pg-settle")));
  };
  runs.set(box, done);
  Promise.all(moves.map((m) => m.finished)).then(done, done);
  setTimeout(done, 800); // Never leave the ghost or an unfilled item behind.
}

function check() {
  let meta = null;
  for (const group of GROUPS) {
    for (const box of document.querySelectorAll(group.box)) {
      const items = [...box.querySelectorAll(group.items)];
      const now = items.find((el) => group.on(el)) ?? null;
      const isMeta = box.classList.contains("meta-tabs");
      if (isMeta && now) meta = now.getAttribute("href");
      const host = group.redrawn ? box.parentElement : box;
      let was = last.get(host);
      if (group.redrawn && was) was = items.find((el) => el.dataset.kind === was.dataset.kind) ?? null;
      if (was === undefined && isMeta && metaHref) was = items.find((el) => el.getAttribute("href") === metaHref) ?? null;
      last.set(host, now);
      if (!was || !now || was === now || !box.offsetWidth) continue;
      if (group.click && !isMeta && !(clicked && performance.now() - clicked.time < 1000 && (box.contains(clicked.target) || (group.redrawn && clicked.box === host)))) continue;
      glide(group, box, was, now);
    }
  }
  metaHref = meta;
}

if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
  document.addEventListener("click", (e) => (clicked = { target: e.target, box: e.target.closest?.(".social-chips")?.parentElement, time: performance.now() }), true);
  new MutationObserver(check).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["class", "aria-pressed", "data-active-nav"],
  });
  check();
}
