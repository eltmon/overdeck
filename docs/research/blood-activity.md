# Blood pilot 1: the delivery analytics transcript reader

Issue: [PAN-7963](https://github.com/eltmon/overdeck/issues/7963). Measured on 2026-12-29. Offline experiment with
synthetic transcripts; nothing in the product changed, so no product manual changed either.

**Verdict: go.** Blood 0.0.26 gave the same answers as the current reader in every check and passed every threshold
that was fixed before the run. For a 32 MiB job, the 95th percentile (p95) fell from 180 ms to 27.7 ms, and four queued
jobs finished in 93 ms instead of 631 ms (median). "Go" means only that a production validation is worth a separate review. It is
no approval to ship.

A plain TypeScript rewrite of the reader already gives about half of that saving and needs no new toolchain. It is the
cheaper next step. Blood would then save about 61 ms more per 32 MiB job, in a background task that runs after a merge.
Nobody has shown yet that those milliseconds matter there.

<!-- table:primary -->
| 32 MiB job | Current reader | TypeScript control | Blood |
| --- | ---: | ---: | ---: |
| One job, p50 ms | 160 | 84.8 | 23.7 |
| One job, p95 ms | 180 | 92.9 | 27.7 |
| Throughput, MiB/s | 200 | 378 | 1349 |
| Four jobs, p50 ms | 631 | 341 | 93.4 |
| Four jobs, p95 ms | 731 | 414 | 101 |
| First job of a new process, median ms | 446 | 347 | 289 |
| CPU per job, p50 ms | 174 | 86.1 | 23.9 |
| Peak memory of all processes, p95 MiB | 197 | 169 | 135 |
| Failed samples | 0 | 0 | 0 |
<!-- /table -->

## What was compared

Delivery analytics reads the transcripts of a merged issue and turns them into model, tool and quality-gate intervals.
Each read is one job, `readTranscriptActivity`, in a worker thread of the dashboard server. The pilot ran that job alone,
in a Node process with one worker thread per reader:

- **Current reader:** the shipped `src/lib/cloister/transcript-activity.ts`, unchanged.
- **TypeScript control:** reads 256 KiB buffers, looks for the record markers in the raw bytes, and decodes and parses
  only the lines that have one. It still uses `JSON.parse`.
- **Blood:** a native process that stays alive. Node finds the files and sends one JSON line; the process reads them and
  answers with one JSON line. It checks each JSON line in full but never builds objects from it.

A time runs from the moment the job is queued until the result is back in the main thread. It includes finding the
subagent files, both messages between threads and, for Blood, both pipe transfers and the decoding of the answer.

## Results

The savings below compare runs of the same block, in which every reader ran once in random order. The brackets hold the
95% interval of a paired bootstrap with 10,000 resamples. A negative saving is a cost.

<!-- table:savings -->
| Cell | Load | Compared with | Pairs | p50 ms | p50 saving | p95 ms | p95 saving | Peak memory MiB (p95) | Memory saving |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| claude-256k | one job | Current reader | 50 | 2.06 → 0.62 | 69.7% (65.8% to 74.8%) | 3.49 → 0.91 | 74.0% (69.5% to 76.0%) | 138 → 126 | 8.7% (8.3% to 8.8%) |
| claude-256k | one job | TypeScript control | 50 | 1.19 → 0.62 | 47.7% (39.6% to 54.3%) | 1.69 → 0.91 | 46.3% (42.6% to 51.0%) | 124 → 126 | -1.7% (-1.7% to -1.5%) |
| claude-256k | four jobs | Current reader | 20 | 8.41 → 2.16 | 74.3% (69.2% to 79.2%) | 12.5 → 2.70 | 78.4% (69.6% to 81.2%) | 159 → 129 | 19.1% (17.6% to 20.0%) |
| claude-256k | four jobs | TypeScript control | 20 | 3.68 → 2.16 | 41.3% (36.0% to 52.6%) | 5.27 → 2.70 | 48.9% (38.2% to 56.7%) | 126 → 129 | -1.9% (-1.9% to -1.5%) |
| claude-8m | one job | Current reader | 50 | 43.7 → 6.65 | 84.8% (83.6% to 85.5%) | 54.9 → 9.05 | 83.5% (81.3% to 86.9%) | 184 → 133 | 27.8% (26.4% to 28.2%) |
| claude-8m | one job | TypeScript control | 50 | 23.0 → 6.65 | 71.1% (68.7% to 72.4%) | 30.2 → 9.05 | 70.0% (63.9% to 72.1%) | 152 → 133 | 12.9% (11.6% to 13.8%) |
| claude-8m | four jobs | Current reader | 20 | 182 → 29.3 | 83.9% (81.6% to 85.8%) | 231 → 38.5 | 83.3% (81.8% to 84.6%) | 178 → 135 | 23.9% (23.0% to 24.4%) |
| claude-8m | four jobs | TypeScript control | 20 | 97.4 → 29.3 | 70.0% (64.5% to 73.1%) | 115 → 38.5 | 66.6% (63.4% to 70.2%) | 161 → 135 | 15.8% (13.0% to 16.3%) |
| codex-256k | one job | Current reader | 50 | 1.63 → 0.43 | 73.9% (70.5% to 76.9%) | 2.55 → 0.75 | 70.5% (66.2% to 73.7%) | 143 → 129 | 9.9% (9.5% to 10.3%) |
| codex-256k | one job | TypeScript control | 50 | 0.93 → 0.43 | 54.0% (49.5% to 60.0%) | 1.48 → 0.75 | 49.1% (37.0% to 54.6%) | 128 → 129 | -0.7% (-1.0% to 1.5%) |
| codex-256k | four jobs | Current reader | 20 | 5.05 → 0.90 | 82.2% (80.7% to 83.6%) | 5.85 → 1.34 | 77.2% (66.2% to 87.0%) | 147 → 130 | 11.1% (11.1% to 11.8%) |
| codex-256k | four jobs | TypeScript control | 20 | 2.55 → 0.90 | 64.8% (61.9% to 68.1%) | 3.56 → 1.34 | 62.5% (37.9% to 73.3%) | 129 → 130 | -1.0% (-1.1% to -0.8%) |
| codex-8m | one job | Current reader | 50 | 41.9 → 6.60 | 84.3% (83.6% to 84.9%) | 48.8 → 10.4 | 78.7% (76.9% to 80.8%) | 186 → 131 | 29.9% (29.6% to 30.1%) |
| codex-8m | one job | TypeScript control | 50 | 25.6 → 6.60 | 74.3% (72.9% to 75.2%) | 30.5 → 10.4 | 65.9% (62.1% to 70.1%) | 159 → 131 | 17.7% (15.0% to 18.5%) |
| codex-8m | four jobs | Current reader | 20 | 163 → 25.5 | 84.4% (83.9% to 85.0%) | 190 → 28.8 | 84.8% (82.9% to 86.2%) | 187 → 137 | 26.8% (25.8% to 27.2%) |
| codex-8m | four jobs | TypeScript control | 20 | 97.1 → 25.5 | 73.7% (72.7% to 75.4%) | 120 → 28.8 | 75.9% (72.9% to 77.5%) | 173 → 137 | 21.0% (19.9% to 21.9%) |
| claude-32m-mixed | one job | Current reader | 50 | 160 → 23.7 | 85.2% (84.8% to 85.9%) | 180 → 27.7 | 84.6% (83.3% to 85.7%) | 197 → 135 | 31.8% (28.0% to 32.7%) |
| claude-32m-mixed | one job | TypeScript control | 50 | 84.8 → 23.7 | 72.0% (71.1% to 72.9%) | 92.9 → 27.7 | 70.2% (68.0% to 77.9%) | 169 → 135 | 20.2% (19.2% to 24.3%) |
| claude-32m-mixed | four jobs | Current reader | 20 | 631 → 93.4 | 85.2% (84.6% to 85.8%) | 731 → 101 | 86.1% (84.3% to 88.5%) | 186 → 132 | 29.1% (28.3% to 31.0%) |
| claude-32m-mixed | four jobs | TypeScript control | 20 | 341 → 93.4 | 72.6% (71.8% to 73.7%) | 414 → 101 | 75.5% (70.5% to 76.4%) | 171 → 132 | 23.2% (22.1% to 24.5%) |
| claude-32m-mixed/2901 | one job | Current reader | 50 | 158 → 24.0 | 84.8% (84.4% to 85.3%) | 176 → 27.1 | 84.6% (84.2% to 85.4%) | 179 → 137 | 23.3% (22.4% to 23.7%) |
| claude-32m-mixed/2901 | one job | TypeScript control | 50 | 85.9 → 24.0 | 72.0% (71.4% to 72.8%) | 97.4 → 27.1 | 72.2% (70.1% to 75.8%) | 168 → 137 | 18.2% (17.2% to 18.7%) |
<!-- /table -->

The last cell uses the held-out seed 2901. It confirms the primary cell and takes no part in the verdict. Memory is the
one place where Blood is not better everywhere: on the two 256 KiB cells the extra process costs 1% to 2% against the
TypeScript control, which is inside the 5% limit.

### One job, all cells

<!-- table:warm -->
| Cell | Reader | n | p50 ms | p95 ms | MiB/s | Records/s | CPU p50 ms | Peak MiB p95 | Failures | Timeouts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| claude-256k | Current reader | 50 | 2.06 | 3.49 | 122 | 33084 | 2.83 | 138 | 0 | 0 |
| claude-256k | TypeScript control | 50 | 1.19 | 1.69 | 210 | 57138 | 1.50 | 124 | 0 | 0 |
| claude-256k | Blood | 50 | 0.62 | 0.91 | 402 | 109219 | 0.98 | 126 | 0 | 0 |
| claude-8m | Current reader | 50 | 43.7 | 54.9 | 183 | 29512 | 46.9 | 184 | 0 | 0 |
| claude-8m | TypeScript control | 50 | 23.0 | 30.2 | 348 | 56062 | 23.2 | 152 | 0 | 0 |
| claude-8m | Blood | 50 | 6.65 | 9.05 | 1203 | 194043 | 7.03 | 133 | 0 | 0 |
| codex-256k | Current reader | 50 | 1.63 | 2.55 | 153 | 45388 | 2.06 | 143 | 0 | 0 |
| codex-256k | TypeScript control | 50 | 0.93 | 1.48 | 270 | 79952 | 1.22 | 128 | 0 | 0 |
| codex-256k | Blood | 50 | 0.43 | 0.75 | 588 | 173974 | 0.64 | 129 | 0 | 0 |
| codex-8m | Current reader | 50 | 41.9 | 48.8 | 191 | 46876 | 45.2 | 186 | 0 | 0 |
| codex-8m | TypeScript control | 50 | 25.6 | 30.5 | 312 | 76724 | 25.6 | 159 | 0 | 0 |
| codex-8m | Blood | 50 | 6.60 | 10.4 | 1213 | 297996 | 6.94 | 131 | 0 | 0 |
| claude-32m-mixed | Current reader | 50 | 160 | 180 | 200 | 31071 | 174 | 197 | 0 | 0 |
| claude-32m-mixed | TypeScript control | 50 | 84.8 | 92.9 | 378 | 58735 | 86.1 | 169 | 0 | 0 |
| claude-32m-mixed | Blood | 50 | 23.7 | 27.7 | 1349 | 209849 | 23.9 | 135 | 0 | 0 |
| claude-32m-mixed/2901 | Current reader | 50 | 158 | 176 | 202 | 31584 | 172 | 179 | 0 | 0 |
| claude-32m-mixed/2901 | TypeScript control | 50 | 85.9 | 97.4 | 373 | 58171 | 86.6 | 168 | 0 | 0 |
| claude-32m-mixed/2901 | Blood | 50 | 24.0 | 27.1 | 1333 | 208014 | 24.4 | 137 | 0 | 0 |
<!-- /table -->

### Four queued jobs, one worker

The time runs until the last of the four jobs is done. The wait columns are medians.

<!-- table:burst -->
| Cell | Reader | n | p50 ms | p95 ms | 1st job waits | 2nd | 3rd | 4th |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| claude-256k | Current reader | 20 | 8.41 | 12.5 | 0.09 | 2.27 | 4.43 | 6.73 |
| claude-256k | TypeScript control | 20 | 3.68 | 5.27 | 0.08 | 1.11 | 1.96 | 2.86 |
| claude-256k | Blood | 20 | 2.16 | 2.70 | 0.09 | 0.81 | 1.28 | 1.72 |
| claude-8m | Current reader | 20 | 182 | 231 | 0.08 | 44.2 | 89.0 | 136 |
| claude-8m | TypeScript control | 20 | 97.4 | 115 | 0.09 | 24.5 | 47.6 | 71.9 |
| claude-8m | Blood | 20 | 29.3 | 38.5 | 0.09 | 7.20 | 14.7 | 22.5 |
| codex-256k | Current reader | 20 | 5.05 | 5.85 | 0.04 | 1.30 | 2.44 | 3.70 |
| codex-256k | TypeScript control | 20 | 2.55 | 3.56 | 0.04 | 0.74 | 1.34 | 1.94 |
| codex-256k | Blood | 20 | 0.90 | 1.33 | 0.05 | 0.36 | 0.56 | 0.73 |
| codex-8m | Current reader | 20 | 163 | 190 | 0.07 | 40.8 | 81.8 | 123 |
| codex-8m | TypeScript control | 20 | 97.1 | 120 | 0.07 | 25.0 | 48.7 | 73.0 |
| codex-8m | Blood | 20 | 25.5 | 28.8 | 0.06 | 6.37 | 12.8 | 19.0 |
| claude-32m-mixed | Current reader | 20 | 631 | 731 | 0.06 | 160 | 320 | 475 |
| claude-32m-mixed | TypeScript control | 20 | 341 | 414 | 0.08 | 88.6 | 176 | 259 |
| claude-32m-mixed | Blood | 20 | 93.4 | 101 | 0.06 | 23.0 | 46.4 | 68.8 |
<!-- /table -->

### First job of a new process

Each row has ten new processes per reader. The ranges of the 256 KiB cells overlap, so those cells show no difference
between readers. All rows include the start of Node and of the TypeScript loader that this harness uses; the dashboard
runs a built file and would start faster.

<!-- table:cold -->
| Cell | Reader | n | With process start, median ms (range) | Without Node start, median ms (range) |
| --- | ---: | ---: | ---: | ---: |
| claude-256k | Current reader | 10 | 292 (235 to 405) | 160 (117 to 227) |
| claude-256k | TypeScript control | 10 | 341 (223 to 429) | 154 (109 to 187) |
| claude-256k | Blood | 10 | 298 (226 to 378) | 146 (113 to 192) |
| claude-8m | Current reader | 10 | 346 (301 to 464) | 206 (176 to 278) |
| claude-8m | TypeScript control | 10 | 312 (297 to 407) | 171 (153 to 243) |
| claude-8m | Blood | 10 | 288 (252 to 378) | 143 (127 to 184) |
| codex-256k | Current reader | 10 | 281 (226 to 321) | 139 (110 to 166) |
| codex-256k | TypeScript control | 10 | 258 (210 to 343) | 129 (106 to 180) |
| codex-256k | Blood | 10 | 254 (208 to 306) | 122 (102 to 160) |
| codex-8m | Current reader | 10 | 307 (266 to 332) | 182 (153 to 194) |
| codex-8m | TypeScript control | 10 | 285 (260 to 304) | 154 (139 to 169) |
| codex-8m | Blood | 10 | 266 (234 to 299) | 139 (118 to 156) |
| claude-32m-mixed | Current reader | 10 | 446 (411 to 510) | 318 (294 to 349) |
| claude-32m-mixed | TypeScript control | 10 | 347 (331 to 387) | 225 (212 to 258) |
| claude-32m-mixed | Blood | 10 | 289 (256 to 358) | 155 (140 to 208) |
<!-- /table -->

## How much is the algorithm, how much is Blood

<!-- table:share -->
| Cell | Load | Saved in all, p50 ms | by the TypeScript control | further by Blood | Saved in all, p95 ms | by the TypeScript control | further by Blood |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| claude-256k | one job | 1.43 | 60.4% | 39.6% | 2.58 | 69.7% | 30.3% |
| claude-256k | four jobs | 6.25 | 75.7% | 24.3% | 9.77 | 73.6% | 26.4% |
| claude-8m | one job | 37.1 | 55.9% | 44.1% | 45.8 | 53.9% | 46.1% |
| claude-8m | four jobs | 153 | 55.4% | 44.6% | 192 | 59.9% | 40.1% |
| codex-256k | one job | 1.21 | 58.5% | 41.5% | 1.80 | 59.6% | 40.4% |
| codex-256k | four jobs | 4.15 | 60.2% | 39.8% | 4.52 | 50.7% | 49.3% |
| codex-8m | one job | 35.3 | 46.2% | 53.8% | 38.4 | 47.7% | 52.3% |
| codex-8m | four jobs | 138 | 48.1% | 51.9% | 161 | 43.5% | 56.5% |
| claude-32m-mixed | one job | 136 | 55.3% | 44.7% | 152 | 57.1% | 42.9% |
| claude-32m-mixed | four jobs | 537 | 53.8% | 46.2% | 630 | 50.3% | 49.7% |
| claude-32m-mixed/2901 | one job | 134 | 53.9% | 46.1% | 149 | 52.9% | 47.1% |
<!-- /table -->

The TypeScript control accounts for about half of the saving. The rest is not purely a gain of the language: Blood also
skips the building of objects, while `JSON.parse` is most of the control's remaining time. A TypeScript reader that scans
fields in the raw bytes was not tried and could close part of the gap.

The control against the current reader, measured in the same blocks:

<!-- table:algorithm -->
| Cell | Load | Compared with | Pairs | p50 ms | p50 saving | p95 ms | p95 saving | Peak memory MiB (p95) | Memory saving |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| claude-256k | one job | Current reader | 50 | 2.06 → 1.19 | 42.1% (33.4% to 51.8%) | 3.49 → 1.69 | 51.5% (41.7% to 55.7%) | 138 → 124 | 10.2% (9.8% to 10.3%) |
| claude-256k | four jobs | Current reader | 20 | 8.41 → 3.68 | 56.2% (46.8% to 62.0%) | 12.5 → 5.27 | 57.7% (45.1% to 59.8%) | 159 → 126 | 20.6% (18.8% to 21.5%) |
| claude-8m | one job | Current reader | 50 | 43.7 → 23.0 | 47.4% (45.1% to 49.6%) | 54.9 → 30.2 | 45.0% (40.1% to 59.5%) | 184 → 152 | 17.0% (15.4% to 18.3%) |
| claude-8m | four jobs | Current reader | 20 | 182 → 97.4 | 46.5% (43.3% to 52.1%) | 231 → 115 | 49.9% (44.6% to 56.3%) | 178 → 161 | 9.7% (8.2% to 12.6%) |
| codex-256k | one job | Current reader | 50 | 1.63 → 0.93 | 43.2% (36.6% to 47.0%) | 2.55 → 1.48 | 42.1% (32.5% to 52.9%) | 143 → 128 | 10.5% (8.4% to 11.1%) |
| codex-256k | four jobs | Current reader | 20 | 5.05 → 2.55 | 49.5% (43.7% to 52.4%) | 5.85 → 3.56 | 39.2% (30.9% to 61.6%) | 147 → 129 | 12.0% (12.0% to 12.7%) |
| codex-8m | one job | Current reader | 50 | 41.9 → 25.6 | 38.9% (36.9% to 41.7%) | 48.8 → 30.5 | 37.5% (30.3% to 43.2%) | 186 → 159 | 14.9% (13.8% to 17.6%) |
| codex-8m | four jobs | Current reader | 20 | 163 → 97.1 | 40.6% (36.9% to 43.0%) | 190 → 120 | 36.9% (30.4% to 44.1%) | 187 → 173 | 7.3% (5.8% to 8.7%) |
| claude-32m-mixed | one job | Current reader | 50 | 160 → 84.8 | 47.1% (45.7% to 49.3%) | 180 → 92.9 | 48.3% (31.6% to 50.6%) | 197 → 169 | 14.5% (6.8% to 16.3%) |
| claude-32m-mixed | four jobs | Current reader | 20 | 631 → 341 | 45.9% (43.4% to 47.7%) | 731 → 414 | 43.4% (38.0% to 51.2%) | 186 → 171 | 7.6% (6.1% to 10.2%) |
| claude-32m-mixed/2901 | one job | Current reader | 50 | 158 → 85.9 | 45.7% (44.7% to 46.8%) | 176 → 97.4 | 44.8% (36.5% to 49.2%) | 179 → 168 | 6.2% (5.1% to 7.2%) |
<!-- /table -->

## Where the time goes

Medians of separate, instrumented runs of the 32 MiB job. The stages overlap and must not be added: `workMs` contains
all stages below the transport line, and the current reader's `readOpMs` counts the waits for its read stream while it
also parses.

<!-- table:stages -->
| Stage of the 32 MiB job, median ms | Current reader | TypeScript control | Blood |
| --- | ---: | ---: | ---: |
| `dispatchMs` | 0.01 | 0.01 | 0.01 |
| `toWorkerMs` | 0.05 | 0.07 | 0.06 |
| `queuedMs` | 0.00 | 0.01 | 0.00 |
| `workMs` | 158 | 85.2 | 23.3 |
| `serializeMs` | 0.16 | 0.18 | 0.15 |
| `transportMs` | 0.25 | 0.28 | 0.26 |
| `discoveryMs` | 0.05 | 0.08 | 0.09 |
| `readOpMs` | 62.8 | — | — |
| `jsonParseMs` | 36.0 | 70.7 | — |
| `readMs` | — | 2.96 | — |
| `nativeMs` | — | — | 22.7 |
| `nativeReadMs` | — | — | 2.56 |
| `pipeMs` | — | — | 0.18 |
| `decodeMs` | — | — | 0.25 |
<!-- /table -->

The probes cost at most a few percent on the 8 MiB and 32 MiB cells. On the 256 KiB cells they cost about 0.1 ms, which is a
large share of a job that takes under 1 ms, so stage times of small cells are not reliable. The runs behind the verdict
had no probes.

<!-- table:overhead -->
| Cell | Reader | Timed inside, p50 ms | Not timed inside, p50 ms | Overhead |
| --- | ---: | ---: | ---: | ---: |
| claude-256k | Current reader | 2.45 | 2.24 | 9.3% |
| claude-256k | TypeScript control | 1.19 | 1.38 | -13.9% |
| claude-256k | Blood | 0.76 | 0.69 | 11.1% |
| claude-8m | Current reader | 44.7 | 44.0 | 1.7% |
| claude-8m | TypeScript control | 23.0 | 22.3 | 3.1% |
| claude-8m | Blood | 6.46 | 6.43 | 0.4% |
| codex-256k | Current reader | 1.53 | 1.36 | 12.1% |
| codex-256k | TypeScript control | 0.85 | 0.74 | 14.3% |
| codex-256k | Blood | 0.35 | 0.25 | 41.5% |
| codex-8m | Current reader | 44.3 | 43.8 | 1.2% |
| codex-8m | TypeScript control | 27.1 | 26.6 | 1.8% |
| codex-8m | Blood | 6.97 | 7.31 | -4.6% |
| claude-32m-mixed | Current reader | 158 | 161 | -1.9% |
| claude-32m-mixed | TypeScript control | 86.1 | 84.5 | 1.9% |
| claude-32m-mixed | Blood | 23.8 | 23.0 | 3.3% |
<!-- /table -->

The first baseline also timed parts of the current reader alone. The parts overlap in the real job, so their difference
is no exact cost.

<!-- table:profile -->
| First baseline, p50 ms | Read the bytes only | Read and split into lines | Decode and fold from memory | Whole job |
| --- | ---: | ---: | ---: | ---: |
| claude-256k | 0.41 | 1.41 | 2.78 | 2.28 |
| claude-8m | 4.67 | 26.4 | 39.6 | 45.9 |
| codex-256k | 0.81 | 1.11 | 1.84 | 2.12 |
| codex-8m | 4.69 | 29.9 | 54.3 | 47.9 |
| claude-32m-mixed | 16.9 | 112 | 167 | 184 |
<!-- /table -->

### Processor and memory

CPU is the mean per job. The Node and Blood peaks can fall at different moments, so "together" is the peak of
their simultaneous sum.

<!-- table:memory -->
| Cell | Reader | Node p95 MiB | Blood process p95 MiB | Together p95 MiB | CPU Node ms | CPU Blood ms | Missed memory samples |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| claude-256k | Current reader | 138 | none | 138 | 2.98 | 0.00 | 0 |
| claude-256k | TypeScript control | 124 | none | 124 | 1.54 | 0.00 | 0 |
| claude-256k | Blood | 124 | 2.38 | 126 | 0.71 | 0.30 | 0 |
| claude-8m | Current reader | 182 | none | 184 | 50.2 | 0.00 | 8 |
| claude-8m | TypeScript control | 152 | none | 152 | 25.0 | 0.00 | 0 |
| claude-8m | Blood | 130 | 2.60 | 133 | 0.90 | 6.51 | 5 |
| codex-256k | Current reader | 143 | none | 143 | 2.15 | 0.00 | 0 |
| codex-256k | TypeScript control | 128 | none | 128 | 1.28 | 0.00 | 0 |
| codex-256k | Blood | 126 | 2.38 | 129 | 0.46 | 0.25 | 0 |
| codex-8m | Current reader | 186 | none | 186 | 47.0 | 0.00 | 2 |
| codex-8m | TypeScript control | 158 | none | 159 | 27.3 | 0.00 | 0 |
| codex-8m | Blood | 128 | 2.49 | 131 | 1.07 | 6.56 | 4 |
| claude-32m-mixed | Current reader | 195 | none | 197 | 177 | 0.00 | 8 |
| claude-32m-mixed | TypeScript control | 169 | none | 169 | 89.3 | 0.00 | 6 |
| claude-32m-mixed | Blood | 132 | 2.65 | 135 | 1.47 | 22.9 | 1 |
<!-- /table -->

With nothing to do for one second (five samples per reader):

<!-- table:idle -->
| Reader | CPU per idle second, ms | Peak MiB |
| --- | ---: | ---: |
| Current reader | 0.25 | 172 |
| TypeScript control | 0.17 | 150 |
| Blood | 0.29 | 132 |
<!-- /table -->

## Correctness and faults

Every reader's answer was compared with the current reader's, outside the timed part, for every sample. No sample failed
and none timed out. The cases cover malformed and unfinished lines, broken UTF-8, deep nesting, time bounds, subagents,
missing files, Unicode white space and 1,500 random commands per seed. No difference was found, so there is no failing
case to store.

<!-- table:answers -->
| Suite | Cases | Wrong: control | Wrong: Blood |
| --- | ---: | ---: | ---: |
| seed 7963 | 171 | 0 | 0 |
| seed 2901 | 171 | 0 | 0 |
| native cases | 49 | 0 | 0 |
| cells of seed 7963 | 5 | 0 | 0 |
| cells of seed 2901 | 5 | 0 | 0 |
<!-- /table -->

These faults were provoked on the measured binary. The bridge has 15 more fault checks with a stand-in process.

<!-- table:faults -->
| Fault | What the caller saw | Contained |
| --- | ---: | ---: |
| process killed during a request | process exited (SIGKILL) | yes |
| deadline of a process that hangs | deadline passed | yes |
| answer over the limit | answer over the limit | yes |
| rejected request keeps the process | rejected: unknown kind | yes |
| missing file is null | null | yes |
| closed pipe ends the process | process ended | yes |
<!-- /table -->

The answer limit was lowered to 100 bytes and the deadline to 50 ms for these checks. The 60 second deadline is checked
with a fake clock. The 64 MiB limit itself was not reached.

## The verdict, rule by rule

The thresholds: the primary p95 falls by at least 30% against both TypeScript readers, with the lower end of the interval
at 30% or more; no other p95 and no peak memory rises by more than 5%; the four-job time falls; every answer is right and
every fault is contained. An interval that crosses a threshold means a repetition with twice the pairs, then "uncertain".

<!-- table:repeated -->
No cell had to be repeated.
<!-- /table -->

<details>
<summary>All rules</summary>

<!-- table:rules -->
| Rule | Cell | Load | Compared with | Saving | 95% interval | Outcome |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| p95 not more than 5% higher | claude-256k | one job | Current reader | 74.0% | 69.5% to 76.0% | pass |
| peak memory not more than 5% higher | claude-256k | one job | Current reader | 8.7% | 8.3% to 8.8% | pass |
| p95 not more than 5% higher | claude-256k | one job | TypeScript control | 46.3% | 42.6% to 51.0% | pass |
| peak memory not more than 5% higher | claude-256k | one job | TypeScript control | -1.7% | -1.7% to -1.5% | pass |
| p95 not more than 5% higher | claude-256k | four jobs | Current reader | 78.4% | 69.6% to 81.2% | pass |
| peak memory not more than 5% higher | claude-256k | four jobs | Current reader | 19.1% | 17.6% to 20.0% | pass |
| p95 not more than 5% higher | claude-256k | four jobs | TypeScript control | 48.9% | 38.2% to 56.7% | pass |
| peak memory not more than 5% higher | claude-256k | four jobs | TypeScript control | -1.9% | -1.9% to -1.5% | pass |
| p95 not more than 5% higher | claude-8m | one job | Current reader | 83.5% | 81.3% to 86.9% | pass |
| peak memory not more than 5% higher | claude-8m | one job | Current reader | 27.8% | 26.4% to 28.2% | pass |
| p95 not more than 5% higher | claude-8m | one job | TypeScript control | 70.0% | 63.9% to 72.1% | pass |
| peak memory not more than 5% higher | claude-8m | one job | TypeScript control | 12.9% | 11.6% to 13.8% | pass |
| p95 not more than 5% higher | claude-8m | four jobs | Current reader | 83.3% | 81.8% to 84.6% | pass |
| peak memory not more than 5% higher | claude-8m | four jobs | Current reader | 23.9% | 23.0% to 24.4% | pass |
| p95 not more than 5% higher | claude-8m | four jobs | TypeScript control | 66.6% | 63.4% to 70.2% | pass |
| peak memory not more than 5% higher | claude-8m | four jobs | TypeScript control | 15.8% | 13.0% to 16.3% | pass |
| p95 not more than 5% higher | codex-256k | one job | Current reader | 70.5% | 66.2% to 73.7% | pass |
| peak memory not more than 5% higher | codex-256k | one job | Current reader | 9.9% | 9.5% to 10.3% | pass |
| p95 not more than 5% higher | codex-256k | one job | TypeScript control | 49.1% | 37.0% to 54.6% | pass |
| peak memory not more than 5% higher | codex-256k | one job | TypeScript control | -0.7% | -1.0% to 1.5% | pass |
| p95 not more than 5% higher | codex-256k | four jobs | Current reader | 77.2% | 66.2% to 87.0% | pass |
| peak memory not more than 5% higher | codex-256k | four jobs | Current reader | 11.1% | 11.1% to 11.8% | pass |
| p95 not more than 5% higher | codex-256k | four jobs | TypeScript control | 62.5% | 37.9% to 73.3% | pass |
| peak memory not more than 5% higher | codex-256k | four jobs | TypeScript control | -1.0% | -1.1% to -0.8% | pass |
| p95 not more than 5% higher | codex-8m | one job | Current reader | 78.7% | 76.9% to 80.8% | pass |
| peak memory not more than 5% higher | codex-8m | one job | Current reader | 29.9% | 29.6% to 30.1% | pass |
| p95 not more than 5% higher | codex-8m | one job | TypeScript control | 65.9% | 62.1% to 70.1% | pass |
| peak memory not more than 5% higher | codex-8m | one job | TypeScript control | 17.7% | 15.0% to 18.5% | pass |
| p95 not more than 5% higher | codex-8m | four jobs | Current reader | 84.8% | 82.9% to 86.2% | pass |
| peak memory not more than 5% higher | codex-8m | four jobs | Current reader | 26.8% | 25.8% to 27.2% | pass |
| p95 not more than 5% higher | codex-8m | four jobs | TypeScript control | 75.9% | 72.9% to 77.5% | pass |
| peak memory not more than 5% higher | codex-8m | four jobs | TypeScript control | 21.0% | 19.9% to 21.9% | pass |
| primary p95 at least 30% lower | claude-32m-mixed | one job | Current reader | 84.6% | 83.3% to 85.7% | pass |
| peak memory not more than 5% higher | claude-32m-mixed | one job | Current reader | 31.8% | 28.0% to 32.7% | pass |
| primary p95 at least 30% lower | claude-32m-mixed | one job | TypeScript control | 70.2% | 68.0% to 77.9% | pass |
| peak memory not more than 5% higher | claude-32m-mixed | one job | TypeScript control | 20.2% | 19.2% to 24.3% | pass |
| p95 not more than 5% higher | claude-32m-mixed | four jobs | Current reader | 86.1% | 84.3% to 88.5% | pass |
| peak memory not more than 5% higher | claude-32m-mixed | four jobs | Current reader | 29.1% | 28.3% to 31.0% | pass |
| four-job makespan lower | claude-32m-mixed | four jobs | Current reader | 85.2% | 84.6% to 85.8% | pass |
| p95 not more than 5% higher | claude-32m-mixed | four jobs | TypeScript control | 75.5% | 70.5% to 76.4% | pass |
| peak memory not more than 5% higher | claude-32m-mixed | four jobs | TypeScript control | 23.2% | 22.1% to 24.5% | pass |
| four-job makespan lower | claude-32m-mixed | four jobs | TypeScript control | 72.6% | 71.8% to 73.7% | pass |
<!-- /table -->

</details>

## The unchanged reader, measured twice

The first baseline was recorded before any other reader existed. The current reader was then measured again next to the
others. The second column is the one the comparison uses; the differences show how much the load of the machine matters.

<!-- table:baseline -->
| Cell | Load | First baseline p50 / p95 ms | Again during the comparison p50 / p95 ms | p50 change |
| --- | ---: | ---: | ---: | ---: |
| claude-256k | one job | 2.28 / 3.11 | 2.06 / 3.49 | -9.8% |
| claude-256k | four jobs | 6.90 / 10.1 | 8.41 / 12.5 | 21.9% |
| claude-8m | one job | 45.9 / 56.3 | 43.7 / 54.9 | -4.8% |
| claude-8m | four jobs | 167 / 613 | 182 / 231 | 8.9% |
| codex-256k | one job | 2.12 / 4.14 | 1.63 / 2.55 | -23.2% |
| codex-256k | four jobs | 8.80 / 13.2 | 5.05 / 5.85 | -42.6% |
| codex-8m | one job | 47.9 / 58.1 | 41.9 / 48.8 | -12.4% |
| codex-8m | four jobs | 235 / 343 | 163 / 190 | -30.4% |
| claude-32m-mixed | one job | 184 / 256 | 160 / 180 | -13.1% |
| claude-32m-mixed | four jobs | 704 / 800 | 631 / 731 | -10.4% |
<!-- /table -->

## Method

- **Samples:** per cell and reader 5 warmups (discarded), 50 single jobs, 20 bursts, 10 new processes, 20 pairs with and
  without probes. The held-out cell has the 50 single jobs only. In all 2,073 samples, none excluded.
- **Seeds:** 7963 for files and order, 2901 for the held-out files, fixed seeds for the bootstrap.
- **Machine:** Intel Core i7-13700KF, 24 threads, 63 GiB, Linux 7.0.0-44, Node 22.22.0. Files were in the page cache;
  no cache was dropped. Other agents worked on the machine: the load average was 12.4 at the start and 4.4 at the end.
- **Revision:** `33a0f937e48`. The reader is unchanged since the planned baseline `02ec0da2b67`. The changed paths of
  the work tree are in the manifest; none of them was measured.
- **Toolchain:** Blood 0.0.26 for Linux x86_64 from its GitHub release, archive SHA-256 `48d85595…2e61c1e6`, Clang
  18.1.3, `blood build -o` with its defaults: optimized, for x86-64-v3, with overflow checks.
- **Memory** is the resident memory of the Node process and its child, read every 10 ms from outside. A shorter peak can
  be missed; the kernel's own peak per process is stored too. Shared pages count in both processes.
- **CPU** comes from the kernel's counters. The split into user and system time of the child has 10 ms steps, so the
  tables use its run time instead. The sampler and the parent process are not counted.

<!-- table:fixtures -->
| Cell | Harness | Files | MiB | Records | Model / tool / gate intervals | Result digest |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| claude-256k | claude | 1 | 0.25 | 68 | 22 / 6 / 6 | `efadb534ff3912f9` |
| claude-8m | claude | 1 | 8 | 1290 | 144 / 90 / 17 | `a495fe7f5325a3af` |
| codex-256k | codex | 1 | 0.25 | 74 | 21 / 10 / 2 | `1611fbbedd31d626` |
| codex-8m | codex | 1 | 8 | 1966 | 655 / 365 / 63 | `e37007cdb7ef7f01` |
| claude-32m-mixed | claude | 5 | 32 | 4978 | 1183 / 662 / 191 | `21b1291faafae252` |
| claude-256k, seed 2901 | claude | 1 | 0.25 | 52 | 9 / 8 / 0 | `102f2daec6c6607b` |
| claude-8m, seed 2901 | claude | 1 | 8 | 1239 | 385 / 200 / 68 | `31a5f79e115eee6d` |
| codex-256k, seed 2901 | codex | 1 | 0.25 | 52 | 0 / 0 / 0 | `47c0dc08b97b794b` |
| codex-8m, seed 2901 | codex | 1 | 8 | 1961 | 639 / 358 / 66 | `4cecc69819708150` |
| claude-32m-mixed, seed 2901 | claude | 5 | 32 | 4995 | 1103 / 614 / 171 | `bae5953d29879ba8` |
<!-- /table -->

## Deviations

- **A discarded baseline.** The first full baseline (`baseline-20261229T151235Z`) was thrown away because one of my own
  checks ran beside its largest cell. It was slower than the stored one (32 MiB p50 200 ms, p95 378 ms). The stored
  baseline was recorded afterwards with nothing else of this experiment running.
- **A comparison that did not start.** The first `compare` command ended before it measured anything, because two modules
  waited for each other. It produced no rows. The stored run is the first one that measured.
- **Reads during the run.** A few source files were read on the same machine during the first minute of the comparison.
  No test, build or other measurement of this experiment ran beside it.
- **Development timings.** The Blood reader was rewritten once, before the comparison, after informal timings of the same
  synthetic files. The held-out cell guards against a reader tuned to one corpus; its shape is the same.

## Limitations

- The transcripts are synthetic. Their mix and record sizes (about 6.7 KB on average, one third of the bytes irrelevant)
  are assumptions. No real transcript was read, so the real gain is unknown.
- The time of a whole analytics build was not measured. It also asks GitHub and reads other sources. "Analytics lag" is
  here only the wait and finish of four queued jobs.
- With 20 bursts, a p95 is close to the slowest sample. The bootstrap interval of such a value is a rough guide.
- One machine, one operating system, one processor type.
- The current reader works with asynchronous streams. Both challengers read with blocking calls, which is fine in a
  worker but would be wrong in the server's main thread.
- Blood reads ISO 8601 times only and takes a time without a zone as UTC. JavaScript also takes older date texts. Claude
  Code and Codex write ISO 8601.
- The held-out `codex-256k` file holds no intervals, so that one file checks little. The other nine do.

## What shipping would add

- **Source:** 942 lines of Blood without tests, and a bridge of about 140 lines, next to a TypeScript reader of 284 lines.
  Every change of the rules would have to be made twice for as long as the TypeScript reader stays as the fallback.
- **Binaries:** one file per platform, 304 KiB for Linux x86_64. Blood 0.0.26 has releases for Linux (x86_64 and arm64),
  macOS on Apple silicon and Windows, but none for Intel Macs.
- **Processors:** the default build needs AVX2. Older processors need a generic build, which was not measured.
- **Release jobs:** a compiler archive of about 140 MB and Clang in each build job, a signature for the macOS binary, and
  a rule for what the server does when the binary is missing. The build itself took 2 seconds.
- **Maturity:** version 0.0.26 was published on 2026-12-28, one day before this run. Later versions may change the
  language.

## Next step

1. Review the TypeScript control for the product. It roughly halves the time and carries no release burden.
2. Measure how long the transcript jobs of real analytics builds take, with that change in place.
3. Only if that time still matters, validate Blood in production with the TypeScript reader as the fallback.

## Reproduce

```bash
# Check the stored rows, the tables above and the verdict. Needs no compiler.
node --import tsx benchmarks/blood/activity/run.mjs verify

# Measure again. DIR is an empty folder in the scratch root of a managed session; other places are refused.
node scripts/gate-admitted.mjs chain:blood-activity -- node --import tsx benchmarks/blood/activity/run.mjs baseline --out DIR
node scripts/gate-admitted.mjs chain:blood-activity -- node --import tsx benchmarks/blood/activity/run.mjs compare --out DIR --archive blood-0.0.26-linux-x86_64.tar.gz
```

The evidence is in [`benchmarks/blood/activity/`](../../benchmarks/blood/activity/): `baseline.json` and `results.json`
are the manifests with the hashes of all sources, inputs and results; `baseline.jsonl.gz` and `results.jsonl.gz` hold
every sample.
