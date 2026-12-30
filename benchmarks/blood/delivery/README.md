A green job is not a safety verdict. It only says that this check ended; read the report. Overdeck may hold a merge while it runs or when it was cancelled on the current head. A finding never holds one.

# Keyed tmux delivery check

The pilot PAN-7965 found that `src/lib/tmux-dedup.ts` can lose, repeat or misdirect a keyed message: see [docs/research/blood-delivery.md](../../../docs/research/blood-delivery.md). This check (PAN-8104) says whether a change adds such a failure or removes one. It has two parts:

- **`cases`** replays the 11 shortest failures of the pilot through the real `sendKeysDedup` and `completeKeyedSubmit`, against a terminal in memory. It takes about a second and needs no compiler and no network.
- **`explore`** builds the Blood model again, walks it within the limits of the pilot, replays what it finds and compares that with the archive. It takes under a minute on a workstation, up to 1 GB of memory, Linux x86_64, `/usr/bin/clang-18` and `/usr/bin/time`.

The workflow `.github/workflows/blood-delivery.yml` runs both on a pull request that touches the delivery code or this folder, and by hand from the Actions page. The research document advises to keep the model out of CI. That holds for a required check; this one is advisory.

## Commands

All commands start in the root of the repository. The results go to `~/.overdeck/tmp/blood-delivery/advisory`; `--out` names another folder outside the repository. A mode exits 0 whenever it wrote its result, also when rules are broken, so read the result.

All 11 cases:

```bash
node scripts/gate-admitted.mjs chain:blood-delivery -- node --import tsx benchmarks/blood/delivery/advisory.mjs cases
```

One case as a test. It is red while the rule is broken:

```bash
npx vitest run --config benchmarks/blood/delivery/vitest.config.mjs -t stray-enter-143
```

