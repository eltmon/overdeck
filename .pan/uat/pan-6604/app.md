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
