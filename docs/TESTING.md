# Testing Guide

How to run tests and write new ones for Overdeck.

## Test Suites

| Command | Scope | Runner |
|---------|-------|--------|
| `npm test` | All tests (unit + integration + e2e + frontend) | Vitest + frontend tests |
| `npm run test:unit` | Unit tests only | Vitest (`tests/unit/`) |
| `npm run test:integration` | Integration tests | Vitest (`tests/integration/`) |
| `npm run test:e2e` | End-to-end tests, except browser specs | Vitest (`tests/e2e/`) |
| `npm run test:frontend` | Frontend unit tests, except the exclusions list | Vitest (`scripts/run-frontend-tests.mjs`) |
| `npm run test:related` | Changed test files and the tests nearest to the changed files, both suites | Vitest (`scripts/test-related.mjs`), in the gate queue |
| `npm run test:e2e:browser` | Browser specs (Vite dev server and Chromium), one file at a time; CI only | Vitest (`tests/e2e/browser/`, `VITEST_INCLUDE_SLOW=1`) |
| `npm run test:coverage` | All tests with coverage report | Vitest |
| `cd src/dashboard/frontend && npm run test:playwright` | Frontend Playwright CI specs | Playwright (`scripts/run-playwright-ci.mjs`) |

Frontend tests run separately: `cd src/dashboard/frontend && npm test`.

## Frontend suite performance (PAN-2045)

Measured with `cd src/dashboard/frontend && /usr/bin/time npx vitest run --configLoader runner`.

| Date | Measurement | Environment | Test files | Test cases | Wall-clock |
|------|-------------|-------------|------------|------------|------------|
| 2026-07-16 | Before | jsdom | 214 | 2,008 | 26.94 s |
| 2026-07-16 | After | happy-dom (`threads` pool) | 214 | 2,008 | 21.85 s |

The after result is the better of two green runs under the committed configuration (25.92 s and 21.85 s wall-clock).

The frontend suite now uses happy-dom with Vitest's `threads` pool. happy-dom removes jsdom overhead, and thread workers produced the fastest stable result while preserving Vitest's default per-file isolation.

The migration fixed these divergence classes:

- IssueMissionControl tests now own every rendered request with a strict local fetch stub, cancel QueryClient work before unmounting, and fail on unexpected endpoints. Query garbage collection and retries remain disabled. The pre-change solo hang did not reproduce on 2026-07-16, but this removes the retained query/request lifecycle identified by PAN-1918 part 1; wiring the complete frontend suite into CI remains PAN-1918's scope.
- happy-dom CSS differences are covered with behavior-equivalent assertions for custom properties, outline longhands, phase colors, and WebKit line clamping.
- Accessible-name checks retain role-based queries while allowing the text boundaries that happy-dom computes around highlighted command text.
- Missing browser APIs, including `window.prompt` and `window.confirm`, use guarded fallbacks only when the environment does not provide them. Canvas/xterm setup order covers the remaining render/configuration mismatch.

`isolate: false` was evaluated during the 2026-06-25 strike and caused widespread cross-test state bleed, so it is rejected. Future performance work should keep isolation enabled rather than casually retrying that setting.

## Test Structure

```
tests/
├── unit/                     # Fast, isolated unit tests
│   ├── cli/                  # CLI command tests
│   └── lib/                  # Library function tests
├── integration/              # Tests requiring file system or subprocess
│   └── e2e/                  # Legacy location (some tests here)
├── e2e/                      # End-to-end tests
│   └── browser/              # Browser specs (*.slow.test.ts), test-browser CI job
├── cloister/                 # Specialist system tests
│   └── sync-main.test.ts     # Sync with Main feature tests
├── dashboard/                # Dashboard-specific tests
│   └── utils/                # Utility tests
└── lib/                      # Library tests
    ├── settings.test.ts
    └── tracker/

src/dashboard/frontend/
└── src/
    └── __tests__/            # Frontend component tests
```

## Specialist Pipeline Tests

The specialist pipeline (review → test → merge) has dedicated tests in `tests/cloister/`:

- `sync-main.test.ts` — Tests for the Sync with Main feature: uncommitted changes auto-commit, merge with stats, fetch failure, conflict delegation to merge-agent, wake failure, git lock blocking

## Writing Tests

### Conventions

- Test files: `*.test.ts` or `*.spec.ts`
- Co-locate with source when practical, otherwise use `tests/` directory
- Use `describe` blocks to group related tests
- Test names should describe behavior, not implementation

### Vitest settings

Vitest 5 changed two defaults, and every config of ours sets both (PAN-4551):

- `clearMocks: false`. Vitest 5 clears the calls of all mocks before each test. Many files create mocks at module
  level and read their calls later, so we keep the behavior of Vitest 4. A new config needs the line too.
- `fsModuleCache`: `true` in the root config except on CI, `false` in the others. The cache is in `node_modules/.vitest-cache`. A CI job starts without it, and a worker fails when that folder is removed while it runs.
  Delete that folder when a change seems to have no effect.

Vitest 5 looks for a config only in the folder where it starts, not in the folders above. A package with tests needs its
own `vitest.config.ts`. A benchmark uses the `bench` of the test context, as `resource-discovery.bench.ts` does. Vitest
runs `*.bench.ts` in a project of its own, which the root config adds with `VITEST_INCLUDE_BENCH=1`.

### Mocking

Vitest provides `vi.mock()` for module mocking. Common patterns:

```typescript
// Mock execAsync for git command tests
vi.mock('util', () => ({
  promisify: () => vi.fn(),
}));

// Mock file system
vi.mock('fs', () => ({
  readFileSync: vi.fn(),
  existsSync: vi.fn(),
}));
```

Tests that need pre-existing review state should seed the test database with
`upsertReviewStatusSync`. `setReviewStatusSync` is a production write surface:
it can start journal, telemetry, and GitHub status work that outlives a test.
An unawaited task that logs during worker teardown can leave Vitest's
`onUserConsoleLog` RPC pending and fail an otherwise green suite.

If a test exercises those side effects, mock or drain each one explicitly. Run
the focused file with `--detectAsyncLeaks` to verify that no work remains after
the test finishes. Do not disable unhandled-error reporting or reduce the
CI worker count (`maxWorkers: 4` in `vitest.config.ts`) to hide a leak.

Dashboard route and service modules must not start background work at module scope.
A test that imports such a module, even only to reach one export, starts that work,
and anything it logs after the test file finishes fails the run with
`EnvironmentTeardownError: … "onUserConsoleLog" was pending`. PAN-6497 was this case:
`routes/conversations.ts` started the conversation model backfill on import, so every
test that loaded the route graph logged `UNRESOLVED claude-code session` lines after
its last test. Start boot work from the dashboard boot (`src/dashboard/server/main.ts`
or a `start*()` service it calls, such as `startConversationSweeps()`). Then test the
wiring by calling that function. Do not read `main.ts` source in a test.

#### Spawn budgets (PAN-5176)

`tests/helpers/spawn-budget.ts` counts process spawns at the `node:child_process`
boundary. `installSpawnLedger()` wraps the real `spawn`, `execFile`, `exec`,
`spawnSync`, `execFileSync` and `execSync`, so it sees calls from `src` modules,
from Effect's `NodeServices.layer` spawner and from `promisify(execFile)`. A
nested call, such as `exec` calling `execFile` inside Node, counts once.

The ledger must be installed in `vi.hoisted`, before the subject is imported.
Modules capture `promisify(execFile)` when they load, so a ledger installed in
`beforeAll` misses those calls. A file that uses the ledger must not
`vi.mock('child_process')`, and it calls `ledger.restore()` in `afterAll`.

The ledger denies the host tools a bare host lacks (`DENIED_HOST_TOOLS`:
`docker`, `tmux`, `systemctl`, `journalctl`, `brew`). It records the call and
redirects it to `/nonexistent/overdeck-spawn-budget/<tool>`, so the call fails
with a real `ENOENT` (or exit 127 for shell forms) and the machine's real binary
never runs. Other programs run unchanged and are still recorded.

`spawnsPerTick` does not catch: a tick that rejects fails the test instead of
reporting 0 spawns.

```ts
const ledger = await vi.hoisted(async () =>
  (await import('../../helpers/spawn-budget.js')).installSpawnLedger());
afterAll(() => ledger.restore());
const perTick = await spawnsPerTick(ledger, () => poller.tick(),
  { ticks: 3, programs: [...DENIED_HOST_TOOLS] });
expectSpawnBudget(perTick, { max: 0, label: 'poller' });
```

### Test home and the internal token

`tests/setup/overdeck-home.ts` sets `OVERDECK_HOME` to `<run root>/worker-<pid>`.
Vitest starts a new process for each test file, so each file starts with an empty
home that no other file uses (PAN-7302). The tests inside one file share it. `HOME`
is still one directory per Vitest pool slot, shared by the files that run there.

