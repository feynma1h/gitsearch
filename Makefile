# Project Makefile — the canonical "what command runs which step."
#
# Each component has its own README with the unabridged form of these
# commands and the flags you might want to tweak. The targets here are
# the happy path; if you want non-default flags, run the underlying
# command directly.
#
# Usage:
#   make help

.DEFAULT_GOAL := help

PSQL ?= psql
PYTHON ?= python3

# Loaded from .env if present so DATABASE_URL etc. are available.
ifneq (,$(wildcard .env))
    include .env
    export
endif

# ---------------------------------------------------------------------------
# Help
# ---------------------------------------------------------------------------

.PHONY: help
help: ## Show this help.
	@awk 'BEGIN {FS = ":.*?## "} /^[a-zA-Z0-9_-]+:.*?## / {printf "  %-24s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

# ---------------------------------------------------------------------------
# Setup
# ---------------------------------------------------------------------------

.PHONY: install
install: ## Install Python deps for all three components into the active venv.
	pip install -r crawler/requirements.txt
	pip install -r indexer/pipeline/requirements.txt
	pip install -r indexer/service/requirements.txt
	pip install -r search/requirements.txt

.PHONY: install-dev
install-dev: install ## Install the above + dev/test deps.
	pip install -r crawler/requirements-dev.txt
	pip install -r indexer/requirements-dev.txt
	pip install -r search/requirements-dev.txt

.PHONY: migrate
migrate: ## Apply all SQL migrations in order (requires psql on host).
	$(PSQL) "$(DATABASE_URL)" -f sql/0001_initial_schema.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0002_readme_columns.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0003_repository_embeddings.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0004_refresh_watermarks.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0005_crawl_state.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0006_repository_guides.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0007_search_lanes.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0008_search_tsv_light.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0009_repository_enrichment.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0010_repository_signals.sql
	$(PSQL) "$(DATABASE_URL)" -f sql/0011_repository_enrichment_terms.sql

.PHONY: migrate-compose
migrate-compose: ## Apply migrations via the postgres container (no host psql needed).
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0001_initial_schema.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0002_readme_columns.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0003_repository_embeddings.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0004_refresh_watermarks.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0005_crawl_state.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0006_repository_guides.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0007_search_lanes.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0008_search_tsv_light.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0009_repository_enrichment.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0010_repository_signals.sql
	docker compose exec -T postgres psql -U $${POSTGRES_USER:-postgres} -d $${POSTGRES_DB:-gitsearch} < sql/0011_repository_enrichment_terms.sql

.PHONY: reset-db
reset-db: ## DESTRUCTIVE: drop every project table, then re-apply migrations. Wipes the corpus.
	@echo "This will DROP ALL DATA in $(DATABASE_URL) and re-create empty tables."
	@echo "Press Ctrl-C within 5s to abort."
	@sleep 5
	$(PSQL) "$(DATABASE_URL)" -c "DROP TABLE IF EXISTS repository_enrichment_terms, repository_enrichment, repository_signals, repository_guides, repository_embeddings, crawl_state, refresh_watermarks, repositories CASCADE;"
	$(MAKE) migrate

# ---------------------------------------------------------------------------
# Pipeline
# ---------------------------------------------------------------------------

.PHONY: crawl
crawl: ## Run a full metadata crawl (~25 min for ~267K repos). Use once to populate.
	cd crawler && $(PYTHON) -m src.main

.PHONY: crawl-incremental
crawl-incremental: ## Refresh only repos pushed since the last crawl (see ADR 0015).
	cd crawler && $(PYTHON) -m src.main --incremental

.PHONY: readmes
readmes: ## Fetch READMEs for the top-N repos. Resumable. Defaults to top 20K.
	cd crawler && $(PYTHON) -m src.readme_pass --top-n 20000

.PHONY: index
index: ## Embed repos and write to repository_embeddings. Resumable.
	cd indexer && $(PYTHON) -m pipeline.main --top-n 20000

.PHONY: mine-awesome
mine-awesome: ## Mine awesome-list READMEs into repository_enrichment (full re-mine, idempotent).
	cd crawler && $(PYTHON) -m src.mine_awesome

.PHONY: signals
signals: ## Ingest deps.dev signals (scorecards corpus-wide, dependents for the top repos).
	cd crawler && $(PYTHON) -m src.deps_dev_pass --scorecard-all

# The FTS lane probes repository_enrichment_terms, not the enrichment
# rows themselves (sql/0011 explains why), and that table is built by a
# batch statement rather than a trigger. So any run that writes
# enrichment — mine-awesome, enrich_llm --collect — leaves the lane
# reading stale terms until this re-folds them.
.PHONY: enrichment-terms
enrichment-terms: ## Rebuild repository_enrichment_terms. Run after mine-awesome or an LLM enrichment collect.
	$(PSQL) "$(DATABASE_URL)" -v ON_ERROR_STOP=1 \
		-f sql/0011_repository_enrichment_terms.sql

