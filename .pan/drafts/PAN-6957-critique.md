plan-digest: fce34e8c90996457981310b3c9d7bf9cfdc04977abd5cb8d8f74fbb0d14370ca

## blocks-the-design: Directory deletion leaves owner bindings

WI-3 adds `integration_state_owners` to `INTEGRATION_SCHEMA` (`.pan/drafts/PAN-6957.md:181-193`), but `/delete-account` empties only `ACCOUNT_TABLES` (`services/connect/src/directory.ts:349-357`), whose list omits the new table (`services/connect/src/account-view.ts:14-32`). An account deletion would leave browser hashes in its Durable Object, contrary to that endpoint's every-table deletion contract. The existing schema inventory test compares `ACCOUNT_TABLES` with every table in `INTEGRATION_SCHEMA` (`tests/unit/services/connect/account-view.test.ts:60-63`), so it would also fail in CI; WI-3 does not run it. Add the table to `ACCOUNT_TABLES`, extend the `/delete-account` assertion in `integration-account.test.ts`, and run `account-view.test.ts` in WI-3.

## blocks-the-design: Account deletion retains connect codes

WI-1 creates `connect_codes` with `user_id`, `github_login`, and the raw client state (`.pan/drafts/PAN-6957.md:125-136`), but plans only an hourly expiry purge (`.pan/drafts/PAN-6957.md:150`). The account deletion batch explicitly deletes `gateway_codes` but does not know about `connect_codes` (`services/account/src/deletion.ts:88-96`); its existing test proves this immediate cleanup for gateway codes (`tests/unit/services/account/deletion.test.ts:81-92`). A deleted account's identifying code rows would therefore remain until the next cron purge. Add `DELETE FROM connect_codes WHERE user_id = ?` to `requestDeletion`, and extend `deletion.test.ts` to show that it removes only the deleted user's connect codes.
