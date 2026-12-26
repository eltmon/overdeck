# PAN-7326: where the time goes between start and merge

Measured 2026-12-24 from data that existed: `events` in `overdeck.db` (journal entries, planning and agent events; kept for 7 days), agent and conversation transcripts, and GitHub. Period: first pull requests of issues merged 2026-12-19 to 2026-12-24. The normal way: 115 issues with a planner and a work agent. In a conversation: 66 of 118 issues; the other 52 have no linked conversation with a transcript record on the issue branch.

## Summary (minutes)

| Step | Normal way: median | mean | p90 | In a conversation: median | mean | p90 |
| --- | --- | --- | --- | --- | --- | --- |
| Planning (planner session) | 17.5 | 19.3 | 27.9 | none | none | none |
| Hand-over from plan to work agent | 0.6 | 11.9 | 2.4 | none | none | none |
| **Building, until the pull request is open** | 59.1 | 72.9 | 144.1 | 26.2 | 82.1 | 50.0 |
| — a model working | 14.8 | 18.8 | 39.9 | 10.9 | 13.1 | 25.0 |
| — other tools (read, edit, git) | 4.1 | 5.4 | 11.0 | 1.1 | 2.5 | 5.1 |
| — a local gate waiting or running | 28.3 | 41.2 | 82.7 | 7.7 | 14.2 | 20.3 |
| — standing still or sleeping | 0.2 | 8.6 | 20.0 | 0.0 | 52.3 | 3.5 |
| **Pull request open until merged** | 29.3 | 46.7 | 89.5 | 28.6 | 42.3 | 69.1 |
| — verification on this machine | 8.4 | 13.1 | 26.0 | 7.1 | 12.2 | 22.7 |
| — waiting for the reviewer to start | 0.4 | 0.5 | 0.9 | 0.3 | 0.4 | 0.7 |
| — the reviewer working | 8.6 | 10.4 | 18.3 | 9.6 | 11.5 | 20.3 |
| — the reviewer standing by | 0.0 | 3.6 | 11.0 | 0.1 | 3.6 | 11.5 |
| — changes after a red check or a verdict | 0.0 | 9.7 | 24.7 | 0.0 | 5.8 | 16.6 |
| — approved, waiting to merge | 7.5 | 9.8 | 18.1 | 6.7 | 9.1 | 17.6 |

Changed lines of code, tests and docs, median: 631 (normal way), 529 (conversation).

## Same size, both ways (median minutes of building)

| Changed lines (code, tests, docs) | Way | Issues | Building | Model working | Local gates | Open to merged |
| --- | --- | --- | --- | --- | --- | --- |
| 0-199 | normal | 25 | 23.2 | 4.8 | 14.2 | 24.1 |
| 0-199 | conversation | 11 | 8.3 | 3.4 | 4.0 | 22.7 |
| 200-599 | normal | 30 | 50.6 | 12.0 | 30.0 | 29.5 |
| 200-599 | conversation | 24 | 19.1 | 9.2 | 7.6 | 26.1 |
| 600-1499 | normal | 33 | 69.1 | 18.6 | 38.7 | 32.7 |
| 600-1499 | conversation | 16 | 32.5 | 15.4 | 10.5 | 36.6 |
| 1500 and more | normal | 27 | 100.3 | 23.8 | 47.9 | 53.5 |
| 1500 and more | conversation | 15 | 46.6 | 25.0 | 11.3 | 56.0 |

Gate runs per issue while building: lint 12.9 (normal) and 4.0 (conversation); Vitest 12.4 and 6.1; type-check 6.0 and 4.0; Playwright 4.8 and 1.0. One run takes about as long either way. The normal way runs more of them, because the work role lints and tests after every plan item.

## Plan items and gate time (normal way, median minutes)

| Changed lines | Plan items | Issues | Planning | Building | Local gates |
| --- | --- | --- | --- | --- | --- |
| 0-299 | 1-3 | 20 | 7.4 | 22.2 | 13.7 |
| 0-299 | 4-6 | 14 | 14.1 | 36.5 | 22.5 |
| 300-899 | 4-6 | 20 | 14.6 | 61.6 | 39.5 |
| 300-899 | 7 and more | 17 | 20.2 | 74.9 | 31.3 |
| 900 and more | 7 and more | 39 | 21.0 | 100.3 | 48.4 |

