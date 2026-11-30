plan-digest: ee5a1e1c01d89d8c3e8dec71a78711e1eb299093efded28dbbad71c2a7f91175

## blocks-the-design: Millisecond stamps still permit a third sampling round

The PRD's D4, FR-5, and WI-3 say millisecond, half-open bounds make every 15 s reader land exactly two rounds. But `take_windows` stamps `from` before `n=$(new_pids "$WINDOW_SECS")` and `to` after it (`scripts/bare-host-smoke.sh`, lines 291–302). `new_pids` runs a shell command before `sleep 30` and another afterward (lines 194–201); the proposed Node stamp adds work on both sides. The measured `[from, to)` span therefore exceeds 30,000 ms. Replaying the planned counting rule with 15,000 ms ticks gives 2 rounds in `[0, 30000)` but 3 in `[0, 30001)`. The plan's boundary test fixes `to` at 30000, so it cannot catch this case. An occasional third round can still score 32–33 if two readers align, defeating the stated CI fix.

Smallest change: decide whether the macOS *traced* interval is capped at exactly `from + WINDOW_SECS * 1000` (while recording the observed end separately if needed), or whether the budget must cover a measured interval longer than 30 s. Update FR-5, the implementation, and a regression test with `to > 30000` to match that choice. Do not claim a fixed two rounds from millisecond stamps alone.

## sharpens-framing: Use the exported idle verdict function in WI-3

WI-3 step 4 and the xBRIEF instruct the implementer to call `evaluateIdle`, but `scripts/bare-host-smoke/result.mjs`, line 88, exports `decideIdle`; the macOS test cited by the plan calls `decideIdle` (`tests/unit/scripts/bare-host-smoke-result.test.ts`, lines 101–117). A repository search found no `evaluateIdle` function. Change the test instruction to call `decideIdle` and read `result.spawns.count`.
