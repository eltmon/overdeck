plan-digest: 18f16d828778f2a956181d9beed9ba01e5f9858dcab8228220f1cec3361ad69f

## blocks-the-design: prefilter hides required helper waits

WI-9 says the guard must flag counted loops that yield through `await sleep(5)` or `await tick()`, but it first skips every file that lacks `/setimmediate|settimeout|nexttick|queuemicrotask|timers|promise\.resolve\(/i`. Running that expression against both specified fixtures returned `false`. Thus the required test case 6 fails, and the hard guard lets that exact defect reach review. The prefilter also hides `await realPause()` when no other listed term appears. Remove the prefilter, or extend it to cover every yield name in criterion (c), and keep a fixture with only `await sleep(5)` in its file.

## sharpens-framing: filesystem delay targets the wrong path

WI-2's control run starts with `SLOW_FS_MATCH=directory`, then falls back to `.`, but the delayed operation is `readDirectoryUrl()` in `src/lib/anywhere/directory-config.ts:44-49`, which reads `<OVERDECK_HOME>/config.yaml`. The test creates that home with the prefix `pan-6528-integrations-` at `src/dashboard/server/routes/__tests__/anywhere-integrations.test.ts:194`. `directory` does not match that read; `.` matches every filesystem path and can slow Vitest setup as well as the operation under test. Specify `SLOW_FS_MATCH=config\\.yaml` for this control run and require a preload log showing that read was delayed before interpreting a failure or pass.