A plan with at most 3 items and at most 6 files: 13 issues, median 90 changed lines, p90 135.

## GitHub

First CI run of 22 pull requests of each kind: wall time 21.6 and 21.5 min; the longest wait of one job for a runner 5.1 and 6.6 min; the median job waited 1.5 and 2.8 min; the longest job ran 10.4 and 10.1 min. Last run of 20 pull requests of each kind: CI turned green after the approval in 11 of 20 (normal) and 18 of 20 (conversation).

## What the data does not support

- **"A new session reads the code again."** The work agent makes its first edit 1.3 min (median, p90 3.3) after it starts.
- **"One pull request of 2800 lines instead of five small ones."** A normal pull request carries a median of 1028 lines under `.pan/` (PRD, plan, task state). Its code, tests and docs are as large as a conversation's.
- **"Merge conflict rounds."** 0.6 min per issue on average.
- **"Hand-over between steps."** Median 0.6 min. The mean is 11.9 because 3 of 115 issues waited 64, 341 and 858 min.
- **"The start times may be moved by a resume."** `state.json` differs by more than 5 min from the first model activity in 1 of 115 issues. This table uses events and transcripts, not `state.json`.

## Method and limits

- Building starts at the work agent's first model activity. In a conversation it starts at the first transcript record on the issue branch, so work before the branch existed is missing. That changes little: 71 of 1041 foreground gate runs came earlier. Counting everything since the conversation's previous pull request (at most 4 hours back) moves the median building time from 26.2 to 27.0 min and local gates from 7.7 to 7.9.
- The 113 min of building in the issue text covers 28 pull requests; this table finds a median of 59 over 115 issues, and 59 for the 53 merged since 2026-12-23.
- Time is split without overlap. When several things run at once, the first of this list counts: model, other tool, gate, sleep, standing still.
- **Waiting for a gate slot and running the gate cannot be separated** from this data. For 605 foreground Vitest runs that print their own duration, 241 of 316 min were the tests themselves; the other 75 were the queue and the start.
- The conversation mean of building and of standing still is moved by a few conversations that paused for hours. Use the median.
- One issue can have several pull requests; only the first is counted.

## Normal way, newest 30 (minutes)