Mocking the `OVERDECK_HOME` or `CONFIG_DIR` constants exported from
`paths.js` does not move the token file: `src/lib/internal-token.ts` resolves
it through `getOverdeckHome()`, which reads the `OVERDECK_HOME` env var at
call time, not the mocked constant.

The token file `<OVERDECK_HOME>/internal-token` wins over
`OVERDECK_INTERNAL_TOKEN` (PAN-4628) — the env var is read only when no file
exists. A test that authenticates with an env token must therefore delete the
file before it resets the token cache, and again after the test, or a
sibling test in the same file can leave a token file that 401s it:

```typescript
rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
_resetInternalTokenCacheForTests();
```

### Writes that nobody waits for (PAN-7760)

Code under test writes to disk behind the call that caused it: the ledger of the GitHub requests, a log, a lock. When a
test then removed its temporary home, a loaded machine was still writing there, and the test was red by chance:
`ENOTEMPTY: directory not empty, rmdir`. Found with a spy on 2026-12-28: 19 files with about 90 tests.

- **The runner waits.** `tests/setup/runner.ts` waits after each test, also a failed one, and before its `afterEach`,
  until the writes under way that it knows have ended, for 2 seconds at most. A test does nothing for it.
- **What the clean-up itself starts, the test waits for.** When `stop()` in an `afterEach` or `afterAll` notes something,
  call `await writesHaveEnded()` (`tests/helpers/writes-have-ended.ts`) before the removal.
- **The guard.** A test that removes a folder while something is written in it is red every time, with the file that is
  written: `[test-guard] … is still being written while the test removes …`.
- **To look for more:** `OVERDECK_TEST_SLOW_WRITES=25 npx vitest run <files>` makes every write 25 ms late, as on a loaded
  machine. A test with a faked clock over real writes, or with hundreds of writes, can be red there for another reason.

What is seen: the calls of `fs/promises` with a path (`writeFile`, `appendFile`, `mkdir`, `rename`, `copyFile` and the
like) of the code that Vitest loads. What is not: a write with a callback, a stream, a write through an open `FileHandle`,
`git` or another program, and a test that mocks the file system. The guard stands at `rm` and `rmSync`, not at `rmdir`.
A test whose code writes in one of those ways waits for its end itself.

### Partial mocks of a built-in module (PAN-8307)

A test file is red with an error like this, mostly in many tests at once, and green on the next run:

```
TypeError: Function.prototype.apply was called on undefined, which is a undefined and not a function
```

It is a defect of Vitest 5.1.2. A mock and its original have one id (`fs/promises`), so Vitest keeps them in one record.
`importOriginal()` writes "load the Node module" into the record. When a second import of the module starts before
Vitest reads it, the mock's entry overwrites it, and Vitest runs the mock's empty code as the original.
`importOriginal()` then returns an object with no keys, and no error. `vi.resetModules()` keeps finished mocks, so a
broken mock stays for the rest of the file, also for a repeated test.

Three things must meet:

1. A mock factory that calls `importOriginal()`.
2. An original that this file has not loaded since its start or its last `vi.resetModules()`.
3. Two imports of the module at the same time.

**The rule.** A test file that calls `vi.resetModules()` and then imports several modules at the same time (for example
with `Promise.all`) takes the original in its factory from Node, not from `importOriginal()`:

```typescript
vi.mock('node:fs/promises', () => {
  const actual = process.getBuiltinModule('node:fs/promises');
  return { ...actual, default: actual, readFile: vi.fn() };
});
```

The rule is the same for `child_process` and other built-in modules. An original from `process.getBuiltinModule()` is
the module of Node itself, without the guard for file writes.

The guard (`tests/setup/no-real-home-writes.ts`) is not exposed: it loads its originals with static imports before it
registers its mocks. It also checks every function that it wraps, when it is set up, and stops the test file with
`[test-guard] <module> has no function <name>` when one is missing. `tests/unit/setup/fs-guard-original.test.ts` proves
both.

### Reads after the component is gone (PAN-7920)

A `refetch()` from a timer still sends its request after the component unmounted: it belongs to the query observer, not
to the screen. In a test file that request lands in a later test, on that test's `fetch` stand-in, and a test that
counts reads is red by chance. A user who closes the page pays for the same request.

- **For a delayed refresh, use `queryClient.invalidateQueries`.** A query on screen is read again. A query that nobody
  shows is only marked as old, and its next mount reads it.
- **Do not only cancel the timer on unmount.** The old answer then stays fresh for the `staleTime` of the app.
- **Test it** with fake timers: unmount before the delay ends, then mount again with the same `QueryClient`, built with
  the app's `staleTime`. See `BacklogSequencerPage.test.tsx`.
- **Never raise the expected number of requests** to make such a test green.

### Requests without a stub in frontend tests (PAN-8539)

The guard in `src/dashboard/frontend/src/test-setup.ts` refuses every request that no stub answers. It rejects with
`Unexpected network request: <METHOD> <url>`, never reaches the network, and fails the test.

On a slow machine a good test can send a request late, after it ended. The guard still refuses such a request, but it
does not fail the test for it in these two cases:

- **The test had its own `fetch` stub when its body ended.** The request starts after the stub is gone.
- **The test had a page and unmounted it.** Something was added to `document.body`, and the body is empty when the
  request starts. Unmounting does not cancel a routine that waits before it asks.

A request that starts between two tests is also refused and not counted. All other requests fail the test, also a request
after the end of a test that had no stub and no page, or whose page is still there.

When a test is red with `Unexpected network request`, stub the request in that test. Never change the guard for it.
`src/__tests__/unexpectedRequests.test.tsx` holds the guard to these rules.

### Requests to the live dashboard

A test that forgets to replace a dashboard call would reach the Overdeck of the person who runs it,
while on CI nothing listens there. `tests/setup/no-live-dashboard.ts` (logic in
`live-dashboard-guard.ts`) refuses every connection of the test process to the ports 3011 and 3012 of
this computer with `ECONNREFUSED`, so a test behaves the same with and without a running dashboard
(PAN-7409). It does not cover child processes.

The refusal is a net, not the way to test: a routine that asks the dashboard over HTTP must still be
replaced in a test with a faked clock, because the clock does not wait for a real answer. A test that
needs an answer starts its own server on a free port.

### Plan usage and the live dashboard

A unit test never reads the machine's real Claude or Codex usage. The running dashboard answers
`GET /api/plan-usage` on loopback even for a test process with a temporary home, so
`fetchSnapshotForCli()` (`src/lib/plan-usage/headroom.ts`) returns `null` under Vitest and sends no
request (PAN-7099). `pan orders start`, `pan flywheel start` and `pan swarm` read usage only through
it, so they print no headroom line in a test.

A test that needs a reading asks for it: pass `fetchImpl` to `fetchSnapshotForCli`, inject
`headroomWarnings` into `runOrdersStart` or `swarmCommand`, or mock `cliHeadroomWarnings`. Stubbing
the global `fetch` is not enough.

### Real-process fixtures

A fixture that spawns a real child process to stand in for a target state
(exited, zombie, alive) must construct that state deterministically instead of
racing it. A zombie, in particular, must be built by killing the long-lived
child only *after* its parent has exec'd into a process that will never reap
it — never by racing a background process's own exit against the parent's
exec, which vanishes the pid before `ps` can observe it under load (PAN-4244).

Poll a real process's state against a wall-clock deadline, never an unbounded
loop. On timeout, throw an error that names the pid, the phase that stalled,
and the last observed state — a bare "timed out" gives the next debugger
nothing to go on. Pace the polling with `setImmediate`, not `setTimeout`, and
run the fixture to completion before the test calls `vi.useFakeTimers()`: once
fake timers are installed, both `setTimeout` and the deadline's own
`Date.now()` calls can freeze, so the ordering — real fixture first, fake
clock after — is what keeps the poll live.

A helper that writes to a spawned child's stdin must attach `child.stdin.on('error', …)` before the
write whenever the child may exit without reading stdin (a hook or shim that bails out early). The
closed pipe makes the write fail with `EPIPE`; with no listener, the stream throws an unhandled
error that Vitest counts as a failed run even when every test passed (PAN-5813). If the test needs
the error code, record it in the listener and settle only after `child.stdin` emits `'close'`,
because the child's own `'close'` event does not wait for stdin. See `runShim` in
`src/lib/semgrep/__tests__/edit-hook.test.ts`.

A script that stands in for a harness (a file named `claude`, say) starts with `#!/bin/bash`, never with
`#!/usr/bin/env bash`. Overdeck knows a harness by the name of its process. With `#!/bin/bash` the process
keeps the name of the script; with `env` it is named `bash`, which Overdeck counts as the launcher shell, so
the stand-in reads as dead and a message can restart its session (PAN-8358).

