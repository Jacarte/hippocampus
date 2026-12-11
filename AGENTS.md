# AGENTS.md — hippocampus (Mem0 server + CMS + monitoring)

Self-hosted Mem0 REST server, admin CMS, and a Grafana/Loki/Prometheus stack.
The active client is the **pi agent** (`~/.pi/agent/extensions/hippocampus`), not
opencode. Client changes go there, not in this repo's opencode plugin.

## Layout

| Path | What |
| --- | --- |
| `server/` | FastAPI app (`server.py`, `api_models.py`, `services/`), pytest in `server/tests/` |
| `cms/` | React/Vite admin UI, served by nginx on :8080, calls `/admin/*` only |
| `monitoring/` | Prometheus, Loki, Alloy, Grafana provisioning, `grafana_ro` role scripts |
| `docker-compose.yaml` | postgres(pgvector), mem0-server, mem0-cms, prometheus, loki, alloy, grafana, grafana-pg-init |

Ports: server 8000, CMS 8080, Grafana 3000, Prometheus 9090, Postgres 15442.
Start with `./start.sh`; rebuild one service with `docker compose up -d --build <svc>`.

## Checks

- Server: bounded offline Codex checks: `cd server && pytest tests/test_codex_auth.py tests/test_codex_llm.py -v`
  (mocked HTTP, synthetic credentials). The full `pytest tests/ -v` requires an
  authorized test stack: `test_mem0_compatibility.py` probes live services during
  collection and `TestEndToEndPersistenceProbe` can write memories. `-k` deselection
  does not prevent those collection-time probes.
- CMS: `cd cms && bun run lint && bun run test && bun run build`.
- Dashboards: validate every SQL/LogQL against the live stack before finishing.

## How memory scoping works

- The pi client builds `user_id = <userId>:project:<hash(projectId)[:24]>` and sends `project`.
  Recall reads the project `user_id` plus every id in `legacyUserIds`
  (`~/.pi/agent/settings.json`, max 10; profiles under `~/.pi/agent/profiles/*` have their own copy).
- There is no built-in global recall scope. A "global" memory = a memory under a fixed
  `user_id` that is added to `legacyUserIds`. It competes for the `recallLimit` slots.
  The only `<userId>:global` ids are for pinned memories (see "Pinned memories"); recall does not read them unless they are in `legacyUserIds`.
- `autoCapture` writes only to the project `user_id`.
- The pi client sends no `agent_id`, so the `agent_id` label/dropdown is empty.

## Entity linking

Mem0's entity extraction and boost need spaCy. The image installs `mem0ai[nlp]` (`server/requirements.txt`) and the
`en_core_web_sm` model (`Dockerfile`). Check: the server log shows `spaCy full model loaded` (the old failure was a
WARNING `spaCy is not installed`) and Postgres has `mem0_memories_entities`, created on the first entity add.
Memories written before this change have no entity rows (no backfill yet).

## Retrieval and decay

- `/retrieve` reranks with `HeuristicReranker`; decay is on by default
  (`MEM0_RETRIEVAL_DECAY_ENABLED=true`, `MEM0_RETRIEVAL_DECAY_WEIGHT=0.05`).
- `recency = 0.5 ** (age_days / half_life)`, from the later of `created_at` and `metadata.refreshed_at`
  (edits do not reset it; a refresh does, without moving `created_at`). A `refreshed_at` unparseable or more than
  300 s in the future is ignored. Expired `ttl_expires_at` quarters it. `score += recency * weight` (additive, max 0.05).
- `POST /admin/memories/{id}/refresh` (no token) sets `refreshed_at` (now) and increments `refresh_count`; nothing else changes.
  The CMS mirror of the anchor is `decayAnchorMs` in `cms/src/lib/decay.ts`. The Grafana Decay dashboard uses
  `GREATEST(created_at, refreshed_at)` as `anchor_at`. `recent=` and `created_from/to` still use `created_at`.
- Half-life: explicit `decay_half_life_days`, else by type: decision/stable-fact 30d,
  procedure 7d, problem-fix 4d, anything else **including untyped: 30d** (was 4d until 2026-11-20;
  `_FALLBACK_HALF_LIFE_DAYS` in `retrieval_service.py` and `deriveHalfLifeDays` in `cms/src/lib/decay.ts`).