.PHONY: audit
audit: ## Read-only report: what's uploaded vs still pending in each stage.
	cd $(CURDIR) && $(PYTHON) scripts/audit_corpus.py

# --- HNSW build tuning ----------------------------------------------------
# The graph must fit in maintenance_work_mem or the build falls back to a
# disk-merge phase that small hosted instances effectively never finish.
# 768MB holds one label's worth of the full corpus (~244K x 384-dim as
# halfvec) and is safe on a 2GB instance; on a 1GB instance pass
# HNSW_MAINTENANCE_WORK_MEM=512MB and expect a much slower build (or
# temporarily bump the instance size). Note the per-label partial
# predicate is what keeps this figure valid — repository_embeddings holds
# every label's rows, several times that count.
HNSW_MAINTENANCE_WORK_MEM ?= 768MB
# Index DDL runs for minutes and relies on session-scoped SETs, so it
# needs a direct connection (or a session-mode pooler) — a transaction
# pooler drops SETs between statements.

# There is no fp32 HNSW build target. The dense lane orders by
# `(embedding::halfvec(384)) <#> ...`, which an
# `hnsw (embedding vector_cosine_ops)` index cannot serve — different
# expression, different operator class — so an fp32 index would be built,
# paid for, and never read. ADR 0018 measured halfvec at recall parity and
# dropped the fp32 index then; sql/0003 keeps the original DDL as history,
# with a one-line DROP for anyone whose database still carries it.

# --- Versioned embedding labels (ADR 0020) ---------------------------------
# Enriched vectors live under their own model_name label beside the
# originals (ADR 0006 keying); serving flips labels via the search
# service's EMBEDDINGS_MODEL_LABEL env var. The full workflow:
#   1. make build-hnsw-halfvec                   (partial index, base label)
#   2. deploy the literal-label service; then:
#      make drop-hnsw-halfvec-full CONFIRM=yes   (retire the label-blind index)
#   3. make copy-embeddings-label                (unenriched repos: copy, don't recompute)
#   4. make index-enriched                       (enriched repos: embed enriched docs)
#   5. make build-hnsw-halfvec HNSW_LABEL='$(ENRICH_LABEL)' HNSW_LABEL_SUFFIX=enrich_v1
# Step order matters: 3 and 4 bulk-insert under the new label, which
# must happen while NO HNSW index covers those rows (per-row graph
# insertion turns a minutes-long copy into hours) — the per-label
# partial indexes are what make that true. That invariant is why no
# label-blind vector index may exist on this table: one covers every
# label's rows and silently reintroduces the per-row cost. Step 2 is
# exactly that clean-up for the halfvec index; check for stragglers with
#   \di+ idx_repository_embeddings_hnsw*
# before running step 3.
BASE_LABEL   ?= BAAI/bge-small-en-v1.5
ENRICH_LABEL ?= BAAI/bge-small-en-v1.5+enrich-v1
HNSW_LABEL        ?= $(BASE_LABEL)
HNSW_LABEL_SUFFIX ?= base

.PHONY: build-hnsw-halfvec
build-hnsw-halfvec: ## Build the per-label partial halfvec HNSW index (ADR 0018/0020). Vars: HNSW_LABEL, HNSW_LABEL_SUFFIX.
	# Embeddings are L2-normalised (the embedding service passes
	# normalize_embeddings=True), so inner product ranks identically to
	# cosine and halfvec_ip_ops is the cheaper operator. The index is on
	# an expression AND partial per label, so queries must ORDER BY
	# (embedding::halfvec(384)) <#> $$q::halfvec(384) with the label as
	# a LITERAL in the WHERE (a bound parameter can't match a partial
	# index predicate at plan time) — which is exactly what
	# search/service/db.py does.
	$(PSQL) "$(DATABASE_URL)" -v ON_ERROR_STOP=1 \
		-c "SET statement_timeout = 0;" \
		-c "SET maintenance_work_mem = '$(HNSW_MAINTENANCE_WORK_MEM)';" \
		-c "SET max_parallel_maintenance_workers = 0;" \
		-c "DROP INDEX CONCURRENTLY IF EXISTS idx_repository_embeddings_hnsw_halfvec_$(HNSW_LABEL_SUFFIX);" \
		-c "CREATE INDEX CONCURRENTLY idx_repository_embeddings_hnsw_halfvec_$(HNSW_LABEL_SUFFIX) \
	        ON repository_embeddings \
	        USING hnsw ((embedding::halfvec(384)) halfvec_ip_ops) \
	        WITH (m = 16, ef_construction = 64) \
	        WHERE model_name = '$(HNSW_LABEL)';"

