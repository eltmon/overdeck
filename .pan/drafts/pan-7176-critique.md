plan-digest: be5bba311609a04c906f09157a6d416055dad5cda3a360e4e5379ca4a1052673

## blocks-the-design: Runtime events cannot be reduced by type alone

The draft keeps the last event per agent and type, with special retention for `model_set` and `activity_changed`. In `packages/contracts/src/event-reducers.ts`, lines 1369–1390, a `channel_reply` with kind `done` or `needs_input` writes `resolution`, while a later `status` reply preserves that resolution. Keeping only the later `status` reply loses it. Lines 1351–1360 also show that a `message_received` with direction `to_agent` clears `channelReply`, while a later `from_agent` message does not; retaining only the latter can resurrect a cleared reply. The allowed reply kinds are `status`, `done`, and `needs_input` (`packages/contracts/src/types.ts`, line 153). The existing full-history fold is in `src/dashboard/server/services/runtime-seed.ts`, lines 29–54. Specify retention by fields and clearing transitions, then test these two event sequences against the full fold before replacing `queryRuntimeHistory`.

## blocks-the-design: The first page requests the activity feed

The draft says the first page does not need the feed and moves its build behind `whenStartIsQuiet`. On every successful snapshot bootstrap, `src/dashboard/frontend/src/components/EventRouter.tsx`, lines 300–308, calls `seedActivityFeedFromApi()`, which unconditionally fetches `/api/activity/feed` at lines 262–269. That route calls `activityFeedRows()` (`src/dashboard/server/routes/activity-feed.ts`, line 32), and `activityFeedRows()` starts the projection immediately (`src/dashboard/server/services/activity-feed-projection.ts`, lines 133–152). Thus the first page defeats the quiet gate and can move the 403 ms fold onto its request path. Reconcile the browser's unconditional fetch with the proposed gate: make the feed request conditional on an actual consumer, with a defined path for the first page's feed-dependent UI, or choose a cheaper fold if the first page must fetch it.

## blocks-the-design: Async adoption leaves a synchronous caller

The proposed asynchronous `listAdoptableVerificationWorkers` changes the return type from `WorkerState[]` (`src/lib/cloister/verification-worker-supervisor.ts`, lines 128–157) to a promise. Its boot caller iterates the result directly with `for (const worker of listAdoptableVerificationWorkers(...))` in `src/lib/cloister/verification-boot-adoption.ts`, lines 20–37. That file is absent from the item's `files_scope`; `request-review-pipeline.ts` is listed instead. Include the boot adoption file, await the listing before iteration, and update the existing synchronous tests in `src/lib/cloister/__tests__/verification-worker-supervisor-join.test.ts` (for example, lines 428–437).

## sharpens-framing: Post-deploy starts need a separate completion point

The `measure-starts` item says to use the next two deploys, with no extra restart, and its AC1 requires two starts *with this change*. A deploy containing the change follows merge, while the xBRIEF makes this item part of the same pending checklist that precedes completion. State that FR-5 is a tracked post-merge measurement with an owner and trigger, and make clear which pre-merge evidence is required for this PR. This preserves the no-extra-restart requirement without making merge depend on its own future deploy.