| Issue | PR | Lines | Plan | Hand-over | Model | Tools | Gates | Still | Verification | Review wait | Review | Reviewer waits | Rework | To merge |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| PAN-7175 | #7244 | 537 | 13 | 0 | 2 | 0 | 2 | 0 | 23 | 0 | 5 | 18 | 187 | 3 |
| PAN-7134 | #7246 | 6553 | 22 | 0 | 33 | 31 | 79 | 69 | 19 | 1 | 53 | 1 | 33 | 1 |
| PAN-7137 | #7267 | 3114 | 19 | 0 | 16 | 6 | 18 | 0 | 3 | 0 | 11 | 0 | 0 | 39 |
| PAN-7204 | #7241 | 5004 | 21 | 1 | 57 | 8 | 72 | 0 | 43 | 1 | 30 | 14 | 19 | 4 |
| PAN-7243 | #7258 | 174 | 7 | 0 | 2 | 0 | 8 | 0 | 3 | 0 | 9 | 0 | 0 | 5 |
| PAN-7208 | #7242 | 2605 | 24 | 1 | 16 | 7 | 27 | 74 | 29 | 0 | 18 | 0 | 18 | 11 |
| PAN-7239 | #7248 | 1007 | 21 | 0 | 3 | 1 | 8 | 4 | 26 | 0 | 0 | 0 | 2 | 18 |
| PAN-7200 | #7240 | 2453 | 21 | 1 | 19 | 2 | 119 | 0 | 9 | 0 | 6 | 13 | 0 | 5 |
| PAN-6087 | #7236 | 558 | 26 | 1 | 8 | 1 | 40 | 67 | 6 | 0 | 12 | 9 | 0 | 6 |
| PAN-7198 | #7235 | 5659 | 24 | 1 | 68 | 6 | 40 | 0 | 13 | 0 | 18 | 0 | 0 | 1 |
| PAN-7135 | #7232 | 2277 | 216 | 1 | 19 | 8 | 73 | 0 | 4 | 0 | 13 | 0 | 0 | 23 |
| PAN-7173 | #7228 | 326 | 12 | 0 | 5 | 3 | 57 | 0 | 14 | 0 | 16 | 0 | 0 | 7 |
| PAN-7195 | #7205 | 374 | 11 | 1 | 4 | 0 | 8 | 0 | 6 | 0 | 5 | 0 | 0 | 16 |
| PAN-7128 | #7166 | 6466 | 25 | 3 | 61 | 11 | 128 | 72 | 25 | 2 | 27 | 22 | 39 | 21 |
| PAN-7160 | #7172 | 3271 | 19 | 1 | 18 | 7 | 14 | 2 | 6 | 1 | 15 | 1 | 2 | 14 |
| PAN-7130 | #7154 | 1338 | 22 | 341 | 0 | 0 | 0 | 0 | 97 | 0 | 2 | 19 | 22 | 2 |
| PAN-7119 | #7153 | 3887 | 23 | 1 | 42 | 9 | 94 | 31 | 44 | 2 | 26 | 11 | 25 | 3 |
| PAN-7108 | #7142 | 4237 | 19 | 1 | 107 | 14 | 63 | 100 | 60 | 2 | 18 | 0 | 171 | 24 |
| PAN-7143 | #7150 | 1620 | 20 | 2 | 21 | 6 | 57 | 44 | 9 | 0 | 6 | 3 | 0 | 9 |
| PAN-7121 | #7149 | 1392 | 19 | 1 | 49 | 5 | 77 | 0 | 13 | 0 | 12 | 1 | 0 | 8 |
| PAN-7110 | #7127 | 8502 | 19 | 1 | 65 | 11 | 142 | 13 | 49 | 2 | 61 | 63 | 113 | 8 |
| PAN-7060 | #7129 | 1072 | 40 | 2 | 47 | 6 | 162 | 34 | 54 | 3 | 21 | 12 | 89 | 9 |
| PAN-7122 | #7132 | 184 | 10 | 1 | 5 | 2 | 25 | 1 | 35 | 0 | 5 | 0 | 0 | 8 |
| PAN-7088 | #7124 | 24 | 5 | 1 | 3 | 1 | 18 | 0 | 21 | 0 | 3 | 0 | 0 | 6 |
| PAN-7061 | #7120 | 663 | 20 | 2 | 35 | 7 | 83 | 0 | 15 | 0 | 25 | 0 | 0 | 6 |
| PAN-7074 | #7117 | 462 | 20 | 1 | 20 | 5 | 30 | 9 | 10 | 1 | 20 | 0 | 27 | 11 |
| PAN-7099 | #7116 | 141 | 20 | 1 | 5 | 3 | 36 | 8 | 6 | 0 | 3 | 0 | 0 | 19 |
| PAN-7107 | #7114 | 221 | 11 | 1 | 8 | 5 | 26 | 3 | 9 | 1 | 14 | 0 | 0 | 6 |
| PAN-7105 | #7106 | 17 | 11 | 0 | 1 | 1 | 1 | 0 | 11 | 0 | 0 | 0 | 0 | 12 |
| PAN-6978 | #7104 | 433 | 13 | 0 | 25 | 4 | 30 | 0 | 4 | 0 | 5 | 0 | 0 | 21 |

## In a conversation, newest 30 (minutes)

