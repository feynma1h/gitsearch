/* Entry point: the page's five phases, the search itself, and the wiring
 * between the controls and the two of them. Everything that renders a result
 * lives in results.js; everything about a guide lives in guide.js. */
import { $, el } from "./dom.js";
import { SEARCH_URL, EXAMPLES } from "./config.js";
import { noteModel } from "./session.js";
import { initTheme } from "./theme.js";
import { renderHit } from "./results.js";
import { open, close, reduced } from "./motion.js";

const els = {
  hero: $("hero"), gap: $("searched-gap"), dock: $("dock"), form: $("search-form"), q: $("q"),
  examples: $("examples"), examplesRegion: $("examples-region"), zeroExamples: $("zero-examples"),
  wait: $("wait"), waitSkeleton: $("wait-skeleton"), waitCold: $("wait-cold"),
  coldTitle: $("cold-title"), coldSub: $("cold-sub"),
  resultsWrap: $("results-wrap"), status: $("status"), results: $("results"),
  zero: $("zero"), error: $("error"), retry: $("retry"),
  tune: $("tune"), tuneToggle: $("tune-toggle"), arch: $("arch"),
  language: $("language"), minStars: $("min-stars"),
  home: $("home"), aboutToggle: $("about-search"), about: $("about"),
};

const state = {
  phase: "idle",          // idle | waiting | results | zero | error
  warmed: false,          // a search has completed this visit (engine is awake)
  coldRetries: 0,         // automatic retries used while the engine wakes
  coldT0: 0,              // start of the current wake, for the narration clock
  lastQuery: "",
  searchSeq: 0,           // invalidates in-flight searches
  timers: [],
};

function after(ms, fn) { state.timers.push(setTimeout(fn, ms)); }
function clearTimers() { state.timers.forEach(clearTimeout); state.timers = []; }

initTheme();

// iOS Safari applies :active styles to a touch only when a touchstart
// listener exists; without one, no button shows it's being pressed.
document.addEventListener("touchstart", () => {}, { passive: true });

// On a phone the keyboard would cover half the results it just asked for;
// put it away once a search is sent, as native search fields do.
const touch = matchMedia("(hover: none)");
function putKeyboardAway() { if (touch.matches) els.q.blur(); }

/* ---- Example chips ------------------------------------------------------ */
for (const target of [els.examples, els.zeroExamples]) {
  for (const q of EXAMPLES) {
    const b = el("button", "chip", q);
    b.type = "button";
    b.addEventListener("click", () => { els.q.value = q; putKeyboardAway(); doSearch(q); });
    target.appendChild(b);
  }
}

/* ---- Keyboard ----------------------------------------------------------- */
document.addEventListener("keydown", e => {
  const t = document.activeElement && document.activeElement.tagName;
  if (e.key === "/" && t !== "INPUT" && t !== "TEXTAREA" && t !== "SELECT") {
    e.preventDefault(); els.q.focus(); els.q.select();
  }
  if (e.key === "Escape") {
    els.q.value = "";
    if (t === "INPUT") document.activeElement.blur();
  }
});

/* ---- Header ------------------------------------------------------------- */
els.home.addEventListener("click", () => {
  clearTimers(); state.searchSeq++;
  els.q.value = "";
  showPhase("idle");
  els.q.focus();
});

/* ---- Disclosures -------------------------------------------------------- */
// The tuning panel and the footer's note open in place under their buttons.
for (const [button, region] of [[els.tuneToggle, els.tune], [els.aboutToggle, els.about]]) {
  button.addEventListener("click", () => {
    const opening = button.getAttribute("aria-expanded") !== "true";
    button.setAttribute("aria-expanded", String(opening));
    if (!opening) { close(region); return; }
    open(region).then(done => {
      // Under a long page of results the footer's note opens below the
      // fold; bring it up once it has its height.
      if (done && region === els.about) {
        region.scrollIntoView({ block: "nearest", behavior: reduced.matches ? "auto" : "smooth" });
      }
    });
  });
}

