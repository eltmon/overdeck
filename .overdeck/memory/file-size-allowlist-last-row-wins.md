---
type: project
description: The file-size guard uses the last allowlist row for a file, so a main
  merge can lower your allowance; agents cannot raise rows, so shrink the file
created: 2026-12-18
updated: 2026-12-18
---

scripts/lint-file-size.sh reads scripts/file-size-allowlist.txt into a map keyed by path. A later row for the same file overwrites an earlier one, so the last row is the allowance, not the highest. When a merge of origin/main brings a newer, lower row for a file you also grew, the guard fails on your branch even though your change did not move. scripts/guard-allowlist-raise.sh runs at pre-push and refuses any ceiling raise by an agent; OVERDECK_OPERATOR_PUSH=1 is for the operator only.

**Why:** a push blocked right after a clean merge looks like your change broke the ratchet. It did not: the base moved under your row.

**How to apply:** after merging origin/main, run bash scripts/lint-file-size.sh before you push. If a file is over its allowance, shrink it: move your issue's code into a sibling module. Do not add a higher row. When the allowlist itself conflicts in a merge, keep both sides' rows and change no numbers.
