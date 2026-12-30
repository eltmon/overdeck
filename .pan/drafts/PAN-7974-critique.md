plan-digest: a7c629f0434fc847ce8cf809c75826bd9565ecd3109910518946fd405225211a

## sharpens-framing: The three views are not checked on a change

The draft links `all-places` to `deacon-rows-live.ac2`, but that criterion only checks that a watching list sends a change signal. PRD lines 80–92 likewise test the custom server list, not whether the dashboard, Flywheel, and phone views replace the old row after that signal. The existing `src/dashboard/frontend/src/App/__tests__/needsYouServerList.test.tsx`, lines 98–107 and 309–313, checks those surfaces with a static served list; it does not exercise the raising and clearing transitions. A broken consumer could leave a stale row while ac1 and ac2 still pass. Add a criterion and a focused test in that existing frontend file that advances the served list and revision twice, then checks the row on each requested view after both changes. This can be a component test; a browser test is unnecessary.

## sharpens-framing: The append-once test supplies its own answer

PRD lines 89–90 say the append-once test will answer its own request, while `deacon-rows-live.ac3` promises the call returns the *server's* outcome. The real handler uses the process-global `getEventStore().appendOnce` at `src/dashboard/server/routes/internal-events.ts`, lines 138–163, so a canned response cannot establish that the server committed the row or returned the actual result. This matters to the other affected Deacon rows emitted with `emitActivityEntryOnce` (`src/lib/activity-logger.ts`, lines 229–249). In a separate test, initialize the real server store, install the client as the activity provider, send through the real append-once route, and assert the stored row and returned outcome. The main two-store test can remain as specified for the raising and clearing route.

## footnote: Qualify the direct-write documentation

PRD line 96 asks the architecture note to say that a row written to the database directly shows only after a restart. Direct writes by the dashboard store publish synchronously to subscribers (`src/dashboard/server/event-store.ts`, lines 499–520), including the activity projection (`src/dashboard/server/services/activity-feed-projection.ts`, lines 82–89). Say **a direct write by the Deacon's separate store** is invisible to the dashboard until replay.

```json coverage
[
  { "id": "raised-row-appears-live", "result": "same-as", "behavior": "all-places" },
  { "id": "cleared-row-disappears-live", "result": "same-as", "behavior": "all-places" },
  { "id": "route-projection-regression-test", "result": "covered", "item": "deacon-rows-live", "criterion": "deacon-rows-live.ac1" },
  { "id": "other-deacon-rows-identified", "result": "covered", "item": "deacon-rows-live", "criterion": "deacon-rows-live.ac5" }
]
```

```json expected-behaviors
[
  {
    "id": "route-projection-regression-test",
    "expected": "A regression test sends a raising event and a clearing event through the internal route into a running projection and reads the list after each.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A test that sends a raising and a clearing event through the internal route into a running projection and reads the list after each."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "deacon-rows-live",
      "criterion": "deacon-rows-live.ac1"
    }
  },
  {
    "id": "other-deacon-rows-identified",
    "expected": "The work identifies which other Deacon rows are affected, if any.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "If other rows of the Deacon are affected, say which."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "deacon-rows-live",
      "criterion": "deacon-rows-live.ac5"
    }
  }
]
```
