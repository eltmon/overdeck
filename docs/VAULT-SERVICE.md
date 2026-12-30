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
| `src/index.ts` | Worker entry and the class `Vault`, whose RPC methods call `VaultHost` |
| `src/routes.ts`, `src/http.ts` | Sign-in, the checks of each request and the answers |
| `src/vault-host.ts` | One vault without `cloudflare:workers`, so unit tests run it over `node:sqlite` |
| `src/refs.ts` | Ref batches, their staged parts, and pulls |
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

A vault **exists** once its `h/header` ref does. Its `vaultId` is random, made at the first write of anything.

## Refs

A ref version is the SHA-256 hex of the ref's value; both sides compute it. Refs change only in batches. Each op names the version it expects (`null` = the ref must not exist), and an op without a value only checks. When one version is wrong, nothing is written and the answer is 412.

**Parts.** A batch that is larger than one request goes in parts with one `batchId` and the numbers 0, 1, 2 and so on. The Durable Object stages one row per op; the part with `commit: true` applies all of them in one transaction, with SQL over the rows, because all parts together may be larger than its memory. A part whose earlier parts are not all there answers 409 `batch_expired`; without that check, the last part would commit alone after the first ones expired. Every refusal drops the staged parts, and an alarm drops them one hour after the first one.

**Pulls.** Each write gives its ref a new sequence number, and refs are never deleted, so a machine that remembers its last number misses nothing. If `vault` is not the current `vaultId`, the server ignores `since` and answers `reset: true`; the machine then drops what it has. A page ends at 1,000 refs or 4 MiB.

## Limits

| Limit | Value | Answer |
| --- | --- | --- |
| Requests per token / per address | 1,200 / 3,000 a minute | 429 `rate_limited`, before the account service is asked |
| Request body | 6 MiB | 413 `request_too_large` |
| Ref value | 1.5 MiB | 413 `ref_too_large` |
| Ops | 1,000 a part, 100,000 a batch | 400 `invalid_request` |
| All refs of a vault | 64 MiB, or 1/64 of the storage cap when that is more | 507 `ref_limit` |

Refs do not count as storage. They have their own allowance, so a full vault can still rotate its key or exclude a conversation. Staged parts may use the same amount once more. After a downgrade a vault can hold more refs than its allowance: it may still rewrite them, but they may not grow.

## Local development

```bash
npm --prefix services/vault run build:dry   # bundles the Worker and checks its config, without credentials
npx vitest run tests/unit/services/vault/refs.test.ts tests/unit/services/vault/routes.test.ts
npx vitest run tests/integration/services/vault/refs.test.ts   # the real bundle on workerd
```

`services/vault/wrangler.jsonc` has no `routes` and `workers_dev: false`, so a deploy would not give the Worker an address. Agents do not deploy it before #8162.
