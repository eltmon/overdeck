plan-digest: e1a7f55fe6717bffc5cfb658def036df5e51004a7f79928eb7267211edfbb339

## blocks-the-design: red-first callback message cannot occur

The PRD's WI-1 test 3 pauses after `raw.fetch()` resolves, closes the context, then calls `response.json()` (`.pan/drafts/PAN-6626.md`, lines 139 and 142). In Playwright 1.63.0, `APIResponse.body()` converts disposal to a plain `Error("Response has been disposed")` (`node_modules/.bun/playwright-core@1.63.0/node_modules/playwright-core/lib/coreBundle.js`, lines 59459-59469). `RouteHandler._handleImpl` adds `while running route callback` only when `isTargetClosedError2(e)` is true (lines 60149-60164; the predicate is `instanceof TargetClosedError2` at line 57678). The required red-first text therefore cannot come from this handshake; raising the 250 ms window cannot change its error type. Change the test 3 red-first criterion to accept `Response has been disposed`, or change that handshake to keep `route.fetch()` pending until close if the callback suffix is required.

## blocks-the-design: lint rule permits the same raw fetch under another name

The proposed selector matches only `callee.object.name='route'` (`.pan/drafts/PAN-6626.md`, lines 261-269). The plan itself bypasses it with `const raw = route; await raw.fetch()` in regression tests 2 and 3 (lines 138-139). A new spec can use the same alias and pass ESLint and the `grep "route.fetch("` acceptance check while retaining the teardown race, so FR-4's prevention claim does not hold. I reran `rg -n '\.fetch\(' src/dashboard/frontend/tests --glob '*.spec.ts'`: all 21 current `.fetch()` calls are route fetches. Match `.fetch()` regardless of receiver in spec files, and place the deliberate raw regression calls in an explicitly exempt fixture module or a narrow test exception.
