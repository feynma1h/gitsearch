# Architecture

This document is a map of gitsearch for someone about to work on it. The
README covers what the project does and how to run it; the Architecture
Decision Records in `docs/decisions/` cover why each choice was made.
This file sits between them: what the parts are, how a repository and a
query travel through them, where each piece of code lives, and which
rules the code depends on without being able to state them itself.

Files, functions, and SQL objects are named rather than linked, because
names outlive file moves. Use your editor's file and symbol search (or
press `t` on GitHub) to jump to anything mentioned here.

## Bird's-eye view

**The problem.** GitHub's own search matches names and keywords, but
people looking for a tool usually know what it should *do* ("remove the
background from an image"), not what it's called. gitsearch takes that
plain-English description and returns repositories ranked by how well
they match, and for any result it can produce a short guide to actually
using it.

**The shape of the answer.** One Postgres database with the pgvector
extension sits in the middle. Batch jobs on one side fill it. On the
other, a search service reads it to answer queries from a static web
page. An embedding service, which turns text into vectors, serves both
sides.

- The **build side** is a sequence of batch programs, run from a laptop
  or from GitHub Actions. They crawl repository metadata and READMEs
  from GitHub, derive extra ranking signals, turn every repository into
  a vector, and build the indexes. Nothing here is latency-sensitive,
  and every step can be stopped and re-run.
- The **serve side** answers each query by embedding it and running a
  single SQL statement that retrieves candidates three ways, fuses
  them, and scores them. It reads the corpus but never writes it; its
  only write is a cache of generated usage guides.

```mermaid
flowchart LR
    github(["GitHub API"]) --> crawler["crawler/"]
    depsdev(["deps.dev"]) --> crawler
    crawler -->|"metadata, READMEs,<br/>enrichment, signals"| db[("Postgres<br/>+ pgvector")]
    db --> pipeline["indexer/pipeline/"]
    pipeline -->|"vectors"| db
    pipeline -->|"POST /embed"| embed["indexer/service/<br/>embedding service"]
    llmbatch(["LLM batch API<br/>(optional enrichment)"]) -.-> pipeline
    db -->|"one SQL statement<br/>per query"| search["search/service/<br/>search service"]
    search -->|"POST /embed"| embed
    search -.->|"usage guides"| anthropic(["Anthropic API"])
    search <-->|"POST /search<br/>GET /guide"| page["frontend/<br/>static page"]
```

The corpus is GitHub's public repositories above a 200-star floor
(ADR 0003): ~267K crawled at the last refresh. Archived repositories
keep their metadata but are skipped by the README and embedding passes,
so the ~244K non-archived ones are the fully indexed set.

| Layer      | Technology |
| ---------- | ---------- |
| Batch jobs | Python with asyncio, aiohttp, asyncpg |
| Services   | FastAPI on uvicorn; sentence-transformers (CPU) inside the embedding service |
| Database   | Postgres with pgvector and pg_trgm — Cloud SQL (Postgres 17) in production, Postgres 16 in Docker Compose |
| Frontend   | HTML, one stylesheet, native ES modules — no framework, no build step |
| Tests      | pytest with pytest-asyncio |

A handful of principles explain most of the code's shape:

1. **The database is the only integration point.** `crawler/`,
   `indexer/`, and `search/` share no Python code. They agree on the
   schema in `sql/` and on two small HTTP contracts (`/embed`, and the
   search API the page calls), and nothing else, so each can be built,
   tested, and deployed on its own.
2. **Batch work is resumable by construction.** Each stage selects the
   rows that don't have its output yet and writes with upserts. A run
   can be killed at any point and simply started again; there is no job
   state to repair. (The metadata crawl re-walks its shards on restart;
   every other stage continues from where it stopped.)
3. **Retrieval is one statement.** Every lane, filter, fusion step, and
   score is part of one SQL statement, so the filters can't drift
   between lanes and the database orders and limits the result.
4. **Additions are reversible.** Newer signals live in side tables,
   new embedding generations under their own labels, new behaviour
   behind configuration flags. With a side table empty or a flag off,
   the system behaves exactly as it did before the addition.
5. **Ranking changes are measured.** A retrieval change ships when the
   evaluation harness in `search/eval/` shows it helps; the ADRs record
   the measurements behind each default.

## Vocabulary

Terms the code and its comments use without introduction:

| Term | Meaning |
| ---- | ------- |
| **Embedding** | 384 numbers that place a text in "meaning space", produced by the `bge-small-en-v1.5` model. Similar meanings get nearby vectors. Stored at unit length, so inner product ranks exactly like cosine similarity. |
| **pgvector, `halfvec`, HNSW** | The Postgres extension for vectors, its half-precision vector type, and the approximate-nearest-neighbour graph index that makes "the closest vectors to this one" fast. |
| **Model label** | The `model_name` key in `repository_embeddings`. It names the encoder *and* how the embedded document was built (`BAAI/bge-small-en-v1.5` vs `BAAI/bge-small-en-v1.5+enrich-v1`), so several generations of vectors can coexist while serving reads one. |
| **`tsvector`, `tsquery`, GIN** | Postgres full-text search: a row's stemmed words, a parsed query, and the inverted index that matches one against the other. |
| **`pg_trgm`** | Trigram similarity; finds repository names despite typos ("pytorhc"). |
| **Lane** | One way of finding candidates — full-text, dense (vector), or name — each producing its own ranked list. |
| **RRF** | Reciprocal Rank Fusion: merges ranked lists by summing `weight / (k + rank)` across them. Only positions matter, never raw scores. |
| **Coverage** | How many distinct query terms appear in a repository's short fields (name, topics, language, description). The full-text lane orders by coverage, then by stars. |
| **Saturation** | `sat(x) = x / (x + pivot)`: climbs quickly, then flattens toward 1. Applied to stars so popularity can lift a result but never swamp relevance. |
| **Enrichment** | Descriptive text a repository doesn't say about itself: category labels and blurbs mined from the awesome-lists that link it, plus optional LLM-generated example queries. Kept in its own table. |
| **Phase 1, phase 2** | Comments refer to stages of the retrieval rebuild ("search v2"): phase 0 built the eval harness, phase 1 the three-lane retrieval (ADR 0018), phase 2 the enrichment and signal additions (ADR 0020), which `PHASE2_RETRIEVAL` switches on and off. |
| **Dark signal** | Wired end to end but weighted 0 until an eval shows it helps. Today that is the deps.dev dependent count, called *criticality*. |
| **qrels, nDCG, canary** | Eval terms: graded relevance judgments per (query, repository) pair; the standard ranking-quality metric; and a hand-checked query set with known right answers. |

## Life of a repository

Each stage is its own command, and every one is safe to re-run.

| Stage | Command | Reads | Writes | On re-run |
| ----- | ------- | ----- | ------ | --------- |
| Metadata crawl | `make crawl` | GitHub GraphQL search | `repositories` | upserts by id; `--incremental` asks only for repos pushed since the last clean crawl (`crawl_state`) |
| README pass | `make readmes` | GitHub REST | `repositories.readme`, `readme_status` | takes rows where `readme_fetched_at IS NULL`, most-starred first |
| Awesome-list mining *(optional)* | `make mine-awesome` | awesome-list READMEs via REST | `repository_enrichment` (`source='awesome-mined'`) | re-mines everything, upserting per repo |
| deps.dev signals *(optional)* | `make signals` | deps.dev API | `repository_signals` | upserts by repo; `--max-age-days` skips fresh rows |
| LLM enrichment *(optional, paid)* | `python -m pipeline.enrich_llm` in `indexer/` | an LLM provider's batch API | `repository_enrichment` (`source='llm'`) | skips repos that already have a row for the current model and prompt version |
| Fold enrichment terms | `make enrichment-terms` | `repository_enrichment` | `repository_enrichment_terms` | truncates and rebuilds |
| Embedding | `make index` | `repositories` (plus enrichment, for `+enrich` labels) | `repository_embeddings` | takes repos with no row for the configured label |
| Vector index | `make build-hnsw-halfvec` | `repository_embeddings` | one partial HNSW index per label | drops and rebuilds |

Ordering that matters:

- The README pass skips archived repos, and the embedding pipeline only
  takes repos whose README has been attempted (`readme_status IS NOT
  NULL`).
- Anything that writes enrichment must be followed by
  `make enrichment-terms`. The full-text lane reads the folded table,
  and nothing refreshes it automatically.
- Embed first, index after. Inserting rows under a label that already
  has an HNSW index pays a graph insertion per row, which turns a
  minutes-long bulk load into hours.
- Embedding runs, and `enrich_llm --collect` (which scores generated
  queries), need the embedding service running.

The scheduled refresh (`.github/workflows/refresh-*.yml`, ADR 0014)
automates only metadata, READMEs, and base-label embeddings: three
chained workflows, the last two re-dispatching themselves in 5-hour
chunks until their stage is drained. The optional passes, other labels,
and index builds are run by hand. The workflows are currently disabled;
the README's "Where it runs" section lists what restarting them takes.

## Life of a query

1. **The page** (`doSearch` in `frontend/js/app.js`) POSTs the query,
   filters, and slider weights to `/search`. Changing a filter or weight
   re-runs the search on the server rather than re-sorting what is on
   screen.
2. **The search service** (`do_search` in `search/service/server.py`)
   validates the body, applies a per-IP rate limit, and gets the query's
   vector from the embedding service (`EmbeddingClient.embed_query`).
3. **Query preparation** (`_TSQUERY_SQL` in `search/service/db.py`) has
   Postgres stem the query once into the tsqueries and per-term lexemes
   the lanes need, so nothing re-parses text per row.
4. **One retrieval statement** (`_SEARCH_SQL`, rendered by
   `_build_search_sql`) runs as a chain of CTEs:

   ```
   fts_hits ───┐  full-text: two or more query terms in the short fields, or
               │  all of them anywhere incl. the README; by (coverage, stars)
   dense_hits ─┼──▶ fused ──▶ enriched ──▶ scored ──▶ ranked ──▶ response
               │  nearest vectors, via the label's halfvec HNSW index
   name_hits ──┘  exact, prefix, and typo-tolerant match on the repo name

   fused     weighted RRF over the three lanes
   enriched  joins display fields; computes the per-query relevance range
             and stars pivot (the name predates, and is unrelated to, enrichment)
   scored    normalised relevance, sat(stars), floored recency, sat(dependents)
   ranked    demotion × weighted sum, exact-name matches first, LIMIT
   ```

   The same filters (language, topics, minimum stars, archived) appear
   in every lane. Session settings the statement relies on
   (`hnsw.ef_search`, iterative index scans, `plan_cache_mode`, the
   trigram threshold) are applied with `SET LOCAL` inside the request's
   transaction.
5. **The response** lists each hit with its score broken into
   `similarity_contribution`, `stars_contribution`,
   `recency_contribution`, and `criticality_contribution`, which sum to
   `hybrid_score`. The page draws them as the "Why this rank?" bar.

**Usage guides** are the one serving path that can call an LLM.
`GET /guide/{repo_id}` (`get_guide`) returns the row cached in
`repository_guides` unless the repo's README has been re-fetched since
it was written. Otherwise `generate_guide` in `search/service/guide.py`
asks Claude Haiku for a fixed five-section guide — exploring the live
repository through `RepoBrowser` when `GITHUB_TOKEN` is set, working
from the stored README when it isn't — and caches the result, so each
repository is paid for once.

**Cold starts.** Both services scale to zero, so a query after a long
idle spell waits about a minute while containers start and the model
loads (ADR 0019). A Cloud Scheduler job, configured outside this
repository, sends a realistic query every 10 minutes to keep both
warm. The page narrates the wait and retries quietly if the first
attempt fails.

## Code map

In the order data flows: in from GitHub, through the database, out to
the browser. **Boundary** notes mark interfaces other parts depend on;
**Invariant** notes mark rules that hold inside a component.

### `crawler/`

Async batch programs that pull from GitHub and deps.dev into Postgres,
one entry point per pass: `src/main.py` (metadata), `src/readme_pass.py`,
`src/mine_awesome.py`, and `src/deps_dev_pass.py`. Run them as
`python -m src.<module>` from inside `crawler/`. GitHub returns at most
1,000 results per search, so the metadata crawl splits the star range
into non-overlapping shards (`generate_shards`) and workers drain them
concurrently (`worker`). Key names: `fetch_repos` (the GraphQL client),
`RateLimiter`, `ReadmeClient`, `insert_batch`, `parse_awesome_readme`,
`aggregate_entries`, `DepsDevClient`.

**Invariant:** each pass shares one `RateLimiter` across its workers,
and a secondary-rate-limit response from GitHub pauses all of them, not
just the one that hit it. Workers also start 30 seconds apart.
Concurrency defaults in `config.py` sit below GitHub's undocumented
secondary limits, and CI uses fewer workers than a laptop (ADR 0001).

**Invariant:** stored READMEs are the first 8,192 characters
(`README_MAX_CHARS`). The awesome-list miner re-fetches whole files
transiently and stores only the entries it extracts.

**Invariant:** `awesome_parser.py` is pure text-to-structures with no
I/O, so the parsing policy can be tested exhaustively; `mine_awesome.py`
owns fetching, aggregation, and writes.

### `indexer/`

Two processes, kept apart on purpose (ADR 0005).

`indexer/service/` is the **embedding service**: a FastAPI app on port
8001 that loads `bge-small-en-v1.5` once (`EmbeddingModel`) and embeds
batches of up to 128 texts. It is stateless apart from the loaded model,
and both the embedding pipeline and the search service call it.

**Boundary:** `POST /embed {texts, model?}` returns `{embeddings, model}`.
When the caller names a model, the service refuses a mismatch with a
400 — the guard that keeps document and query vectors in one space.

`indexer/pipeline/` is the **embedding pipeline** (`main.py`): it selects
repos without a vector for the configured label, builds one text
document per repo (`build_source_text`), embeds them in batches, and
upserts `repository_embeddings`. `document_builder.py` decides what a
repository's vector can be found by, which makes it the indexer file
with the most influence on search quality (ADR 0008). A label containing
`+enrich` folds enrichment into each document and narrows the run to
enriched repos. `enrich_llm.py` is the optional LLM enrichment job.

**Invariant:** for a repo with no enrichment, the `+enrich` document is
byte-identical to the base one. That is what lets
`make copy-embeddings-label` copy vectors between labels instead of
recomputing them.

### `search/service/`

The **search service**: a FastAPI app on port 8002, and the only service
the page talks to (ADR 0012).

| File | Role |
| ---- | ---- |
| `server.py` | Endpoints, request and response models, CORS, rate limits, start-up and shutdown of shared clients |
| `db.py` | The retrieval SQL and the Python that prepares its 34 parameters; reads and writes for the guide cache |
| `ranking.py` | The fusion and scoring math as pure functions: the readable, tested definition of the formula |
| `config.py` | Every tunable: lane depths, the RRF constant, pivots, floors, demotions, guide limits, feature flags |
| `embedding_client.py` | Query embedding, with a timeout long enough to outlast the embedding service's cold start |
| `guide.py`, `repo_browser.py` | Usage guides: the prompt, the bounded tool loop, and read-only access to a repository's files |

**Boundary:** `POST /search` and `GET /guide/{repo_id}` are the whole
contract with the frontend. Some field names, such as
`weights.similarity`, predate hybrid retrieval and are kept for
compatibility.

**Invariant:** `ranking.py` and the SQL in `db.py` implement the same
formula term for term. The SQL is what runs; the Python is what
`tests/test_ranking.py` pins down. A change to one is a change to both.

**Invariant:** the service never writes corpus tables. Its only write
is `repository_guides`.

**Invariant:** search needs no LLM credentials. Without
`ANTHROPIC_API_KEY`, uncached guides return 503 and everything else
works.

### `search/eval/`

The harness that decides whether a retrieval change ships, written in
standard-library Python. `run.py` runs a query set against any search
service and saves the ranked lists; `judge.py` grades pooled
(query, repository) pairs from 0 to 3 with an LLM judge into
`qrels.json`; `compare.py` runs the A/B comparison with a significance
test and, with `--gate`, applies the ship rule from ADR 0018.
`canary.json` holds hand-verified answers that no judge can drift, and
`history/` holds the frozen runs that past decisions were made on.
`make eval` is only the quick five-query smoke check.

**Invariant:** judgments are append-only, the judge never sees star
counts, and every compared system's top results are pooled before
judging. `search/eval/README.md` has the workflow and the full rules.

### `frontend/`

A static page: `index.html`, `styles.css`, and ES modules in `js/`
loaded directly by the browser. `app.js` owns the page's five phases
(first visit, waiting, results, no matches, error) and the search call;
`results.js` renders result cards and the score breakdown; `guide.js`
and `markdown.js` fetch and render guides; `motion.js` opens and closes
panels in place; `config.js` holds the API address and the example
queries. The rest of the directory is the social-preview card
(`og.png`, rendered from `og-card.html`) and a project thumbnail.

**Invariant:** nothing the API returns is parsed as HTML. Text goes in
through `textContent` (the `el` helper in `dom.js`), and `markdown.js`
renders only the guide's fixed format.

**Invariant:** every example query in `config.js` was checked against
the live corpus. Check again before adding or rewording one.

### `sql/`

Numbered migrations, applied in order by `make migrate` (or
`make migrate-compose` against the Docker Compose database), and the
only place the schema is defined. There is no ORM and no migration
tool: every file is safe to re-apply, and the Makefile lists them one
by one. Each file opens with the reasoning behind it, and the phase-2
ones (0009–0011) also say how to remove what they add.

**Invariant:** vector indexes are not migrations. They need
session-level tuning and run for minutes, so they live in Makefile
targets (`build-hnsw-halfvec`).

### `scripts/`

Operational probes over the corpus. `audit_corpus.py` is a read-only
report of what each stage has done and what remains.
`check_progress.py` tells the refresh workflows, through its exit code,
whether to dispatch another chunk (0 work remains, 1 drained, 2 error).
`check_regression.py` fails a refresh whose corpus counts drop more
than 5% against the watermark in `refresh_watermarks`.

### `.github/workflows/`

`deploy-frontend.yml` publishes the page to GitHub Pages when
`frontend/` changes on `main`, copying only the files the page loads.
The three `refresh-*.yml` workflows are the corpus refresh chain
described above.

### `docs/`

`decisions/` holds the ADRs: append-only, one per significant decision,
each listing the alternatives rejected and what would change the
decision; its README is the index. `backlog.md` lists work that is
designed but deliberately parked, each item with the condition that
would bring it back.

## Data model

The database is where the components meet, so knowing who writes what
is most of knowing how they depend on each other.

| Table | Migration | Written by | Read by |
| ----- | --------- | ---------- | ------- |
| `repositories` | 0001, 0002, 0007, 0008 | crawler (`insert_batch`, `update_readme`) | everything |
| `repository_embeddings` | 0003 | embedding pipeline; `make copy-embeddings-label` | search (dense lane), `enrich_llm`, scripts |
| `repository_enrichment` | 0009 | `mine_awesome` (`awesome-mined` rows), `enrich_llm` (`llm` rows) | embedding pipeline (`+enrich` labels), the 0011 fold |
| `repository_enrichment_terms` | 0011 | `make enrichment-terms` | search (full-text lane, phase 2) |
| `repository_signals` | 0010 | `deps_dev_pass` | search (criticality term, phase 2) |
| `repository_guides` | 0006 | search (`/guide`) | search (`/guide`) |
| `crawl_state` | 0005 | crawler (incremental-crawl watermark) | crawler |
| `refresh_watermarks` | 0004 | `check_regression.py` | `check_regression.py` |

Facts that hold across the schema:

- `repositories.id` is GitHub's GraphQL node id, which survives renames.
  Every per-repository table keys on it and is deleted with it.
- The full-text columns are *generated*, so they can't drift from the
  row: `search_tsv` covers the short fields plus the first 2,500
  characters of the README, and `search_tsv_light` covers the short
  fields only. The light column exists for speed — it stays small
  enough to be stored inline, so scoring thousands of rows never pays
  for out-of-line reads (migration 0008).
- Enrichment and signals never change a column of `repositories`. To
  remove them, set `PHASE2_RETRIEVAL=off` first, then drop their tables;
  retrieval is then exactly phase 1. Migration 0009 ends with the
  recipe.
- `repository_embeddings` keeps every label's vectors side by side,
  keyed by `(repo_id, model_name)`. A row count without a label filter
  counts every generation at once.
- `readme_status` distinguishes not yet tried (`NULL`) from `ok`,
  `not_found`, `empty`, and `error` (ADR 0004). Clearing
  `readme_fetched_at` queues a repository for another attempt.

## Architectural invariants

These rules span components and tend to fail quietly when broken. The
component-local ones are in the code map above.

**Structure**

- Components share no code. The two service images are built from their
  own directories (`indexer/service/`, `search/service/`) and cannot
  import anything outside them, which is why small helpers such as
  `_vector_to_pg` are deliberately duplicated rather than shared.
- The schema lives only in `sql/`. A new migration also needs a line in
  both migrate targets of the Makefile, and a new table needs adding to
  `reset-db`'s drop list.

**Embeddings**

- Queries and documents are embedded by the same encoder. A label may
  change how documents are built, never which encoder builds them: the
  encoder requested from the service is the label with any `+suffix`
  removed (`ENCODER_NAME`), and the service rejects an encoder it isn't
  running.
- The search service's `EMBEDDINGS_MODEL_LABEL` must name a label the
  pipeline actually wrote. A wrong label raises no error; the dense lane
  just comes back empty and results quietly get worse.
- No vector index may cover every label. HNSW indexes are partial
  (`WHERE model_name = '<label>'`), so loading one label never pays for
  another's index maintenance.
- The dense lane must order by exactly the indexed expression,
  `(embedding::halfvec(384)) <#> $1::halfvec(384)`, with the label
  written into the SQL as a literal rather than bound as a parameter.
  Otherwise Postgres can't match the partial index and scans the table.
- Vectors are 384-dimensional in the schema, in the pipeline's and the
  search service's configuration, and in the index expression. A model
  with a different dimension is a schema change.

**Retrieval and ranking**

- Popularity orders but never admits. A repository enters the full-text
  lane on lexical grounds alone; stars only order repositories within a
  coverage tier.
- Enrichment can complete at most one missing query term
  (`LEAST(1, …)` in `_coverage_expr`, pinned by
  `search/tests/test_db_helpers.py`). That lets curation supply the one word a
  repository's metadata lacks ("framework" for pytorch) without letting
  a widely listed megastar take over category queries (ADR 0020).
- An exact name match always ranks first, whatever its score
  (`ORDER BY exact_name DESC, …`).
- Demotions scale every score component equally, so a response's
  components always sum to its `hybrid_score`. If the criticality
  weight is ever raised from 0, the frontend's breakdown bar needs a
  fourth segment.
- `FTS_COVERAGE_SLOTS` (8) is not a free knob. The slots occupy
  parameters `$23`–`$30` of the statement and `_TSQUERY_SQL` also stops
  at 8 lexemes, so changing it means renumbering everything after it
  (the comment beside it in `config.py` explains).

**Batch jobs**

- The incremental-crawl watermark advances only after a clean,
  uninterrupted run, and records the run's *start* time, so nothing
  pushed during a crawl is missed.
- Spending and deleting are opt-in. `enrich_llm` only estimates cost
  unless given `--submit --i-approve-the-cost`; `reset-db` waits five
  seconds before dropping anything; `drop-hnsw-halfvec-full` needs
  `CONFIRM=yes`; `mine_awesome --prune-stale` is off by default.

## Cross-cutting concerns

### Configuration

Three layers, in increasing precedence: constants in each component's
`config.py` (only values used in more than one file; single-use
constants stay next to their code), environment variables per
deployment, and CLI flags per batch run or the request body per search.
`.env.example` documents the variables, and the Makefile loads `.env`
automatically.

### Database connections

In production the database is a Cloud SQL instance in the same Google
Cloud project and region as the services (ADR 0021), and nothing sits
between a client and Postgres:

- the search service reaches it over Cloud Run's built-in Cloud SQL
  connection — a Unix socket under `/cloudsql/`, named in
  `DATABASE_URL` — with no public address involved;
- everything else (a laptop, the refresh workflows) goes through the
  Cloud SQL Auth Proxy, which authenticates with Google credentials
  and exposes the instance on a local port: `make db-proxy` locally,
  `.github/actions/cloud-sql-proxy` in the workflows;
- with no pooler in front, every pool counts against the server's
  `max_connections`, so the search service keeps its pool small
  (`DB_POOL_MAX_SIZE`, default 5, times at most five instances);
- per-query settings use `SET LOCAL` inside a transaction so they never
  leak to the next borrower of a pooled connection, and asyncpg runs
  with `statement_cache_size=0`, which keeps the code safe behind a
  transaction pooler should one ever be added.

The instance is **stopped by default** and started for demos, because a
stopped instance bills only for its disk. `make db-up` starts it and
resumes the keep-warm job; `make db-down` reverses both. While it is
stopped the search service cannot start, and the page shows its error
state.

### External APIs and rate limits

GitHub's GraphQL budget (5,000 points an hour) and REST budget (5,000
requests an hour) are separate, which is why metadata and READMEs are
separate passes. Both are paced by `RateLimiter` from the remaining
budget GitHub reports on every response. deps.dev needs no key and is
called at low concurrency. Inbound, the search service allows each IP
30 searches and 10 guide requests a minute; raise `SEARCH_RATE_LIMIT`
only on a local instance, for eval sweeps.

