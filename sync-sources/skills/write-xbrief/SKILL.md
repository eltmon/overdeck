---
name: write-xbrief
description: >
  Write an xBRIEF spec and continue.json directly — without launching the interactive
  planning agent. The workspace copy lives in the runtime dir `.overdeck/`; finalize
  reads it and promotes the canonical spec to `.pan/specs/` in the project repo. Use when the work is well-understood
  and the agent can author the plan from the issue body and codebase alone.
  Also use when you ARE the work agent on the small path (`pan start --plan inline`) and plan before implementing.
  Covers the full xBRIEF v0.8 schema, continue.json format, task sizing rules,
  and the `pan plan finalize` handoff command.
triggers:
  - write xbrief
  - create xbrief
  - write spec.vbrief.json
  - skip planning agent
  - self-plan
  - author plan
  - create plan manually
  - write plan without planning agent
allowed-tools:
  - Bash
  - Read
  - Write
  - Grep
  - Glob
---

# Write xBRIEF — Direct Plan Authoring

Use this skill when you want to author an xBRIEF plan directly, bypassing the interactive planning agent. This is appropriate when:

- The work is well-scoped and doesn't need a Q&A discovery session
- You are a work agent on the small path (`pan start <id> --plan inline`), whose spec is still provisional; any other work agent asks for re-planning, because `pan plan finalize` refuses it
- The issue is small enough that a full planning session would cost more than the work itself
- You need to rewrite or patch a broken xBRIEF before continuing work

After writing the plan, run `pan plan finalize` to materialize xBRIEF tasks and promote the spec to `.pan/specs/` in the project repo (or the configured plan-home repo for polyrepo projects).

---

## Step 1 — Explore First

Before writing a single line of JSON, read the issue and explore the relevant code. A plan written without codebase context will have wrong file paths, wrong difficulty estimates, and spurious edges.

Minimum exploration:
- Read the issue body and the canonical PRD at `.pan/drafts/<issue-id-lowercase>.md` in the project repo
- Grep for the primary symbols, commands, or files the issue mentions
- Identify which subsystems are affected and how many files will change
- Check `.pan/specs/` in the project repo for an existing issue spec

---

## Step 2 — Write `.overdeck/spec.vbrief.json`

The file goes at `.overdeck/spec.vbrief.json` in the workspace root and MUST conform to xBRIEF v0.8. The workspace copy lives in the runtime dir `.overdeck/`; finalize reads it and promotes the canonical spec to `.pan/specs/` in the project repo with the `.xbrief.json` extension, committed on the feature branch.

### Full schema

```json
{
  "xBRIEFInfo": {
    "version": "0.8",
    "created": "<ISO 8601 timestamp>",
    "author": "overdeck/<VERSION>",
    "description": "Plan for <ISSUE-ID>: <issue title>"
  },
  "plan": {
    "id": "<issue-id-lowercase>",
    "title": "<issue title>",
    "status": "approved",
    "uid": "<UUID v4>",
    "author": "agent:<model-slug>",
    "sequence": 1,
    "created": "<ISO 8601 timestamp>",
    "updated": "<ISO 8601 timestamp>",
    "references": [
      { "uri": "<issue URL>", "label": "<ISSUE-ID>", "type": "issue" }
    ],
    "tags": ["<relevant tags>"],
    "narratives": {
      "Problem": "<what problem this solves>",
      "Proposal": "<the approach chosen>",
      "NonGoals": "<explicitly out of scope; behaviors this issue must NOT introduce — one per line, prefixed '- '>"
    },
    "autoDecisions": [],
    "items": [
      {
        "id": "<short-kebab-id>",
        "title": "<task title>",
        "status": "pending",
        "priority": "medium",
        "created": "<ISO 8601 timestamp>",
        "metadata": {
          "difficulty": "trivial|simple|medium|complex|expert",
          "kind": "docs|api|backend|frontend|infra|test|refactor|design|spike|research|decision",
          "issueLabel": "<issue-id-lowercase>",
          "files_scope": ["src/path/to/file.ts"],
          "files_scope_confidence": "high",
          "verify_commands": ["npx vitest run tests/unit/path/to/file.test.ts"],
          "expected_outputs": ["file.test.ts passes"],
          "readiness": "ready",
          "traces": ["FR-1", "NFR-2"],
          "requiresInspection": false,
          "inspectionDepth": "fast",
          "foundationFor": []
        },
        "narrative": { "Action": "<what needs to be done>" },
        "items": [
          {
            "id": "<parent-id>.ac1",
            "title": "<specific testable acceptance criterion>",
            "status": "pending",
            "metadata": { "kind": "acceptance_criterion" }
          }
        ]
      }
    ],
    "edges": [
      { "from": "<source-item-id>", "to": "<target-item-id>", "type": "blocks" }
    ]
  }
}
```

