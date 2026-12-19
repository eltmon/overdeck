plan-digest: 355840ae09c959b1435f5a8c4f78f18a259c32564b54c88502c3a0a1e6cdd145

## blocks-the-design: Census ps can still pin its single-flight

The PRD excludes `runtime-census.ts` because its `ps` already has `timeout: 10_000`, but that call has no `killSignal` (`src/lib/runtime-census.ts:70-75`). Node's default is SIGTERM, which the PRD's D-2 says procps `ps` catches. The census starts that process read alongside `listHostTmuxPanes` in `Promise.allSettled` and clears `inFlight` only after both settle (`src/lib/runtime-census.ts:118-145`). A `ps` that ignores SIGTERM can therefore still pin the census indefinitely, defeating the stated goal. Add `killSignal: 'SIGKILL'` to this existing `ps` call and a focused test that verifies a timed-out process read releases the census single-flight.

## sharpens-framing: First inventory read can take about 30 seconds

D-8 says a wedged tmux makes `listBackendPanes` reject at about 20 seconds. On the first managed call, `tmuxExecAsync` waits for `ensureManagedTmuxConfigAsync` before launching its own command (`src/lib/tmux.ts:191-194,219-222`). The planned liveness preflight can consume 10 seconds, the adapter's bounded `listAllPaneRecords` another 10 (`src/lib/terminal-backends/tmux.ts:216-223`), and the fallback probe's bounded `listSessions` another 10 (`src/dashboard/server/services/backend-inventory.ts:262-273,179-184`). Correct D-8 and the proposed dashboard documentation to say up to about 30 seconds on first use, and retain the 20-second estimate only after preflight has completed.