### Timeouts

The cold-start path is a chain of coordinated timeouts: the page gives
up after 90 seconds, matching the request limit the search service is
deployed with on Cloud Run; the search service waits up to 75 seconds
for the embedding service, leaving room for the SQL that follows; the
keep-warm job allows 120. Changing one means re-checking the others
(ADR 0019).

### Rollback levers

Behaviour changes ship behind configuration, so undoing one is an
environment variable rather than a code deploy: `PHASE2_RETRIEVAL`
(enrichment and signals in retrieval), `EMBEDDINGS_MODEL_LABEL` (which
vectors serve), `SEARCH_RRF_K` (how sharply fusion favours top ranks),
and per-request `weights` for every term of the blend.

### Testing

`make test` runs each component's pytest suite. The tests cover pure
logic where bugs are subtle and silent: shard boundaries, the rate
limiter, the parsers, document construction, the scoring math, the
retrieval statement's parameter preparation, the guide's tool loop, and
the eval metrics (checked against trec_eval). They deliberately never
touch a live database or the network; end-to-end quality is the eval
harness's job.

### Observability

Plain `logging` to stderr; the services configure the root logger so
Cloud Run captures their output. Batch jobs log a progress heartbeat
and an end-of-run summary, and long runs are worth piping through
`tee` into a log file (`*.log` and `logs/` are gitignored).
`scripts/audit_corpus.py` is the quickest view of the corpus's state.

