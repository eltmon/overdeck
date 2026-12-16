# Successor organization verification

Browser verification found two layout defects, both fixed in this item: compact
lane content exceeded a 240px column, and successor padding let the favorite
star cover the overflow button. Lane text now truncates within its own flex
container while the provider and controls remain outside it. Lanes remain
single-line rows. Successors reserve the existing 22px star gutter.

The shared SQL projection was extracted into `conversation-select.ts` in the
single-detach item to stay within the mapper's file-size cap. The cost-recording
hook was rebuilt because it bundles database initialization. No caps were raised.
The first build's package smoke test hit a read-only shared npm cache; the full
build passed using a workspace-local cache. Initial fixture/type errors were
fixed; no checks or requirements were skipped.

## Evidence

These are actual built-dashboard captures, not the synthetic preview. The
baseline was captured before production edits. Both runs used an isolated HOME;
neither touched the operator's dashboard. The final browser journey uses real
SQLite records and real PATCH requests. Read overrides supply live/pending
visual states without launching agents, and an unavailable About summary
proves that retained history appears independently of summary generation.

| Width | Before | After light | After dark |
| --- | --- | --- | --- |
| 240px | [Light baseline](pan-6611-before-240-light.png) | [Light](pan-6611-after-240-light.png) | [Dark](pan-6611-after-240-dark.png) |
| 264px | Baseline retained in session scratch | [Light](pan-6611-after-264-light.png) | [Dark](pan-6611-after-264-dark.png) |
| 320px | [Dark baseline](pan-6611-before-320-dark.png) | [Light](pan-6611-after-320-light.png) | [Dark](pan-6611-after-320-dark.png) |

[Collapsed with selected successor](pan-6611-collapsed-selected.png) and
[history after restart](pan-6611-final-state.png) cover the remaining states.
The surrounding empty-project shell and notices belong to the isolated fixture.

## Visual critique

Inspected all six final width/theme captures and compared the saved baselines.
The 18px/36px connectors distinguish source, successor, and nested successor.
The disclosure has a visible count and native focus ring. Full source identity
remains in the link's accessible name and title when visible text truncates.
Provider text occupies a separate compact line, so it remains visible at 240px.
The neutral Latest caption adds no second status color. Failed and ended rows
retain their existing glyphs; lanes remain compact.

At narrow widths, lane title/report text can truncate to preserve the model and
controls. Full title and lane identity have tooltips; the full report text stays
in the accessible DOM. Source/model text keeps the established 10px minimum.
No new typography, color, border, or spacing tokens were introduced.

Impeccable `detect --json` ran once on ConversationList, ConversationRow,
conversation-successors.module.css, and ConversationAboutDrawer and returned
`[]`. The initial six-record browser review did not exercise focus beyond overscan or
stalled successors. Specialist review found those gaps; the follow-up below
records the corrections and expanded verification.

## Checks

- Focused backend tests pass: detach invariants, old-database top-ups, immutable
  history, name replacement, source removal, lane restrictions, lifecycle
  close-out, pending/recovered forks, atomic bulk refusal, and indexed counts.
- Focused frontend tests pass: grouping, preference selection, disclosure,
  virtualization, both menus, pending states, and history without a summary.
- The Playwright journey passes real single/bulk moves, same-HOME restart,
  title/session/transcript identity, retained descendants and lane rows, failed
  writes without regrouping, focus restoration, and 400/401/403/404/409 responses.
- Every width/theme combination checks conversation-list overflow and clicks
  both successor and lane overflow controls. Enter/Space disclosure and the
  selected-child collapsed policy are exercised in the browser.
- Full build, full typecheck, and changed-file lint pass. The frontend was rebuilt
  and its relevant component tests rerun after the browser-driven layout fixes.

## Review follow-up

Specialist review reproduced lost focus when detachment moved a row beyond the
virtual window and found that stalled successors had lost their accessible
label. CI also found a render-count test using the old disclosure name. All
three are fixed. No requirements were deferred. Test fixture corrections
included absolute session URLs, asynchronous native scroll events, singular
successor labels, and waiting for the refetched list before checking focus.

The list now receives a pending focus request, locates the refreshed flat index,
scrolls it into view, and focuses the mounted row. Both single and bulk detachment
retain deliberate focus changes to the composer while the request is pending.
The 100-intervening-row browser cases use real PATCH routes and preserve sort
choice and stored triage. The existing six-record journey still verifies reload,
server restart, permissions and content identity.

Successors retain visible stalled-time text, its accessible name, and fallback
reason/recovery tooltips. Both captions are neutral; the existing status glyph
is the only colored status indicator. Inspected the [240px warning state](pan-6611-review-warnings.png)
and [bulk-detach focus below 100 intervening rows](pan-6611-review-bulk-focus.png)
in the isolated built dashboard. Warning text wraps within the row; the final
focused parent is visible at the bottom of the scrolled list.

The synthetic preview now stores disclosure state by root, calculates counts
and Latest per group, and preserves the original source ID. Its browser test
promotes the middle row, toggles both groups independently, and follows a
retained grandchild source link back to the correct parent.

Database open now compiles the shared conversation projection with LIMIT 0 after
top-ups, before caching the writable handle. Fault-injection tests block each
provenance column and the older project_key column in turn: initialization
fails, closes each attempted handle, and retries successfully after the fault
is removed. Duplicate-column errors remain idempotent. The standalone cost hook
was regenerated because it bundles this initialization path.

