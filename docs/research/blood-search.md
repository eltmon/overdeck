# Would a native text extractor make conversation search faster?

**No-go for Blood.** Extraction that costs nothing at all would save 10.0% of the p95 on the primary case, an 8 MiB transcript (95% interval -11.2% to 27.9%). Adoption needs at least 30%, and even the upper bound is below that. No real extractor can beat a free one, so the experiment stopped before the native build. [PAN-7964](https://github.com/eltmon/overdeck/issues/7964) ran on 2026-12-29 and changed no product code.

The answer holds for the transcript mix we chose. On a mix with little text, free extraction saved 37.3% of p95. The calculation at the end also shows that a real embedding call shrinks every saving here.

## What was measured

A request starts when a file enters the queue. It ends when a search returns the last record of that file from a new temporary database. The product code is the unmodified `indexConversationFile` and `searchBm25`.

| Arm | What it is | Status |
| --- | --- | --- |
| Product | The unmodified indexer | Measured |
| Free extraction | The same batch loop, with the chunks already in memory | Measured |
| Copied loop | That loop with the product's own extraction, to check the copy is fair | Measured |
| Optimized TypeScript | A faster extractor in TypeScript | Not run: the ceiling already rules out the required saving |
| Blood | Native extractor, pinned to v0.0.26 | Not run: the toolchain was never downloaded |

The working set is synthetic and seeded. By bytes, the primary mix is 30% long escaped text, 10% short lines, 10% non-ASCII text, 28% tool records, 20% request blobs and 2% repeated fields. That mix is an assumption: the plan allows no real transcripts, so it was not checked against any. Seed 7963 made the timed files. Seed 2901 made held-out files that were used only to compare stored data.

| Workload | Content |
| --- | --- |
| primary-8m | One 8 MiB file, 3,700 chunks in 58 batches |
| mixed-256k | One 256 KiB file |
| append-256k | 256 KiB added to an indexed 8 MiB file |
| burst-4x8m | Four queued 8 MiB files, one active worker, time until all four are searchable |

Each cell has 50 warm pairs after 5 discarded warmups, and 10 pairs that start a new process. The arms alternate in a seeded random order. Intervals come from 10,000 paired bootstrap resamples.

## Findings

**The database costs more than extraction.** On the primary case, vector writes, chunk and full-text writes, and commits take 72% of the request. Index time outside the database, embedding and search calls is 27%. That part includes reading and extraction, which take about 155 ms when they run alone.

**The four-file burst improves by about the same amount at the median.** Free extraction would cut it by 23.2%. Its p95 saving is 32.1%, but the interval runs from 16.0% to 43.7%, so it does not show a reliable 30%.

**Small files gain more in percent and little in time.** A 256 KiB file or append would save 6 to 7 ms at the median.

**Cleanup is a separate cost.** Removing 90 deleted sessions from 1,000 takes 116 ms at the median. Session deletes are most of it, and a faster extractor would not change it.

**Real embedding calls dilute the saving.** The provider here is synthetic and takes under 1 ms per request. The indexer waits for each of the 58 batches in turn. At 50 ms per batch, the 24.6% median saving would fall to 4.3%.

## Results

<!-- generated tables: begin -->

### Free extraction against the product, warm

| Workload | Pairs | p50 ms, product / free | p95 ms, product / free | p50 saved, ms | p50 saving (95% interval) | p95 saving (95% interval) |
| --- | --- | --- | --- | --- | --- | --- |
| primary-8m | 50 | 605.8 / 456.6 | 808.1 / 726.9 | 149.2 | 24.6% (20.7% to 28.4%) | 10.0% (-11.2% to 27.9%) |
| mixed-256k | 50 | 14.7 / 9.0 | 19.6 / 14.6 | 5.7 | 39.0% (34.6% to 45.1%) | 25.8% (21.1% to 42.9%) |
| append-256k | 50 | 18.0 / 11.0 | 29.9 / 19.6 | 7.1 | 39.3% (26.0% to 49.1%) | 34.4% (-0.6% to 45.0%) |
| burst-4x8m | 50 | 2433.2 / 1868.0 | 3361.6 / 2283.9 | 565.3 | 23.2% (20.9% to 26.9%) | 32.1% (16.0% to 43.7%) |

### Cold start, median and range in ms

| Workload | Product | Free extraction |
| --- | --- | --- |
| primary-8m | 1260.3 (1153.0 to 1411.6) | 998.0 (915.7 to 1092.2) |
| mixed-256k | 608.9 (532.3 to 1093.6) | 736.0 (565.1 to 885.8) |
| append-256k | 562.8 (490.0 to 969.4) | 511.1 (466.4 to 1029.6) |
| burst-4x8m | 2869.9 (2547.3 to 3198.3) | 2146.0 (1991.6 to 2564.6) |

### Resources, warm

| Workload | CPU user + system ms, product / free | MiB/s, product / free | Peak RSS MiB, product / free |
| --- | --- | --- | --- |
| primary-8m | 521.1 / 376.4 | 12.7 / 16.4 | 273 / 252 |
| mixed-256k | 16.0 / 8.9 | 16.3 / 26.4 | 243 / 257 |
| append-256k | 21.0 / 11.4 | 13.4 / 21.7 | 286 / 287 |
| burst-4x8m | 1971.2 / 1386.0 | 12.5 / 17.0 | 464 / 503 |

### Where a request spends its time, mean ms of the instrumented runs

| Stage | mixed-256k | primary-8m | append-256k |
| --- | --- | --- | --- |
| Queue and transfer to the worker | 0.12 (0.7%) | 0.18 (0.0%) | 0.27 (1.0%) |
| Cursor lookup | 0.02 (0.1%) | 0.03 (0.0%) | 0.08 (0.3%) |
| Synthetic embedding | 0.02 (0.1%) | 0.79 (0.1%) | 0.02 (0.1%) |
| Chunk and full-text writes | 3.9 (21.9%) | 148.7 (18.1%) | 4.8 (18.5%) |
| Vector writes (2 dimensions) | 5.8 (32.9%) | 269.3 (32.8%) | 8.2 (31.5%) |
| Cursor writes | 0.05 (0.3%) | 1.3 (0.2%) | 0.06 (0.2%) |
| Begin, commit and batch loop | 0.65 (3.7%) | 177.4 (21.6%) | 0.90 (3.5%) |
| First search | 0.21 (1.2%) | 0.33 (0.0%) | 0.33 (1.3%) |
| Other index time, includes read and extraction | 6.7 (38.0%) | 223.5 (27.2%) | 11.0 (42.0%) |
| Serialization and transfer back | 0.17 (1.0%) | 0.22 (0.0%) | 0.33 (1.3%) |
| Other worker time | 0.04 (0.2%) | 0.06 (0.0%) | 0.06 (0.2%) |
| **Whole request** | 17.6 | 821.9 | 26.1 |

### Extraction steps run alone, mean ms

| Step | mixed-256k | primary-8m | append-256k |
| --- | --- | --- | --- |
| Read the bytes | 0.30 | 6.5 | 0.50 |
| Read and split lines | 0.28 | 10.8 | 0.47 |
| Find the last complete line | 0.27 | 7.4 | 0.40 |
| Chunk lines already in memory | 3.9 | 145.5 | 4.7 |
| Whole chunk stream | 4.8 | 147.5 | 5.8 |

### Stale-session cleanup, 1000 cursors

| Measure | Value |
| --- | --- |
| Deleted sessions | 90 |
| Removed cursors | 100 |
| Moved sessions kept | 10 |
| Request p50 / p95, ms | 116.5 / 154.1 |
| File discovery, mean ms | 1.3 |
| Metadata checks (1000), mean ms | 20.0 |
| Session deletes, mean ms | 93.2 |
| Cursor deletes, mean ms | 6.9 |

### Sensitivity cases, not used for the decision

| Workload | Pairs | p50 ms, product / free | p95 ms, product / free | p50 saved, ms | p50 saving (95% interval) | p95 saving (95% interval) |
| --- | --- | --- | --- | --- | --- | --- |
| text-light-8m | 20 | 152.1 / 97.8 | 166.9 / 104.7 | 54.4 | 35.7% (33.2% to 38.7%) | 37.3% (34.4% to 40.4%) |
| text-heavy-8m | 20 | 830.5 / 608.7 | 960.0 / 648.2 | 221.8 | 26.7% (23.6% to 29.8%) | 32.5% (21.5% to 34.4%) |
| vectors-1536-8m | 20 | 803.2 / 716.8 | 1198.4 / 915.7 | 86.5 | 10.8% (10.2% to 17.1%) | 23.6% (11.8% to 24.2%) |

### Checks on the method, warm p50

| Workload | Probe overhead (95% interval) | Copied loop against product (95% interval) |
| --- | --- | --- |
| primary-8m | -2.1% (-7.5% to 4.6%) | 0.3% (-4.8% to 9.2%) |
| mixed-256k | 6.6% (-4.3% to 15.6%) | -4.8% (-13.9% to 2.1%) |
| append-256k | 0.6% (-15.2% to 9.8%) | 3.9% (-15.7% to 12.8%) |

### Free extraction with real embedding latency, calculated for 58 batches

| Latency per batch, ms | p50 saving |
| --- | --- |
| 0 | 24.6% |
| 10 | 12.6% |
| 50 | 4.3% |
| 100 | 2.3% |
| 300 | 0.8% |

<!-- generated tables: end -->

## Correctness and faults

Every arm stored the same rows, origins, byte offsets, cursors, vector counts and search hits, on both seeds. The 1,513 requests had no failure, no timeout and no external call. The checks also cover:

- escaped JSON, surrogate pairs, combining marks, and a character split across two reads
- CRLF, queued prompts, injected text, malformed lines and a partial last line
- restart from a line boundary, cancellation during a batch and a failed database write
- a worker crash, a malformed reply and a missed deadline

Native parity and native faults were not tested, because there is no native arm.

## Limits

- **Noise.** Other work was running: the load average was between 6 and 14 on 24 logical CPUs. The primary p95 interval is wide for that reason. The product's median was 804 ms in the first run and 606 ms in the second, so compare arms within a run and never across runs.
- **Vectors.** The decision uses 2-dimensional vectors, as the plan asks. Production uses 1,536 dimensions and also writes two extra vector tables. With that size, free extraction saved 10.8% at the median.
- **Sensitivity cases.** They have 20 pairs and no cold runs. They were fixed before the ceiling was measured and do not change the decision.
- **Cold runs.** Ten pairs support a median and a range only. For free extraction, the time to prepare the chunks is subtracted.
- **Memory.** Resident memory is sampled every 10 ms, so a shorter peak can be missed. Free extraction holds its chunks in memory, which a real extractor would not.
- **Loader.** The TypeScript sources ran through the repository's tsx loader, not the production bundle.
- **Scope.** One machine, one filesystem and synthetic data. This is not a claim about the speed of the whole product.

## What a native extractor would have added

It would need a compiler and Clang 18 in the build, one binary per release platform, and a supervised child process with its own protocol, deadlines and restart rules. The measured ceiling does not pay for that.

Reopen the question only if production measurements show that extraction takes well over 30% of a request with real embedding latency. Try a TypeScript change first. For a faster search index, start with the database writes.

## Reproduce

The evidence is in `benchmarks/blood/search/`. `results.json` holds the manifests, fixture hashes, load averages and every number in the tables, and `results.jsonl.gz` holds the raw rows.

```bash
# Check the stored rows, tables and verdict. Needs no gate, compiler or network.
node --import tsx benchmarks/blood/search/run.mjs verify

# Measure again. Each takes about 11 minutes and runs alone. Add --publish to replace the stored files.
node scripts/gate-admitted.mjs chain:blood-search -- node --import tsx benchmarks/blood/search/run.mjs baseline
node scripts/gate-admitted.mjs chain:blood-search -- node --import tsx benchmarks/blood/search/run.mjs compare

# After publishing new runs, rebuild results.* and the tables above.
node --import tsx benchmarks/blood/search/report.mjs
```

| Identity | Value |
| --- | --- |
| Baseline run | `baseline-20261229T151154Z` |
| Ceiling run | `ceiling-20261229T152702Z` |
| Product sources | Unchanged since `02ec0da2b67904f049e658c1e5aebbb115058f0b`; hashes are in each manifest |
| Runtime | Node 22.22.0, SQLite 3.50.4, sqlite-vec 0.1.9, tsx 4.23.16 |
| Machine | Intel Core i7-13700KF, 24 logical CPUs, 63 GiB memory, Linux 7.0.0-44, ext4 |
| Build options | None: no compiler ran |
