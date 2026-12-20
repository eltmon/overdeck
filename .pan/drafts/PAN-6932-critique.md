plan-digest: 036f0b8a317a06b120ae82032d9d2a15a09d2fb5bf34e6b47e2e4fbdb9c9a419

## blocks-the-design: Nested crash fixture will not be discovered

PRD WI-6 sets the nested config to `include: ['*.fixture.ts']` but places both fixtures under `tests/fixtures/vitest-worker-crash/`. It specifies neither `root`/`dir` in that config nor `cwd` in the child spawn. Vitest defaults the root to `process.cwd()` (`node_modules/vitest/dist/chunks/cli-api.CnMVyzaz.js`, line 10089) and globs relative to that root (lines 10833 and 10893–10902). Running the nested command from the repository root finds no fixtures, so the required SIGTERM integration test cannot exercise the reporter. Set the fixture config's `root` or `dir` to its own directory, or explicitly spawn with that `cwd`, and assert that both fixtures were discovered before checking the crash report.

## blocks-the-design: Early worker deaths have no module to inspect

PRD WI-5 says a `pending`/`queued` check lists files killed in setup or import and FR-5 asks for every unfinished file. Vitest's `TestSpecification.testModule` is `undefined` until the runner creates a task (`node_modules/vitest/dist/chunks/cli-api.CnMVyzaz.js`, lines 10646–10652). At run end, Vitest constructs the reporter's module list with `specifications.map((spec) => spec.testModule).filter((s) => s != null)` (lines 12668–12674). A worker that dies during startup or setup before `onQueued` leaves no module for `state()` to inspect, so this reporter prints nothing despite the unexpected exit. Track the scheduled specification paths from `onTestRunStart` and include paths absent from `onTestRunEnd`'s module list, in addition to pending and queued modules. Add a nested fixture that dies before its module is queued to verify this boundary.