### Field rules

| Field | Rule |
|-------|------|
| `plan.id` | Issue ID in **lowercase** — e.g. `"pan-1234"`. Never `issueId`, never `issue_id`. |
| `plan.uid` | Fresh UUID v4. Generate with `node -e "console.log(crypto.randomUUID())"`. |
| `plan.status` | Must be `"approved"` when written by a self-planning agent (skip `draft`/`proposed`). |
| `items[].status` | One of: `draft`, `proposed`, `approved`, `pending`, `running`, `completed`, `blocked`, `cancelled`, `failed`. Use `"pending"` for new items. |
| `items[].metadata.kind` | Required routing category: `docs`, `api`, `backend`, `frontend`, `infra`, `test`, `refactor`, `design`, `spike`, `research`, or `decision`. A `research` item ends in a document and a `decision` item in a recorded choice; neither makes a commit, so its `files_scope` may be `[]`, and the work agent closes it and its ACs with `pan task done <issue> <item> ... --evidence <path>` or `--result "<text>"`. Every other kind, `spike` included, needs a commit. Never tell the work agent to skip `pan task done` or to track status in `continue.json`. Use these kinds, or the project's `push_policy` (with `push_policy: operator` an item closes on its local commit and the operator does the pushing). |
| `plan.narratives.NonGoals` | Required narrative. List everything discovery established as out of scope (`"none"` if genuinely nothing); review enforces these as must-not constraints. |
| `plan.metadata.expectedBehaviors` | List of results the request must lead to, written before the items: `{ "id", "expected", "basis": "explicit" or "inferred", "source": { "type": "request", "quote" } or { "type": "scenario", "id" }, "foundBy": "planner", "decision" }`. `decision` is `{ "type": "covered", "item", "criterion" }` (plus `"added": true` when you added the criterion for it) or `{ "type": "excluded", "reason" }`. Finalize fails for an `explicit` entry that nothing covers or excludes; leave `decision` out to keep an `inferred` entry visible. Add an `inferred` entry only for a concrete case where a literal reading contradicts the requested outcome, without a new condition or obligation; most plans have none. Without the field finalize prints a warning; the small path does not need it. |
| `items[].metadata.files_scope` | Required `string[]` of files/globs this item is expected to touch. Use concrete paths or narrow globs, not broad repo-wide patterns. An extensionless file (`Makefile`, `Dockerfile`, a hook script) is written by its plain path, never a glob like `./Makefile*`: a glob hides overlaps between items and skips the freshness check. A directory is always rejected. For a new extensionless file with no well-known name, write `path/new-hook*` (or `./new-hook*` at the repo root). |
| `items[].metadata.files_scope_confidence` | Required confidence in `files_scope`: `"high"`, `"medium"`, or `"low"`. |
| `items[].metadata.verify_commands` | Required for slot-eligible items. List commands that verify this item before slot merge, e.g. `["npx vitest run tests/unit/foo.test.ts"]`. Never list the full lint or a changed-file lint; the work agent lints once before `pan done`. One narrow guard for the files the item edits, such as `npm run lint:docs`, is fine. List the full type-check only on an item that changes exported types or signatures that later items consume; the full gates run once before `pan done`. |
| `items[].metadata.expected_outputs` | Required for slot-eligible items. List the observable evidence expected from `verify_commands`, e.g. `["foo.test.ts passes"]`. |
| `items[].metadata.readiness` | Required static parallel-safety classification: `"ready"` when the item can run in its own slot after DAG blockers complete, `"sequential"` only when it must remain serialized after prerequisites, and `"needs_refinement"` when it must be split or clarified. Incoming `blocks` edges do not imply `"sequential"`; edges control dispatch order. |
| `items[].metadata.traces` | Optional `string[]` of PRD requirement IDs (`FR-1`, `NFR-2`) this item satisfies. |
| `items[].metadata.owns` | Optional `string[]`: behaviors this item builds, each a short phrase, e.g. `["start one job per event"]`. One behavior has one owner. |
| `items[].metadata.excludes` | Optional `string[]`: behaviors that another active item owns and this item must leave alone. What nobody builds goes in `NonGoals`. |
| `items[].metadata.reviews` | Optional `string[]`: behaviors that another active item owns and this item checks independently, without building them. |
| `items[].metadata.interfaces` | Optional `[{ "name", "expects" }]`. Declare one when an active item produces data that another consumes (event, key, payload, route, file format). Copy the same `expects` text into both items, e.g. `[{ "name": "webhook job key", "expects": "event ID" }]`. |
| `plan.metadata.integrationChecks` | Required for each interface that two or more items share: `[{ "interface", "owner", "check" }]`. `owner` is the ID of the item that proves both sides work together, `check` the scenario it runs. Finalize refuses contradicting texts and missing, duplicate or unknown owners; see `docs/XBRIEF.md`, "Ownership and shared interfaces". |
| `items[].metadata.requiresInspection` | Required boolean. There is no blocking inspection gate anymore (PAN-3917) — this only decides whether a standing tier-supervisor subscribes to this item's commits (`flagged` subscription policy). Default `false`; set `true` for genuinely risky items (schema/migration changes, auth, money paths). |
| `items[].metadata.inspectionDepth` | Required when `requiresInspection` is `true`: `"fast"` or `"deep"`, how closely the supervisor should read commits. |
| `items[].metadata.foundationFor` | Required non-empty `string[]` when `requiresInspection` is `true`: the downstream item IDs that build on this one. `quality-lint.ts` rejects `requiresInspection: true` with an empty or missing list. |
| nested `items` with `metadata.kind: "acceptance_criterion"` | Each item must have at least one acceptance-criterion child item. |
| `plan.memberProjects` | Only for an issue that spans registered projects: exactly the issue's ready member project keys, home first, in host-record order. Omit it for an ordinary issue. See "Issues that span registered projects" below. |
| `items[].repo` | On the item itself, not under `metadata`. The member project key the item works in. Absent means the home project. Child acceptance criteria inherit the parent's `repo`; do not set it on them. |
| `items[].releasePrereqs` | On the item itself, not under `metadata`. Optional `[{ "project": "<key>", "issue": "<ISSUE-ID>", "tag": "<exact tag>" }]`: the item waits until that exact tag in that project contains the issue's merge. Never name this plan's own issue; use a `blocks` edge instead. |

