/* "Show me how to use it" — the per-repo quick-start guide.
 *
 * First generation for a repo takes ~10-20s while the server reads the repo's
 * files, so the wait is narrated rather than spun. After that the guide is
 * cached server-side and in this session, and opens instantly. */
import { el } from "./dom.js";
import { GUIDE_URL } from "./config.js";
import { guideCache, noteModel } from "./session.js";
import { renderGuide } from "./markdown.js";
import { open, close, morph } from "./motion.js";

const LABELS = {
  show: "Show me how to use it",
  loading: "Reading the repo…",
  hide: "Hide the guide",
};
const BOOK =
  `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.2C6.8 2.2 5 2 3 2v10.5c2 0 3.8.2 5 1.3 1.2-1.1 3-1.3 5-1.3V2c-2 0-3.8.2-5 1.2Z"/><path d="M8 3.2v10.6"/></svg>`;

/* The button that opens a result's guide. Every label it can show is in it
 * at once, stacked in one grid cell, so it is always as wide as the longest
 * and "Why this rank?" beside it holds still; CSS shows the one that matches
 * data-state. */
export function guideButton() {
  const btn = el("button", "guide-btn");
  btn.type = "button";
  const stack = el("span", "btn-labels");
  for (const [state, text] of Object.entries(LABELS)) {
    const label = el("span");
    label.dataset.label = state;
    label.innerHTML = BOOK;
    label.append(text);
    stack.appendChild(label);
  }
  btn.appendChild(stack);
  setGuideBtn(btn, "show", false);
  return btn;
}

function setGuideBtn(btn, state, expanded) {
  btn.dataset.state = state;
  btn.setAttribute("aria-label", LABELS[state]);
  btn.setAttribute("aria-expanded", String(expanded));
}

/* `slot` is the region under the result's buttons that the guide opens in.
 * Its data-open says whether it is open (or loading), which a check of its
 * children can't: they stay put while it animates closed. */
export function toggleGuide(hit, btn, slot) {
  if (slot.dataset.open) {                   // open or loading -> close/cancel
    delete slot.dataset.open;
    slot.dataset.seq = (+slot.dataset.seq || 0) + 1;   // invalidate in-flight load
    close(slot).then(closed => { if (closed) slot.replaceChildren(); });
    setGuideBtn(btn, "show", false);
    return;
  }
  slot.dataset.open = "1";
  const known = guideCache.get(hit.repo_id);
  if (known) {
    slot.replaceChildren(renderGuide(known.md, known.badge));
    open(slot);
    setGuideBtn(btn, "hide", true);
    return;
  }
  loadGuide(hit, btn, slot);
}

async function loadGuide(hit, btn, slot) {
  const seq = (+slot.dataset.seq || 0) + 1;
  slot.dataset.seq = seq;
  const live = () => +slot.dataset.seq === seq;

  const waiting = el("div", "guide-panel guide-waiting");
  const dot = el("span", "pulse-dot"); dot.setAttribute("aria-hidden", "true");
  const headline = el("p", "headline", `Reading ${hit.full_name}’s files…`);
  waiting.append(dot, headline, el("p", "sub",
    "We’re writing this from the repo’s actual files — 10 to 20 seconds, one time only. After that it opens instantly."));
  // A retry swaps the failure note for this in place; a first load opens it.
  if (slot.hidden) { slot.replaceChildren(waiting); open(slot); }
  else morph(slot, () => slot.replaceChildren(waiting));
  setGuideBtn(btn, "loading", true);

  const stageTimer = setTimeout(() => {
    if (live()) headline.textContent = "Putting the steps together…";
  }, 6500);

  try {
    const resp = await fetch(GUIDE_URL(hit.repo_id));
    if (!live()) return;
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!live()) return;
    const badge = data.cached ? "saved from earlier — opens instantly" : "generated just now";
    guideCache.set(hit.repo_id, { md: data.guide || "", badge });
    noteModel("guide", data.model);
    morph(slot, () => slot.replaceChildren(renderGuide(data.guide || "", badge)));
    setGuideBtn(btn, "hide", true);
  } catch (err) {
    if (!live()) return;
    const failed = el("div", "guide-panel guide-failed");
    failed.append(
      el("p", "headline", "We couldn’t put the guide together."),
      el("p", "sub", "The repo’s files didn’t load on our side. This usually passes — try once more."));
    const retry = el("button", "retry-btn", "Try again");
    retry.type = "button";
    retry.addEventListener("click", () => loadGuide(hit, btn, slot));
    failed.appendChild(retry);
    morph(slot, () => slot.replaceChildren(failed));
    setGuideBtn(btn, "show", true);
  } finally {
    clearTimeout(stageTimer);
  }
}
