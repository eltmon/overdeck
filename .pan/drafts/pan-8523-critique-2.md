plan-digest: 842de62472679b0dc50de735a4f8b9d39778ee320373fc1efa0da93078fe52e1

## blocks-the-design: Boot adoption checks after accepting a review

The PRD puts the closed check in `confirmResumedDispatch`, after verification (D-7, lines 45–48). But `adoptSurvivingVerificationWorkers` calls the review starter first (`src/lib/cloister/verification-boot-adoption.ts`, lines 29–43). The starter begins an `in_review` tracker transition, appends `review.requested`, and starts the verification pipeline before it reaches `confirmResumedDispatch` (`src/dashboard/server/routes/workspaces/review-pipeline.ts`, lines 228–245 and 309–349). For a closed Linear ticket, the transition may also change its tracker status (`src/lib/agents/spawn-prep.ts`, lines 640–650). Thus the draft's `boot-and-crash.ac1` can pass while boot adoption still requests and starts work on the closed ticket. Add a closed/unknown gate before the boot starter, with a path to retry unknown on a later pass; keep the dispatch-time check for state changes during verification. Test that closed and unknown adoption append no `review.requested`, start no verification, and make no tracker status write.

## blocks-the-design: A cached open row bypasses the closed check

The PRD's D-1 and D-5 use notes, then dashboard rows, then the tracker, and explicitly make no tracker request for a held row (`.pan/drafts/pan-8523.md`, lines 28–31 and 39–43). `isIssueClosed` returns immediately for a known `open` row (`src/lib/cloister/issue-closed.ts`, lines 241–246). Those rows come from the dashboard's cached and polled issues (`src/dashboard/server/services/issue-data-service.ts`, lines 1121–1143). If a ticket closes after the last successful poll, a cached `open` makes `askIssueState` say open without asking the tracker. Every planned recovery can then start an agent for a closed ticket, and tracker silence cannot defer it because the tracker is never asked. Before an autonomous recovery start, confirm a cached open row against the tracker; treat a missing answer as unknown. Add a test with a cached open row and a closed or silent live tracker.

## footnote: Documentation scope exceeds the request

The tracker asks for one line in `docs/PIPELINE-GATES.md`. The PRD calls for a new paragraph plus edits in three existing sections (`.pan/drafts/pan-8523.md`, lines 67–68, 77, and 87–88). Keep the documentation change to one line that states the shared closed and unknown gate. I checked the PRD, draft xBRIEF, and cited source paths. I did not run tests or edit the repository; this was a read-only plan critique.

```json coverage
[
  { "id": "closed-undispatched-review", "result": "covered", "item": "undispatched-closed", "criterion": "undispatched-closed.ac1" },
  { "id": "open-review-still-requested", "result": "covered", "item": "undispatched-closed", "criterion": "undispatched-closed.ac3" },
  { "id": "silent-tracker-defers-review", "result": "covered", "item": "undispatched-closed", "criterion": "undispatched-closed.ac2" },
  { "id": "closed-stalled-review-not-resumed", "result": "covered", "item": "patrol-siblings", "criterion": "patrol-siblings.ac1" },
  { "id": "closed-crashed-work-not-resumed", "result": "covered", "item": "boot-and-crash", "criterion": "boot-and-crash.ac4" }
]
```

```json expected-behaviors
[
  {
    "id": "closed-undispatched-review",
    "expected": "After a restart, undispatched-review recovery requests no review for a closed ticket and logs a closed skip, including when the journal tail is verification.passed.",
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
    "expected": "After a restart, undispatched-review recovery still requests a review for an open ticket.",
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
  },
  {
    "id": "silent-tracker-defers-review",
    "expected": "When the tracker does not answer, undispatched-review recovery makes no review request in that pass.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "When the tracker does not answer, it waits for the next pass."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "undispatched-closed",
      "criterion": "undispatched-closed.ac2"
    }
  },
  {
    "id": "closed-stalled-review-not-resumed",
    "expected": "After a restart, stalled-review recovery does not restart a reviewer for a closed ticket.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Check the sibling steps that start or resume an agent by themselves after a restart (`recoverStalledReviews`, `crashed-work-resume.ts`) for the same gap, and repair it there with the same call."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "patrol-siblings",
      "criterion": "patrol-siblings.ac1"
    }
  },
  {
    "id": "closed-crashed-work-not-resumed",
    "expected": "After a restart, crashed-work recovery does not resume work on a closed ticket.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Check the sibling steps that start or resume an agent by themselves after a restart (`recoverStalledReviews`, `crashed-work-resume.ts`) for the same gap, and repair it there with the same call."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "boot-and-crash",
      "criterion": "boot-and-crash.ac4"
    }
  }
]
```
