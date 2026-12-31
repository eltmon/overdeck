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

## The run

2026-12-30, 21:23 to 21:48 UTC, on the test Workers from commit `d44f8581531`. All payments ran on Creem's own test pages in a
headless browser with Creem's test cards; no captcha came up. The products and the webhook came from
`creem-setup.ts --mode test --daily --install-secret`; a second run changed nothing. Each block below shows the output of
`billing-live-check.ts agree`. Each Account card was read in a fresh browser from a dashboard with its own `OVERDECK_HOME`.
The test copy has no relay key, so an allowed relay request answers `turn_unavailable` (D-5).

| # | Case | Result | Real or synthetic |
| --- | --- | --- | --- |
| 1 | Buy all six | passed | real |
| 2 | Add and remove the relay | passed | real |
| 3 | Declined card | passed | real |
| 4 | Failed renewal, 7 days | passed | **synthetic** event and time, on real purchases |
| 5 | Cancel, buy again | passed; one store setting to change, see below | real |
| 6 | Refund, then End plan | passed | real |
| 7 | Last founding place | passed | real checkouts, 497 seeded places |
| 8 | Twice, late, wrong order | passed | real events sent again; one with a new id |
| 9 | Delete the account | passed | real |

### What we learned about Creem

- **A customer cannot change the card in the test portal.** Every card is refused, also the good one ("We couldn't save your
  card"). The page starts the change at `/api/test/customer-portal/…`, but confirms it at `/api/customer-portal/…`, and that
  answers `success: false`. So a real failed renewal could not be made. Whether the live portal can change a card is on the
  go-live list (PAN-8223).
- **The portal cancels at once.** It says "Your access has ended", while our terms and our page keep the plan until the end
  of the paid time. We apply the terms. Creem's page says that this depends on the store's settings; the setting is on the
  go-live list (PAN-8223).
- Creem gives each webhook its own event ids. The largest event had 2,777 bytes; the limit is 64 KiB. Every event arrived
  within one second.
- `past_due` or `unpaid` after the first failed renewal: not seen. Creem's docs name `past_due` for the failed payment and
  `unpaid` for after the failed collection, which is what the code does.
- The portal answers at `/v1/customers/billing`.

### Case 1: buy all six (real)

Card 4111 1111 1111 1111. Checkout totals: monthly $10.00 (21:33), monthly with the relay $13.00 (21:28), annual $96.00
(21:28), annual with the relay $126.00 (21:28), founding $60.00 (21:29), founding with the relay $90.00 (21:29). Tax was
$0.00 for the made-up address in Oregon. `subscription.paid` came first, then `checkout.completed`.

Monthly (buyer 8):

```text
ok     page: Anywhere
ok     /v1/me: plan anywhere, relay false
ok     pan account status: plan anywhere, relay false, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: included
ok     MCP host name: 403 relay_addon_required
```

Monthly with the relay (buyer 3):

```text
ok     page: Anywhere with the relay
ok     /v1/me: plan anywhere, relay true
ok     pan account status: plan anywhere, relay true, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: included, a request answers turn_unavailable
ok     inbox: included
ok     MCP host name: given
```

Annual (buyer 4):

```text
ok     page: Anywhere
ok     /v1/me: plan anywhere, relay false
ok     pan account status: plan anywhere, relay false, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: included
ok     MCP host name: 403 relay_addon_required
```

Annual with the relay (buyer 2):

```text
ok     page: Anywhere with the relay
ok     /v1/me: plan anywhere, relay true
ok     pan account status: plan anywhere, relay true, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: included, a request answers turn_unavailable
ok     inbox: included
ok     MCP host name: given
```

Founding (buyer 5):

```text
ok     page: Anywhere
ok     /v1/me: plan anywhere, relay false
ok     pan account status: plan anywhere, relay false, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: included
ok     MCP host name: 403 relay_addon_required
```

Founding with the relay (buyer 6):

```text
ok     page: Anywhere with the relay
ok     /v1/me: plan anywhere, relay true
ok     pan account status: plan anywhere, relay true, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: included, a request answers turn_unavailable
ok     inbox: included
ok     MCP host name: given
```

**Account card** (21:45:27 UTC): "Account Signed in as pan-8156-buyer-6 Plan Anywhere with the relay Relay 0.0 of 50 GB relay traffic this month · Resets on 2027-01-01 (UTC) Manage account"

### Case 2: add and remove the relay (real)

21:30, a few minutes after the purchase. Adding it to an annual plan (buyer 4) charged $30.00 at once. Removing it (buyer 2)
refunded $30.00 at once. Creem sent `subscription.update` for both, then `subscription.paid` or `refund.created`. The page
showed the new plan within 5 seconds. Buyer 2 afterwards:

```text
ok     page: Anywhere
ok     /v1/me: plan anywhere, relay false
ok     pan account status: plan anywhere, relay false, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: included
ok     MCP host name: 403 relay_addon_required
```

**Account card** (21:44:42 UTC): "Account Signed in as pan-8156-buyer-2 Plan Anywhere Relay Not included in your plan Manage account"

### Case 3: declined card (real)

21:29, card 4507 9900 0000 0028. Creem's page said "Payment declined. Please try another card or payment method." No event
came. Buyer 7 stays free:

```text
ok     page: Free account
ok     /v1/me: plan free, relay false
ok     pan account status: plan free, relay false, inbox false, machines 3
ok     machine limit: 3
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: not included
ok     MCP host name: 403 relay_addon_required
```

**Account card** (21:46:07 UTC): "Account Signed in as pan-8156-buyer-7 Plan Free account Relay Not included in your plan Manage account See plans"

### Case 4: failed renewal (synthetic)

`subscription.past_due` was made from the buyer's recorded `subscription.paid`: new id, new time, status `past_due`, no
`last_transaction`. `shift` moved the paid time back. Buyer 3 (monthly with the relay) had a machine that stayed connected
the whole time; buyer 6 (founding with the relay) ran the same steps for the cards.

**Day 6**, 21:35. The page says "Your last payment failed. Creem is retrying it; update your card in Manage billing."

```text
ok     page: Anywhere with the relay
ok     /v1/me: plan anywhere, relay true
ok     pan account status: plan anywhere, relay true, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: included, a request answers turn_unavailable
ok     inbox: included
ok     MCP host name: given
```

**Account card** (21:46:34 UTC): "Account Signed in as pan-8156-buyer-6 Plan Anywhere with the relay Relay 0.0 of 50 GB relay traffic this month · Resets on 2027-01-01 (UTC) Manage account"

**Day 8**, 21:36. The page says "Your Anywhere plan ended on 2026-12-29."

```text
ok     page: Free account
ok     /v1/me: plan free, relay false
ok     pan account status: plan free, relay false, inbox false, machines 3
ok     machine limit: 3
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: not included
ok     MCP host name: 403 relay_addon_required
```

**Account card** (21:45:27 UTC): "Account Signed in as pan-8156-buyer-3 Plan Free account Relay Not included in your plan Your Anywhere plan ended on 2026-12-29. Manage account Manage billing See plans"

**The connected machine of buyer 3.** Nothing was sent to it. The directory noticed the ended plan 54 seconds after day 8
began and closed the connection. The machine connected again and was refused the relay and the inbox:

```text
21:35:16 welcome: relayAllowed true, inboxAllowed true, maxMachines unlimited
21:35:16 refused: turn_unavailable
21:35:16 inbox-create: created
21:37:15 closed by the directory: 1012 plan changed
21:37:17 welcome: relayAllowed false, inboxAllowed false, maxMachines 3
21:37:17 refused: relay_not_allowed
21:37:18 refused: plan_required
```

### Case 5: cancel, buy again (real)

21:33: buyer 5 cancelled the founding plan in the portal. Creem sent `subscription.canceled` at once. Our page: "Cancelled. Ends
on 2027-12-30. A new plan starts and is charged today." The plan stayed. 21:34: buyer 5 bought annual, and the page showed it.

```text
ok     page: Anywhere
ok     /v1/me: plan anywhere, relay false
ok     pan account status: plan anywhere, relay false, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: included
ok     MCP host name: 403 relay_addon_required
```

**Account card** (21:46:05 UTC): "Account Signed in as pan-8156-buyer-5 Plan Anywhere Relay Not included in your plan Manage account"

Buyer 1, cancelled at once through Creem's API, did not buy again and keeps the plan to the end of the paid time:

```text
ok     page: Anywhere
ok     /v1/me: plan anywhere, relay false
ok     pan account status: plan anywhere, relay false, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: included
ok     MCP host name: 403 relay_addon_required
```

**Account card** (21:45:27 UTC): "Account Signed in as pan-8156-buyer-1 Plan Anywhere Relay Not included in your plan Manage account"

A cancel for the end of the period (buyer 2, through Creem's API) sent `subscription.scheduled_cancel`; the page then says
"You can resume it in Manage billing."

### Case 6: refund, then End plan (real)

21:34: both payments of buyer 4 ($96.00 and $30.00) refunded in full with the test key, through Creem's API in place of its
command line tool. Creem sent `refund.created` twice and the plan did not change. **End plan** on the admin page then ended
it at once, and Creem says `canceled`.

```text
ok     page: Free account
ok     /v1/me: plan free, relay false
ok     pan account status: plan free, relay false, inbox false, machines 3
ok     machine limit: 3
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: not included
ok     MCP host name: 403 relay_addon_required
```

**Account card** (21:44:42 UTC): "Account Signed in as pan-8156-buyer-4 Plan Free account Relay Not included in your plan Your Anywhere plan ended on 2026-12-30. Manage account Manage billing See plans"

### Case 7: the last founding place (real checkouts)

21:40: 2 places sold and 497 seeded left one. Buyers 9 and 10 pressed Subscribe at the same moment. Buyer 9 reached Creem at
$60.00. Buyer 10 got "The founding price is no longer available." While buyer 9 paid, and after it, the page of buyer 11
showed no founding price.

Buyer 9:

```text
ok     page: Anywhere
ok     /v1/me: plan anywhere, relay false
ok     pan account status: plan anywhere, relay false, inbox true, machines unlimited
ok     machine limit: unlimited
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: included
ok     MCP host name: 403 relay_addon_required
```

**Account card** (21:46:51 UTC): "Account Signed in as pan-8156-buyer-9 Plan Anywhere Relay Not included in your plan Manage account"

Buyer 10:

```text
ok     page: Free account
ok     /v1/me: plan free, relay false
ok     pan account status: plan free, relay false, inbox false, machines 3
ok     machine limit: 3
ok     relay: not included, a request answers relay_not_allowed
ok     inbox: not included
ok     MCP host name: 403 relay_addon_required
```

**Account card** (21:46:47 UTC): "Account Signed in as pan-8156-buyer-10 Plan Free account Relay Not included in your plan Manage account See plans"

Found here: the page said "1 founding places left". Fixed in this item.

### Case 8: twice, late, wrong order (real events sent again)

21:37: a `subscription.paid` twice (the second answered `duplicate`); the five events of buyer 2 again in reverse order, with
ids that the service had not seen; and the first of them once more with a new id. Buyer 2 kept "Anywhere without the relay,
cancelled for the end of the period", as in case 2, and buyer 8 kept the monthly plan, as in case 1.
`billing-recorded-events.test.ts` does the same with 17 masked events.

### Case 9: delete the account (real)

21:40: buyer 8 deleted the account on the page. Creem says `canceled` since 21:40:11. Every place refuses the sign-in, so
`agree` has nothing to compare:

```text
FAILED page: no plan on the page (200)
FAILED /v1/me: plan undefined, relay undefined
FAILED pan account status: plan null, relay null, inbox null, machines unlimited
FAILED machine limit: Unexpected server response: 401
FAILED relay: Unexpected server response: 401
FAILED inbox: Unexpected server response: 401
FAILED MCP host name: 401 invalid_token
```

**Account card** (21:47:30 UTC): "Account Signed in as pan-8156-buyer-8 Plan Shows when overdeck.ai is reachable Relay Shows when this machine is connected to the directory overdeck.ai rejected this machine's sign-in. Manage account Sign in"

The account and its devices were gone at once. Creem's own `subscription.canceled` came 0.3 seconds later and wrote one
payment record again; the hourly cleanup drops such records. Checked at 22:02, after the
22:00 run: the record was gone.

## Legal texts

Compared with the code on 2026-12-30. No sentence has to change; only the proof rows P90 and P91 in
`docs/legal/EVIDENCE.md` got the new columns and the new question to Creem. The part of P90, P91 and T18 that depends on
Creem's real answers was compared again with the recorded events after the run.

**One gap for the operator to decide.** Every event that Creem sends us carries the buyer's name, e-mail address and country.
No code reads, stores or logs them, so P90 to P92 are true as they stand, but they do not say that we receive this. No event
carries card data, an address or a phone number. A sentence for P90 is proposed in the rollout issue, PAN-8223; `privacy.md` is unchanged.

| Block | What it says | Proof in the code | Matches |
| --- | --- | --- | --- |
| P90 | Creem gets the account id and the checkout id; we get no card data | `billing/actions.ts` sends `overdeck_user_id`, `overdeck_checkout_id`, `request_id`; `checkoutStatus` sends only Creem's own checkout id; the recorded events have no card field | yes; see the gap above |
| P91 | We keep Creem's ids, the plan, its state and dates | Migrations 0004 and 0017; the two new columns are dates; the row left by case 9 shows every field | yes |
| P92 | Used to give the plan and to cancel it | `billing/access.ts`, `billing/cancel.ts` | yes |
| P122 | Kept until the account is deleted; unpaid checkout 7 days; event ids 30 days | `RETENTION` in `maintenance.ts` is unchanged | yes |
| P126, P127 | Deletion cancels at Creem and tries again every hour | `deletion.ts`, `runPendingCancels` in the hourly run | yes; case 9 shows it |
| T17 | Creem sells the plan and shows the price before the payment | the checkout is Creem's own page | yes; case 1 shows it |
| T18 | After a cancel the plan runs to the end of the paid time | `PAID_STATUSES` holds `canceled` and `scheduled_cancel` | yes; case 5 shows it |
| T19 | Deleting the account cancels at once, no automatic refund | `cancelForUser`; no code calls Creem's refund | yes |