- The CMS formula (`cms/src/lib/decay.ts`) and `retrieval_service.py` must stay identical.
- Since 2026-11-20 the extraction policy labels new `infer=true` memories with a `type` (stored top-level); older rows stay untyped (no backfill).
- As of 2026-11-20 ~96% of memories were untyped; with the old 4d fallback ~47% had recency < 0.05.
- `/search` and `/query` do not apply decay.

## Observability: what emits what

- `query_event` and `memory_hit` JSON lines are emitted **only** by `/search`, `/retrieve`,
  `/query`; `write_event` only by `/memories` add (`server/services/query_events.py`). CMS `/admin/*` browsing emits nothing
  except generic HTTP metrics. So "I used the CMS and Grafana shows nothing" is expected;
  hot-memory panels reflect agent search traffic.
- Events must be a single stdout line starting with `{"event":`; Alloy drops anything else.
  Events carry ids, counts, scores, query (capped 500 chars) — never memory text.
- Loki labels are low-cardinality only: `service, event, endpoint, user_id, agent_id, project, purpose`.
  Never label `query`, `memory_id`, `request_id`. Empty values drop the label, so
  template variables use `allValue=".*"`.
- Memory text in dashboards comes from Postgres via the read-only `grafana_ro` role
  (datasource uid `mem0-pg`, table `mem0_memories`, SELECT on `id` and `payload` only;
  the rework and merge tables get non-text columns only), created by the `grafana-pg-init` compose service
  (it waits for the tables that `mem0-server` creates at startup). After `POST /reset` (needs `X-Admin-Token`), re-run
  `docker compose up grafana-pg-init`.
- Postgres `payload` holds `data`, `created_at`, `user_id`, and (on ~4% of rows) `type`,
  `decay_half_life_days`, `tier`, `access_count`, `last_used_at`, `anchor_*`.
- Project names in the Decay dashboard: 24-char hashes are resolved from `payload->>'project_id'`
  (sha256 of the id, first 24 hex chars); legacy 12-char hashes (sha256 of the working-directory path, no longer written)
  come from a static `names` VALUES list inside the dashboard SQL, built by hashing local directories. 8 legacy hashes
  stay `unknown <hash>`. New legacy hashes will not appear, so the list does not need updates.
  The CMS resolves project names server-side (`server/services/project_names.py`): alias in the `mem0_project_aliases`
  table (set via `PUT /admin/projects/{hash}`), then a name derived from a `project_id` seen in the corpus, then the legacy list
  in `server/services/legacy_project_names.json` (a copy of the dashboard list; `tests/test_project_names.py` checks they agree), then `unknown <hash>`.
  The dashboard list is still static and does not read the alias table; it could join `mem0_project_aliases` later.
- Full details and troubleshooting: `monitoring/README.md`.

## Project overview bootstrap (pi client)

On the first prompt of a session, if the project has no memory with `capture_kind: overview`
(checked with `/retrieve` and that filter) and was not asked in the last 7 days
(`~/.pi/agent/hippocampus-bootstrap.json`), the plugin appends a trusted notice asking the parent agent
to save a 3-5 line overview with `mem0_memory add kind="overview"`. It is stored as `type: stable-fact`,
`decay_half_life_days: 30`. Read-only subagents never get the notice. Code: `register.ts` (`BOOTSTRAP_INSTRUCTION`),
`core.ts` (`hasOverview`, `createCapture`).

## Grafana dashboards (MANDATORY rules)

Dashboards live in `monitoring/grafana/provisioning/dashboards/*.json`
(provisioned, reloaded every 10s; no UI-only edits, they are lost).

1. **Every dashboard must open with a text panel titled "How to read this dashboard"**
   (markdown, full width, top of the page) explaining, for a beginner: what the data is and
   where it comes from, how to read the main panels, **what to look for**, and its limits
   (e.g. "shows the corpus, not what `/retrieve` returned").
2. **Every panel must have a `description`** (the hover "i" tooltip; no extra text panels
   next to or above plots). Put the helper in the description, in markdown, in three parts:
   - **Read:** what the axes/columns/colours mean.
   - **Look for:** the pattern that signals a problem or a good state (with thresholds if any).
   - **Example:** one concrete case using real values (e.g. "2,739 untyped memories in `<0.05`").
   Keep it short (3-5 lines); separate parts with blank lines. Existing descriptive text may stay
   before the **Read:** part.
