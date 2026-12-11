# Verification

Date: 2026-11-04.

| Check | Result |
| --- | --- |
| Package structure | Passed: tests/unit/integrations/grok-bot.test.ts (manifest keys, one https server, LICENSE, skill copy). |
| xAI request shape (TypeScript, Python) | Passed against a local fake xAI API: tests/unit/integrations/grok-bot-example-ts.test.ts, grok-bot-example-py.test.ts |
| xAI field names | Matches docs.x.ai/developers/tools/remote-mcp on 2026-11-04: server_url, server_label (required), allowed_tools, authorization |
| CP-8a Grok Bot install, OAuth sign-in, list_conversations | Not run: needs the operator's Grok Bot account, Public MCP switched on, and the three Funnel paths published; the build host has no tailscale CLI. |
| CP-8b xAI example against the live API | Not run: no XAI_API_KEY on the build host, and Public MCP is off. |
| CP-8c authorization value: bare token vs "Bearer <token>" | Not run: depends on CP-8b. |
| CP-8d client needs GET /mcp or SSE responses | Not run: depends on CP-8a and CP-8b. Overdeck answers GET /mcp with 405 and POST with JSON. |

## Changes since 2026-11-04

Recorded 2026-11-22 (PAN-5486). Only a dated live run counts as a result.

| Change | Check | Result |
| --- | --- | --- |
| `mcp.json` runs the connector over stdio, not one https server (PAN-5072, v0.78.0) | Package structure | The 2026-11-04 "one https server" row is out of date. Since PAN-6237, `tests/unit/integrations/grok-bot.test.ts` checks that `mcp.json` holds the remote URL through `${OVERDECK_MCP_URL}` and that `plugin.json` declares that variable. |
| One-paste connect: **Copy for Grok Bot** (PAN-5070, v0.78.0) running `mcp connector connect` (v0.75.0) | Grok Bot runs the copied command and pairs | Failed 2026-11-14: three runs, each `retry` / `machine-unreachable`; the recorded cause is no WebRTC egress from Grok Bot's sandbox (PAN-5242). |
| `no-webrtc-egress` connect error (PAN-5242, v0.85.0) | Grok Bot gets `no-webrtc-egress` and switches to Public MCP | Not run. |
| Grok Bot defaults to Public MCP in Connect a bot (PAN-5486) | CP-8a Grok Bot over Public MCP, OAuth sign-in, list_conversations | Passed on 2026-12-06; see "Live run 2026-12-06 (PAN-5058 CP-1, relay)". |
| `mcp.json` uses the remote address through `${OVERDECK_MCP_URL}` (PAN-6237, variant A) | Grok Bot install, Configure shows OVERDECK_MCP_URL, sign-in, list_conversations | Not run: the lead conversation runs it ([url-variable-checkpoint.md](url-variable-checkpoint.md); request: https://github.com/eltmon/overdeck/issues/6237#issuecomment-7467450662). |
| `mcp.json` uses the relay label through `${OVERDECK_LABEL}` (PAN-6237, variant B in `variants/label/`) | Grok Bot install, Configure shows OVERDECK_LABEL, sign-in, list_conversations | Not run: the lead conversation runs it ([url-variable-checkpoint.md](url-variable-checkpoint.md)). |

## Live run 2026-12-06 (PAN-5058 CP-1, relay)

Run by the lead conversation against `https://<label>.mcp.overdeck.ai/mcp`, 20:42 to 20:43 UTC ([result](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7464622805)). Grok Bot version or app date: Grok Bot desktop 1.6.0 (Linux). The connector was added through Connect apps → Add a custom connector, type Remote HTTPS. This run went over the overdeck.ai relay; it does not verify Funnel.

| Check | Result |
| --- | --- |
| Dynamic client registration | Not run: not reported in the 2026-12-06 result comment. Grok Bot reused the registration from its first attempt earlier that day, so no `POST /oauth/mcp/register` appeared in this run. The sign-in named the client Cursor and the return address `www.cursor.com` (https); no refusal was seen. |
| PKCE method in the authorize URL | Not run: not reported in the 2026-12-06 result comment. The authorize URL carried a `code_challenge` (PKCE); the comment does not give the method. |
| Approval and token exchange | Passed: the sign-in was approved at level `message`, and `Public MCP POST /oauth/mcp/token 200` followed at 20:42:14 UTC. |
| Token form (`authScheme` of `Public MCP POST /mcp`, ingress `relay`) | bearer |
| `list_conversations` | Passed: asked to list the Overdeck conversations, Grok Bot listed the five most recent titles (six `Public MCP POST /mcp 200` entries, 20:42:15 to 20:43:19 UTC). |
| "redirect_uri not allowed" shown | No: the redirect was accepted, and no custom-scheme (`cursor://`) redirect was seen. |

## Running the live checks

1. Turn on Settings → Anywhere → "Public MCP through overdeck.ai" (or
   publish Public MCP with Tailscale Funnel).
2. Confirm `curl https://<label>.mcp.overdeck.ai/.well-known/oauth-authorization-server`
   answers JSON from outside this machine.
3. Install the plugin with the real URL, sign in, approve the sign-in, and
   ask for the conversation list.
4. Run `pan mcp oauth issue --name xai-api --level read`, export the
   variables it prints, and run both examples.
5. If `/mcp` logs a 401 for the xAI call (an activity entry reading
   `Public MCP POST /mcp 401`), set the `authorization` field to
   `Bearer <token>` in both examples and in `botSnippets.xaiExample`, then
   re-run.
6. Record each result in the table above with the Grok Bot version and the
   date. Never record a token.

## Release boundary

This package is not published or listed in any catalog. See
[`PUBLISHING.md`](../PUBLISHING.md) for the operator-approved submission
steps.
