# The start preview, `pan start --dry-run` (PAN-8202)

The user guide is [Preview a start](../../cli/agent-commands.mdx).

## The fault

`--dry-run` was checked after the workspace was created and main was merged into it, so a preview left a worktree and a
branch. `--machine` ignored the flag and started the agent. `--remote` pushed the branch before it read the flag.

`issueCommand` now has one exit for a dry run. It stands before the first step that writes: planning, `--fresh`, the
workspace, main, holds and the session. Put a new step that writes after that exit, never before it.

## Owners

| What | Where |
| --- | --- |
| The projection (`projectStart`) and its output (`previewStart`) | `src/cli/commands/start-preview.ts` |
| The exit for a dry run, and which holds `--force` would clear | `issueCommand` in `src/cli/commands/start.ts` |
| Why `--fresh` refuses (`freshSessionRefusal`), shared with the real start | `src/cli/commands/start-fresh-session.ts` |
| The Fly route | `src/cli/commands/start-remote.ts` |
| The linked-machine route, and the push that `--push-first` would make | `src/cli/commands/start-machine.ts`, `delegation-push-check.ts` |
| The order-book check without a fetch or a receipt (`readOnly`, `noFetch`) | `src/lib/orders/release-prereqs.ts` |

**State.** The preview owns none. It reads git refs, `projects.yaml`, the agent's `state.json` and the files of an
existing workspace. Git runs with `GIT_OPTIONAL_LOCKS=0`, so it does not refresh an index. The caches that every `pan`
command keeps in the Overdeck home (`cache.db`, `host-git`) are not part of this promise.

**The branch choice is written twice.** `projectNewWorktree` repeats the rule of `createWorktree`
(`src/lib/workspace-manager/worktree-ops.ts`), and `plannedRepos` repeats which worktrees the create makes. Change them
together.

## Limits

- It does not fetch, so the base is the last one this checkout saw.
- It does not merge main and does not check plan freshness: that answer depends on the merge.
- A release tag that is on origin but not in the producer's checkout reads as "cannot read": the start fetches it.

## Authorization

- **Requester:** whoever runs `pan start`, with or without `--dry-run`. The checks before the exit are the same for both:
  the issue's home, adopted branches, `--host`, pause and troubled holds, live sessions and the order book.
- **Approver:** the operator, who releases the issue or its order book, clears a hold and confirms `--host`. A preview
  gives no approval and records none. Its exit code 0 is not permission to start.
- A refusal exits 1, as the start does. The output holds no credentials.

## Test evidence

Both files use a throwaway git project with `push_policy: never` (`preview-project.ts`) and compare a hash of every
file, the refs, the worktree list and the agent state before and after. No live Fly or linked machine was used: those
routes run against injected dependencies, so they are unverified on a live provider.

| Plan item | Test in `src/cli/commands/__tests__/` | What it proves |
| --- | --- | --- |
| `predict` | `preview-predict.test.ts` | Path, branch, base and agent of a planned and an unplanned issue. No `workspaces` directory appears, a second preview changes nothing, and a worktree made afterwards starts from the current main. |
| `variants` | `preview-variants.test.ts` | `--fresh`, `--force`, `--plan`, `--remote` and `--machine` stop, clear, push, draft and provision nothing. A real start prepares once and spawns once. |

`tests/unit/lib/orders/release-prereqs.test.ts` and `book-start-door.test.ts` prove that the order-book check fetches no
tag and pins no receipt.