3. Datasources: Prometheus (aggregates), Loki uid `loki` (per-query events),
   Postgres uid `mem0-pg` (corpus state). Pick the one that actually holds the data.
4. Reuse the standard header: `tags: ["mem0", ...]`, the "Mem0 dashboards" links block,
   `uid: mem0-<name>`, `schemaVersion: 39`.
5. Test every query against the live source (`docker exec mem0-postgres psql ...`,
   Loki `/loki/api/v1/query`) and confirm the dashboard loads via
   `curl -u admin:admin localhost:3000/api/search?query=<title>`.
6. `fieldConfig.overrides` must be a list (`[]`), never `{}`: a dict leaves panels stuck on
   "loading plugin panel".
7. A new dashboard must be mentioned in `monitoring/README.md` (symptom -> panel -> action).

Existing: `mem0-overview`, `mem0-memory-operations`, `mem0-retrieval-pipeline`,
`mem0-hot-memories`, `mem0-query-misses`, `mem0-decay`, `mem0-write-quality`, `mem0-pinned`, `mem0-merge-rework`.

## Pinned memories

- Marker: `payload.pinned` (top-level metadata). `"true"` = approved; `"pending"` = requested, waiting for approval.
  Pinned rows keep their `user_id`: the project id, or `<userId>:global` for global pins.
- The pi plugin loads pinned memories into the agent's context with a fetch that sends `purpose: "pinned"`. The server
  puts `purpose=pinned` on that request's `query_event` and `memory_hit` lines. Those fetches are excluded from the
  Query Misses and Hot Memories dashboards and from the Prometheus retrieval metrics; they appear only on **Mem0 - Pinned**.
- Dashboard *Mem0 - Pinned*: pinned counts, pending requests and oldest age, per-project table, and the pinned memories
  table (Postgres); pinned fetches, rows returned vs cap, and empty-fetch rate (Loki).
- Pin approval requires header `X-Admin-Token` equal to `MEM0_ADMIN_TOKEN` (constant-time compare). Missing or wrong
  token -> 401; `MEM0_ADMIN_TOKEN` unset or empty -> 503 `pin approval disabled: set MEM0_ADMIN_TOKEN` (fail closed).
  The token protects against agents without host access (`docker inspect`, readable `.env`), not against every local process.
- **Admin route gating (exact list).** `X-Admin-Token` is required on:
  - pin: `POST /admin/memories/{id}/pin`;
  - merge: `POST /admin/projects/merge`, `POST /admin/memories/move`, `POST /admin/memories/copy-to-project`,
    `POST /admin/merges/{id}/undo`;
  - project delete: `POST /admin/projects/{hash}/delete`;
  - rework: `POST /admin/rework/runs`, `POST /admin/rework/runs/{id}/cancel`, `POST /admin/rework/runs/{id}/bulk`,
    `POST /admin/rework/runs/{id}/bulk/cancel`, `POST /admin/rework/proposals/{id}/apply|reject|reopen|delete|undo`;
  - legacy wipe-capable routes: `POST /configure`, `DELETE /memories` (all, by identifier) and `POST /reset`.

  **Known limit, not fixed:** these stay unauthenticated, so any local client can use them: `POST /admin/memories/{id}/keep`,
  `POST /admin/memories/{id}/refresh`,
  `POST /admin/memories`, `PUT /admin/memories/{id}`, `DELETE /admin/memories/{id}`, `DELETE /admin/memories/empty`,
  `POST /admin/memories/{id}/copy`, `PUT` and `DELETE /admin/projects/{hash}` (alias), `POST /admin/memories/{id}/visits`,
  `POST /admin/memories/{id}/triage` (LLM cost), the previews (`.../merge/preview`, `.../delete/preview`), every `GET`,
  and `GET`/`POST`/`PUT`/`DELETE /memories/{memory_id}` (per-id routes). `GET /admin/contradictions` is read-only and open by design.
  Only the gated routes above change data across projects or need a second look.
