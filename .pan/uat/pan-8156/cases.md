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

## Legal texts

Compared with the code on 2026-12-30. No sentence has to change; only the proof rows P90 and P91 in
`docs/legal/EVIDENCE.md` got the new columns and the new question to Creem. The part of P90, P91 and T18 that depends on
Creem's real answers is compared again with the recorded events.

| Block | What it says | Proof in the code | Matches |
| --- | --- | --- | --- |
| P90 | Creem gets the account id and the checkout id | `billing/actions.ts` sends `overdeck_user_id`, `overdeck_checkout_id`, `request_id`; `checkoutStatus` sends only Creem's own checkout id | yes |
| P91 | We keep Creem's ids, the plan, its state and dates | Migrations 0004 and 0017; the two new columns are dates | yes |
| P92 | Used to give the plan and to cancel it | `billing/access.ts`, `billing/cancel.ts` | yes |
| P122 | Kept until the account is deleted; unpaid checkout 7 days; event ids 30 days | `RETENTION` in `maintenance.ts` is unchanged | yes |
| P126, P127 | Deletion cancels at Creem and tries again every hour | `deletion.ts`, `runPendingCancels` in the hourly run | yes; case 9 shows it |
| T17 | Creem sells the plan and shows the price before the payment | the checkout is Creem's own page | yes; case 1 shows it |
| T18 | After a cancel the plan runs to the end of the paid time | `PAID_STATUSES` holds `canceled` and `scheduled_cancel` | yes; case 5 shows it |
| T19 | Deleting the account cancels at once, no automatic refund | `cancelForUser`; no code calls Creem's refund | yes |
