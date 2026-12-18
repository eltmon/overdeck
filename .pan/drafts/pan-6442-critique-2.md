plan-digest: 9345b915c208d986fbad3d42ffdff516f0bbb8642aa6b654599209028937ff74

## blocks-the-design: truncate and regrow loses transcript events

The PRD's Decision 5 and work items 2–4 tail whenever the inode matches and the current size exceeds the recorded size. `streamCompleteLines` starts exactly at that offset (`src/lib/costs/transcript-line-stream.ts:41-53`). A writer can truncate a file and rewrite it on the same inode between sweeps: a saved `(inode=7, size=100, byte_offset=100)` followed by a rewritten 120-byte file satisfies the proposed predicate, so bytes 0–99 and their new cost events are never read. The same case applies to Claude, pi and ACP. Require evidence that the bytes before the cursor are unchanged, such as a stored fingerprint of a boundary window checked before tailing; otherwise read from byte 0. Add a same-inode truncate-and-regrow test for each tailed format.

## blocks-the-design: replacement bypasses full-file caches

The PRD's work items 5, 6 and 8 store `inode` for Prime Agent, Codex and oh-my-pi, but explicitly skip on `(mtimeMs, size)` alone. The current Codex predicate is `lookupSkipVerdict(file, stat.mtimeMs, stat.size)` (`src/lib/costs/codex-collector.ts:101-104`); the new Prime and oh-my-pi predicates copy that behavior. Replacing one of these files with a different inode while preserving its mtime and size will skip the new content, despite Decision 5 and the new stored inode. Use the proposed `resolveIncrementalOffset(...).unchanged` check for all three caches, then always parse from byte 0 on a miss. Test same-size, same-mtime inode replacement for each format.

## blocks-the-design: GitLab MR reads can select another host

A GitLab MR listing row has `web_url`, and `readGitLabMrFacts` receives that row (`src/lib/cloister/pr-facts.ts:686-707`). Its current `parseGitLabProjectPath` discards the URL's host (`src/lib/cloister/pr-facts.ts:478-483`). The PRD's Decision 12 then makes `tryGitLabSlugApi` choose `GITLAB_HOST`, the glab default, or gitlab.com without checking the row URL. If the row belongs to a different GitLab host and that default host has the same project slug and MR iid, the direct request can succeed and supply another MR's approval, pipeline and merge state to `gitLabFacts` (`src/lib/cloister/pr-facts.ts:495-529`). Carry the MR URL's host into the direct reader and bind the request to that host; use the fallback when the host cannot be established. Test a row whose URL host differs from the configured default.
