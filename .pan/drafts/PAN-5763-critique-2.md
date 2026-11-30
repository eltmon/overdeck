plan-digest: 7e6830f48a5b133a70e61823d24c46f1f01ea23ebafa3736c0cd5c05f13d6e76

## blocks-the-design: zero-match checks fail their own gate

WI-3 lists `grep -c 'date +%s)000\|date +%s)999' scripts/bare-host-smoke.sh` and `grep -c inclusiveTo scripts/bare-host-smoke/result.mjs` as verification commands, with `0` as the expected output (PRD line 265; draft xBRIEF `wi3-smoke-ms-window.metadata.verify_commands`). `grep -c` prints `0` **and exits 1** when the requested absence is achieved. I confirmed that behavior on both named files with an absent pattern: `0`, `grep_exit=1`. A command runner that checks exit status will mark the correctly implemented item as failed. Replace both commands with `! grep -q '<pattern>' <file>`, or use an explicit numeric assertion that exits 0 when the count is zero.

## sharpens-framing: periodic samples do not guarantee a cost of 25

The PRD says the capped 30,000 ms span makes every 15 s reader land exactly two rounds and the same cost on every run (lines 61 and 68), then makes `idle.value=25` and exact per-program counts part of AC-8 (line 268). The system-health sampler schedules its **next** poll only after the current `collect()` and transition finish (`src/lib/system-health/sampler.ts`, lines 189-228), with a 15 s delay from that completion (`src/lib/system-health/config.ts`, line 7). Its actual sampling period can exceed 15 s, so a 30 s window can contain a different number of that reader's rounds. Keep the 30 s cap, but describe 25 and the program counts as the historical baseline, not required exact CI output. Make AC-8 require a passing job and trace review for any unexpected count, especially any remaining empty-queue starvation samples.

## sharpens-framing: result bounds conceal the counted cutoff

WI-3 explicitly caps macOS counting at `min(to, from + windowSecs * 1000)` but keeps the larger measured `to` in `idleWindows` (PRD lines 218-230). `decideIdle` attaches `spawns.count` to each returned window (`scripts/bare-host-smoke/result.mjs`, lines 99-100, 134). In the planned regression case, the result would show `from=0`, `to=30050`, and `spawns.count=2` even though a trace at 30000 lies inside those displayed bounds. Add the effective traced cutoff to each macOS result window (for example, `tracedTo: 30000`) and assert it in the WI-3 test, so CI artifacts show which records were counted.
