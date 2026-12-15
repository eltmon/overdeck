plan-digest: 4130c0de0834dbf42db4b9293bf50f2fbc1d0785d244c91c6b103d24286dc753

## blocks-the-design: Same-head reviews share the hold state

WI-3 calls `coderabbit-hold.json` per-run state, but `src/lib/cloister/review-agent.ts:480-484` makes `runId` and the review directory solely from the head digest. The same file's lines 375-390 explicitly allow a new review cycle on that head, and `src/lib/cloister/review-context.ts:616-640` overwrites `context.json` in the existing directory without clearing other files. A second cycle therefore inherits `firstHeldAt` and `shownThreadIds`: its ten-minute budget may already be spent, and its reviewer may be allowed to approve without seeing findings shown only to the previous cycle. Give each review attempt a distinct hold-state identity, or reset the hold state when a genuinely new dispatch on the same head starts while retaining it for recovery of the same attempt.

## blocks-the-design: A journal verdict cannot prove approval at this head

WI-5 falls back to the newest `review.verdict`/`review.requested`/`verification.started` entry when the forge approval read is undefined or fails, but does not compare a SHA. `src/lib/cloister/pr-facts.ts:77-84` explicitly leaves `approvedAtHead` unset without head proof; `src/cli/commands/specialists/done.ts:415-430,482-496` records the reviewed head/run on a verdict. If an approved PR receives a new push and a CodeRabbit webhook arrives before the next verification entry, the fallback labels the unapproved new head `approved` and sends reply-only, do-not-push instructions. Require matching current head proof for the fallback; when it is unavailable, use the held/rework path rather than claiming an exact-head approval.

## blocks-the-design: Held findings can disappear as falsely settled

WI-7 adds `feedback.held` to `advisoryCandidates`, but does not change `settleAdvisoryDelivery`. At `src/lib/cloister/advisory-followup-settlement.ts:119-136`, any later commit touching the thread's file, or a later re-review note naming the thread, settles a candidate. For a held candidate, the agent received no finding, so an unrelated edit after the webhook can suppress the post-merge follow-up that FR-9 promises. For `feedback.held`, count direct replies as settlement; apply commit and re-review-note evidence only after an actual delivery, or otherwise prove the agent saw that thread.

## blocks-the-design: Approved feedback still carries rework intent

WI-5 requires keeping both `defaultDeliver` calls unchanged. They pass `owesRework: true` at `src/lib/cloister/coderabbit-feedback.ts:90-98`, including for the proposed approved stage. `src/lib/agents/agent-state.ts:733-735,803-811` defines that flag as rework and permits it to clear an operator stop after a completed handoff; `src/lib/agents/messaging.ts:302-330` performs that clear. Advisory, reply-only feedback on an approved PR must not override a stopped agent's gate. Make delivery options stage-aware and send approved feedback without `owesRework`; update the source audit to preserve its intended delivery invariant.

## sharpens-framing: The GitHub-read limit counts two calls

NFR-2 says at most one GitHub read every 15 seconds. WI-3 reads head status and, on `completed`, immediately calls `fetchCodeRabbitHeadThreads`; WI-2 defines those as separate `gh api` calls. Thus the proposed implementation makes two reads in one interval, even on its first call. Clarify that the 15-second limit applies only to repeated status polls, or budget the thread read within the stated limit.
