plan-digest: 30459ecb7e1ae739e27fa66df2267d68ebd2c5aeb681807b5b31c39320d41206

## blocks-the-design: Flywheel switch still promises auto-merging

The PRD explicitly leaves `FlywheelPage.tsx`'s global switch tooltip unchanged (PRD lines 486–488). That tooltip says “Off: every ready PR merges on its own” (`src/dashboard/frontend/src/pages/FlywheelPage.tsx:40`) and is attached to the Merge train switch at lines 189–195. The same page renders the Merge Train rail at line 211, so a MYN card would say “Merges by hand” while the switch above it still promises automatic merging. `MergeTrainBatchingSection.tsx:73–77` repeats the claim in Settings. Qualify both statements with the GitLab, polyrepo, and kill-switch exceptions; add a check for the Flywheel tooltip.

## blocks-the-design: Expanded car still says the train ships it

The PRD excludes the per-issue `AutoMergeToggle` title (PRD lines 481–482), but the expanded car renders that toggle inside the very card being fixed (`src/dashboard/frontend/src/components/merge-train/train/TrainCarRow.tsx:152–160`). The board sets `effectivePolicy` from `shouldHoldForUat` without project merge capability (`src/dashboard/server/services/merge-train-board.ts:202–216, 335–339`). For an auto-policy MYN issue, `AutoMergeToggle.tsx:114–127` therefore gives the visible Auto control the tooltip “Auto-merge — the train ships this when it is green,” even while the new chip and intro say a person must merge it. Make that tooltip capability-aware for cars in manual-merge projects, or give the Auto policy control wording that accurately describes routing without promising an automatic merge. Test an expanded manual-merge car.

## sharpens-framing: Preserve the forge import's early exit

Today `perPrTrainActiveForProject` returns for the kill switch and polyrepo before it calls `defaultForgeOf()` (`src/dashboard/server/services/merge-path-owner.ts:102–110`); that function dynamically imports `derived-issue-state.js` at lines 74–77. WI-1's replacement (PRD lines 231–238) awaits `defaultForgeOf()` before calling a helper whose forge thunk is lazy. The proposed thunk test proves `forgeOf(projectPath)` is skipped, but does not prove the import is skipped. Preserve the existing early return behavior in the wrapper, or make forge resolution itself lazy, and test that a disabled or polyrepo project does not load the default forge module.

## sharpens-framing: One predicate does not govern the scheduler

D1 says the new helper means page copy and scheduler routing “can then never disagree” (PRD lines 113–117). The scheduler does not call `perPrTrainActiveForProject`; it independently checks the kill switch and GitLab forge (`src/dashboard/server/services/auto-merge-scheduler.ts:262–291`). The polyrepo case depends on candidate listing behavior, as the existing predicate comment states (`src/dashboard/server/services/merge-path-owner.ts:98–100`). Keep the helper for the board and merge-path owner, but narrow the claim and add a cross-service regression case if scheduler parity is a required invariant.
