plan-digest: e4ca50c7b773bf4bba10ceb2aabc684906ef303c644f7d610866cdcd4192a390

## blocks-the-design: teardown regression test depends on a real sleep

Evidence: [PAN-5953.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-5953/.pan/drafts/PAN-5953.md), lines 516–532, makes the new teardown test wait 50 ms on the real clock, then 20 ms on the fake clock. `stopAndDrainVaultService()` advances the fake clock by 10 s before checking the queue (lines 477–483). If a loaded runner lets the real 50 ms timer fire while `vi.advanceTimersByTimeAsync(10_000)` yields, the operation's fake 20 ms timer can also fire during that advance. The test can then pass even with the drain removed, defeating AC-3's regression proof. This is also inconsistent with [TESTING.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-5953/docs/TESTING.md), lines 190–200, which puts tests whose result depends on real wall-clock delay in `*.slow.test.ts`, and with the PRD's own “never real sleeps” rule at line 741.

Smallest change: make the queued operation wait on a fake timer due *after* the 10 s shutdown budget (for example 10,001 ms), then its fake 20 ms timer. The helper's 10 s advance leaves `finished` false; only the drain's later fake-clock advances can finish the operation. Keep the mutation check that removes the drain.
