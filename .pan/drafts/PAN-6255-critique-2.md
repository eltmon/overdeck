plan-digest: 4f276ab62670c13905257bad9a2d621abb41e7e25405cfa01b9661ebccfd2997

## blocks-the-design: fallback publishes an incomplete key

PRD WI-1, line 86, falls back from `link` to `writeFile(path, key, { flag: 'wx' })`. The `wx` open creates the target before its write completes. Another caller can therefore read an empty or partial target, and a crash can leave an empty target permanently. PRD lines 78-85 make an empty file fail and accept any nonempty trimmed content; FR-1 and FR-5 (lines 43, 47) require a complete 43-character key shared by every concurrent caller. The eight-call test at line 100 exercises the hard-link path only. The smallest fix is to use an atomic publication method on the fallback filesystem too, or fail explicitly when hard links are unavailable; add a test that forces the fallback and races a reader with publication.

## blocks-the-design: parallel config writes can split the management key

PRD D4 says the dashboard and CLI can reach first use together, and WI-3 sends both through `writeCliproxyConfig` (PRD line 130). The existing writer reads a missing management key, independently generates one, writes it, then writes `config.yaml` in place (`src/lib/cliproxy-config-files.ts`, lines 98-124). Two writers can both read `null`, generate A and B, then finish with `management-key` holding B while `config.yaml` holds A. The new client-key lock does not serialize these writes, and `ensureCliproxyClientKey` checks only `access.api-keys` (PRD lines 185-189), so both calls may report success with broken management authentication. Serialize the complete config write across processes, or make management-key creation single-winner and verify that the final config matches it. Test concurrent first config writes, asserting both the client and management keys agree with the final files.

## sharpens-framing: legacy strip runs before the client cutover

WI-2 commits the legacy-key filter before WI-3 replaces the caller's token (PRD lines 103-111 and 126-158). The current caller still passes `CLIPROXY_AUTH_TOKEN` (`src/lib/cliproxy.ts`, lines 391-400), so WI-2's filter removes the sole generated client key even with empty `config.extra.yaml`; it also emits a warning claiming extra listed the key when it did not. The WI-2 verification runs only the builder test, whose token fixture is changed, so it misses this intermediate behavior. Move the filter into the WI-3 cutover commit, or change the caller and filter atomically, and verify the complete `writeCliproxyConfig` path at that boundary.

## sharpens-framing: empty-file instruction contradicts the chosen behavior

PRD D4 and WI-1 require an existing empty `client-key` to fail closed (lines 80-86). But D3 says `writeCliproxyConfig` creates the key when it is “missing or empty,” and WI-3's proposed `clientKeyPath` comment repeats “created ... when missing or empty” (lines 150-152). Remove “or empty” from those instructions so an implementer does not reintroduce in-place repair.