### Hook fixtures (PAN-8130)

`tests/fixtures/hooks/<Event>-<case>.json` holds one recorded input for a hook: the payload, the environment, the files
that exist, the answers of the dashboard, and what the hook must print, send and write. A program beside
`overdeck-hook.cjs` (the isolation guard, the Semgrep hook, the Codex hook, the status line) has
`<program>-<case>.json`. The header of `scripts/run-hook-fixtures.mjs` explains the format.

- `tests/scripts/hook-fixtures.test.ts` runs them all against a fresh build.
- `npm run build:scripts && node scripts/run-hook-fixtures.mjs PreToolUse` runs those of one event; `--all` runs
  everything and fails when an event or a program has no fixture.
- The `hooks-windows` workflow (`.github/workflows/hooks-windows.yml`) runs `--all` on Windows for a pull request that
  changes a hook. Only Node is on `PATH` there, so a hook that needs bash, `jq` or `curl` fails.

### The agent `gh` wrapper on Bash 3.2

`src/cli/commands/__tests__/fixgh-*.test.ts` run the generated wrapper under `/bin/bash` and `/bin/sh` against a stub
`gh`. The `gh-shim-macos` workflow (`.github/workflows/gh-shim-macos.yml`) runs them on macOS, where both are Bash 3.2,
for a pull request that changes the wrapper. On Linux, set `OVERDECK_TEST_BASH` to a Bash 3.2 binary to run the same
cases under it. See [the agent `gh` wrapper on Bash 3.2](agent-fleets/fixgh.md).

### Real-time waits

A **real-time wait** is a place in a root-suite test where the verdict depends on how much
wall-clock time passed, not on the condition it is testing. Two shapes:

- **Wall-clock budget verdict:** the test fails when a real deadline passes that is shorter
  than the test's own effective timeout (`while (!done && Date.now() < deadline)` followed by
  an assertion; a `waitFor`-style helper with a millisecond budget run on real timers).
- **Sleep-then-assert:** the test sleeps a fixed real duration so the code under test can make
  progress, then asserts (`await new Promise((r) => setTimeout(r, 100)); expect(...)`), passing
  only if the sleep happened to be long enough.

A **real yield** — a real sleep or `setImmediate` inside a loop with no deadline, that exits
only once its condition holds — is not a real-time wait: its length can change how long the
test takes, never its verdict.

`vi.waitFor`, `vi.waitUntil` and `expect.poll` are wall-clock budget verdicts **even under
fake timers**: Vitest times them against its own saved real timers (1,000 ms default), shorter
than this repo's 5,000 ms default test timeout. A CI runner slow enough to miss that 1 s
window turns a healthy test red while the test itself still has most of its own timeout left.

PAN-6580 found two of these on 2026-12-14: a FIFO race in `acquireQualityGateAdmission` that a
4,000 ms wall-clock budget turned into a timeout instead of a deterministic failure (fixed in
the production code, not the test), and an oauth eviction test whose 51 real file writes took
over 5 s on a loaded shard (fixed by seeding the fixture in one write instead of performing it
live).

Replace a real-time wait, in order of preference:

1. **Await the real promise or event** the code under test already exposes.
2. **Fake timers**, advanced with `vi.advanceTimersByTimeAsync()` — see "Fake timers over real
   I/O" below for the real-I/O-behind-a-fake-timer case.
3. **`eventually()`** from `tests/helpers/eventually.ts` — polls an assertion until it stops
   throwing, with no deadline of its own; the test's own timeout is the only bound. It advances
   fake timers per attempt when they are installed, and stops once its own test ends (a wait
   left running past test end rethrows the last assertion error, for the next test or an
   unhandled-rejection listener to observe). Pass `advanceFakeTimers: false` to leave an
   installed fake clock alone.
4. **A `*.slow.test.ts` file**, when the result genuinely depends on wall-clock time (see
   "Wall-clock tests" below).

`npm run lint:test-wall-clock` (`scripts/lint-test-wall-clock.mjs`, baseline
`scripts/test-wall-clock-baseline.txt`) counts these patterns per root-suite test file and
fails on a new or grown offender. Run it with `--update` after removing waits from a file,
which only ever lowers or drops its row, never raises or adds one. For a sleep that genuinely
cannot change a verdict (a real yield, or a Playwright-native wait with its own explicit
timeout), mark the line `// wall-clock-ok: <reason>` so the ratchet skips it.

### Wall-clock tests (*.slow.test.ts)

A case whose result depends on real wall-clock time (a real child-process
sleep, a watchdog deadline, a retry loop with real sleeps) goes in a sibling
file named `<name>.slow.test.ts`, because fake timers cannot control real
child processes.

`vitest.config.ts` excludes `**/*.slow.test.ts` unless `VITEST_INCLUDE_SLOW=1`,
so the default run and the CI test shards never run it.

Run one with `VITEST_INCLUDE_SLOW=1 npx vitest run <file>`.

Give each case an explicit per-test timeout (`it(name, { timeout: 20_000 },
fn)`).

CI runs a slow file only when a workflow step names it: today
`tests/integration/anywhere/two-machine-ac1.slow.test.ts`,
`tests/integration/anywhere/idle-link-bytes.slow.test.ts` and every file in
`tests/e2e/browser/`, all in the `test-browser` job. The advisory workflow
`blood-delivery.yml` also runs `tests/bench/blood-delivery-replay.slow.test.ts`,
through its own script (next section). No other slow file runs in CI.

Example: `tests/integration/anywhere/idle-link-bytes.slow.test.ts`.

### Keyed tmux delivery check (PAN-8104)

A green job is not a safety verdict. It only says that this check ended; read the report. Overdeck may hold a merge while it runs or when it was cancelled on the current head. A finding never holds one.

The workflow `blood-delivery.yml` runs on a pull request to `main` that changes the keyed
delivery code (`src/lib/tmux-dedup.ts` and the three files it relies on),
`benchmarks/blood/delivery/`, the replay test, the workflow or `.bun-version`, and by hand. It
replays the 11 known failure cases through the real functions, explores the Blood model again,
and says which failures are new, still present or no longer reproduced. It is advisory: its job
ends green whatever it finds.

`benchmarks/blood/delivery/advisory.test.ts` has one test for each case, and those tests are red
while their rule is broken. That is on purpose. They run only with their own Vitest config, so
neither the required suite nor `npm run test:related` contains them. Do not skip them or turn
their assertions around.

Commands, the meaning of each verdict and what to do when the check holds a merge are in
[benchmarks/blood/delivery/README.md](../benchmarks/blood/delivery/README.md).

### CPU-bound differential corpora over the 5 s default

A differential test that runs every variant of every route through the gate and the router grows
with routes × table rows, so it can pass locally and time out on a loaded CI runner as routes are
added. Build each lookup once (a `Map` keyed by the same string the scan compared, keeping the
first row for a key) and memoize pure per-target lookups by their input, then give the case an
explicit `it(name, { timeout: 30_000 }, fn)`. Never memoize a production lookup keyed by request
input. Example: the PAN-5747 case in `src/dashboard/server/__tests__/route-auth-policy.test.ts`
(PAN-6160).

### Real-I/O tests over the 5 s default

A case that runs many real subprocesses (git, a bare remote, several clones) can pass locally
in 2 s and still exceed the 5 s default on a loaded machine (on CI the default is 20 s, PAN-7760). Keep it in a normal `*.test.ts`
file so the CI shards still run it, and give it an explicit per-test timeout
(`it(name, { timeout: 30_000 }, fn)`). Use a slow file only when the result depends on
wall-clock time. Prefer cutting the real I/O itself first — seed a fixture in one write
instead of performing it live, as PAN-6580 did for the oauth eviction test (51 serialized
writes down to one) — before reaching for a longer timeout.

Vitest does not stop a test body at its timeout: it fails the test and the body keeps running.
In CI and verification runs (`retry: 1`) the retry then re-runs `beforeEach`. So a timed-out
body that reads describe-scoped `let` fixture paths, or sets `process.env`, writes into the
retry's fixture. Capture the fixture in a local `const` on the body's first line, and mark it
dead in `afterEach` so the stale body stops at its next guarded call (the helpers that check the
flag). `context.signal` cannot do this, because it stays aborted for the whole test, retries
included. The flag cannot stop a command that is already running: it finishes and can still read
the retry's `process.env`. A generous explicit timeout is a mitigation, not a fix: it shrinks the
window in which a body is still running when the retry starts, but a command can still be in
flight when the timeout fires. Real isolation needs the in-flight work to finish before shared
env state is reused, or a separate process per attempt. Remove fixture directories with
`rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })` so most late
writes do not fail cleanup with `ENOTEMPTY`.