Follow-up validation: 193 frontend tests in five named files and 78 backend tests
in five named files passed. All four Playwright cases passed (the existing
persistence/permissions journey, two virtual-window detach cases, and the preview
interaction case). Full project typecheck, frontend/server builds, regenerated
hook checks, changed-file lint, and lint on the final test refinements passed.
No full host suite was run; CI owns that check.

CI follow-up on `f3b8663f`: reproduced the discovered-session startup test's
`no such table: conversations` failure. Its hand-built two-table fixture did not
represent a complete legacy Overdeck database. The fixture now creates the full
schema, removes only `discovered_sessions.harness`, and closes/reopens through
the production database door. It verifies the missing-column precondition,
`claude-code` backfill, and preservation of the original scan timestamp. The
required conversation-projection startup guard remains intact.
The failing test and schema-topup suite passed all 25 tests after the shared
CPU admission wait. Focused ESLint and diff checks also passed. This follow-up
changes the fixture only; it does not weaken production schema validation.

## Collapsed destination and CI divider follow-up

CodeRabbit thread 4933981096 identified that a detached settled or snoozed root
could disappear into its collapsed destination. The list now uses its refreshed,
filtered section model to expand that destination before handing focus to the
virtual list. It preserves pending-input priority, active-only scope and deliberate
focus changes to the composer. The two affected list test files pass 76 tests,
including both collapsed destinations, composer focus and active-only filtering.

CI on `810e6a00` passed all successor browser cases but failed the divider-drag
fixture. Local reproduction measured the list shrinking from 489.40625px to
451.40625px during the drag when an unrelated setup banner appeared. The same
pixel movement then yielded 38% instead of the expected 40%. The divider fixture
now supplies deterministic sync/search status responses, preventing those
unrelated notices from changing its available height. Production divider behavior
and the drag assertions remain unchanged.

Local validation encountered severe shared-host CPU pressure (load average near
200): the first focused command matched no parameterized test names, corrected
runs hit test/request timeouts, and subsequent validation used a 30-second unit
test budget and a temporary browser config with 60-second action and 30-second
assertion budgets. The persistence recheck also used a temporary ten-minute
journey budget after hitting its four-minute limit. These local budgets do not
change the committed test limits.

The persistence fixture now drains intercepted reads and closes its page before
the deliberate server restart, then opens a fresh page with the same browser
storage. The warning-visualization transition also drains reads before replacing
its page. Database, transcript and provenance assertions remain after restart,
and cleanup stops the server even if browser-context close fails.

A later local run lost its server near the host orphan-server cleanup event
logged at 18:36:02 UTC (PID 834760). The persistence recheck uses a temporary
symlink to the same built Node server so that host cleanup cannot target it.
That local launcher change is not part of the committed fixture. Another local
recheck terminated with status 143 before producing a result. The restart
cleanup initially omitted reinstalling the synthetic live-status response; its
timeout snapshot exposed that fixture mistake. The final fixture reinstalls
the same read responses after restart.

The new browser cases explicitly select All conversations: the default Active
filter intentionally excludes detached settled/snoozed roots. The unit cases
separately verify that Active stays in force and does not reveal those roots.

Final verification: all eight relevant browser cases passed across scoped runs
(two divider journeys, four detach-focus cases, the preview case and the full
persistence/permissions journey). The last persistence run passed with its
read responses restored across restart. The temporary server launcher and
journey timeout were restored before commit. Frontend strict typecheck/build,
76 list tests, full changed-file lint, final test-file ESLint and diff checks
passed. Settled and Snoozed focus screenshots were inspected directly.

## Nested bulk-parent focus follow-up (review B3)

The review reproduced a selected nested parent disappearing after its last
pending child detached: the containing root returned from Needs you to a
collapsed Settled/Snoozed section, but focus lookup searched roots only. Both
new isolated-browser cases reproduced the missing target after a successful
PATCH against the unchanged frontend, using committed timeout defaults.

Focus lookup now checks the flattened descendants held by each section root.
It runs only while a focus request is pending and retains the existing scope
and composer-focus guards. The selected-descendant rendering rule keeps the
parent visible when loss of the last pending child collapses its group. Unit
cases cover nested bulk parents in Settled, Snoozed and Inbox, composer focus
and Active scope. Browser cases use real relationship writes and confirm the
parent remains attached while its child detaches, the section expands, the
group collapses, and the selected parent regains focus beyond 100 other rows.

Validation for B3: both new browser cases failed before the fix because the
selected row vanished after the successful PATCH. After rebuilding, all six
detach-focus browser cases passed with the committed configuration, timeout
limits and server launcher. Nested Settled/Snoozed screenshots were inspected.
Frontend strict typecheck/build and focused ESLint passed. The initial unit
command remained in gate admission, then ended with status 143 without a
result; validation was restarted on both affected list test files.
The full unit rerun passed 84 of 85 tests after the existing wrapper's
30-minute CPU admission timeout triggered its automatic fallback. One nested
Inbox case exceeded the five-second default without an assertion failure;
its isolated retry uses a 30-second CLI budget. Committed test limits and
admission settings remain unchanged.
