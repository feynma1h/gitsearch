/* Light/dark toggle. index.html sets body[data-th] inline before first paint
 * so there's no flash; this keeps it tracking the system preference until the
 * user picks a side, after which the choice persists and the system stops
 * mattering. Both palettes are designed, not inverted — see styles.css.
 *
 * A switch runs as a view transition: the browser cross-fades a picture of
 * the old page into the new one, so every surface changes together. Where
 * view transitions aren't supported the switch is instant, which is still
 * all of a piece. */
import { $ } from "./dom.js";

const KEY = "gitsearch-theme";

export function initTheme() {
  const toggle = $("theme");
  const chromeColors = document.querySelectorAll('meta[name="theme-color"]');
  let chosen = null;
  try { chosen = localStorage.getItem(KEY); } catch (e) {}

  // The icon is CSS's job; the label and the browser's bar color are ours.
  function sync() {
    const dark = document.body.dataset.th === "dark";
    toggle.setAttribute("aria-label", dark ? "Switch to the light theme" : "Switch to the dark theme");
    const bg = getComputedStyle(document.body).getPropertyValue("--bg").trim();
    chromeColors.forEach(m => { m.content = bg; });
  }
  sync();

  function apply(th) {
    if (document.body.dataset.th === th) return;
    const swap = () => { document.body.dataset.th = th; sync(); };
    if (!document.startViewTransition) { swap(); return; }
    // A transition skipped midway (a resize, a hidden tab) still swaps the
    // theme; only its animation is lost, so the rejection is no news.
    document.startViewTransition(swap).ready.catch(() => {});
  }

  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", e => {
    if (!chosen) apply(e.matches ? "dark" : "light");
  });

  toggle.addEventListener("click", () => {
    chosen = document.body.dataset.th === "dark" ? "light" : "dark";
    try { localStorage.setItem(KEY, chosen); } catch (e) {}
    apply(chosen);
  });
}
