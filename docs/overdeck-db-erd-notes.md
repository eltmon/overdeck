# Overdeck DB ERD — Schema Review Notes

Companion to `docs/overdeck-db-erd.excalidraw`. Source of truth:
`drizzle/overdeck/0000_overdeck_init.sql` (cross-checked against
`src/lib/overdeck/*.ts` Drizzle definitions). Generated alongside
`docs/overdeck-db-erd.mmd` (Mermaid `erDiagram`, the reviewable intermediate).

## Schema changes

Every new `overdeck.db` column or index must land in both
`drizzle/overdeck/0000_overdeck_init.sql`, for fresh databases, and the
`ensureRuntimeIndexesSync` top-ups in `src/lib/overdeck/infra.ts`, for existing
databases. The init migration never runs again after the `agents` table exists,
so changing only the migration leaves existing installations behind. Runtime
top-ups silence duplicate DDL, log missing-table and other unexpected failures,
and continue so later top-ups and startup can still complete.

Derived tables whose creation must be atomic with a backfill are the exception.
`cost_issue_rollup` and its `_v1` index and triggers
(`src/lib/overdeck/cost-issue-rollup.ts`, PAN-4724) are created by their module
from `ensureRuntimeIndexesSync`, in one transaction with the backfill, and not
by the init SQL, so they stay outside `OVERDECK_TABLE_COUNT`. Changing the grain
or the aggregated columns means new `_v2` object names whose install drops the
`_v1` objects and rebuilds the table. `cost_session_rollup` and its three `_v1`
triggers (`src/lib/overdeck/cost-session-rollup.ts`, PAN-6436) follow the same
rules: one row per non-null `cost_events.session_id` (calls, cost, tokens),
installed atomically with its backfill from `ensureRuntimeIndexesSync`, outside
`OVERDECK_TABLE_COUNT`, versioned `_v1`/`_v2`. Like `cost_issue_rollup`
(`cost_issue_rollup_ad_v1`) it has an `AFTER DELETE` trigger
(`cost_session_rollup_ad_v1`) next to its insert and update triggers. `getConversationLedgerCosts` reads it instead of scanning
`cost_events`. `cost_agent_rollup` and its three `_v1` triggers
(`src/lib/overdeck/cost-agent-rollup.ts`, PAN-6484) follow the same rules: one
row per non-null `cost_events.agent_id` with `calls`, `billable_cost` and
`billable_err` (subscription-covered rows add a call and no cost); the true
lifetime total is always `billable_cost + billable_err`, a Neumaier
(Kahan-Babuska) compensated running sum, because a naive `+`/`-` trigger
update drifts from SQLite's own compensated `SUM()` by up to an ULP per step.
Installed from `ensureRuntimeIndexesSync` by folding the history row by row
(not a grouped `SUM()`, which would discard the residual a continuing
compensated sum needs) outside the write lock up to an `id` watermark, and
then, in one short `BEGIN IMMEDIATE`, continuing the fold over newer rows,
writing the result and creating the triggers; outside `OVERDECK_TABLE_COUNT`,
versioned `_v1`/`_v2`, with a delete trigger. That install is exact only while
no code updates `agent_id`, `source_file` or `cost` of an existing
`cost_events` row, or deletes one during the install; a change to that needs a
`_v2` install. The code that does delete rows,
`costs/double-count-correction.ts` (PAN-7841), is covered by the delete
triggers.
`getAgentCostStats` reads lifetime totals from it and scans `cost_events` only
for the 30-minute burn window over `idx_cost_agent_id`.

`cost_issue_day_rollup` and its three `_v1` triggers
(`src/lib/overdeck/cost-issue-day-rollup.ts`, PAN-7371) hold one row per UTC
day (`ts / 86400000`), upper-case issue id and account key (`''` for NULL) with
`cost`, `unpriced`, `first_ts` and `last_ts`, only for issue ids with a digit.
The same watermark install and the same `_v1`/`_v2` rule apply, outside
`OVERDECK_TABLE_COUNT`. Update and delete group the affected day again. Unlike
the other rollups it is not installed from `ensureRuntimeIndexesSync`, which
runs on every writable open, also in hooks and on the main thread, because the
fill reads the whole cost history: the dashboard fills it on demand on the
`long` lane of its database worker before the first delivery metrics read.
`listDeliveryCostRowsJob` reads the first day of a window from `cost_events`
and the later days from the rollup, and all of it from `cost_events` until the
rollup exists.

The five PAN-6436 hot-query indexes (`conversations_tmux_session_idx`,
`idx_workspace_issue_active`, `events_timestamp_idx`, `events_type_seq_idx`,
`event_idempotency_created_at_idx`) live in both `0000_overdeck_init.sql` and
`OVERDECK_PERFORMANCE_INDEX_DDL` (`src/lib/overdeck/performance-indexes.ts`),
which `ensureRuntimeIndexesSync` applies to existing databases. Fresh databases
are created with `auto_vacuum = INCREMENTAL`, set before the first table and
before WAL. Existing databases stay `NONE`: nothing runs a boot-time `VACUUM`,
so this does not reclaim space in them.

