# `pan done`

Signal that work on an issue is complete and hand it off to the review pipeline.

## Usage

```bash
pan done <issue-id> [options]
```

## Preflight checks

Before `pan done` submits an issue to review, it runs three cheap checks against the
agent workspace: open plan items, uncommitted changes and the test requirement. A
check that fails prints what is wrong and aborts the command. Use `--force` to bypass
**all** checks (not recommended for routine use). Use `--test-waived` to bypass only
the test requirement.

### 1. Open plan items

`pan done` resolves the current xBRIEF through the plan read door and checks that every
item and acceptance criterion is completed or cancelled. A missing or unreadable plan,
or an open item, blocks completion.

### 2. Uncommitted changes

The workspace must have a clean git status. Uncommitted source changes are not
allowed because the review pipeline needs a committed HEAD to review. Planning
artifacts under `.pan/` do not count; `pan done` commits them itself.

### 3. Test-requirement gate

If the issue body asks for tests but the branch adds no new lines under the
test-file globs, the gate fails. The body is scanned for these keywords
(case-insensitive, word boundaries where noted):

- `\btest\b`
- `regression test`
- `unit test`
- `Test:`
- `## Test plan`
- `vitest`
- `playwright`

Test-file globs checked in the branch's diff against its target:

- `*.test.ts`
- `*.spec.ts`
- `*.test.tsx`
- `*.spec.tsx`

If the issue mentions tests and the diff adds zero lines in those globs, the
gate blocks `pan done` and prints the matched keywords.

### Bypassing the test gate

Use `--test-waived` with a reason when an existing test already covers the
requirement:

```bash
pan done PAN-1501 --test-waived "Covered by src/lib/work/__tests__/test-requirement-gate.test.ts at 9f3187eca"
```

The reason is persisted to `.pan/continue.json` as a `D-test-waived` decision
and appended to the tracker comment for human reviewers. `--test-waived` only
skips this check; `--force` skips all checks.

## The order

1. A try merge with each repository's target branch. A conflict stops here.
2. The cheap checks above.
3. A merge (not a rebase) of the target into the feature branch.
4. The contract checks on that tree.
5. A push of exactly the commit that was checked, then the pull request.

[Contract gates in `pan done`](./PIPELINE-GATES.md#contract-gates-in-pan-done-pan-6299)
describes each step, what `--force` skips and what runs for an operator-push issue.

After the push, the tracker is moved to the `in_review` state (GitHub labels or Linear),
and review and test specialists are triggered automatically if the dashboard is running.

## See also

- [`pan review`](./pan-review.md) — manage the review lifecycle
- [Dashboard MERGE button](./MISSION-CONTROL.md) — merge after review passes
