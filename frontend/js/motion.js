/* Regions that open and close in place.
 *
 * Opening a region grows its height on the page's spring (--spring in
 * styles.css) as it fades in, so whatever sits below glides down instead of
 * jumping; closing runs the same path back. Every animation starts from what
 * is on screen at that moment: close a panel that is still opening and it
 * shrinks from the height it had reached, not from its full size, and
 * reopening it mid-close turns it around where it is.
 *
 * A region is any element whose spacing lives inside it (class="region" in
 * the markup: a wrapper with no padding or border, whose children's margins
 * stay inside its height). Closed means `hidden`. Callers own what's inside;
 * these functions only move it. With reduced motion nothing slides: regions
 * appear with a short fade and disappear at once.
 */

export const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const live = new WeakMap();   // element -> { anim, opening, done }

function spring() {
  const root = getComputedStyle(document.documentElement);
  const dur = root.getPropertyValue("--spring-dur").trim();
  const ms = parseFloat(dur) * (dur.endsWith("ms") ? 1 : 1000);
  return {
    easing: root.getPropertyValue("--spring").trim().replace(/\s+/g, " ") || "ease-out",
    duration: ms > 0 ? ms : 500,
  };
}

// What the element shows right now, mid-animation included.
function shown(el) {
  if (el.hidden) return { height: 0, opacity: 0 };
  return { height: el.getBoundingClientRect().height, opacity: +getComputedStyle(el).opacity };
}

function stop(el) {
  const entry = live.get(el);
  if (!entry) return;
  live.delete(el);
  entry.anim.cancel();
  el.style.overflow = "";
}

function run(el, from, to, opening, onEnd) {
  el.style.overflow = "hidden";
  const anim = el.animate(
    { height: [`${from.height}px`, `${to.height}px`], opacity: [from.opacity, to.opacity] },
    { ...spring(), fill: "forwards" });
  const done = anim.finished.then(() => {
    live.delete(el);
    onEnd?.();
    anim.cancel();          // drop the held last frame; the element's own size takes over
    el.style.overflow = "";
    return true;
  }, () => false);          // interrupted: whichever animation replaced it owns the element
  live.set(el, { anim, opening, done });
  return done;
}

/* Show a closed or closing region, growing from wherever it is now.
 * Resolves true once it's fully open, false if something closed it first. */
export function open(el) {
  const entry = live.get(el);
  if (entry ? entry.opening : !el.hidden) return entry ? entry.done : Promise.resolve(true);
  const from = shown(el);
  stop(el);
  el.hidden = false;
  if (reduced.matches) {
    el.animate({ opacity: [from.opacity, 1] }, { duration: 200, easing: "ease-out" });
    return Promise.resolve(true);
  }
  return run(el, from, { height: el.getBoundingClientRect().height, opacity: 1 }, true);
}

/* Hide an open or opening region, shrinking from wherever it is now.
 * Resolves true once it's hidden, false if something reopened it first. */
export function close(el) {
  const entry = live.get(el);
  if (entry ? !entry.opening : el.hidden) return entry ? entry.done : Promise.resolve(true);
  const from = shown(el);
  stop(el);
  if (reduced.matches) { el.hidden = true; return Promise.resolve(true); }
  return run(el, from, { height: 0, opacity: 0 }, false, () => { el.hidden = true; });
}

/* Swap what an open region holds, and ease its height to fit the new
 * content rather than snapping. */
export function morph(el, change) {
  const from = shown(el);
  stop(el);
  change();
  if (el.hidden) return;
  const fresh = el.firstElementChild;
  fresh?.animate({ opacity: [0, 1] }, { duration: 250, easing: "ease-out" });
  const to = { height: el.getBoundingClientRect().height, opacity: 1 };
  if (reduced.matches || (Math.abs(to.height - from.height) < 1 && from.opacity === 1)) return;
  run(el, from, to, true);
}
