plan-digest: 18112d7d1a128551986d11e2055b3d08536e1277248e7d220dc1ee35b107392c

## blocks-the-design: Merge can start after the final check

The plan promises that a stack is never stopped during its merge, but both services read merge state only once under the stack lock. The idle stop then journals and awaits `stopContainer` (`src/dashboard/server/services/stack-idle-stop-service.ts`, lines 176–219); memory reclaim does the same (`src/dashboard/server/services/stack-reclaim-service.ts`, lines 266–290 and 370–400). `triggerMerge` marks the issue processing and journals `merge.attempted` without taking that stack lock (`src/dashboard/server/routes/workspaces/merge-ops.ts`, lines 272–293). It can therefore start after either service's last read, while that service is journaling or stopping containers. This interleaving still produces a `stack.reclaimed` entry and stops a container during an active merge. The planned tests cover a slot appearing before the locked recheck, but not after it.

Smallest resolution: coordinate merge start and stack stop through one lock or equivalent reservation, and test the interleaving after the final recheck. That requires revising NFR-2's ban on merge-door changes. If this race is accepted, narrow the no-stop requirement and changelog claim to merges already visible at the locked recheck.

## sharpens-framing: Queued stack restore happens after rebase

The PRD's D6 and Non-goals say that the door restores a queued issue's stopped stack when its merge run starts. The door marks the merge processing and journals the attempt at `src/dashboard/server/routes/workspaces/merge-ops.ts`, lines 272–293, but its explicit polyrepo restore is at line 640, immediately before post-rebase gates; the rebase wait and its timeout are at lines 520–592. The existing `restoreReclaimedStack` call is the mechanism the plan relies on, but it can run much later than merge start.

Smallest resolution: state that a previously stopped polyrepo stack is restored before post-rebase gates, after the rebase wait. Remove the claim that queued stacks are restored when the run starts.
