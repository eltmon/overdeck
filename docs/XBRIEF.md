# xBRIEF Plan Format & Lifecycle

Overdeck uses [xBRIEF](https://github.com/deftai/xBRIEF) for machine-readable work plans. Canonical specs, continues, and drafts live under `.pan/` in the project repo (or the configured plan-home repo for polyrepo projects), committed on the feature branch; workspaces keep only runtime state under `.overdeck/`.

## Task state and concurrency

The xBRIEF checklist is the task source of truth. Completion state lives in `.pan/continues/<ISSUE>.xbrief.json` (uppercase issue id, for example `PAN-123.xbrief.json`), plus the `Item: <item-id>` trailer on the commit that finished it — nothing is duplicated into a separate pipeline record.

Agents use the smallest loop: `pan task next`, `pan task claim <item-id>`, implement and push the change, then `pan task done <item-id>`. `pan task done` verifies that a commit of the issue branch's own history — not one already on the target branch (`origin/<target branch>`), even when it carries the same id — carries the `Item:` trailer, and that the branch is pushed, before recording completion in the continue file. When a searched root's `origin/<target branch>` ref is missing, `pan task done` refuses outright and names the missing ref; run `pan sync-main <issue>` to fetch it. `pan task claim` refuses (exit 1, nothing written) when a running agent holds the item, or holds another item whose `files_scope` overlaps it — a low-confidence `files_scope` on either side counts as overlap, since Overdeck can't prove the two touch different files. Liveness is read live at claim time, never leased or cached. Two concurrent `pan task claim` processes on the same item are serialized by the task-state lock, so exactly one wins; the loser rereads the plan and selects the next dispatchable item. `--steal` is the foreman/operator override for both refusal kinds — a worker should never pass it.

`pan task done` takes several ids at once, for example `pan task done <issue> <item-id> <item-id>.ac1 <item-id>.ac2`; it records all of them with one continue commit, or none of them if any id lacks its own `Item: <id>` line.

### Closing without a pushed commit (PAN-7128)

Two cases close an item without a pushed commit, and both record `evidence` on the item's continue entry (`ContinueItemState.evidence`); an ordinary close writes no `evidence` key.

- **Commitless items.** An item whose `metadata.kind` is `research` or `decision` (its ACs inherit the kind) closes with `pan task done ... --evidence <path>` (`{ kind: 'file', path }`, an existing non-empty file stored by absolute path) or `--result "<text>"` (`{ kind: 'result', text }`). The kind is read from the approved plan, never the workspace copy: the local plan store's spec, else the spec at the plan-integrity reference commit (`readApprovedPlan`). If neither can be read, the close is refused.
- **Operator-push issues.** When the project sets `push_policy: operator`, the trailer commit may be local: HEAD must be on the issue branch, and the item records `{ kind: 'commit', sha, repoRoot, pushed: false }`. An id already completed with evidence succeeds again unchanged, because the operator's squash removes its commit.

**The local plan store.** For an operator-push issue, and for a ticket in a repository of its own (`issues_repo`, PAN-8090), item status and the approved plan live in `<OVERDECK_HOME>/local-plans/<ISSUE>/` (`continue.xbrief.json`, `spec.xbrief.json`), outside every repository, so a squash, `reset --hard`, rebase or `git clean` cannot reopen an item. `continueStatePath()` returns the store's file whenever the store directory exists for the issue, and plan lookup falls back to the store's spec after the workspace and main checkout. The store is created at finalize, or at the first `pan task` or `pan done` after the setting is turned on (copying the tracked continue file), and is removed by a wipe, reset or cancel that deletes the issue's branches.

### Issues that span registered projects (PAN-6944)

An issue can deliver changes in more than one registered project: its home and one or more members. The host membership record (`~/.overdeck/issue-members/`) is the only source of membership. It is written only when a member project is attached to the issue. Plan text never attaches a project.

The plan carries three optional fields for this:

| Field | Where | Meaning |
| --- | --- | --- |
| `memberProjects` | `plan` | Every registered project key of the issue, home first. For a spanning issue it must equal the ready members of the host record, in the record's order. A single-project issue may list only its home. |
| `repo` | `plan.items[]` | The member project the task works in. Absent means the home. Acceptance-criterion children (`<item>.acN`) inherit their parent's `repo`. |
| `releasePrereqs` | `plan.items[]` | Release tags the task waits for, each `{ "project": "library", "issue": "LIB-7", "tag": "v2.4.0" }`. The task waits until every listed release exists. |

`pan plan finalize` refuses a plan when:

- a spanning issue's `memberProjects` differs from the ready members of the host record, an active item names no `repo` or names a project that is not a ready member, or a ready member has no actionable item;
- `memberProjects` or a `repo` names another project, but the host record does not back it; or
- an item waits for a release of its own issue (use a `blocks` edge instead: the issue cannot release anything until all its tasks finish).

**Evidence rule.** Task state stays in the home's continue file, but the evidence for each task lives in its own repo. `pan task claim` prints the worktree of the item's `repo`. `pan task done` accepts an id only when a pushed commit of the issue branch's own history, in that item's assigned worktree, carries its `Item: <id>` line; a commit already on the target branch does not count, even when it carries the same id. A matching commit in another member's worktree does not count either. If one id in a batch fails this check, `pan task done` records none of them. `files_scope` paths are relative to the item's repo, so items in different repos never overlap for claim purposes.

**A waiting item cannot be claimed.** While any of an item's `releasePrereqs` lacks verified evidence, `pan task claim` refuses it and `pan task done` refuses to complete it. The item stays `pending`: it is never marked failed or completed. Other items that do not depend on it can still run. `pan done` refuses while any item still waits for a release, directly or through its dependencies, and names the item and the tag. A release counts only when the producer's pull request has merged and the exact tag on the producer's origin contains that merge; see [Order books](../configuration/order-books.mdx#when-a-release-counts).

## xBRIEF v0.8

Upstream renamed the specification repository to `deftai/xBRIEF` on 2026-06-26, then released xBRIEF v0.8 on 2026-06-30. Overdeck emits the current `xBRIEFInfo` envelope and `.xbrief.json` filenames while retaining explicit read compatibility for older documents.

Overdeck reads documents from v0.5 through v0.8. New writers emit v0.8 documents with the `xBRIEFInfo` envelope.

## Specification

The canonical xBRIEF specification is maintained at **[github.com/deftai/xBRIEF](https://github.com/deftai/xBRIEF)**.

Overdeck emits xBRIEF v0.8 files with metadata extensions for issue tracking and difficulty estimation. Readers remain compatible with v0.5 through v0.8 documents. We also maintain a [fork of the spec](https://github.com/eltmon/xBRIEF) and have an open [extension proposal](https://github.com/deftai/xBRIEF/issues/40), superseding the original #1 proposal with draft PR deftai/xBRIEF#41.

## Version Compatibility

Overdeck emits `"version": "0.8"` for new documents (see the emission rules above). Readers accept every version from `"0.5"` through `"0.8"`.

v0.6+ uses nested `items` for acceptance-criterion child items. Legacy v0.5 `subItems` are still read as an alias, and readers prefer `items` when both fields are present.

The item status enum includes `failed` in addition to `draft`, `proposed`, `approved`, `pending`, `running`, `completed`, `blocked`, and `cancelled`. Continue-file item statuses may also be `in_progress`, which `pan task claim` writes.

## Migration from vBRIEF

The v0.7 rename changed the public name and canonical write format. Overdeck keeps these legacy read surfaces permanently so old plans continue to load:

- Documents with the legacy `vBRIEFInfo` envelope remain readable; current writers emit `xBRIEFInfo`.
- Files ending in `*.vbrief.json` remain readable; current canonical spec and continue writers use `*.xbrief.json`.
- `PAN_SPEC_FILENAME` remains the workspace-only `spec.vbrief.json` compatibility filename, readable under `.pan/` and `.overdeck/`.

Every project's plan artifacts (drafts, specs, continues, orders, notes, backlog sequence) were migrated once, for open issues, from the old `overdeck-state` worktree into `.pan/` in the project repo (closed-issue artifacts stayed on the archived branch, tagged `state-final`). That migration is done; there is no ongoing migration tooling.

---

## Lifecycle Model

### Directory Structure

#### Canonical plan state (`.pan/`)

`.pan/` lives in the project repo (or the configured plan-home repo for polyrepo projects), committed by whoever writes it. Per-issue artifacts (specs, continues, drafts) are committed on the feature branch. Four writers of project-level artifacts ask `decideProjectArtifactCommit` (`src/lib/overdeck/project-artifact-policy.ts`, PAN-6945) before they commit on the plan home's branch: the `pan orders` write verbs, `pan backlog write-sequence`, issue skill-override writes, and a `pan scope` transition on the primary checkout. When it allows the commit (`commit_project_artifacts` of the project the command resolved, else the upstream rule), they commit, and push if the branch has an upstream (PAN-3923, #4108); otherwise they leave the change uncommitted. The `pan-flywheel` skill does not ask: its agent commits and pushes `.pan/flywheel/state.md` and `.pan/flywheel/report.md` directly, also when `commit_project_artifacts` is `false`.

`pan backlog write-sequence` rewrites `sequence.md` only when the ranking differs from the existing file in something other than `generatedAt`. An unchanged result prints `unchanged … not committed` and adds no commit, though it still commits and pushes an earlier sequence write that failed to commit or push (PAN-5357). Each submitted pass records the manifest it ranked in the gitignored `.pan/backlog/examined-manifest.json`, and a hash of the facts that can change the order in `.pan/backlog/examined-order-key.txt` (PAN-7460). The dashboard starts an automatic incremental pass 30 seconds after issue changes settle, at most once every 4 hours, counted from the last pass and kept across a restart, and only when that hash differs. An urgent new issue, or nothing left to start, brings a pass forward to 30 minutes after the last one ([BACKLOG-SEQUENCING.md](BACKLOG-SEQUENCING.md)). An added or closed issue counts, and so does a changed title, body, priority or label. A comment, a workflow label, a pickup label (for example `ready` or `released`), a workspace, a PRD or a spec does not. The Backlog page's regenerate button is never delayed or skipped.

When origin has moved, the push replays only the `.pan/` commits onto it and pushes. It never forces, and it warns instead of pushing when local `main` holds unpushed commits outside `.pan/`. The push also skips any local commit already landed on origin under a different sha (a patch-equivalence check), so it never creates an empty duplicate commit; when every local commit has already landed this way, it moves local `main` onto origin instead of pushing. If moving onto the pushed or landed tip would newly track a path that already sits untracked in the working tree — origin gained a `.pan/` file through a merge the checkout never staged — that file is cleared out of the way: deleted if its bytes match what's now tracked, or backed up under `.overdeck/plan-artifact-backups/<stamp>/` and reported if they differ (PAN-4224). Either kind of push problem — a warning, a failed push, or a backed-up file — is also surfaced as a `plan-artifacts` warning in the dashboard activity feed, not just printed to the CLI's stderr. Complete-planning commits the PRD draft on the issue's own feature branch in the workspace's plan home, not the primary checkout, so the PRD travels with the issue's own commits instead of landing as an untracked file elsewhere.

```
.pan/
  specs/
    2026-05-01-PAN-950-feature-x.xbrief.json
    2026-05-03-PAN-960-feature-y.xbrief.json
  continues/
    pan-950.xbrief.json
    pan-960.xbrief.json
  drafts/
    pan-970.md
  orders/
  notes/
  backlog/sequence.md
```

The canonical spec is immutable after planning except for lifecycle status changes and explicit re-planning. The verification gate enforces this with the `plan-integrity` check ([PIPELINE-GATES.md](PIPELINE-GATES.md#plan-integrity-gate-pan-1728)). Task claims and completion state live in the matching `continues/<ISSUE>.xbrief.json` file, keyed by commit trailers — never in a separate pipeline record.

#### Workspace runtime state

```
.overdeck/
  continue.json             ← session state (decisions, hazards, git state)
  sessions.jsonl            ← append-only session history
  feedback/
    001-review-changes-requested.md
    002-test-failures.md
  context.md                ← feature context for story agents
```

Workspace runtime files are local and gitignored.

### PRD → Spec Lifecycle

PRDs and xBRIEFs are distinct artifacts that flow through the same pipeline:

1. **PRD drafted** — a human writes a markdown PRD to `.pan/drafts/<issue>.md`, or a planning agent authors a workspace-local draft that gets promoted there. `pan plan finalize` enforces the PRD's existence (PRD-first gate, PAN-2234), never overwriting an existing canonical draft.
2. **Plan critique (flagged plans)** — a plan is flagged when its issue carries the label `architecture`, `substrate-improvement` or `security`, or when `pan plan finalize --critic` runs (PAN-4341). `roles.plan.sub.critic.model` must name a model from a different family than the planner; it has no default. `pan plan finalize` dispatches one read-only worker (`plan-critic-r<N>`) with `roles/plan-critic.md`, first with the request only and then with the draft (PAN-7863, see "Expected behavior"), and writes `.pan/drafts/<stem>-critique.md` (round 2: `<stem>-critique-2.md`). A re-run waits on a critic that is still working; a critic that failed to start, or was still `starting` when the 540 s wait ended, is stopped, so the re-run starts a new one (PAN-7018). Line 1 of that file is `plan-digest: <sha256>` over the draft without its lifecycle and finalize-stamp fields, so the stamp does not invalidate it. Findings are headings `## blocks-the-design|sharpens-framing|footnote: <title>`; each `blocks-the-design` title needs a `### <title>` heading under `## Critique response` in the PRD. The file ends with a `json expected-behaviors` block: finalize adds those entries to the draft, and refuses once, together with unanswered findings, when a new one has no owner. An answer in `decision` does not change the digest, so it starts no new round. A changed draft makes the critique stale and triggers the next round. After two rounds finalize proceeds, and complete-planning lists unanswered titles under `### Unresolved after two critic rounds` in the PRD. Nothing is stored: each run derives the gate from the critique files, the draft and git history. A refusal exits 5; the Done button and `pan plan done` return 422 when a required critique is missing or unanswered, or when the plan does not record an entry of it, and never start a critic or add an entry.
3. **Planning completes** — the planning agent converts the PRD into a machine-readable workspace xBRIEF, stamps it `status: "proposed"`, and `complete-planning` promotes it into `.pan/specs/` on the feature branch. The finalize commit carries a `Plan-Finalized: <sha256>` trailer (the SHA-256 of the spec's bytes) in the repo that holds the spec; for a polyrepo `pan_records.repo` project that is a second commit in the nested plan-home repo. Complete-planning then pushes `feature/<id>` to origin with an explicit refspec, so the exact destination is independent of local Git defaults and the same-named feature upstream remains unchanged; a failed push is reported as `gitPushed: false`, not an error. For GitHub issues, `complete-planning` then adds the `planned` label, only after the spec is written and only when it is on disk; starting a planning session adds only the `planning` label (PAN-3953). Explicit `--no-promote` leaves the spec at `status: "proposed"` for a human to promote later with `pan plan done <issue-id>`. If the complete-planning POST is not confirmed (an HTTP error, an unreachable dashboard, or the 90 s timeout), `pan plan finalize` tries to write `<workspace>/.overdeck/pending-promotion.json`, emits an error activity entry, and exits 1. No process reads that marker (its reconciler was removed in PAN-3917); the operator finishes promotion with `pan plan done <issue-id>`. Neither CLI command sends `autoSpawn`: the route decides auto-start by reading the consent record (`resolveAutoSpawnOnFinalize` with no request value), which never starts a new consent generation. Finalize reads the same record with `readAutoSpawnOnFinalizeFlagAsync` (`src/lib/planning/auto-spawn-consent.ts`) only to word its output.
4. **Work starts** — `pan start` sets the spec's top-level `status` to `"active"` and `plan.status` to `"running"` in the issue's base workspace (`<project>/workspaces/feature-<issue>`), uncommitted; it touches only lifecycle status fields, which the `plan-integrity` check allows. `pan task` and `pan done` are what commit it — `pan done` commits any pending `.pan/continues/` and `.pan/specs/` changes before it rebases (PAN-4225). Work agents read the canonical spec via `findPlan()` and track item progress in `.pan/continues/<ISSUE>.xbrief.json`. `pan start --plan skip` (and the dashboard's auto-start spawn) skips planning and synthesizes a minimal one-item spec straight into the issue workspace's plan home, `<project>/workspaces/feature-<issue>/.pan/specs/`, never the primary checkout; it is uncommitted until `pan done` commits it, and `plan-integrity` takes that first branch commit as the plan's reference (`first-add`) (PAN-5316).

   **Small path (PAN-7326).** `pan start --plan inline`, or an automatic start of an issue with backlog size `XS`, writes the same one-item spec with the extra tag `inline-plan` in `plan.tags`. That tag marks a provisional spec, and it is the only state of the small path (`src/lib/planning/inline-plan.ts`). `pan start` writes the provisional spec through `writeAutoStartXBrief`; the work agent replaces it with its own plan through `pan plan finalize`. While the tag is there, the work prompt starts with the planning steps, and `pan task claim` and `pan task done` refuse. Finalize sends `inline: true`, and `complete-planning` (`src/lib/overdeck/planning-inline.ts`) then writes the plan over the same file without the tag, as `status: "active"` and `plan.status: "running"`, and commits it with the `Plan-Finalized` trailer, so `plan-integrity` uses that commit. It starts and stops no agent, whatever an auto-start consent record says. A plan of at most 3 items and 6 named files needs no PRD. A second inline finalize gets 409, and 403 for an isolated agent's token. `push_policy: operator` refuses the small path. With `push_policy: never` it runs, and the plan goes to the local plan store (`~/.overdeck/local-plans/<ISSUE>/`) and is not committed.
5. **Active plan repair** — if an item's declared scope and verification are mechanically incompatible, stop its running work session and return the issue to planning. Preserve stable item IDs, repair the ownership or verification in the planning draft, and re-finalize it. Planning quality-lints the replacement and rewrites the same canonical filename; matching continue-file state continues to apply.
6. **Work completes** — close-out does not write the spec: `status` is derived from the merged PR, not recorded by close-out itself (PAN-4225). Because of this, `pan scope restore` refuses for a merged issue — its spec on main stays `active`, which restore treats as already active rather than something to restore from.

### A ticket in several parts (PAN-8466)

A ticket has one spec at a time. `pan plan next-part` goes on with a ticket after a merged part, and the plan of the next part replaces the spec of the part before it. The merged items stay in git history and in `.pan/continues/<ISSUE>.xbrief.json`, where they keep the status `completed`. They are not kept in the spec, because a review would then check merged criteria against the new diff.

The continue file keys a status by item ID, so a new item with the ID of a merged one would count as done. Finalize refuses it with the rule `merged-item-reused`. `plan-integrity` accepts the new spec, because it compares with the newest `Plan-Finalized` commit.

### Status Transitions (field-based)

Status is a JSON field inside the xBRIEF — files never move between directories. `pan start` writes the base workspace's spec uncommitted; cancel does the same, or skips entirely once the workspace is gone; `pan scope` verbs (propose/approve/complete/cancel/restore) write the workspace spec while it exists and commit-and-push on `main` only once it is gone. The work agent's own `pan task`/`pan done` are what commit a workspace-written transition — `pan done` also commits any pending `.pan/continues/`/`.pan/specs/` changes before its rebase (PAN-4225).

```
draft ──► proposed ──► active ──► completed
                 │                    │
                 └──► cancelled ◄─────┘
```

| Transition | Trigger | What happens |
|-----------|---------|--------------|
| (new) → draft | `pan plan` starts | PRD written to `.pan/drafts/` |
| draft → proposed | Planning completes | xBRIEF created in `.pan/specs/` with `status: "proposed"` |
| proposed → active | `pan start` | Status field updated to `"active"`; agents read through `findPlan()` |
| active → completed | `pan scope complete` (nothing automatic: merging leaves the field alone; the merged PR is the evidence) | Status field updated to "completed" |
| active → cancelled | Issue closed | Status field updated to `"cancelled"` |

### Issue-Keyed Filenames

Format: `YYYY-MM-DD-<ISSUE-ID>-<slug>.xbrief.json`

Example: `2026-04-28-MIN-846-fizzy-master.xbrief.json`

| Component | Source | Immutable? |
|-----------|--------|------------|
| Date (`YYYY-MM-DD`) | UTC creation date | Yes — never changes |
| Issue ID | From `plan.id` (e.g. `PAN-946`, `MIN-846`) | Yes |
| Slug | `slugify(plan.title)` — lowercase, dashes, max readability | Yes |

The canonical filename regex is `^(\d{4}-\d{2}-\d{2})-([A-Za-z][A-Za-z0-9]*-\d+)-([a-z0-9-]+)\.xbrief\.json$`. Readers also accept the legacy suffix documented in [Migration from vBRIEF](#migration-from-vbrief).

If `slugify()` receives an empty or all-special-character title, it returns `'plan'` as the slug.

### Workspace Spec (PAN-1124: single-spec-on-main)

There is no workspace-local copy of the spec during work execution. Work agents read the canonical spec directly from `.pan/specs/` via `findPlan()`. Item/subItem status updates are tracked in `.pan/continues/<ISSUE>.xbrief.json`. `readWorkspacePlan()` returns a merged view (canonical spec + continue-file overlay) so callers see a complete document with up-to-date statuses. Planning may write a workspace draft; finalization validates that draft, replaces the canonical document, and leaves the draft non-canonical.

### Concurrency Model

| Resource | Writer | Readers | Contention |
|----------|--------|---------|------------|
| `.pan/specs/<file>` | Planning and lifecycle writers only — per-issue writers (finalize promotion, `pan start --plan skip` synthesis, the start-time status flip) write the issue's base workspace copy, never the primary checkout (PAN-4225, PAN-5316) | Dashboard, agents (via `findPlan()`) | None — structure is immutable during work; explicit re-planning may replace the document at the same canonical filename |
| `.pan/continues/<ISSUE>.xbrief.json` | `pan task claim`/`done`/`block`/`unblock`/`reopen`/`cancel`; also server-side writers (verification/review/CI/UAT feedback, resume/reopen/plan-restart session history) — always the issue's base workspace copy, never the primary checkout, and skipped (nothing written) once that workspace is gone (PAN-4225) | Dashboard, agents — readers check the workspace copy first, then the primary | `pan task` verbs: serialized per issue by the task-state lock (`overdeck-task-state.lock` in the plan home's git dir). Server-side writers take no lock and can race each other's read-modify-write on the same file — a recorded residual lost-update window (PAN-4225) |
| `.overdeck/continue.json` in a workspace | Pipeline + `updateItemStatus()` | Agent (injected into prompt at session start) | None — one agent per workspace |
| `.overdeck/sessions.jsonl` in a workspace | Pipeline appends | Dashboard, post-mortems | Minimal — append-only |
| `.overdeck/feedback/*.md` in a workspace | Pipeline only | Agent (injected into prompt) | None — single writer |

For N parallel agents on N different issues, each has its own feature branch, workspace, and continue file.

---

## Workspace Continue State

The workspace continue file is local, gitignored operational context for in-progress work. It lives at `.overdeck/continue.json` and carries `decisions[]`, `hazards[]`, and `gitState` — context that isn't in the xBRIEF narrative but that the work agent, and review/test agents, need. It is not permanent state and is never committed; permanent completion state is `.pan/continues/<ISSUE>.xbrief.json` plus commit trailers (see [Task state and concurrency](#task-state-and-concurrency)).

```json
{
  "version": "1",
  "issueId": "PAN-714",
  "created": "2026-04-28T12:00:00Z",
  "updated": "2026-04-29T18:30:00Z",
  "gitState": {
    "branch": "feature/pan-714",
    "sha": "a1b2c3d",
    "dirty": false
  },
  "decisions": [
    {
      "id": "D1",
      "summary": "Use Effect.js for route handlers instead of raw Express",
      "recordedAt": "2026-04-28T14:00:00Z"
    }
  ],
  "hazards": [
    {
      "id": "H1",
      "summary": "Circular ESM imports between health-filtering and cloister/config",
      "mitigation": "Bundle with tsdown to resolve at build time"
    }
  ]
}
```

---

## Required Format

Every xBRIEF has exactly two top-level keys per the xBRIEF spec:

```json
{
  "xBRIEFInfo": {
    "version": "0.8",
    "created": "2026-04-04T12:00:00Z",
    "author": "overdeck/0.45.21",
    "description": "Plan for PAN-436: Dashboard skeleton loading states"
  },
  "plan": {
    "id": "pan-436",
    "title": "Dashboard skeleton loading states",
    "status": "approved",
    "uid": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    "author": "agent:example-model",
    "sequence": 3,
    "created": "2026-04-04T12:00:00Z",
    "updated": "2026-04-04T18:30:00Z",
    "references": [
      { "uri": "https://github.com/eltmon/overdeck/issues/436", "label": "PAN-436", "type": "issue" },
      { "uri": ".pan/drafts/PAN-436.md", "label": "PAN-436 PRD draft", "type": "prd" }
    ],
    "tags": ["frontend", "ux"],
    "narratives": {
      "Problem": "Dashboard shows zeros on load — no loading indicators",
      "Proposal": "BootstrapGate wrapper + shimmer skeleton components",
      "NonGoals": "- Replacing the existing dashboard routing\n- Changing issue lifecycle statuses"
    },
    "items": [
      {
        "id": "bootstrap-gate",
        "title": "Create BootstrapGate wrapper component",
        "status": "pending",
        "priority": "high",
        "created": "2026-04-04T12:00:00Z",
        "metadata": {
          "difficulty": "simple",
          "kind": "frontend",
          "issueLabel": "pan-436",
          "files_scope": ["src/dashboard/frontend/src/components/BootstrapGate.tsx"],
          "files_scope_confidence": "high",
          "verify_commands": ["npm --prefix src/dashboard/frontend test"],
          "expected_outputs": ["BootstrapGate tests pass"],
          "readiness": "ready",
          "traces": ["FR-1"],
          "requiresInspection": false,
          "inspectionDepth": "fast",
          "foundationFor": []
        },
        "narrative": {
          "Action": "Component that checks selectIsBootstrapped and renders fallback or children"
        },
        "items": [
          {
            "id": "bootstrap-gate.ac1",
            "title": "Renders fallback when bootstrapComplete is false",
            "status": "pending",
            "metadata": { "kind": "acceptance_criterion" }
          }
        ]
      }
    ],
    "edges": [
      { "from": "bootstrap-gate", "to": "wire-gates", "type": "blocks" }
    ]
  }
}
```

---

## Field Reference

### Top-Level (xBRIEF standard)

#### `xBRIEFInfo` fields

| Field | Required | Description |
|-------|----------|-------------|
| `xBRIEFInfo.version` | YES | Emit `"0.8"` (written as `xBRIEFInfo` on disk for v0.7+); readers accept `"0.5"` through `"0.8"` |
| `xBRIEFInfo.created` | YES | ISO 8601 timestamp — when the document was created |
| `xBRIEFInfo.updated` | NO | ISO 8601 timestamp — updated automatically on every write |
| `xBRIEFInfo.author` | NO | Tool identifier, e.g. `"overdeck/0.6.0"` |
| `xBRIEFInfo.description` | NO | Human-readable description: `"Plan for PAN-436: ..."` |

#### `plan` fields

| Field | Required | Description |
|-------|----------|-------------|
| `plan.id` | YES | Issue ID in lowercase (e.g., `"pan-436"`) |
| `plan.title` | YES | Human-readable plan title |
| `plan.status` | YES | One of: `draft`, `proposed`, `approved`, `pending`, `running`, `completed`, `blocked`, `cancelled`, `failed` |
| `plan.items` | YES | Array of work items |
| `plan.edges` | NO | Dependency edges between items |
| `plan.uid` | NO | UUID v4, generated once at creation — stable identifier for the plan |
| `plan.author` | NO | Who created the plan, e.g. `"agent:<model-slug>"` |
| `plan.sequence` | NO | Monotonically incrementing write counter (starts at 1, auto-incremented by io.ts) |
| `plan.references` | NO | External links — see [References](#references) |
| `plan.created` | NO | ISO 8601 timestamp — when the plan was first created |
| `plan.updated` | NO | ISO 8601 timestamp — updated automatically on every status write |
| `plan.tags` | NO | Tags for categorization |
| `plan.narratives` | NO | Problem/Proposal/NonGoals/Constraint/Risk narratives |
| `plan.narratives.NonGoals` | NO | Explicitly out-of-scope behaviors, one per line prefixed `- `, or `"none"` if genuinely nothing. Review enforces these as must-not constraints. |

#### `plan.status` Enum

The `plan.status` field drives lifecycle transitions:

| Status | Location | Meaning |
|--------|----------|---------|
| `draft` | `drafts/` (PRD stage) | Planning in progress |
| `proposed` | `specs/` | Planning done, awaiting approval |
| `approved` | `specs/` | User approved, ready to start |
| `pending` | `specs/` | Queued, waiting for resources |
| `running` | `specs/` | Agent is executing |
| `completed` | `specs/` | Marked done by `pan scope complete` |
| `blocked` | `specs/` | Waiting on external dependency |
| `cancelled` | `specs/` | Abandoned |

#### References

`plan.references` is an array of `XBriefReference` objects:

| Field | Required | Description |
|-------|----------|-------------|
| `uri` | YES | URL or path to the referenced resource |
| `label` | NO | Human-readable label (e.g., `"PAN-436"`) |
| `type` | NO | Resource type: `"issue"`, `"prd"`, `"spec"`, `"doc"` |

### Items (xBRIEF standard)

| Field | Required | Description |
|-------|----------|-------------|
| `id` | YES | Short kebab-case identifier |
| `title` | YES | Task title |
| `status` | YES | Same enum as plan.status |
| `priority` | NO | `critical`, `high`, `medium`, `low` |
| `created` | NO | ISO 8601 timestamp — when the item was created |
| `completed` | NO | ISO 8601 timestamp — set automatically when status → `completed` |
| `narrative` | NO | `{ "Action": "what to do" }` |
| `items` | NO | Child items (used for acceptance criteria). Legacy v0.5 `subItems` are read as an alias. |

### Edges (dependency graph)

| Field | Required | Description |
|-------|----------|-------------|
| `from` | YES | Source item ID |
| `to` | YES | Target item ID |
| `type` | YES | Edge type: `blocks`, `informs`, `invalidates`, `suggests` |

Edge semantics:
- `blocks` — `to` cannot start until `from` completes (hard dependency)
- `informs` — `to` should consider decisions from `from` (soft dependency)
- `invalidates` — `from` invalidates assumptions made by `to`
- `suggests` — `from` gives guidance to `to`

Only `blocks` edges are used for critical path computation and task scheduling (`pan task next`).

### Overdeck Extensions (via `metadata`)

The xBRIEF spec supports arbitrary `metadata` on items and child items. Overdeck uses these metadata fields:

| Field | Location | Description |
|-------|----------|-------------|
| `metadata.difficulty` | items | `trivial`, `simple`, `medium`, `complex`, `expert` — used for model routing |
| `metadata.kind` | items | Routing category: `docs`, `api`, `backend`, `frontend`, `infra`, `test`, `refactor`, `design`, `spike`, `research`, or `decision` (the last two make no commit and may have `files_scope: []`) |
| `metadata.issueLabel` | items | Issue ID for task filtering (e.g., `"pan-436"`) |
| `metadata.files_scope` | items | Concrete files or narrow globs the item may modify |
| `metadata.files_scope_confidence` | items | `high`, `medium`, or `low` confidence in `files_scope` |
| `metadata.verify_commands` | items | Commands that verify the committed item |
| `metadata.expected_outputs` | items | Observable evidence expected from those commands |
| `metadata.readiness` | items | Static parallel-safety classification: `ready` can run in its own slot once DAG blockers complete; `sequential` must remain serialized after prerequisites; `needs_refinement` must be split or clarified. Edges control dispatch order. |
| `metadata.traces` | items | Optional `string[]` of PRD requirement IDs (`FR-1`, `NFR-2`) satisfied by this item |
| `metadata.owns` | items | Optional `string[]` of behaviors this item builds. See [Ownership and shared interfaces](#ownership-and-shared-interfaces-pan-7864) for this field and the next four |
| `metadata.excludes` | items | Optional `string[]` of behaviors that another active item owns and this item leaves alone |
| `metadata.reviews` | items | Optional `string[]` of behaviors that another active item owns and this item checks independently |
| `metadata.interfaces` | items | Optional `[{ name, expects }]`: what this item assumes about a place where its work meets the work of another item |
| `metadata.integrationChecks` | plan | Optional `[{ interface, owner, check }]`: which item proves that both sides of a shared interface work together, and with which scenario |
| `metadata.requiresInspection` | items | Boolean: does this item's risk warrant a standing tier-supervisor watching its commits (PAN-3917 dropped the blocking `pan inspect` CLI gate; this is now a subscription signal, not a completion blocker). Required on every item — `quality-lint.ts` rejects a plan missing it. |
| `metadata.inspectionDepth` | items | `"fast"` or `"deep"` — how closely the supervisor should read commits when `requiresInspection` is true |
| `metadata.foundationFor` | items | `string[]` of downstream item IDs that build on this one; required and non-empty when `requiresInspection` is true (`quality-lint.ts` flags `requiresInspection: true` with no `foundationFor` entries) |
| `metadata.kind` | child items | `"acceptance_criterion"` — marks a child item as an AC for the verification gate |
| `metadata.scenario` | AC child items | Optional protected scenario ID from `.pan/scenarios.json` on the base branch (PAN-6512). Expected result, owner, criticality, environment and runner path are read from that manifest, never from the plan. See [PIPELINE-GATES.md](PIPELINE-GATES.md#protected-scenario-references-at-finalize-pan-6512) |
| `metadata.scenarioDigest` | AC child items | `sha256:<hex>` pin of the scenario entry, stamped by finalize; never overwritten. Delete it to re-pin after the scenario changes |
| `metadata.expectedBehaviors` | plan | What the request must lead to, each with the item or criterion that covers it or a reason to leave it out (PAN-7863). See [Expected behavior](#expected-behavior-pan-7863) |
| `metadata.canonicalFilename` | plan | Preserves the immutable filename across re-finalizations |

These extensions are NOT part of the xBRIEF core spec. We've opened a feature request to standardize them: **[deftai/xBRIEF#40](https://github.com/deftai/xBRIEF/issues/40)**, superseding the original #1 request with draft PR deftai/xBRIEF#41.

---

## `pan scope` Commands

Manual lifecycle transition overrides for xBRIEFs. Every command updates the status field in
`.pan/specs/`. `--project <key|path>` picks the project: a registered key wins, otherwise the
value must be an existing directory; without it, the project is resolved from the issue's
prefix. `pan scope` always reads and changes the first spec file by filename for the issue, and
prints a warning on stderr naming every other spec file when `.pan/specs/` holds more than one
for it — it never changes which one is selected.

| Command | Effect |
|---------|--------|
| `pan scope list` | Scan `specs/` across all projects, print issue ID / title / status |
| `pan scope show <issueId>` | Display title, status, sequence, file path, items and the recorded [expected behaviors](#expected-behavior-pan-7863) |
| `pan scope propose <issueId>` | Set `plan.status` to `proposed` |
| `pan scope approve <issueId>` | Set `plan.status` to `approved` |
| `pan scope complete <issueId>` | Set `plan.status` to `completed` |
| `pan scope cancel <issueId>` | Set `plan.status` to `cancelled` |
| `pan scope restore <issueId>` | Set `plan.status` to `approved` (from completed or cancelled) |

### Planned (PAN-958)

- `pan scope ingest` — Import an existing xBRIEF or PRD into the lifecycle as a `proposed` scope
- `pan scope reconcile` — Detect and fix state disagreements between xBRIEFs, tracker, and workspaces

---

## How Overdeck Uses xBRIEF

1. **PRD authored** — a human or planning agent writes a PRD to `.pan/drafts/`.
2. **Planning agent** converts the PRD into an xBRIEF spec during the discovery session and finalizes it through the canonical state writer.
3. **`complete-planning`** writes the xBRIEF to `.pan/specs/` with an issue-keyed `.xbrief.json` filename and sets `plan.status` to `proposed`.
4. **`pan start`** updates `plan.status` to `active`. Work agents read the spec through `findPlan()`.
5. **Work agent** works through tasks in DAG dependency order (`pan task next <issue>`). Item/subItem status updates are written to `.pan/continues/<ISSUE>.xbrief.json`. `readWorkspacePlan()` returns a merged view with current statuses.
6. **Verification gate** checks all child items with `metadata.kind: "acceptance_criterion"` are `completed` before allowing review.
7. **Merge** lands the spec and continue file on main; it does not change `plan.status`. `pan scope complete` sets `completed` by hand.
8. **Dashboard** shows the plan in the document viewer, with the live statuses from the continue file beside it ([Dashboard viewer](#dashboard-viewer)).

### Dashboard viewer

The dashboard shows an issue's plan in the document viewer, the same one that `npx @overdeck/xbrief` uses (PAN-7198). Every entry point reads `GET /api/workspaces/<id>/plan`:

| Entry point | Component | What it does |
| --- | --- | --- |
| Plan tab, Map view, in the drawer and the Stage tab | `DrawerPlanPanel` → `IssuePlanPanel` | Reads the plan and opens on the dependency map |
| Stage plan pane | `XBriefTab` → `IssuePlanPanel` | Reads the plan and opens on the overview |
| Full-screen button, the Kanban feature card's xBRIEF action, the project tree's xBRIEF chip | `XBriefFullscreen` | Edits a copy of the plan |
| **Open in its own window** in the Plan tab or in full screen | `PlanWindowPage` | Reads the plan, or edits a copy, in a separate browser window (PAN-7200) |

`IssuePlanDocument` is the one host that puts the viewer on an issue's plan. `XBriefFullscreen` is mounted once in `App.tsx`; an entry point calls `openXbriefViewer(issueId)` and adds no query key or route of its own.

**Live statuses travel beside the document.** The spec always says `pending`, and the viewer's validator refuses `in_progress`. So `GET …/plan?source=file` returns the file's own text as `source`, a `statuses` map by item and criterion ID, and `criticalPath`. An export never contains a live status. `useWorkspacePlanFileQuery` refreshes every 5 seconds while the issue's agent is live, else every 30, and the viewer shows the change on the page the user is on.

**An edit is a draft, not a change to the spec.** A finalized spec must not change: the `plan-integrity` check fails a branch whose spec did. Full screen keeps its edits in `planDrafts.ts` under one key per issue, so the Plan tab shows them too, with **Discard edits**. **Export copy** saves them as a file. To change the plan itself, plan the issue again. The inspection policy is the exception. The viewer saves it at once through `PATCH …/plan/inspection-policy`, which writes only that field and the two `updated` stamps.

**One reader finds the plan, the PRD, the tasks and the criteria** (PAN-7324): `readIssuePlan` and `readIssuePrd` in `src/lib/overdeck/issue-documents.ts`. They look in the issue's workspace, then in the project's local folder, then on the remote default branch, because a finished issue has no workspace and the main checkout can lag behind. That step uses `git show` on what was last fetched (`src/lib/xbrief/origin-plans.ts`) and never fetches. A plan is looked for on the issue's own branch last, first the local and then the fetched `feature/<issue>` (`src/lib/xbrief/branch-plan.ts`, PAN-8011), because a planned issue that nobody started can have it there only. Each answer has `readFrom`: `workspace`, `local`, `origin` or `branch`, and the PRD, Plan and Tasks views show it. A plan from `origin` or `branch` cannot be written. Every route that shows one of these documents uses this reader: the plan, PRD, tasks, planning-state, UAT context, acceptance results and planning summary. Gates and writers do not, because a document on origin must not satisfy a check of the local files.

**Without a plan**, the tab says why (the `plan` field of the derived issue state, see [ISSUE-VIEW.md](ISSUE-VIEW.md#a-phase-that-did-not-happen)) and shows the brief the agent worked from, or else the issue's description.

### Plan Resolution (PAN-1124: single-spec-on-main)

`findPlan(workspacePath)` in `src/lib/xbrief/io.ts` derives the issue ID from the workspace directory name (`feature-<id>`) and looks for the spec in the workspace's own plan home first, then in the main checkout two levels up (a spec that has already merged), then falls back to the workspace compatibility copy documented in [Migration from vBRIEF](#migration-from-vbrief).

`readWorkspacePlan(workspacePath)` returns a merged view: canonical `.pan/specs/` spec + item status from `.pan/continues/<ISSUE>.xbrief.json`. This is transparent to all callers. When the issue workspace has no continue file (for example after merge), readers use the main checkout's copy.

`findXBriefByIssue(projectRoot, issueId)` in `lifecycle-io.ts` remains the canonical read-only lifecycle lookup for cross-issue queries.

Canonical continue files live at `.pan/continues/<ISSUE>.xbrief.json` (uppercase issue id, for example `PAN-123.xbrief.json`) in the project repo (or the configured plan-home repo for polyrepo projects), resolved via `pan_records.repo` in `projects.yaml` when set, else the project root. Workspace-side continue state at `<workspace>/.overdeck/continue.json` is separate, local session context (decisions, hazards, git state) — see [Workspace Continue State](#workspace-continue-state).

Server-side writers into `.pan/continues/` — specialist feedback (verification, review, test, CI, UAT), and session-history appends on resume/reopen/plan-restart — always target the issue's base workspace copy via `resolveIssueWorkspacePlanHome`, never the primary checkout, and write nothing once that workspace no longer exists. These writers take no lock and never commit their own write, so a server-dirtied continue file sitting uncommitted in the workspace is expected, not a bug — `commitPendingIssueArtifacts` (`overdeck/plan-artifact-commit.ts`) commits it at the two points that would otherwise hit `git rebase`'s refusal on a dirty tree: `pan done`'s rebase-and-push step, and the approve route's in-place pre-review rebase. A merge never commits them: its server rebase starts from the reviewed PR head in its own worktree (PAN-5776), and an uncommitted `.pan/` file does not count as a dirty tree there. Readers (`readContinueStateForIssue`) check the workspace copy first, then fall back to the primary checkout (PAN-4225).

Review dispatch writes nothing tracked (PAN-4690). It clears only the gitignored workspace feedback mirror (`.overdeck/feedback/`), which is what the work agent's prompt injects as current-cycle feedback; the continue file's `feedback[]` is kept as the full history. A server-side write that runs after the agent has committed and stopped would otherwise leave the tree dirty, and the dirty-tree gate would refuse the review being dispatched. For the same reason `updateContinueState` writes nothing when a mutation changes no field, so a no-op update never bumps `updated`.

---

## Common Mistakes

**DO NOT** use flat format:
```json
// WRONG — missing xBRIEFInfo, plan wrapper
{
  "issue": "PAN-436",
  "items": [...]
}
```

**DO NOT** use variant field names for the issue ID:
```json
// WRONG — use plan.id, not these
{ "issue": "PAN-436" }
{ "issueId": "PAN-436" }
{ "issue_id": "PAN-436" }
```

**DO** use the canonical nested format:
```json
// CORRECT
{
  "xBRIEFInfo": { "version": "0.6", "created": "..." },
  "plan": { "id": "pan-436", ... }
}
```

---

## Quality Lint and Constraints (PAN-3151)

Planning applies quality-lint checks during plan finalization to catch oversized or overly fragmented changes before they reach the work agent. These checks are mechanical and fail loudly at finalize time.

### Expected behavior (PAN-7863)

A plan can have a complete checklist and still miss a result that the user asked for. So the planner first lists what the request must lead to, before any work item, and records the list in `plan.metadata.expectedBehaviors`:

```json
"expectedBehaviors": [
  {
    "id": "repeat-delivery",
    "expected": "The same event delivered twice starts one run",
    "basis": "explicit",
    "source": { "type": "request", "quote": "that must not start a second run" },
    "foundBy": "planner",
    "decision": { "type": "covered", "item": "intake", "criterion": "intake.ac2" }
  },
  {
    "id": "distinct-event",
    "expected": "A different event on the same issue starts its own run",
    "basis": "explicit",
    "source": { "type": "request", "quote": "Start a run for each new event" },
    "foundBy": "critic",
    "decision": { "type": "covered", "item": "intake", "criterion": "intake.ac3", "added": true }
  },
  {
    "id": "late-event",
    "expected": "An event that arrives after the issue is closed starts no run",
    "basis": "inferred",
    "source": { "type": "request", "quote": "each new event on an issue" },
    "foundBy": "planner",
    "decision": { "type": "excluded", "reason": "The tracker sends no events for closed issues" }
  }
]
```

| Field | Meaning |
|-------|---------|
| `id` | Short kebab-case ID, unique in the plan |
| `expected` | One result a user would notice |
| `basis` | `explicit`: the request or a protected scenario states it. `inferred`: a concrete case the request speaks about, where a literal reading gives the opposite of the outcome it asks for. It adds no condition and no obligation; most plans have none |
| `source` | The quote from the request, or the ID of the protected scenario |
| `foundBy` | `planner` or `critic` |
| `decision` | `covered` with an `item` and an optional `criterion`; `added: true` marks a criterion that was added for this entry. Or `excluded` with a `reason`. Absent means undecided |

An entry is **open** while no active item or criterion covers it and nobody excluded it with a reason. An undecided entry from a protected scenario counts as covered when an active criterion names that scenario in `metadata.scenario`.

The quality lint checks five rules. Each one is an error, so finalize exits with code 3, and the dashboard's Done button and `pan plan done` refuse the same plan:

| Rule | Fails when |
|------|------------|
| `behavior-invalid` | An entry does not have the shape above |
| `behavior-duplicate` | Two entries have the same ID |
| `behavior-link-unknown` | The linked item or criterion is missing, cancelled or deferred, or `added` is set without a criterion |
| `behavior-exclusion-reason` | An excluded entry has no reason |
| `behavior-undecided` | An `explicit` entry is open |

An open `inferred` entry does not fail the lint. It stays in the list without an owner, so the person who approves sees the risk. Overdeck never adds an item, a criterion or a NonGoal by itself.

For a flagged plan, the critic writes its own list from the request before it gets the draft, and finalize merges that list into the draft (`mergeCriticBehaviors`). An entry whose ID or expected text is already there is not added again, and a decision in the plan always wins. Finalize stops once, with exit code 5, for the new entries that nothing covers; the next run finds them recorded and goes on. The planner answers each one with `decision`.

`pan plan finalize` prints every entry with its expected result, source and owner, `--json` returns the same rows as `expectedBehaviors`, and `pan scope show <issue>` prints them after promotion.

The list is not part of the plan digest, so a link or an exclusion does not make a plan critique stale; adding a criterion does, because it changes an item. The plan-integrity check does cover the list: after finalize, a changed decision fails it like any other plan change. A plan without the field behaves as before; finalize prints one warning line, except on the small path (`pan start --plan inline`).

### files_scope entries

A `files_scope` entry naming an existing file is accepted whether or not it has an extension: write `Makefile`, `services/mcp-relay/Dockerfile` or `sync-sources/hooks/codex-notify-hook` directly, never `./Makefile*`. The lint judges each entry in this order:

1. Empty, containing `**`, ending in `/`, or a bare wildcard with no `/` (e.g. `*.ts`) — rejected as too broad.
2. Any other entry containing `*` — accepted (a narrow glob).
3. An entry whose last path segment contains a `.` — accepted (it looks like a file).
4. An extensionless entry that is a directory on disk — rejected.
5. An extensionless entry that is a file on disk, or whose basename is a well-known extensionless filename (`Makefile`, `Dockerfile`, `LICENSE`, `README`, ...) — accepted.
6. Anything else — rejected, with a message naming the glob to write (e.g. `hooks/new-hook*`) if the item is creating the file.

Write the plain path of an extensionless file instead of a glob like `./Makefile*`. A glob hides a real overlap between items (`scopesOverlap` does not match `Makefile` against `./Makefile*`) and is skipped by the plan-freshness check, so a deleted file goes unnoticed.

### Projected-surface lint

When a plan's items declare `metadata.files_scope` entries, the lint counts distinct files and subsystems and enforces these thresholds:

- **Maximum files:** 25 distinct files across all items' `files_scope`
- **Maximum subsystems:** 6 distinct subsystems (extracted as the first two segments of each file path, e.g., `src/dashboard` from `src/dashboard/frontend/src/...`). All files directly at the repository root (no `/` in the entry) count together as one subsystem.

A change exceeding either threshold is rejected with an error message. To override the thresholds, the plan's `metadata` object must include a non-empty `sizeJustification` string explaining why the scale is necessary.

**Rationale:** Large, fragmented changes tend to create review cycles that don't converge — finding counts drop, then rise again — because there are too many independent areas to coordinate in one PR. Enforcing this limit at plan-finalize time catches oversized changes early and encourages decomposition into sibling issues.

**Example override:**
```json
{
  "plan": {
    "metadata": {
      "sizeJustification": "Dashboard redesign requires coordination across 7 subsystems (DX/UX commitment); decomposition would require async coordination and delay ship"
    },
    "items": [ /* ... 30 files across 7 subsystems ... */ ]
  }
}
```

### Ownership and shared interfaces (PAN-7864)

`files_scope` keeps two items out of the same file. It does not notice that two items with different files build against different facts. A plan states those facts in five optional fields:

- A **behavior** is a short phrase for one thing the change does. Exactly one active item `owns` it. Other items may name it in `excludes` (not their job) or in `reviews` (they check it and do not build it). What nobody builds is a NonGoal, not an exclude.
- A **shared interface** is a named place where the work of two items meets: an event, a key, a payload, a route or a file format. Each side states in `interfaces` what it expects there, and both sides have the same text.
- An **integration check** proves that both sides work together. The plan names one owner for it.

**Example.** Items `handler`, `queue` and `audit` have different files. The agreed key of a webhook job is the event ID: two deliveries of the same event start one job, and a later distinct event on the same issue starts another job.

```jsonc
// items[].metadata of handler
"excludes": ["start one job per event"],
"interfaces": [{ "name": "webhook job key", "expects": "event ID" }]

// items[].metadata of queue
"owns": ["start one job per event"],
"interfaces": [{ "name": "webhook job key", "expects": "event ID" }]

// items[].metadata of audit
"reviews": ["start one job per event"]

// plan.metadata
"integrationChecks": [{
  "interface": "webhook job key",
  "owner": "queue",
  "check": "Two deliveries of the same event start one job; a later distinct event on the same issue starts another job"
}]
```

If `handler` stated `delivery ID` instead, each delivery would get its own key and one event could start two jobs. Finalize then refuses the plan: `Items handler and queue disagree on "webhook job key": handler expects "delivery ID", queue expects "event ID". Agree on one text and copy it into each item.`

`checkOwnership` in `packages/xbrief/ownership.mjs` applies these rules. Only active items count; a cancelled item does not. An item without an ID is named by its position, `@0`.

| Rule | When | Severity |
|------|------|----------|
| `ownership-invalid` | A field has another shape than above, or an empty text | error |
| `owner-duplicate` | Two or more items own one behavior | error |
| `owner-missing` | `excludes` or `reviews` names a behavior that no active item owns | error |
| `ownership-contradiction` | One item owns a behavior and also excludes or reviews it | error |
| `interface-conflict` | The `expects` texts of one interface differ | error |
| `interface-one-sided` | Only one item declares the interface, often because of a typo in the name | warn |
| `integration-owner-missing` | Two or more items share an interface, and no check names an active owner | error |
| `integration-owner-duplicate` | Two or more checks for one interface | error |
| `integration-owner-unknown` | `owner` is not the ID of a plan item | error |
| `integration-interface-unknown` | A check names an interface that no active item declares | error |

Behaviors and interface names are compared without case and extra white space. `expects` keeps its case, because `eventId` and `eventID` are different JSON keys. The check compares only these fields; it reads no code and no prose. An error fails `pan plan finalize` with exit code 3, and the readiness report ends with a section `ownership and interfaces`. A plan without the fields gets no issue. The rules change nothing about file overlaps, waves or slot eligibility: a reviewer that shares a file with the owner is still a file conflict.

### Requirement trace coverage

Finalize prints `[warn] trace-uncovered` for each requirement ID (`FR-1`, `NFR-2`) that starts a line of the PRD and that no active item lists in `metadata.traces`. It never fails finalize. Cancelled items do not count as coverage.

A retired requirement is skipped (PAN-7001). It is retired when `Retired` is the first word after its ID, in any case and with any punctuation or Markdown between them: `- **FR-3** Retired 2026-12-21: no enable flag`. One such line retires the ID for the whole PRD. Other wording, such as "Moved to PAN-1; retired here", still warns. A live requirement must not start with the word `Retired`, because the lint would skip it.

### Advisory semantic AC review (PAN-4372)

`ac-not-observable` (the keyword rule above `OBSERVABLE_TERMS` in `src/lib/xbrief/quality-lint.ts`) stays the gate: it is the only check that can fail finalize over an acceptance criterion's wording. When the `jevAcceptanceCriteriaReview` background-AI feature is on and Jev is configured, finalize additionally sends one Jev request for the whole plan and may print `[warn] ac-semantic-not-observable` (the AC's title doesn't name an observable behavior) or `[warn] ac-semantic-compound` (the AC bundles more than one independent behavior) alongside the existing quality warnings. This semantic review is advisory only — it never blocks finalize and never changes its exit code, in either the keyword-rule-off or Jev-unavailable case. Its thresholds (`JEV_AC_OBSERVABLE_MIN_NOUL`, `JEV_AC_COMPOUND_MAX_NOUL`) live in `src/lib/jev/questions.ts`. A failed request prints one dim `ℹ Jev acceptance-criteria review did not run (<reason>)` line; an unavailable or skipped review prints nothing. A local shadow log under `~/.overdeck/jev/eval-log/acceptance-criteria/` records each reviewed AC's id and Nouls (never its title) for offline threshold tuning. See [`configuration/jev.mdx`](../configuration/jev.mdx) for what Jev sends and the feature toggle.

---

## Resilience

The `readPlan()` function in `src/lib/xbrief/io.ts` normalizes flat format plans to the canonical nested format for backwards compatibility. The normalizer handles:

- `issue`, `issueId`, `issue_id`, `id` → `plan.id`
- `description` → `narrative.Action`
- `difficulty` → `metadata.difficulty`
- `acceptance[]` (string array) → `items[]` with `metadata.kind: "acceptance_criterion"`

---

## Divergence from deft

Overdeck adapts deft's lifecycle model for multi-agent, multi-issue orchestration:

| deft Constraint | Overdeck Divergence |
|-----------------|----------------------|
| One `plan.xbrief.json` per project | N concurrent xBRIEFs per project (one per issue) |
| Serialized changes | N agents on N issues in parallel, each in its own workspace |
| `history/changes/` folder structure | Issue-keyed filenames in `specs/` |
| Status = directory location | Status = JSON field (files never move) |
| `specification.xbrief.json` required | Optional (exists in repo but not enforced) |
| `playbook-{name}.xbrief.json` | Overdeck uses skills for this |

The xBRIEF format itself works without modification — it's the single-plan-per-project constraint that Overdeck relaxes.
