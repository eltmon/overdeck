plan-digest: b56378216f0b3fbc08226cfe70c7926837cead70a0348c7053c04ddf66749cd3

## blocks-the-design: Direct reads can lower the same window

The request says that use for the same account and reset time "never goes down." D-4 and `ignore-older-live-windows.ac4` instead require a lower direct reading to replace it. That is what `applyResponse` currently does: it assigns `record.good = { windows: reading.windows, ... }` without comparing windows ([plan-usage-service.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/src/dashboard/server/services/plan-usage-service.ts), lines 411–418). The PRD's example of a plan change or reset credit explains the tradeoff but does not resolve the contradiction with the requested rule. The smallest correction is to apply the same account/reset rule to direct readings and test a lower direct value with the same reset; if legitimate decreases must remain possible, make that exception an explicit product decision.

## blocks-the-design: Routing can keep a different percentage

`ignore-older-live-windows.ac1` checks the pool value only after calling `refreshPoolNow()`. The live drop changes the native record in `mergeLive` ([plan-usage-service.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/src/dashboard/server/services/plan-usage-service.ts), lines 676–684), while routing receives a copy from `fromNative` only when `pollPool` runs (lines 515–526 and 549–552). `setPoolSnapshot` retains that copy until the next pool read ([cliproxy-routing.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/src/lib/cliproxy-routing.ts), lines 125–135). Thus a direct reading can raise the page to 87% while routing still holds 86%; ignoring a later 69% drop leaves the mismatch, yet the criterion passes after its forced refresh. Make the routing update follow an accepted native value, and check the stored pool snapshot immediately after the drop without calling `refreshPoolNow`; or explicitly narrow the stated consistency guarantee to the next pool refresh.

## blocks-the-design: An old session can fill a new account

The rule is scoped to "the same account," but the Claude drop writes only `rate_limits` ([statusline.sh](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/sync-sources/hooks/statusline.sh), lines 20 and 111–118). `noteIdentity` clears the native record when the login changes ([plan-usage-records.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/src/dashboard/server/services/plan-usage-records.ts), lines 228–241), then `ingestLiveDrops` accepts a later drop without an account check ([plan-usage-service.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8081/src/dashboard/server/services/plan-usage-service.ts), lines 676–684). An idle session from the old login can therefore put its percentage on the new login; with Claude polling off, line 443 says only status-line drops fill that account. The PRD names this as a NonGoal, but it means the per-account promise can fail indefinitely. Add a trustworthy account boundary for drops, or state an implementation checkpoint and obtain the operator's decision on this known exception.

```json coverage
[
  { "id": "weekly-same-reset-keeps-high-water", "result": "covered", "item": "ignore-older-live-windows" },
  { "id": "usage-surfaces-agree", "result": "same-as", "behavior": "usage-surfaces-agree" },
  { "id": "last-request-time-if-available", "result": "excluded", "nonGoal": "No change to `sync-sources/hooks/statusline.sh`: the terminal of an idle session keeps showing its own last percentage." },
  { "id": "five-hour-window-retains-high-water", "result": "covered", "item": "ignore-older-live-windows" },
  { "id": "codex-same-path-protected", "result": "covered", "item": "ignore-older-live-windows", "criterion": "ignore-older-live-windows.ac4" }
]
```

```json expected-behaviors
[
  {
    "id": "weekly-same-reset-keeps-high-water",
    "expected": "For one account and weekly reset time, a lower status-line percentage leaves the higher usage and its Needs you warning in place; a new reset time accepts its own lower value.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "For the same account and the same reset time, use never goes down: a lower value is an older one and is ignored. A new reset time starts again from its own value."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ignore-older-live-windows"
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
  },
  {
    "id": "five-hour-window-retains-high-water",
    "expected": "A lower 5-hour usage reading for the same account and reset time is ignored, while a new reset time accepts its own value.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The same check for the 5-hour window"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ignore-older-live-windows"
    }
  },
  {
    "id": "codex-same-path-protected",
    "expected": "If Codex uses the same status-line path, its usage readings get the same protections.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "and for Codex if it has the same path."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "ignore-older-live-windows",
      "criterion": "ignore-older-live-windows.ac4"
    }
  }
]
```
