# PAN-6604: Slack app and Worker secrets (WI-2)

## Preflight (2026-12-28 01:24 UTC)

| Check | Result |
| --- | --- |
| Active connect Worker | version `fc04aa05-bbf1-48ac-a297-6d0a114c1388`, 100 %, deployed 2026-12-23T14:27:50Z, message "PAN-6978: deploy v0.100.0 (b6baf9b8bcc; …)" |
| Code compared | `b6baf9b8bcc` against `origin/main` at `502ce42dacb` |
| `services/connect`, `connect.ts`, `factory-bridge.ts` | no diff |
| `services/account` | one commit, `502ce42dacb` (PAN-7698, account deletion). It changes no Slack code and no install owner check |
| Worker deploy needed | no |
| Main `config.yaml`, SHA-256 of `integrations` | absent (the key does not exist) |
| Main `projects.yaml` | 24 projects, SHA-256 of the sorted keys `0ad9312e5fe72f5713758c461752fba0f306f4d58fe5ec1a99736471acc39243`; no `slkcheck` |

### Rechecked 2026-12-28 13:31 UTC, after the operator's yes (`q-e4f0c013`)

- The active Worker is still `fc04aa05`. `origin/main` had moved to `43eab3548cf`, which changes `services/connect`,
  `connect.ts` and `factory-bridge.ts` (Google Chat: PAN-7672, 7717, 7718, 7719; revoked phones: PAN-7699).
- No Slack-relevant diff: `slack-api.ts`, `slack-install.ts`, `slack-routes.ts`, `install.ts`, `install-base.ts`,
  `install-state.ts` and `slack-app-manifest.json` are the same. The shared files only add the `google-chat` provider
  beside the others, and `slackSubject` moved its return value into a helper with the same result. So still no deploy.

### Rechecked 2026-12-28 19:10 UTC, before the registration

- PAN-7699 deployed the Worker in the meantime: active version `f9b0b998-835d-46cf-84af-acad92fa8c74`, created
  2026-12-28T13:36:13Z, message "PAN-7699: deploy main d9ccbdc7f21 (after D1 0015)".
- `d9ccbdc7f21` against `origin/main` at `c39b95e98df`: the Slack files named above and `slack-app-manifest.json` have no
  diff. The rest is Google Chat. So still no deploy.

Before the secrets, `slack-live-check.mjs health` (no signing secret) exits 1:

```
FAILED healthz: slack_not_configured
FAILED install-without-state: HTTP 503 slack_not_configured
FAILED events-bad-signature: HTTP 503 slack_not_configured
FAILED interactivity-bad-signature: HTTP 503 slack_not_configured
FAILED events-stale: no signing secret
FAILED events-challenge: no signing secret
```

`linear-live-check.mjs health` has its three `ok` lines (`webhook-stale` needs a secret that this run does not have), and
`smoke-hosted.mjs` exits 0.

## The app (2026-12-28 19:12 to 19:14 UTC)

| Fact | Value |
| --- | --- |
| Workspace | `Overdeck`, free plan, created for this issue. Team id `T0D1J3YBN8G` |
| App | `Overdeck`, app id `A0D0HGG72BD`, type Modern |
| Distribution | "Not distributed" in the app list |

How it was created, because it differs from the plan:

- With the full manifest, Slack's create dialog offers only **Create and Install**. Its own install skips our callback
  (PRD D-5). A manifest without scopes offers **Create**, and then **Create Anyway**. So the app was created from the
  name, description, colour and the three `false` settings, and the full manifest is saved after the secrets.
- Whether Slack refuses a manifest whose Request URLs do not answer was not tried.
- Slack's dialog says about the owning workspace: "This can't be changed later. If you leave this workspace, you'll lose
  access to this app." That settles the open point in PRD D-2.

## Secrets, URLs and manifest (2026-12-28 19:54 to 20:04 UTC)

- `agent-pan-7721` deployed `overdeck-connect` first (main `af0349054be`, version
  `b26254e9-e3e9-425e-bdfa-56a8f33189ba`) and gave its go-ahead. The Slack files have no diff since `d9ccbdc7f21`.
- `SLACK_CLIENT_ID` was set at 19:54:59 (version `9d44b4b9-88c1-4fa7-b0e1-e60d93afcc9f`). `/healthz` still said
  `slack: false`. The operator sent the client id as a message, because it is public; the value from the secret field
  was the same.
- Client secret and signing secret came through `request_secret`. Before they were set, Slack answered
  `oauth.v2.access` with a made-up code with `invalid_code`, so the client id and the client secret belong together.
- All three were set at 20:01:50, version `08053f30-84e6-4eb1-835e-1d088225b04e`. No deploy.
- `slack-live-check.mjs health --signing-secret-file <file>` exited 0 at 20:02:08, on the third try, before the events
  URL was saved: `healthz`, `install-without-state`, `events-bad-signature`, `interactivity-bad-signature`,
  `events-stale` and `events-challenge` all `ok`.
- The full manifest was saved after that. Slack first said that the events URL "isn't verified"; after **Click here to
  verify**, the Event Subscriptions page shows **Verified**.
- Export compared with `services/connect/slack-app-manifest.json`: all 17 settings are equal, with ten bot scopes, seven
  events, the redirect URL and both Request URLs. `token_rotation_enabled`, `socket_mode_enabled` and
  `org_deploy_enabled` are `false`. Slack leaves out `_metadata` and adds three flags, all `false`: `pkce_enabled`,
  `is_mcp_enabled` and `app_level_token_rotation_enabled`.
- `linear-live-check.mjs health`: the same three `ok` lines as before; `webhook-stale` still fails only because the run
  has no webhook secret. `smoke-hosted.mjs` exits 0 and reports `slack: true`.
- The files of the client id and the client secret are deleted. The file of the signing secret stays until the live
  check ends.

Outputs at 20:03 UTC:

```
$ curl https://connect.overdeck.ai/healthz
{"ok":true,"configured":true,"turn":true,"apns":true,"fcm":true,"linear":true,"slack":true,"jira":false,"googleChat":false}
$ node scripts/anywhere/slack-live-check.mjs health --signing-secret-file <file>
ok   healthz
ok   install-without-state
ok   events-bad-signature
ok   interactivity-bad-signature
ok   events-stale
ok   events-challenge
exit 0
```
