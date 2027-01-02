plan-digest: feb009139f4d6f73447ac763043047f6f555302bf748083aa726ccc1c27ebbc5

## blocks-the-design: Silent tracker still starts restart work

The request says a missing tracker answer waits for the next pass and asks the sibling restart steps to use the same call. The draft instead requires boot adoption to call the review starter when the tracker is silent (`boot-adoption.ac2`; PRD lines 43–44, 77–78). It also leaves crashed work recovery unchanged (PRD lines 45–47): `isIssueClosed` returns false on a tracker no-answer error in [issue-closed.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8523/src/lib/cloister/issue-closed.ts), lines 141–143 and 242–246, so [crashed-work-resume.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8523/src/lib/cloister/crashed-work-resume.ts), lines 313–335, resumes that agent. The latter already checks for a known close, but neither path waits on an unknown state. Make the plan specify one answer for tracker silence across these restart starters, or explicitly narrow the request's wait rule and obtain the operator's decision. The current acceptance criteria would pass while these paths still start work during tracker silence.

## blocks-the-design: Error outcomes contradict each other

PRD D-2 says a failure not recognized by `trackerGaveNoAnswer` stays open (lines 31–32), and `undispatched-closed.ac3` requires a review request for that failure. PRD D-3 says an unexpected error becomes unknown (lines 33–34), and `undispatched-closed.ac5` requires that same outcome. In the current [issue-closed.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8523/src/lib/cloister/issue-closed.ts), lines 141–143 and 196–197, a non-no-answer failure becomes false and is cached. Thus the two criteria prescribe opposite results for the same failed read. Choose the behavior for this error class, then align D-2, D-3 and both criteria so one test can enforce it.

I checked the named PRD, draft xBRIEF, recovery call sites, tracker error classifier and state lookup directly. I did not run tests or change files.

```json coverage
[
  { "id": "closed-undispatched-review", "result": "covered", "item": "undispatched-closed", "criterion": "undispatched-closed.ac1" },
  { "id": "tracker-silent-waits", "result": "same-as", "behavior": "silent-waits" },
  { "id": "open-review-still-requested", "result": "covered", "item": "undispatched-closed", "criterion": "undispatched-closed.ac3" },
  { "id": "closed-sibling-recovery", "result": "same-as", "behavior": "siblings-same" }
]
```

```json expected-behaviors
[
  {
    "id": "closed-undispatched-review",
    "expected": "After restart, undispatched-review recovery skips a closed ticket, requests no review, and logs a closed skip, including when its journal tail is verification.passed.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Before it requests a review, the step asks `isIssueClosed` (`src/lib/cloister/issue-closed.ts`) and skips a closed ticket with a log line (`logSkip`, kind `closed`)."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "undispatched-closed",
      "criterion": "undispatched-closed.ac1"
    }
  },
  {
    "id": "open-review-still-requested",
    "expected": "An open ticket still receives the review request during undispatched-review recovery.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "open ticket → request as today"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "undispatched-closed",
      "criterion": "undispatched-closed.ac3"
    }
  }
]
```
