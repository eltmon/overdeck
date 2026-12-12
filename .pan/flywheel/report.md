# Flywheel report — 2026-12-12

## Shipped (merged, deployed and closed)

**v0.96.2 release:** GPT-6.3 Astra support (PAN-6432). All four npm packages are at 0.96.2, the GitHub Release is published, and the clean `npx @overdeck/core@0.96.2` install check passed.

**Order book "Performance overhaul and Antigravity sign-in" (2026-12-12): all 13 items done.**
- PAN-6434: Antigravity harness Google sign-in mode.
- PAN-6436: SQLite performance (cost rollup trigger, indexes, PRAGMAs).
- PAN-6444: frontend bundle splitting (12 MB eager load cut).
- PAN-6185: Changes path git process storm.
- PAN-6443: CLI startup latency.
- PAN-6440: sync FS storms, N+1 scans, duplicate pollers.
- PAN-6437: embeddings DB stats and dashboard RSS.
- PAN-6438: Resources snapshot poller storms.
- PAN-6439: event bus and ReadModel hot paths.
- PAN-6445: frontend rendering (root re-renders, Shiki cache, XTerm).
- PAN-6442: incremental cost reconciliation and bounded tracker API reads.
- PAN-6446: frontend polling and lists.
- PAN-6441: Deacon and Cloister patrol efficiency, done as a supervised handoff (pipeline machinery). Patrols were verified healthy after the deploy.

## Substrate fixes this run

- PAN-6435: the browser engine is never gated on CPU or memory (operator decision).
- PAN-6447: per-item `lint:changed`. Local full lint took 30–45 min per run.
- PAN-6448: gate admission. A many-file Vitest run was sized as the full suite, could never be admitted, and blocked the queue.
- PAN-6449: workspace UI containers start only on demand (1.3 GB Vite per workspace).
- PAN-6465: resume offer after a reboot. An OS-shutdown SIGTERM followed by a boot more than 10 min later was classified as a deliberate clean exit.

## Open, needs the operator

- Remove the lane and trigger CPU gates too? (`src/lib/lanes/launch.ts`, `owner-launch.ts`, `src/lib/triggers/deliver.ts`)
- PAN-6464: CodeRabbit feedback lands after the review approves, so almost every PR pays a second verify+review+CI cycle (seen on 6 PRs today). Pipeline machinery, so it needs a supervised handoff.

## Operations today

- 14:01 UTC global OOM from a 15 GB-per-call ffmpeg loop in the forts25-28 video conversation, then an operator reboot. Resumed 21 conversations. The DF stream stack (29 `dfai-*` units, OBS, DF) was stopped on the operator's request, and `df_off` and `offair` are set in ~/Projects/dfai.
- Disk: 37 GB → 122 GB free. Closed out 5 merged workspaces, removed the od101 containers, and moved cold agent dirs, old scratch and the HF cache to /mnt/data/overdeck-offload.

## In flight

Nothing.
