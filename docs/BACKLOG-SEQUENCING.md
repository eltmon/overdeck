# Backlog Sequencing

The backlog sequence (`.pan/backlog/sequence.md`) ranks the open backlog and stores its dependency and conflict-zone model. PAN-6394 landed the schema, the write door and the correction routes this document describes. Most of what the model is *for* — holding pickup back, showing wait reasons, the correction UI and a book from an epic — is still ahead.

## Status

| Part | Status |
| --- | --- |
| Schema v2 (zones, one stored edge form, no `informs`), the write door's canonical form, cycle refusal, the result file, the sequencer prompt and role file | **Live** (PAN-6394) |
| `GET /api/backlog/sequence` returns edges and zones; the graph does not draw a dismissed edge | **Live** (PAN-6394) |
| Three correction routes: `POST /api/backlog/sequence/dependency`, `/zone-membership`, `/zones` | **Live** (PAN-6394) |
| Pickup enforcement, wait reasons (`blocked-by` / `zone-busy` / `no-slot`), effective zones from a plan's `files_scope` | **Not live** — [#6395](https://github.com/eltmon/overdeck/issues/6395) |
| Correction UI (confirm/dismiss/add a dependency, add/remove a zone) and the one-issue focus graph | **Not live** — [#6396](https://github.com/eltmon/overdeck/issues/6396) |
| The backlog Home panel (pipeline first, then what starts next, then what waits and why), built as the shared list in `components/backlog/list/` | **Live** (PAN-6397); its Waiting rows appear when #6395 supplies wait reasons |
| A book from an epic's sub-tree (`selectStartable`-aware ordering, zone serialization, prereqs) | **Not live** — [#6398](https://github.com/eltmon/overdeck/issues/6398) |

Today a dependency or zone holds nothing back: `pan backlog next`, the Flywheel and the pickup gate read the sequence's `gate`/`planning` fields exactly as before. The sections below describe the full model from the parent strategy ([`.pan/drafts/pan-6393.md`](../.pan/drafts/pan-6393.md)); each one says what is built and what still needs the issue above it.

## The model

### Hard dependency: order

"A unblocks B" means B must not start until A has landed. It is stored as one edge, `{ from: A, to: B, type: 'unblocks', source, confidence }` — edges are the only stored form; `dependsOn` is a derived mirror, never an input on a version 2 document (see "Version rules" below).

An edge's source is `github-ref` (the issue body says `depends on #N`, `blocked by #N` or `requires #N`), `operator` (the operator added or dismissed it), or `ai-inferred` (the sequencer's own analysis, confidence 0–1). An edge is **enforced** when it is not dismissed and either its source is `operator` or `github-ref`, or its confidence is at least `ENFORCE_CONFIDENCE` (0.7); `isEnforcedEdge()` in `src/lib/backlog/types.ts` is the one place that decides this. The operator can reject a dependency: the rejection is stored as an operator edge with `dismissed: true`, and the write door then drops any non-operator edge with the same `from`, `to` and `type` so the sequencer cannot bring it back (canonicalizeSequence step c, below). The enforced `unblocks` edges must form no cycle; the write door refuses a document that has one (see "Cycle refusal").

**Live today:** the storage, the enforced/dismissed rules, and the cycle refusal. **Not live:** anything that reads this model to decide what can start — that is #6395's `selectStartable` and its wait reason `blocked-by`.

### Conflict zone: mutual exclusion in time, not order

Issues in the same zone must not be in flight together; there is no "first" and "second" by logic, only by whoever starts first. A zone is a named group, not a pairwise edge — ten issues in one zone would otherwise be 45 edges.

The zone catalog is the top-level `zones: [{ id, title, paths, source }]` array; `id` is kebab-case, `paths` are globs, `source` is `operator` or `ai-inferred`. A node carries its own `zones: [{ zone, source, confidence, excluded? }]`. The sequencer's own guess is `source: 'ai-inferred'`; an operator entry (`source: 'operator'`, optionally `excluded: true`) always wins over an ai-inferred entry for the same zone, and a pass never changes an operator entry.

**Live today:** the catalog and node storage, the write door's preservation and cleanup rules (D-2, D-3, step e), and the three correction routes. **Not live:** computing an issue's *effective* zones from a plan's `files_scope` and holding pickup back for them — that is #6395.

### Epic containment: membership only

A `contains` edge (`from` = epic, `to` = child) says the child belongs to the epic. It never orders anything and never blocks anything. Build order among children is stated with `unblocks` edges between the children, never through containment. The write door drops a non-operator `unblocks` edge between an epic and its own member, at any depth, in either direction (FR-30, canonicalizeSequence step d2) — this is the fix for the live PAN-2642/PAN-570 contradiction the parent PRD found (an epic both containing and blocking the same issue).

**Live today:** storage, the membership computation (`epicMembers()` in `sequence-canonical.ts`), and the epic/member edge prohibition.

### `informs` edges are removed

