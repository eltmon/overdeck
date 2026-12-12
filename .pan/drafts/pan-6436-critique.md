plan-digest: 1bbc7a7397dcf56fb98b9a3198cb0def499e78a72cca6f2777db43cb2391e3e0

## blocks-the-design: Numeric named parameters become NULL

The proposed `NAMED_PARAM_RE` in `/home/eltmon/Projects/overdeck/workspaces/feature-pan-6436/.pan/drafts/pan-6436.md`, line 793, requires an ASCII letter or underscore after `:`, `@`, or `$`. The current normalizer in `/home/eltmon/Projects/overdeck/workspaces/feature-pan-6436/src/lib/database/driver.ts`, lines 128-152, accepts numeric names. I reproduced this with Node's SQLite driver: `SELECT :1 AS value` bound to `{ ':1': 42 }` returns `42`; the proposed map has no `:1`, drops the record key, and binding `{}` returns `NULL`. This silently changes query results. Extend the extractor to recognize SQLite's numeric named parameters and add a regression test for both prefixed `':1'` and bare `'1'` record keys.

## sharpens-framing: Measure the function named by the latency target

NFR-1 in `/home/eltmon/Projects/overdeck/workspaces/feature-pan-6436/.pan/drafts/pan-6436.md`, line 83, requires `getConversationLedgerCosts()` to run in under 50 ms, but the timing checkpoint at line 378 times only `COST_SESSION_ROLLUP_READ_SQL`. The planned function also checks installation state and converts rows into a map (lines 312-365); the existing map conversion is visible in `/home/eltmon/Projects/overdeck/workspaces/feature-pan-6436/src/lib/overdeck/conversation-ledger-costs.ts`, lines 16-35. A query-only median can pass while the function misses its target. Time five calls to the complete function against the populated scratch copy after installation, and record that median; keep query-only timing as optional diagnostic data.

## footnote: Page-cache sizes are smaller than their MiB labels

FR-4 in `/home/eltmon/Projects/overdeck/workspaces/feature-pan-6436/.pan/drafts/pan-6436.md`, lines 73-77, uses SQLite negative `cache_size` values in KiB, while the draft calls `-64000` and `-16000` 64 MiB and 16 MiB. They are 62.5 MiB and 15.625 MiB. Use `-65536` and `-16384` if those exact MiB sizes matter, or label the planned values accurately.