`tests/global-setup.ts` points `TMPDIR` at the run's own `pt-*` folder (PAN-7192), so
`os.tmpdir()`, `mktemp` and the programs a test starts all create their files there, and the run
removes the folder when it ends. That makes temp paths 10 characters longer than `/tmp`: a unix
socket path may have at most 107 characters, so give the fixture folder of a socket test a short
name. A longer path is cut off without an error. Still remove your own fixtures: they take space for the whole run,
and a run that is killed leaves its folder behind.

Example: `tests/unit/lib/vault/two-machine.e2e.test.ts` (PAN-5783).

### Fake timers over real I/O

`vi.advanceTimersByTimeAsync()` fires fake timers and yields a few event-loop turns. It does
not wait for real filesystem, database or network work. A test whose subject does real I/O
after a faked timer fires must await that work's completion directly: wrap the injected
factory to record the promise the timer's callback returns (as the vault-service integration
test wraps the real `createSyncLoop`), await it, and only then advance to the next timer.
While awaiting, keep advancing the clock in small steps and yield a short real-time wait
through a `setTimeout` captured before fake timers are installed (`settleWithRealIo` in
`vault-service.test.ts`). Pace it with real time: a loop of fake advances alone can starve
real I/O and push the faked `Date.now()` hours or days ahead.

Teardown that awaits real work against a budget timer on the fake clock never ends on its
own. Advance the clock past the budget before awaiting (`const stopped = stop(); await
vi.advanceTimersByTimeAsync(budget); await stopped;`). If the stop call gives up on in-flight
work when its budget runs out, also wait for that work to finish before restoring the
environment or deleting fixtures, or it runs on into the next test. A hook that times out
keeps running; its later `vi.useRealTimers()` turns off the retry's fake timers, and the
retry fails with `A function to advance timers was called but the timers APIs are not mocked`
(PAN-5953).

A real connection under a faked clock (PAN-7763) needs both halves. Wait for the request with
`eventually(…, { advanceFakeTimers: false })`: `vi.waitFor` gives up after one second, and moves the faked clock meanwhile.
In the clean-up, end the open connections before `server.close()`, and await the call under test. A `close()` that waits
for an answer which a faked timer was to send hangs until the limit of the test and hides the first error, and a call that
is left over reaches the mocks of the next test. The clean-up belongs in `afterEach`, not in a `finally` of the test: after
a timeout Vitest does not wait for the body, so its `finally` runs during the next test. Example: `endDelivery` in
`src/lib/__tests__/deliver-agent-message.test.ts`.

A unit test of a function that takes a deps object passes every field. A missed field falls
back to a default that may spawn a host tool (`patrolMemoryPressure` spawned `journalctl`) or
read the file's test home. Guard the file with the spawn ledger and an `afterEach` that
expects no records.

Real I/O can also come before the faked timer starts. Do not advance the clock in a loop with a
step limit: 2,000 `setImmediate` steps can pass in about 10 ms, and when the loop ends first, nothing
fires the timer and the test hangs (PAN-6934). Drive the clock until the work settles:
`await eventually(() => expect(settled).toBe(true), { intervalMs: budgetMs })`. This is safer than waiting
for an exact `vi.getTimerCount()` when an earlier test in the file can time out, because its
abandoned work can leave another timer on the clock. To prove such a test, make a fixture await 10,000 `setImmediate`
turns before the timer starts; a bounded loop then fails every time. Example:
`src/lib/overdeck/__tests__/conversation-message-rewind-snapshot.test.ts`.
`npm run lint:test-turn-count` now refuses that loop shape (see "Turn-count waits" below).

Examples: `tests/unit/dashboard/server/services/vault-service.test.ts` and
`tests/unit/lib/cloister/memory-pressure-patrol.test.ts` (PAN-5953).

### Paths that differ only in capital letters

macOS and Windows take `Foo.tsx` and `foo.ts` for one name when an import leaves the ending out, and `GOD.md` and
`god.md` for one file. Linux does not, so no other check in CI sees it; it stopped the desktop builds of v0.102.0
(PAN-7786). `npm run lint:path-case` (`scripts/lint-path-case.mjs`, part of `npm run lint`) refuses such a pair. Give
one of the two another name. To see a branch built on macOS and Windows, start the `desktop-build` workflow on it by
hand; it publishes nothing.

### Turn-count waits

A **turn-count wait** is a loop that waits for a condition and gives up after a fixed number of
turns (`setImmediate`, a short real `setTimeout`, or a fake-clock step). The count is not a time
limit: real file, socket or subprocess work can need more turns than any count on a busy runner,
so the wait ends early and the test fails or hangs. Two incidents: PAN-6934 (2,000 fake-clock
steps, above) and PAN-6939 (`until()` in `anywhere-integrations.test.ts`, 200 `setImmediate`
turns — the route's real `config.yaml` read outlasted the count on a loaded CI runner).

The fix is `eventually()` (see "Real-time waits" above). Pass `advanceFakeTimers: false` when the
test must keep an installed fake clock still while it waits for real I/O; `intervalMs: 0` is not
the same, because `vi.advanceTimersByTime(0)` still fires timers that are due now.

`npm run lint:test-turn-count` (`scripts/lint-test-turn-count.mjs`) refuses an unmarked
turn-count wait in a root-suite test file, with the same file set as the wall-clock ratchet. It
counts these awaits as yields: `setImmediate`, `setTimeout`, `process.nextTick`,
`queueMicrotask`, the async fake-clock steps (`vi.advanceTimersByTimeAsync` and its siblings), a
no-argument `Promise.resolve()` in any spelling (`Promise.resolve<void>()` included), and helpers
named `sleep`, `pause`, `delay`, `tick`, `turn`, `nextTurn` or `yieldTurn` (any case), or starting
with `real`. A loop whose condition depends only on fake timers, mocks or in-memory streams — its
turn budget cannot run out on a slow machine — can be marked `// turn-count-ok: <reason>` on its own first
line or the line above. This is a hard check with no baseline: any unmarked hit fails the build.

What it does not flag: a loop whose body awaits progress each time instead of a fixed yield (a
stream read, a page fetch), a deadline loop (`Date.now() < deadline`; the wall-clock ratchet's
job), and a fixed flush with no condition (`for (let i = 0; i < 10; i++) await Promise.resolve();`).
A fixed flush before an assertion about real I/O has the same weakness as a turn-count wait, and
the guard cannot see it, because it has no condition to check against a counter.

### Focus after a dialog opens

`DialogProvider` and `Modal` move focus in a `useEffect`. `render`, `fireEvent` and `userEvent` run
inside `act`, which runs that effect before it returns, so a test that opens the dialog that way can
read focus at once. A dialog opened by a promise, a fetch response or a timer renders outside `act`:
`findByRole('dialog')` can return before the effect has run, and on a busy runner
`document.activeElement` is still `<body>`. Wait for the focus itself:

    await screen.findByRole('alertdialog');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());

Example: `src/dashboard/frontend/src/lib/__tests__/latePermission.test.tsx` (PAN-7105).

### Reproducing a CI runner stall

A CI stall does not reproduce by looping the test. Slow down only the operation under
suspicion. For a spawned host tool, put a shim earlier on `PATH` that sleeps before acting:

```sh
#!/bin/sh
echo "fake journalctl $*" >> "${FAKE_JLOG:-/dev/null}"
sleep "${FAKE_JSLEEP:-3}"
exit 0
```

For real filesystem I/O, pass `NODE_OPTIONS="--import <file>"` with a preload that wraps
`fs.promises` calls in a real delay and calls `syncBuiltinESMExports()` (the Vitest fork
inherits `NODE_OPTIONS`):

