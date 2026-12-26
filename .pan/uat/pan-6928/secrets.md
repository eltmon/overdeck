# PAN-6928 Worker secrets (WI-6)

Set 2026-12-21 between 14:02 and 14:03 UTC on `overdeck-connect`, from `services/connect`, wrangler 4.146.0, signed in to the operator's Cloudflare account (`npx wrangler whoami`, recorded in `preflight.md`).

## Source of the values

The operator copied the production app's Client ID and Secret (app id `8a77c397-316f-49fe-a3ae-cb2a36c911fa`, see `production-app.md`) into two Overdeck secret requests (`request_secret`). Each value arrived in a mode-0600 file under this agent's own secrets directory. The agent checked only length and character class (32 and 76 visible ASCII characters, no trailing newline) and never printed either value. Both files were removed by literal path after the puts.

## Puts

| Command | Exit code |
| --- | --- |
| `npx wrangler secret put JIRA_CLIENT_ID < <file>` | 0 ("Success! Uploaded secret JIRA_CLIENT_ID") |
| `npx wrangler secret put JIRA_CLIENT_SECRET < <file>` | 0 ("Success! Uploaded secret JIRA_CLIENT_SECRET") |

## Secret names after the puts

`npx wrangler secret list` (exit 0), names only:

APNS_KEY_ID, APNS_KEY_P8, APNS_TEAM_ID, FCM_PROJECT_ID, FCM_SERVICE_ACCOUNT_JSON, INTEGRATION_TOKEN_KEYS, **JIRA_CLIENT_ID**, **JIRA_CLIENT_SECRET**, LINEAR_CLIENT_ID, LINEAR_CLIENT_SECRET, LINEAR_WEBHOOK_SECRET, TURN_KEY_API_TOKEN, TURN_KEY_ID

## Worker versions the puts created (D-8)

| Version | Created (UTC) | Trigger |
| --- | --- | --- |
| `8f0baf1a-af04-4ca1-bc75-ffa1363af80b` | 2026-12-21T14:02:43Z | secret (JIRA_CLIENT_ID) |
| `9c83e267-0c44-48ac-88d1-887e950a9a15` | 2026-12-21T14:02:53Z | secret (JIRA_CLIENT_SECRET), now active at 100% |

Both carry the code of the last upload, `e97ad140-7a8d-4e98-80f4-f51bec5f28f9` (2026-12-08), which predates PAN-6924.

## Health after the puts

`curl -s https://connect.overdeck.ai/healthz` at 2026-12-21T14:03:28Z:

```
{"ok":true,"configured":true,"turn":true,"apns":true,"fcm":true,"linear":true}
```

Still no `jira` key: the deployed code ignores the Jira secrets, so the puts changed nothing a user can see until the operator's deploy.

## What turns Jira on

With both secrets set, the operator's next `npx wrangler deploy` in `services/connect` makes `/healthz` report `jira: true` and offers Connect Jira at once. The operator chose "Deploy now, Jira on later" (decision `od-4df81fba`), so the deploy request (WI-7) asks the operator to set `JIRA_INSTALLS_PAUSED` first. Any non-empty value pauses new sign-ins (`services/connect/src/env.ts`, `jiraInstallsOpen`), and the Worker reads a secret the same way as a var. Removing it later turns Jira on with no second deploy. Agents may set only the two Jira secrets, so that put is the operator's.