/* ---- Filters / tuning --------------------------------------------------- */
els.arch.addEventListener("click", () => {
  els.arch.setAttribute("aria-pressed", els.arch.getAttribute("aria-pressed") !== "true");
  researchIfActive();
});
els.language.addEventListener("change", researchIfActive);
els.minStars.addEventListener("change", researchIfActive);
for (const k of ["rel", "pop", "rec"]) {
  const slider = $(`w-${k}`), out = $(`w-${k}-out`);
  // The readout and the track's fill follow the thumb on every move; the
  // search re-runs once it's let go.
  const paint = () => {
    out.textContent = Number(slider.value).toFixed(1) + "×";
    slider.style.setProperty("--fill", `${(slider.value - slider.min) / (slider.max - slider.min) * 100}%`);
  };
  paint();   // a browser restoring form state on reload may have moved it
  slider.addEventListener("input", paint);
  slider.addEventListener("change", researchIfActive);
}
/* Changing a filter or a weight re-runs the search server-side rather than
 * re-ranking what's on screen: a language filter should change which repos
 * come back, not hide 18 of the 20 you can see. */
function researchIfActive() {
  if (state.lastQuery && !els.resultsWrap.hidden || !els.zero.hidden) doSearch(state.lastQuery);
}

/* ---- Phases ------------------------------------------------------------- */
function showPhase(phase) {
  // Leaving the first-visit view folds the hero and the example chips away
  // around the search box, which glides up to its place rather than jumping
  // there; the wordmark unfolds them again along the same path.
  const idle = phase === "idle";
  for (const region of [els.hero, els.examplesRegion]) idle ? open(region) : close(region);
  idle ? close(els.gap) : open(els.gap);
  state.phase = document.body.dataset.phase = phase;   // the dock sticks past "idle"
  els.resultsWrap.removeAttribute("aria-busy");
  if (phase !== "waiting") delete document.body.dataset.searching;
  els.wait.hidden = phase !== "waiting";
  els.resultsWrap.hidden = phase !== "results";
  els.zero.hidden = phase !== "zero";
  els.error.hidden = phase !== "error";
  if (phase !== "results") { els.results.innerHTML = ""; els.status.textContent = ""; }
  if (phase === "waiting") {
    els.waitSkeleton.hidden = false;
    els.waitCold.hidden = true;
  }
}

const COLD_STAGES = [
  ["Waking up the search engine…",
   "The first search after a quiet spell takes about a minute while the engine starts. After this one, searches take about a second."],
  ["Still waking up — about halfway.",
   "This only happens on the first search of a visit. Yours will run the moment the engine is awake."],
  ["Almost ready…", "Fetching your results now."],
  ["Taking longer than we expected.",
   "Still at it — your search will run automatically the moment the engine responds. Nothing to redo."],
];
// Elapsed ms into the wake at which each stage becomes true. A full cold
// search measures ~60-65s end to end (ADR 0019: container wake + model
// wake + first-query index warmup); "Almost ready" lands where the
// results query actually starts. The last stage is the honesty valve
// for the rare wake that overruns the promise.
const COLD_STAGE_AT = [2500, 30000, 50000, 78000];
function coldStage(i) {
  const restage = !els.waitCold.hidden;
  els.waitSkeleton.hidden = true;
  els.waitCold.hidden = false;
  els.coldTitle.textContent = COLD_STAGES[i][0];
  els.coldSub.textContent = COLD_STAGES[i][1];
  // Each later stage fades in rather than replacing the last mid-sentence.
  if (restage) for (const n of [els.coldTitle, els.coldSub]) {
    n.animate({ opacity: [0, 1] }, { duration: 400, easing: "ease-out" });
  }
}