```js
// Probe only (do not commit): delay async fs/promises calls on matching paths by real wall-clock
// time, optionally only after the first SLOW_FS_AFTER matching calls, to simulate a CI I/O stall.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const realSetTimeout = globalThis.setTimeout;
const ms = Number(process.env.SLOW_FS_MS ?? '200');
const after = Number(process.env.SLOW_FS_AFTER ?? '0');
const match = new RegExp(process.env.SLOW_FS_MATCH ?? '.');
const log = process.env.SLOW_FS_LOG === '1';
let seen = 0;
const names = ['open', 'readFile', 'writeFile', 'stat', 'lstat', 'readdir', 'mkdir', 'rm', 'rename', 'appendFile', 'copyFile', 'unlink', 'access'];
for (const name of names) {
  const orig = fs.promises[name];
  if (typeof orig !== 'function') continue;
  fs.promises[name] = async function (...args) {
    if (match.test(String(args[0]))) {
      seen++;
      if (log) process.stderr.write(`[slow-fs] #${seen} ${name} ${String(args[0])}\n`);
      if (seen > after) await new Promise((r) => realSetTimeout(r, ms));
    }
    return orig.apply(this, args);
  };
}
syncBuiltinESMExports();
```

Run with `CI=true` so the retry runs, because retry poisoning only shows on the second
attempt: a timed-out first attempt's abandoned hook or body can keep running and corrupt the
retry's environment or module-level state (see "Real-I/O tests over the 5 s default" above).
Both shims are scratch-only: keep them in the session scratchpad, never commit them to the
repo or leave them in `/tmp`.

### Test timing headroom on CI

Every `test-shard (N/4)` job's GitHub step summary and job log carry a Markdown block between
the lines `[timeout-headroom:begin]` and `[timeout-headroom:end]` (`tests/reporters/timeout-headroom.ts`,
PAN-6580): the shard's 20 slowest tests with their duration, effective timeout and headroom
ratio (duration ÷ effective timeout); every test at a ratio of 0.40 or more ("at-risk"); the
10 slowest files; and PSI (`/proc/pressure/{cpu,io,memory}`) peaks sampled every 5 s while the
shard ran. A test without a limit of its own has 20 s on CI and 5 s everywhere else (`tests/setup/time-limits.ts`,
PAN-7760), because a CI machine can be 4 to 6 times slower. The list measures it against the 5 s on CI too, so a slow test
does not hide behind the longer limit: from 2 s up it is at risk, and over 5 s its ratio is above 1.0 although it passed.
The list has no row for a `beforeAll` or `afterAll`, which has the same 20 s: a slow one only raises its file in "slowest files".
A test that is there because it really waits, for a timer of the real clock, is a finding: see "Real-time waits".
The ratio includes the test's `beforeEach`/`afterEach` hook time, so a passing test
can still show a ratio above 1.0 — read it as a warning signal, not an exact verdict. A test
at 0.80 or more also gets a `::warning` GitHub annotation (at most 5 per shard, highest ratio
first).

Fetch a shard's block from its job log:

```sh
gh api --allow-escape-sequences repos/eltmon/overdeck/actions/jobs/<job-id>/logs \
  | sed -n '/\[timeout-headroom:begin\]/,/\[timeout-headroom:end\]/p'
```

(Without `--allow-escape-sequences`, `gh api` refuses a log that contains
terminal escape sequences and prints nothing, PAN-6932.)

Run the reporter locally against any files, sharded or not:

```sh
OVERDECK_TEST_HEADROOM=1 npx vitest run <files>
```

2026-12-14 finding: the slowest of the four shards rotates between runs — all four shards'
phase times scale together run to run — so it is runner speed, not which files land on which
shard, that drives shard time.

### Signals and fixture PIDs

Code under test that calls `process.kill` with a PID it read from a fixture
(a mocked pidfile, a state row) sends that signal to the real host process
holding that PID. The test must spy `process.kill` (`vi.spyOn(process,
'kill')`) and assert the calls through the spy.

`tests/setup/no-worker-signals.ts` (refusal logic in
`tests/setup/worker-signal-guard.ts`) refuses a non-zero signal to the
worker, the Vitest main process, PID `0`, and PID `-1`, and fails the test
with a `[test-guard] refused process.kill(…)` error even when the code
under test catches it. On Linux it also refuses a signal to a sibling —
another process whose parent is the same Vitest main process, found by
reading `/proc/<pid>/stat` — which is how a test's own code can kill a
different file's worker (PAN-6932). The guard does not cover macOS (no
`/proc`), a `kill` run through a shell, or `ChildProcess.kill()`.

The signal itself is always refused, so no real process is ever killed; what
can be missed is only the *test failure* for a refusal the code under test
swallows. `tests/setup/no-worker-signals.ts` checks for a pending refusal
from both `afterEach` and `afterAll` (the latter catches a swallow in a test
file's own `afterAll`, since Vitest runs `afterAll` hooks in reverse
registration order and this setup file's hook runs last). It does not check
from the cleanup function a `beforeAll` returns — that cleanup can still
swallow a refusal silently (PAN-6932 review).

**Port teardown on reserved ports (PAN-6932):** a test that calls
`stopDashboard`, `restartDashboard`, or a command that reaches either, on a
port it reserved and released (or any other port not permanently owned by
the dashboard under test) must inject `portOwnerProbe`. The real probe
(`lsof`/`fuser`/`ss`) cannot tell that port apart from one the kernel has
since handed to another Vitest worker, and will `SIGTERM`/`SIGKILL` whatever
it finds there. The signal guard is only a backstop here, not a fix: it
refuses the signal when the held port belongs to a sibling worker on Linux,
but not on macOS, and not when the port's holder is not a direct child of
the Vitest main process. Inject the probe so the teardown never reaches a
real PID in the first place.

To diagnose "Worker exited unexpectedly" with every test green, start from
the `unfinished-files` reporter's report (`tests/reporters/unfinished-files.ts`,
registered whenever `CI` or `OVERDECK_TEST_HEADROOM` is set): it names every
file whose worker never reported a result, and the PID, exit code and signal
of any such worker Node could still see exit. `SIGTERM` or `SIGKILL` means
another process killed it — look at what else ran in that shard around the
same time, as PAN-6932 did. `SIGSEGV` or `SIGABRT` means it crashed.

```sh
gh api --allow-escape-sequences repos/eltmon/overdeck/actions/jobs/<job-id>/logs \
  | sed -n '/\[unfinished-files:begin\]/,/\[unfinished-files:end\]/p'
