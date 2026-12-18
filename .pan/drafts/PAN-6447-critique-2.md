plan-digest: c9ca115cfd1e14b1520fc53eda36c0acb83f836698546bdac252774f4c6831ef

## blocks-the-design: Verification-gate criterion remains unresolved

The PRD quotes the issue's requirement that “the verification gate still runs the full lint,” then replaces it with a CI lint requirement in D14 ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/.pan/drafts/PAN-6447.md), line 76). These are separate checks: [verification-runner.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/src/lib/cloister/verification-runner.ts), lines 343–356, chooses configured local gates, while [ci.yml](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/.github/workflows/ci.yml), lines 337–394, runs lint after the PR is pushed. The PRD says the local Overdeck configuration omits lint; the plan deliberately leaves that so. Its rationale may be sound, but an autoDecision cannot approve a changed acceptance criterion. Smallest resolution: obtain the operator's explicit acceptance of the CI-based criterion, or revise the plan to meet the literal local-gate criterion.

## blocks-the-design: Pipeline documentation still fails AC-7

WI-7 names only the occurrences at lines 461 and 1112–1113 for replacement ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/.pan/drafts/PAN-6447.md), lines 241–253). [PIPELINE-GATES.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/docs/PIPELINE-GATES.md), line 450, also says a run can pass on `typecheck+lint` alone. I reran `rg -n 'typecheck\+lint' docs/PIPELINE-GATES.md`; it returned lines 450, 461 and 1113. Following WI-7 literally leaves line 450, so its required zero-match check fails and an inaccurate local-gate claim remains. Add line 450 to WI-7's explicit replacements.

## sharpens-framing: Speed checkpoint can skip ESLint

NFR-1 measures a branch with 5–10 changed `src/` files ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/.pan/drafts/PAN-6447.md), line 88), but WI-2 measures immediately after WI-1 ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/.pan/drafts/PAN-6447.md), line 174). Those items change only `scripts/`, tests and `package.json`; the first planned `src/` edit is the independent WI-3. D6 skips ESLint when no `src/` file changed. The checkpoint therefore need not exercise the measured workload. Time a branch or fixture with 5–10 changed `src/` files, and record that result for AC-5.

## sharpens-framing: Generic guidance promises gates that may not run

WI-5 would tell every work agent that the verification gate and CI run full lint and type-check again ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/.pan/drafts/PAN-6447.md), line 216). The same plan says Overdeck's local gate omits lint (line 76), and [verification-runner.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/src/lib/cloister/verification-runner.ts), lines 343–356, shows gates vary by project. Remove the universal “because” claim; say the configured verification gates and CI checks run after `pan done` where present.

## footnote: xargs makes several grep calls

FR-4 promises one prefilter `grep` per pass ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6447/.pan/drafts/PAN-6447.md), line 83), but WI-1 uses `find … -print0 | xargs -0 -r grep …` (lines 109–120). The current code-file argument list is 445,904 bytes (`find src … -print0 | wc -c`); `xargs --show-limits` reports a 131,072-byte command buffer, so it must launch multiple grep processes. Say “one batched prefilter over the file list” or use a genuinely single-process design if that is required.
