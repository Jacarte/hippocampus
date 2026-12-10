# Mem0 monitoring

Three data sources feed Grafana (http://localhost:3000 by default; override with
`GRAFANA_PORT`, for example 3001):

| Path | Source | Store | Dashboards |
| --- | --- | --- | --- |
| Metrics | `mem0-server` `/metrics` | Prometheus | Overview, Retrieval Pipeline, Memory Operations |
| Query/write events | `mem0-server` stdout (JSON lines) | Loki | **Query Misses**, **Hot Memories**, **Write Quality**, **Pinned** (pinned fetches only), **Merge and rework** (`rework`, `project_merge` events) |
| Corpus state and memory text | `public.mem0_memories` | Postgres (read-only role `grafana_ro`) | **Decay**, **Write Quality** (corpus panels), **Pinned**, **Hot Memories** (*Top memories by hits*) |
| Rework and merge state | `mem0_rework_runs`, `mem0_rework_proposals`, `mem0_merge_manifests` (non-text columns only) | Postgres (read-only role `grafana_ro`) | **Merge and rework** |

This guide covers the event path (Loki + Alloy) and read-only Postgres corpus
queries. Metrics show HTTP/operation activity; events show actual search/write
traffic; Postgres shows the stored corpus, not what `/retrieve` returned. Idle
traffic or CMS-only browsing can legitimately leave Loki panels empty even while
metrics and corpus panels work.

## Pipeline

```
mem0-server  --stdout-->  Docker json-file log  --docker.sock (ro)-->  Alloy  --push-->  Loki  <--query--  Grafana
 (query_event,                                    discovery.docker       keep lines            14d          dashboards
  memory_hit JSON                                 only "mem0-server"     starting with         retention    Query Misses
  + plain text logs)                                                     {"event":             (compactor)  Hot Memories
                                                                         extract 7 labels
```

Emitter: `server/services/query_events.py` (logger `mem0.events`). One compact JSON object per line:

* `query_event` - one per `/search`, `/retrieve`, `/query`: `ts, request_id, endpoint, query, query_truncated, filters, scopes, limit, user_id, agent_id, run_id, project, purpose, hits, lexical, semantic, rerank, degraded, degradation_reasons, latency_ms`. `/query` events carry one extra key, `candidates`: the number of retrieval results *before* the `min_score_memory` threshold (`candidates>0` with `hits=0` means results were filtered by the score threshold). The key is absent on `/search` and `/retrieve`. `project` is the readable id when the client sends one (e.g. `git:github.com/org/repo`), else the hash parsed from `user_id`; it is truncated to 200 chars. `purpose` is `pinned` only on the plugin's pinned-memory fetches and absent otherwise; pinned fetches are not counted in the Prometheus `memory_retrieve_*` and `retrieval_*` metrics (`memory_operations_total{operation="retrieve"}` still counts each of the three requests of a load).
* `memory_hit` - one per returned memory (max 50 per request): `ts, request_id, endpoint, memory_id, rank, score, user_id, agent_id, project, purpose` (`purpose` as for `query_event`).
* `write_event` - one per `/memories` add, fresh or replayed (`endpoint=add`): `ts, request_id, user_id, agent_id, project, infer, write_status` (`saved`, `skipped` or `failed`), `skip_reason`, `error_type`, `replayed`, `extraction_failed`, `extracted_count`, `saved_count`, `skipped_duplicate_count`, `type_decision`, `type_stable_fact`, `type_procedure`, `type_problem_fix`, `type_untyped`, `policy_version`, `llm_model`, `capture_kind`, `latency_ms`. `extracted_count` is `null` with `infer=false`, on failed adds and on replays; `skipped_duplicate_count` is extracted minus saved and `null` in the same cases; `type_*` count the saved memories per stored `type` (`type_untyped` also covers `infer=false` writes without a metadata `type`). `error_type` is the exception class name of a failed add (`null` otherwise, never the message). The same fresh adds are counted in the Prometheus counter `memory_write_outcomes_total{outcome}` (`saved`, `skipped`, `empty_extraction`, `failed`; replays excluded).

