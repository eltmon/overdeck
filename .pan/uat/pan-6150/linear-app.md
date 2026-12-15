# PAN-6150 Linear app registration (WI-4, FR-1, D-3, D-7)

Registered 2026-12-14 about 15:20 UTC by the work agent in the operator's Chrome (Claude in Chrome), after the operator signed in to Linear. The dashboard browser tab opened for sign-in was never shown to the operator (`visible: false`), so the operator signed in in their own Chrome instead.

## Owning workspace (also the test workspace)

- Workspace name: `Overdeck`, URL slug `overdeck`, region United States. New workspace; no existing workspace was changed.
- Teams: `LLC` (identifier `LLC`) and `UNM` (identifier `UNM`).
  - Deviation: Linear's free plan allows two teams. Creating `LLC` reached the limit ("You've reached the limit of teams on this plan"), so the default team `Overdeck` (`OVE`) was renamed to `UNM` instead of creating a third team.

## OAuth application `Overdeck`

Settings → API → OAuth applications → Create new application.

| Setting | Value |
| --- | --- |
| Application name | `Overdeck` |
| Developer name | `Overdeck` |
| Developer URL | `https://overdeck.ai` |
| Description | "Delegate a Linear issue to Overdeck and it runs the work on your own machine." |
| Redirect URIs | `https://connect.overdeck.ai/i/linear/identify` and `https://connect.overdeck.ai/i/linear/callback` |
| GitHub username | empty |
| Public ("Allow this application to be installed by other workspaces") | **off** (D-3) |
| Client credentials | off |
| Webhooks | on |
| Webhook URL | `https://connect.overdeck.ai/i/linear/webhook` |

### Webhook categories enabled (Linear's exact labels)

- App events → **Agent session events** (delivers `AgentSessionEvent`).
- Authorization events ("Whenever a user authorizes or revokes access to your application") → **OAuth authorization events**. This is the setting that delivers `OAuthApp` `revoked`.

Every other category is off: all "Data change events", "Issue SLA", "Inbox notifications" and "Permission changes".

## Secrets

The client id, client secret and webhook signing secret are not recorded here. The signing secret was hidden on the form (Linear's "Hide" button) before any screenshot. The client secret and signing secret reached the Worker only through `request_secret` files and `wrangler secret put` on stdin (WI-5).