The edge type is deleted. The parser drops an `informs` edge from a document of any version, before validating the rest of the edges (D-4) — a document that still has one is never refused for it, the edge is simply gone from the parsed result. A version 1 document's `dependsOn` pairs become `unblocks` edges on upgrade (see "Version rules"). The sequencer prompt and role file no longer use the word.

**Live today:** all of it.

### Rank and pickup order

Rank is priority — what is most valuable next if nothing held it back — not the position a person is shown. The write door renumbers every rank to 1…N with no ties and no gaps on every write, both paths: sort by `rank` ascending, then `score` descending, then issue id ascending, and assign by position (canonicalizeSequence step f). To insert a new issue between rank 16 and 17, the sequencer submits `16.5`. This also fixes [#3498](https://github.com/eltmon/overdeck/issues/3498) (86 ranks shared by more than one node in the live file).

**Live today:** the renumbering. **Not live:** deriving *pickup* order from rank plus the enforced dependencies (priority inheritance, the effective key, the topological sort) — that is #6395's job; `pickup.ts` does not read edges or zones yet.

### Selecting what starts

Not live. The parent PRD specifies one pure function, `selectStartable()` in `src/lib/backlog/pickup.ts`, that walks pickup order once, holding issues back for an unsatisfied enforced blocker (`WaitReason.blocked-by`), a zone another in-flight issue holds (`zone-busy`), or a full agent slot (`no-slot`). Nothing in this issue changes what starts; see [#6395](https://github.com/eltmon/overdeck/issues/6395) for the function and its tests.

### An epic's sub-tree becomes an order book

Not live. The parent PRD specifies the full procedure — walk `contains` edges to any depth, skip members that cannot join another book, compute and reduce hard prerequisites, topologically order by prerequisite and effective key, serialize per zone so two zone-sharing members never run together, write every item to Lane A, and preview before writing. See [#6398](https://github.com/eltmon/overdeck/issues/6398).

## The version 2 schema

```json
{
  "version": 2,
  "project": "overdeck",
  "generatedAt": "2026-12-20T00:00:00Z",
  "model": "claude-opus-5-5",
  "pass": "incremental",
  "openCount": 2,
  "zones": [
    { "id": "dashboard-server", "title": "Dashboard server", "paths": ["src/dashboard/server/**"], "source": "operator" }
  ],
  "nodes": [
    {
      "issue": "PAN-1",
      "rank": 1,
      "size": "M",
      "importance": "high",
      "score": 90,
      "condition": "ok",
      "dependsOn": [],
      "zones": [{ "zone": "dashboard-server", "source": "operator", "confidence": 1 }],
      "why": "Foundation for the write door.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2",
      "rank": 2,
      "size": "S",
      "importance": "medium",
      "score": 70,
      "condition": "ok",
      "dependsOn": ["PAN-1"],
      "zones": [],
      "why": "Depends on PAN-1.",
      "gate": "auto",
      "planning": "auto"
    }
  ],
  "edges": [
    { "from": "PAN-1", "to": "PAN-2", "type": "unblocks", "source": "operator", "confidence": 1 }
  ]
}
```

`EdgeType` is `'unblocks' | 'contains'` — no `'informs'`. `SequenceEdge` gains an operator-only `dismissed?: boolean`. `SequenceNode` gains `zones: ZoneMembership[]`. `SequenceDoc` gains the top-level `zones: SequenceZone[]` catalog. `SEQUENCE_VERSION`, `ENFORCE_CONFIDENCE`, `ZONE_ID_RE`, `isEnforcedEdge()`, `compareIssueIds()` and `withDependsOnMirror()` are exported from `src/lib/backlog/types.ts`.

## The write door

`writeSequenceMd()` (`src/lib/backlog/sequence-io.ts`) is the only writer of `sequence.md`. Every call runs through `canonicalizeSequence()` (`src/lib/backlog/sequence-canonical.ts`), in this order:

| Step | What it does | Path |
| --- | --- | --- |
| (a) | Keep the prior file's operator edges, dismissed ones included | Sequencer only — `mergeOperatorState()`, called when the prior file parsed |
| (b) | Keep the prior file's operator zones and zone entries (plus a prior ai-inferred zone a kept operator entry still names, D-3) | Sequencer only — `mergeOperatorState()` |
| (c) | Drop a non-operator edge with the same `from`/`to`/`type` as an operator edge | Every write |
| (d) | Drop a non-operator `unblocks` edge whose `from` or `to` is not a node | Every write |
| (d2) | Drop a non-operator `unblocks` edge between an epic and its own member (FR-30) | Every write |
| (e) | Drop a node's zone entry naming a zone missing from the catalog | Every write |
| — | Refuse a cycle in the enforced edges (throws `SequenceCycleError`, D-8) | Every write, after step (e) |
| (f) | Renumber ranks 1…N by sorted position | Every write |
| (g) | Rewrite the `dependsOn` mirror from the edges; set `version: 2` | Every write |

On the **operator-edit path** (`operatorEdit: true`, used by all three correction routes and the existing gate/planning routes), steps (a)/(b) are skipped — the submitted document already carries the operator's own intended state — but (c) through (g) still run. On the **sequencer path**, (a)/(b) run first whenever the prior file parsed (D-2: operator state always comes from the prior file, never from the submission, so a pass that started before an operator edit and finishes after never echoes the edit away).

## Version rules and the rollback hazard

- **NFR-1 (forward and backward read).** A version 1 file still reads: `parseSequenceJson()` upgrades it, turning each `dependsOn` pair without a matching `unblocks` edge into one (ai-inferred, confidence 0.7), and always returns `version: 2`. An older build (the frozen parser fixture, `src/lib/backlog/__tests__/fixtures/parse-sequence-v1.ts`) still reads a version 2 file — it simply doesn't know about `zones` or `dismissed` and ignores them.
- **D-4 (`informs` always dropped).** At any version, before edge validation. A document that still has one is never refused for it.
- **D-6 (`dependsOn` is derived, not input, on version 2).** A version 2 document's `dependsOn` field is validated for shape only, then ignored; the parser and the write door both set it from the enforced edges via `withDependsOnMirror()`, so every reader — a route, the side panel, the table — sees the same derived value.
- **Rollback hazard.** An older build can still *read* a version 2 file (NFR-1), but if it *rewrites* one — for example, a plain gate change — it drops the `zones` catalog and every node's `zones` entirely, and turns a `dismissed: true` operator edge back into a live operator edge (it has no `dismissed` field to preserve, so the edge round-trips without it). Deploy order matters: do not run an older build against a project whose sequence.md already has zones or a dismissed edge an operator cares about.

## Correction routes

All three are admin-only: none has a `route-scopes.ts` row, and unlisted means admin (D-12), so an agent token cannot correct the sequence. Each starts with `rejectUnsafeDashboardMutationRequest()` and runs through `correctSequence()`, which maps a `SequenceEditResult` or a thrown error to a response (`src/dashboard/server/routes/backlog.ts`). Operator edits serialize through one queue, `editSequence()`, so two edits in flight at once never race each other's read-modify-write (FR-32).

| Route | Body | Success | `invalid` | `not-found` | `conflict` | Cycle |
| --- | --- | --- | --- | --- | --- | --- |
| `POST /api/backlog/sequence/dependency` | `{ from, to, action: 'add' \| 'dismiss' \| 'remove' }` | 200 | 400 — `from === to`, or an epic/member pair | 404 — `from`/`to` not a node; no edge to dismiss; no *operator* edge to remove (hints to use `dismiss` instead) | — | 409, message plus "Dismiss one of these dependencies first." |
| `POST /api/backlog/sequence/zone-membership` | `{ issueId, zone, action: 'add' \| 'exclude' \| 'clear' }` | 200 | 400 — `issueId` is an epic ("set zones on its children") | 404 — unknown issue or zone; no operator entry to clear | — | — |
| `POST /api/backlog/sequence/zones` | `{ action: 'create' \| 'update' \| 'delete', id, title?, paths? }` | 200 | 400 — non-kebab-case `id`, empty `title`/`paths` | 404 — `update`/`delete` on an unknown `id` | 409 — `create` on an existing `id` | — |

`applyDependencyEdit`, `applyZoneMembershipEdit` and `applyZoneCatalogEdit` (`src/lib/backlog/operator-edits.ts`) are pure: each mutates the given `SequenceDoc` in place and returns `{ ok: true }` or `{ ok: false, code, error }`. They never delete a non-operator edge or zone entry left behind by an edit — the write door's own canonicalize steps (c) and (e) clean those up on the next write.

## The result file

The sequencer writes its JSON to `sequenceResultPath(projectRoot)` (`src/lib/backlog/sequence-io.ts`): `.pan/backlog/sequence-result.json`, gitignored next to `manifest.json`. `pan backlog write-sequence <file>` deletes the file named by its argument — but only when it resolves to exactly that path, never any other argument — right after `writeSequenceMd()` returns and before the commit. On a validation error or a refused cycle the command returns before reaching that line, so the result file survives for the next pass to fix.

The commit and push happen only when `decideProjectArtifactCommit` (`src/lib/overdeck/project-artifact-policy.ts`, PAN-6945) allows it; otherwise the command prints `Backlog sequence saved in …; not committed: …` to stderr and `sequence.md` stays as the only record of the write.

## Gate mapping

The sequence file keeps the legacy `NodeGate` spelling for backward compatibility; the pickup vocabulary is normalized on read (X-3):

| `sequence.md` `gate` | Pickup gate (`normalizeGate()`, `src/lib/backlog/pickup.ts`) |
| --- | --- |
| `auto` | `auto` |
| `ready` | `promote` |
| `blocked` | `vetoed` |

## Topic index

CLAUDE.md's Topic Index links here as "Backlog sequencing: schema, write door, dependencies and zones".