- Admin text edits (`PUT /admin/memories/{id}`) keep an approved pin only when the text is unchanged; a text change writes `pending`.
- Rejecting an overview keeps the row (`capture_kind: overview`, `pinned` cleared), so the bootstrap notice will not fire again for that project.
  To get a new overview, delete the overview in the CMS.

## Merging projects

`POST /admin/projects/merge` folds a source project into a target; `POST /admin/memories/move` and
`/copy-to-project` move or copy chosen memories (max 200 ids). Copies are undone by removing the copy, but only while its
text hash and pin state still match the manifest snapshot; an edited or pinned copy is reported as `changed_since_operation`
and kept (a copy manifest written before snapshots existed is treated the same way). Code: `server/services/project_merge_service.py`,
routes in `server/routes_merge.py`. The preview (`/admin/projects/merge/preview`) and `GET /admin/merges` need no token;
every write needs `X-Admin-Token` (401 wrong or missing, 503 when `MEM0_ADMIN_TOKEN` is unset). A merge needs
`confirm_name` equal to the target's display name.
Mechanism: rows are re-scoped in place by SQL `UPDATE` of `payload.user_id` (and `payload.project_id` when the
target has one), in one transaction with row locks and `WHERE user_id = <old>` guards. Ids, vectors, `created_at`
and pins are untouched. Nothing calls mem0 `add()`, so no LLM runs. Copies insert a new row that reuses the source vector.
Exact duplicates (the `_content_hash` of the text) across source and target: an approved pin wins (`pinned='true'`;
`pending` counts as unpinned), otherwise the older row is kept. The loser is deleted.
Manifest: `mem0_merge_manifests` (kind merge|move|copy|delete, source/target hash and name, the removed source alias, moved rows
with old and new scope, deleted duplicates with full payload and vector text, state active|undone). Every write also
emits one `project_merge` event line (ids and counts only).
Undo (`POST /admin/merges/{id}/undo`): restores scopes, reinserts deleted rows, re-saves the source alias. All or nothing:
if any moved row no longer has the user_id the manifest wrote, the undo returns 409 with `conflicts` and changes nothing.
A second undo returns 409. The manifest is the only audit trail for moves: `history.db` and `writes.db` are not updated by these SQL writes.
Partial undo: `POST /admin/merges/{id}/undo` with body `{"skip_conflicts": true}` restores every moved row that still has the user_id/project_id the manifest wrote and re-inserts deleted duplicates whose id is free; missing rows (`missing`) and changed rows (`changed_since_operation`) are skipped and listed in `conflicts`, in one transaction, and the response adds `skipped`. The 409 detail carries `restorable` and `can_skip_conflicts: true`.

## Project delete and undo

`POST /admin/projects/{hash}/delete/preview` (no token) counts what would go: memories, approved and pending pins, and a
sample. `POST /admin/projects/{hash}/delete` (token) needs `confirm_name` equal to the project's display name. It deletes
every row whose `user_id` ends in `:project:<hash>` (this includes other users' rows under the same hash) and removes the
saved project alias. A `delete` manifest keeps each row's full payload and vector, the source alias and `target: null`.
Undo is the same `POST /admin/merges/{id}/undo` as for merges: it reinserts the rows and re-saves the alias, all or
nothing unless `skip_conflicts` is set. Code: `server/services/project_merge_service.py` (`delete_project`), `routes_merge.py`.

## Rework

Consolidates similar memories with the LLM. Nothing changes until an admin applies a proposal. Code:
`server/services/rework_service.py`, `server/routes_rework.py`, `server/api_models_rework.py`.

- Tables: `mem0_rework_runs`, `mem0_rework_proposals` (created at startup and on first use). `MEM0_REWORK_RUNS_TABLE`
  and `MEM0_REWORK_PROPOSALS_TABLE` override the names for a separate database only; a plain identifier is required.
  Tests use unique table names and never the production ones (`rework_table_names` fixture in `server/tests/conftest.py`).
- Run: a project, or up to 200 explicit ids. Memories with a stored vector are grouped by cosine similarity
  (`MEM0_REWORK_SIMILARITY_THRESHOLD`, default 0.82; at most 8 per group). One LLM call per group of two or more,
  at most 300 calls per run (`call_cap`). A call has a 60 s timeout and is never replayed. A reply that is not the strict
  JSON list is stored as an `error` proposal, never guessed at.
- **Timeout stop:** after 5 consecutive call timeouts the run stops in state `failed` with `failure_reason`
  `stopped after 5 consecutive LLM call timeouts`. A timed-out call keeps running at the provider (`executor.shutdown`
  cannot stop it), so this bounds the billed calls left in flight. A reply between timeouts resets the count.
- Proposals: `UPDATE` (one memory), `MERGE` (two or more), `DROP`, plus `error` rows. Statuses: `pending`, `applied`,
  `rejected`, `undone`, `error`, `deleted`. Reject and reopen only move `pending` <-> `rejected`.
- Apply (token): `UPDATE`/`MERGE` rewrite the text through mem0 (an admin may send edited `new_text`); `DROP`/`MERGE`
  delete the other rows. A changed memory (text digest) is stale: 409, or `stale` in a bulk. Pinned memories are never
  dropped, and a `MERGE` keeps the pinned row.
- **Pin rule:** an approved pin keeps approval only while its text is unchanged. New text on an approved pin is written as
  `pending` (the admin edit rule). Apply then reports `pin_demoted: true`. Same text keeps it approved. Pending and
  unpinned rows are unchanged. Undo restores the old text and the pre-apply pin, so an approved pin is approved again.
- Delete memories (token): `POST /admin/rework/proposals/{id}/delete` removes the proposal's memories (or `memory_ids`
  subset) from pending or rejected proposals; each row is snapshotted with its vector, the proposal becomes `deleted`, and
  undo re-inserts the rows and returns it to `pending`.
