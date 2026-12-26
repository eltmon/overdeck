# PAN-6928 preflight (WI-2)

Recorded 2026-12-21 (UTC) against `origin/main` `f83c263760e`. Every command here is read-only.

## Cloudflare sign-in

`npx wrangler whoami` in `services/connect` (wrangler 4.146.0): signed in to the operator's Cloudflare account. The account name is an email address, so it is withheld (NFR-4). The token has `workers (write)` and `d1 (write)`.

## Deployed versions (`npx wrangler deployments status`)

| Worker | Active version | Created (UTC) | Source |
| --- | --- | --- | --- |
| `overdeck-connect` | `66aded37-435e-44f5-a03e-db3af81f784e` (100%) | 2026-12-14T15:24:31Z | Secret Change |
| `overdeck-account` | `1648c037-b205-4605-b60a-6a24fe2ad97e` (100%) | 2026-12-09T13:36:53Z | Secret Change |

Last code upload (`npx wrangler versions list --json`, annotation `workers/triggered_by` = `upload` or `version_upload`; later versions are `secret`):

| Worker | Last code upload | Created (UTC) |
| --- | --- | --- |
| `overdeck-connect` | `e97ad140-7a8d-4e98-80f4-f51bec5f28f9` (`upload`) | 2026-12-08T11:14:12Z |
| `overdeck-account` | `e6866b1e-a03d-4cbe-beb6-cf638b0ced69` (`version_upload`) | 2026-12-08T11:26:23Z |

## Live state

- `curl -s https://connect.overdeck.ai/healthz` answered `{"ok":true,"configured":true,"turn":true,"apns":true,"fcm":true,"linear":true}`: no `slack` and no `jira` key, so the code predates PAN-6141 and PAN-6924.
- `GET https://account.overdeck.ai/auth/connect-install` answered `404`: the owner check (PAN-6957) is not deployed.
- `node scripts/anywhere/jira-live-check.mjs health` printed three `FAILED` lines (`healthz`: jira missing; `jira-install`: HTTP 404 not_found; `owner-check`: HTTP 404 not_found) and exited 1, as expected before the deploy.

## Privacy policy pages (D-17)

| URL | Status |
| --- | --- |
| `https://overdeck.ai/privacy` | 404 |
| `https://overdeck.ai/privacy/app` | 404 |
| `https://overdeck.ai/privacy-policy` | 404 |
| `https://overdeck.ai/legal/privacy` | 404 |

Overdeck has no public privacy policy page today. Filed as [eltmon/overdeck-landing#18](https://github.com/eltmon/overdeck-landing/issues/18) (D-11, D-17); it blocks the deploy request until the page exists.

## Main dashboard Jira state (NFR-2)

| Item | SHA-256 before |
| --- | --- |
| `~/.overdeck/integrations/jira-sites.json` | absent |
| `tracker_keys` of `~/.overdeck/config.yaml` | `9fdb594c469eacdf8a49fa5756a6fdb5e7cd5632cf7a7f77df1f0e5777a483f5` |

Method, so the after-hash is comparable: a `node` one-liner that parses `config.yaml` with the workspace's `yaml` package and prints `sha256(JSON.stringify(cfg.tracker_keys))` as hex, and `sha256` of the raw bytes of `jira-sites.json` (or `absent`). It prints only the hash.

## Pending account D1 migrations (D-18)

`npx wrangler d1 migrations list overdeck-account --remote` lists two migrations to be applied, not one:

1. `0013_orgs.sql` (PAN-2608 organizations, gated behind the shared-instance milestone)
2. `0014_connect_codes.sql` (PAN-6957 owner check)

`npx wrangler d1 migrations apply overdeck-account --remote` applies both.

## Commits each deploy ships (D-18)

`git log --oneline --since=<last code upload> origin/main -- <paths>`:

`services/connect` and `packages/contracts/src/connect.ts`, since 2026-12-08T11:14:12Z:

- `4d84a967c00` PAN-6957: Integration sign-in links (Jira, Linear, Slack) must be finished by the account that asked for them (#6970)
- `ed9a4d26f8e` PAN-6924: Jira tracker: support OAuth sign-in, since Atlassian API tokens now expire (#6930)
- `a6a5f359de2` PAN-5022: Phone app: deliver notification preferences to unreachable machines through the directory, and drop muted pushes on the phone (#6674)
- `a15a00eb33e` PAN-6141: Slack bot, part 1: the Slack app intake on the connect Worker and the Slack wire contract (#6634)
- `35ec269c289` PAN-6506: Make delegation independent of the tracker and messaging channel (#6525)

`services/account`, since 2026-12-08T11:26:23Z:

- `4d84a967c00` PAN-6957: Integration sign-in links (Jira, Linear, Slack) must be finished by the account that asked for them (#6970)
- `21f5012c08a` PAN-2608: Persistent collaboration roles (owner/editor/viewer) and organizations — gated behind the shared-instance milestone (#6531)

The ordering check against `docs/CONNECT-SERVICE.md` "Deploy" steps 8 and 12 is done in the deploy request (WI-7).
