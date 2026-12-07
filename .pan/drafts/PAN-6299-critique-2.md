plan-digest: 84386021bb84709dcfefe0dce325e9f001fa715595c90c99581492907a3cfbdf

## blocks-the-design: Diff errors silently bypass the gates

The PRD says only an unresolvable `origin/<target>` may skip a repo (`.pan/drafts/PAN-6299.md:64,82`), but WI-1 maps **any** `execFile('git diff', …)` error to `null` and then skips (`:131,135`). A failed Git process or unreadable checkout would therefore let `pan done` push without running a matching contract check. Keep a distinct result for a missing base; return a refusal with the Git error for every other diff failure, and test both paths.

## blocks-the-design: Slash lint script is absent from its trigger paths

The proposed `slash-command-manifest` row runs `bash scripts/lint-slash-commands.sh --from-source`, but its paths omit that script (`.pan/drafts/PAN-6299.md:203-213`). The script itself controls the generated-manifest comparison and exit status (`scripts/lint-slash-commands.sh:17-24`). A branch changing only that script would skip the contract gate even though it can break the check. Add `scripts/lint-slash-commands.sh` to the row and assert that path matches in the table test.

## sharpens-framing: Self jobs do not stream admission progress

The PRD says `[quality-gate]` stdout tells the agent when `pan done` waits for admission (`.pan/drafts/PAN-6299.md:65`), and WI-5 asks the docs to repeat it. The self-job runner only assigns stdout to job state after the child exits (`src/dashboard/server/services/self-jobs.ts:149-160,246-263`), so an MCP or forwarded `done` job can wait without showing those lines. Describe the output as available when the job finishes, or add a live progress channel if seeing admission state during the wait is required.
