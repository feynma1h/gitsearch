# ADR 0021: Postgres on Cloud SQL, stopped by default

**Status:** accepted
**Date:** 2026-12-05

## Context

Through November 2026 the database was a hosted Postgres at a separate
provider, while both services ran on Google Cloud Run. That split had
two costs:

- **Two bills.** The database was the only part of the system billed
  outside Google Cloud, and at roughly $25–30 a month it was also
  effectively the whole running cost.
- **An always-on database behind scale-to-zero services.** The project
  has no regular users. Cloud Run charges nothing while idle; the
  database charged the same every hour whether or not anyone searched.

The corpus is also static for now: the refresh workflows have been
disabled since July 2026, so nothing writes to the database except the
guide cache.

## Decision

1. **Run Postgres on Cloud SQL**, in the same project and region
   (`asia-southeast1`) as the services: Postgres 17, the smallest
   shared-core tier (`db-f1-micro`), 20 GB SSD, with pgvector and
   pg_trgm installed in `public`.
2. **Keep the instance stopped by default** and start it for demos.
   A stopped instance bills only for its disk. `make db-up` starts it
   and resumes the keep-warm job; `make db-down` pauses the job and
   stops the instance.
3. **Connect without a pooler.** The search service uses Cloud Run's
   built-in Cloud SQL connection (a Unix socket). Laptops and the
   refresh workflows use the Cloud SQL Auth Proxy; the workflows
   authenticate through workload identity federation, so no database
   address is public and no Google key is stored in GitHub.

## Alternatives considered

- **Stay put.** Cheapest in effort, but leaves the second bill and an
  always-on charge for a product nobody is using day to day.
- **A larger always-on Cloud SQL tier.** `db-g1-small` (1.7 GB) is the
  closest match to the previous instance and would cost more per month
  than the provider it replaces. Paying that for idle capacity is the
  thing this decision is avoiding; and because a running instance is
  billed by the second, the tier can be raised for a single demo with
  one `gcloud sql instances patch` and lowered afterwards.
- **Self-managed Postgres on a small VM.** Also always-on, and it takes
  on backups, upgrades and the pgvector build by hand.
- **A serverless Postgres that scales to zero.** Would fit the usage
  pattern, but none is offered inside Google Cloud's own billing, which
  was the point of the move.

## Consequences

- ✅ One bill. Standing cost is the disk — a few dollars a month —
  instead of a full instance.
- ✅ The search service and the database are in one region and one
  IAM boundary; the database has no password-only public endpoint.
- ⚠️ **The public demo is offline unless the instance has been
  started.** The search service cannot start without its database, so
  the page shows its error state. Starting the instance takes a few
  minutes; the first search after that still pays the usual cold-start
  chain (ADR 0019).
- ⚠️ Automated backups do not run while an instance is stopped. The
  data only changes when a refresh runs, so the rule is: take an
  on-demand backup after any run that writes.
- ⚠️ No pooler means every client pool counts against
  `max_connections`. The search service's pool is capped at 5 per
  instance (`DB_POOL_MAX_SIZE`), against a server limit of 50.
- ⚠️ `db-f1-micro` has 0.6 GB of memory, less than the instance it
  replaces, and the curation index already exceeded that one's cache
  (ADR 0020). Measured latency on this tier is recorded below.
- ⚠️ The refresh workflows now need the instance running, and their
  proxy step has not run end to end: the workflows were disabled
  before the move and stay disabled. Expect to debug the first run.

## Measured

End to end from a laptop, against the deployed service on
`db-f1-micro`, 2026-12-05:

| Query state | Time |
| ----------- | ---- |
| Pages cached (repeat of a recent query) | 0.4–0.7 s |
| New vocabulary | 2.0–2.5 s |
| Broad query, first runs ("machine learning framework python") | 5–10 s, settling to 0.7 s |

Slower than the previous instance (1–3 s on new vocabulary), as
expected from less memory. Result quality is unchanged: the 200-query
eval scored nDCG@10 0.841 against 0.842 for the frozen 2026-08-07
control (Fisher randomization p = 0.58), and the release-gate query
still surfaces pytorch, tensorflow and scikit-learn in its top ten.

## Migration notes

The data was copied table by table in hash-partitioned chunks rather
than with one `pg_dump`, after a single long `COPY` of `repositories`
was cut off mid-stream. Row counts and per-table checksums matched on
all eight tables. Indexes were rebuilt from their definitions; the
three HNSW indexes need `max_parallel_maintenance_workers = 0`, as
before, because the instance's shared memory segment is too small for
a parallel build.

One known difference: the previous database used ICU collation and
Cloud SQL uses libc, and the text-search parser classifies a few
non-ASCII tokens differently. In a 2,000-row sample of the most-starred
repositories, one row's README-inclusive `search_tsv` differed by a
handful of lexemes; `search_tsv_light` was identical on every row.

## Revisit when

- The project gains regular users: move to an always-on tier sized by
  measured latency (see `docs/backlog.md`).
- The refresh workflows are re-enabled: they need the instance up for
  the length of the chain, and a backup afterwards.
