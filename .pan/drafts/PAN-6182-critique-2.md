plan-digest: 1038c62e60b3fc1e746508c99486831eee0e6fdf6554bcb93d82b34481fa3502

## sharpens-framing: require a recovery-specific red failure

The PRD's red checkpoint at `.pan/drafts/PAN-6182.md`, lines 289–299, says all three runs must fail and only stops if one passes. A setup failure or an earlier CSP assertion could therefore satisfy the stated checkpoint without reproducing recovery. The intended signal is available: `recovery.tsx`, lines 230–240 and 182, starts a fetch of `/` for the blocked script. Require each red run to show a recorded dashboard `/` request, or an execution-context loss at an evaluate after the blob script was inserted; otherwise stop with the observed failure. Record that specific evidence in the commit body.

## sharpens-framing: scope the recovery request filter

The draft proposal calls for **main-frame** fetch requests, but the exact listener in `.pan/drafts/PAN-6182.md`, lines 268–271, checks only `resourceType() === 'fetch'` and pathname `/`. Playwright page requests can also come from child frames or other origins, and the app has iframe components (for example `src/dashboard/frontend/src/components/knowledge/KnowledgePage.tsx`, line 276). The spec already uses `request.frame().parentFrame() === null` for main-frame routing (`src/dashboard/frontend/tests/pan-5759-desktop-csp.spec.ts`, lines 84–85). Add a main-frame and `dashboard.baseUrl` origin check to this listener so a recorded request identifies the dashboard poll the plan intends to test.
