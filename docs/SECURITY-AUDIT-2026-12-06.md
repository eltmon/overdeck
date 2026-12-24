# Security audit, second pass, 2026-12-06 (PAN-6231)

This is an independent second pass over Overdeck. It follows the first audit
([PAN-5687](https://github.com/eltmon/overdeck/issues/5687),
[docs/SECURITY-AUDIT-2026-11-29.md](SECURITY-AUDIT-2026-11-29.md)) and has the
same goal: find every way someone without authorization can read Overdeck
data, reach or drive an agent, or run commands. The issue is
[PAN-6231](https://github.com/eltmon/overdeck/issues/6231).

The pass does three things:

1. It attacks the first audit's fixes, looking for a bypass, an incomplete
   fix or a later regression.
2. It audits what changed on `main` since 2026-11-29.
3. It goes deeper in areas the first audit covered lightly.

**Status: in progress.** This document describes a finding in full only after
its fix has merged and deployed. Until then the table below carries an id, a
severity and a neutral title, and the details live in a private draft
security advisory.

## Severity scale

The scale is the first audit's:

- **Critical:** someone without authorization can read Overdeck data, reach or
  drive an agent, or run commands.
- **High:** the same outcome needs one extra condition the attacker does not
  control, or the damage is limited to one area.
- **Medium:** information disclosure of low-value data, or a missing defense
  in depth behind a control that holds today.
- **Low:** hardening.

## How each claim was confirmed

Each finding says how it was confirmed:

- **Reproduced** means it ran against a throwaway dashboard built from this
  branch: its own `HOME` and `OVERDECK_HOME` under `~/.overdeck/tmp`, its own
  tmux socket directory, no deacon, bound to `127.0.0.1:3911`.
- **Test** means a unit test that fails before the fix.
- **Read** means the lead auditor traced the code path end to end, and the
  entry says why no reproduction was run.

Twelve read-only reviewers swept the areas in parallel. Their reports were
treated as leads only: nothing is listed as a finding unless the lead auditor
reproduced it or traced it.

## What changed since the first audit

The first audit's base is commit `9cd22c2877a` (the last commit before
2026-11-29). This pass reviewed `origin/main` at `d9bf030f432`: 501 commits,
3,869 files changed.

| Area | Commits | Change | Why it matters |
| --- | --- | --- | --- |
| `src/dashboard/server/routes` | 94 | 191 files, +19,959 −1,527 | 94 new routes (list below) |
| `src/dashboard/server/route-scopes.ts` | 23 | +200 −21 | new non-admin scope rows; a stricter path normalizer |
| `src/dashboard/server/remote-request-gate.ts` | 10 | +112 −18 | the F-1 and F-2 rules, the relay ingress rule, the isolated-agent fence |
| `src/lib/browser` | 7 | 207 files, +35,598 | new: a server-owned Chromium that agents can drive |
| `src/lib/agent-isolation` | 5 | 27 files, +3,498 | new: agent isolation, layer 1 (PAN-5754) |
| `src/lib/mcp` | 16 | 31 files, +3,267 −89 | the MCP relay client, Public MCP changes |
| `services/mcp-relay` | 1 | 18 files, +1,771 | new: a public TLS-passthrough relay on Fly |
| `services/account` | 10 | 33 files, +1,464 −110 | device-flow fixes, relay hostnames, the fallback CA |
| `services/connect` | 7 | 23 files, +2,773 −66 | directory checks, push, relay metering |
| `services/share` | 4 | 9 files, +187 −10 | TURN mint limits |
| `apps/desktop` | 10 | 24 files, +1,326 −72 | Electron 43, loopback binding, window CSP |
| `src/lib/anywhere`, `packages/anywhere-channel` | 6 | 21 files, +1,725 −69 | connector access requests |
| `src/supervisor` | 5 | 7 files, +827 −59 | the F-18 request gate |
| `sync-sources/hooks` | 18 | 10 files | the isolation write guard, agent-token hook auth |

### New surfaces

- **`/ws/browser`** and 42 routes under `/api/browser/`: the browser host.
- **The agent API socket** (`<home>/agent-api/dashboard.sock`): the dashboard's
  HTTP app on a Unix socket, for agent hooks.
- **`POST /api/self/cli`**: an isolated agent's `pan` verbs, run by the
  dashboard.
- **The MCP relay** (`services/mcp-relay`) and the relay ingress on the
  dashboard (gate rule 0a).
- **Connector access requests**: a new secure-channel mode
  (`connector-request`) with one unauthenticated route.

### New routes

The static scan found 868 route registrations, against 778 in the first
audit. There are 94 new ones. The 52 outside `/api/browser/`:

| Method | Path | File under `src/dashboard/server/` |
| --- | --- | --- |
| DELETE | `/api/plan-usage/credentials/:id` | `routes/plan-usage-setup.ts` |
| DELETE | `/api/plan-usage/sources/:id` | `routes/plan-usage-setup.ts` |
| GET | `/api/agent-isolation/settings` | `routes/agent-isolation.ts` |
| GET | `/api/connectors/access-requests` | `routes/connector-access-requests.ts` |
| GET | `/api/conversations/:name/rewind/options` | `routes/conversation-rewind.ts` |
| GET | `/api/costs/compute` | `routes/costs.ts` |
| GET | `/api/costs/display-currency` | `routes/display-currency.ts` |
| GET | `/api/costs/rolling` | `routes/costs.ts` |
| GET | `/api/mcp/relay` | `routes/mcp-relay.ts` |
| GET | `/api/plan-usage` | `routes/plan-usage.ts` |
| GET | `/api/plan-usage/emails` | `routes/plan-usage.ts` |
| GET | `/api/plan-usage/machines` | `routes/plan-usage-readouts.ts` |
| GET | `/api/plan-usage/setup` | `routes/plan-usage-setup.ts` |
| GET | `/api/plan-usage/tightest` | `routes/plan-usage-readouts.ts` |
| GET | `/api/prereqs` | `routes/prereqs.ts` |
| GET | `/api/prereqs/:feature` | `routes/prereqs.ts` |
| GET | `/api/resources/history/:range` | `routes/resources/history.ts` |
| GET | `/api/skills/running-conversations` | `routes/conversation-skills.ts` |
| GET | `/api/usage-limit-hold` | `routes/usage-limit-hold.ts` |
| GET | `/api/usage/spend` | `routes/usage.ts` |
| GET | `/api/usage/window-issues` | `routes/usage.ts` |
| GET | `/ws/browser` | `routes/browser-stream.ts` |
| POST | `/api/backend-restart-recovery/stop` | `routes/backend-restart-recovery.ts` |
| POST | `/api/connectors/access-request` | `routes/connector-access-requests.ts` |
| POST | `/api/connectors/access-requests/:id/approve` | `routes/connector-access-requests.ts` |
| POST | `/api/connectors/access-requests/:id/deny` | `routes/connector-access-requests.ts` |
| POST | `/api/conversation-drafts/:draftId/delete-image` | `routes/conversation-drafts.ts` |
| POST | `/api/conversation-drafts/:draftId/upload-image` | `routes/conversation-drafts.ts` |
| POST | `/api/conversations/:name/compact-and-send` | `routes/conversation-compact-send.ts` |
| POST | `/api/conversations/:name/rewind` | `routes/conversation-rewind.ts` |
| POST | `/api/machines/sprites` | `routes/machines-sprites.ts` |
| POST | `/api/merge-train/generations/:name/void` | `routes/merge-train-lanes.ts` |
| POST | `/api/plan-usage/accounts/native-swap` | `routes/plan-usage-accounts.ts` |
| POST | `/api/plan-usage/accounts/restart-sessions` | `routes/plan-usage-accounts.ts` |
| POST | `/api/plan-usage/accounts/sign-in` | `routes/plan-usage-accounts.ts` |
| POST | `/api/plan-usage/accounts/switch` | `routes/plan-usage-accounts.ts` |
| POST | `/api/plan-usage/refresh` | `routes/plan-usage.ts` |
| POST | `/api/plan-usage/reset-credits/redeem` | `routes/plan-usage-credits.ts` |
| POST | `/api/plan-usage/sources` | `routes/plan-usage-setup.ts` |
| POST | `/api/prereqs/install` | `routes/prereqs.ts` |
| POST | `/api/resources/actions/execute` | `routes/resources/actions.ts` |
| POST | `/api/resources/actions/preview` | `routes/resources/actions.ts` |
| POST | `/api/review/:issueId/verdict-record` | `routes/workspaces/review-verdict-record.ts` |
| POST | `/api/self/cli` | `routes/self-cli.ts` |
| POST | `/api/usage-limit-hold/:id/auto-continue` | `routes/usage-limit-hold.ts` |
| POST | `/api/usage-limit-hold/:id/resume` | `routes/usage-limit-hold.ts` |
| POST | `/api/usage-limit-hold/resume-all` | `routes/usage-limit-hold.ts` |
| POST | `/api/usage-limit-hold/stop` | `routes/usage-limit-hold.ts` |
| PUT | `/api/agent-isolation/settings` | `routes/agent-isolation.ts` |
| PUT | `/api/mcp/relay` | `routes/mcp-relay.ts` |
| PUT | `/api/plan-usage/access/:provider` | `routes/plan-usage-setup.ts` |
| PUT | `/api/plan-usage/credentials/:id` | `routes/plan-usage-setup.ts` |

The other 42 are the browser host's routes under `/api/browser/`.

### Tables of requests that need no credential

Every row added to one of these tables since the base was reviewed:

- `REMOTE_GATE_ALLOWLIST`: unchanged (six rows).
- `CROSS_SITE_ALLOWLIST`: new with F-1 (share probe, GitHub webhook).
- `CONNECTOR_REQUEST_CHANNEL_ALLOWLIST`, `CHANNEL_ONLY_SURFACES`: new
  (`POST /api/connectors/access-request`).
- `UNGATED_ROUTE_POLICIES` and `RAW_NODE_HANDLERS`: new with the permanent
  guard; `GET /ws/browser`, `GET /a/:slug` and `setupRelayIngressGuard` were
  added after it.
- `ROUTE_SCOPES`: 107 new rows, 62 of them below `admin`.

## Findings

Findings are numbered S-1 onward, to keep them apart from the first audit's
F-1 to F-22. A finding that is not fixed and deployed yet has only a neutral
title here.

| ID | Severity | Finding | Status |
| --- | --- | --- | --- |
| S-1 | critical | Request path handling in the dashboard | Fixed, [#6241](https://github.com/eltmon/overdeck/pull/6241) (merged); follow-ups [#6250](https://github.com/eltmon/overdeck/pull/6250); details in private draft advisory |
| S-2 | high | Who may run composer commands | Fixed, [#6248](https://github.com/eltmon/overdeck/pull/6248) (merged, deployed in 0.94.2) |
| S-3 | high | Message text delivered to terminal panes | Fixed, [#6251](https://github.com/eltmon/overdeck/pull/6251) (merged, deployed in 0.94.2) |
| S-4 | high | Keys a project config file may set | Fixed, [#6246](https://github.com/eltmon/overdeck/pull/6246) (merged, deployed in 0.94.2) |
| S-5 | high | File checks in the server browser's upload action | Fixed, [#6245](https://github.com/eltmon/overdeck/pull/6245) (merged, deployed in 0.94.2) |
| S-6 | high | Network exposure of the development server | Fixed, [#6254](https://github.com/eltmon/overdeck/pull/6254) (merged, deployed in 0.94.3) |
| S-7 | high | Coverage of the linked-machine agent fence | Fixed, [#6252](https://github.com/eltmon/overdeck/pull/6252) (merged, deployed in 0.94.2) |
| S-8 | high | Credential stores hidden from isolated agents | Fixed, [#6249](https://github.com/eltmon/overdeck/pull/6249) (merged, deployed in 0.94.2) |
| S-9 | medium | A local service holds a shared model credential (CLIProxy) | Fixed: per-install client key, [#6255](https://github.com/eltmon/overdeck/issues/6255) |
| S-10 | medium | A harness's local agent server had no authentication (OpenCode). Fixed: each OpenCode agent's server gets its own random password at launch, kept where isolated agents cannot read it, and refuses requests without it. An agent that was already running gets one when it restarts. | Fixed, [#7032](https://github.com/eltmon/overdeck/pull/7032) ([#6256](https://github.com/eltmon/overdeck/issues/6256)) |
| S-11 | medium | Further path-handling hardening in admin handlers | Partly in [#6250](https://github.com/eltmon/overdeck/pull/6250); audit of the rest open |
| S-12 | low | A lane name can shadow another lane on stop | [#6258](https://github.com/eltmon/overdeck/issues/6258) |
| S-13 | medium | File checks in two more browser routes (file-chooser staging, drop) | [#6257](https://github.com/eltmon/overdeck/issues/6257) |
| S-14 | high | An isolated agent's own token could read every conversation, not only its own: the conversation reads, the cross-conversation feeds, the `/ws/rpc` message stream and the `/events/stream` SSE all answered it, and the conversation and agent lists carried other conversations' pending-question text. Fixed: an isolated agent is held to its own and its target conversations on every read path, reads are denied by default except an explicit allowlist of the routes its own tooling calls, and the lists no longer carry other conversations' pending-question text. | Fixed, [#6289](https://github.com/eltmon/overdeck/pull/6289) (merged, deployed in 0.94.3) ([#6282](https://github.com/eltmon/overdeck/issues/6282)) |
| S-15 | high | MCP OAuth approval was not bound to the client that started the sign-in: the approval card showed the code and the operator could approve without having seen the client's own page, so a sign-in the operator never initiated could be approved. Fixed: the operator now types the code shown on the client's sign-in page (never displayed on the card), the card shows where the request came from and its age, and approval is refused without a matching code. | Fixed, [#6292](https://github.com/eltmon/overdeck/pull/6292) (merged, deployed in 0.94.3) ([#6283](https://github.com/eltmon/overdeck/issues/6283)); a direct LAN or tailnet caller was still labelled "this machine" until [#6283](https://github.com/eltmon/overdeck/issues/6283), and a caller forwarded to a dashboard that runs in a container until [#7030](https://github.com/eltmon/overdeck/issues/7030) |
| S-16 | high | A committed `.claude` config in a forwarded `--cwd` subdir | Fixed: isolated Claude Code agents load no project settings, [#6284](https://github.com/eltmon/overdeck/issues/6284) |
| S-17 | medium | Webhook/PR handling trusts a fork PR by head branch name | Fixed: a PR counts for an issue only when its head branch is in the project's own repository, [#6285](https://github.com/eltmon/overdeck/issues/6285) |
| S-18 | medium | Agent message routes derived no sender. Fixed: each message is delivered as the agent, conversation or operator its credential names, and only the operator answers an open decision | Fixed, [#6286](https://github.com/eltmon/overdeck/issues/6286) |
| S-19 | medium | Memory hook routes trust a body-supplied identity | Reproduced; [#6287](https://github.com/eltmon/overdeck/issues/6287) |
| S-20 | low | Grouped smaller hardening items | [#6288](https://github.com/eltmon/overdeck/issues/6288) |
| S-21 | medium | A device whose account access was revoked, or whose token was rotated away, could keep its open connect-service directory WebSocket — with live directory presence, relay/TURN reach, and delivery of broadcasts and push events — for as long as the socket stayed idle, because the per-socket device re-check ran only on an incoming client frame: the keepalive `ping` is answered by the workerd runtime without invoking the message handler, and no timer re-checked an idle socket. Fixed: the directory now re-checks every open socket on a timer independent of client frames, retries a failed revocation push, and closes a socket whose device token was rotated away. | Fixed, [#6306](https://github.com/eltmon/overdeck/pull/6306) and [#6308](https://github.com/eltmon/overdeck/pull/6308) (merged, deployed to the hosted connect service 2026-12-08); [GHSA-4wjg-f4hx-3phc](https://github.com/eltmon/overdeck/security/advisories/GHSA-4wjg-f4hx-3phc) |
| S-22 | medium | The account service's loopback PKCE sign-in (`/auth/start` → GitHub → callback → `code` → `/oauth/token`) minted a device token with no consent step, while the device-code flow and the machine picker both show a confirmation page. A local actor who could both drive the operator's GitHub-signed-in browser through `/auth/start` and receive the code on the loopback redirect (or the native app scheme) could obtain a device token acting as the operator with no consent click — crossing the agent-isolation boundary for an isolated agent with browser control. A remote-only web page cannot read the loopback response, so it is local-actor / isolated-agent scoped. Fixed: after the GitHub step, local (loopback and native app) sign-in shows an Authorize page naming the requesting device and what the token can do, and mints the code only on an explicit same-origin, single-use confirmation. | Fixed, [#6314](https://github.com/eltmon/overdeck/pull/6314) (merged, deployed to the hosted account service 2026-12-08); [GHSA-34mm-8cm9-5vhj](https://github.com/eltmon/overdeck/security/advisories/GHSA-34mm-8cm9-5vhj) |

S-9, S-10 and S-16 to S-20 were reproduced on a throwaway stack but are tracked
as issues, not same-day fixes: each needs a fix that could break a legitimate
flow (the OAuth approval UX, the isolation write policy), so they go through the
normal pipeline with review rather than a rushed patch. S-14 and S-15 took that
path and have now shipped (0.94.3). S-9 has now shipped through the pipeline
too: each install gets its own random CLIProxy client key. S-17 is fixed the same
way: a fork's PR is never matched to an issue. S-16's last hop is Claude Code's own
behaviour; it was confirmed on 2.1.354 in a scratch project, and the fix starts isolated
agents without project settings.

## Re-check of the first audit's fixes

Each F-finding of the first audit was attacked for a bypass, an incomplete fix
or a later regression. The device flow (F-11, F-22), token binding, the
directory ownership check (F-10), the directory "forget" and the account and
device management (GHSA-93r7, GHSA-jprc) all held on the paths they cover.
The MCP relay's ingress rule (a relay request reaches only the nine Public MCP
surfaces) held. The permanent route-auth guard test held, and S-1 was found
beside it. Two further incomplete-fix follow-ups were recorded for a later pass
(S-11, and one item in the F-21 class). Full detail for any of these is added
here only after its fix merges and deploys, so they stay neutral for now.

## Areas covered in more depth

The three areas the first audit noted as lightly covered were taken further:

- **Terminal and agent input.** Every door that sends text to a pane was
  traced to its sink. S-3 (control characters surviving into the paste) and
  S-2 (composer commands running for a token) came from this.
- **Token lifecycle and leakage.** Agent token scopes were walked against every
  route they reach; S-8 (credential stores an isolated agent can still read)
  and the read-everything reach of an agent token (recorded) came from this.
- **File serving and command building.** The server browser's upload path (S-5,
  S-13) and the project-config launch keys (S-4) came from this.

## What was checked and found sound

- **WebSocket upgrades** still check Origin and then a credential; peer trust is
  not consulted. **The session mint** refuses a token and a channel, and (with
  the S-6 fix) a forwarded request for a non-local client.
- **The MCP relay**: TLS terminates on the dashboard (the relay passes bytes),
  the socket tag is read before any header, ALPN is `http/1.1` only, and every
  WebSocket upgrade on a relay socket is refused.
- **OAuth for MCP**: PKCE is required, a code is single-use with a 60-second
  life, the decide route is root-only with CSRF, and a tool proxies with the
  caller's own token, never a stronger one.
- **Remote services**: D1 queries are parameterized, tokens and codes are stored
  hashed, and the GitHub and Linear webhooks verify their signatures with a
  timing-safe compare before anything acts on the event.
- **Dependencies**: `bun audit` finds one critical advisory (Windows-only, in a
  dev dependency). The runtime-reachable ones are tracked for an update pass.

## Service-side findings

Two overdeck.ai service-side findings (S-21, S-22) were reproduced on throwaway
local harnesses (the services' own Miniflare and unit test harnesses), fixed
through the normal review path, and deployed to the hosted services on
2026-12-08. Each has a published security advisory carrying the full mechanism,
impact, reproduction and resolution:

- **S-21 — connect directory socket re-check**
  ([GHSA-4wjg-f4hx-3phc](https://github.com/eltmon/overdeck/security/advisories/GHSA-4wjg-f4hx-3phc),
  medium). A revoked or rotated-away device that held an idle directory socket
  kept its online presence, relay/TURN reach and event delivery, because the
  per-socket re-check fired only on an incoming client frame and the keepalive
  was answered by the runtime without invoking the handler. Fixed by a
  timer-driven re-check over every open socket, a retried revocation push, and
  closing a socket whose token was rotated away
  ([#6306](https://github.com/eltmon/overdeck/pull/6306),
  [#6308](https://github.com/eltmon/overdeck/pull/6308)).
- **S-22 — account local sign-in consent**
  ([GHSA-34mm-8cm9-5vhj](https://github.com/eltmon/overdeck/security/advisories/GHSA-34mm-8cm9-5vhj),
  medium). The loopback (and native-app-scheme) PKCE sign-in minted a device
  token with no consent step, so a local actor or an isolated agent with browser
  control could obtain a token acting as the operator with no consent click.
  Fixed by an Authorize step on local sign-in that mints the code only on an
  explicit same-origin, single-use confirmation
  ([#6314](https://github.com/eltmon/overdeck/pull/6314)).

Both are hosted services, so no user action or upgrade is required. The
dashboard findings are confirmed above (S-14 to S-20).