`overdeck.db` uses this init-plus-top-up model and does not use
`PRAGMA user_version`. The legacy `panopticon.db` migration ladder in
`src/lib/database/schema.ts` has different semantics: duplicate DDL is
idempotent, but any unexpected migration error is logged and rethrown before
`user_version` can advance past the failed step.

## Rendered counts

| Thing | Count |
|---|---|
| Tables (boxes) | **30** |
| Columns | **338** |
| Indexes shown | **36** (5 unique, 3 partial) |
| Declared `FOREIGN KEY`/`REFERENCES` | **19** (17 drawn solid + 2 self-refs documented) |
| Logical `*_id` references (dashed) | **8** |
| Relationship arrows drawn | **25** |

Every `CREATE TABLE`, every column, every `REFERENCES`, and every
`CREATE INDEX` in the migration is represented in the diagram (verified by a
mechanical cross-check pass: 30/30 table titles, 0 column-count mismatches,
19/19 FK clauses, 36/36 indexes).

Notation inside each box: `PK`/`FK` marker, `name`, `TYPE`, then `NN`
(NOT NULL), `UQ` (inline unique), `AUTO` (autoincrement). Indexes listed under
a `────` rule as `UQ name (cols)` / `IX name (cols)` (`*` = partial / `WHERE`).

---

## Type inconsistencies found (the point of this review)

### 1. Timestamp storage is split into two camps — INTEGER (epoch) vs TEXT (ISO)

This is the headline issue. 60 timestamp-like columns, split **43 INTEGER**
vs **17 TEXT** with no consistent rule:

- **INTEGER (epoch seconds/ms)** — `agents.*` (started_at, stopped_at,
  paused_at, troubled_at, …, updated_at), `issues.updated_at`,
  `cost_events.ts`, `events.timestamp`, `health_events.timestamp`,
  `status_history.timestamp`, `conversation_files.created_at`,
  `merge_queue.queued_at/started_at`, `merge_sets.created_at/updated_at`,
  `pending_auto_merges.*`, `review_runs.*`, `review_run_agents.deadline_at`,
  `transcript_checkpoints.*`,
  `uat_generations.*`, `app_settings.updated_at`, `issue_policy.updated_at`,
  `favorites.created_at`, `transcripts.first_ts/last_ts/scanned_at`.
- **TEXT (ISO-8601 strings)** — **all** of `review_status.*_at`,
  `discovered_sessions.first_ts/last_ts/scanned_at/enriched_at`,
  `session_embeddings.created_at`, **all** of `flywheel_substrate_bugs.*_at`,
  and `conversations.ended_at` / `conversations.last_attached_at`.

Consequence: any cross-table time reasoning (e.g. "agent last activity vs
review status updated_at", or joining `transcripts` to `discovered_sessions`
on overlapping time windows) requires per-column parsing logic. A single
stored representation (one INTEGER epoch convention) would remove the whole
class of bugs.

### 2. `conversations` contradicts ITSELF within one table

- `created_at` `INTEGER NOT NULL`
- `archived_at` `INTEGER`
- `ended_at` `TEXT`  ←
- `last_attached_at` `TEXT`  ←

Two integer timestamps and two text timestamps in the same row. Highest-risk
table because the mismatch is intra-table, not inter-table.

### 3. `review_runs` (INTEGER) vs `review_status` (TEXT) — parallel fields, opposite types

These two tables describe the same review lifecycle and mirror three field
names exactly, yet store them with opposite types:

| Field | `review_runs` | `review_status` |
|---|---|---|
| `review_spawned_at` | INTEGER | TEXT |
| `conflict_resolution_dispatched_at` | INTEGER | TEXT |
| `recovery_started_at` | INTEGER | TEXT |
| `updated_at` | INTEGER NOT NULL | TEXT NOT NULL |

`review_status` is the only table where `updated_at` is TEXT. Likely a legacy
copy that was never aligned when `review_runs` was introduced.

### 4. `transcripts` (INTEGER) vs `discovered_sessions` (TEXT) — same column names, opposite types

Both index transcript files; four column names are identical with opposite
storage:

| Column | `transcripts` | `discovered_sessions` |
|---|---|---|
| `first_ts` | INTEGER | TEXT |
| `last_ts` | INTEGER | TEXT |
| `file_mtime` | INTEGER | TEXT |
| `scanned_at` | INTEGER | TEXT |

Anything that unions/compares these two tables (they overlap heavily in
purpose) will hit a type wall.

### 5. `*_ts` is INTEGER in two tables but TEXT in two others

- `cost_events.ts` INTEGER, `events.timestamp` INTEGER, …
- but `git_operations.ts` TEXT, `discovered_sessions.first_ts/last_ts` TEXT.

Same `ts` suffix, mixed types.

### 6. Boolean defaults expressed as `TRUE`/`FALSE` on INTEGER columns

- `merge_set_repos.required` `INTEGER DEFAULT true`
- `review_runs.stuck` `INTEGER DEFAULT false`

