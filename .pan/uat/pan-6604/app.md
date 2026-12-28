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
