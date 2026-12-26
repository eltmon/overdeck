plan-digest: 4e5afaac462e7edf0b4af8078c7d4dd809a8821849a152246f3bcaeafc468061

## blocks-the-design: Home reap selects a different lane than it reaps

`src/dashboard/server/routes/lanes.ts:353,372-376` tests the raw `:name` for a local lane, then passes that same ref to `reapLane`. `src/lib/lanes/reap.ts:119` strips one leading `conv-` before selecting the row. If local lanes `conv-foo` and `foo` both exist, `POST /api/lanes/conv-foo/reap` selects the local branch because `conv-foo` exists, then removes and archives `foo`. If `conv-foo` is a remote stand-in and `foo` is not, the route forwards `conv-foo` to the owner; the planned owner check resolves it to `foo` and returns `unknown-lane`, after which `handleRemoteLaneReap` archives the `conv-foo` stand-in (`routes/lanes.ts:153-165`). This is the same check-one-name, act-on-another defect in a destructive lane door; the PRD's door inventory omits it.

Resolve the ref before the home route's local/remote selection. Use that resolved name for the remote lookup and forwarding, and ensure the local `reapLane` receives a ref that resolves to the same name exactly once. Add collision tests for local and remote lanes, including existing `conv-*` rows, before declaring the lane door behavior consistent.

## sharpens-framing: Reserved prefix wording overstates the rule

The planned `reference/lanes.mdx` sentence says "a lane name never starts with `conv-`", while the PRD D4 explicitly leaves existing `conv-*` lane rows in place and `src/lib/overdeck/conversations.ts:560-566` documents exact-name `conv-*` rows. The owner launch door will reject *new* names with that prefix; existing rows can still be addressed as `conv-conv-<name>`. State the new-name restriction and existing-row addressing rule in the docs.