Memory text is never logged. Missing ids are `""`; `lexical`, `semantic`, `rerank` are `null` when a stage did not run. `/query` takes `lexical`/`semantic`/`rerank`/`degraded`/`degradation_reasons` from the underlying retrieval response (plus its own `memory_store: ...` reason when retrieval failed).

**Hard failures.** When the backend call of `/search` or `/retrieve` raises, the request still fails as before (same exception, same HTTP error, same `memory_operation_errors_total`), and a best-effort `query_event` is also emitted with `hits=0`, `degraded=true` and `degradation_reasons=[<exception type name>]` (no `memory_hit` lines). These show up in *Zero-hit while degraded*, not in *True misses*. Failures of other operations (update, delete, get, history, ...) emit no query event; only the existing Prometheus error panels (Memory Operations dashboard, `memory_operation_errors_total`) cover them. A failed add emits a `write_event` with `write_status=failed` and `error_type` instead.

## Label scheme

Loki labels are low-cardinality only; everything else stays in the log line and is read with `| json`.

| Label | Source | Notes |
| --- | --- | --- |
| `service` | static | always `mem0-server` |
| `event` | JSON `event` | `query_event`, `memory_hit`, `write_event`, `rework` or `project_merge` |
| `endpoint` | JSON `endpoint` | `search`, `retrieve`, `query`, `add` |
| `user_id` | JSON `user_id` | omitted when empty |
| `agent_id` | JSON `agent_id` | omitted when empty |
| `project` | JSON `project` | omitted when empty |
| `purpose` | JSON `purpose` | `pinned` on pinned fetches only; omitted otherwise |

`rework` and `project_merge` lines carry no `endpoint`, `user_id`, `agent_id` or `project` label, so only `service` and `event` are set on them. Their fields (`op`, `action`, `error`, `error_type`, counts) are read with `| json` in the dashboard queries.

Never made labels: `query`, `memory_id`, `request_id` (unbounded cardinality). Use `| json` for them.

Because empty values drop the label, the dashboards use `allValue=".*"` for the variables, so events without a `user_id`/`agent_id`/`project` still match "All".

## Start

```bash
mkdir -p data/loki          # bind-mount target (see DATA_PATH); start.sh also creates it
docker compose up -d loki alloy grafana
```

On Linux the Loki container runs as uid 10001; make the directory writable for it (`sudo chown 10001:10001 data/loki`). Docker Desktop needs nothing.

Grafana does not depend on Loki: the Prometheus-based dashboards start even if Loki fails to start. Only the Loki dashboards (Query Misses, Hot Memories) stay empty until Loki is healthy. Alloy waits for Loki to be healthy.

