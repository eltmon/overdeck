plan-digest: 20abd1048702a998e58b535119f6856ecc5032e5c1e88eaba8b43cee2ee6fd3b

## blocks-the-design: Seven-day peak can forget a cold run

The PRD says a merge can turn a cached typecheck into a cold run, yet D-6 lets the larger cold peak expire after seven days ([PAN-6116.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6116/.pan/drafts/PAN-6116.md), lines 31 and 65). A worktree can run warm for eight days, record five smaller peaks, then check a broad change from main. `readGateFootprintEstimate` uses only the retained peaks ([quality-gate-memory.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6116/src/lib/cloister/quality-gate-memory.ts), lines 73–78), and admission subtracts that estimate from available memory (lines 176–180). In the PRD's own 3.4 GiB cold / 2.0 GiB warm example, the next cold run can therefore start with 1.4 GiB unreserved. The new rule delays the failure mode; it does not prevent it. Keep the known cold peak until there is a reliable way to distinguish a safe warm run before admission, or state and test another reservation rule that covers a cold run after the seven-day window.

## sharpens-framing: One-week check has no tracked action

The request calls for a one-week gate-time check. The PRD says the PR description will carry it for the Flywheel ([PAN-6116.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6116/.pan/drafts/PAN-6116.md), line 76), but neither xBRIEF item requires writing that description or creating a dated follow-up. An implementer can satisfy every acceptance criterion and finish without anyone running the check. Add a delivery criterion that records the post-merge check with an owner and date. If the median misses 128 seconds, investigate the slow samples before prescribing workspace cache seeding; the proposed log filter alone does not establish that first runs dominate.

```json coverage
[
  { "id": "local-incremental-lanes", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac1" },
  { "id": "lint-typecheck-inherits-cache", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac1" },
  { "id": "buildinfo-created", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac5" },
  { "id": "new-errors-reported", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac2" },
  { "id": "ci-path-unchanged", "result": "covered", "item": "incremental-lanes", "criterion": "incremental-lanes.ac3" }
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
