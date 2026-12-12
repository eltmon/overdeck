plan-digest: 10179223a7df5458cbc6238bf8b8ed56f394d0e8c012fbb6ba54520f80762775

## blocks-the-design: Named bind parsing drops valid SQLite parameters

The PRD's driver-bind-fast-path code (`.pan/drafts/pan-6436.md`, lines 780–850) uses `/([:@$])([A-Za-z0-9_]+)/g` as its complete parameter map. This misses SQLite's valid non-ASCII names and truncates Tcl-style `$name::suffix` names. I reran the current adapter: `openDatabase(':memory:').prepare('SELECT @é AS value').get({ é: 42 })` and `.prepare('SELECT $name::suffix AS value').get({ '$name::suffix': 42 })` both return `{ value: 42 }`. Running the proposed regex against those SQL strings returns `[]` and `['$name', ':suffix']`, respectively. The proposed normalizer then drops the supplied keys, so both queries fail despite working today. The existing `sql.includes` bind behavior is at `src/lib/database/driver.ts:128-157`; the plan promises zero Drizzle/query-result regressions in NFR-2.

Smallest fix: derive the map from SQLite's prepared-statement parameter names when the driver exposes them, or parse SQLite's full named-parameter grammar, including non-ASCII names and `$name::suffix`. Add both working queries as regression tests before replacing the existing normalization.
