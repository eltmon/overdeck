plan-digest: bdad1e13b9557729638e09498ed9701917d4bec10c9a806f31edb557fe845a9d

## blocks-the-design: Direct reads can lower the same window

The request says usage for the same account and reset time never falls. The draft instead exempts every direct provider answer and asks for a test that a lower direct value is accepted ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/.pan/drafts/pan-8081.md), lines 44–49 and 71–85). The existing [applyResponse](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/src/dashboard/server/services/plan-usage-service.ts), lines 411–418, replaces `record.good.windows` outright, so a same-reset 87% → 69% direct response clears the warning. The linked "same-reset-never-falls" criterion checks only a status-line drop. Make the same-reset rule apply to direct reads, or explicitly narrow the requirement and define the smallest reset-credit exception that the operator accepts.

## blocks-the-design: Sixty seconds hides a new reset time

The draft treats reset times within 60 seconds as one window ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/.pan/drafts/pan-8081.md), lines 31–41 and 63–65). A stored reset at 12:00:00 and a new reset at 12:00:30 with 3% would retain 87%, contrary to "A new reset time starts again from its own value." The cited precision mismatch is fractional ISO time versus whole epoch seconds; [resetMs](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/src/dashboard/server/services/plan-usage-files.ts), lines 88–92, already parses both as instants. Bound equivalence to the documented rounding precision, and make the new-reset acceptance criterion fail for a distinct reset less than 60 seconds later.

## blocks-the-design: The live drop has no account identity

The draft promises a rule for the *same account* while explicitly leaving cross-account live readings unrecognized ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/.pan/drafts/pan-8081.md), lines 7–10 and 29–30; the xBRIEF NonGoals). The [status-line script](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/sync-sources/hooks/statusline.sh), lines 20 and 111–118, writes only `rate_limits` into one shared file. [ingestLiveDrops](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/src/dashboard/server/services/plan-usage-service.ts), lines 676–684, attaches it to the current native record without checking which sign-in produced it. After a sign-in switch, an old session's higher percentage and later reset can therefore populate the new account and its routing value. Bind a live reading to the login that produced it, or limit the claimed per-account behavior and get an explicit decision on this known failure.

```json coverage
[
  { "id": "weekly-same-reset-keeps-high-water", "result": "covered", "item": "ignore-older-live-windows", "criterion": "ignore-older-live-windows.ac1" },
  { "id": "weekly-new-reset-starts-fresh", "result": "same-as", "behavior": "new-reset-starts-again" },
  { "id": "five-hour-window-follows-same-rule", "result": "same-as", "behavior": "five-hour-and-codex" },
  { "id": "codex-follows-same-path", "result": "same-as", "behavior": "five-hour-and-codex" },
  { "id": "usage-surfaces-agree", "result": "covered", "item": "ignore-older-live-windows", "criterion": "ignore-older-live-windows.ac1" },
  { "id": "last-request-time-if-available", "result": "excluded", "nonGoal": "No change to `sync-sources/hooks/statusline.sh`: the terminal of an idle session keeps showing its own last percentage." }
]
```

```json expected-behaviors
[
  {
    "id": "weekly-same-reset-keeps-high-water",
    "expected": "For one account and weekly reset time, a later lower status-line percentage leaves the higher usage in place, including its Needs you warning.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A test: 87 %, then 69 % with the same reset time, keeps 87 % and the row"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ignore-older-live-windows",
      "criterion": "ignore-older-live-windows.ac1"
    }
  },
  {
    "id": "usage-surfaces-agree",
    "expected": "The usage page, account routing, and Needs you row reflect the same retained usage value.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The usage page, the routing between accounts and the \"Needs you\" row use the same value."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ignore-older-live-windows",
      "criterion": "ignore-older-live-windows.ac1"
    }
  },
  {
    "id": "last-request-time-if-available",
    "expected": "If the status line can carry the session's last-request time, an idle redraw does not count as a new reading.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Better still, if the status line can carry it: the time of the session's last request, so that a redraw is not taken for a reading."
    },
    "foundBy": "critic",
    "decision": {
      "type": "excluded",
      "reason": "NonGoal: No change to `sync-sources/hooks/statusline.sh`: the terminal of an idle session keeps showing its own last percentage."
    }
  }
]
```
