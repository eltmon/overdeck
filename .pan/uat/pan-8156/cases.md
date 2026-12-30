# PAN-8156: the billing cases in Creem's test mode

Every account here is made up and written by `scripts/anywhere/billing-live-check.ts`. No key, secret, token, e-mail
address or name of a person stands in this file.

## The operator's yes

- **Creem:** on 2026-12-30 the operator agreed to use the store "Overdeck" in test mode and to create our products there.
- **Cloudflare:** on 2026-12-30 (answer received 20:35 UTC, request od-79ce0a25) the operator answered "Yes, create it" to a
  question that listed: one D1 database (`overdeck-account-test`), two Workers (`overdeck-account-test`,
  `overdeck-connect-test`), two addresses with DNS record and certificate (`account-test.overdeck.ai`,
  `connect-test.overdeck.ai`), one hourly job, and no expected new cost.

## The test deployment

Created 2026-12-30, 20:37 to 20:40 UTC, from commit `84d883b8620`. The first upload of the account Worker had no
`DIRECTORY` binding, because Cloudflare refuses a binding to a Worker that does not exist (code 10061); then the connect
Worker, then the account Worker again with the binding. Afterwards the live Workers still had the version of 2026-12-29
and answered `/healthz` as before.