| Issue | PR | Lines | Model | Tools | Gates | Still | Verification | Review wait | Review | Reviewer waits | Rework | To merge |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| PAN-7229 | #7312 | 27 | 2 | 4 | 8 | 0 | 4 | 0 | 10 | 8 | 0 | 6 |
| PAN-7302 | #7303 | 40 | 1 | 0 | 4 | 0 | 3 | 0 | 3 | 0 | 0 | 12 |
| PAN-7299 | #7301 | 24 | 0 | 0 | 0 | 0 | 4 | 0 | 3 | 0 | 0 | 18 |
| PAN-7283 | #7296 | 3927 | 20 | 0 | 7 | 0 | 9 | 1 | 14 | 0 | 2 | 12 |
| PAN-7238 | #7271 | 1276 | 21 | 3 | 5 | 0 | 16 | 1 | 18 | 0 | 3 | 17 |
| PAN-7253 | #7269 | 911 | 10 | 4 | 2 | 29 | 8 | 0 | 22 | 9 | 9 | 8 |
| PAN-7201 | #7224 | 2677 | 16 | 8 | 36 | 3 | 55 | 1 | 53 | 11 | 59 | 72 |
| PAN-7218 | #7226 | 998 | 19 | 0 | 4 | 2 | 19 | 0 | 19 | 3 | 1 | 35 |
| PAN-6396 | #7223 | 10282 | 26 | 2 | 19 | 0 | 16 | 1 | 27 | 0 | 8 | 17 |
| PAN-7178 | #7196 | 1904 | 27 | 12 | 5 | 0 | 18 | 0 | 16 | 4 | 6 | 11 |
| PAN-7199 | #7202 | 496 | 6 | 1 | 3 | 0 | 13 | 0 | 10 | 0 | 0 | 0 |
| PAN-7164 | #7170 | 1286 | 15 | 3 | 5 | 1 | 12 | 0 | 1 | 10 | 0 | 5 |
| PAN-7155 | #7157 | 506 | 12 | 7 | 4 | 0 | 20 | 0 | 0 | 0 | 0 | 8 |
| PAN-7146 | #7148 | 464 | 11 | 1 | 19 | 0 | 13 | 0 | 6 | 0 | 0 | 21 |
| PAN-7144 | #7145 | 968 | 9 | 8 | 9 | 0 | 49 | 1 | 9 | 19 | 14 | 4 |
| PAN-7109 | #7140 | 432 | 21 | 3 | 10 | 329 | 48 | 2 | 10 | 0 | 0 | 9 |
| PAN-7123 | #7131 | 912 | 14 | 1 | 15 | 9 | 25 | 1 | 13 | 0 | 0 | 9 |
| PAN-6979 | #7125 | 3921 | 57 | 13 | 200 | 2592 | 26 | 1 | 25 | 19 | 31 | 6 |
| PAN-6949 | #7064 | 10843 | 22 | 2 | 25 | 0 | 71 | 1 | 32 | 7 | 46 | 12 |
| PAN-6982 | #6999 | 536 | 18 | 1 | 24 | 0 | 14 | 1 | 13 | 0 | 18 | 12 |
| PAN-1999 | #6992 | 2439 | 25 | 3 | 114 | 1 | 4 | 0 | 9 | 0 | 0 | 10 |
| PAN-6395 | #6974 | 3249 | 26 | 2 | 23 | 0 | 7 | 1 | 17 | 0 | 25 | 16 |
| PAN-6944 | #6973 | 24086 | 11 | 0 | 0 | 451 | 7 | 1 | 19 | 0 | 16 | 7 |
| PAN-5263 | #6916 | 158 | 6 | 6 | 1 | 0 | 12 | 0 | 6 | 3 | 0 | 6 |
| PAN-6895 | #6910 | 148 | 4 | 0 | 8 | 0 | 5 | 0 | 6 | 5 | 0 | 7 |
| PAN-6884 | #6897 | 1164 | 10 | 1 | 22 | 0 | 32 | 0 | 0 | 0 | 0 | 23 |
| PAN-6900 | #6902 | 38 | 3 | 3 | 4 | 0 | 7 | 0 | 0 | 0 | 0 | 20 |
| PAN-6888 | #6892 | 467 | 7 | 5 | 8 | 0 | 19 | 0 | 0 | 0 | 0 | 6 |
| PAN-6875 | #6881 | 2065 | 26 | 1 | 11 | 0 | 23 | 0 | 11 | 27 | 50 | 1 |
| PAN-5868 | #6880 | 448 | 10 | 0 | 9 | 0 | 3 | 0 | 6 | 6 | 0 | 0 |
