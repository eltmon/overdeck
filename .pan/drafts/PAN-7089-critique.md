plan-digest: 02fe80747ba0a332f3c84135777fbc78312b6d69200a1e3f9ea7992b69f50c4c

## blocks-the-design: Incomplete installs can pass

The PRD says bun can exit 0 after a 403 while leaving an optional package absent ([.pan/drafts/PAN-7089.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7089/.pan/drafts/PAN-7089.md), lines 10 and 26). Yet D5 and the proposed code return 0 after three such attempts (lines 44, 126–136). This leaves a known incomplete install marked successful. The missing package can fail a later required test: `sqlite-vec` is required at module load in [conversation-embeddings-db.test.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7089/src/lib/database/__tests__/conversation-embeddings-db.test.ts), line 18, and the CI test shard runs the root Vitest suite in [ci.yml](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7089/.github/workflows/ci.yml), lines 428–469. The same incomplete state can enter the release jobs. After the last skipped download, emit `Install failed` and return a nonzero status; update FR-5 and the lasting-skip test accordingly.

## sharpens-framing: Platform proof rejects a successful retry

The desktop checkpoint requires the Windows and macOS install logs to have **no** `Install retried` annotation ([.pan/drafts/PAN-7089.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7089/.pan/drafts/PAN-7089.md), line 202; xBRIEF `desktop-workflow.ac3`). But FR-3 requires that annotation for each retry (line 54). If a transient 403 occurs and the wrapper recovers, the checkpoint rejects the behavior this issue is meant to establish. Require an installed-packages line and a successful step; allow a retry annotation when the later attempt succeeds.

## sharpens-framing: Retry tests conflict with the repo timer rule

WI-1 directs every retry test to inject a no-op `sleep` and inspect recorded waits ([.pan/drafts/PAN-7089.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7089/.pan/drafts/PAN-7089.md), lines 156–167). The applicable dev rule says **any test exercising retry logic must use `vi.useFakeTimers()` and advance them** ([fake-timers-for-retry-tests.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7089/sync-sources/rules/fake-timers-for-retry-tests.md), line 10). Specify fake timers for the retry cases, with `vi.useRealTimers()` in cleanup, while keeping the fake installer to test process handling.
