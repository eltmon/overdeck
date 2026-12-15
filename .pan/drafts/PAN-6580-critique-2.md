plan-digest: f13cd63ca147f2f904d6681d40d60b08d20c5f459bfd74b232954eed1889bcdc

## blocks-the-design: Summary write failure removes the log survey

WI-1 calls `write(markdown)` before the three stdout marker lines, then catches errors around the whole body (`.pan/drafts/PAN-6580.md:145-147`). If appending to `$GITHUB_STEP_SUMMARY` fails, the catch skips the log block. That contradicts FR-3's “always prints” requirement (`.pan/drafts/PAN-6580.md:110`) and the post-PR check that every shard log contains a block (`:485`). The proposed test only checks that a thrown writer does not reject. Catch the summary-file write separately, then always print the block; assert the markers are logged when the injected writer throws.

## blocks-the-design: Eventually loops past a hook timeout

The exact `eventually()` code catches failed `onTestFinished`/`onTestFailed` registration and then loops without cancellation (`.pan/drafts/PAN-6580.md:370-393`). Vitest explicitly makes those registrations throw inside a test hook (`node_modules/.bun/@vitest+runner@4.1.11/node_modules/@vitest/runner/dist/chunk-artifact.js:2582-2588`). Existing root-suite hooks use `vi.waitFor`, for example `tests/unit/lib/mcp/relay/relay-loopback.test.ts:42-49`, so the proposed mechanical replacement can run in a hook. When its condition never holds, the hook times out but the real 10 ms timer keeps the abandoned loop active. Either support hook cancellation or reject immediately when hook registration fails; add a hook-timeout regression test before recommending blanket replacement.

## blocks-the-design: Ratchet misses new uses of existing waits

Decision 11 explicitly counts a file-local helper once at its definition (`.pan/drafts/PAN-6580.md:100`), while Decisions 8-9 claim the ratchet prevents new real-time waits (`:97-98`). `src/dashboard/server/__tests__/ws-terminal-herdr-snapshot.test.ts:75-80` defines a 2 s wall-clock helper and calls it at lines 151 and 183. Adding a third `await waitUntil(...)` changes none of P1-P6's matching lines, so the baseline and lint still pass while a new budget verdict enters the root suite. Count new call sites of known budget helpers, or narrow the stated guarantee and add a separate gate that enforces the issue's “no new real-time waits” criterion.

## blocks-the-design: Original acceptance is deferred to other issues

Decision 9 acknowledges the issue's literal “no real-time waits remain” acceptance but leaves 765 budget sites in 186 files (`.pan/drafts/PAN-6580.md:98`, `:531-533`). WI-7 files sibling issues and posts a comment saying the acceptance moves to them (`:460-479`); no work item makes that acceptance true before this issue is marked done. The operator must decide that scope change. Keep the original acceptance in this plan and complete it, or obtain an explicit revision of the issue's acceptance before treating the narrower plan as complete.
