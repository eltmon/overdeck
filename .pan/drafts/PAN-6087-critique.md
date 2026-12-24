plan-digest: 5261fa74e092d4a7e53c07944b162bf818908bfb5ffc74ce6b1e023c97632eef

## blocks-the-design: Recovery can launch with the wrong pane role

WI-3 moves `setForkRequest` before the awaited pane-role write in [conversation-forks.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6087/src/lib/overdeck/conversation-forks.ts), lines 943–970. If the dashboard exits during that write, [recoverStuckForks](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6087/src/lib/overdeck/conversation-forks.ts), lines 589–639, now sees a valid request and resumes the pipeline. The request does not store `paneRole` (lines 107–125), while [spawnConversationSession](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6087/src/lib/overdeck/conversation-runtime.ts), lines 620–623, reads the role file and defaults to `conversation` if it is absent ([conversation-pane-role.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6087/src/lib/overdeck/conversation-pane-role.ts), lines 16–25). A requested `review` or other specialist role can therefore restart as a normal conversation. Persist `paneRole` in the fork request and write it during recovery before starting the pipeline; add a recovery test with the role file absent.

## blocks-the-design: Directory aliases bypass the duplicate check

WI-3 compares `resolve(row.cwd) === resolve(cwd)`. `resolve` is lexical, so two paths to the same directory through a symlink remain different. The route accepts such paths: [cwdRefusal](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6087/src/lib/overdeck/cwd-containment.ts), lines 25–42, validates the directory with `realpath` but does not replace the request path. Thus an identical handoff using the real path and then a symlink can still create two sessions in one worktree, contrary to FR-4. Compare canonical real paths at the check and add a symlink-alias retry case.

## sharpens-framing: Referer rule overstates the intended check

FR-2 and WI-5 say a present untrusted `Referer` is refused even with the internal token. [validateOriginHeaders](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6087/src/dashboard/server/routes/origin-validation.ts), lines 160–175, accepts a trusted `Origin` without examining `Referer`; WI-1 explicitly says to change nothing else, and its test covers an untrusted `Referer` only when `Origin` is absent. Scope FR-2 and the documentation to an untrusted `Referer` **when Origin is absent**, matching the planned behavior.