```

For a job log from before this reporter existed, fall back to the older
recipe: download the failed and a passing shard log, strip ANSI codes,
extract the sorted `✓  root  <file>` lines from each, and `comm -3` them.
The file present only in the passing log is the one whose worker died.
PAN-4925 found `tests/unit/lib/smee-process.test.ts` this way.

## Dashboard UI Testing

### Playwright MCP

The Overdeck dashboard can be tested interactively using the Playwright MCP server (configured in `~/.claude/mcp.json`). This provides browser automation tools for navigation, clicking, form filling, and screenshots.

### `data-testid` Convention

All interactive dashboard elements should have `data-testid` attributes for reliable Playwright selection. This avoids brittle selectors based on CSS classes (which Tailwind compiles away) or DOM structure.

**Naming convention**: `<component>-<element>`

| Example | Element |
|---------|---------|
| `workspace-panel` | WorkspacePanel root container |
| `workspace-sidebar` | Left sidebar in WorkspacePanel |
| `workspace-actions` | Actions section in WorkspacePanel |
| `sync-with-main-btn` | Sync with Main button |
| `merge-btn` | MERGE button |
| `review-test-btn` | Review & Test button |
| `git-status` | Git status section |

**Rules:**
- Every clickable button should have a `data-testid`
- Every section/panel that needs scrolling or targeting should have a `data-testid`
- Prefer `data-testid` over `getByRole` or `getByText` for action buttons
- Use `getByRole` for standard semantic elements (nav, headings)
- Use `getByText` only for content verification, not for clicking
- `getByRole(role, { name })` in Playwright is a case-insensitive **substring** match. Pass `exact: true` for short names that can appear inside other labels: `{ name: 'Yes' }` also matches a button whose text ends in "yesterday" (PAN-4757).
- E2E fixture timestamps that the UI renders as relative time (`5m ago`, `yesterday`) are computed from `Date.now()`, never hard-coded dates; a fixed date changes the rendered text as the calendar moves.
- When a list sorts equal priorities by newest update, take one timestamp per snapshot. In `seedIssuePlaces`, compute `const updatedAt = minutesAgo(5)` before mapping the rows. After resolving overrides, use `issue: { updatedAt, ...chosen.issue }`. This preserves seed order across clock ticks and keeps explicit dates such as PAN-107's. Otherwise later rows can push PAN-120 past Loop's ten visible Todo rows.
- Browser specs live in `tests/e2e/browser/<name>.slow.test.ts` and run serially in the `test-browser` CI job (PAN-4733). Each `openRoute()`/`page.goto` in a fresh browser context is a full load of the unbundled Vite dev app, about 5–7 s on a loaded CI runner, so give each route its own `it` and keep an `it` to at most three page loads within its 45 s budget (PAN-4767).
- Every browser spec that starts its own Vite dev server takes three things (four with Tailwind) from `tests/e2e/fixtures/vite-harness.ts`. `createViteCacheDir` gives it a private `cacheDir` under `.cache/vite-e2e/`, which `afterAll` deletes with `removeViteCacheDir`. `pdfjsAssetsAlias` gives it `vite.config.ts`'s `pdfjs-dist-assets` alias. Without its own cache, every harness shares `src/dashboard/frontend/node_modules/.vite`, and each optimizer commit replaces that `deps/` folder while specs in the same shard are serving from it. Without the alias, the dependency scan fails and Vite re-optimizes during page loads (`504 Outdated Optimize Dep`, then a reload). A harness that runs Tailwind passes `harnessTailwindConfig` to `tailwindcss({ config })`. That config (`tests/e2e/fixtures/tailwind.config.js`) has absolute content globs. The frontend's own globs are relative to the cwd, so from the repo root they scan all of `src/` and the frontend's `node_modules`, and the first page load took 100 s locally and up to 300 s on CI (PAN-6532). `issue-tree.slow.test.ts` records the Vite log, failed requests and page errors, and prints them when its issue view does not render (PAN-5298).
- The isolated-dashboard fixture (`src/dashboard/frontend/tests/fixtures/isolated-dashboard.ts`) binds an OS-assigned free port, never 3011, and accepts health only from its own child's PID, so specs can run under any Playwright worker count. If its child server still loses the port (`EADDRINUSE`), the fixture retries once on a fresh port with the same home. Passing `port` to `startIsolatedDashboard` (a restart on the same port) turns that retry off (PAN-4805).
- `startIsolatedDashboard` chooses the full view of Home after the server is healthy (`PUT /api/home-view`), because its empty home would show the first screen of a new Overdeck, which holds the top bar, the columns and the shortcuts back (PAN-8315). `simpleView: true` leaves the choice to the server; `tests/pan-8315-first-screen.spec.ts` uses it. A journey through a sign-in takes the stand-in programs of `tests/fixtures/stand-in-accounts.ts` (PAN-8316): they stand first on PATH, so no real `claude`, `codex` or `agy` of the computer runs, and they log each message they get. Call `endConversations` before the dashboard stops. A spec with a server of its own opens a page other than Home, or stores the choice itself.
- A spec that closes `/ws/rpc` also calls `seedEmptySnapshot(page)` (`src/dashboard/frontend/tests/fixtures/snapshot-cache.ts`) before `goto`, or seeds its own `pan-snapshot-cache-v1` entry when it needs issues or agents in the store. `/popout/…` and `/team` pages do not need it: `BackendConnectionBoundary` does not wrap them (PAN-7049). Without a snapshot, one `/api/health` probe that misses its 3 s timeout, or two failed `/api/version` polls, make `BackendConnectionBoundary` replace the whole route with the first-load screen ("Can't reach the Overdeck server"), and the located elements detach. Before asserting fixture text, wait on the component's own load state, for example the Integrations panel's `data-state` (`loading`, `ready`, `error`, `idle`); do not rely on the default 5 s text wait (PAN-7000).
- A route handler that proxies the real server never calls `route.fetch()` itself: it calls `fetchForRoute(route, read)` from `src/dashboard/frontend/tests/fixtures/route-teardown.ts` and returns without fulfilling when that gives `null`. A context made with `browser.newContext()` closes with `closeContextQuietly(context)`, and a `{ page }`-fixture spec calls `page.unrouteAll({ behavior: 'ignoreErrors' })` in `afterEach`. Otherwise a close while a handler is in flight throws `Request context disposed` or `Response has been disposed` and fails the test. ESLint rejects any `.fetch(` method call in `tests/**/*.spec.ts` except `route-teardown.spec.ts` (PAN-6626).
- A spec that changes server state behind UI that is already open (a row menu, a dialog) keeps that change out of the reads its route handler serves, or the next list refetch re-renders the UI before the click lands. The conversation list refetches every 2 s while any row has a non-failed `forkStatus`, every 1 s while a session is spawning, and otherwise when the server announces a change, or every 10 s while it does not (`conversationListPollMs` in `src/dashboard/frontend/src/components/chat/sessionStartSignal.ts`). To prove the stale view survives a refetch, wait for one list request issued after the change (`page.waitForRequest`, then `.response()`) before clicking. Before clicking an item in a conversation row menu, hover the row, wait for `conversation-actions` to reach opacity 1, open the menu and assert it is visible: a click while the actions expand can scroll the list, and the open menu closes on scroll (PAN-6759).
- A spec that compares `/api/` request sets must leave the exact `/api/health` path out of every set: `buildDrift.ts` (`fetchServerBuildCommit`) and `connectionState.ts`'s `probeServerHealth` both GET it on stream events, not page loads (and `buildDrift.ts` asks again 5 s after a failed read), so it can land in either set nondeterministically; `/api/health/agents` is a real page data load and stays in (PAN-6137).
- A spec that waits until several routes have answered uses `recordRouteAnswers(page, names)` from `src/dashboard/frontend/tests/fixtures/route-answers.ts`, called before `goto`, and polls `missing()`. A wait that runs out then names each missing route and what was seen of it: never asked, no answer yet, a network error, a status, or an unreadable body (PAN-8257).
- A spec that changes rows in the real server's conversation list fetches it with `fetchForRoute()`, which leaves out the page's list mark. Otherwise the server answers with the changed rows only (PAN-7177).
- A spec that fakes the route of a status that the server pushes (`services/page-status.ts`: sync status, sound control, trackers and others) calls `pollStatusRoutes(page)` first (`tests/fixtures/page-status.ts`). Without it, the real server's combined answer replaces the fake.
- A spec that changes its fake of an announced route later, or waits for the next read of one while nothing changes, also calls `pollStatusRoutes(page)`: the real server announces only its own changes, so without the call the page never reads that route again. The announced routes are in the table under "The Command Deck's own answers are announced" in [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md): the conversation list, scheduled messages, system health, machines, the GitHub App, conversation search, merge-train marks, the project list, session trees, the Flywheel status and stack health. A spec whose fake stays the same needs no call: the page reads the fake once and keeps it (PAN-7355).
- A spec that fakes questions, permission prompts or the restart offer on an isolated dashboard uses `fakeNeedsYouFeeds()` (`tests/fixtures/needs-you-feeds.ts`), not a route for the feed alone: while the event stream is live, the page also reads `GET /api/needs-you/feeds`, and the real server's empty answer would replace the fake (PAN-7177).
- A spec whose isolated dashboard runs Resume all (restart recovery) passes `OVERDECK_RESTART_RECOVERY_IN_PEER: '1'` in `env` to start the service in a peer dashboard (`OVERDECK_DISABLE_DEACON=1`, which the fixture sets) at all, and `OVERDECK_RESTART_RECOVERY_ADMIT_ALL: '1'` so the resume does not wait for the resource governor on a loaded runner; without the `_IN_PEER` switch, the service never starts and `_ADMIT_ALL` has nothing to override. The governor wait itself is covered by the fake-timer unit test in `backend-restart-recovery.test.ts` (PAN-5836).

**Playwright patterns:**

```typescript
// Preferred: testid
await page.getByTestId('sync-with-main-btn').click();

// For scrolling to an element
const sidebar = page.getByTestId('workspace-sidebar');
await sidebar.evaluate(el => el.scrollTop = el.scrollHeight);

// For dialogs
page.once('dialog', dialog => dialog.accept());
await page.getByTestId('sync-with-main-btn').click();
```

### Writing e2e specs (PAN-7016)

Assert on an observable ready state for anything async: a data load, a restore after reload, a dialog or menu closing after a request, a toast or row after an action, or a poll. Never assert after a fixed delay, and never fix a flake with a longer timeout (one exception, below), `retries` or `.skip`.

Ready signals, best first:
- the response to the request that produced the state (`nextResponse` from `src/dashboard/frontend/tests/fixtures/next-response.ts`);
- the component's own state: `data-state`, `aria-busy`, or `data-composer-height-restored`;
- a loaded element that renders only after the data arrived;
- a route handler's or fake server's own record, resolved as a promise.

A `toHaveCount(0)` on a loading placeholder passes before the placeholder mounts, so wait for a loaded element instead.

The actionTimeout trap: the runner gives `page.waitForRequest`, `page.waitForResponse` and `page.waitForLoadState` the 10 s `actionTimeout`, so they cannot wait out a 10 s or 15 s poll. `nextResponse` waits with `Request.response()`, which only the test timeout bounds.

Call `nextResponse` before the action that sends the request, then assert the UI with the default timeout.
- For a poll, pass an `accept` predicate on the response body, so that an answer that left before the change does not count.
- For an invalidation refetch, call it right after awaiting the mutation's answer, before any other `await`.

More ready signals (PAN-7031):
- For a request that a `page.goto` or `page.reload` causes, use `nextLoadResponse` (same file): it ignores the old page's polls. `isGet(pathname)` matches a read. The app shell reads `/api/registered-projects` when it mounts, so that read proves the shell is up.
- The project list and the other queries of `lib/queryRecovery.ts` ask again by themselves after a failure. A spec that presses **Try again** holds the answer before the press, presses, checks a sign that only the press gives, and then releases the answer (PAN-8278).
- For a WebSocket frame, a worker, a report or any other event, log it with `createEventLog` and wait with `until` (`tests/fixtures/event-log.ts`). `recordFrames(page)` logs `/ws/rpc` frames; call it before `goto`.
- For UI that a page timer removes, drive the page's clock: `page.clock.install()` before `goto`, then `page.clock.runFor(ms)`.
- To compare positions, read them together with `boxesInOneFrame` (`tests/fixtures/one-frame-boxes.ts`). A notice above the top bar can still come between two `boundingBox()` calls and move everything below it. The connection state moves nothing (PAN-7212); wait for it with `connectionSign` (`tests/fixtures/connection-sign.ts`).
- A seeded conversation with no transcript stays on "Discovering conversation"; seed a transcript and wait for its text.
- A press that opens Settings starts the load of its code file and its settings, which can take longer than 5 s on a busy runner. Wait with `nextResponse` for the read of the section, not for its text (PAN-8286). To look for such a delay locally (Linux), limit the run to one processor with `taskset -c 0`.

After a send, assert the answer's status with its body as the message (`expect(res.status(), await res.text()).toBe(201)`), so a refusal names itself.

For a swipe, send `Input.dispatchTouchEvent` over a CDP session (`touchStart`, `touchMove` steps, `touchEnd`) with `hasTouch` on. `Input.synthesizeScrollGesture` with `gestureSourceType: 'touch'` produces no scrolling in headless Chromium, so a test with it fails on a list that works (PAN-7430).

`page.waitForTimeout` is only for a negative window, which proves that something does not happen. Wait for a count to reach its value first, then re-check it after the window.

A fix adds no new `timeout:` value; removing one is fine. The one exception, until PAN-8513 makes that page fast: the first expectation after the first page load of a fresh dashboard may wait 30 s, because a busy runner needs more than 5 s for it. For the same reason `expect` waits 15 s on CI; locally it waits 5 s.

A test that times something in God View calls `stopAurora(page)` first (`tests/fixtures/god-view.ts`, PAN-8264). The aurora, its WebGL background, is drawn in every frame, and Playwright lets Chromium draw it on the processor where there is no graphics card (CI). The page then draws a few frames a second, and the drawer can come more than 5 s after a click that hit.

To look for such a delay locally (Linux), limit the whole run to two CPUs. CDP throttling slows only the page, not the process that draws WebGL:

```bash
cd src/dashboard/frontend
taskset -c 0,1 npx playwright test tests/pan-8027-issue-drawer.spec.ts -g 'god-view-feed at 1440 px' --repeat-each=20 --workers=2
```

### Counting the requests of an idle tab (PAN-7355)

`node scripts/measure-idle-tab.mjs --url http://localhost:3011 --path /conv/42 --max 10` opens the page in a headless browser, lets it settle for 15 s, counts for 60 s (`--seconds`), and prints the requests a minute, the average size and the times for each endpoint. It exits 1 when the tab sends `--max` or more a minute, and 2 when it could not measure. Only GET requests and the session request go out; the writes it blocks are listed apart, because the page repeats some of them. The pass mark of 10 is for a server where no agent works: otherwise something always changes, and each change costs a read. Compare such a run by endpoint: none is read more often than its old poll. Measure a server that has been open in a tab before: the first tab after a server start reads each announced answer once more at its first safety read, because the server dates its first answers from then. In CI, `App/AppHealthHosts.requests.test.tsx` counts the same readers against fixed answers.

### Idle bytes over a link and a phone channel (PAN-7186)

`tests/integration/anywhere/idle-link-bytes.slow.test.ts` starts two dashboards, gives B 206 ended conversations, links A to B and pairs a phone with A. One title changes on B every 10 s. For 30 s two TCP proxies count what B sends to A (`link`) and what A sends to the phone (`phone`), and the test prints both in KB a minute (1 KB is 1024 bytes). It runs `dist/`, so build first:

```bash
node scripts/gate-admitted.mjs build -- npm run build
VITEST_INCLUDE_SLOW=1 npx vitest run --reporter=default tests/integration/anywhere/idle-link-bytes.slow.test.ts
```

`--reporter=default` matters only in an agent's shell, where Vitest otherwise hides what a passing test prints.

| Build | Date | Link | Phone |
|---|---|---|---|
| `29e23c48e9` (the code of `d9db0eafd0` on main), before the change | 2026-12-27 | 361 KB/min | 1,005 KB/min |
| PAN-7186, after the change (on top of `a11b4beba2`) | 2026-12-27 | 34 KB/min | 6 KB/min |

The test fails when either number reaches 200 KB a minute, or when the phone's first whole list takes 64 KB or more (265 KB before).

The phone number covers the reads of the phone's Conversations tab, sent through the phone's real channel client: the conversation list every 15 s with the mark of the previous answer, and `/api/needs-you/feeds` once. The first whole list is not in it, and neither is the event stream (`/ws/rpc`). The page itself is not there: its stand-in (`scripts/anywhere/phone-sim-*`) runs only in the iOS Simulator on a Mac.

### Browser specs (tests/e2e/browser/)

A root Vitest file that starts a Vite dev server or launches Chromium goes in
`tests/e2e/browser/<name>.slow.test.ts`. The default run and the CI shards never collect it.

The `test-browser` CI job restores the shared build, installs Chromium through root `playwright`, and runs
`npm run test:e2e:browser` (one file at a time). The `test` check fails when it fails.

The test shards install no browser, so a browser spec left outside that folder fails CI.

Run them locally by naming files, at most 10 per command:
`VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner --maxWorkers=1 tests/e2e/browser/<file>…`.
Do not run the directory locally: the admission queue sizes it as the full suite.
Run `npm run build:timelapse` first for the timelapse specs.

A harness that runs Tailwind passes `harnessTailwindConfig`. The frontend config's
cwd-relative globs made the title-bar spec's first load take 110-195 s on main until
PAN-6513, which is why PAN-4732 quarantined it.

### Frontend unit tests in CI (PAN-7175)

CI runs every Vitest file under `src/dashboard/frontend/src`, in the three
`test-frontend (N/3)` jobs. A new test file runs by default and needs no entry in
any list. `npm run test:frontend` starts the same runner,
`scripts/run-frontend-tests.mjs`.

The only files CI does not run are those in `scripts/frontend-test-exclusions.txt`,
one per line, with the path relative to `src/dashboard/frontend`, the issue that
will repair the file, and the reason:

```text
src/pages/__tests__/NewProjectPage.test.tsx  # PAN-3532: drives BackendConnectionBoundary through props that PAN-4279 removed
```

The runner exits 1 before it starts Vitest when an entry is malformed, repeated,
not a frontend test path, or names a file that does not exist.

An excluded file still runs when you name it, which is how you repair it:

```bash
cd src/dashboard/frontend && npx vitest run <file>
```

Remove its line in the same change that repairs or deletes the file.

### Related tests (PAN-7337)

`npm run test:related` finds a red unit test before CI does. It takes one gate
admission and works on two suites, the root suite and then the frontend suite.

**What is selected.** A test file is related to a change when it imports a changed
file, directly or through other files. A changed test file is related to itself.
Changed means committed, uncommitted or untracked, compared with the merge base of
`HEAD` and `origin/main`; nothing is fetched. A test that still imports a deleted
or renamed file is related to it. Quarantined root tests and the files in
`scripts/frontend-test-exclusions.txt` are never selected.

**Rank.** For each changed file, a test's rank is the number of related tests that
are at most as many import steps away as this one. The only test of a leaf module
therefore comes before the hundreds of tests that reach a shared module. A changed
file's own test (same name, direct import) comes before all of them.

**Limit.** At most 100 test files per suite run, nearest first. Changed test files
are always selected, even when there are more than 100.

**Options.** `npm run test:related -- --list` prints the selection and runs no
test. `TEST_RELATED_BASE=<ref>` compares with another ref than `origin/main`.

The run retries a failed test once, as CI does, and removes the `OVERDECK_*`
variables of an agent shell except `OVERDECK_HOME` and the gate variables. A
failure ends the output with each red file, its first error and a `Rerun:` line,
and exits 1. Exit 2 means the selection could not be made: an unknown base, a
failed import read, or a suite for which Vitest reports no imports.

**Record of a green run (PAN-7390).** A green run without arguments against
`origin/main` is recorded in `.overdeck/passed-checks.json`, and `pan done` then does
not run it again on the same tree. The work tree must be clean: with any uncommitted
or untracked file the run is not recorded. See "Contract gates in `pan done`" in
[PIPELINE-GATES.md](PIPELINE-GATES.md) for when a record counts.

**What it cannot see:** Playwright specs, `*.slow.test.ts` files, tests outside the
two suites, tests that read source files as text (also prompts, roles, skills,
shell scripts and JSON tables), and a deleted file that was imported through an
alias.

### Frontend Playwright specs in CI (PAN-6567)

Each `test-e2e-shard` job installs Chromium (cached by Playwright version) and
checks that it launches headless. It installs system dependencies only if that check fails, then checks again.
This keeps slow Ubuntu mirrors out of the usual browser setup.

CI runs `npm run test:playwright` in `src/dashboard/frontend`, which now runs
`scripts/run-playwright-ci.mjs`. The runner selects every `tests/**/*.spec.ts`
file under the frontend's `tests/` directory — a spec is a CI spec by
default. CI restores the build, so a spec that needs its own dashboard server
uses `startIsolatedDashboard` (`tests/fixtures/isolated-dashboard.ts`). A spec
that needs a local setup CI does not provide (a seeded git repository, a
one-time UAT capture) opts out by making
`// playwright-ci: exclude <reason>` its first line. A malformed marker, or
one that is not on line 1, fails the run loudly instead of silently dropping
a spec. Run a single spec by hand with `npx playwright test tests/<file>.spec.ts`
(works for opted-out specs too). `node scripts/run-playwright-ci.mjs --dry-run`
prints the current selection as JSON without starting Playwright.

CI runs the selection in six `test-e2e-shard (N/6)` jobs, each with its own
dashboard server and `~/.overdeck` (PAN-7199). The matrix of `test-e2e-shard`
in `.github/workflows/ci.yml` is the only place with the number: the job name,
its command and the unit tests read it there. `--shard <i>/<n>` picks one
group of whole spec files. The runner balances the groups by the seconds in
`scripts/playwright-ci-durations.json`, longest spec first. A spec without a
measurement weighs the mean, so a new spec needs no entry. When a part takes
more than 12 minutes, refresh the file from the job logs of a few green runs
with `node scripts/ci/playwright-durations.mjs <log>...`; when that does not
help, add a part to the matrix (PAN-8304). The check `test` is green only when
every shard succeeded.

A failed shard keeps what the page showed: the `error-context.md` of each
failed spec, as the artifact `playwright-failures-<shard>-<attempt>`, for 7 days
(PAN-7589). Fetch it with `gh run download <run-id> -n <name>`.

A failed first-hour spec (PAN-8315 to PAN-8320, PAN-8447, PAN-8467) keeps what
the server knew too, in `first-hour/` of its output folder (PAN-8540):

| File | The question that it answers |
| --- | --- |
| `turns.json` | Did the server say that the turn ended? For each conversation: the answer of `GET …/result` and the last activity event (`GET /api/agents/<session>/runtime`). |
| `claude_projects_*.jsonl`, `codex_sessions_*.jsonl` | Is the answer in the transcript, and when did the turn end? |
| `agents_*.jsonl` | Which events of the hooks did the dashboard not hear (`pending-events.jsonl`)? |
| `hooks.log` | Did the Stop hook run? |
| `server.log` | What did the server print last? |

The trial of PAN-8467 writes a second folder, `first-hour-trial/`, for the files
of the trial's own homes. `fixtures/failure-record.ts` writes no other file,
because the homes of a test hold tokens and sign-ins. Nothing else from
`test-results` is uploaded.

**The tmux server of a test dashboard (PAN-7768).** A dashboard starts a tmux server on a socket of its own home, and that
server is no child of it. `startIsolatedDashboard()` ends it in `stop()`, after a start that failed, and when the test
process exits without `stop()`. A run that is killed (`SIGKILL`) cannot do that, so each run, on CI too, looks before and
after itself for tmux servers whose test process is dead (`test-owner.pid` in the home), ends them, removes their home
and names them: `[test-tmux] before the run: ended 2 tmux server(s) …`. A spec that starts `dist/dashboard/server.js`
itself calls `ownTestHome()` and `removeTestHome()` (`tests/helpers/test-tmux-servers.ts`).
What still stays, from a killed run or from a script of an agent, the Deacon ends every 10 minutes: an empty server that is
an hour old and belongs to a temporary home that nobody uses (`endLeftoverTmuxServers`, PAN-7991).
On macOS it ends nothing: `ps` and `/proc` do not give the age and the home of a process there.

**Local runs join the gate queue (PAN-7024).** Run Playwright from
`src/dashboard/frontend` — a run from the repo root does not load this
project's config, so it does not join the queue. Outside CI,
`playwright.config.ts` caps local runs at 4 workers (pass `--workers <n>` to
override) and its `globalSetup` calls `tests/playwright-gate-admission.ts`, so
a local run waits for a free slot exactly as a direct Vitest run or a `tsc`
lane does, and is told to stop after holding its slot for 10 minutes. Split a
long `--repeat-each` run into a few shorter commands instead of one big one:
each command queues again, so the gate queue is never starved by a single
run holding a slot for the whole thing. `--ui`, `--ui-host`, `--ui-port`,
`--debug`, a `PWDEBUG` value other than `0` or `false`, and the editor
extension's `test-server` are interactive: a person paces them, so none of
the queue wait or the 10-minute stop applies to them.

### Measuring the first page (PAN-7369)

`scripts/measure-first-page.mjs` opens the Command Deck in its own headless browser with an empty
profile and prints, per run: when the first rows show, how many script and style files the page
loads in two waves (the files `index.html` names, then the files the page loads after them) and when
each wave ends, how many API requests leave before the rows, when the issue list and the project list
were asked for and answered, and each API path that was asked for more than once. It clicks nothing
and drops every request of the page that would write, so it can run against the dashboard in use.

```bash
# a running dashboard, three page loads
node scripts/measure-first-page.mjs
# another dashboard or page
node scripts/measure-first-page.mjs --url http://localhost:3021/command-deck/overdeck --runs 1
# a start: run it first, then deploy; it opens the page when a new process owns the port
node scripts/measure-first-page.mjs --after-restart --runs 1
```

Compare counts, not only times: the times change with the load of the machine.

`tests/pan-7440-first-paint.spec.ts` holds the count in CI. It opens `/` with an empty profile, each
time on a new isolated dashboard, because only the first page of a server run meets a server that has
not looked at its answers yet. It does so twice: at full speed, and slow, where every API request but the session mint is
held for 500 ms and the live connection opens only after the large answers have arrived (PAN-7515).

- **The end of the start** is a state, not a time: the page has subscribed to the page status, every
  address that the start must ask was asked, and no API request is open. The page's timers of 4 s and
  more run 20 times slower, so polls and fallbacks do not count. The limit is 4 s because the pending-input
  feed (`/api/conversations/pending-input`) polls every 4 s until the feeds are pushed (PAN-7564). A limit of
  5 s let that poll through on a slow machine, and the test counted it as part of the start.
- **It fails** when the same method, path and query is asked twice, when a path is asked more than once
  (`/api/page-status` and `/api/needs-you/feeds`: twice), when a route is asked whose answer a bundle
  carries, or `/api/costs/by-issue`, which the page does not show without a project, and when there are
  more requests than the ceiling. Each run prints its list. Raise the ceiling only for a request that no
  bundle can carry.
- **Left out:** reads with `revision=` follow an announcement, so they count only for the first rule. A
  second `/api/system/health` never counts, because the load of the test machine is real news.

The server's side of the same start is in its log. 60 s after it listens, it prints one
`[start-requests]` line with the number of requests (files, API, from a page, from others, still
open), then one line for the files and one for each of the 15 API routes with the longest wait
(`src/dashboard/server/start-request-log.ts`). A request that was not matched to a route, for example
one that the request gate refused, counts as `other`. A wait starts when Node hands over the request,
so time before that, while the main thread was blocked, shows only in the script's numbers.

### Smoke Tests (PAN-249)

A Playwright smoke test suite is planned (PAN-249) covering:

1. **Navigation**: All nav tabs load, project tree renders
2. **Mission Control**: Workspace selection, session timeline, tab buttons
3. **Board**: Kanban columns render, cards are clickable
4. **Workspace actions**: Sync with Main, Review & Test, MERGE buttons exist and are functional

## Test Agent (Specialist)

The test-agent specialist runs tests as part of the review pipeline:

1. **Feature branch tests**: Runs `npm test` in the workspace, output redirected to file
2. **Baseline comparison**: If failures found, runs tests on main and compares
3. **Pass criteria**: Feature branch introduces ZERO new test failures vs main
4. **Status update**: Reports results via API (`POST /api/workspaces/:id/review-status`)

Test-agent prompt template: `src/lib/cloister/prompts/test-agent.md`

See [SPECIALIST_WORKFLOW.md](./SPECIALIST_WORKFLOW.md) for the full pipeline.
