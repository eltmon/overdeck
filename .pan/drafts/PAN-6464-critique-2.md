plan-digest: d7aabc358dfd8c4d5d09c42deaab60be712a008fe4bb25cfc8b4a27602b0d762

## blocks-the-design: Approval proof ignores the review head

The proposed `approvalAtHead` returns `facts.approvedAtHead === true` or `forgeApprovalAtHead(facts)` without comparing `facts.headSha` to the webhook head (`.pan/drafts/PAN-6464.md`, lines 228–233). Both existing proofs refer to the PR's **current** head: `PrFacts.headSha` comes from `pr.headRefOid` (`src/lib/cloister/pr-facts.ts`, lines 431–448), and `forgeApprovalAtHead` checks reviews against that same head (lines 809–836). A delayed webhook for head A can therefore take the `approved` path because head B is approved. The held entry also omits `headSha` (PRD lines 236–243), and the release calls `approvalAtHead(..., undefined)` (line 292), so release cannot check which head the held threads belong to. Store the reviewed SHA with the held entry, and require the forge PR identity and head SHA to match that entry before calling its approval proven; specify the moved-head release path separately.

## blocks-the-design: A failed journal write silently loses held findings

WI-5 returns `held` after `appendPipelineEntry` and sends no message (`.pan/drafts/PAN-6464.md`, lines 236–245). But `appendPipelineEntry` explicitly returns a stamped entry even when its file write fails (`src/lib/cloister/pipeline-journal.ts`, lines 71–107). With an unwritable journal, neither the deacon release nor the follow-up filer can find the review, so FR-9's “nothing is lost” guarantee fails. Require positive persistence confirmation before returning `held`; on failure, surface the findings through a durable or visible fallback with instructions that prevent a push during the run.

## blocks-the-design: Journal age does not prove a review ended

WI-1 makes `pipelineRunInFlight` false 45 minutes after its last step even if that step is `verification.passed` (`.pan/drafts/PAN-6464.md`, lines 102–118). Quick reviews write no `review.dispatched` entry (`src/lib/cloister/deacon-lite.ts`, lines 292–303), while the review's 45-minute deadline starts later, at dispatch (`src/lib/cloister/review-agent.ts`, lines 480–505 and 549–550). WI-6 then sends held findings as `rework` after the cutoff; it also sends `rework` after 45 minutes when the approval read remains `undefined` (`.pan/drafts/PAN-6464.md`, lines 287–292). Thus a queued or still-running review, or an already approved head during a forge outage, can receive push instructions and lose the run or approval. Before rework release, verify that the run ended and that the head is not approved; an age limit alone must leave the findings held or take a no-push fallback.

## sharpens-framing: Follow-up text contradicts unseen settlement

WI-7 says a later commit or re-review note cannot settle a held finding (`.pan/drafts/PAN-6464.md`, lines 300–310), yet it scopes no change to `advisory-followup.ts`. That file's body says every filed finding had “no later commit to the file, and no re-review request naming the thread” (`src/lib/cloister/advisory-followup.ts`, lines 118–135), which can be false under the new rule. Include that file in WI-7 and make the body describe the settlement rule used for an unseen finding.