The read-only Postgres role for the memory text is created automatically: `docker compose up -d` (and `start.sh`) also runs the one-shot service `grafana-pg-init` (see [Memory text](#memory-text-postgres-read-only)). Normally no manual step is needed; see the fresh-database recovery below if it times out.

Dashboards (folder root): **Mem0 - Query Misses** (`mem0-query-misses`), **Mem0 - Hot Memories** (`mem0-hot-memories`) and **Mem0 - Write Quality** (`mem0-write-quality`, the `write_event` path: outcomes, empty extraction, duplicate skips, type mix, failures, writes per project), **Mem0 - Pinned** (`mem0-pinned`: pinned memories in Postgres, pinned fetches in Loki), and **Mem0 — Merge and rework** (`mem0-merge-rework`: rework runs, LLM call budget, proposal review and merge history in Postgres; `rework` and `project_merge` events in Loki). Every Mem0 dashboard has a "Mem0 dashboards" dropdown to jump between them.

Retention is **14 days** (`limits_config.retention_period: 336h` and `compactor.retention_enabled: true` in `loki/loki-config.yaml`). Compaction removes data roughly 2h after it expires. Loki is not published on a host port; only Grafana and Alloy reach it.

## Memory text (Postgres, read-only)

The logs never contain memory text. The *Top memories by hits* table on Hot Memories shows it anyway by joining, at display time, the Loki hit counts with Postgres:

* Query A (Loki): hits per `memory_id` (see below). Query B (datasource **Mem0 Postgres (read-only)**, uid `mem0-pg`):
  ```sql
  SELECT id::text AS memory_id, left(regexp_replace(payload->>'data', '\s+', ' ', 'g'), 100) AS memory
  FROM public.mem0_memories LIMIT 20000
  ```
  Grafana cannot pass the Loki ids into the SQL, so B reads all memories (id + first 100 chars, whitespace collapsed), capped at 20000 rows. Above 20000 memories, some hot memories show an empty `memory`; raise the cap in the dashboard JSON.
* Transformations: *Labels to fields* (query A), *Merge* (rows with the same `memory_id` are combined; `memory_id` is the only field both queries share, so this is an outer join), *Filter data by values* (drop rows without hits), *Organize fields* (`memory_id`, `memory`, `Hits`), *Sort by* `Hits`.
* The text is the **current** text in Postgres, not the text at the time of the hit. Deleted memories still appear (they have hits) with an empty `memory`.
* The heatmap *Hot memories over time* keeps `memory_id` as row labels: Grafana 11.3 has no per-series lookup that could rename heatmap rows from another query. Use the table for the text.

**Role `grafana_ro`.** Defined in `postgres/create-grafana-ro.sql` (idempotent): `LOGIN`, no superuser/createdb/createrole/replication, `CONNECTION LIMIT 5`, `CONNECT` on the database, `USAGE` on schema `public`, and a column-level `SELECT (id, payload)` on `public.mem0_memories` (no `vector` column, no `SELECT *`). It also gets column-level `SELECT` on the non-text columns of `mem0_rework_runs`, `mem0_rework_proposals` and `mem0_merge_manifests` for the **Merge and rework** dashboard. Denied on purpose: the proposal text and reason (`new_text`, `old_texts`, `reason`, `group_ids`, `target_ids`), and the manifest `moved`, `deleted` (full rows with text) and `source_alias`. Counts come from the generated columns `moved_count` and `deleted_count`. It also sets `default_transaction_read_only = on` and `statement_timeout = 5s`. Writes to real tables are refused by the privileges even if a session turns read-only off (the session can still create temp tables).

**Creation.** Postgres init scripts only run on an empty data dir, so the role is applied by the one-shot compose service `grafana-pg-init` (container `mem0-grafana-pg-init`, image `pgvector/pgvector:pg16`, `restart: "no"`). It starts after `postgres` and `mem0-server` are healthy, waits up to 5 minutes for `mem0-server` to create `public.mem0_memories` and the rework and merge tables (fresh databases), applies the SQL and exits 0. `mem0-server` creates the rework and merge tables at startup (`ensure_admin_tables` in `server.py`, idempotent, also adds the `moved_count`/`deleted_count` columns to existing manifest tables); a failure there is logged and the services create the tables on first use, but the grants then wait until they exist. On timeout it exits 1 with an error in `docker compose logs grafana-pg-init`. It re-runs harmlessly on every `docker compose up`. Grafana does **not** depend on it or on Postgres: if the role is missing or Postgres is down, Grafana and non-Postgres panels still work, but corpus panels fail; the Hot Memories table shows `memory_id` and `Hits` without a `memory` column and an error icon (`password authentication failed for user "grafana_ro"` or a connection error).

**Fresh-database recovery.** If initialization times out before the memory table
(or the rework and merge tables) exists, rerun `docker compose up grafana-pg-init` after the first memory has been
saved and the table exists. Also rerun it after `POST /reset` recreates the table.
This restores the read-only role/grants; it does not require restarting Grafana.

Fallback (manual, same SQL): `./monitoring/postgres/create-grafana-ro.sh` (uses `docker exec mem0-postgres psql`; honours exported `POSTGRES_USER`, `POSTGRES_DB`, `GRAFANA_PG_PASSWORD` shell variables, not `.env`; prefer `docker compose up grafana-pg-init` when the password is in `.env`).

**Password.** `GRAFANA_PG_PASSWORD` (default `grafana_ro`) is read by both `grafana-pg-init` and Grafana (datasource provisioning, `secureJsonData`). To change it: set it in `.env`, then `docker compose up -d grafana-pg-init grafana` (Grafana must be recreated, not just restarted, to see a new env value).

## Symptom -> panel -> action

| Symptom | Panel | Action |
| --- | --- | --- |
| Agents say "I found nothing" | Query Misses: *Zero-hit rate*, *True misses* | Open *True misses*; read `query`, `filters`, scope, and (for `/query`) `candidates`: `candidates>0` means results existed but the `min_score_memory` threshold filtered them out. Look the expected memory up in the CMS under the same user/agent. Missing: store it. Present: scope/filter mismatch or wording. |
| Zero-hit rate jumped on all endpoints at once | *Zero-hit queries by endpoint*, then *Zero-hit while degraded* | Read `degradation_reasons`; fix the failing stage (embedder/Ollama, reranker, vector store); re-run the query. |
| Zero-hit rate jumped on one endpoint only | *Zero-hit queries by endpoint* | Look at a client/skill using that endpoint; check its filters and scopes. |
| Results come back but keyword search never helps | *Partial misses* (`lexical=0`, `hits>0`, not degraded) | Memories lack the literal terms agents use (identifiers, rare words, language). Reword/add terms to the memory. |
| One memory is returned all the time | Hot Memories: *Top memories by hits*, *Hot memories over time* | Read the `memory` column (current text); check it is accurate and current; outdated + hot is the most harmful case. Edit it in the CMS by `memory_id`. |
| Good memories are ranked low | *Memory hits by rank* (rank 11+ high) | Compare with the Retrieval Pipeline dashboard (rerank); consider narrower queries or filters. |
| Few distinct memories ever hit | *Distinct memories hit* vs memory count in CMS | Review never-hit memories for cleanup or rewording. |
| Recall seems to prefer only recent memories | Decay: *Memories by recency bucket and type*, *Using fallback 30d half-life* | Most memories untyped = they all use the 30-day fallback; check that new captures get a `type`. |
| One project's memories are fading or growing oddly | Decay: *Age and recency by user and project*, *Recency buckets by project*, *Memories created per day by project* | Filter with the **user** / **project** variables; low `last_7d` and high `decayed` = idle project; a spike in the per-day chart = bulk import or looping agent. Queries run on Postgres (`mem0-pg`), so they show the corpus, not what `/retrieve` returned. |
| Writes are not saved, or many adds come back `skipped` | Write Quality: *Saved share*, *Write outcomes per minute*, *Duplicate-skip ratio* | `skipped` with `skip_reason=no_new_memories` and `extracted_count=0` = the extractor found nothing (check the *Empty-extraction rate*); high *duplicate-skip ratio* = the same facts are captured again. Read `llm_model` on the event if the rate changed after a model switch. |
| Extraction returns invalid output | Write Quality: *Extraction failures and failed writes* | `extraction_failed=true` = the LLM output did not match the schema; check `llm_model` and the policy version. `write failed` = the add raised; `error_type` names the exception class (`MemoryWriteError` for extraction or persistence failure, `ValueError` for an invalid request, `WritePendingError` or `WriteConflictError` for a capture_id clash, otherwise the backend's exception); see Memory Operations. |
| New memories have no `type` | Write Quality: *Type mix of new memories*, *Corpus type mix* | `type_untyped` growing = the extractor stopped labelling (policy version or model); the corpus panel shows the overall share. |
| Pinned memories are not reaching the agent | Pinned: *Empty-fetch rate*, *Rows returned vs cap*, *Pinned memories* table | Empty-fetch rate high while approved project pins exist = the pinned query finds nothing; check the table's `state` and `project`. `returned` at the dashed cap line (5 per scope) = that scope is full; the plugin leaves out the oldest extra pins. One pinned load is three `query_event`s (project pins, global pins, overview); the panels count only the project-pins request for the load and empty-fetch rates. |
| A rework run stays `running` for minutes, or fails | Merge and rework: *Rework runs running now*, *Last rework runs*, *Rework run failures and failed group calls* | `groups_done` not moving while `running` = the LLM call is hanging (each call is cut at 60 s). `run_failed` with `error_type` = the run stopped on that exception. A `running` run after a server restart is never resumed: cancel it (`POST /admin/rework/runs/{id}/cancel`) and start a new run. |
| Runs hit the LLM call cap | Merge and rework: *LLM calls per run vs the 300 cap* | A bar at 300 = the rest of the groups were not sent. Start a run on a smaller scope (one project, or explicit memory ids). |
| Rework proposals pile up or are old | Merge and rework: *Pending proposals (backlog)*, *Oldest pending proposal (days)*, *Pending proposals by run* | Review the pending proposals of the oldest run in the CMS. Old pending = nobody reviews them. |
| Many proposals end as `error` | Merge and rework: *Proposals by status*, *Rework run failures and failed group calls* | `error` = the reply was not a valid JSON list or the call failed or timed out (`group_stored` with `error=true`; the reason is on the proposal in Postgres). Check the model (`MEM0_LLM_MODEL`) and the timeout. |
| Proposals are rejected or undone a lot | Merge and rework: *Acceptance rate (range)*, *Average confidence (range)*, *Undos* | Low acceptance = the model proposes changes the admin does not want; high confidence with low acceptance = over-confident model. Read the rejected rows in `mem0_rework_proposals` before changing the prompt. |
| A merge moved or deleted the wrong memories | Merge and rework: *Merge history* (`state`, `moved`, `deleted`), *Undos*; *Merge events over time* | Undo the manifest in the CMS or with `POST /admin/merges/{id}/undo` (all or nothing; `409` with `conflicts` if the moved rows changed since). A second undo returns 409. |
| Pending pin requests pile up | Pinned: *Pending pin requests*, *Oldest pending request (days)* | Review the `pending` rows in the CMS (approve or reject); an old oldest-pending value means nobody is reviewing. |
## LogQL per panel

Query Misses and Hot Memories add `purpose!="pinned"` to every selector, so pinned fetches do not count there; the Pinned dashboard selects `purpose="pinned"`. Grafana replaces `$endpoint`, `$project`, `$agent_id`, `$user_id`. When pasting in Explore, replace each with `.*` (or a concrete value). Write the stream selector once:

```
{service="mem0-server",event="query_event",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"}
```

`| __error__=""` is required after numeric filters: events with a `null` stage count (for example `lexical`) fail the numeric comparison and would otherwise pass through with an `__error__` label.

**Query Misses**

* Zero-hit rate (stat, instant):
  ```
  (sum(count_over_time({service="mem0-server",event="query_event",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json hits="hits" | hits=0 | __error__="" [$__range])) or vector(0))
  / sum(count_over_time({service="mem0-server",event="query_event",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} [$__range]))
  ```
* Query events (stat):
  ```
  sum(count_over_time({service="mem0-server",event="query_event",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} [$__range])) or vector(0)
  ```
* True misses (stat; the table panel uses the same filter without the `sum(count_over_time(... [$__range]))` wrapper):
  ```
  sum(count_over_time({service="mem0-server",event="query_event",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json hits="hits", degraded="degraded" | hits=0 and degraded="false" | __error__="" [$__range])) or vector(0)
  ```
* Zero-hit queries by endpoint (time series):
  ```
  sum by (endpoint) (count_over_time({service="mem0-server",event="query_event",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json hits="hits" | hits=0 | __error__="" [$__interval]))
  ```
* True misses (table, logs query):
  ```
  {service="mem0-server",event="query_event",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json hits="hits", degraded="degraded" | hits=0 and degraded="false" | __error__=""
  ```
* Partial misses (table):
  ```
  {service="mem0-server",event="query_event",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json hits="hits", lexical="lexical", degraded="degraded" | lexical=0 and hits>0 and degraded="false" | __error__=""
  ```
* Zero-hit while degraded (table):
  ```
  {service="mem0-server",event="query_event",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json hits="hits", degraded="degraded" | hits=0 and degraded="true" | __error__=""
  ```

The table panels show the JSON line fields as columns via the `extractFields` (source `Line`, JSON) and `organize` transformations; `filters` and `degradation_reasons` are shown as JSON text. The *True misses* table also shows `candidates` (empty for `/search` and `/retrieve`).

Partial misses requires `degraded="false"` so outages (where `lexical` is 0 because the stage failed) are not read as vocabulary gaps; those events are listed under *Zero-hit while degraded* when `hits=0`.

**Hot Memories** (selector uses `event="memory_hit"`)

* Memory hits (stat): `sum(count_over_time({service="mem0-server",event="memory_hit",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} [$__range])) or vector(0)`
* Distinct memories hit (stat): `count(sum by (memory_id) (count_over_time({service="mem0-server",event="memory_hit",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json memory_id="memory_id" [$__range]))) or vector(0)`
* Hot memories over time (heatmap):
  ```
  topk(20, sum by (memory_id) (count_over_time({service="mem0-server",event="memory_hit",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json memory_id="memory_id" [$__interval])))
  ```
  Grafana's Heatmap panel (`calculate=false`) renders one Loki series per `memory_id` as one row. `topk` is evaluated per time bucket, so over a long range more than 20 rows can appear.
* Top memories by hits (table, instant over the range; query A, joined with the Postgres query B, see [Memory text](#memory-text-postgres-read-only)):
  ```
  topk(20, sum by (memory_id) (count_over_time({service="mem0-server",event="memory_hit",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json memory_id="memory_id" [$__range])))
  ```
* Memory hits by rank (stacked bars; four queries, shown for rank 1, repeat with `rank>=2 and rank<=3`, `rank>=4 and rank<=10`, `rank>=11`):
  ```
  sum(count_over_time({service="mem0-server",event="memory_hit",endpoint=~"$endpoint",project=~"$project",agent_id=~"$agent_id",user_id=~"$user_id"} | json rank="rank" | rank=1 | __error__="" [$__interval]))
  ```

Memory text is not in the logs: the *Top memories by hits* table reads it from Postgres at display time.

## Privacy and security

* `query_event` lines contain the **raw query text** (first 500 chars) and the **filters** of every search. They are stored in Loki for 14 days and shown in the Query Misses tables.
* The Hot Memories table shows **memory text** (first 100 chars) from Postgres, and the Pinned table shows it (first 120 chars). The datasource `mem0-pg` can read `id` and the whole `payload` (text, user/agent ids, metadata) of every memory, for all users and projects.
* Grafana runs with **anonymous access as Admin** (`GF_AUTH_ANONYMOUS_ORG_ROLE: Admin`, port 3000): anyone who can reach port 3000 can read all of it and can also open Explore on Loki and on `mem0-pg` (read-only, but full `payload`). Do not expose port 3000 beyond trusted hosts; this setup is meant for local use.
* The `alloy` container mounts **`/var/run/docker.sock` read-only**. Read-only on the socket file does not limit the Docker API: a compromised Alloy container could still control Docker. Alloy is pinned, has no published ports, and `no-new-privileges` is set; keep it that way.
* **Pin approval requires `X-Admin-Token`** equal to `MEM0_ADMIN_TOKEN` (set in `.env`); missing or wrong token -> 401, unset or empty `MEM0_ADMIN_TOKEN` -> 503 (approvals disabled). Other `/admin/*` routes remain unauthenticated.
  The token protects against agents without host access (`docker inspect`, readable `.env`), not against every local process.
* **Rejecting an overview keeps the row**, so the bootstrap notice will not fire again for that project. To get a new overview, delete the overview in the CMS.
* An admin text edit keeps an approved pin only when the text is unchanged; a text change resets it to `pending` for re-approval.
* Do not log secrets in queries. If a project stores sensitive data, remove the `query` and `filters` fields at the source (`server/services/query_events.py`) rather than hiding them in dashboards.

## Rework (LLM consolidation proposals)

`/admin/rework/*` proposes consolidating similar memories and changes nothing until an admin applies a proposal. A run takes one project hash or up to 200 memory ids, groups memories whose stored vectors have cosine similarity of at least `MEM0_REWORK_SIMILARITY_THRESHOLD` (default 0.82, max 8 per group, singletons skipped), and makes one LLM call per remaining group (at most 300 calls per run, 60 s per call, one attempt, no replay). A reply that is not a strict JSON list is stored as an `error` proposal, never guessed at. Proposals (`UPDATE`, `MERGE`, `DROP`) live in `mem0_rework_proposals` and runs in `mem0_rework_runs`, both in the vector database. Apply, reject, undo and run start or cancel need `X-Admin-Token`. Apply keeps an approved pin approved (the admin approves the text change by applying it), DROP and MERGE snapshot the rows they delete (payload and vector) so undo can re-insert them, and a stale proposal (memory text changed since it was made) returns 409. Rework events are `{"event":"rework",...}` lines on the `mem0.events` logger with ids and counts only (on the **Merge and rework** dashboard). Runs are listed newest first at `GET /admin/rework/runs?page=&page_size=` (scope kind, project name, memory count, proposal counts, latest bulk). `POST /admin/rework/runs/{id}/bulk` (token, 202) applies or rejects every pending proposal of a finished run on a background thread: a stale apply counts as failed (`stale`) and changes nothing, one bulk per run (409 while running), and `POST .../bulk/cancel` stops before the next proposal. Bulk writes one `bulk_started` and one `bulk_finished` event line, with counts. Text rewrites go through `memory.update`, so mem0 history records them; DROP and MERGE deletes are plain SQL and leave no history row. Audit them in `mem0_rework_proposals`.
`POST /admin/rework/proposals/{id}/delete` (token) deletes the memories of a pending or rejected proposal (all of them, or `memory_ids` as a subset, else 422) by SQL, snapshots them for undo and sets the proposal to `deleted` (`op="delete"` event, counts only); `POST .../proposals/{id}/undo` restores a deleted proposal's rows (existing ids are skipped) and returns it to `pending`, and `POST .../proposals/{id}/reopen` (token, rejected only, else 409) or bulk `reopen` sends rejected proposals back to `pending`.

## Triage (per-memory proposal)

`POST /admin/memories/{id}/triage` asks the LLM to propose `pin`, `delete` or `keep` for one memory. It changes nothing: the CMS applies a suggestion through the existing pin and delete endpoints. It needs no admin token, but each call costs an LLM request, so the rate limit is per process, not per deployment: 20 calls a minute in each worker (429 with `Retry-After`), which is about 20 × `MEM0_WORKERS` (default 4, so about 80 a minute), and one in-flight call per memory id (429). A call makes one attempt with a 60 s timeout and no replay (503 when the model is unavailable or times out); a reply that is not the strict JSON object `{action, confidence, reason}` is 502, never guessed at. A memory that is already pinned is answered `keep` with reason `already pinned` without any LLM call. The model sees the memory, its age and decay recency, its project (or that it is global), the project's approved overview and up to three stored memories with cosine similarity of at least 0.8 (taken from the stored vectors). Memory texts are JSON-escaped and wrapped in `<memory_text>` tags, and the system prompt tells the model to ignore instructions inside them. Each call writes one `{"event":"triage",...}` line on the `mem0.events` logger with `memory_id`, `action`, `confidence` and `ms` only (no text, no reason). No dashboard reads it yet, so triage activity is visible in Loki only through a LogQL query on `event="triage"`.

## Merge and rework dashboard

**Mem0 — Merge and rework** (`mem0-merge-rework`) reads `mem0_rework_runs`, `mem0_rework_proposals` and `mem0_merge_manifests` through `grafana_ro` (non-text columns only, see [Memory text](#memory-text-postgres-read-only)) and the `rework` and `project_merge` lines in Loki. Loki queries (the events carry `op` / `action` / `error` as JSON fields, not labels):

```
sum by (op) (count_over_time({service="mem0-server",event="rework"} | json op="op" | __error__="" [$__interval]))
sum by (action) (count_over_time({service="mem0-server",event="project_merge"} | json action="action" | __error__="" [$__interval]))
{service="mem0-server",event="rework"} | json op="op", error="error", error_type="error_type" | op="run_failed" or error="true"
```

Limits: a timed-out or malformed LLM reply is visible only as `group_stored` with `error=true`; its reason is stored on the proposal, not logged. Acceptance counts decisions by the proposal's `created_at`. Merge history shows the project names stored at merge time (a later rename is not reflected). Postgres panels are the current state; Loki keeps 14 days.

## Project names

The Decay dashboard names projects from a static `names` VALUES list in its SQL. The CMS does not read that list: it resolves names in `server/services/project_names.py` as alias (table `mem0_project_aliases`, renamed in the CMS) > name derived from `project_id` > legacy list (`server/services/legacy_project_names.json`, a copy of the dashboard list) > `unknown <hash>`. The dashboard list is still static, so a name set in the CMS does not show here until the dashboard reads `mem0_project_aliases`.

## Troubleshooting

No data in the dashboards:

- A datasource error is different from an empty result. Provisioned datasource UIDs
  must match the dashboards: `Prometheus`, `loki`, `mem0-pg`. After changing datasource
  provisioning, run `docker compose restart grafana`; ordinary idle/empty panels
  do not need a restart. Dashboard JSON reloads automatically.

1. Is the stack up? `docker compose ps loki alloy grafana` (loki must be `healthy`).
2. Does the server emit events? `docker logs mem0-server 2>&1 | grep '^{"event":' | tail -3`. Each event must be a single line that **starts with `{"event":`** (compact separators, no leading timestamp or prefix). Wrapped or prefixed lines are dropped by Alloy. Run a search first; events only appear when queries happen. An older `mem0-server` image without the emitter prints none: rebuild (`docker compose up -d --build mem0-server`).
3. Alloy: `docker compose logs alloy | tail -50`. Look for config errors, `permission denied` on `/var/run/docker.sock`, or push errors to `http://loki:3100`. After `mem0-server` is recreated, discovery can take up to about a minute to pick up the new container.
4. Loki received something? `docker compose exec loki wget -qO- 'http://localhost:3100/loki/api/v1/label/event/values'` should list `query_event` / `memory_hit`.
5. Wrong time range: events older than 14 days are rejected/deleted; check the dashboard range.
6. Loki fails to start with `permission denied` on `/loki`: fix ownership of `data/loki` (see Start).
7. Variables show only "All": no labelled events exist yet in the range, or the events have empty `project`/`agent_id`/`user_id` (those labels are omitted).
8. Pinned Loki panels stay empty while approved pins exist: the `purpose` label is missing. `curl -s -u admin:admin 'localhost:3000/api/datasources/proxy/uid/loki/loki/api/v1/label/purpose/values'` should list `pinned` after a pinned fetch. Missing: Alloy runs a config without `purpose` (`docker compose up -d alloy`).

Targeted panel checks (no generated traffic needed):

- Memory Operations, *Error Rate (fraction of operations)*: both rate operands
  aggregate by `operation` before division (calls also carry user/agent labels).
  Check a historical range with known errors before calling an empty panel healthy.
  Absent error series remain absent; zero calls can yield NaN/Inf, not a valid 0%.
- Decay, *Decay curves by half-life*: this is a numeric XY reference plot, age
  0–90 days, independent of the time picker. It is not a corpus time series.
- Hot Memories, *Top memories by hits*: if A returns hits but the table is empty,
  check transformations before Postgres grants. Loki's numeric field is `Value`;
  the include-filter, field order and rename must all use it (renamed to `Hits`).

Offline regression check (temporary dependencies, no server requests): install
`@grafana/data@11.3.0 jsdom@25 rxjs@7.8.1` with `npm install --ignore-scripts --prefix /tmp/mem0-dashboard-check`,
then run `NODE_PATH=/tmp/mem0-dashboard-check/node_modules node --test monitoring/tests/dashboard-regressions.cjs`
from the repository root. The table check executes Grafana's transforms using only
synthetic hits/text, including a deleted memory and a SQL-only cold row.

Memory text missing in *Top memories by hits*:

1. No `memory` column and an error icon: query B failed. `docker compose logs grafana-pg-init` (did it exit 0?), `docker compose ps -a grafana-pg-init`. Re-run it: `docker compose up grafana-pg-init` (or `./monitoring/postgres/create-grafana-ro.sh`).
2. After `POST /reset` (or any change that recreates `mem0_memories`) the grants are gone: run `docker compose up grafana-pg-init`. The table name `mem0_memories` is fixed in the role SQL, the init wait and the dashboard query; a custom `POSTGRES_COLLECTION` needs those edited.
3. Datasource check: `curl -s http://localhost:3000/api/datasources/uid/mem0-pg/health` should return `Database Connection OK`. `password authentication failed`: `GRAFANA_PG_PASSWORD` differs between the role and Grafana; re-run `grafana-pg-init` and recreate Grafana (`docker compose up -d grafana`).
4. Column present but some cells empty: the memory was deleted, or the 20000-row cap of query B was reached.

Data volume note: Alloy keeps no persistent read position; logs written while Alloy is stopped are not back-filled.
