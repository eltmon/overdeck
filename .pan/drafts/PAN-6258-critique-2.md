plan-digest: c3332ce48e2c31c0428bb108ac2c4efbcb29311dab22c8cb938104a811bb1124

## blocks-the-design: Isolated lane fence still authorizes the raw name

`src/dashboard/server/isolated-agent-fence.ts:396-400,420-422` passes the raw lane ref to `isolatedTargetAllowed`. Its resolver tries a `conv-`-prefixed name before the stripped name (`:134-140`), while the stop route acts on the stripped name (`src/dashboard/server/routes/lanes.ts:393-400`) and GET does the same (`:321-335`). With existing lanes `conv-foo` and `foo`, an isolated token for `conv-foo` passes `POST /api/lanes/conv-foo/stop` because it owns `conv-foo` (`isolated-agent-fence.ts:179-189`), then stops `foo`; GET reads `foo` by the same mismatch. The PRD's D5 explicitly leaves GET unchanged, and the xBRIEF has no isolated fence item. Resolve the lane ref with `laneNameOfRef` before the isolated fence's stop and GET target checks, and test both collision cases.

## blocks-the-design: Lane CLI sends the wrong ref for an existing prefixed lane

`src/cli/commands/lane.ts:79-92` resolves `conv-conv-foo` (or a numeric row ID) to a row named `conv-foo`, but `laneStopCommand` and `laneReapCommand` send `lane.name` directly as the route ref (`:589-613`). After this plan, `/api/lanes/conv-foo/stop` and `/reap` resolve to `foo`; an operator invoking `pan lane stop` or `pan lane reap` for the existing `conv-foo` row can act on `foo` instead. The PRD's D5 calls the CLI an operator-side lookup and excludes it, while FR-5 promises an existing `conv-<x>` row is addressable as `conv-conv-<x>`. Send `laneRefOfName(lane.name)` from both CLI commands and add a test using a resolved row named `conv-foo`.
