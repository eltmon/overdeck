plan-digest: 6e07628b31e0d59ed159ec72d7a0e10f59be94a574291d5fa97015b6c1987f2d

## blocks-the-design: Second merge can remain planned

The PRD says the next-part state ends when a different PR merges, even if its `merge.completed` entry has not arrived ([PAN-8466.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/.pan/drafts/PAN-8466.md), lines 48–50). WI-3 instead sets membership from `nextPartOfIssue(id)` and only the Boolean `mergedPrIssues` (lines 191–193). The current gatherer stores merged PRs only as issue IDs ([pipeline-membership-gather.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/src/lib/pipeline-membership-gather.ts), lines 763 and 913–938). Thus when part 2's PR merges before `merge.completed` is stored—the case `cleanup-spares-part.ac3` explicitly tests—the part 1 journal entry still makes membership `planned_backlog`, hiding the normal `post_merge_limbo` close-out path ([pipeline-membership.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/src/lib/pipeline-membership.ts), lines 163–170). Carry the newest merged PR number into the membership decision and compare it with `nextPart.mergedPr`; test this same missing-journal case in membership.

## blocks-the-design: Accepted handoff can vanish

WI-1 writes `part.next-requested`, returns 202, and starts an unawaited server-side `finish` that stops the work agent and starts the planner ([PAN-8466.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/.pan/drafts/PAN-8466.md), lines 114–128 and 130–132). D-8 retries only inside that running server. If the server exits after 202 or after stopping the agent, the journal still says “being planned,” but nothing in the draft replays the pending planner start. Existing `handoff.requested` recovery handles exactly this interruption for the later planner-to-work handoff ([deferred-handoff.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/src/lib/cloister/deferred-handoff.ts), lines 32–39). Give the next-part handoff a durable pending/started transition and a restart recovery reader; test an interruption between the 202 and planner start.

## sharpens-framing: New IDs can repeat merged work

`planner-knows-parts.ac1` checks that the prompt tells the planner not to repeat merged work. `planner-knows-parts.ac3` rejects only reused item IDs, and `.ac4` accepts new IDs while preserving old status (draft xBRIEF, lines 427–457). WI-2 likewise validates only `closedItems` IDs ([PAN-8466.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/.pan/drafts/PAN-8466.md), lines 155–168). A second plan could describe a merged item again under a new ID and pass all three criteria, despite the request that the planner “does not plan them again.” Add a two-part acceptance case where the second plan uses a different ID for part 1's work and is rejected or corrected before finalization. The current expected-behavior link to `.ac1` proves the instruction is present, not the resulting plan.

## footnote: One-door link ends at planner start

The draft's `one-door` expected behavior links to `next-part-door.ac2` (draft xBRIEF, lines 83–96), which ends when the planner starts (lines 349–354). The requested behavior includes restarting the work agent; `whole-way-and-docs.ac1` names that check (lines 689–694). Point the `one-door` link to the whole-way criterion. I checked the PRD, draft xBRIEF, and cited code; I ran no tests and changed no repository files.

```json coverage
[
  { "id": "next-part-door", "result": "same-as", "behavior": "one-door" },
  { "id": "merged-parts-known-to-planner", "result": "same-as", "behavior": "planner-knows-parts" },
  { "id": "part-planning-page-status", "result": "covered", "item": "page-names-part", "criterion": "page-names-part.ac1" },
  { "id": "work-role-names-door", "result": "covered", "item": "whole-way-and-docs", "criterion": "whole-way-and-docs.ac4" },
  { "id": "single-part-unchanged", "result": "covered", "item": "whole-way-and-docs", "criterion": "whole-way-and-docs.ac3" },
  { "id": "merged-items-stay-closed", "result": "covered", "item": "whole-way-and-docs", "criterion": "whole-way-and-docs.ac2" }
]
```

```json expected-behaviors
[
  {
    "id": "part-planning-page-status",
    "expected": "The issue page says part 1 is merged and part 2 is being planned, using wording from ISSUE_WORDS.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The issue page names it: \"Part 1 is merged. Part 2 is being planned\", with the words from `ISSUE_WORDS`."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "page-names-part",
      "criterion": "page-names-part.ac1"
    }
  },
  {
    "id": "work-role-names-door",
    "expected": "The work agent's role text names the next-part planning door so the agent uses it without asking the operator.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The role text of the work agent names this door, so that it does not ask."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "whole-way-and-docs",
      "criterion": "whole-way-and-docs.ac4"
    }
  },
  {
    "id": "single-part-unchanged",
    "expected": "A ticket with one part behaves as before.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "one that a ticket with one part behaves as before"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "whole-way-and-docs",
      "criterion": "whole-way-and-docs.ac3"
    }
  },
  {
    "id": "merged-items-stay-closed",
    "expected": "Items from the merged part stay closed while the next part is planned and worked.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "one that the merged part's items stay closed"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "whole-way-and-docs",
      "criterion": "whole-way-and-docs.ac2"
    }
  }
]
```
