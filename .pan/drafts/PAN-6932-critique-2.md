plan-digest: 98c400772b10b3e8b97ee97712ed75704b0d8300a1a75c842629d3f69b4e01ca

## blocks-the-design: Swallowed signals in teardown can pass

FR-4 says a sibling-signal refusal fails the test even when code under test swallows the error, and WI-4 reuses the existing recorded-refusal path. But `tests/setup/no-worker-signals.ts`, lines 1–4, installs only an `afterEach` check; `tests/setup/worker-signal-guard.ts`, lines 65–68, drains refusals in that hook. A swallowed refusal from an `afterAll` hook, or other code that runs after the last `afterEach`, stays in the array and the run can finish without a test failure. The proposed meta tests call `assertNoPendingRefusals()` directly, so they cannot catch this lifecycle gap. Add a check after teardown that fails the run, and a fake-kill test that swallows a refusal after the final `afterEach`; or narrow FR-4 and the documentation to the lifecycle actually protected.