### Issues that span registered projects

An issue spans projects when other registered projects are attached to it as member worktrees (`pan workspace add-repo <ws> --project <key>`). The plan never attaches a project: attach first, then plan. For such an issue:

- Set `plan.memberProjects` to exactly the ready member keys, home first, in host-record order.
- Every actionable item in a spanning plan names one repo: set `items[].repo` to one ready member key. An item with no `repo`, or with a key that is not a ready member, fails finalize.
- Split work that touches two repos into two items, one per repo, joined by a `blocks` edge from the producer to the consumer.
- Give every member project at least one actionable item, or ask the operator to detach it.
- For a single-project issue, omit `memberProjects` and `repo` (or set them to the home key only).

`pan plan finalize` checks these rules against the host membership record (`member-projects-mismatch`, `item-repo-missing`, `item-repo-foreign`, `member-without-items`, `release-same-issue`).

---

## Step 3 — Write `.overdeck/continue.json`

The continue file records decisions and hazards so the work agent (and review/test agents) have context that isn't in the xBRIEF narrative.

```json
{
  "version": "1",
  "issueId": "<ISSUE-ID-UPPERCASE>",
  "created": "<ISO 8601 timestamp>",
  "updated": "<ISO 8601 timestamp>",
  "gitState": { "branch": "<current branch>", "sha": "<short sha>", "dirty": false },
  "decisions": [
    { "id": "D1", "summary": "<decision text>", "recordedAt": "<ISO 8601 timestamp>" }
  ],
  "hazards": [
    { "id": "H1", "summary": "<risk or edge case>", "mitigation": "<how to handle it>" }
  ],
  "tasksMapping": {},
  "agentModel": "agent:<model-slug>"
}
```

