plan-digest: d4884978727fdfa2495c28b2eb631e689fb8d0043172b9675fdff26f9dca6a62

## blocks-the-design: recovery tests are skipped by the listed command

Evidence: `vitest.config.ts:16-18,54-57` includes only root `tests`, selected `src/**/__tests__`, and package tests, and explicitly excludes `src/dashboard/frontend/**`. It also never includes `apps/desktop/**`. The draft xBRIEF's `npx vitest run src/dashboard/frontend/src/recovery.test.ts apps/desktop/tests/csp-policy.test.ts` runs from the workspace root, so neither targeted test is selected. The PRD WI-2 lists the same root commands separately. The existing frontend and desktop configs select these files at `src/dashboard/frontend/vitest.config.ts:111-115` and `apps/desktop/vitest.config.ts:7-8`.

Smallest change: run each test from its package directory, for example `cd src/dashboard/frontend && npx vitest run src/recovery.test.ts` and `cd apps/desktop && npx vitest run tests/csp-policy.test.ts`. Put those commands in both the PRD and xBRIEF verification steps, and require each command to report at least one test.

## blocks-the-design: a three-second wait can falsely prove no reload

Evidence: `src/dashboard/frontend/src/recovery.tsx:178-188` polls `/` without a deadline, and `:190-205` reloads only after that fetch succeeds. The proposed negative control waits a fixed 3 seconds after the violation and checks the sentinel. If the recovery fetch is still pending at 3 seconds, the original document and sentinel remain, so the test passes although the bug is active and will reload later. The PRD's WI-1 checkpoint then treats any passing run as disproof of the root cause and stops implementation. Repository search `rg -n "fetch\('/'" src/dashboard/frontend/src` finds only `recovery.tsx:182`, so the recovery request is an available direct signal.

Smallest change: make the negative control record recovery's `fetch('/')` call (or its corresponding browser request) from before the blob insertion and assert it never starts. Keep the sentinel to detect a document replacement. Use that direct signal for the red-before-green checkpoint instead of treating a three-second timeout as proof.