.PHONY: drop-hnsw-halfvec-full
drop-hnsw-halfvec-full: ## Drop the label-blind halfvec index once the literal-label service is live. Guarded: CONFIRM=yes.
	@if [ "$(CONFIRM)" != "yes" ]; then \
		echo "This drops idx_repository_embeddings_hnsw_halfvec (the label-blind halfvec index)."; \
		echo "Only do this after the literal-label service is live and verified"; \
		echo "(otherwise the deployed dense lane loses its index and seq-scans)."; \
		echo "Re-run with: make drop-hnsw-halfvec-full CONFIRM=yes"; \
		exit 1; \
	fi
	$(PSQL) "$(DATABASE_URL)" -v ON_ERROR_STOP=1 \
		-c "SET statement_timeout = 0;" \
		-c "DROP INDEX CONCURRENTLY IF EXISTS idx_repository_embeddings_hnsw_halfvec;"

.PHONY: copy-embeddings-label
copy-embeddings-label: ## Copy unenriched repos' vectors BASE_LABEL -> ENRICH_LABEL (identical documents embed identically; no recompute).
	$(PSQL) "$(DATABASE_URL)" -v ON_ERROR_STOP=1 \
		-c "SET statement_timeout = 0;" \
		-c "INSERT INTO repository_embeddings (repo_id, model_name, embedding, source_hash, embedded_at) \
		    SELECT e.repo_id, '$(ENRICH_LABEL)', e.embedding, e.source_hash, e.embedded_at \
		    FROM repository_embeddings e \
		    WHERE e.model_name = '$(BASE_LABEL)' \
		      AND NOT EXISTS (SELECT 1 FROM repository_enrichment en \
		                      WHERE en.repo_id = e.repo_id) \
		    ON CONFLICT (repo_id, model_name) DO NOTHING;"

.PHONY: index-enriched
index-enriched: ## Embed enriched repos' enrichment-aware docs under ENRICH_LABEL. Run copy-embeddings-label first.
	cd indexer && EMBEDDINGS_MODEL_LABEL='$(ENRICH_LABEL)' $(PYTHON) -m pipeline.main --top-n 300000

# ---------------------------------------------------------------------------
# Production database (Cloud SQL) — off by default
# ---------------------------------------------------------------------------
# The production instance is kept stopped and started for demos: a
# stopped instance bills for its disk only (ADR 0021). The keep-warm
# ping is paused alongside it, since a search can't succeed without
# the database. Needs gcloud, authenticated against the project.
GCP_PROJECT ?= gitsearch-495722
GCP_REGION ?= asia-southeast1
CLOUD_SQL_INSTANCE ?= gitsearch-db
KEEP_WARM_JOB ?= keep-warm-search
DB_PROXY_PORT ?= 5433

.PHONY: db-up
db-up: ## Start the production database (takes a few minutes) and resume the keep-warm ping.
	gcloud sql instances patch $(CLOUD_SQL_INSTANCE) --project $(GCP_PROJECT) --activation-policy=ALWAYS
	gcloud scheduler jobs resume $(KEEP_WARM_JOB) --project $(GCP_PROJECT) --location $(GCP_REGION)

.PHONY: db-down
db-down: ## Stop the production database and pause the keep-warm ping. Search is offline until db-up.
	gcloud scheduler jobs pause $(KEEP_WARM_JOB) --project $(GCP_PROJECT) --location $(GCP_REGION)
	gcloud sql instances patch $(CLOUD_SQL_INSTANCE) --project $(GCP_PROJECT) --activation-policy=NEVER

.PHONY: db-status
db-status: ## Show whether the production database is running.
	@gcloud sql instances describe $(CLOUD_SQL_INSTANCE) --project $(GCP_PROJECT) \
		--format='value(state,settings.activationPolicy,settings.tier)'

.PHONY: db-proxy
db-proxy: ## Tunnel the production database to 127.0.0.1:$(DB_PROXY_PORT) (needs cloud-sql-proxy; leave running).
	cloud-sql-proxy --gcloud-auth --port $(DB_PROXY_PORT) \
		$(GCP_PROJECT):$(GCP_REGION):$(CLOUD_SQL_INSTANCE)

# ---------------------------------------------------------------------------
# Long-lived services (when running from the host, not docker compose)
# ---------------------------------------------------------------------------

.PHONY: serve-embed
serve-embed: ## Run the embedding service on :8001.
	cd indexer && uvicorn service.server:app --host 0.0.0.0 --port 8001

.PHONY: serve-search
serve-search: ## Run the search service on :8002.
	cd search && uvicorn service.server:app --host 0.0.0.0 --port 8002

# ---------------------------------------------------------------------------
# Tests / eval
# ---------------------------------------------------------------------------

.PHONY: test
test: ## Run unit tests for all three components.
	cd crawler && pytest
	cd indexer && pytest
	cd search && pytest

.PHONY: eval
eval: ## Run the search eval harness against a running search service.
	cd search && $(PYTHON) -m eval.run

# ---------------------------------------------------------------------------
# Compose convenience
# ---------------------------------------------------------------------------

.PHONY: up
up: ## Start postgres + embedding + search via docker compose.
	docker compose up -d

.PHONY: down
down: ## Stop the compose stack.
	docker compose down

.PHONY: logs
logs: ## Tail logs from all services.
	docker compose logs -f
