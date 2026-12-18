---
type: project
description: In frontend Vitest (happy-dom), AbortSignal.timeout ignores
  vi.useFakeTimers; use an AbortController plus setTimeout for timeouts a test drives
created: 2026-12-18
updated: 2026-12-18
---

In the dashboard frontend test environment (happy-dom), AbortSignal.timeout(ms) runs on a timer that vi.useFakeTimers() and vi.advanceTimersByTimeAsync() do not control. A test that advances fake time past the timeout never sees the abort, and the test hangs until Vitest's timeout. src/dashboard/frontend/src/lib/connectionState.ts uses a controller plus setTimeout for this reason (see its comment); lib/apiFetch.ts still uses AbortSignal.timeout.

**Why:** the fake-timers rule makes timeout tests use fake time, and this API silently defeats it.

**How to apply:** for a timeout that a unit test must drive, create an AbortController, call setTimeout(() => controller.abort(), ms) and clear the timer in finally. Also race a timeout promise, so a fetch that ignores its signal still settles. AbortSignal.timeout is fine in code that no fake-timer test drives.
