plan-digest: 735033c72612e374a5316683e421482d92993c004a1c6aed76c097b891afa44c

## footnote: no blocking findings

I checked the revised prefilter and seven guard fixtures against the yield names in PRD WI-9; the existing `eventually()` contract in `tests/helpers/eventually.ts:33-75`; the affected loops in `anywhere-integrations.test.ts:175-179`, `delivery.test.ts:357-384`, `overdeck-bridge.test.ts:246-315`, and the CLI helpers; the wall-clock baseline rows; and lint-step inclusion in `scripts/run-lint-group.mjs:22-49` and `scripts/lint-changed.mjs:37-43,115-144`. The planned edits match those mechanisms.