/* ---- Search ------------------------------------------------------------- */
function searchFromBox() {
  putKeyboardAway();
  doSearch(els.q.value);
}
els.form.addEventListener("submit", e => { e.preventDefault(); searchFromBox(); });
els.q.addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); searchFromBox(); }
});
els.retry.addEventListener("click", () => doSearch(state.lastQuery || els.q.value));

async function doSearch(query, isAutoRetry) {
  query = (query || "").trim();
  if (!query) return;
  clearTimers();
  const seq = ++state.searchSeq;
  if (!isAutoRetry) state.coldRetries = 0;
  state.lastQuery = query;
  els.q.value = query;
  // Results already on screen stay, dimmed, until the new ones replace them.
  // Anything else gives way to the skeletons.
  document.body.dataset.searching = "";
  if (state.phase === "results") {
    els.resultsWrap.setAttribute("aria-busy", "true");
    els.status.textContent = "Searching…";
  } else {
    showPhase("waiting");
  }

  // The engine sleeps when unused. Narrate the ~60s wake against one
  // persistent clock, so stages track real elapsed time and an automatic
  // retry resumes the story mid-timeline instead of restarting it.
  if (!state.warmed) {
    if (!isAutoRetry || !state.coldT0) state.coldT0 = performance.now();
    const elapsed = performance.now() - state.coldT0;
    let current = -1;
    COLD_STAGE_AT.forEach((at, i) => {
      if (elapsed >= at) current = i;
      else after(at - elapsed, () => seq === state.searchSeq && coldStage(i));
    });
    if (current >= 0) coldStage(current);
  }

  const filters = { exclude_archived: els.arch.getAttribute("aria-pressed") === "true" };
  if (els.language.value !== "Any language") filters.language = els.language.value;
  if (+els.minStars.value > 0) filters.min_stars = +els.minStars.value;
  const weights = {
    similarity: +$("w-rel").value,
    stars: +$("w-pop").value,
    recency: +$("w-rec").value,
  };

  const t0 = performance.now();
  const ctrl = new AbortController();
  after(90000, () => ctrl.abort()); // matches the server's 90s request cap
  try {
    const resp = await fetch(SEARCH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, limit: 20, filters, weights }),
      signal: ctrl.signal,
    });
    if (seq !== state.searchSeq) return;
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (seq !== state.searchSeq) return;
    clearTimers();
    state.warmed = true;
    noteModel("search", data.model);
    if (!data.hits || !data.hits.length) { showPhase("zero"); return; }
    renderResults(data.hits, (performance.now() - t0) / 1000);
  } catch (err) {
    if (seq !== state.searchSeq) return;
    clearTimers();
    // First search of a visit racing the engine's wake-up: retry silently —
    // the wake clock keeps narrating, and a retry is an implementation
    // detail, not news. Only after the retries are spent does the error show.
    if (!state.warmed && state.coldRetries < 3) {
      state.coldRetries += 1;
      after(4000, () => { if (seq === state.searchSeq) doSearch(query, true); });
      return;
    }
    showPhase("error");
  }
}

/* The elapsed time is measured client-side on purpose. The server's took_ms
 * is ~120ms on a warm cache, which renders as "0.1s" and says nothing about
 * the wait the reader actually sat through. */
function renderResults(hits, elapsed) {
  showPhase("results");
  els.status.textContent =
    `${hits.length} result${hits.length === 1 ? "" : "s"} · ${Math.max(elapsed, 0.1).toFixed(1)}s`;
  els.results.innerHTML = "";
  for (const hit of hits) els.results.appendChild(renderHit(hit));
  // A new list read from halfway down the old one would start mid-way:
  // land at its top, just under the dock. (scroll-padding-top in
  // styles.css is what keeps it clear of the dock.)
  if (els.resultsWrap.getBoundingClientRect().top < els.dock.getBoundingClientRect().bottom) {
    els.resultsWrap.scrollIntoView({ block: "start" });
  }
}
