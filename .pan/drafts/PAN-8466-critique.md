plan-digest: ea0b06ed01e446469a429da9b5e5a89850b100a8124800ac762829e4fd18739c

I read the PRD, the draft xBRIEF, and the cited source paths. I did not run tests or change the repository.

## blocks-the-design: A full PR can enter the next-part door

WI-1 takes `referenceLines` from the PR listing and treats `null` as unknown, then permits the handoff ([PAN-8466.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/.pan/drafts/PAN-8466.md), lines 107–109). The GitHub listing requested by `readRepoPullRequestsNow` omits both `body` and `referenceLines` ([pr-listing.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/src/lib/overdeck/pr-listing.ts), lines 58–61 and 429–435). Thus a normal forge read cannot tell a partial PR from a finishing PR. `finishesIssue` needs the body-derived reference text ([issue-pr-reference.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/src/lib/issue-pr-reference.ts), lines 55–74). The door can accept a finished ticket and start a second planner. Fetch the chosen PR's body by number before accepting, using the existing `fetchPullRequestByNumber` in [pull-requests.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/src/lib/overdeck/pull-requests.ts), lines 248–275; refuse or retry when its body cannot be read. Test the ordinary GitHub listing path with a full PR.

## blocks-the-design: Planner failure strands the stopped work agent

WI-1 stops the only work agent before starting the planner, then says a planner failure should tell that agent to rerun the command ([PAN-8466.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/.pan/drafts/PAN-8466.md), lines 112–123). The same plan permits the command only from that work agent (lines 93–99 and 135–137). After `stopAgent`, there is no caller to retry; D-8 explicitly turns the failure into “needs you” (line 64), contrary to the requested handoff without an operator question. Make the server own recovery after a failed planner start, either by retrying the planner or restarting the saved work agent so it can retry. The acceptance criterion must verify an active agent can make that retry, not merely that saved pointers survive.

## blocks-the-design: The sole part record can disappear silently

D-1 makes `part.next-requested` in the workspace journal the only record, and WI-1 says to append it before returning 202 and stopping the agent ([PAN-8466.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/.pan/drafts/PAN-8466.md), lines 46–47 and 110–114). But `appendPipelineEntry` returns success even when its file write fails, while `readPipelineJournal` treats an unreadable journal as empty ([pipeline-journal.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/src/lib/cloister/pipeline-journal.ts), lines 79–115 and 185–231). The planner would then get no merged-part facts, and the issue page would lose its part status. Require a confirmed write and readback before the 202 handoff; on failure, keep the work agent running and return a refusal. Add a write-failure case to `next-part-door.ac3`.

## sharpens-framing: The journey ends before work resumes

The requested end state is a restarted work agent after plan finalization, but WI-5's journey fakes `start-planning` and checks only `canStartFresh` plus a null start-gate refusal ([PAN-8466.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/.pan/drafts/PAN-8466.md), lines 209–213; draft `whole-way-and-docs.ac1`). Those checks pass even if finalization never calls the existing auto-spawn path in [planning-promotion.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8466/src/lib/overdeck/planning-promotion.ts), lines 291–381. `next-part-door.ac2`, linked from `one-door`, stops at starting the planner. Extend the journey through plan finalization and assert that a new work-agent session actually starts with the new plan.

```json coverage
[
  { "id": "next-part-handoff", "result": "same-as", "behavior": "one-door" },
  { "id": "merged-parts-known-to-planner", "result": "covered", "item": "planner-knows-parts", "criterion": "planner-knows-parts.ac1" },
  { "id": "part-planning-page-status", "result": "covered", "item": "page-names-part", "criterion": "page-names-part.ac1" },
  { "id": "work-role-names-door", "result": "covered", "item": "whole-way-and-docs", "criterion": "whole-way-and-docs.ac4" },
  { "id": "single-part-unchanged", "result": "covered", "item": "whole-way-and-docs", "criterion": "whole-way-and-docs.ac3" },
  { "id": "merged-items-stay-closed", "result": "covered", "item": "planner-knows-parts", "criterion": "planner-knows-parts.ac4" }
]
```

```json expected-behaviors
[
  {
    "id": "merged-parts-known-to-planner",
    "expected": "The planner knows which parts have merged and does not plan them again.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The planner is told which parts are merged and does not plan them again."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "planner-knows-parts",
      "criterion": "planner-knows-parts.ac1"
    }
  },
  {
    "id": "part-planning-page-status",
    "expected": "The issue page shows that part 1 merged and part 2 is being planned, using ISSUE_WORDS wording.",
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
      "item": "planner-knows-parts",
      "criterion": "planner-knows-parts.ac4"
    }
  }
]
```
