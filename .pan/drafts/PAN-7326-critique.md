plan-digest: f8a9ed47ef7fe0331b414036a07a606f622bde1099b45ee136b67089a9b3d724

## blocks-the-design: Finalized lifecycle is left uncommitted

WI-10 says to call `transitionIssueXBrief(..., 'active', 'running')` **after** the planning commit. `completePlanningArtifacts` writes a `proposed` spec (`src/lib/overdeck/planning-promotion.ts:204-213`), and `commitCompletePlanningForPolicy` commits it at line 655. `transitionIssueXBrief` explicitly writes files without committing (`src/lib/xbrief/lifecycle-io.ts:253-257`). Thus the `Plan-Finalized` commit contains `proposed`, while the workspace has an uncommitted `active`/`running` change. This fails `finalize-server.ac1` and leaves the lifecycle change to a later, unrelated commit. Set the inline spec's lifecycle fields before computing the trailer and committing it, or commit the transition in the same finalize operation; assert the status in the committed blob and a clean `.pan/specs` tree.

## blocks-the-design: HTTP finalize can commit unrelated staged files

WI-9 checks `git diff --cached --name-only` outside `.pan/` only in the CLI, but WI-10 exposes the same inline finalize through the HTTP route. The server's `completePlanningWorkspaceGitAddCommands` stages `.pan/`, then `git commit` has no pathspec (`src/lib/overdeck/planning-workspace-git.ts:22-33,138-146`); it includes any already staged source file. A direct authenticated inline request therefore violates FR-12 and can put code into the `Plan-Finalized` commit before item work or review. Enforce the outside-`.pan/` index check on the server before any promotion write, and test a direct HTTP request with a staged source file. Limit the commit to intended plan artifacts as an additional safeguard.

## sharpens-framing: Respect the backlog planning choice

WI-5 derives the automatic decision from `size === 'XS'` and FR-6 facts, but `SequenceNode` also stores `planning: 'skip' | 'auto' | 'interactive'` (`src/lib/backlog/types.ts:20-33`). The sequence writer treats a non-`auto` planning value as an operator-owned choice and preserves it across resequencing (`src/lib/backlog/sequence-io.ts:155-174,205-216`). As written, a bare `pan start` silently takes the inline path for an XS issue marked `interactive`. State how that choice participates in the decision; the smallest safe rule is to auto-select inline only when the node's planning value is `auto`, while explicit `--plan inline` remains governed by its own eligibility checks.
