plan-digest: 14c7a165456d3e2b8385fd2f1634c2248f1f25a231ec4ad20b5bf2dc41a939b7

## blocks-the-design: Shape filter hides real uncommitted files

PRD FR-6 (line 39) directs `pan done` to discard every untracked regular file that is empty and has no write bit. `src/lib/work/done-preflight.ts:65-72` currently treats such a Git status entry as uncommitted work. I checked an ordinary new `NOTICE` file in a scratch repo: `stat` reported `0 444` and `git status --porcelain -uall` reported `?? NOTICE`. The proposed filter would remove that line even though no sandbox created it, letting completion pass with real work still uncommitted. The shape test in `src/lib/agent-isolation/policy-input.ts:74-82` is safe only in its narrower `*.lock` cleanup context. Smallest change: remove the unrestricted shape backstop, or limit it to launch-recorded sandbox candidate paths; let an unknown path block completion until its origin is known.

## blocks-the-design: Exclusions outlive the isolated agent

PRD D-8 and H-2 (lines 54 and 59) explicitly leave the `isolation` block in place after isolation ends. The planned `/.bashrc` pattern also hides a real `.bashrc` created later: in a scratch repo with `/.bashrc` in `.git/info/exclude`, `git status --porcelain -uall` listed `src/.bashrc` but omitted the root `.bashrc`. The same applies to later `.mcp.json` or `.gitmodules`, so `git add -A` can silently omit legitimate changes indefinitely. `src/lib/git/worktree-exclude.ts:240-269` already provides `removeExcludeBlock`. Smallest change: add lifecycle cleanup that removes the block when the last isolated Claude Code agent using that workspace exits, and retain it while any such agent is live.

## blocks-the-design: New sandbox names can enter the sync commit

PRD H-1 (line 58) acknowledges that a future Claude Code version can create a placeholder outside the hardcoded 11 names. The plan's shape backstop protects only `pan done`, while `src/lib/cloister/merge-agent.ts:141-145` runs host-side `git status` and `git add -A` for `pan sync-main`. Such a new placeholder can therefore be staged and committed, despite the changelog claim at PRD line 208 that sync “never commits them.” Smallest change: make the pre-sync path refuse to commit untracked 0-byte read-only files it cannot identify as real work, then refresh the name list or derive it from the installed sandbox before retrying.
