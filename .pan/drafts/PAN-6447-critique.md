plan-digest: 6b337cef18abdea4a495a4715bd0d69d6545ac3337dcb03b4e6cd6aee39cba38

## blocks-the-design: CI does not satisfy the verification-gate acceptance criterion

The PRD states that the issue requires “the verification gate still runs the full lint” and then treats CI lint as satisfying it (`.pan/drafts/PAN-6447.md`, lines 75–76). These are separate checks: the runner selects project `quality_gates` or `DEFAULT_GATES` (`src/lib/cloister/verification-runner.ts`, lines 343–356), while the CI `lint` job waits for the four `lint-group` jobs (`.github/workflows/ci.yml`, lines 337–394). The documented maintainer configuration has `install`, `typecheck`, and `test`, with no local lint (`docs/PIPELINE-GATES.md`, lines 258–279). As written, the plan cannot meet that quoted acceptance criterion. Resolve the criterion with the operator explicitly: either revise it to require the full CI lint check, or specify a local full-lint verification gate and accept its cost. Do not silently equate the two.

## blocks-the-design: Status would name gates that never ran

WI-3 passes `Object.keys(gates)` to `verificationPassDescription` (`.pan/drafts/PAN-6447.md`, line 190). Those are configured gates selected before execution (`src/lib/cloister/verification-runner.ts`, lines 343–356), but the runner calls `runQualityGates` only for `pre_push` (`src/lib/cloister/verification-runner.ts`, lines 468–469), and that function skips gates with another phase (`src/lib/cloister/validation.ts`, lines 322–325). A configured `post_push` gate would appear in a successful status without running. Pass the names from the completed quality-gate results instead. Also derive the local-mode test wording from the actual test gate: the proposed unconditional “changed-file tests” text (`.pan/drafts/PAN-6447.md`, lines 180–186) is false for a project whose local test command runs the full suite or has no test gate.

## blocks-the-design: Timing fallback contradicts the fixed exclusion contract

D2 and FR-2 require exactly three excluded steps (`.pan/drafts/PAN-6447.md`, lines 61–64 and 80–81). WI-2 then instructs the implementer to exclude a fourth step, `lint:circular`, if the run takes at least three minutes (line 174). The prescribed guidance and documentation still name only the original three (lines 207–210 and 233–240), so following that checkpoint would violate FR-2 and leave the docs wrong. Choose one exclusion policy in the plan. If the fourth step is conditional, make FR-2, the acceptance criteria, tests, and every listed documentation change conditional too, with a stated next action if the second timing run remains over three minutes.

## sharpens-framing: Existing pipeline text would retain the false status claim

WI-7 changes the “typecheck and lint only” sentence at `docs/PIPELINE-GATES.md`, line 307 (`.pan/drafts/PAN-6447.md`, lines 239–242). The same document still says the posted status reads “typecheck+lint; tests run on CI” at lines 458–461, and summarizes CI mode as “typecheck+lint” at lines 1110–1113. Both will contradict WI-3's new status and the documented maintainer gates. Add those two passages to WI-7 and its text check.