Rules:
- `version` must be `"1"`
- `issueId` must be uppercase (e.g. `"PAN-1234"`)
- `tasksMapping` stays `{}` — `pan plan finalize` populates it

---

## Step 4 — Finalize

From the workspace root, run:

```bash
pan plan finalize
```

This atomically:
1. Reads the workspace spec at `.overdeck/spec.vbrief.json`
2. Creates xBRIEF tasks through the canonical writer (one per `items[]` entry, edges respected)
3. Sets `plan.status` to `"proposed"`
4. Promotes the canonical spec to `.pan/specs/<YYYY-MM-DD>-<ISSUE>-<slug>.xbrief.json` in the project repo
5. Commits and pushes the feature branch, then transitions the tracker issue to Planned


---

## Task sizing rules

Estimate the changed lines of code, tests and docs together (not the files under `.pan/`), then choose the number of items:

| Expected changed lines | Items | PRD lines, at most |
|---|---|---|
| under 300 | 1 to 3 | 80 |
| 300 to 899 | 3 to 5 | 140 |
| 900 and more | 5 to 8; above 8, split into sibling issues or give the reason in the PRD | 200 |

Each fact has one home: the how, the why and the decisions go in the PRD, and acceptance criteria, NonGoals, files and commands go only in the xBRIEF. With a PRD, an item's `narrative.Action` is `Follow WI-2 of .pan/drafts/<issue>.md: <one sentence>` plus only what the PRD lacks; without one, it keeps the full text.

**Start with one item and split only for a reason.** Every item costs a commit, a push and a test run. Split off a part when at least one of these is true:
- It can be reverted on its own and leaves the tree working.
- It can be built at the same time as another item, because they touch different files.
- Later items build on it, and a wrong choice in it would mean redoing them.

**Do not split** by phase of the PRD, by file, by command or by layer. Mechanically identical changes (ten renames, ten provider flips) are one item. A test and the docs of a change belong to the item that makes the change. Two parts that cannot be reverted separately are one item.

---

## Edge semantics

Add an edge only when there is a **real** dependency:

| When to add `blocks` edge | When NOT to add |
|---------------------------|-----------------|
| B consumes a file/type/value A produces | Narrative flow ("feels like it should come second") |
| Both items modify the same file | Readability preference |
| B can't start until A reaches a specific state | Defensive sequencing "just in case" |

Absent edges = permission for the work agent to run items in parallel. A spurious edge silently forces serialization that was never intended.

Edge types: `blocks` (hard), `informs` (soft/advisory), `invalidates`, `suggests`

---

## Difficulty rubric

| Level | When |
|-------|------|
| `trivial` | Typo, comment, formatting only |
| `simple` | Bug fix, single file, obvious change |
| `medium` | New feature, 3–5 files, standard patterns |
| `complex` | Refactor, migration, 6+ files, some risk |
| `expert` | Architecture, security, performance, high risk |

---

## Quick checklist

Before running `pan plan finalize`:

- [ ] `.overdeck/spec.vbrief.json` has exactly two top-level keys: `xBRIEFInfo` and `plan`
- [ ] `plan.id` is lowercase issue ID
- [ ] `plan.uid` is a fresh UUID v4
- [ ] `plan.status` is `"approved"`
- [ ] Every item has `metadata.kind`
- [ ] Every item has `metadata.files_scope`, `metadata.files_scope_confidence`, and `metadata.readiness`
- [ ] Every slot-eligible item has `metadata.verify_commands` and `metadata.expected_outputs`
- [ ] Every item has `metadata.requiresInspection`; items with `requiresInspection: true` also have `metadata.inspectionDepth` and a non-empty `metadata.foundationFor`
- [ ] Every item has at least one nested `items` AC entry
- [ ] For a spanning issue: `plan.memberProjects` lists the ready members in order, and every item names one `repo`
- [ ] Items that share data declare the interface with the same `expects` text, and `plan.metadata.integrationChecks` names one owner for it
- [ ] No spurious edges
- [ ] `.overdeck/continue.json` written with at least one `decisions[]` entry

---

## See also

- `docs/XBRIEF.md` — full schema reference and lifecycle states
- `/pan-plan` — start the interactive planning agent instead
- `pan plan finalize --help` — finalization flags