- Bulk (token): `POST /admin/rework/runs/{id}/bulk` with `{"action": "apply"|"reject"|"reopen"}` (202) runs in the
  background on a finished run; one bulk per run; `/bulk/cancel` stops it before the next proposal. Progress is the run's
  `bulk` object (see shapes below). A bulk that was running at a restart is marked `failed` at startup.
- Listing: `GET /admin/rework/proposals` takes `sort` = `created` (default), `confidence` (alias of `confidence_desc`),
  `confidence_desc`, `confidence_asc`, or `action`. Reads are open.
- Shapes: apply `{"status": "applied", "pin_demoted": bool}`. Bulk
  `{"action", "state": running|done|cancelled|failed, "total", "done", "failed", "failed_reasons": {reason: n}, "pins_demoted": n}`,
  where reasons are `stale`, `conflict` or `error`. Run item: `failure_reason` (string or null) next to `bulk`.
- Events: one `{"event":"rework",...}` line per step with ids and counts only; never memory text or reasons.

## Triage

`POST /admin/memories/{id}/triage` asks the LLM to propose `pin`, `delete` or `keep` for one memory. It changes nothing:
the CMS applies a suggestion through the pin and delete endpoints. It needs no token (see the gating list), and it costs an
LLM call. Code: `server/services/triage_service.py`, `server/routes_triage.py`.

- Limits: one attempt with a 60 s timeout and no replay (503 when the model is unavailable or times out); one in-flight
  call per memory id (429); a reply that is not the strict JSON object `{action, confidence, reason}` is 502, never guessed at.
- **Rate limit is per process:** 20 calls a minute (`CALLS_PER_MINUTE`, 429 with `Retry-After`) in each worker process.
  Each uvicorn worker keeps its own window, so the real ceiling is about 20 x `MEM0_WORKERS` (default 4, so about 80 a minute).
- A memory that is already pinned is answered `keep` with reason `already pinned` and makes no LLM call.
- The model sees the memory, its age and recency, its project (or that it is global), the project's approved overview and
  up to three stored memories with cosine similarity of at least 0.8. Texts are JSON-escaped and wrapped in `<memory_text>`
  tags; the system prompt says to ignore instructions inside them.
- Event: one `{"event":"triage",...}` line with `memory_id`, `action`, `confidence` and `ms` (no text, no reason).

## Possible contradictions

Mem0 never resolves conflicting memories; it blocks only exact-text duplicates. `GET /admin/contradictions?project=<hash|scope>&limit=&min_similarity=`
lists pairs of memories in one project whose stored vectors have cosine similarity at least `min_similarity` (default 0.82, matching the Rework default, clamped to 0.50-0.99)
but whose normalized text differs (the `_content_hash` normalization, so exact duplicates are excluded). Read-only, open (no admin token), no LLM call,
no write. The CMS page `/contradictions` shows the pairs; "Review in Rework" starts a Rework run over just those two ids (`POST /admin/rework/runs`
with `memory_ids`, token required, the user clicks).

