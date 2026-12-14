plan-digest: 108a4c9b71247148f6569feef0ac50413204f13cbc0a067cd9037f7c4b1ed4af

## blocks-the-design: First-parent is not proof of a main push

PRD D3 and WI-2 exempt any candidate returned by `git rev-list --first-parent <merge>..origin/main` from the main-push check. That graph position does not show the commit was ever pushed to `main`. I reproduced a pull-merge graph with `M -> L` on a local-only branch and `M -> G` on `main`, then a tip `T` whose parents are `L, G`. `git rev-list --first-parent M..T` returned `[T, L]`; `git rev-list --ancestry-path M..T` returned `[T, L, G]`. Thus `L` contains the merge and passes the proposed first-parent shortcut despite never being a main push. The planned `confirmMainPushProvenance` returns `true` before calling GitHub for `L`; `src/lib/lifecycle/dod-gate.ts:703-726` then accepts its green SHA-scoped checks. The existing repository also shows a pull-merge tip with a local first-parent branch (`git show --format='%H %P' bab7f78fbb7 462dd906320`), though that particular local commit predates the merge and would be excluded by `--ancestry-path`.

Smallest change: remove first-parent membership as sufficient provenance. Require proof that each accepted candidate's green checks ran on a push to `main`, and add a fixture where a local-only first-parent descendant has green branch checks but no main push.

## blocks-the-design: A push run's existence does not verify its checks

WI-2's `countMainPushRuns` returns `actions/runs` `total_count` for the SHA, branch, and event, without inspecting run status, conclusion, or check suite. `fetchCommitCheckRuns` in `src/lib/overdeck/pull-requests.ts:105-130` separately reads check runs by SHA and discards their suite identity; `hasRequiredChecksGreen` in `src/lib/lifecycle/dod-later-green.ts:49-52` accepts a required name if *any* check with that name succeeded. A main push run can therefore be pending, failed, cancelled, or an unrelated workflow while successful PR/branch checks on the same SHA make the candidate appear green. The planned WI-4 negative test covers zero main push runs only, so it misses this case. An existing mechanism in `src/lib/overdeck/project-ci-fill.ts:68-95` reads workflow `check_suite_id` and groups results by that ID.

Smallest change: associate the checks used for row 6 with the main push run or its check suite, and require that run's required checks to be green. Add a test with a present failed or pending main push run and green PR checks for the same SHA; row 6 must miss.
