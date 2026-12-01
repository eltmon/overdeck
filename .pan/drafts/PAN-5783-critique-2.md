plan-digest: 4df7cb677743b86de2d70b59a9bc24f83dcb97e5f4b3a8d9335d8dd7f0db1371

## blocks-the-design: stale commands can still enter the retry

The proposed `run(attempt, fn)` checks liveness only before calling `fn` ([two-machine.e2e.test.ts](tests/unit/lib/vault/two-machine.e2e.test.ts), lines 82–89; PRD lines 234–245). The vault command then awaits I/O and reads the process-wide environment again: `setupVault` awaits store initialization before calling `saveVaultKey` ([setup-core.ts](src/lib/vault/setup-core.ts), lines 96–118), and `saveVaultKey` resolves `vaultDir()` from the current `OVERDECK_HOME` ([identity.ts](src/lib/vault/identity.ts), lines 53–58; [config.ts](src/lib/vault/config.ts), lines 49–51). After timeout, the proposed `afterEach` restores the global environment and permits the retry to start (PRD lines 338–349), so the old command can write its key or config into the retry's fixture before the body reaches another guard. The PRD acknowledges this at lines 118–123 and 439–442, but a 30 s timeout moves the same failure threshold; it does not make a later timeout safe. Its checkpoint also accepts the original `ENOTEMPTY` cleanup failure (lines 128–136).

Smallest resolution: make retry wait until the entire timed-out body has settled before restoring `process.env` and deleting its fixture. If a bounded wait expires, isolate the attempt in a process that can be ended before the retry. Make the forced-timeout checkpoint reject `ENOTEMPTY` and verify that no stale command writes into the retry's fixture.

## sharpens-framing: the stale error is not identifiable in output

The proposed `StaleAttemptError` calls `super(...)` but never sets `this.name` (PRD lines 208–213). Running the same class shape with Node prints `Error: stale test attempt`, not `StaleAttemptError`. Also, Vitest's `withTimeout` has already rejected the outer promise when the stale body later rejects ([chunk-artifact.js](node_modules/.bun/@vitest+runner@4.1.11/node_modules/@vitest/runner/dist/chunk-artifact.js), around line 2261), so the later guard error may not appear in the test report at all. The checkpoint's allowed-error list (PRD lines 128–130) cannot establish that a guard fired.

Smallest resolution: set `this.name = 'StaleAttemptError'` for diagnostics, and replace the report-text check with an observable guard assertion or state check.
