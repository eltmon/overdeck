plan-digest: a8f618e8d0cbb111daef562bdd9fd165afbfba5addd90a0a400fff6362e9e0be

## blocks-the-design: The timing check measures the wrong command

The PRD promises a second `npm run typecheck` at half the first run's time ([PAN-6116.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6116/.pan/drafts/PAN-6116.md), line 7). Its check runs `npm run pretypecheck` once, then times `npm run typecheck:lanes` twice (lines 50–55; criterion `incremental-lanes.ac5`). In [package.json](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6116/package.json), lines 130–132, each normal `npm run typecheck` also rebuilds contracts and timelapse through `pretypecheck`. The criterion could pass while the requested command fails its 50% target. Time two complete `npm run typecheck` invocations inside one outer gate admission, including both pretypecheck runs, and make that the acceptance criterion.

## blocks-the-design: Cold runs lose their memory reservation

The PRD keeps the same `chain:typecheck` footprint key (line 31), while acknowledging that five warm runs can lower its estimate to about 2.0 GB before a new workspace needs 3.4 GB (line 64). [quality-gate-memory.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6116/src/lib/cloister/quality-gate-memory.ts), lines 73–78 and 91–103, retains only the last five peaks; lines 176–180 admit against that estimate plus the soft reserve. At the admission boundary, a cold run can therefore consume roughly 1.4 GB of the reserve the plan says will absorb it. Keep a conservative cold estimate for the shared key, or distinguish cold and warm runs before admission. Verify the estimate used for a cold run after five warm runs.

## sharpens-framing: The weekly outcome has no check

The PRD lists a one-week median below 128 seconds as expected behavior ([PAN-6116.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6116/.pan/drafts/PAN-6116.md), line 10), but the draft marks `weekly-median` excluded and only measures a local rerun in `incremental-lanes.ac5`. The request's week-long result has no owner or measurement step. Add a dated post-merge check of admitted-without-waiting `typecheck` gate runs, with an owner and the below-128-second decision rule.

```json coverage
[
  { "id": "local-incremental-lanes", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac1" },
  { "id": "lint-typecheck-inherits-cache", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac1" },
  { "id": "second-run-faster", "result": "same-as", "behavior": "rerun-faster" },
  { "id": "buildinfo-created", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac5" },
  { "id": "new-errors-reported", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac2" },
  { "id": "ci-path-unchanged", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac3" },
  { "id": "gate-median-improves", "result": "same-as", "behavior": "weekly-median" }
]
```

```json expected-behaviors
[
  {
    "id": "local-incremental-lanes",
    "expected": "Local noEmit typecheck lanes use incremental TypeScript state in a lane-specific cache under the current worktree.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "when not under `CI`, add `--incremental --tsBuildInfoFile <worktree>/.cache/tsc/<lane-hash>.tsbuildinfo` for `--noEmit` lanes"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "incremental-lanes",
      "criterion": "incremental-lanes.ac1"
    }
  },
  {
    "id": "lint-typecheck-inherits-cache",
    "expected": "Dashboard and frontend typecheck scripts gain the same local incremental behavior through the admitted tsc wrapper.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "`scripts/lint-dashboard-types.sh:51` and `scripts/lint-frontend-types.sh` call `tsc-admitted.mjs`, so they inherit it."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "incremental-lanes",
      "criterion": "incremental-lanes.ac1"
    }
  },
  {
    "id": "buildinfo-created",
    "expected": "A local typecheck creates tsbuildinfo files in the worktree's .cache/tsc directory.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "`.cache/tsc/*.tsbuildinfo` exists"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "incremental-lanes",
      "criterion": "incremental-lanes.ac5"
    }
  },
  {
    "id": "new-errors-reported",
    "expected": "A type error introduced after an initial successful run is reported on the next run.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A type error introduced after the first run is still reported on the second."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "incremental-lanes",
      "criterion": "incremental-lanes.ac2"
    }
  },
  {
    "id": "ci-path-unchanged",
    "expected": "CI typecheck runs keep their existing path without incremental mode.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The CI path is unchanged (no `--incremental` under `CI`)."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "incremental-lanes",
      "criterion": "incremental-lanes.ac3"
    }
  }
]
```