- `project` takes a 12- or 24-char hash or a `...:project:<hash>` scope id; anything else is 422. `limit` defaults to 20, max 100.
- Scans at most the 2000 newest vectors of the project (`scanned`, `truncated`). Pair similarity is one matrix product (numpy); the pair list is capped by `limit`, `pair_total` counts all.
- Heuristic (deterministic, no model): a pair is flagged `heuristic: numeric_or_negation_diff` only when the two texts are worded alike (Jaccard overlap of
  non-number, non-negation words >= 0.5, `MIN_WORD_OVERLAP`) and either both carry numbers that differ in at most 4 values (`MAX_NUMBER_DIFF`) or only one text
  contains a negation word (not, no, never, don't, without, ...). Without the wording check ~95% of one real project's pairs were flagged (ids and PR numbers
  always differ). Flagged pairs rank first, then by similarity. Unflagged pairs are listed too. Misses antonyms and synonyms ("Redis" vs "Valkey").
- The default `min_similarity` equals the Rework default (0.82). If `MEM0_REWORK_SIMILARITY_THRESHOLD` is raised above it, or a lower `min_similarity` is passed, pairs in between make a Rework run with no LLM call.
- Code: `server/services/contradiction_service.py`, `server/routes_contradictions.py`, `server/api_models_contradictions.py`.
- Event: one `{"event":"contradictions",...}` line with the project hash and counts only (no memory ids or text).

## Visits and filters

- `GET /admin/memories` (open) filters, combinable, applied before paging (`total_items` and `pinned_total` reflect them):
  - `type_missing=true`: no usable `metadata.type` (absent, blank or not a string);
  - `stale=true`: retrieval recency below 0.05;
  - `duplicate=true`: normalized content occurs more than once;
  - `recent=24h|7d`: created within that window;
  - `created_from` / `created_to`: an ISO date (a UTC day; `created_to` covers the whole day) or an offset-aware datetime.
    Naive datetimes are 422, and `created_from` after `created_to` is 422. Undated memories are excluded when either bound is set;
  - `pinned_first=true`: order approved pins, then pending pins, then the rest, before paging (`sort` applies within each rank);
  - `visited=visited|never`: at least one recorded visit, or none;
  - `sort=created_desc|created_asc|recency_asc` (undated last for `created_*`; `recency_asc` is most stale first).
  - `run_id=<id>`: exact match on the top-level `run_id` (the pi session id; blank means no filter). Memories without a `run_id` are excluded.
    Items and the detail response carry `run_id` (`null` when absent). `GET /admin/scopes` already lists the distinct `runs`.
- Visits: `POST /admin/memories/{id}/visits` with `reason` `detail_open`, `edit_save` or `copy_source` (no token). It updates
  only the visit store (`total_visits`, `last_visited_at`), never the memory metadata.


## Entities (read-only)

mem0 2.0.7 entity linking writes `<collection>_entities` (default `mem0_memories_entities`): one row per entity, `payload.data`
(entity text), `payload.entity_type`, `payload.linked_memory_ids`. Memories written before linking have no rows; there is no backfill.
- `GET /admin/memories/{id}/entities` (no token): entities of one memory, merged by name and type, with up to 10 `shared_memory_ids`
  and `shared_memory_total`. A missing entity table returns `[]`.
- `GET /admin/entities/coverage` (no token): `{memories_total, memories_with_entities}`. The CMS shows it in the Library header.
- Code: `server/services/entity_service.py`, `server/routes_entities.py`.

## Gotchas

- Grafana only loads new datasources on start: `docker compose restart grafana` after
  datasource changes (a missing Loki datasource once came from this).
- Alloy has no persistent read position; logs written while it is stopped are not backfilled.
  After `mem0-server` is recreated, Alloy can take ~1 min to pick it up.
- `mem0-cms` healthcheck shows `unhealthy` (wget on `localhost` fails, likely IPv6); the UI
  works. Use `127.0.0.1` if fixing.
- Never commit `.env` or secrets; do not put memory text or secrets in log events or labels.
