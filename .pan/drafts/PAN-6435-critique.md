plan-digest: 856e4c6520b2454c0a5d2ef33d8a3bbd5c28cabb2345dfda4b00f784c64eac9b

## sharpens-framing: Cross-version tab decoding is stricter than stated

PRD D-5 says no strict cross-version decoder breaks and checks only the stream `unavailable` message, status, and the HTTP pane error mapper. But `BrowserTabLifecycle.Unavailable.reason` uses `BrowserEngineFailureReason` (`packages/contracts/src/browser.ts:229-236`), and a stream `tab` output embeds `BrowserTabSnapshot` (`packages/contracts/src/browser-stream.ts:392-395`). The frontend drops a stream output when its schema fails (`src/dashboard/frontend/src/lib/browserStream.ts:183-185`). If an older peer emits a tab snapshot carrying `resource_pressure`, the claimed `launch_failed` fallback does not apply to that output. Reconcile D-5 with this decoder: add a focused legacy decode test and normalization if such snapshots can cross versions, or state the narrower compatibility guarantee and its consequence.

## footnote: Partition wrapper becomes a duplicate

`openContext` already creates the context and applies permissions (`src/lib/browser/partition-contexts.ts:126-141`). WI-1 makes `openPartition` a one-line call to `openContext`, while `PartitionContextsDeps.host` still names `engineDeps` and `readConfig` solely for the deleted check (`src/lib/browser/partition-contexts.ts:27-28,143-152`). Replace the two `openPartition` calls with `openContext`, then remove the wrapper and narrow the host dependency type.

## footnote: Changelog overstates engine startup

WI-6's proposed changelog says opening a browser tab "always starts the engine." The host calls `ensureEngine` only when `render === 'server'`; its native tab path needs no engine (`src/lib/browser/server-browser.ts:644-648`). Say that a streamed tab can start the engine on a busy machine, without claiming every tab starts it.