### Deployment

| Piece | Runs on | Deployed by |
| ----- | ------- | ----------- |
| Postgres + pgvector | Cloud SQL, stopped between demos (`make db-up` / `make db-down`) | migrations applied by hand (`make migrate`) |
| Embedding service | Cloud Run, scales to zero | by hand, from `indexer/service/` |
| Search service | Cloud Run, scales to zero | by hand, from `search/service/` |
| Frontend | GitHub Pages | `deploy-frontend.yml`, on push to `main` |
| Keep-warm query | Cloud Scheduler | configured outside the repo (ADR 0019); paused and resumed with the database |
| Corpus refresh | GitHub Actions | `refresh-*.yml` (currently disabled) |

Locally, `make up` starts Postgres, the embedding service, and the
search service in Docker Compose; the batch jobs run from the host.

### Recording decisions

Code comments explain why the code is the way it is. When a
justification outgrows a comment (alternatives were weighed,
measurements taken, or a later refactor could plausibly undo it), it
becomes an ADR in `docs/decisions/`. ADRs are never edited after the
fact: a changed decision gets a new record that supersedes the old one.

## Where to start

| To change… | Start in | Also touch |
| ---------- | -------- | ---------- |
| The ranking formula | `search/service/ranking.py` | the SQL in `search/service/db.py`, `search/tests/test_ranking.py`; run the eval; write an ADR |
| How a lane matches | `_SEARCH_SQL_TEMPLATE` and `_phase2_ctes` in `search/service/db.py` | both variants built by `_build_search_sql`, `search/tests/test_db_helpers.py`; check the plan with `EXPLAIN` on realistic data |
| What a repository's vector is made of | `indexer/pipeline/document_builder.py` | embed under a new label, build its index, compare with the eval, then switch `EMBEDDINGS_MODEL_LABEL` |
| A field fetched from GitHub | `SEARCH_QUERY` in `crawler/src/github_client.py` | `_INSERT_SQL` and `_to_row` in `crawler/src/db.py`; a new migration |
| The schema | a new `sql/00NN_*.sql` | the Makefile's `migrate`, `migrate-compose`, and `reset-db` targets |
| The search API | the models in `search/service/server.py` | `SearchHit` and the statement's columns in `db.py`; `frontend/js/results.js` |
| The guide's format | `_FORMAT_SPEC` in `search/service/guide.py` | `frontend/js/markdown.js`, which renders exactly that format; cached guides keep their old text until regenerated |
| The example queries | `EXAMPLES` in `frontend/js/config.js` | check each one against the live service first |
| A new file the page loads | `frontend/` | the copy step in `.github/workflows/deploy-frontend.yml`, which publishes only the files it lists |

## Further reading

- `README.md`: what gitsearch does, running it, where it's deployed,
  and its known limitations.
- The component READMEs (`crawler/`, `indexer/`, `search/`,
  `search/eval/`, `frontend/`): flags, environment variables, endpoints.
- `docs/decisions/README.md`: the ADR index. The indexer records
  (0005–0011) read as one connected story; 0018 and 0020 describe
  retrieval as it stands today.
- `docs/backlog.md`: parked work, and what would bring each item back.

This file describes things that change rarely. Update it when a
component, table, boundary, or invariant changes, not for ordinary
features.
