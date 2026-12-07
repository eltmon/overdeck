plan-digest: 022a22ae4790b8bdd8d6d40cc8c26a4d8d277f8369b460623a8c64303d4fd4e6

## sharpens-framing: Scope excludes the plan artifact

The PRD says “No file other than `tests/unit/flywheel/no-loss.test.ts` changes” (line 37) and “Change nothing else in the file or the repo” (line 82). Yet `git status --short --untracked-files=all` shows `?? .pan/drafts/PAN-6270.md`, and `git ls-files .pan/drafts` confirms draft PRDs are tracked in this repository. An implementer following those instructions literally could leave this PRD uncommitted. State that the one-file limit applies to implementation files, while the PRD itself is committed as the plan artifact.

## sharpens-framing: Diff check omits working-tree changes

The PRD's verification command at line 87 and the xBRIEF's `hook-timeout.ac4` use `git diff --name-only origin/main...HEAD -- src tests vitest.config.ts`. That compares commits only. In this checkout, the command prints nothing while `git status --short --untracked-files=all` reports the untracked PRD, demonstrating that it cannot establish the claimed “no other file changes” boundary. Keep the committed-branch check, and add `git status --short --untracked-files=all` or equivalent working-tree and staged checks before declaring AC-4 satisfied.
