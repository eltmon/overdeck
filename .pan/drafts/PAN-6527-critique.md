plan-digest: 38124d8d7fd6a12cd9ee0beb88d5ac653fe9c8cf55a9d08394da6449c77a4c6a

## blocks-the-design: Review-required bookkeeping is ignored

The proposed `rev-list` filter in `.pan/drafts/PAN-6527.md`, lines 153-160, excludes every path in `BOOKKEEPING_PATH_GLOBS`. That list includes all of `.pan/**` and `.overdeck/memory/**` (`src/lib/cloister/bookkeeping-paths.ts`, line 21). The existing merge-door rule explicitly requires review for changes to `.pan/skills/**`, `.pan/skill-overrides/**`, `.pan/context/**`, `.overdeck/memory/**`, and symlinks or submodule pointers even under bookkeeping paths (`src/lib/cloister/bookkeeping-paths.ts`, lines 165-185 and 188-218). An approved PR with only an unpushed skill or context commit would therefore return `already-passed` from `requestReviewGuarded` (`src/dashboard/server/routes/workspaces/review-pipeline.ts`, lines 630-631), although its local tip contains a change the merge door requires review for. Replace the broad path exclusion with a check using the existing `pathsNeedingReview` rule, and add a case with a `.pan/skills/` commit above the approved head.

## blocks-the-design: Verdict markers skip the head-moved fallback

The PRD says its second GitHub read covers pushes from another clone or remote VM (`.pan/drafts/PAN-6527.md`, lines 72 and 331). Yet WI-2 retains `if (facts.approvedAtHead === true) return true` (`.pan/drafts/PAN-6527.md`, lines 233-252; current `src/lib/cloister/merge-gate.ts`, line 326). WI-3 wraps `forgeApprovalAtHead` only after that return (`.pan/drafts/PAN-6527.md`, lines 261-282). If the local tracking ref has no evidence and a trusted marker approves stale head A, a later reviews read could report new head B, but the proposed function returns `true` without making that read. The WI-2 marker test injects a newer local tip, so it cannot catch this path. Check head consistency before returning on a marker, and test marker A, no local evidence, and a second forge read of B.

## sharpens-framing: Request source is a body field

WI-4 says `includeUnpushed` is true only when the agent itself asks (`.pan/drafts/PAN-6527.md`, lines 302-323). The route accepts `pan-done` and `pan-review-request` directly from the request body's `source` field (`src/dashboard/server/routes/workspaces/review-pipeline.ts`, lines 740-746). The existing pipeline contract explicitly says a body source does not prove request provenance (`src/lib/cloister/request-review-pipeline.ts`, lines 73-79). Describe this as behavior for requests *tagged* with those sources, or derive agent provenance from a trusted signal before using it to decide whether to process unpushed work.

## footnote: A tri-state ancestry helper already exists

`src/lib/cloister/factory-release-git.ts`, lines 69-80, already implements `merge-base --is-ancestor` with `true`, `false`, and `null` for git failure, including the exit-128 distinction the PRD needs. WI-1 may still warrant its own runner, but note this existing mechanism and explain why it is not reused before adding another ancestry implementation.