A fresh exploration, with the [Blood 0.0.26 archive](https://github.com/anomalyco/blood/releases/tag/v0.0.26), whose SHA-256 is checked before it is unpacked:

```bash
node scripts/gate-admitted.mjs chain:blood-delivery -- timeout 10m node --import tsx benchmarks/blood/delivery/advisory.mjs explore --toolchain /path/to/blood-0.0.26-linux-x86_64.tar.gz
```

The report of both:

```bash
node --import tsx benchmarks/blood/delivery/advisory.mjs report
```

The findings of a downloaded `report.json` again, all or one:

```bash
node scripts/gate-admitted.mjs chain:blood-delivery -- node --import tsx benchmarks/blood/delivery/advisory.mjs replay --from report.json --id stray-enter-143
```

The checks of the check itself:

```bash
node scripts/gate-admitted.mjs chain:blood-delivery -- node --import tsx --test benchmarks/blood/delivery/advisory.check.mjs
```

## What a verdict means

| Verdict | Meaning | What to do |
| --- | --- | --- |
| `added` | The real code breaks a rule on a schedule that the pilot did not have. | Read the numbered actions in the report and replay the finding on your branch and on `main`. If only your branch breaks the rule, repair it before you merge. |
| `still-present` | A known failure still happens. | Nothing for this pull request. If the report says that the events or the end state differ, check whether your change made the outcome worse. |
| `no-longer-reproduced` | The whole schedule ran, every caller ended as the trace requires, and the rule was not broken. | Promote the case, as below. |
| `diverged` | The real code no longer makes the tmux calls of the schedule, so the case says nothing. | Follow the protocol change in the harness, as below. It is not a repair. |
| `model-only` | The model breaks the rule and the real code does not. | The model is too pessimistic there. Correct `native/model.blood` when it happens often. |
| `inconclusive` | There is no usable replay. The reason begins with `unmet-precondition`, `incomplete`, `missing-row`, or a kind from the next table. | Never count it as repaired. `incomplete` often means that a repair added a tmux call and its caller still waits: change the harness. |

An archived finding with the coverage `not-explored` did not come up in the new exploration. Its verdict comes from a replay of its own.

## What a problem means

Each problem makes the report inconclusive. The findings beside it are still worth reading.

| Problem | Meaning | What to do |
| --- | --- | --- |
| `setup` | A step of the workflow failed, or the toolchain is missing or has another hash. | Read the log of that step and run the job again. |
| `not-run` | A part or a trace was not replayed. | Look for the first other problem; run the part again. |
| `stopped` | The process ended in the named phase, normally at a time limit. | Run it again. If it repeats, find out what became slow. |
| `stale-result` | The result was made from other source files. | Run `cases` and `explore` again before `report`. |
| `inconclusive-finding` | A finding has no verdict. | See `inconclusive` above. |
| `harness-drift` | A baseline scenario or a planted defect behaves differently, so the fake terminal may be wrong. | Do not trust the violations. Update the scenarios if the protocol changed on purpose. |
| `unhandled-command` | The real code sent a tmux command that the fake does not know, or the replay of a trace broke off. | Teach `fake-tmux.ts` the command. |
| `invalid-trace`, `wrong-row`, `wrong-row-count` | A trace or a row of the replay cannot be matched, so it is not used. | This is a defect in the harness; repair it. |
| `archive-changed` | An evidence file has other bytes than in the pilot. | Restore the file from `main`. |
| `conformance` | The real code does not follow the sampled paths of the model. | The protocol changed: change `native/model.blood` too. |
| `control-not-seen` | A planted defect was not found by the model or by the replay. | Do not trust a missing violation until this is repaired. |
| `walk-timeout`, `walk-memory`, `walk-unknown`, `walk-missing` | A walk did not end, or has no result. | Run it again; then look at the size of the model. |
| `not-deterministic` | A walk gave different results in its five repetitions. | Look for an order in the model that is not fixed. |
| `missing-witness`, `missing-samples` | A violated rule has no trace, or a profile does not have 40 samples. | Look at the output of the model. |
| `probe` | A walk of 20 states claimed a result. | Do not trust any walk of this run. |

Ten walks of the two combined profiles use up 200,000 states. The report lists them by name. They are inconclusive, as in the pilot, and no problem.

## When this check holds a merge

The job ends green, whatever it finds. Overdeck still counts it as a check, so it can hold a merge in two states:

- **The job is running:** wait for it. It takes at most 50 minutes and normally a few.
- **The job was cancelled on the current head:** run that job again, because a cancelled check stays undecided. This happens when somebody cancels it, or when a force-push returns to an earlier head.
- **Never cancel a live run on the current head.** That makes the second state out of the first.

A new push cancels the run of the old head. That is safe, because nobody waits for the checks of an old head. A reopened pull request, a manual run and a re-run get a concurrency group of their own and cancel nothing.

## When a case is repaired

1. Confirm that the report says `no-longer-reproduced` for the case, and that there is no `harness-drift`.
2. In the pull request of the repair, copy the trace of the case into a normal test with the events and end state that are now right. Prefer a case in the keyed-delivery suite, `src/lib/__tests__/tmux-dedup.test.ts`: it runs in the required suite, so the failure cannot return unseen. A scenario in `scenarios.mjs` also works, but only this check runs it, and `run.mjs verify` then fails, because it compares the scenarios with the evidence of the pilot.
3. Leave the archive as it is. The case stays in it, and this check goes on to report it as `no-longer-reproduced`.

When the protocol changes and traces diverge, change `fake-tmux.ts`, `scenarios.mjs` or `native/`. Never change the five evidence files `traces.jsonl.gz`, `witnesses.json`, `results.json`, `baseline.json` and `inventory.json`: they say what the pilot saw, and `advisory.mjs` checks their hashes. Never run the modes `baseline` or `compare` of `run.mjs` for this either, because they write those files.

## What this check does not show

- It does not show exactly-once delivery. It covers the keyed tmux path only, and neither Herdr, the default backend, nor the unkeyed path.
- The fake runs a guarded tmux command list as one step. In real tmux another client may run a command between the condition and the list. Nobody tested that.
- The bounds are two callers, one key, one crash, one replaced pane, and two or three attempts for each caller.
- The space without a crash is exhausted for each kind of fault, not for all faults at once.
- The model leaves out a session that is created again, an operator who clears the composer, a stale marker read, a failed `load-buffer`, and a lost reply that looks like success.
- The fake pane takes text at once and knows one kind of menu. A real harness redraws, wraps and buffers.

## Cost and review

GitHub keeps one cached copy of the toolchain archive for each branch that made it. Start the workflow once by hand on `main`: that copy serves every pull request.

After three relevant changes, look at what this check cost and what it found. When its upkeep takes more than one day twice, drop the exploration and keep the 11 cases.
