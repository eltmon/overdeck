plan-digest: c1d219a7a341aac8a8e6c8e0294e165a6c11982eb1ed771da6aa4ae27bc77c97

## blocks-the-design: Recheck reads the replacement command

The PRD's WI-2 step 1 derives `ci-before.txt` from the working tree's `test:playwright` value with `.split(' ').slice(2)` ([PAN-6567.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6567/.pan/drafts/PAN-6567.md), lines 204–206). Step 3 replaces that value with `node scripts/run-playwright-ci.mjs` (line 212), yet step 7 orders the same derivation after every later main merge (line 223). I reran the derivation against the replacement value: `node -e "const s='node scripts/run-playwright-ci.mjs'; console.log(JSON.stringify(s.split(' ').slice(2)))"` prints `[]`. A later recheck therefore loses the old CI list and cannot prove FR-1 or AC-2. Change step 7 to derive the expected list from the current `origin/main` version of `package.json` after each merge, rather than from the branch's replaced script line, and compare that list with the runner's selection.

## sharpens-framing: Marker position disagrees with the documentation

FR-3 accepts a valid marker on any line and explicitly reports its line number ([PAN-6567.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6567/.pan/drafts/PAN-6567.md), lines 108–113). WI-5 tells contributors the marker must be the spec's *first line* (lines 281–294); the proposed contract-gate hint says the same (line 268). Under the specified parser, a marker buried later in a spec silently excludes it from CI, contrary to that guidance. Make FR-3 require the first line for a valid marker, reject later candidates, and add a fixture test for a later-line marker; alternatively, change the guidance to allow any line.