SQLite stores these as 1/0, so it works, but the literal is surprising next to
the many sibling columns that use `DEFAULT 0` / `DEFAULT 1`
(e.g. `agents.paused`, `review_status.stuck`, `review_status.ready_for_merge`).
Pick one convention.

---

## ID / PK type notes (mostly consistent — recorded for completeness)

Two key styles, both valid, and the FK types **do** match their targets:

- **Natural TEXT primary keys**: `agents.id`, `conversations.id`, `issues.id`,
  `issue_policy.issue_id`, `merge_sets.issue_id`, `review_runs.run_id`,
  `review_status.issue_id`, `transcripts.backing_file_path`,
  `transcript_checkpoints.session_id`, `uat_generations.name`,
  `flywheel_substrate_bugs.issue_id`, `app_settings.key`.
- **Surrogate INTEGER AUTOINCREMENT**: `conversation_files`,
  `cost_events`, `events`, `health_events`, `merge_queue`, `merge_set_repos`,
  `pending_auto_merges`, `review_run_agents`, `status_history`,
  `uat_generation_resolutions`, `discovered_sessions`, `git_operations`.
- **Composite primary keys**: `favorites (type, item_id)`,
  `discovered_session_tags (session_id, tag)`,
  `discovered_session_tools (session_id, tool)`,
  `discovered_session_files (session_id, file_path)`,
  `session_embeddings (session_id, model)`,
  `uat_generation_members (uat_name, issue_id)`.

FK/target type matches were verified consistent — e.g.
`discovered_session_*.session_id` is INTEGER and matches
`discovered_sessions.id` INTEGER; `conversation_files.conversation_id` TEXT
matches `conversations.id` TEXT; `merge_set_repos.issue_id` TEXT matches
`merge_sets.issue_id` TEXT. No mismatched id-pair found.

---

## Index notes

- **5 unique indexes**: `conversations_name_unique (name)`,
  `cost_request_id_idx (request_id) WHERE request_id IS NOT NULL`,
  `merge_queue_issue_id_unique (issue_id)`,
  `pending_auto_merges_active_issue_idx (issue_id) WHERE status IN ('pending','merging')`,
  `status_history_unique_idx (issue_id, type, status, timestamp)`.
- **Inline unique constraint**: `discovered_sessions.jsonl_path TEXT NOT NULL UNIQUE`.
- **3 partial indexes** (two of them are the unique ones above, plus
  `idx_discovered_session_id WHERE session_id IS NOT NULL`).
- **`transcripts` has no secondary indexes at all** (only its
  `backing_file_path` PK). If it's ever queried by `session_id`, `pan_issue_id`,
  or `pan_agent_id`, it will table-scan — worth confirming that's intended.
- **`review_status` has only one index** (`updated_at`) despite being the
  widest table (37 columns) and the lookup target by `issue_id` (its PK, so
  covered). Fine, but noted.

---

## Relationships documented but not drawn (to keep the diagram readable)

- **Self-references on `conversations`** (declared FKs, not drawn as loops):
  `handoff_target_conv_id → conversations.id`,
  `cleared_to_conv_id → conversations.id`.
- **Logical `*_id → agents.id` references not drawn** (would cross half the
  canvas; listed here for completeness): `health_events.agent_id`,
  `cost_events.agent_id`, `review_run_agents.agent_id`,
  `agents.review_synthesis_agent_id` (self), `agents.review_run_id → review_runs.run_id`
  (this one **is** drawn, dashed).
- **JSON-in-TEXT columns** (consistent pattern, not a bug, recorded so it
  isn't mistaken for one): `events.payload`, `health_events.metadata`,
  `issues.blockers`, `review_status.inspect_notes/verification_notes/…`,
  `discovered_sessions.tools_used/files_touched/tags/models_used`,
  `uat_generation_resolutions.issue_ids/files`,
  `agents.role_run_head` / `agents.fork_request`-style fields. These are JSON
  payloads serialized into TEXT by design.

---

## Methodology

1. Parsed `drizzle/overdeck/0000_overdeck_init.sql` (CREATE TABLE bodies,
   column-level + table-level constraints, inline `REFERENCES`, all indexes).
2. Emitted `docs/overdeck-db-erd.mmd` (Mermaid `erDiagram`) as the accurate,
   reviewable intermediate.
3. Emitted `docs/overdeck-db-erd.excalidraw` in the same idiom as the existing
   `docs/overdeck-db-erd.excalidraw` (rounded domain-colored rectangle +
   title text + monospaced columns text per table), extended to render the
   TYPE / PK / FK / NN / index markers required for this review.
4. Cross-check pass: every `CREATE TABLE`, column, `REFERENCES`, and
   `CREATE INDEX` confirmed present (0 mismatches).
5. Loaded into the local canvas at `http://localhost:3000` via
   `POST /api/elements/sync` and verified the render (0 overlaps,
   0 text-truncation risks, 0 vertical overflow).

Regenerate with: `python3 scripts/gen-overdeck-erd.py`
(re-writes `docs/overdeck-db-erd.{excalidraw,mmd}`).
