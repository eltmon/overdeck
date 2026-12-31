# Vault service (`services/vault`, vault.overdeck.ai)

The hosted Session Vault ([PAN-4297](https://github.com/eltmon/overdeck/issues/4297); PRD `.pan/drafts/PAN-4297.md`): a Cloudflare Worker that keeps the encrypted objects and refs of one vault per overdeck.ai account. The machine side is the `overdeck://vault` backend of [SESSION-VAULT.md](SESSION-VAULT.md). The Worker is not deployed and has no address yet; [#8162](https://github.com/eltmon/overdeck/issues/8162) does both.

## What it is

- **It cannot read a vault.** Everything it receives is encrypted on the machine, and ref names are keyed hashes. It never receives the vault key, the passphrase or the recovery phrase.
- **One Durable Object per account** (`Vault`, SQLite storage), named by the account's `userId` (`VAULTS.idFromName(userId)`), decides everything. A request reaches only the object of its own token's account, so no route takes an account or vault as an address.
- **The Worker** checks the limits per address and per token, then the device token through the account service's `AccountRpc.verifyDevice` (service binding `ACCOUNT`). It touches the Durable Object and R2 only after that.
- Layout copies `services/connect`: own Bun workspace (`@overdeck/vault-service`), Web APIs only, only `src/index.ts` imports `cloudflare:workers`, typechecked by `npm run typecheck:vault`.
- A new stored field or time limit also changes the public privacy policy (`docs/legal/EVIDENCE.md`).

| File | Role |
| --- | --- |
| `src/index.ts` | Worker entry, the class `Vault`, whose RPC methods call `VaultHost`, and `VaultRpc` for the account service |
| `src/routes.ts`, `src/http.ts` | Sign-in, the checks of each request and the answers |
| `src/vault-host.ts` | One vault without `cloudflare:workers`, so unit tests run it over `node:sqlite` |
| `src/refs.ts` | Ref batches, their staged parts, and pulls |
| `src/objects.ts` | The object table: reserve, commit, and the release of uploads that never commit |
| `src/machines.ts` | The places of the machines that save |
| `src/request-budget.ts` | The request budget, pure |
| `src/wipe.ts`, `src/lapse.ts` | The paged deletion of the R2 objects, and the decision at the end of a lapse, pure |
| `src/meta.ts` | The one row of counts, budget and ids |
| `src/schema.ts` | `VAULT_SCHEMA`, the seven tables |
| `src/log.ts` | The only logger: route pattern and error type, never a token, id or size |
| `src/lib/vault/store/hosted-wire.ts` (repo root) | Every route shape, error code and limit, shared with the machine |
| `tests/helpers/vault/vault-worker.ts` | `startVaultWorker()`: the real bundle in Miniflare with an account stub |

## Routes

Every route except `/healthz` needs `Authorization: Bearer odd_…`. A bad token answers 401, an ended grant 403 `grant_expired`, a silent account service 503 `account_unavailable`. Errors are `{"error":"<code>"}` with a code from `HostedErrorCode`.

| Route | Answer |
| --- | --- |
| `GET /healthz` | `{"ok":true,"configured":…}`; `configured` says whether the bindings are there |
| `GET /v1/vault` | Discovery: whether the account has a vault, its storage, machine places and lapse dates |
| `GET /v1/refs?since=<seq>&vault=<vaultId>` | The refs that changed after `since`, in `seq` order |
| `POST /v1/refs/batch` | Changes many refs together: 202 for a staged part, 200 for the commit, 412 when a version is wrong |
| `GET`, `PUT`, `DELETE /v1/keywrap` | The vault key wrapped under the passphrase, at most 8 KiB; 404 when there is none |
| `GET`, `HEAD /v1/objects/:id` | The encrypted bytes, or only their length; 404 when the vault does not have them |
| `PUT /v1/objects/:id` | 201 when stored, 200 when it was there already |

A vault **exists** once its `h/header` ref does. Its `vaultId` is random, made at the first write of anything.

## Refs

A ref version is the SHA-256 hex of the ref's value; both sides compute it. Refs change only in batches. Each op names the version it expects (`null` = the ref must not exist), and an op without a value only checks. When one version is wrong, nothing is written and the answer is 412.

**Parts.** A batch that is larger than one request goes in parts with one `batchId` and the numbers 0, 1, 2 and so on. The Durable Object stages one row per op; the part with `commit: true` applies all of them in one transaction, with SQL over the rows, because all parts together may be larger than its memory. A part whose earlier parts are not all there answers 409 `batch_expired`; without that check, the last part would commit alone after the first ones expired. Every refusal drops the staged parts, and an alarm drops them one hour after the first one.

**Pulls.** Each write gives its ref a new sequence number, and refs are never deleted, so a machine that remembers its last number misses nothing. If `vault` is not the current `vaultId`, the server ignores `since` and answers `reset: true`; the machine then drops what it has. A page ends at 1,000 refs or 4 MiB.

## Objects

Objects never change, and nothing deletes a single one. The bodies are in R2 under `<userId>/<objectId>/<uploadId>`, so two uploads never write the same key; the Durable Object's table says which key counts. An upload has three steps:

1. **Reserve.** The Durable Object checks the machine place and the storage and books the bytes. An object that is there already answers 200 here, also in a full vault.
2. **Store.** The Worker streams the body to R2. The body never passes through the Durable Object and is never held in memory.
3. **Commit.** The Durable Object enters the size that R2 reports. The first commit of an id wins; another upload of the same id deletes its own key and answers 200.

When R2 refuses the body, the Worker deletes the key and gives the bytes back. An upload that neither commits nor fails is released after one hour by an alarm, which deletes the key first; if it commits after that, it answers 409 `upload_expired` and its key is deleted.

## Limits

All limits that depend on the account are decided in the Durable Object, before it writes, so parallel requests cannot pass them together. A refusal deletes nothing.

| Limit | Value | Answer |
| --- | --- | --- |
| Requests per token / per address | 1,200 / 3,000 a minute | 429 `rate_limited`, before the account service is asked |
| Request body | 6 MiB | 413 `request_too_large` |
| Ref value | 1.5 MiB | 413 `ref_too_large` |
| Ops | 1,000 a part, 100,000 a batch | 400 `invalid_request` |
| All refs of a vault | 64 MiB, or 1/64 of the storage cap when that is more | 507 `ref_limit` |
| Live refs of a vault | 16,666, or 50,000 without a machine limit | 507 `ref_limit` |
| Object | 1 byte to 90 MiB, with a `Content-Length` | 413 `object_too_large`, 411 `length_required` |
| Storage | `entitlement.storageBytesCap` | 507 `quota_exceeded` with `capBytes` and `usedBytes` |
| Machines that save | `entitlement.vaultMaxMachines` | 403 `machine_limit` with `max`; reads go on |
| Request budget | 150,000 units, or 1,000,000 without a machine limit, plus 3 per object; at least 9 per live ref; refilled over 30 days | 429 `request_budget`; `Retry-After` is the time until 100 units are back |

Refs do not count as storage. They have their own allowance, so a full vault can still rotate its key or exclude a conversation. Staged parts may use the same amount once more. After a downgrade a vault can hold more refs than its allowance: it may still rewrite them, but they may not grow. Only a key rotation may add bytes above the allowance: a batch that gives the header another value gets up to 256 bytes for each marker, a small value that it writes over an existing ref. A version check or an unchanged header gets nothing. The Worker cannot read the values, so it cannot tell a client that sends a changed header in every batch from a rotation. Each marker costs that client at least 2 units, so it can add at most 19 MB a month on the free plan.

**Live refs** are the conversations, excluded conversations and computers, and the header: what a rotation writes again. The markers stay in the vault for ever and do not count, otherwise each rotation would use up the limit. In a rotation each marker takes the place of a ref that gets a new name, so the number stays the same. The limit is what one rotation can move: with one full request budget, and with 100,000 ops, two for each live ref but the header. After a downgrade a vault can be above the limit of its plan; it may still rewrite its refs and rotate its key, but not add refs. So the key of a lost computer can always be retired.

**Storage.** An object counts with its size, but with at least 8 KiB: 1 GiB of 1-byte objects would cost thousands of dollars in R2 operations. The rule is `quotaDecision` of the account service, over committed and reserved bytes.

**Machines.** A machine is the token's `environmentId`, or its device when that is empty. Its first write takes a place; reads never do. After a downgrade the oldest places count. Before a refusal the Durable Object asks the account service about the devices that hold the places, and frees those that were removed on the account page.

**Request budget.** It bounds what one account can cost, whatever it does. A request costs 1 unit; each ref or keywrap it writes 2 more; each op it stages 2 more; each started MiB of ref data after the first 1 more. An object upload costs 10 and gets 9 back when it commits. The Durable Object stores a block of at least 5 units as spent before it does the work, and uses it up from memory. A count stored afterwards would never charge a client that pauses until the object has left memory. After a change of plan the used share of the budget stays the same, so an ended plan does not lock its vault.

A full budget always covers one key rotation. Each live ref needs two ops, the new ref and the marker, and each op costs 2 units when it is staged and 2 when it commits: 8 units, and a ninth for the requests and the data. The limit of 16,666 live refs is 150,000 / 9. Only a vault that keeps more refs after a downgrade gets a larger budget than its plan has, up to 450,000 units for 50,000 refs.

## Deletion and lapse

**A deleted account.** The account service's deletion job calls `VaultRpc.deleteAccountData(userId)`. The vault first marks itself closed: every request then answers 503 `vault_closed`, and a running upload cannot commit. It deletes the R2 prefix `<userId>/` in pages of 1,000, at most 20 pages a call, and throws `vault deletion in progress` until nothing is left. The job keeps a holder that throws and asks again every hour; the vault's own alarm goes on at once. Then it empties every table. The closed mark stays for one hour, longer than any upload may run; after that an alarm looks at R2 once more and removes the rest with `deleteAll()`. A repeated call answers `{ deleted: true }`.

**The end of a lapse.** An idle vault gets no request, so it checks itself. While it holds more than 1 GiB of objects, it asks `AccountRpc.vaultEntitlement(userId)` once a week, and at `lapse.deletesAt` when there is one. It deletes itself only when that fresh answer has `deletesAt` in the past and the vault is above the account's storage cap. No answer means no deletion and another try in an hour. The deletion is the same as above, but the vault then opens again, empty; the next write gives it a new `vaultId`, by which the machines notice.

**One alarm.** A Durable Object has one alarm. `armAlarm` in `src/vault-host.ts` sets it to the earliest of: expired batch parts, expired uploads, the next step of a deletion, and the lapse check. `alarm()` catches its errors and tries again after a minute, because Cloudflare gives up after six failures.

## Local development

```bash
npm --prefix services/vault run build:dry   # bundles the Worker and checks its config, without credentials
npx vitest run tests/unit/services/vault/{refs,routes,objects,limits,deletion,lapse}.test.ts
npx vitest run tests/integration/services/vault/{refs,limits,deletion,store-contract,mirror,two-machines}.test.ts   # the real bundle on workerd
```

`services/vault/wrangler.jsonc` has no `routes` and `workers_dev: false`, so a deploy would not give the Worker an address. Agents do not deploy it before #8162.
