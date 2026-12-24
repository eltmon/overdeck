plan-digest: 22b316d5815cbf03d402b385ebbc4353fbf29d4ce0a25a346788c1ba4cc38edd

## blocks-the-design: A glob bypasses the six-file limit

The PRD's WI-5 counts distinct `metadata.files_scope` entries as files (`.pan/drafts/PAN-7326.md`, lines 118-120), and WI-9 waives the PRD at six. The existing quality lint accepts `src/lib/*`: `src/lib/xbrief/quality-lint.ts`, lines 137-145, returns no broad-scope error for any `*` entry containing `/`. That one entry can cover more than six files, so a large plan can take the no-PRD path while satisfying the proposed limit and lint. For inline no-PRD eligibility, require concrete file paths (the smallest fix), or expand globs against the workspace and count their matched files. Test a one-entry glob matching seven files.

## blocks-the-design: The staged-file check misses nested plan repositories

WI-10 runs `stagedOutsidePan(workspacePath)` before finalize (`.pan/drafts/PAN-7326.md`, lines 211-225). In a polyrepo, `getProjectPanPaths(workspacePath)` can put the spec in a nested `pan_records.repo` (`src/lib/pan-dir/paths.ts`, lines 7-10 and 46-59). The existing commit path then runs `git add .pan/` and a whole-index `git commit` in that nested repository (`src/lib/overdeck/planning-workspace-git.ts`, lines 149-157). A source file staged there is invisible to `git diff --cached` at the wrapper workspace, so this plan can commit unrelated code during HTTP finalize. FR-6 excludes spanning issues, not every polyrepo issue. Check the staged index in every repository that the inline finalize may commit, using the repository roots from `resolvePlanningWorkspaceGit`, and add a direct server test with a staged source file in the nested plan repository.

## sharpens-framing: Suppress the auto-start lease for inline requests

WI-10 says inline completion has no auto start, even with old consent (`.pan/drafts/PAN-7326.md`, line 215), but `completePlanningForIssue` resolves consent and calls `beginCompletePlanningLease(id, autoSpawn)` before it knows `workspacePath` (`src/lib/overdeck/planning-promotion.ts`, lines 488-514). The lease retains auto-start intent (`src/lib/overdeck/planning-promotion.ts`, lines 132-149), and the later `effectiveAutoSpawn` ORs that intent back in (line 782). Specify that inline completion overrides `effectiveAutoSpawn` at the lease expression as well as the local auto-start value, and test with a pre-existing consent record. Otherwise a work-agent inline finalize can request a second work-agent start.
