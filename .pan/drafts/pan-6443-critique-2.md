plan-digest: f0d63075552b5685db28654fc4436e88571b5940d6235dc82422587e9cd88ab0

## blocks-the-design: deferred refusals lose events from long-running commands

PRD lines 547–575 buffer at most five GitHub refusals and call `captureGitHubRateLimited` for all of them only when the command finishes. Today `src/cli/telemetry.ts:20-22` installs the listener at startup, and `src/lib/telemetry/github-quota-telemetry.ts:123-150` captures each refusal when it happens, subject to a ten-minute throttle. That function compares every replayed refusal against `Date.now()` and updates the same throttle file (`:128-135`), so two refusals more than ten minutes apart during a long-running command become two near-simultaneous calls at exit; the second is suppressed. The five-event cap loses further windows. Preserve event-time refusal reporting during the command (with a narrow lazy-load exception), or specify and test the intended change to `github_rate_limited` semantics in FR-6/NFR-4.

## blocks-the-design: alternate PostHog capture mode bypasses the exit handoff

PRD lines 461–476 detach only `POST` URLs ending `/batch/`, while FR-5 promises that CLI capture batches flushed at exit avoid a network wait. The installed SDK defaults to `v0` but accepts `POSTHOG_CAPTURE_MODE=v1` (`node_modules/posthog-node/dist/capture-v1/config.js:30-35`). I ran the PRD's real-SDK fetch probe with that environment variable: its capture request was `POST https://example.test/i/v1/analytics/events` with a string body. That request takes the `realFetch` branch and retains the network wait. Include the SDK's v1 analytics endpoint in the handoff and test both modes, or narrow FR-5 and the docs to the default v0 mode.

## sharpens-framing: retry tests conflict with the fake-timer rule

PRD lines 263–267 require fake timers for tests of delays; lines 487–510 instead put real-child retry cases with a 20 ms delay and `vi.waitFor` in the default `detached-fetch.test.ts`. The repository rule requires `vi.useFakeTimers()` for retry and backoff tests and reserves `*.slow.test.ts` for genuine real-time I/O. Keep the default retry behavior tests under fake timers with an injectable sender or scheduler; put only the real-child delivery smoke test in a separate slow test if wall-clock timing is essential.
