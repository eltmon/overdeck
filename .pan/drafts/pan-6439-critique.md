plan-digest: a7b5aad977a55b1240cfce59194f97b785b72135fa11f28405f30327f711663f

## blocks-the-design: Degraded pane inventory may never refresh

The PRD says the 10-second enrichment poller already refreshes panes after a degraded boot (`.pan/drafts/pan-6439.md`, line 128). In fact, `src/dashboard/server/services/agent-enrichment-service.ts`, lines 194 and 208, skips the cycle when Herdr is degraded *before* it calls `getBackendPanes()`. Only a successful list clears that flag (`src/dashboard/server/services/backend-inventory.ts`, lines 243-252). The proposed accessor checks the flag but never initiates a read. A peer dashboard also omits the periodic PR sweep (`src/dashboard/server/main.ts`, lines 604-606). Thus a degraded inventory that recovers with zero panes can keep a stored-running agent `unknown`, violating FR-2. Move an existing periodic `getBackendPanes()` call ahead of the degraded skip, or add an independent bounded refresh. Test degraded boot, backend recovery with zero panes and no browser requests, then `getAgentSnapshots()`.

## blocks-the-design: Self-returning toJSON recurses forever

The proposed `toJsonSafe` calls `toJSON()` before checking or recording the object in `seen` (`.pan/drafts/pan-6439.md`, lines 720-724). For `{ toJSON() { return this }, x: 1 }`, the function repeatedly calls `toJSON` until a `RangeError`; the current JSON round trip produces `{ "x": 1 }`. I checked the latter with Node. This breaks FR-11's JSON-equivalent normalization and can make `emitOnly` fail on a valid payload. Apply `toJSON` once per object visit, then serialize its result without invoking the same object's method again. Add this case to the JSON-equivalence test.

## blocks-the-design: Sparse arrays retain holes

The proposed array branch uses `obj.map(...)` (`.pan/drafts/pan-6439.md`, lines 726-730). `Array(1).map(...)` retains an absent index, while the current `JSON.parse(JSON.stringify(Array(1)))` returns `[null]`; a Node check confirmed `0 in mapped === false` and `0 in roundTrip === true`. The new `emitOnly` payload would differ from the old JSON-normalized payload. Iterate every numeric index and write `null` for holes, then test a sparse array as well as an explicit `undefined` item.

## blocks-the-design: PTY backlog bypasses the new limit at ready handoff

The proposed 8 MiB check applies only in `flushHubOutput` after the not-ready branch (`.pan/drafts/pan-6439.md`, lines 942-955). Existing `src/dashboard/server/pty-hub.ts`, lines 75-80, caps pending output by *chunk count*, not bytes; lines 109-115 then join and send the entire pending output without checking its size or `bufferedAmount`. A client that accumulates over 8 MiB while loading its snapshot can therefore enqueue it all on `ready`, defeating the claimed memory bound. Enforce a byte budget on pending output and at `setClientReady`; terminate and reattach when either exceeds the limit. Add a handoff test with more than 8 MiB pending.

## sharpens-framing: The build banner requires a click

Decision 7 says `NewBuildBanner` “reloads” an old tab (`.pan/drafts/pan-6439.md`, line 133). `src/dashboard/frontend/src/components/NewBuildBanner.tsx`, lines 40-63, reloads only in the button's click handler. An old tab can remain on the incompatible `issues.delta` contract until the user clicks. State that manual reload is required and that updates may be unavailable until then, or specify an automatic reload path if that is the intended guarantee.
