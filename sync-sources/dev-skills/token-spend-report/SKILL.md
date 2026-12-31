---
name: token-spend-report
description: Regenerate Overdeck's public token spend report from the post-rebrand cost archive
triggers:
  - token spend report
  - regenerate spend report
  - update cost report
  - rebuild token report
  - cost history report
allowed-tools:
  - Bash
  - Read
  - Edit
---

# Token Spend Report

Use this skill when regenerating `docs/token-spend-report/index.html`, the public
Overdeck token spend report published at
`https://eltmon.github.io/overdeck/token-spend-report/`.

## Non-Negotiables

- Use `~/.overdeck/costs/events.jsonl` as the single report data source.
- Read in file order. The duplicate check for calls without IDs depends on
  the last matching row kept. Sort daily and monthly totals after aggregation.
- Run `pan cost backfill` first. Use dry-run first, then `pan cost backfill --write`
  when the dry-run summary is sane: look at `Cost`, and at the models under
  `Without a price`, which add calls and tokens but no dollars. `--write` is safe while the dashboard runs: it
  writes in paced batches, prints its expected duration before it writes, and can
  be rerun after an interruption without duplicating events.
- A line with `correction: 'late-usage'` adds tokens and cost to an earlier call, or takes them out again when they are below zero (PAN-7898). It is not a call.
- A line with `correction: 'cache-ttl'` is cost, not a call (PAN-7459): it adds the price
  difference of earlier requests and has zero tokens. Sum its `cost`; do not count it.
- Keep the per-harness coverage boundary from
  `docs/token-spend-report/coverage.json` visible in the report.
- Keep the archival note that the pre-rebrand era, Feb 2025 through Jun 2026
  with 734,117 calls and about $54k spend, was deliberately not imported.
- Do not combine with a legacy SQLite database or any pre-rebrand live cost file.
- Do not regenerate videos unless the user explicitly asks. Regenerate the live timelapse data (`timelapse/data.json`) on every report refresh.

## Pre-Flight

Read the existing report before editing:

```bash
sed -n '1,220p' docs/token-spend-report/index.html
```

Check the current coverage file when present:

```bash
test -f docs/token-spend-report/coverage.json && cat docs/token-spend-report/coverage.json
```

Preserve the report's existing dark visual system and charts unless the
user asks for a redesign. In particular, keep the monthly cost chart as a bar
chart with `borderRadius: 6` and `borderSkipped: false`, and label costs as pay-per-use equivalents.

## Backfill First

Run the catch-up command before extracting report numbers:

```bash
pan cost backfill
pan cost backfill --write
```

The dry-run should print per-source sessions scanned, would-import/imported
events, duplicates skipped, errors, and earliest/latest event timestamps. Treat
non-zero errors or surprising coverage gaps as something to investigate before
regenerating the HTML.

## Extract Data

Stream the log in file order from the repo root. By default the command
captures the current length for a fresh report. To check an existing snapshot,
set `REPORT_BYTES` to `canonicalEventsJsonl.bytes` from its `coverage.json`
if the log still has the same prefix. Never load the entire log into memory.

```bash
node --input-type=module <<'NODE'
import fs from 'node:fs';
import readline from 'node:readline';
const path = process.env.HOME + '/.overdeck/costs/events.jsonl';
const bytes = Number(process.env.REPORT_BYTES ?? fs.statSync(path).size);
const input = fs.createReadStream(path, { end: bytes - 1 });
const seen = new Set(), lastKept = new Map();
const total = { cost: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const skipped = { invalid: 0, repeatedId: 0, window: 0, cumulative: 0 };
for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
  if (!line) continue;
  let e;
  try { e = JSON.parse(line); } catch { skipped.invalid++; continue; }
  if (e.type && e.type !== 'cost') continue;
  if (!e.ts) { skipped.invalid++; continue; }
  const id = e.requestId || '';
  const cost = Number(e.cost || 0);
  // Corrections adjust prior usage and bypass the call filters.
  if (!e.correction) {
    if (id) {
      if (seen.has(id)) { skipped.repeatedId++; continue; }
      seen.add(id);
    } else {
      const key = [e.agentId, e.issueId, e.model, e.input, e.output, e.cacheRead, e.cacheWrite].map(String).join('|');
      const time = Date.parse(e.ts);
      const last = lastKept.get(key);
      if (last !== undefined && Math.abs(time - last) < 60000) { skipped.window++; continue; }
      lastKept.set(key, time);
    }
    // Exclude cumulative Codex counters. Keep named models without a price.
    if ((!e.model || e.model === 'unknown') && cost === 0) { skipped.cumulative++; continue; }
  }
  const calls = e.correction ? 0 : id.endsWith('#removed') ? -1 : 1;
  const raw = Number(e.input || 0), cacheRead = Number(e.cacheRead || 0);
  const uncached = id.startsWith('codex:') ? Math.max(0, raw - cacheRead) : raw;
  const output = Number(e.output || 0), cacheWrite = Number(e.cacheWrite || 0);
  total.cost += cost;
  total.calls += calls;
  total.input += uncached;
  total.output += output;
  total.cacheRead += cacheRead;
  total.cacheWrite += cacheWrite;
}
const tokens = total.input + total.output + total.cacheRead + total.cacheWrite;
console.log({ bytes, skipped, total, tokens });
NODE
```

Use the same filtered rows and adjusted fields for each breakdown. Round costs
only after summing. Preserve these keys in `reportData`:

- `models`: top 10 by cost, with calls and token totals.
- `providers` and `sessionTypes`: costs and calls by provider and session type.
- `monthly` and `daily`: costs by UTC month and date, sorted chronologically.
- `topIssues`: top 15 by cost, with calls. The page computes cost per call.

Fetch issue titles from the Overdeck repo when useful:

```bash
gh issue view <number> --repo eltmon/overdeck --json title --jq '.title'
```

Use descriptive placeholders for `UNKNOWN`, test issues, or non-GitHub IDs.

## Update HTML

Edit `docs/token-spend-report/index.html`:

- Update the date range and summary from the extracted totals.
- Replace the full `reportData` object, preserving the variable name.
- Keep the summary and monthly chart first. Omit unmeasured savings and feature claims.
- Keep coverage dates and the source in the expandable methodology near the end.
- Keep the archival note stating the pre-rebrand era was deliberately not imported.
- Do not claim continuity with the old $54k figure.

Update `docs/token-spend-report/coverage.json` with the byte count, scan results,
duplicate counts, corrections and any errors. Keep prior runs. Update the
snapshot dates, totals and explorer ref in `reference/token-spend-report.mdx`
to match the embedded report.

If updating `fileGrowth`, use true git tree snapshots, not per-commit churn:

```bash
git log --format="%ad %H" --date=short --reverse \
  | awk '{ last[$1]=$2 } END { for (d in last) print d, last[d] }' | sort \
  | while read -r day hash; do
      echo "{\"date\":\"$day\",\"files\":$(git ls-tree -r --name-only "$hash" | wc -l)}"
    done | paste -sd, - | sed 's/^/const fileGrowth = [/; s/$/];/'
```

Do not add a running-max smoothing pass. Repository file count is allowed to go
down when files are deleted.

## Verify

Run the report data parse check:

```bash
node -e "const html=require('fs').readFileSync('docs/token-spend-report/index.html','utf8');const m=html.match(/reportData\s*=\s*(\{[\s\S]*?\});/);JSON.parse(JSON.stringify(eval('('+m[1]+')')));console.log('reportData parses')"
```

Confirm the required honesty language is present:

```bash
grep -c "deliberately not imported\\|734,117\\|~/.overdeck/costs/events.jsonl" docs/token-spend-report/index.html
```

For visual verification, serve the repo and inspect the page with an isolated
browser profile:

```bash
python3 -m http.server 8765
```

Open `http://localhost:8765/docs/token-spend-report/`, check every chart, and
confirm there are no console errors.

## Codebase Timelapse Data

Use only the `@overdeck/timelapse` explorer. Check that scrolling it into view
starts playback without a click and reduced motion leaves it paused.
Keep the archived video for offline comparison only. Regenerate the snapshot on every report
refresh:

```bash
git fetch origin main
node scripts/token-report/build-timelapse.mjs --ref origin/main
```

It builds the package, reads `origin/main`'s first-parent history, and writes
`docs/token-spend-report/timelapse/data.json` (packed) and
`docs/token-spend-report/timelapse/player.js` (the IIFE bundle). Commit both.

- `docs/token-spend-report/gource-captions.txt` feeds both the video's
  captions and the player's milestones, one `<epoch-seconds>|<label>` per line.
- Authors are names only. The script shows `Edward Becker`, `eltmon` and
  `exe.dev user` as `Eltmon`, as the video does, and the agent bot's
  pre-rename name as `overdeck-agent[bot]`.
- It excludes `node_modules/`, `dist/`, `build/`, `coverage/`, `.tmp/`,
  `*.min.js`, `*.map` and its own `docs/token-spend-report/timelapse/` output.
- After a change to `packages/timelapse/`, rebuild `player.js` at the
  snapshot's own ref so `data.json` stays byte-identical:
  `node scripts/token-report/build-timelapse.mjs --ref "$(node -p "require('./docs/token-spend-report/timelapse/data.json').meta.ref")"`.
- Compare the live view with the video:
  `node scripts/token-report/compare-timelapse.mjs --out <dir>   # video | live side by side at 10/50/95% and a caption shot; needs ffmpeg`.
- It exits 1 when the replayed history does not end at the ref's tree, when
  gzipped `data.json` exceeds 3,000,000 bytes or `player.js` exceeds 150,000
  bytes, or when an unmapped author alias or an email-shaped string remains.
- The same ref writes the same bytes. Rerun it at the `meta.ref` inside
  `data.json` to confirm a committed snapshot is current: `git status
  --porcelain docs/token-spend-report/timelapse/` must stay empty.

After a change to `packages/timelapse/`, rerun the script so `player.js` is not
stale. To check the player, run the frame-rate measurement and the screenshots:

```bash
node scripts/token-report/measure-timelapse-fps.mjs   # full history at 1x; bar: 55 fps average
node scripts/token-report/shoot-timelapse.mjs --out <dir>   # 25/60/100% at 1280x720 and 390x844
```

## Publish

Do not publish manually. The GitHub Pages workflow in
`.github/workflows/pages.yml` publishes only `docs/token-spend-report/` after
merge to `main`.

The workflow stamps its own staged copy with a `build-sha` meta tag at
publish time. Never add that tag to `docs/token-spend-report/index.html`
yourself: the workflow's staging step fails if it finds one already there.
If a publish still fails, the workflow opens or comments on the tracking
issue titled `Token spend report: GitHub Pages deploy failed`.
