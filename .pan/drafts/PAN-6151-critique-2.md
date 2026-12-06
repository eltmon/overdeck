plan-digest: 8e9022a530c3fc97eaa152d53bd109e339d24cb3f929189b207546a351ccfd23

## blocks-the-design: One failed batch erases every checkpoint diff

The PRD's WI-6 says a failure of its single `git diff-tree --stdin` call gives every retained pair `files: []` (`.pan/drafts/PAN-6151.md`, line 368). That changes the existing failure boundary: reconciliation currently catches a failed diff inside the per-checkpoint loop and keeps the other summaries (`src/dashboard/server/read-model.ts`, lines 590–609). The proposed call also caps aggregate output at 50 MiB. Two hundred valid diffs can exceed that cap even when each individual diff succeeds, so one large agent history would appear to have no changed files at all. This violates FR-10's unchanged-summary requirement. Keep the two-spawn fast path, but on a batch failure split or retry the diff range so valid pairs retain their files; add a test where the aggregate command fails and a smaller range succeeds.
