# Dashboard Authentication (PAN-1166, PAN-3762, PAN-2351)

How the Overdeck dashboard authenticates browsers, paired devices, scoped API
tokens and non-browser clients, what the `/ws/*` upgrade gate and the remote request gate
defend, and what they do not. User-facing guide:
[configuration/remote-access.mdx](../configuration/remote-access.mdx).

## Credentials

- **Internal token** — the root secret at `~/.overdeck/internal-token` (mode
  `0600`), read by `getInternalToken()` (`src/lib/internal-token.ts`). Sent as
  the header `x-overdeck-internal-token` or `Authorization: Bearer <token>`.
  Resolution order: the file first; `OVERDECK_INTERNAL_TOKEN` only when no
  file exists, and the first `ensureInternalToken()` (dashboard boot,
  `pan serve`, or a CLI sender) writes that value, or a random one, to the
  file. A pane can inherit a stale `OVERDECK_INTERNAL_TOKEN` from a
  long-lived Herdr or tmux server, so the env value never overrides the
  file (PAN-4628). Never rotated automatically.
- **Session cookie** — `overdeck_session`
  (`DASHBOARD_SESSION_COOKIE`, `src/dashboard/server/routes/dashboard-auth.ts`).
  Its value is an HMAC of the internal token (context
  `overdeck-dashboard-session-v1`), so it is *derived*, not random: a dashboard
  restart does not invalidate cookies minted before it. Attributes: `Path=/;
  HttpOnly; SameSite=Strict; Max-Age=2592000` (30 days, rolling), host-only.
- **Device session** (PAN-3762) — a paired device's own `odk_<64 hex>` token,
  sent as the cookie `overdeck_device` (`DASHBOARD_DEVICE_COOKIE`, same
  attributes as `overdeck_session`) or as `Authorization: Bearer odk_…`
  (desktop clients). Revocable one device at a time; see "Device sessions".
- **Access token** (PAN-2351) — a scoped `odk_<64 hex>` token for a sidecar,
  Hermes or a script: a `kind: 'token'` record in the same registry, created
  with `pan token create` or `POST /api/access-tokens`. It authenticates only
  from `Authorization: Bearer odk_…`, carries named scopes (see "Scopes"), and
  is revocable one token at a time.
- **Machine credential** (PAN-4645) — a linked machine's `odk_<64 hex>` token: a
  `kind: 'machine'` record bound to that machine's public key (`machineKey`),
  environment id and access level, minted by the pairing exchange
  (`POST /api/machines/exchange`). It authenticates only from `Authorization:
  Bearer odk_…` **inside a secure channel** whose handshake proved that key
  (D-4645-9); the same token over plain HTTP, or over a channel another key
  opened, resolves to `null`. Scopes come from `MACHINE_TOKEN_SCOPES(access)`.
  Revocable per machine (`DELETE /api/machines/inbound/:tokenId`); revoking
  closes that machine's channels. See `docs/ANYWHERE-ARCHITECTURE.md`.
- **Phone credential** (PAN-4835) — the phone app's `odk_<64 hex>` token: a
  `kind: 'phone'` record bound to the phone's link key (`phoneKey`), its
  directory client id (`clientId`) and an optional push key, minted by
  `POST /api/phones/exchange`. It authenticates only from `Authorization:
  Bearer odk_…` inside a secure channel whose handshake proved `phoneKey`; the
  resolved shape is `{ kind: 'phone', tokenId, clientId, phoneKey, scopes }`.
  Carries `PHONE_TOKEN_SCOPES` (eight scopes, without `admin` and `forward`, so a stolen
  phone gets no full rights).
  See "Phone credentials (PAN-4835)" below.
- **Connector credential** (PAN-4927) — an Overdeck connector's `odk_<64 hex>`
  token: a `kind: 'connector'` record bound to the connector's link key
  (`connectorKey`) and its directory client id (`clientId`), minted by
  `POST /api/connectors/exchange` or, after root approves an access request,
  `POST /api/connectors/access-request` (PAN-5686). It authenticates only from `Authorization:
  Bearer odk_…` inside a link-mode channel whose handshake proved
  `connectorKey`; the resolved shape is
  `{ kind: 'connector', tokenId, clientId, connectorKey, scopes }`. Carries
  only scopes from `CONNECTOR_SCOPE_CHOICES`. See "Connector credentials
  (PAN-4927 W-CONN1)" below.
- **Agent token** (PAN-4927) — a managed agent's or conversation's own
  `odk_<64 hex>` token; see "Agent tokens (PAN-4927)" below.
- **Member credential** (PAN-630) — a teammate's `odk_<64 hex>` token: a
  `kind: 'member'` record bound to the teammate's overdeck.ai account
  (`memberUserId`), GitHub login (`memberLogin`) and org (`orgId`), minted by
  exchanging a member pairing code. It carries **no scopes**: the team ACLs
  judge it, never a scope. See "Member credentials (PAN-630)" below.
- **CSRF token** — an HMAC token returned by the session mint and sent back on
  mutating requests as `x-overdeck-csrf-token`. Only checked for mutations
  (`rejectUnsafeDashboardMutationRequest`); WebSocket upgrades never carry it.
  It is one global value; a revoked device's cookie no longer authenticates, so
  the shared CSRF token alone grants nothing.

`resolveDashboardCredential(headers, channel)` (`dashboard-auth.ts`) is THE
credential check; `channel` is the secure-channel marker of the connection the
request arrived on (`channelOfRequest`, `channel-peer.ts`) or `null`. It returns
`{ kind: 'internal-token' }`, `{ kind: 'root-session' }`,
`{ kind: 'device', deviceId, scopes }`, `{ kind: 'token', tokenId, scopes }`,
`{ kind: 'machine', tokenId, machineKey, environmentId, access, scopes }`,
`{ kind: 'phone', tokenId, clientId, phoneKey, scopes }`,
`{ kind: 'connector', tokenId, clientId, connectorKey, scopes }`,
`{ kind: 'member', tokenId, userId, orgId, login, scopes: [] }`, or `null`, in
that precedence. A `member` record (PAN-630) resolves only on a plain socket,
from the `overdeck_device` cookie or the Bearer header; inside a channel it is
`null`. A `machine` record needs `channel.mode === 'link'` and
`channel.remoteKeyHex === record.machineKey`; a `phone` record (PAN-4835)
needs the same channel mode and `channel.remoteKeyHex === record.phoneKey`; a
`connector` record (PAN-4927) needs the same channel mode and
`channel.remoteKeyHex === record.connectorKey`, and its scopes are filtered to
`CONNECTOR_SCOPE_CHOICES`.
Channel requests are never
loopback peers (`remoteAddress` is `link:<key>`), so the session mint answers
401 to them and the remote request gate treats them as remote. The `odk_` value is read from the
`overdeck_device` cookie first, else the Bearer header. A `kind: 'token'`
record authenticates only from the Bearer header: the same plaintext in the
`overdeck_device` cookie resolves to `null` (D-9). A record with no `kind` is
a device. `credentialScopes(credential)` is `['admin']` for the two root
credentials and the record's scopes otherwise.
`hasDashboardAuthHeaders(headers)` is `resolveDashboardCredential(headers) !==
null`. Every gate in this document reuses it — there is no second credential
check anywhere in the server.

### Agent tokens (PAN-4927)

An agent token is a `kind: 'token'` record that also carries `agentId` (an
agent id such as `agent-pan-1`, or a conversation name), `agentKind`
(`'agent'` or `'conversation'`) and `role` (the agent's role, or
`'conversation'`). The three fields are valid only on `kind: 'token'` and only
all together; on any other kind, or incomplete, they make the registry file
corrupt. An agent token never carries `admin` or `forward`, and its scopes come
only from `AGENT_TOKEN_SCOPES` (table under "Scopes"). A Bearer agent token
resolves to `{ kind: 'token', tokenId, scopes, agentId, agentKind, role }`; a
plain token's credential has none of the three keys.

`src/lib/mcp/agent-token.ts` owns the lifecycle. It reads the registry file
fresh (`readActiveAccessTokenRecord`, `revokeAccessTokensMatching`), never the
in-memory snapshot, so it works in CLI processes too.

- **Token file.** `ensureAgentMcpToken(owner)` writes the plaintext to
  `~/.overdeck/agent-tokens/<kind>/<id>/mcp-token` (directory `0700`, file
  `0600`), by temp file plus rename (PAN-5754 D-4: outside the owner's state
  dir, so an isolated agent's sandbox hides every other owner's token). Revoke
  also unlinks the pre-PAN-5754 `<owner dir>/mcp-token`. It reuses the file's token while that token is active, names
  the same owner and role, and has exactly the role's scopes; otherwise it
  revokes the owner's tokens and mints one. A mint the registry lost to another
  process's write is minted once more, then the call throws.
- **Revoke on stop.** The owner's tokens are revoked and its file unlinked by
  `stopAgent` (`pan kill`, the dashboard stop route, the spawn failure catch),
  `stopAgentSync` (fire and forget), the supervisor `exited` event (agents and
  conversations), issue close-out, and `stopConversationRuntime` (conversation
  stop, archive, restart-all, lanes, the Flywheel). Every revoke logs one
  warning on failure and never fails the stop.
- **Sweep.** The primary dashboard runs `agent-token-sweep.ts` 60 s after boot,
  then 10 minutes after each run ends. It revokes the tokens of agents with no
  state, agents the liveness oracle confirms dead (after a 10-minute grace from
  mint, start or resume), and conversations whose row is missing, archived, or
  ended. It then removes agent-token records revoked more than 7 days ago
  (`pruneEndedAccessTokens`); an unrevoked OAuth record is removed 7 days
  after it expires, and a revoked one 7 days after its sign-in's 90-day
  refresh window has closed (`revokedAt` + 90 days), so a refresh can always
  see that its access token was revoked; other records are never pruned.
- **Older versions.** An Overdeck that predates PAN-4927 ignores the extra
  fields and reads an agent token as a plain token, so a downgrade keeps the
  file valid.

### OAuth sign-ins for /mcp (PAN-4945)

Hosted MCP clients sign in through OAuth 2.1 (authorization code with PKCE
S256, dynamic client registration, public clients only). User guide:
[configuration/mcp.mdx](../configuration/mcp.mdx) "Sign in with OAuth".

- **Lifetimes and levels** (`src/lib/mcp/oauth-flow.ts`). An authorization code
  lives 60 s and is single use; a pending approval lives 10 minutes; an access
  token lives 30 days (`ACCESS_TOKEN_TTL_MS`). The refresh token is
  `odr_` + 64 hex, valid 90 days (`OAUTH_REFRESH_WINDOW_MS`,
  `src/lib/access-token-records.ts`) and single use. Levels map to scopes in
  `OAUTH_LEVELS`: `read` = `read:state`, `read:conversations`; `message` adds
  `tell`; `operate` adds `operate`; `approve` adds `approve`.
- **Record fields.** An OAuth access token is a `kind: 'token'` record that
  also carries `oauthClientId` (`odc_` + 32 hex), `oauthFamilyId` (32 hex, the
  sign-in) and `expiresAt` (ISO 8601). `oauthFieldsValid`
  (`src/lib/access-token-records.ts`) requires all three or none, only on
  `kind: 'token'`, and never together with the agent fields; anything else
  makes the registry file corrupt. `createAccessToken` refuses `admin`,
  `forward`, `read:settings`, `read:costs` and `read:events` on an OAuth token.
  The resolved credential is `{ kind: 'token', tokenId, scopes, oauthClientId }`.
- **Expiry.** `verifyAccessToken` and `listActiveRecordsOfKind` treat a record
  at or past `expiresAt` as inactive; `readActiveAccessTokenRecord` does not,
  so an expired token can still end its sign-in through `POST /oauth/mcp/revoke`.
  Expiry fires no `onAccessTokensRevoked` event: `/mcp` is stateless, so the
  next request fails, but a long-lived `/ws/*` socket is not closed at expiry.
- **The store.** `~/.overdeck/mcp-oauth.json` (`src/lib/mcp/oauth-store.ts`,
  mode 0600, temp file plus rename) holds registered clients and sign-ins
  (families). A family stores its refresh token only as a SHA-256 digest, plus
  up to 20 digests of retired refresh tokens for reuse detection, and names its
  current access token by `accessTokenId`. Every read prunes families ended
  more than 7 days ago and clients with no family created more than 24 h ago.
  A malformed file throws and is never overwritten. Approvals and authorization
  codes live only in memory (`src/lib/mcp/oauth-service.ts`).
- **Rotation and theft.** Each refresh replaces both tokens and revokes the
  family's other access tokens. A retired refresh token, a reused authorization
  code, or a current access token revoked by another path (Settings → Access
  Tokens, `pan token revoke`) ends the whole family.
- **Issuer allowlist.** Every metadata URL is built from the trusted origin
  (`getTrustedOrigins()`) whose host equals the request's `Host`, then
  `X-Forwarded-Host`; a Funnel request uses the Funnel base. The raw header is
  never echoed, and an unknown host gets 400. The MCP SDK client refuses a
  `resource` whose origin differs from the URL it called, which is why the
  issuer follows the request.
- **Routes.** `/.well-known/oauth-protected-resource[/mcp]`,
  `/.well-known/oauth-authorization-server` and `/oauth/mcp/*` (register,
  authorize, authorize/status, token, revoke) are outside the gate's `/api/`
  and `/events/` prefixes and check their own input
  (`src/dashboard/server/routes/mcp-oauth.ts`). The gate's Funnel rule answers
  them 404 unless Public MCP is on (see "Public MCP (PAN-4947)"). The rate limits in "Public MCP (PAN-4947)" apply only to Funnel requests; `routes/mcp-oauth.ts` has no limiter of its own. The authorize page escapes every value and sends a nonce
  CSP with `connect-src 'self'`, `frame-ancestors 'none'` and `form-action 'none'`.
- **Operator routes.** `GET /api/mcp-oauth/approvals`,
  `POST /api/mcp-oauth/approvals/:id`, `GET /api/mcp-oauth/sign-ins`,
  `DELETE /api/mcp-oauth/sign-ins/:familyId` and `POST /api/mcp-oauth/issue`
  (`routes/mcp-oauth-admin.ts`) stay `admin` at the gate and then admit only
  the internal token or the root session. `pan mcp oauth` calls them.
- **Older versions.** An Overdeck that predates PAN-4945 ignores the three
  fields, so it accepts an expired OAuth access token until it is revoked.

## Scopes

Every registry credential (device or token) carries scopes from
`ACCESS_TOKEN_SCOPES` (`src/lib/access-tokens.ts`):

- `admin` satisfies every scope. Root credentials are `admin`.
- `operate` satisfies `tell`.
- `read:events`, `read:state`, `read:conversations` and `tell` are independent
  grants; only `admin` implies them.
- `approve` (PAN-4649) is an independent grant to answer blocking prompts:
  permission prompts, pane-choice menus, pi asks, Codex approvals, plan
  approvals and agent questions. Only `admin` implies it; `operate` does not.
- An unknown scope string in the registry file parses but satisfies nothing
  (`scopeSatisfies`), so a hand-edited record fails closed.

An agent token (PAN-4927 D-8) carries `AGENT_TOKEN_SCOPES[role]`
(`src/lib/mcp/agent-token.ts`). By default an agent gets only what its job needs,
so `admin`, `forward`, `read:settings` and `read:costs` are not among them:

| Role | Scopes |
| --- | --- |
| `work`, `worker`, `plan`, `strike`, `sequencer`, `knowledge`, `flywheel` | `read:events`, `read:state`, `read:conversations`, `tell`, `operate` |
| `review`, `test`, `ship` | `read:events`, `read:state`, `read:conversations`, `tell` |
| `conversation` | `read:events`, `read:state`, `read:conversations`, `tell`, `operate`, `approve` |

Pairing always grants a device `['admin']`; a hand-edited device record with
narrower scopes is honored as narrower. The one table of which scope each route
needs is `ROUTE_SCOPES` in `src/dashboard/server/route-scopes.ts`. Anything it
does not list needs `admin` (D-6):

| Scope | `METHOD path` |
| --- | --- |
| `read:events` | `GET /events/stream`, `GET /events/version`, RPC `pan.replayEvents` (PAN-4835) |
| `read:state` | `GET /api/issues`, `GET /api/issues/:id` (PAN-5171; `GET /api/issues/resource-allocated` keeps its own explicit `admin` row above it so the `:id` pattern never widens it), `GET /api/agents`, `GET /api/agent-directory`, `GET /api/flywheel/status`, `GET /api/pipeline/membership`, `GET /api/registered-projects` (PAN-5045), `GET /api/versions/self`, `GET /api/activity` (PAN-4835), `GET /api/phones/self/appearance` (PAN-7975; the handler also requires a phone credential), `GET /api/pull-requests`, `GET /api/pull-requests/conversations` (PAN-4943 W-PR1), RPC `pan.getSnapshot` (PAN-4835), `GET /api/lanes`, `GET /api/lanes/:name`, `GET /api/self/workers`, `GET /api/self/workers/:id`, `GET /api/self/workers/:id/wait`, `POST /api/self/lanes/wait` (PAN-4938), `GET /api/shutdown`, `GET /api/shutdown/preview` (PAN-5342), `GET /api/plan-usage` (PAN-6054; account emails redacted), `GET /api/notifications/pause` (PAN-6264) |
| `read:conversations` | `GET /api/conversations`, `GET /api/conversations/:id`, `GET /api/conversations/:name/messages`, `GET /api/conversations/:name/about`, `GET /api/palette/search`, `GET /api/conversations/pending-input` (explicit row, PAN-4835), `GET /api/conversations/archived`, `GET /api/conversations/auto-settle-on-merge`, `GET /api/conversations/:name/diffs/full`, `GET /api/conversations/:name/diffs/vs-main` (explicit rows, PAN-5747), `GET /api/needs-you` (PAN-4944), `GET /api/conversations/:name/pull-requests` (PAN-4943 W-PR1), `GET /api/backend-restart-recovery` (PAN-5091), `GET /api/conversations/:name/rewind/options` (PAN-5852) |
| `tell` | `POST /api/agents/:id/message`, `POST /api/agents/:id/tell`, `POST /api/conversations/:name/message`, `POST /api/conversations/:name/delete-image` (the undo of `upload-image`, PAN-4835), `PUT /api/phones/self/push-key`, `PUT /api/phones/self/notification-preferences` (PAN-5019), `DELETE /api/phones/self` (PAN-4835), `POST /api/conversations/:name/pull-requests`, `DELETE /api/conversations/:name/pull-requests`, `POST /api/conversations/:name/pull-requests/sync` (PAN-4943 W-PR1), `POST /api/self/lanes/report` (PAN-4938) |
| `operate` | WebSocket `/ws/terminal` (`WS_TERMINAL_SCOPE`), `POST /api/conversations`, `POST /api/workers`, `POST /api/versions/self/update`, `DELETE /api/versions/self/update`, `POST /api/self/workers`, `POST /api/self/lanes` (PAN-4938), `POST /api/backend-restart-recovery/resume-all`, `POST /api/backend-restart-recovery/dismiss` (PAN-5091), `POST /api/backend-restart-recovery/stop` (PAN-5803), `POST /api/backend-restart-recovery/later` (PAN-7512), `POST /api/conversations/:name/rewind` (PAN-5852, Edit from here), `POST /api/plan-usage/refresh` (PAN-6054), `POST /api/notifications/pause` (PAN-6264) |
| `approve` | `POST /api/conversations/:id/permission`, `POST /api/conversations/:id/pane-choice`, `POST /api/conversations/:id/pi-ask-answer`, `POST /api/conversations/:id/codex-approval`, `POST /api/conversations/:name/plan-action`, `POST /api/agents/:id/answer-question`, `POST /api/agents/:id/plan-action`, `POST /api/agents/:id/permissions/:requestId/respond` |
| `admin` | everything else, including `/ws/rpc`, `/ws/voice`, `/ws/autopreso`, `/ws/browser` (PAN-6038); explicit rows for `POST /api/shutdown`, `POST /api/shutdown/cancel`, `POST /api/shutdown/force-stop`, `POST /api/shutdown/force-all` (PAN-5342) |

The rows PAN-4835 added are not phone-exclusive (D-8): they widen the same
scope for a linked machine's operator token and any API token holding that
scope too, since those credentials already hold the scope as part of their
own grant. `POST /api/conversations/:name/delete-image` pairs with
`upload-image`, already `tell`. The PAN-5045 row follows the same rule; it
exposes project keys, names, paths, repos and tracker ids to every
`read:state` holder, and paths were already derivable from conversation
cwds under `read:conversations`.

**What a paired phone may use beyond its scopes.** `phone-browser-access.ts`
admits a credential of kind `phone` whose scopes satisfy `operate` to two named
lists of `admin` routes: `PHONE_BROWSER_ROUTES` (PAN-6051) and
`PHONE_MODEL_ROUTES` (PAN-8567):

| `METHOD path` | Why the phone needs it |
| --- | --- |
| `GET /api/settings/available-models` | The models to choose from |
| `GET /api/settings/openrouter/models` | The OpenRouter favorites among them |
| `GET /api/settings/harness-policy` | Which program runs which model |
| `GET /api/settings/model-access` | Which model the saved key cannot run, and why |
| `POST /api/conversations/:name/summary-fork` | Continue with another model (hand-off) |

Their scope in `ROUTE_SCOPES` stays `admin`. A row with `operate` would also open
the hand-off to connectors, and to an isolated agent for its own conversation,
past the fence on `POST /api/conversations`. The four reads answer names, prices,
programs and reasons, and no key. A phone with `operate` could already start a
conversation with any model (`POST /api/conversations`). A path on a linked
machine, `/api/conversations/@<machine>/…/summary-fork`, is not in the list, so
it stays refused.

A `:param` segment matches exactly one non-empty segment; matching is exact and
case-sensitive on the normalized path, so any mismatch needs `admin`. Three
places read the table: the remote request gate, `authorizeDashboardUpgrade`,
and the per-route helper `rejectUnauthorizedDashboardRequest` (and so
`rejectUnsafeDashboardMutationRequest`). The helper covers routes outside the
gate's prefixes, such as `GET /knowledge-viewer/*`. `GET /api/usage/spend`'s
table row is `read:costs`, which covers this machine only; its handler also
needs a credential that satisfies `admin` when `machines` names a linked
machine (PAN-6288).

A registry credential is judged by its scopes, never by its peer (D-7): a
narrow token from `127.0.0.1` still gets 403 on an `admin` route. A credential
without the required scope gets **403**
`{ "error": "insufficient_scope", "missingScope": "<scope>" }` (HTTP) or a 403
upgrade rejection. A missing or invalid credential stays **401**.

### Knowledge viewer hosts (PAN-6288)

The viewer host (`knowledge-<hex of project key>.<dashboard host>`,
`src/dashboard/server/routes/knowledge-viewer.ts`) is served before the
remote request gate sees the request, so none of the rules above apply to
it. The viewer access token arrives as `?access=<token>` on the first load,
and as the `overdeck_knowledge_viewer` cookie after that. A cookie-authorised
HTTP request is refused with 403 unless the viewer's own page sent it: an
`Origin` that does not name the viewer's own host, or no `Origin` with
`Sec-Fetch-Site: cross-site` or `same-site`, counts as another page. A
sibling workspace host (`feature-x.overdeck.localhost`) is same-site with
the viewer, so it counts too. A request authorised by `?access=` skips this
check, since the token proves the dashboard itself handed out the link. A
WebSocket upgrade is checked by `Origin` instead (unchanged by this rule).
The cookie is `SameSite=Strict` when the dashboard host contains a dot
(the viewer and the dashboard are then same-site, so `Strict` still reaches
it) and `SameSite=None` otherwise (a dashboard on `localhost`, an IP address
or a single-label host is cross-site with the viewer under any stricter
value, measured breaking every request after the first); `HttpOnly` and
`Secure` do not change.

### `/mcp` (PAN-4649)

`/mcp` serves the MCP tool module (`src/lib/mcp/`) over streamable HTTP. It is
outside the gate's `/api/` and `/events/` prefixes, so the gate does not see it,
and it is not in the route-scope table: `rejectUnauthorizedDashboardRequest`
would demand `admin` for it. The route checks the credential itself, in order:
an untrusted `Origin` that is present → 403, no internal token configured →
503, no credential → 401 (with `WWW-Authenticate: Bearer
resource_metadata="<issuer>/.well-known/oauth-protected-resource/mcp"` when the
host is a trusted origin, PAN-4945), a credential that is not `kind: 'token'` (the
internal token, the root session, a paired device) → 403, a token carrying
`admin` → 403. MCP never runs with a root credential (parent PRD D-21).

Each tool then calls an ordinary dashboard route over the loopback URL with the
caller's own Bearer token, so the route that tool proxies enforces its scope
through this table and a revoked token fails its next request. The one check
the tool layer adds is `approve` on `answer_question`, because that tool posts
to the `tell`-scoped message route. The server also lists and runs only the
tools whose `scope` the token satisfies, and `audience: 'agent'` tools only
for a token that carries `agentId` (PAN-4927 D-14); a hidden tool answers like
an unknown one. `pan mcp serve` takes the token from `OVERDECK_MCP_TOKEN` or a
0600 `OVERDECK_MCP_TOKEN_FILE`. The endpoint is stateless (a fresh MCP
server per `POST`, no session); `GET /mcp` and `DELETE /mcp` answer 405 with
`Allow: POST`. Over Tailscale Funnel, `/mcp` accepts only OAuth tokens (403 `public MCP accepts only OAuth sign-ins` otherwise) and is rate limited; see "Public MCP (PAN-4947)". See [configuration/mcp.mdx](../configuration/mcp.mdx).

#### Why `/mcp` answers 400 (PAN-6236)

`/mcp` runs the MCP SDK transport (`WebStandardStreamableHTTPServerTransport`,
`@modelcontextprotocol/sdk` 1.30.1) in stateless JSON mode: a fresh server and
transport per `POST`, `sessionIdGenerator: undefined`,
`enableJsonResponse: true`. The route's own answers are 401, 403 and 503, so
every 400 comes from the transport. The SDK supports the protocol versions
`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` and `2024-10-07`.

When the transport answers a 4xx, the route writes one activity entry,
`MCP POST /mcp <status> refused: <reason>`. Its details are JSON with the
`reason` code, the request's shape from `src/lib/mcp/mcp-refusal.ts`
(`body`: empty, not-json, object, batch or other; `count` for a batch; `keys`
from the fixed list `error`, `id`, `jsonrpc`, `method`, `params`, `result`;
`otherKeys`, a count of any other keys; `methods`, the JSON-RPC method names
that match `^[A-Za-z][A-Za-z0-9_./-]{0,63}$`, else `other`; `idType`; and
`protocolVersion`, the `MCP-Protocol-Version` header when it is a date, `other`
when it is not, null when absent), the `ingress` (`local`, `funnel`, `relay` or
`gateway`) and the OAuth `clientId`. Since PAN-6291 the details also carry
`hasSessionId` and `hasAccept` (whether the request had an `Mcp-Session-Id` or
an `Accept` header; the values are never read) and `rpcErrorCode`, the integer
JSON-RPC `error.code` of the transport's answer, else null. The SDK's message never goes into the entry, because
it can echo a header value, and no value from the body does either.

| Reason | What the request did | Status | Why that answer is specified |
| --- | --- | --- | --- |
| `invalid-json` | The body is empty or not JSON. | 400 | JSON-RPC 2.0: a body that does not parse is a parse error (-32700); Streamable HTTP answers it with 400. |
| `invalid-jsonrpc` | The body is JSON but not a JSON-RPC message, for example `{}` or a request with `"id": null`. | 400 | JSON-RPC 2.0 requires `jsonrpc: "2.0"` and a method or result; MCP forbids a null request id. |
| `unsupported-protocol-version` | The `MCP-Protocol-Version` header names a version the SDK does not support, such as `2026-06-18`. | 400 | MCP Streamable HTTP: a server that receives an unsupported `MCP-Protocol-Version` header must answer 400 Bad Request. An `initialize` with an unknown newer version in its body still gets 200: the server answers with its own version. A `server/discover` probe from a 2026-07-28 client (Claude) lands here; see below. |
| `multiple-initialize` | A batch holds `initialize` and another message. | 400 | MCP allows only one `initialize` per request (invalid request, -32600). |
| `batch-too-large` | A batch is larger than the SDK's maximum. | 400 | Invalid request (-32600). |
| `not-acceptable` | `Accept` does not list both `application/json` and `text/event-stream`. | 406 | Streamable HTTP requires the client to accept both. |
| `unsupported-media-type` | `Content-Type` is not `application/json`. | 415 | Streamable HTTP requires a JSON body. |
| `body-too-large` | The body is larger than the SDK's limit. | 413 | Payload Too Large. |
| `handler-error` | The transport failed while handling the message and reported a parse error. | 400 | The SDK answers any handling failure as a JSON-RPC parse error. |
| `other` | Any other refusal, or one the transport did not report. | 4xx | None: read the status and the request shape. |

A stock MCP SDK 1.x client session draws no 400. The test
`src/dashboard/server/__tests__/mcp-sdk-client-session.test.ts` connects the
SDK's own `Client` and `StreamableHTTPClientTransport` through the real remote
request gate and the real `/mcp` route (initialize, `notifications/initialized`,
`tools/list`, `tools/call`, `ping`, close). Every `POST` succeeds, a `GET` from
the client may only get 405 (the route offers no standalone SSE stream, and the
SDK treats 405 as "no stream"), and no refusal entry is written. So `/mcp` is correct for the
stock request shape, and each 400 above is the specified answer to a malformed
or unsupported request. A 2026-07-28 client is not a stock 1.x client: Claude's
400 is its version probe, explained in the next paragraph. ChatGPT's 400 of
2026-12-06 predates the refusal entry and its cause is not recorded; #6293
reads its entry on the next live connect.

**The 2026-07-28 version probe (PAN-6291).** On 2026-12-07 the live log showed
claude.ai, over the relay, send `server/discover` with the header
`MCP-Protocol-Version: 2026-07-28` and draw 400, then send `initialize`,
`notifications/initialized` and `tools/list` in the same second and get
200/202/200. A client of the 2026-07-28 MCP revision (SDK v2) sends this probe
first to learn which revision the server speaks. SDK 1.30.1 refuses the header
with 400 and JSON-RPC code -32000, and the SDK v2 client classifies any such
non-auth, non-5xx JSON-RPC error as `legacy`, so it falls back to the 2025
`initialize` handshake. The 400 is correct: the newest revision `/mcp`
implements (2025-11-25) requires 400 for an unsupported `MCP-Protocol-Version`,
and an SDK v2 server answers a revision it does not serve the same way. So the
route logs that one shape as expected. A refusal is an expected version probe
when the status is 400, the reason is `unsupported-protocol-version`, the body
is a single object whose only method is `server/discover`, and its dated
`protocolVersion` sorts after the SDK's `LATEST_PROTOCOL_VERSION`. Its entry is
`info`, reads `MCP POST /mcp 400 expected version probe: server/discover
2026-07-28` and carries `expected: 'version-probe'`; on a public ingress the
funnel middleware writes no entry for it (PAN-6731) — the route's own entry is
the record, and a routine handshake call (200/202/200) writes no funnel entry
either. Every other
refusal stays `warn`, including a `tools/list` sent with a `2026-07-28` header,
and its funnel entry reads `Public MCP POST /mcp <status> (refused: <reason>)`.
The route passes the reason to the funnel middleware through a note keyed by
the request (`src/dashboard/server/mcp-refusal-note.ts`), so the middleware
still never reads the body. Claude does not send the probe on every connect:
most of its connects draw no 400. The ChatGPT 400 of 2026-12-06 predates the
refusal entry, so its cause is unrecorded. Moving `/mcp` to SDK v2 (PAN-5082)
would serve the probe and end the 400; because the rule compares with the SDK's
`LATEST_PROTOCOL_VERSION`, the probe then stops counting as expected on its
own. The test `src/dashboard/server/__tests__/mcp-version-probe.test.ts`
replays the claude.ai sequence through the gate, the funnel middleware and the
route.

### The agent socket (PAN-5754)

The primary dashboard also serves its HTTP app on
`~/.overdeck/agent-api/dashboard.sock` (directory `0700`, socket `0600`,
`src/dashboard/server/agent-api-socket.ts`). A Unix-socket request has no
peer address, so it is never a trusted local caller and passes the gate only
with a credential. An isolated agent's CLI uses it with its agent token
(`dashboardFetch`), falling back to TCP only when the socket is missing,
refused or blocked.

### Hook and self-report routes (PAN-5754 D-16)

The routes hooks and in-pane helpers call (`POST /api/agents/:id/heartbeat`,
`work-complete`, `stuck`, `plan-checklist`, the internal permission request,
`/api/hooks/*`, the memory hook routes, conversation `control-ack`) accept the
internal token or an agent token that speaks for itself: the path `:id`, or the
owner of the body's `session_id` (`routes/self-or-internal.ts`). A token for
another agent gets **403** `{ "code": "not-self" }`. A fresh session passes
only when the body claims the token's own agent; a session id that is not one
path segment, two different session keys, or a session that either owner
index (agents or conversations) records for someone else gets **403**
`not-self` (PAN-6287). `complete-planning` admits an agent token only as the
issue's own planner, and any other credential needs `admin`. Specialists
`auto-complete` admits an agent token only as a review or test agent of the
body's issue. `classify-completion` has no handler auth, so its `tell` row
admits any `tell`-scoped token (it only classifies text).

For an agent token, the three memory hook routes (`/api/memory/inject`,
`/api/memory/session/start`, `/api/memory/turn`) take the memory identity and
the trusted transcript path from the token alone (`routes/memory-hook-subject.ts`,
PAN-6287): the body's `identity`, `agent_id` and `conversation` are ignored,
never used to select the memory. `agentId` never selects the memory identity
either, but it is still checked as the caller's claim for the session-owner
check above, so an agent token's body naming another agent's `agentId` still
gets **403** `not-self`. The internal token is unaffected: it may still send
`identity` and the handlers honor it exactly as before.

### `/api/self/*` (PAN-4927)

A self route acts for the agent that calls it. The route-scope table admits it
by scope like any other route: `GET /api/self/jobs/:id` and
`GET /api/self/jobs/:id/wait` need `read:state`. The handler then requires an
agent token, a `token` credential with `agentId` (`src/dashboard/server/self-caller.ts`).
Every other credential gets **403**
`{ "error": "self routes need an agent token", "code": "not-an-agent-token" }`,
including the internal token, the root session, a device, a plain token and an
unauthenticated local call that the gate let through. A token whose agent has
no `state.json` (or an empty workspace), or whose conversation has no row,
gets **404** `{ "code": "agent-gone" }`. The agent always comes from the
token; a self route never reads an agent, issue or conversation from the body,
query or headers.

`POST /api/self/cli` (`read:state`, PAN-5754 D-7) runs a forwarded `pan` verb
for an isolated agent: `{ argv, stdin? }` is matched against the closed table in
`services/self-cli-verbs/`; a role the row does not list gets **403**
`role-not-allowed`, an argv no row matches **404** `verb-not-forwarded`, and a
disallowed flag, another issue or a path outside the caller's workspace **400**.
The job keeps whole stdout and stderr up to 4 MiB; `longRunning` rows get 24 h.

Self routes that run a CLI-only operation start a **job**
(`src/dashboard/server/services/self-jobs.ts`). A job runs one verb from a
closed set of `pan` commands (`services/self-job-argv.ts`), with argv built
only from validated pieces, so caller text never lands before the verb's
fixed prefix or as a flag. It runs through `execFile` in the agent's
workspace, or the conversation's `cwd`, with only that agent's identity
variables: `OVERDECK_AGENT_ID` for an agent; for a conversation, both
`OVERDECK_CONVERSATION` and `OVERDECK_AGENT_ID` set to its tmux session (not
its name), as its own launcher exports them, so `pan handoff self` and
`pan task claim` resolve to it, plus `OVERDECK_ISSUE_ID` and
`OVERDECK_DASHBOARD_URL`. Identity variables the dashboard inherited, and any
MCP token, are removed. A job times out after 15 minutes and keeps the last
16 KiB of stdout and of stderr. Only its owner can read it; another agent's
job, like an unknown id, gets **404** `{ "code": "unknown-job" }`. Jobs live in
dashboard memory: a finished job is dropped one hour after it ends, at most
200 are held, and a dashboard restart forgets them all.

A wait blocks at most 50 s (`timeoutMs` 1–50,000, default 50,000; anything
else is **400** `bad-timeout`) and returns early when the job ends. It answers
`{ "status": "done", … }` with the exit code and output, or
`{ "status": "running", …, "next": { "tool": "wait_job", "arguments": { "jobId" } } }`,
the call to make again.

The workflow routes (PAN-4927 W-SELF2): `POST /api/self/tasks/claim`,
`/tasks/done`, `/tasks/block`, `/handoff`, `/worker-report` need `tell`;
`POST /api/self/done` needs `operate`, so review, test and ship tokens get the
gate's 403 `missingScope: operate`. Each takes the issue from the agent's
state, never the body; a caller without an issue gets **409** `no-issue` on
the task and done routes; `worker-report` answers **403** `not-a-worker` to
any caller that is not a worker agent; a bad body is **400** `bad-body` or
`bad-request`; a bad id is **400** `bad-job-arg`; a full job store is **429**
`too-many-jobs`. Each starts a job, waits up to 50 s and answers 200 with the
job answer. `handoff` never passes `--cwd` or `--allow-primary`, so the new
conversation inherits the caller's cwd.

The accepted risk: a job runs `pan` with the dashboard user's rights, so the
closed verb set, the argv builder and the token-only caller are the boundary.

PAN-4938 (W-DEL1) adds seven self routes for delegation and lanes
(`routes/self-workers.ts`, `routes/self-lanes.ts`):

| Route | Scope | What it does |
| --- | --- | --- |
| `POST /api/self/workers` | `operate` | Starts a worker on the caller's issue with the caller as parent (an agent's id, a conversation's `conv-<name>`); body `issueId` and `parentId` are ignored. **409** `no-issue` for a caller without an issue. |
| `GET /api/self/workers` | `read:state` | The caller's workers, local and stand-ins for workers on linked machines. |
| `GET /api/self/workers/:id` | `read:state` | One of the caller's workers. |
| `GET /api/self/workers/:id/wait` | `read:state` | Waits at most 50 s for the worker's report (`afterSeq`, `timeoutMs`); answers `done`, `ended` or `running` with `next`. The startup grace counts from the worker's launch. |
| `POST /api/self/lanes` | `operate` | Launches a lane with the calling conversation as parent; body `parent` and `force` are dropped. **409** `not-a-conversation` for an agent. |
| `POST /api/self/lanes/wait` | `read:state` | Waits at most 50 s for the next report of `run`'s lanes or the caller's lanes. **409** `not-a-conversation` for an agent without `run`; **400** `bad-cursor`. |
| `POST /api/self/lanes/report` | `tell` | Files the lane's report through a `lane-report` job. **409** `not-a-lane` unless the caller is a lane conversation. |

A worker belongs to the caller when its `worker.json` or stand-in `remote.json`
names the caller's parent id; another agent's worker gets **404**
`{ "code": "unknown-worker" }`, like an unknown id.

`POST /api/fleet/issues/:id/start` starts an issue on this machine only for an
`odk_` token caller (the MCP `start_issue` tool), through
`spawnIssueAgentForRoute`, the Start button's gates; every other caller still
gets **400** `use-local-start`, because the CLI starts locally itself. When a
token's call is forwarded to a linked machine, an agent-kind agent token is
forwarded with actor `{ agentId }` (PAN-4927 D-9); any other token goes as the
operator, and every token carries its scopes as the ceiling.

A `connector` credential (PAN-4950 D-5) may call `POST /api/fleet/conversations`,
`POST /api/fleet/workers` and `POST /api/fleet/issues/:id/start` through its link
channel for a target on this machine: it acts as the operator with its scopes
as the ceiling and never creates a Fly machine. Any other target answers
**403** `{ "code": "connector-local-only" }` before any side effect. Every other
fleet route still refuses channel callers.

Secret requests (PAN-4941, W-SEC1) are self routes too.
`POST /api/self/secret-requests` (`tell`) takes `{ name, prompt, timeoutMs? }`:
`name` matches `^[A-Z][A-Z0-9_]{0,63}$`, `prompt` is 1–300 characters and
`timeoutMs` is 60,000–3,600,000 (default 600,000); bad input is **400**
`bad-name`, `bad-prompt`, `bad-timeout` or `bad-body`. It answers **201** with
`{ requestId, status: "pending", expiresAt, next }`, or **200** with the
agent's pending request for the same name. An agent may hold 20 pending
requests (**429** `too-many-requests`). `GET /api/self/secret-requests/:id/wait`
(`read:state`) blocks at most 50 s and answers `pending` with `next`,
`delivered` with `file` (a path, never the value), `declined` or `expired`.
Only the requesting agent can wait on its request. Requests survive a dashboard
restart: the store (`src/dashboard/server/services/agent-requests.ts`) writes
them through to `overdeck.db` (`agent_requests`, metadata only, never a value)
and reloads pending and recently ended ones on first use (PAN-5986). A wait on
a request that expired while the dashboard was down, ended over an hour ago,
or belongs to another agent answers **404** `unknown-request`, and the agent
calls `request_secret` again. The MCP tools over these routes
are `request_secret` and `secret_wait`.

Pull request watches and links (PAN-4943, W-PR1) are self routes too.
`POST /api/self/pull-request-watches` (`tell`) takes `{ url }`, a GitHub pull
request URL (a GitLab merge request answers **400** `invalid-url`); it answers
**201** `{ watch, created: true, linked, linkError? }`, or **200**
`{ watch, created: false }` for a duplicate. A failed GitHub read answers
**502** `pr-read-failed`; an already-merged or -closed PR answers **409**
`{ code: "pr-finished", state }`. An agent may hold 20 watches (**429**
`too-many-watches`); 50 watches may exist in total (**429** `watch-limit`).
`GET /api/self/pull-request-watches` (`read:state`) answers `{ watches }`, the
caller's own rows only. `DELETE /api/self/pull-request-watches/:id` (`tell`)
answers **200** `{ removed: true, id }`, or **404** `unknown-watch` for an
unknown id or another owner's id. `POST /api/self/pull-requests` (`tell`)
takes `{ ref }` and links it to the caller's own conversation when one exists
(a conversation token always; an agent token only when a specialist
conversation row exists for it); otherwise **404**
`{ code: "no-conversation" }`. The MCP tools over these routes are
`watch_pull_request`, `list_pull_request_watches`, `unwatch_pull_request` and
`link_pull_request`.

`POST /api/self/chat-answer-files` (`tell`, PAN-8250) takes `{ message, files }`:
the id of a message from a connected chat, and at most 40 paths of files for the
answer to it. Only the token of a conversation may call it (**403**
`not-a-conversation`). It copies the files at once and answers **200**
`{ kept: [{ name, size }], refused: [{ name, why }], folders, note }`; every call
replaces the files of the one before, and an empty list takes all back. A file must
lie in the conversation's folder, its project or its scratch folder, and may not
hold a key, a password or a sign-in. For Google Chat a file that no message brings
unchanged as text is kept as a download link (PAN-8329). A message of another conversation answers
**404** `unknown-message`; **409** is `answer-made`, `no-files-here` or
`no-connected-chats`. The MCP tool is `attach_chat_files`. See
`src/dashboard/server/services/chat-answer-files.ts`.

`POST /api/self/chat-messages` (`tell`, PAN-8348) takes
`{ text?, files?, replyTo?, place? }`: a message that a conversation prepares for its
connected Slack channel or Google Chat space. It needs a text of at most 10,000
characters, or at most 40 paths of files, or both. `replyTo` is the id of an earlier
chat message, whose thread the message goes into. `place` is the name or the id of a
connected place, for a conversation that has several. The conversation comes from the
token, never from the body. The call sends nothing: it answers **200**
`{ status: "waits", place, service, thread, replaced, kept, refused, folders, note }`,
where `thread` is `new` or `reply` and `replaced` says that an older message, which
still waited, was dropped. Only the owner decides whether it goes out: with Send in "To approve", or with a
countdown that they switched on for the person (PAN-8410).

| Status | `code` | When |
| --- | --- | --- |
| **400** | `bad-body` | Neither text nor files, or a field has the wrong form |
| **400** | `too-long` | The text has more than 10,000 characters |
| **403** | `not-a-conversation` | The token belongs to an agent |
| **403** | `not-an-agent-token` | The credential is no agent token |
| **404** | `agent-gone` | The conversation of the token does not exist any more |
| **404** | `unknown-message` | `replyTo` names no earlier message of a place of this conversation |
| **409** | `no-connected-chats` | No chat is connected on this machine |
| **409** | `no-connected-place` | The conversation has no connected place |
| **409** | `choose-place` | It has several and `place` names none of them; the text lists them |
| **409** | `chat-off` | The service is switched off or not connected |
| **409** | `no-files-here` | The place refused files before |
| **409** | `nothing-to-send` | There is no text, and no file could be kept |
| **409** | `being-sent` | The owner sends the message before this one right now |

The files follow the rules of `chat-answer-files`. The MCP tool is
`prepare_chat_message`. See `src/dashboard/server/services/chat-prepared-messages.ts`.

`POST /api/self/mcp-tools` (`read:state`, PAN-8349) is what the tool server of a
running session (`pan mcp serve`) calls to notice that an update changed the
Overdeck tools. It takes `{ session, startedAt, digest, outdated }`: a random id
and the start time of that process, the digest of the list its harness last read,
and, when the harness did not read a newer list, `{ digest, added, changed }` of
that list. It answers **200** `{ digest, tools? }`, the digest of the list that
`POST /mcp` shows to the same token, with the list itself only when the caller
does not know it yet. A bad body is **400** `bad-body`; unknown fields are ignored,
because tool servers of older builds call it. The reports of conversations stay in
the memory of the dashboard for 3 minutes. See `src/lib/mcp/tool-list.ts` and
`src/lib/overdeck/mcp-tool-reports.ts`.

Machine-link requests (PAN-4942, W-LINK1) work the same way.
`POST /api/self/machine-link-requests` (`tell`) takes `{ hint }`: the trimmed
hint is 1–200 characters with no control characters, else **400** `bad-hint`
(or `bad-body`). It answers **201** with
`{ requestId, status: "pending", expiresAt, next }`, or **200** with the
agent's pending request for the same hint (compared trimmed and
case-insensitive). The request expires after 24 hours, and it counts against
the same limit of 20 pending requests as secret requests (**429**
`too-many-requests`). `GET /api/self/machine-link-requests/:id/wait`
(`read:state`) blocks at most 50 s and answers `pending` with `next`, `linked`
with `machine` (`{ environmentId, label }`), `declined` or `expired`. Each wait
route answers only its own kind: a secret request's id on the machine-link wait,
or a machine-link request's id on the secret wait, is **404**
`unknown-request` at once. The MCP tools over these routes are `link_machine`
and `link_machine_wait`.

Memory routes (PAN-4940, W-MEM1) are self routes too.
`POST /api/self/memory/facts` (`tell`) takes
`{ id, type, description, title?, body?, tags?, store? }`: `id` matches
`^[a-z0-9][a-z0-9-]{0,79}$`, `type` is one of `feedback`, `project`,
`reference`, `user`, `description` is 1–200 characters on one line, `title`
(optional) is 1–200 characters on one line, `body` (optional) is at most
16,384 characters, `tags` (optional) is at most 20 tags each matching
`^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$`, and `store` (optional) is `project`,
`user` or `machine` (`project` by default, `user` for `type: "user"`; `type:
"user"` with `store: "project"` is refused). It runs
`pan memory add <id> --type=… --description=… [--title=…] [--body=…]
[--tags=…] [--user|--machine] --json`. `POST /api/self/memory/search`
(`read:state`) takes `{ query, limit? }`: `query` is 1–500 characters and
`limit` (optional) is an integer 1–20 (default 10), and it runs
`pan memory search --limit=<n> --facts --json -- <query>`. Both run in the
caller's cwd, wait up to 50 s and answer 200 with the job answer; a bad body
is **400** `bad-body`, a bad field is **400** `bad-request`, a bad argv piece
is **400** `bad-job-arg`, and a full job store is **429** `too-many-jobs`. The
MCP tools over these routes are `memory_add` and `memory_search`.

### Agent questions (`/api/questions`, PAN-7201)

An agent asks the operator a question and carries on
(`src/dashboard/server/services/agent-questions.ts`).

- `POST /api/questions` and `POST /api/questions/:id/resolve` need `tell`. An
  agent token acts for its own agent or conversation; the internal token names
  it in `from`. Every other credential is **403** `not-an-agent-token`.
- `GET /api/questions` needs `read:conversations`. An agent token, isolated or
  not, gets only its own questions.
- `GET /api/needs-you`, and with it the MCP tool `list_pending_input`, lists
  every open question for every caller of that route, also when the asker has
  ended (PAN-8361). An agent token gets the title, the asker (`askedBy`,
  `askerEnded`), the issue, the project and the time. It never gets the
  background, the choices, the link or the answer: the dashboard has those. `GET
  /api/needs-you/feeds` leaves the questions out for such a token.
- `POST /api/questions/:id/answer` and `/dismiss` need `approve`, and the
  handler accepts only a person's own credential: the root session, a paired
  device or a paired phone. Everything else is **403** `operator-only`. An
  answer is a message in the operator's name, a conversation's agent token
  holds `approve`, and every unisolated agent on this machine can read the
  internal token, so none of those may answer.

### Messages of other people (`/api/to-approve`, PAN-7881)

`GET /api/to-approve`, `GET /api/to-approve/:id/files/:n` (a file that came
with the message, PAN-7891), `POST /api/to-approve/:id/approve`, `POST
/api/to-approve/:id/decline`, `POST /api/to-approve/notice-seen` and the four
routes of the countdown (PAN-8246: `POST /api/to-approve/:id/automatic`,
`/:id/hold`, `/:id/answer-first` and `POST /api/to-approve/people`) need
`approve`, the GETs too, and the handler accepts only a person's own credential:
the root session, a paired device or a paired phone. Everything else is **403**
`owner-only`: an approval hands a text of somebody else to a model, and every
unisolated agent on this machine can read the internal token. Who may switch on
a countdown decides about texts that nobody reads first, so those routes have the
same rule, and the list of the people is only in the feed of the first GET. They
also serve the countdown of messages of Overdeck (PAN-8410): there `automatic`
answers **400** `no-person` when nobody can be sure whom the message is for, and
**409** `people-not-read` when Overdeck cannot read who is in the place. `people`
also takes `{ asker, mayStartWork }` (PAN-8477), which lets a person ask for work
in a connected chat place; an `asker` that the feed does not list is **404**
`unknown-asker`. The feed
`toApprove` of `GET /api/needs-you/feeds` follows the same rule. This is no
boundary against a process of the server's OS user, which can read the database and the files that wait.

### Files outside of the projects (`/api/explorer/outside`, PAN-7858)

These routes (`routes/explorer-outside.ts`) are the only way to allow a file
outside of the home folder and the projects. All five need `admin`.

- `GET /api/explorer/outside?path=` (or `root=` and `path=` for a link in an
  explorer root) answers the state of the file, and `mayAllow`. A GET never
  gives a permission, whatever its parameters say.
- `POST /api/explorer/outside/open` allows one file until the server restarts.
  `POST /api/explorer/outside/folders` allows a folder. Each sends back what the
  page showed; when that is no longer true, the answer is **409** `changed` with
  the new state, and nothing is stored.
- `GET /api/explorer/outside/folders` lists the folders, and `DELETE` with
  `path=` removes one. The next read of a file in it is refused.

The POST and DELETE routes pass the mutation guard (origin and CSRF), then
accept only a person's own credential: the root session or a paired device.
Every other caller is **403** `person-only`: an agent token, the internal token
(every unisolated agent on this machine can read it), an API token, a linked
machine, a connector and a team member. The phone app is refused earlier, because
`PHONE_TOKEN_SCOPES` never holds `admin`.

### Agent requests (`/api/agent-requests`)

The operator answers agent requests here
(`src/dashboard/server/routes/agent-requests.ts`).

- `GET /api/agent-requests` needs `read:conversations` and answers the pending
  requests for the Decisions panel: a secret request's `name` and `prompt`,
  a machine-link request's `hint`, or a sign-in's site and reason, with `tabId`
  and `why` when it is on a tab of Overdeck's browser. A sign-in in the person's
  own browser, and a secret request that names a page, carry the public address
  as `url` (PAN-7838). Each row also carries the requesting
  caller's `issueId`, or `null`. It never answers a value, a result or the
  agent's directory.
- `POST /api/agent-requests/:id/secret` (`{ value }`, at most 65,536 bytes),
  `POST /api/agent-requests/:id/linked` and
  `POST /api/agent-requests/:id/decline` have no route-scope row, so the
  gate refuses every registry credential (a token, device, machine or phone,
  even one holding `approve`) with **403** `insufficient_scope`. The handler
  also accepts only the internal token or the root session (**403**
  `root-only`), and runs the CSRF and Origin checks for the root session.
- Delivery writes the value to `<agent dir>/secrets/<name>` (0600 in a 0700
  directory) and marks the request `delivered`. When the agent no longer holds
  an active agent token, the request expires, no file is written and the
  answer is **409** `agent-stopped`. A request that is no longer pending is
  **409** `not-pending`.
- `POST /api/agent-requests/:id/sign-in` (`{ outcome: 'done' | 'declined' }`)
  ends a sign-in (PAN-7797), and `POST /api/agent-requests/:id/sign-in/open`
  answers the tab to sign in on, `{ requestId, status, tabId }`, and opens it
  again when it is gone. A sign-in in the person's own browser has no tab, so
  `/open` answers it **409** `own-browser`. Both need `admin` in the scope table, and paired
  phones with `operate` reach them through `PHONE_BROWSER_ROUTES`. The handler
  accepts only a person's session (`isPersonCredential`): the internal token,
  an agent token, a connector and a linked machine get **403** `person-only`,
  because an agent must not end its own sign-in. Other answers: **400**
  `bad-outcome`, **404** `unknown-request`, **409** `wrong-kind` and, for an
  answer to an ended request, **409** `not-pending`. A sign-in on `/secret`,
  `/linked` or `/decline` is **409** `wrong-kind`.
- The value is never echoed, logged or put in an activity entry. A malformed
  body is **400** with a fixed message, and a failed write logs only the
  error's name. Revoking an agent's tokens deletes its `secrets/` directory.
- `/linked` resolves a machine-link request after the operator linked a
  machine. It reads only `environmentId` from the body (a string of 1–200
  characters, else **400** `bad-environment-id`) and ignores every other
  field, such as a `label` or a pairing link. It finds the active link with
  that environment id in the link store; an unknown or revoked one is **400**
  `unknown-machine`. The label it stores and answers is the link's own. It
  answers **200** `{ requestId, status: "linked", machine }`. A secret request
  is **409** `wrong-kind`, an ended request **409** `not-pending`, and an agent
  that no longer holds an active agent token **409** `agent-stopped` (the
  request expires; the machine stays linked). `/secret` answers **409**
  `wrong-kind` for a machine-link request.
- `/decline` declines a pending request of either kind.

Only root credentials may create or revoke access tokens, issue pairing
credentials, or revoke a device other than the caller's own (D-11). A device or
token credential gets 403 on those operations, even with `admin`.

A Bearer-borne access token skips the CSRF check in
`rejectUnsafeDashboardMutationRequest`, and a non-GET request with no `Origin`
and no `Referer` passes origin validation when it carries
`Authorization: Bearer odk_…` (FR-9) or a valid internal token in
`x-overdeck-internal-token` (PAN-6087). A browser cannot attach either header to
a cross-site request without a CORS preflight the server does not grant. Device
and root-session requests keep both checks.

A route that calls `validateOrigin(request)` directly (for example the
`/api/conversations/:name/archive`, `unarchive`, `pane-choice`, `move` and
`schedules` routes) accepts the internal token that `callDashboard` sends, so a
CLI verb that uses it needs no `Origin` (PAN-6087). The token never overrides a
header that is present: a write with an untrusted `Origin`, or with no `Origin`
and an untrusted `Referer`, is still 403. A CLI verb that uses raw `fetch`
without a credential still needs one of the two, usually
`Origin: getDashboardApiUrl()`; without it the route answers 403
`Missing origin`. The origin check is not authentication: authentication and
scope checks run separately.

## Session mint

`POST /api/dashboard/session` (`routes/dashboard-session.ts`,
`dashboardSessionRouteLayer`) is the only way a browser acquires the session
cookie. It requires a trusted (or absent) `Origin`.

A request that authenticates as an **access token** gets **403** and no
`Set-Cookie` (D-12): token clients send the Bearer header on every request.
This check runs before the loopback check, so peer trust cannot turn a token
into a root session. A request that authenticates as a **device** gets the CSRF
token and a refreshed `overdeck_device` cookie, and never `overdeck_session`
(FR-16): a device must never be upgraded to the unrevocable root session.
Otherwise the mint passes when any of these is true:

- the internal token is present (header, Bearer, or the one-time
  `#overdeck_token` URL-hash bootstrap `pan up`/`pan dev` inject), or
- the request's real TCP peer is a **loopback peer** — `127.0.0.1`/`::1`, or
  the managed Traefik container (`overdeck-traefik`) forwarding a browser on
  this machine (`peerIsManagedTraefikForLocalClient`, the case
  `overdeck.localhost` hits), or, for a dashboard that runs in a container,
  a peer inside one of its attached-network subnets
  (`peerIsLocalContainerNetwork`) — or
- the request already carries a valid session cookie or internal token
  (`rejectUnauthorizedDashboardRequest`), so a mint from an already-trusted
  caller just refreshes the cookie's rolling `Max-Age`.

Peer trust reads the real TCP peer (`request.remoteAddress`). A Docker peer
is trusted only when it **is** the managed Traefik (PAN-5697): its address must
be one of the addresses Docker reports for the `overdeck-traefik` container.
Any other container — a workspace dev stack running a project's own code — is
treated like a LAN peer and needs a credential, whatever headers it sends.
Traefik's address is not fixed: it joins every workspace network, and its
default route (the source IP the dashboard sees) moves as networks attach. So
`src/dashboard/server/managed-traefik-identity.ts` reads it from the Docker
Engine API over the Docker unix socket (`DOCKER_HOST=unix://…`, else
`/var/run/docker.sock`) and caches it for 15 seconds; an unknown Docker peer
re-reads it at most every 2 seconds, and a cache older than 60 seconds is not
trusted. The remote request gate middleware and the workspace wake handler
refresh it before they judge a request. A forward DNS lookup of
`overdeck-traefik` is not used: any compose service can claim that network
alias. When the host dashboard cannot read Docker, no Docker peer is trusted, so
a browser on `overdeck.localhost` cannot mint; `http://localhost:3011` (a
loopback peer) still works.

A dashboard that itself runs inside a container (an Overdeck dev or UAT stack)
keeps the older, wider rule: it trusts any peer inside one of its own
attached-network subnets (`peerIsLocalContainerNetwork`). That peer check does
not read `X-Forwarded-For`, but `isTrustedLocalCaller` still applies
`dashboard.require_token_mint`: with the toggle on, a container peer whose
request carries `X-Forwarded-For`, `X-Forwarded-Host` or `Forwarded` is
refused, and that includes every request Traefik or the stack's Vite proxy
forwards. With the toggle off
(the default), two peers mint there — Traefik, and the stack's own Vite
frontend, whose `/api` proxy carries the page-host session mint ("Two-host
mint" below) and appends the client it accepted to `X-Forwarded-For`
(PAN-6231). Any container that can reach that Vite server can use
the proxy, so narrowing to Traefik would not protect that dashboard. Other
containers on the stack's networks are therefore still trusted by that stack's
dashboard; this is a known gap tracked in PAN-5810, and it does not affect the
host dashboard.

The MCP sign-in card does not use that wider rule (PAN-7030). On a dashboard in
a container, `signInOriginOf` (`src/dashboard/server/routes/mcp-oauth.ts`)
records a peer on an attached network as another device with no address
(`peerIsOnContainerNetwork`), because the peer may forward for a client on any
machine. The operator's own browser therefore also shows as another device on a
dev or UAT stack.

The Traefik peer must also forward a local client (PAN-4299): Traefik connects
from its own address for every client it forwards, LAN clients and other
containers included, so the rightmost `X-Forwarded-For` entry must be loopback
or exactly the gateway of one of Traefik's networks. Traefik appends that
rightmost entry itself, so a caller can prepend fake entries but cannot replace
it. A local browser shows up there as the bridge gateway (for example
`172.23.0.1`, the host's own address on that bridge), because it reaches
Traefik through docker-proxy. A container that calls Traefik directly shows up
as its own bridge IP, which is no gateway, so it is refused. A Traefik request
without the header is refused. In-container peers are not
judged by the forwarded client; with `require_token_mint` on, they are refused
whenever they carry a forwarding header.

A literal-loopback peer is judged by the client it forwards for (PAN-6231).
When its request carries `X-Forwarded-For` and the last entry is not a loopback
address (`127.0.0.0/8`, `::1`, or an IPv4-mapped form of the first), a
host-local proxy forwarded a client from another machine, so the request is not
a trusted local caller, whatever `require_token_mint` says. A last entry that
is empty or not an IP address counts as not loopback. The `pan dev` UI server
sets the header on its `/api` and `/ws` proxy (`xfwd` in
`src/dashboard/frontend/vite.config.ts`), so a client that reaches the dev UI
from another machine needs a credential. That server listens on `127.0.0.1`
unless Traefik has to reach it (Traefik enabled, or a stack in a container) or
`OVERDECK_DEV_UI_HOST` names another address (`src/lib/dev-ui-host.ts`).

With
`dashboard.require_token_mint: true` (see "Remote request gate"), a
literal-loopback peer that carries `X-Forwarded-For` (whatever its last entry),
`X-Forwarded-Host` or `Forwarded` is no longer trusted: that is a host-local
reverse proxy (Tailscale
Serve and cloudflared target `http://127.0.0.1:<port>`) forwarding a remote
visitor. A local caller still mints whatever the toggle says (PAN-5344): a
loopback peer with no forwarding header (a browser on `localhost:3011`) and a
managed-Traefik peer whose forwarded client is local (a browser on
`overdeck.localhost`). The `pan dev` UI on `http://localhost:<dashboard.port>`
forwards every request, so with the toggle on it signs in through the
`#overdeck_token` link `pan dev` prints. `isTrustedLocalCaller`
(`dashboard-auth.ts`) is the one
rule; the mint, the remote request gate and the account routes all call it.

**Two-host mint** — when `VITE_API_URL` puts the API on a different host than
the page (a workspace dev stack, PAN-3711), `ensureDashboardSession()`
(`wsTransport.ts`) mints on both hosts in parallel; the cookie is host-only, so
each host needs its own mint.

## Loopback pages

Three pages sit outside `/api/`, so the remote request gate does not judge them. Each one answers
404 unless the browser is a loopback peer, the request has no forwarding header and it did not come
through a public ingress. A cookie cannot protect them: the dashboard may be open on
`overdeck.localhost` while the other site returns to this machine's own address. The one-time state
value does, and only a root credential on this machine can obtain one.

| Page | What it does |
| --- | --- |
| `GET /oauth/account/callback` | Finishes the overdeck.ai sign-in (`routes/account.ts`) |
| `GET /oauth/github-app/start` | Posts the GitHub App manifest to GitHub (`routes/github-app.ts`) |
| `GET /oauth/github-app/callback` | Trades GitHub's one-time code for the App's files |

`POST /api/github/app/connect` creates the state for the two GitHub pages. It needs the mutation
guard, a root session or the internal token, and `isTrustedLocalCaller`. The state works once, for
60 minutes. The code, the App's key and its webhook secret never appear in an answer or a log.

## WebSocket gate

`authorizeDashboardUpgrade(headers, method, requiredScope = 'admin')`
(`src/dashboard/server/ws-auth.ts`) is the single chokepoint all four raw
upgrades route through — `/ws/terminal`, `/ws/rpc`, `/ws/voice`,
`/ws/autopreso`, `/ws/browser`. The one upgrade that happens **before** any credential is
`/ws/link` (PAN-4645): it only carries the secure channel's own handshake, which
is the authentication, and the raw-TCP channel on the dashboard port is the
same thing without HTTP (`channel-listener.ts` reads the first byte; `0x00` is
a channel). Everything that then travels inside the channel, including these
four upgrades, passes this gate like any other connection, with the channel
marker as its credential context. An upgrade on an overdeck.ai relay socket
(`relay` or `gateway` ingress) never gets this far: `setupRelayIngressGuard`
(`src/dashboard/server/relay-ingress-guard.ts`, the first raw handler) answers
it with **403** before any other upgrade listener runs (PAN-5492). It runs four
checks in order:

1. **Origin** (`validateOriginHeaders`) — a *present* `Origin` (or `Referer`)
   must be in `getTrustedOrigins()`, or the upgrade is rejected with **403**.
   An *absent* `Origin` on a GET is allowed through to the next check —
   WebSocket upgrades are GETs, and non-browser clients (a script minting the
   internal token) never send one. Browsers always send `Origin` on upgrades,
   so cross-site WebSocket hijacking is still blocked.
2. **Internal token configured** — if `getInternalToken()` returns nothing,
   the upgrade is rejected with **503** (`dashboard session token not
   configured`) rather than silently trusting an unauthenticated caller.
3. **Credential** (`resolveDashboardCredential`) — the session cookie
   (browsers, attached automatically on same-site upgrades), a device cookie or
   bearer, or the internal token header (non-browser clients). None is a
   **401**.
4. **Scope** — the credential's scopes must satisfy `requiredScope`, or the
   upgrade is rejected with **403** (`Forbidden: missing scope <scope>`).
   `/ws/terminal` passes `operate`; `/ws/rpc` (it carries `terminalWrite` and
   `writeFileAtPath`), `/ws/voice`, `/ws/autopreso` and `/ws/browser` (it drives a
   browser tab, PAN-6038) keep `admin`.

On success `authorizeDashboardUpgrade` returns the credential, so the handler
can close a device's or token's socket when it is revoked.

**Peer trust is deliberately NOT consulted here.** A loopback client with no
cookie and no internal token gets 401 on upgrade, even though the same client
could mint a session at `/api/dashboard/session` first. This keeps peer-based
trust confined to one chokepoint — the mint — so the `require_token_mint`
switch (PAN-3762, read from raw `config.yaml`) closes it everywhere at once by
changing the mint alone, without touching four separate upgrade handlers.

Tokens never travel in a URL query parameter (D-10): URLs land in proxy and
access logs. Programmatic WebSocket clients (Node `ws`, Python `websockets`) set
`Authorization: Bearer odk_…`; browsers use the session or device cookie.
`GET /api/environment` reports this gate as `capabilities.terminalAuth: true`
(`WS_UPGRADE_REQUIRES_CREDENTIAL`).

**Heartbeats.** `/ws/rpc` emits a `system.heartbeat` every 15 s and
`/events/stream` sends a `: keepalive` comment every 15 s, so both stay under a
proxy's idle timeout. `/ws/terminal` sends a `\u0000{"type":"ping"}` control frame
every 20 s to clients that connect with `?heartbeat=1`; programmatic Bearer clients
must add that query parameter themselves and answer `{"type":"pong"}`. See the
terminal heartbeat section in [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md).

Rejected raw upgrades (`/ws/terminal`, `/ws/voice`, `/ws/autopreso`) write a
plain `HTTP/1.1 <status> <message>` response and destroy the socket
(`rejectUpgrade`, `ws-auth.ts`). `/ws/rpc` is Effect-routed and returns a JSON
error response with the same status instead.

The `reauth-*` terminal one-time token (`consumeReauthTerminalToken`,
`ws-terminal.ts`) is an additional check for those sessions only, and runs
*after* `authorizeDashboardUpgrade` — it is unrelated to this gate.

## Device sessions

Registry: `src/lib/access-tokens.ts`, the single door for
`~/.overdeck/access-tokens.json` (mode `0600`, atomic temp-file rename). Each
record is `{ id, name, scopes, tokenHash, createdAt, lastUsedAt, revokedAt?,
kind? }`; `kind: 'device'` marks a paired device and `kind: 'token'` a scoped
access token (PAN-2351). Only the SHA-256 hash of the `odk_` token is stored,
and comparison is constant-time.

- **Verification is synchronous** against an in-memory snapshot, because
  `resolveDashboardCredential` is synchronous. `main.ts` loads the snapshot at
  boot (`refreshAccessTokens()`) and refreshes it every 5 s
  (`startAccessTokenRefresh()`). In-process create and revoke update it at once,
  so a revocation written by another process (the CLI) is honored within 5 s.
- **Fails closed**: a corrupt or unreadable file means zero valid tokens, plus
  an error naming the file. It is never parsed permissively.
- `lastUsedAt` writes are throttled to one per record per minute.

Routes (`routes/pairing.ts`): `GET /api/devices` lists devices (never the
hash). `DELETE /api/devices/:id` revokes one; a device may revoke only itself,
an access token may revoke none (403), and the internal token and root session
may revoke any.

Access-token routes (`routes/access-tokens.ts`): `GET /api/access-tokens`
lists `kind: 'token'` records (never the hash). `POST /api/access-tokens`
takes `{ name, scopes }` and returns `{ token, record }`, the only time the
plaintext is shown. `DELETE /api/access-tokens/:id` revokes one and closes its
live connections; a device id there is 404. Create and revoke accept root
credentials only. `pan token create|list|revoke` (`src/cli/commands/token.ts`)
wraps them: create and list use the registry directly, and revoke calls the
DELETE route, writing the registry only when the dashboard is unreachable
(D-14).

**Revocation closes live connections** (`src/dashboard/server/device-connections.ts`).
Each connection opened by a device or token registers a close callback under
its record id (`revocableCredentialId`), and `DELETE /api/devices/:id` and
`DELETE /api/access-tokens/:id` call `closeDeviceConnections(id)` right after
revoking:

- `/ws/terminal`, `/ws/voice`, `/ws/autopreso` close with code `4401`, reason
  `device revoked` (`trackDeviceSocket`, `ws-auth.ts`).
- `/ws/rpc` runs inside Effect's RPC server, which owns the socket: revocation
  interrupts the handler, and Effect's release closes the socket without a
  close code. The client's reconnect then gets 401.
- `/ws/browser` is an Effect route wrapped in `withRpcRevocation`: revocation
  closes the socket with code `4401`, and the client stops after three refused
  reconnects.
- `/events/stream` ends through `Stream.interruptWhen`
  (`endStreamOnDeviceRevocation`).

## Pairing

`pan pair` (`src/cli/commands/pair.ts`) calls `POST /api/pairing/credentials`
with the internal token. That route accepts only the internal token or the root
session (plus CSRF for the cookie); a device or an access token gets **403**,
so neither can mint more devices (D-11). It returns an `odp_<64 hex>` credential
(`src/dashboard/server/pairing-credentials.ts`) that:

- is held only in the dashboard's memory, as a SHA-256 hash;
- is single use and expires 10 minutes after issue (30 minutes for a
  connector code);
- is lost on a dashboard restart;
- travels only in the URL fragment: `<base>/#pair=<credential>`.

`POST /api/pairing/exchange` is unauthenticated. It checks `Origin` (a present,
untrusted one is **403**), then trades the credential for
`createAccessToken({ kind: 'device' })`. With `delivery: 'cookie'` it sets
`overdeck_device`; with `'bearer'` it returns the token in the body. Expired is
**410**, unknown or reused is **401**, and after 10 failures within 60 s every
exchange is **429** for 60 s (process-wide). Both pairing responses are
`Cache-Control: no-store` and never contain the internal token. In the browser,
`ensureDashboardSession()` (`wsTransport.ts`) strips `#pair=` from the address
bar before any request, runs the exchange, then the normal session mint. A
refused exchange throws `DashboardPairingError`; it never falls back to the
root bootstrap.

## Anywhere routes (PAN-4445)

`routes/anywhere.ts` serves the dashboard's Settings → Anywhere screens. The
pair dialog and Devices panel call the same pairing and device routes as
`pan pair` and `pan devices`.

**`POST /api/anywhere/trusted-origins`** takes `{ origin }` and saves it to
`~/.overdeck/trusted-origins.json` (`{ version: 1, origins }`, written through
a temp file and rename by `addSavedTrustedOrigin()` in
`src/lib/remote-access/trusted-origins.ts`). It answers `200 { origin, added }`,
where `origin` is normalized to `scheme://host[:port]` and `added` is false when
the origin was already trusted.

- Only the **root session** may call it. The internal token (the CLI and every
  pipeline agent), a paired device and a scoped token get **403** (D-5):
  widening origin trust widens the dashboard's attack surface, so it stays
  with the operator's browser on this machine.
- A missing, invalid, non-http(s) or loopback origin is **400**. Loopback
  origins are already trusted for this port and never help another device.
- A saved file that is unreadable or invalid is **500** naming the file; it is
  never overwritten.
- Nothing is written in any refused case.

Saved origins merge into `getTrustedOrigins()` (`routes/origin-validation.ts`)
in **every** launch mode, outside the bare-launch `config.yaml` fallback, so a
Traefik or `OVERDECK_TRUSTED_ORIGINS` launch trusts them too. The route calls
`invalidateTrustedOriginsCache()` after an add, so the next request and the
next WebSocket upgrade from that origin pass with no restart. The file is read
only when the cache fills (`readSavedTrustedOriginsSync()`), never per request.

**`GET /api/anywhere/status`** needs any dashboard credential and returns
`{ machine, addresses, devices, vault, problems, viewer }` with
`Cache-Control: no-store` (`src/lib/remote-access/anywhere-status.ts`).
`addresses` are the trusted origins, each flagged `loopback` by
`isLoopbackOrigin()` (`src/lib/remote-access/loopback.ts`, the one loopback
check, which `pan pair` re-exports as `isLoopbackBase`). `devices.active`
counts unrevoked device records. `problems` are computed on the server, each
with an `action` (`pair-dialog`, `settings-section`, or `none` with an optional
`docsUrl`) that the UI maps to a button. `viewer.kind` is the caller's
credential kind from `resolveDashboardCredential()` (`root-session`, `device`,
`token`, `internal-token`, `machine` for a linked machine over its channel, or `null`); the Continue on another device dialog
offers **Also pair the device** only to the `root-session` (PAN-4455 D-3).

**`POST /api/vault/sessions/by-conversation/:name/settle`** (PAN-4455, Hand off
now, in `routes/vault.ts`) follows the setup, join and sync rule: only the
**root session** or a **paired device** may call it, the internal token and
scoped tokens get **403** without the service running, and every response is
`Cache-Control: no-store`. A device also needs the `admin` scope, which
`route-scopes.ts` already requires for routes it does not list. A conversation
name longer than 100 characters never matches the route.

## Machine links (PAN-4645)

`routes/machines.ts` and `routes/machines-peer.ts` serve Settings → Anywhere →
Machines and `pan machines`. Rules:

- **`POST /api/machines/link`**, **`DELETE /api/machines/:id`**,
  **`POST /api/machines/:id/reconnect`**, **`POST /api/machines/:id/routes`** and
  **`DELETE /api/machines/inbound/:tokenId`** are operator actions: `admin`
  scope, CSRF-checked, and **403** to any request that arrives over a channel
  (a linked machine never manages links here).
- **`GET /api/machines`** needs `read:state`; **`DELETE /api/machines/self`**
  takes exactly a machine credential (the peer unlinking itself).
- **`POST /api/machines/exchange`** runs only inside a **pairing** channel
  (`PAIRING_CHANNEL_ALLOWLIST` in `remote-request-gate.ts`); it mints the
  `machine` token for the key the XXpsk0 handshake proved and consumes the
  pairing credential. **`GET /api/machines/heartbeat`** (SSE) takes a machine
  credential only and ends when that credential is revoked.
- **`/ws/rpc`** from a non-admin credential (machine, device, token) gets the
  restricted RPC group: every tag whose `RPC_METHOD_SCOPES` entry is outside the
  credential's scopes is omitted at upgrade (`ws-rpc-auth.ts`, D-4645-14).
  Revocation closes the socket with 4401 (D-4645-15).
  `pan.deliverConversationMessage` (PAN-7164) takes only the operator's own browser session
  (`root-session`), whatever scopes another credential has, and runs the origin, session and
  `tell` check again at every send, because a session can end while its socket stays open.
- Scopes for a machine: `read:events`, `read:state`, `read:conversations`,
  `read:costs`, `read:settings`, `tell`, `operate`, plus `forward` at operator
  level. An agent-fenced link stamps `x-overdeck-link-actor: agent:<id>` and
  `x-overdeck-link-ceiling` on forwarded requests (`src/lib/anywhere/link-actor.ts`).
  An agent actor's request that is not `GET` or `HEAD` gets `403 agent-fenced` before
  the scope check, unless it is one of the open doors in `link-fence.ts` (PAN-6231;
  see "The agent fence" in `docs/ANYWHERE-ARCHITECTURE.md`).
- **Fleet updates (PAN-4654).** `GET /api/versions/self` needs `read:state`.
  `POST` and `DELETE /api/versions/self/update` carry the `operate` row, and the
  handler narrows it further (D-10): through a channel only a machine credential
  on an `operator`-access link with the `operator` actor stamp passes; an
  `agent:<id>` stamp or an agent-fenced link (whose `operator` stamp is
  downgraded to `operator-fenced`) gets `403 fleet-update-forbidden`. Locally the
  CSRF-checked mutation guard applies and a `device` or `token` credential needs
  `admin`. `GET /api/machines/versions` and `POST /api/machines/update` keep the
  `admin` default and answer 403 to any request over a channel.
- Any remote access (trusted remote origin, device, machine link or token) turns
  `require_token_mint` on (`src/lib/remote-access/config.ts`, D-4645-12); a
  plain-HTTP browser on another device gets the Use HTTPS page
  (`plain-http-guard.ts`, D-4645-13).

## Project team routes (PAN-2608)

`routes/project-team.ts` serves a project's Team section and dialog. These
routes act as this machine's overdeck.ai account (`account.json`'s device
token), so they are operator-only:

| Route | Kind |
| --- | --- |
| `GET /api/projects/:projectKey/team` | read |
| `POST /api/projects/:projectKey/team/share` | mutation |
| `POST /api/projects/:projectKey/team/join` | mutation |
| `GET /api/projects/:projectKey/team/choices` | read |
| `POST /api/projects/:projectKey/team/link` | mutation |
| `DELETE /api/projects/:projectKey/team/link` | mutation |
| `POST /api/projects/:projectKey/team/invitations` | mutation |
| `DELETE /api/projects/:projectKey/team/invitations/:invitationId` | mutation |
| `PATCH /api/projects/:projectKey/team/members/:userId` | mutation |
| `DELETE /api/projects/:projectKey/team/members/:userId` | mutation |
| `GET /api/projects/:projectKey/team/history` | read |

- **No `ROUTE_SCOPES` row.** An unlisted route needs `admin`, so every read
  takes an admin credential (`rejectUnauthorizedDashboardRequest`) and nothing
  less (D-10). `route-scopes.ts` names them in a comment beside PAN-4960.
- **Mutations need the operator's browser session.** After the mutation guard
  (`rejectUnsafeDashboardMutationRequest`), a mutation requires a
  `root-session` credential. The internal token, every registry token, a
  device and a phone get **403** `operator-session-required`: local agents hold
  the internal token while agent isolation is off, and must never invite or
  remove people.
- **A linked machine is refused.** A request that arrives over a secure
  channel (a linked machine) gets **403** on every team route, read or write,
  as `routes/account.ts` does.
- An unknown project key is **404** `Project not found`. Every answer carries
  `Cache-Control: no-store` and never the device token; the invitation code
  appears only in the invite answer.
- A refused account-service call passes its status and error through; an
  unreachable service is **502**, an older service without the org routes is
  **501** `unsupported`, a signed-out machine is **409** `signed-out`, and a
  device-token refusal is **409** `account-refused` (never a 401, which would
  read as the browser's own session ending).

These routes manage durable roles. Since PAN-630 the roles are enforced for
**member credentials** on this host's member routes, event stream and
terminals (see "Member credentials (PAN-630)" below); every other credential
is unchanged. PAN-630 adds four routes here, all with the same rules:

| Route | Kind |
| --- | --- |
| `GET /api/projects/:projectKey/team/audit?limit=<1..500>` | read (the access log, newest first) |
| `GET /api/projects/:projectKey/team/dashboard-access` | read (live member credentials of the project's org) |
| `POST /api/projects/:projectKey/team/dashboard-access` | mutation: `{ userId }` → `{ code, expiresAt }` |
| `DELETE /api/projects/:projectKey/team/dashboard-access/:tokenId` | mutation: revoke one member credential |

A successful member change, member removal or unlink also marks the org's
membership snapshot stale before the route replies (D-27).

## Member credentials (PAN-630)

A host operator can let a teammate reach the projects linked to a team. The
teammate gets a **member credential**; nothing in this section applies to any
other credential (the host operator is never judged, D-1).

**Record and minting.** A member credential is a `kind: 'member'` record in
`access-tokens.json` with `memberUserId` (UUID v4), `memberLogin` (1 to 100
characters) and `orgId` (UUID v4), always with `scopes: []`. Those three
fields are required on `member` and forbidden on every other kind; any
violation makes the file corrupt and fails closed. Only the operator's browser
session mints one: `POST …/team/dashboard-access { userId }` reads the org
live (A3), answers **404** `member_not_found` or **409** `no-access`, awaits an
`access.granted` audit line, then issues a 10-minute single-use member pairing
code. The code is never indexed by pairing id, so it can never open a Noise
pairing channel or become a machine, phone or connector (D-28).
`POST /api/pairing/exchange` turns it into the member record (cookie or
`delivery: 'bearer'`), after an awaited `access.exchanged` line.

**Resolution.** On a plain socket the token resolves from the
`overdeck_device` cookie or `Authorization: Bearer` to
`{ kind: 'member', tokenId, userId, orgId, login, scopes: [] }`; inside a
channel it is `null`. The session mint answers a member like a device: the
CSRF token and a refreshed `overdeck_device` cookie, never the root
`overdeck_session` cookie, even from a loopback peer (D-21). A live member
record turns `require_token_mint` on (`autoReasons` `team-member`, D-25).

**The fence.** `team-member-fence.ts` lists the HTTP member routes
(`MEMBER_ROUTES`: six from PAN-630, three from PAN-6520, seven from PAN-6521, three from PAN-8187). The remote request gate refuses a member credential on
every other route with **403**
`{ "error": "A teammate's access reaches only the shared-project routes", "code": "team-route-not-shared" }`,
and passes it on a member route without a scope check;
`rejectUnauthorizedDashboardRequest` does the same as defense in depth. Each
refusal appends one `denied` audit line. A Bearer member skips the Origin and
CSRF checks like a token; a cookie member does not (D-22).

**Roles.** Each member route resolves its resource to one local project and
calls `authorizeWorkspace` (`team-access.ts`):

| Member route | Action | Minimum role |
| --- | --- | --- |
| `GET /api/team/me` | none (principal only) | any live member credential |
| `GET /api/team/projects/:projectKey/work` | read | viewer |
| `GET /api/team/projects/:projectKey/events` (SSE) | read | viewer |
| `POST /api/team/projects/:projectKey/issues/:issueId/start` | act | editor |
| `POST /api/team/projects/:projectKey/agents/:agentId/message` | act | editor |
| `POST /api/team/projects/:projectKey/agents/:agentId/stop` | own | owner |
| `GET /api/team/projects/:projectKey/queue` (PAN-6520) | read | viewer |
| `POST /api/team/projects/:projectKey/issues/:issueId/answer` (PAN-6520) | act | editor |
| `POST /api/team/projects/:projectKey/issues/:issueId/owner` (PAN-6520) | act | editor |
| `GET /api/team/inbox` (PAN-6521) | none (principal only) | any live member credential |
| `POST /api/team/inbox/read` (PAN-6521) | none (principal only) | any live member credential |
| `POST /api/team/preferences` (PAN-6521) | none (principal only) | any live member credential |
| `GET /api/team/projects/:projectKey/issues/:issueId/notes` (PAN-6521) | read | viewer |
| `POST /api/team/projects/:projectKey/issues/:issueId/notes` (PAN-6521) | act | editor |
| `POST /api/team/projects/:projectKey/issues/:issueId/subscription` (PAN-6521) | read | viewer |
| `POST /api/team/projects/:projectKey/presence` (PAN-6521) | read | viewer |
| `/ws/terminal?session=<name>` upgrade | act | editor |

A resource that maps to no project answers **403** `team-forbidden` with
`reason: 'no-project-context'`; a project not linked to the member's org,
`not-shared`; no effective access, `no-access`; a role below the minimum,
`role-too-low`. A start ignores the request body and stamps
`startedBy: operator:member:<userId>`; a message or an answer starting with `/`
answers `composer-command`. Merge, deep-wipe, close, settings, project config, Team
management, pairing and tokens are never reachable by a member.

**What waits (PAN-7885).** A member's start, message and answer pass the checks
above and then wait in **To approve** (`services/team-door.ts`); nothing starts,
is delivered or is claimed before the owner's yes. The three routes answer:

| Status | Body | When |
| --- | --- | --- |
| **202** | `{ waiting: true, id, message }` | The request waits |
| **429** | `{ error, code: 'writer_limit' \| 'list_full' }` | Five of this member wait already, or the list is full |
| **503** | `{ error, code: 'team-primary-only' }` | A peer dashboard, which has no gate |

At the yes the door checks the live member credential and `act` again. A lost
right ends the entry; a stale membership snapshot keeps it. What then runs is
in the member's name (`startedBy`, sender `member:<login>`, `teammate-answer` in
the pipeline journal) and has its own intent and outcome lines in the audit log,
beside the `202` line of the request. The queue route gives a member their own
requests as `messages`: all that wait and the last five that ended. The host
operator's own requests on these routes never wait.

**Terminals.** `/ws/terminal` sends a member upgrade to
`authorizeMemberTerminalUpgrade` (`ws-auth.ts`): the same Funnel, origin,
configured-token and credential checks, then `act` on the agent whose id is
the session name. A viewer, another project's agent, an unknown session and
any `reauth-*` session get **403**. The socket is tracked, so a revoke closes
it with **4401**. It only shows (PAN-7885): `ws-terminal-member.ts` sends the
snapshot, the output and size changes through the read-only bridge of shared
sessions, and drops every frame of the client unread. So a member cannot type,
paste, resize the pane or take the input from the operator's tab. It looks for
the terminal as the operator's tab does (`findTerminalTarget`), so it waits out
a restart of the session and gets the new terminal. An unknown session closes
with **4404**, Herdr without an answer with **4504** (the client tries again),
and the end of the session with 1000.

**Membership snapshot and fail-closed rule.** The gates never call the
network. `services/team-membership.ts` reads each org that a live member
credential names (A3, with the host's device token) at start and every **30 s**
(`TEAM_MEMBERSHIP_REFRESH_MS`). An org never read, invalidated, or last read
more than **90 s** ago (`TEAM_MEMBERSHIP_MAX_AGE_MS`) answers **503**
`team-unavailable` for every member request of that org. With no member
records it calls nothing.

**Revocation.** A teammate removed from the org, or the org gone
(`org_not_found`, `not_a_member`), has its credential revoked at the next
refresh (audit `access.revoked`, actor `system`); revoking closes its sockets
and streams. A changed role, or a change in the org's linked projects, closes
that credential's connections once (`access.changed`) so they are judged
again. `DELETE …/team/dashboard-access/:tokenId` revokes at once (actor
`operator`). A local Team mutation invalidates the org at once (D-27).

**Audit log.** `${OVERDECK_HOME}/logs/team-audit.jsonl`, written only through
`appendTeamAudit` (`src/lib/teams/team-audit.ts`): append-only, one line per
event, `seq` strictly increasing, no rotation (the hourly log rotation,
`src/lib/cloister/log-rotation.ts`, leaves it out), never rewritten. A line is
`{ v: 1, seq, at, requestId?, actor, action, method?, path?, projectKey,
issueId?, agentId?, tokenId?, outcome, status?, reason? }` with `outcome`
`pending`, `allowed`, `denied` or `failed`. It never holds a token, a pairing
code, message text or a request body. A member mutation (start, message,
stop, terminal attach) first awaits a `pending` intent line and answers
**503** `audit-unavailable` without acting when it cannot be written; the
outcome line shares its `requestId` (D-29). The host operator's own requests
are not audited.

**Threat model.** With agent isolation off (the default), an agent runs as the
host's OS user, so words that reach it can become code execution on the host,
including reading host secrets such as the internal token. An `editor` or
`owner` gives words to an agent only through the approval gate, so the boundary
is the host owner's yes. A countdown that the owner switched on for a member
(PAN-8246) gives that boundary away for this member. The composer-command
refusal is a UX guard, not a boundary (D-24). Without approval, `editor` and
`owner` access still shows the live terminal of an agent with everything that it
prints, moves task ownership, writes team notes and (`owner`) stops agents.

**Downgrade.** An older Overdeck reading a `member` record treats
`access-tokens.json` as corrupt and refuses every token. Revoke all member
access before downgrading (D-20).

### Shared queue and decision ownership (PAN-6520)

On a shared project every open issue is a **task**, and each task has an
**owner** who answers the questions its agents ask: a teammate, the host
operator, or nobody. A **decision** is one pending AskUserQuestion set or one
`pan ask` decision of a running agent; its id is the question set's `toolId`.
Plan approvals, permission prompts, pane choices, conversation questions and
Deft escalations are not decisions here and stay with the host operator. A
project that is not shared behaves exactly as before.

**Store.** Ownership lives in `${OVERDECK_HOME}/team-ownership.json`
(`src/lib/teams/work-ownership.ts`): `{ v: 1, tasks: { "<projectKey>/<ISSUE-ID>":
{ owner, revision, updatedAt } } }`, mode `0600`, written temp-file-then-rename,
every read-modify-write on one serialized promise chain. It is a file, not a
table, because ownership cannot be rebuilt from git, the tracker or the PR,
and `overdeck.db` is a rebuildable cache. `revision` grows by exactly 1 on
every write. Only the primary dashboard process loads it
(`primeWorkOwnership()` at start) and writes it; records are never deleted.

**Effective owner.** The stored record when there is one. Without one, the
teammate whose `startedBy` on the issue's work agent is
`operator:member:<userId>` owns it at revision 0; otherwise the task is
unowned at revision 0.

**Owner status.** The host operator is always `active`. A teammate owner is
`inactive` when no live member credential exists for that user, or when a
fresh membership snapshot shows the project unlinked or the teammate below
`editor`; `unknown` when a live credential exists but the org's snapshot is
stale; `active` otherwise. Only an `inactive` owner's task is taken over by an
answer; an `unknown` owner keeps it, so a short account-service outage never
moves ownership.

**Answering** (`services/factory-queue.ts`, `submitDecisionAnswer`). Every
answer on a shared project runs these seven steps, and exactly one answer per
decision is accepted:

1. Authorize: a member needs `act` on the agent, whose issue must match the
   path; the host operator is always allowed.
2. A decision answered in the last 15 minutes answers **409**
   `decision-closed`; one being delivered right now answers **409**
   `decision-busy` naming who is answering (`answeringBy`). Steps 1–2 run
   before the first `await`, so two answers started together cannot both pass.
3. The decision must still be pending (exact id) — else `decision-closed`.
4. A given `ownerRevision` that differs from the task's answers **409**
   `stale-revision`; a task owned by someone else whose status is `active`
   or `unknown` answers **409** `owned-by-other`.
5. The `queue.answer` intent line (`pending`) is written first; if it cannot
   be, the answer is **503** `audit-unavailable` and nothing is delivered.
6. `claimDecision` re-checks step 4 inside the ownership chain
   (compare-and-set) and, for an unowned or `inactive`-owner task, makes the
   answerer the owner (`revision + 1`, one `queue.owner` line with reason
   `claimed` or `took-over-inactive`).
7. Delivery through the answer door with `exactToolUseId` (no first-question
   fallback; a failed delivery is **502** `delivery-failed`), then the outcome
   line. A claim is kept when delivery fails.

A refusal at steps 1–4 appends one `denied` line. Conflict bodies are
`{ error, code, ownership, answeringBy? }`, with these sentences:
`owned-by-other` — "Owned by <login>. Reassign it to yourself in Project team
→ Shared queue first." to the operator and "<login> owns this task now." to a
member; `stale-revision` — "This task changed hands. The queue was
refreshed."; `decision-closed` — "This question was already answered or
withdrawn."; `decision-busy` — "<login> is answering this question now.".

**A member's answer waits (PAN-7885).** The answer route of a member runs steps
1, 3 and 4 (`checkDecisionAnswer`) without marking or claiming anything, then
keeps the answer at the approval gate and answers **202**. After the yes,
`submitDecisionAnswer` runs all seven steps with the member as the actor and no
`ownerRevision`, because the one that the member saw is from before the wait.
`decision-closed` or `owned-by-other` then ends the entry, and nothing is
delivered. The agent reads the teammate's login, and no answer of the operator is
noted.

**Operator gate.** `POST /api/agents/:id/answer-question` resolves the
decision first (`teamDecisionRef`). On a shared project the host operator's
answer goes through the seven steps as `{ kind: 'operator' }`, so it claims an
unowned task and is refused with `owned-by-other` on a teammate's active task.
Every other answer takes the unchanged path.

**Ownership changes.** `POST …/issues/:issueId/owner` with
`{ expectedRevision, owner: { kind: 'member', userId } | { kind: 'operator' } | null }`.
The host operator and a project-`owner` member may change anything; an
`editor` may release or hand off a task it owns, and claim for itself a task
that is unowned or whose owner is `inactive` — anything else is **403**
`not-owner`. A teammate target must be `active` (else **409**
`owner-not-eligible`); a stale `expectedRevision` is **409** `stale-revision`;
a target equal to the current owner answers `{ changed: false }` and writes
nothing.

**Push routing.** The Needs-you push service does not push a question whose
task an `active` teammate owns; `inactive` and `unknown` owners, plan
approvals and permission prompts still push to the host. Teammates get no
notifications; `/team` refreshes the queue every 5 s.

**Audit.** `queue.answer` and `queue.owner` lines add `decisionId`,
`ownerRevision` (integer ≥ 0) and `newOwner` (`member:<userId>`, `operator`
or `none`). On shared projects the host operator's answers and ownership
changes are audited too (actor `operator`). No line holds answer or question
text.

**Fail toward the host operator.**

- A peer dashboard process answers every shared-project answer and the three
  queue routes with **503** `team-primary-only` and writes nothing.
- An unreadable `team-ownership.json` makes every shared-project answer and
  queue route answer **503** `ownership-unavailable` (naming the path). The
  first read that finds it unreadable also drops the in-memory copy push
  routing uses, so from then on questions push to the host. The next good read
  (after the file is fixed or moved aside, which resets every task to its
  effective owner) reloads the copy; no restart is needed. Until some read
  runs (a queue view, an answer), push routing keeps the last good copy.
- A stale membership snapshot answers members **503** `team-unavailable`.

### Team notes, notifications and presence (PAN-6521)

People with access to a shared project write **notes** on its tasks (any
issue, open or closed; key `<projectKey>/<ISSUE-ID>`), mention each other,
follow, pin and snooze tasks, read a **Team inbox**, and opt in to **team
presence**. Notes are for people: `services/factory-social.ts` and
`routes/team-social.ts` import no route module, no agent door and no hook, and
no prompt builder, hook or context layer reads the note store. A project that
is not shared behaves exactly as before.

**Principal keys.** Every stored reference to a person is `operator` (the host
operator) or `member:<userId>` (the account-service user id, never the login or
the token id), so a teammate paired again keeps the same key. Logins are
display only, resolved at read time from the membership snapshot
(`loginOf`), else the login stored with the note, else the user id; the
operator's login is the host's GitHub login, else `host`.

**Stores** (`src/lib/teams/team-social.ts`, primary process only, both mode
`0600`, loaded on first use with no prime at start):

- `${OVERDECK_HOME}/team-notes.jsonl`: append-only, one JSON note per line
  (`{ v: 1, id, clientNoteId, projectKey, issueId, author, authorLogin, body,
  mentions, createdAt }`). Appends run on one serialized chain; an append with
  an `(author, clientNoteId)` already stored returns that note
  (`duplicate: true`). A line that does not parse (torn by a crash) is skipped.
  A process cache refreshes when the file's `(size, mtimeMs)` changes. Notes
  are never edited or deleted.
- `${OVERDECK_HOME}/team-social.json`: `{ v: 1, principals: { <key>: {
  presenceOptIn, follows, pins, snoozes, notifications } } }`, written
  temp-file-then-rename, every read-modify-write on one serialized chain. A
  corrupt file is never replaced: every read throws an Error naming the path.

**Social status.** The host operator is always `active`. A teammate is
`inactive` with no live member credential for its user id, or when a fresh
snapshot shows the project unlinked or its role `null`; `unknown` when a
credential is live but the org's snapshot is stale; `active` otherwise (any
role, `viewer` included). Mentionable principals are the signed-in host and
every `active` teammate of the project's org.

**Posting** (`postNote`). A refusal at steps 1–3 writes nothing:

1. The issue must belong to the path's project (else **404**
   `issue-not-in-project`) and the project must be shared (else **404**
   `project-not-shared` for the operator; a member is refused earlier with
   **403** `not-shared`).
2. The route has checked the body: `clientNoteId` a UUID, `body` 1–4000
   characters after trim (else **400**).
3. The `team.note` intent line (`pending`, fresh `requestId`) is awaited;
   failure answers **503** `audit-unavailable`.
4. Mentions resolve: `MENTION_PATTERN` tokens matched case-insensitively
   against mentionable logins, as principal keys, de-duplicated in first-seen
   order. The note is appended (or the earlier one found). Failure: outcome
   `failed`, **503** `social-unavailable`. An earlier note found under the
   same `clientNoteId` on another task answers **409** `client-note-id-reused`
   (outcome `denied`) and fans out nothing.
5. Fan-out in one `updateTeamSocial` transaction, using the stored note's
   task and mentions: recipients are mentions ∪ followers, minus the author.
   An `inactive` recipient gets no notification and loses its follow, pin and
   snooze of the task; an `active` or `unknown` one gets one notification
   (`reason: 'mention'` or `'follow'`) unless it already has one for this
   `noteId`. Each principal keeps the newest 200. Failure: outcome `failed`,
   **503** `social-unavailable` with `noteId`; a retry with the same
   `clientNoteId` adds only the missing notifications.
6. The outcome line `allowed` (`reason: 'duplicate'` for a retry) with
   `status` and `noteId`. The reply is **201** `{ note, notified, duplicate:
   false }`, or **200** with `duplicate: true`.

**Subscriptions** (`POST …/subscription`, `{ follow?, pin?, snoozeUntil? }`,
at least one key). A snooze must end after now and at most 7 days plus a
5-minute clock-skew grace ahead (else **400**); `null` ends it. A 21st pin
answers **409** `pin-limit` ("You can pin up to 20 tasks. Unpin one
first."). An expired snooze is ignored on read and removed on that
principal's next write. Setting a value it already has writes nothing.
Subscriptions, inbox reads, marks, preferences and heartbeats are not
audited.

**Inbox** (`GET /api/team/inbox?project=<key>`). Rows are built at read time:
newest first, at most 100, snoozed tasks left out, `unread` counted over the
same filter. The operator reads every row in full. A teammate reads a row only
while its social status on the row's project is `active`; otherwise the row is
exactly `{ id, reason, createdAt, readAt, hidden: true }`, and pins and
snoozes on that project are left out. A preview is the body with whitespace
collapsed, cut to 160 characters plus `…`. A principal with no stored state
gets **200** with empty lists. `POST /api/team/inbox/read` takes `{ ids }`
(1–200) or `{ all: true, projectKey? }` and answers the new unread count over
the same filter.

**Presence** (`services/team-presence.ts`, memory only). An entry is keyed by
(principal key, project, issue id or `null`) and expires 60 s after its last
heartbeat (`PRESENCE_TTL_MS`); clients send `here` every 20 s while the page
is visible and `gone` on unmount; a restart forgets every entry. Presence is
reciprocal (`POST /api/team/preferences { presenceOptIn }`, default off): a
principal that has not opted in is never published and receives `peers: []`
and `viewers: []`; turning it off deletes its entries at once. Each read drops
entries whose principal is no longer opted in or no longer `active`. An entry
exposes the principal, its login, its visible issue ids (never titles) and its
last heartbeat.

**Who may do what.** Post a note: `act` on the issue. Read a task's notes,
change a subscription: `read` on the issue. Heartbeat: `read` on the project
(a non-null `issueId` must belong to it). Inbox, mark read, preferences: a live
principal only (`action: 'principal'`); a member's org snapshot must be fresh,
else **503** `team-unavailable`. The operator passes every check but still
needs the issue to belong to the project.

**Audit.** `team.note` lines carry `noteId` (kept only when it matches
`/^[0-9a-f-]{36}$/`), for members and for the host operator on shared
projects. No line holds a note body, a mention list or a request body.

**Fail closed.**

- A peer dashboard process answers all seven routes with **503**
  `team-primary-only` ("Team notes live on the primary dashboard. Open them
  there.") and writes nothing.
- A corrupt or unreadable `team-social.json` answers **503**
  `social-unavailable` ("Team notes cannot be read (<path>). Move the file
  aside to reset follows, pins, snoozes and notifications.") and writes
  nothing. An unreadable or unwritable `team-notes.jsonl` answers the same
  code naming the notes file.
- No account-service change, no migration, no new event type, and no device
  push: the Needs-you push service is unchanged.

## Phone credentials (PAN-4835)

`routes/phones.ts` serves the phone app's machine-side identity: a new access-
token kind `kind: 'phone'`, carrying `phoneKey` (the phone's link public key,
64 lowercase hex), `clientId` (the phone app's directory client id, a UUID v4)
and an optional `pushKey` (64 hex, for a later notification-delivery feature).
A phone record always carries `PHONE_TOKEN_SCOPES` — `read:events,
read:state, read:conversations, read:costs, read:settings, tell, operate,
approve` — and `createAccessToken` refuses `admin` or `forward` on a phone
record. A malformed phone record (missing `phoneKey` or `clientId`) makes the
registry corrupt, exactly like an incomplete `machine` record (H-1).

- **Channel binding.** A phone credential resolves only inside a link-mode
  channel whose `remoteKeyHex` equals the record's `phoneKey`; it resolves to
  `null` in a pairing or approval channel, in a link channel opened by another
  key, and on a plain socket (FR-3). `findActiveChannelTokenByKey(keyHex)`
  returns the active `machine`, `phone` or `connector` record pinned to a key, and
  `server.ts` wires it into `isPinnedPeer`, so the link-mode handshake accepts
  a phone's key the same way it accepts a machine's.
- **No CSRF, no Origin.** A phone credential is header-borne and channel-
  bound, so it joins the same skip list as `token` and `internal-token` in
  `rejectUnsafeDashboardMutationRequest` (D-5); there is no ambient cookie to
  abuse.
- **`POST /api/phones/exchange`** is reachable only through a pairing-mode
  channel (`PAIRING_CHANNEL_ALLOWLIST`, same allowlist the machine exchange
  uses). It takes `{ v: 1, clientId, label, pushKeyHex }`, mints the phone
  record bound to the channel's key, then revokes every other active phone
  record with the same `clientId` (one active record per `clientId`). A key
  already held by an active phone record answers **409**
  `{ error, code: 'link-key-in-use' }` rather than revoking its own pairing
  channel's record (D-2) — the phone app must generate a fresh link key for
  every pairing. It also takes an optional `notificationPreferences` field
  (PAN-5019 WI-6): a valid value is stored for the new `clientId` and the
  answer carries `notificationPreferencesStored: true`; an invalid or absent
  value never fails the pairing, it just omits the flag.
- **`DELETE /api/phones/self`**, **`PUT /api/phones/self/push-key`** and
  **`PUT /api/phones/self/notification-preferences`** (PAN-5019 WI-5) are
  the phone's own self-service routes: the scope table admits them with
  `tell`, and the handler then requires `credential.kind === 'phone'` (403
  otherwise). Self-revoke may drop the response before it arrives (the
  caller's own channel closes first); the app treats a dropped connection
  after the DELETE as success. The notification-preferences route stores a
  parsed `PhoneNotificationPreferences` under the credential's `clientId` in
  `<OVERDECK_HOME>/push/phone-preferences.json` (mode 0600, keyed by
  `clientId` rather than the token record so a re-pair keeps it); a body that
  fails to parse answers 400 without touching the store. The body may also carry
  an optional integer `revision` (PAN-5022): the store then keeps it, with the
  credential's `tokenId`, in the file's `sources` map, and skips (still answering
  `{ ok: true }`) a later write from the same token whose revision is at or below
  the stored one. A write without `revision` stores and clears the source.
  A phone can also relay its preferences through the overdeck.ai directory
  (`prefs-event`, `src/lib/push/phone-prefs-relay.ts`). A relayed box is accepted
  only when it opens with the `phoneKey` of an active phone record of the frame's
  `clientId` that holds scope `tell`, and its plaintext names that `clientId` and
  this machine. The box carries no bearer token: opening it proves the same link
  key the link channel's handshake proves.
- **`GET /api/phones/self/appearance`** (PAN-7975) answers a paired phone
  `{ theme }`, the id of this computer's Overdeck theme (`ui.theme` in
  `config.yaml`), with `Cache-Control: no-store`. The scope is `read:state`, and
  the handler then requires `credential.kind === 'phone'` (403 otherwise). It
  returns no other setting, and no other method exists on the path.
- **Revocation.** Revoking a phone record (by the operator, by
  `DELETE /api/phones/self`, or by another process) closes its `/ws/rpc`
  sockets with 4401 and destroys every channel bound to its `phoneKey` within
  one registry refresh (5 s) — the same `onAccessTokensRevoked` listener that
  already does this for `machine` records.
- **Device list.** `GET /api/devices` returns phone records next to device
  records, each row carrying `kind: 'device' | 'phone'` and no key material;
  `DELETE /api/devices/:id` revokes a phone record the same way.
- **`capabilities.phoneApp`** on `GET /api/environment` tells a phone app the
  machine supports pairing; absent on an older server, which it reads as
  unsupported.
- **No Origin or Referer.** The phone's HTTP and WebSocket client sends
  neither header; `validateOriginHeaders` would otherwise reject a present,
  untrusted `Origin` before any credential check runs (H-2).
- **Linked machines (PAN-4887).** `GET /api/fleet/needs-you` answers a phone
  the same whole `{ machines, unreachable }` it gives a browser. The
  `/api/conversations/@<env>/...` proxy forwards a phone as the `operator`
  with its scopes (minus `admin`) as `x-overdeck-link-ceiling`; a phone with
  no usable scope is refused 403 `insufficient_scope` before the proxy ever
  forwards. `/ws/linked/:env/rpc` admits a phone with `read:conversations`
  the same way and forwards the same ceiling; `/ws/linked/:env/terminal` and
  every other fleet route still refuse a phone. A machine or connector
  credential in its own channel stays refused everywhere (the
  no-chained-hops rule): the owner it reaches sees a `machine` credential, so
  no request ever crosses a third hop.

## Connector credentials (PAN-4927 W-CONN1)

`routes/connectors.ts` and `connector-pairing.ts` serve the machine side of a
self-hosted bot. The bot runs an Overdeck connector (`pan mcp connector`),
which pairs once with one machine and then reaches it only through a link-mode
secure channel.

- **Record.** A `kind: 'connector'` access-token record carries `connectorKey`
  (the connector's link public key, 64 lowercase hex) and `clientId` (its
  directory client id, a UUID v4), and no machine, phone, push or agent field.
  `createAccessToken` mints one only with scopes from
  `CONNECTOR_SCOPE_CHOICES` — `read:state, read:conversations, tell, operate,
  approve` — so a connector never holds `admin`, `forward`, `read:settings`,
  `read:costs` or `read:events`. `BOT_DEFAULT_SCOPES` (`read:state,
  read:conversations, tell`) is what "Connect a bot" starts with. A connector
  record missing either field makes the registry corrupt.
- **Channel binding.** A connector credential resolves to
  `{ kind: 'connector', tokenId, clientId, connectorKey, scopes }` only inside
  a link-mode channel whose `remoteKeyHex` equals `connectorKey`; a plain socket, a pairing
  or approval channel, and a link channel from another key all resolve to
  `null`. The resolver filters the record's scopes to
  `CONNECTOR_SCOPE_CHOICES` again, so a hand-edited record with `admin` still
  grants nothing outside the set. `findActiveChannelTokenByKey` returns an
  active connector record, which is what lets the connector's link handshake
  through `isPinnedPeer`.
- **No CSRF, no Origin.** The bearer rides a Noise-authenticated channel, so a
  connector credential joins the skip list in
  `rejectUnsafeDashboardMutationRequest`, like a phone's.
- **`POST /api/connectors/pairing`** (root only: the internal token or the root
  session; an `admin` device or token gets 403) takes
  `{ name, scopes?, platform? }`. `name` is 1-64 characters; missing `scopes`
  means `BOT_DEFAULT_SCOPES`; present `scopes` must be distinct values from
  `CONNECTOR_SCOPE_CHOICES`. `read:state` is always added, so every connector
  can call `DELETE /api/connectors/self`. `platform` is one of
  `CONNECT_PLATFORMS` (`grok-bot, grok-build, hermes, openclaw, other`; 400
  naming the list otherwise) and defaults to `other`. The route issues an
  ordinary `odp_` pairing code with a 30-minute TTL (`CONNECTOR_PAIRING_TTL_MS`,
  longer than a plain `odp_` code's 10 minutes), opens a `ConnectorRequest`
  (`connector-pairing.ts`) keyed by both a `randomUUID()` request id and the
  code's pairingId, and returns `{ requestId, pairingString, expiresAt }` with
  `Cache-Control: no-store`.
- **`POST /api/connectors/exchange`** is reachable only through a pairing-mode
  channel (`PAIRING_CHANNEL_ALLOWLIST`; 401 everywhere else). It takes the
  request of the channel's pairingId first (stamping it taken, never deleting
  it), so any outcome burns the code, and answers 403 `not-a-connector-code`
  when there is none. It then parses `{ v: 1, clientId, label }` (400 on
  error), answers 409 `link-key-in-use` for a key already bound to an active
  record, mints the connector record with the request's name and scopes,
  marks the request paired (`markConnectorRequestPaired`, so it leaves the
  waiting list and gains a "connected" notice), revokes an older active
  connector with the same `clientId`, and returns
  `{ v: 1, token, tokenId, scopes, descriptor }` with `Cache-Control: no-store`.
- **`GET /api/connectors`** (root only) lists active connectors as
  `{ id, name, scopes, clientId, createdAt, lastUsedAt }`, with no key
  material or hash, plus `requests`: every pending `ConnectorRequest` as
  `{ id, name, platform, scopes, createdAt, expiresAt, state, pairingString? }`
  (`state` is `live`, `expired` or `used`; `pairingString` only when `live`).
  **`DELETE /api/connectors/:id`** (root only) revokes one (404 for an unknown
  id). **`DELETE /api/connectors/self`** is the connector's own logout: the
  scope table admits it with `read:state`, and the handler requires a
  `connector` credential. The `:id` route hands `self` to the same handler.
- **`DELETE /api/connectors/requests/:id`** (root only) cancels a pending
  request, revoking its code (`cancelConnectorRequest`) and removing the row;
  404 `no pending connector request with id <id>` for an unknown or
  already-paired id — never the `:id` route's `no connector with id` text, so
  the two 404s are never confused.
- **`GET /api/connectors/notices`** (root only) lists paired, undismissed
  requests whose connector is still active as
  `{ id, connectorId, name, scopes, pairedAt }`, never a pairing string.
  **`POST /api/connectors/requests/:id/dismiss`** (root only) clears one; 404
  `no connector notice with id <id>` for an unknown or unpaired id. Both
  routes read `connector-pairing.ts`'s in-memory request store directly; a
  request (pending or paired) is pruned 24 hours after its code expired or it
  paired, whichever applies.
- **`GET /api/anywhere/chat-places`** and
  **`POST /api/anywhere/chat-places/done`** (both root only, PAN-7895) list and
  end the notices "People to allow". A device, a phone, an agent token, a
  linked machine and a connector get 403, because the name of a channel or
  space is text of other people.
- **Access requests (PAN-5686).** A connector without a pairing string asks
  for access inside a connector-request channel (mode `04`, admitted only from
  the directory's WebRTC transport). **`POST /api/connectors/access-request`**
  is reachable only in such a channel (`CONNECTOR_REQUEST_CHANNEL_ALLOWLIST`;
  401 everywhere else). It takes `{ v: 1, clientId, name, platform, scopes }`
  and answers 201 or 202 while the request is pending. Once root approves, the
  connector's next POST mints the `connector` record bound to the channel's
  proved key, exactly as the exchange does, and answers 200 with
  `{ v: 1, status: 'approved', token, tokenId, scopes, descriptor }`.
  **`GET /api/connectors/access-requests`**,
  **`POST /api/connectors/access-requests/:id/approve`** and **`…/deny`** are
  root only. The approve route accepts an optional body `{ "scopes": [...] }`
  (PAN-6218): every entry must be in `CONNECTOR_SCOPE_CHOICES`, `read:state` is
  always added, a bad scope answers 400 and leaves the request pending, and an
  empty body or `{}` keeps the scopes the connector asked for. A non-root caller
  gets 403 before the body is parsed. All answers carry `Cache-Control: no-store`. The full answer table
  and the store's limits are in `docs/ANYWHERE-ARCHITECTURE.md` under
  "Connector credentials".
- **Cross-refusal.** A code issued for a connector must never pair anything
  else, because the browser exchange would make it an `admin` device.
  `POST /api/pairing/exchange` refuses it with 403 `connector-code` before
  consuming it, so a mistaken paste still lets the connector pair; the refusal
  counts as one failed exchange. `POST /api/machines/exchange` and
  `POST /api/phones/exchange` refuse it the same way, but their handshake has
  already consumed the code, so the operator issues a new one. An expired
  intent still marks its code until it is pruned one TTL later.
- **Revocation.** Revoking a connector record, by any process, closes its
  channels (`registerRevocationClosers`) and its `/ws/rpc` and SSE connections
  (`revocableCredentialId`). The operator and self revoke routes also close
  them at once.
- **`capabilities.connector`** on `GET /api/environment` tells a connector the
  machine supports it; an older server omits it.
- **Downgrade cost.** A `connector` record makes an older Overdeck read the
  registry as corrupt and refuse every token until the record is removed,
  exactly as `machine` and `phone` records do.

## Remote request gate

The server binds `0.0.0.0`, and many routes check only `Origin`.
`src/dashboard/server/remote-request-gate.ts` is one global `HttpRouter`
middleware, merged into `makeRoutesLayer`, that decides whether a request may
reach any route at all:

0. A public request reaches only what its ingress allows; anything else is
   **404**. `publicIngressOf` (`src/dashboard/server/public-ingress.ts`) reads
   the relay socket tag first, then the Funnel header.
   - A Tailscale Funnel request may reach only `POST /hooks/*` and, while
     `mcp.public.enabled` is on, the ten public MCP surfaces in
     `PUBLIC_MCP_SURFACES` (see "Webhook triggers and Tailscale Funnel").
   - An overdeck.ai relay request (a socket tagged by the MCP relay ingress,
     PAN-5492) reaches only the ten public MCP surfaces, and only while
     `mcp.public.enabled`, `mcp.public.relay.enabled` and a valid
     `mcp.public.relay.hostname` all hold (`isPublicIngressOpen('relay')`).
     `POST /hooks/*` is **404** over the relay. Its upgrades never reach the
     gate: `setupRelayIngressGuard` refuses them with **403** first.
   - A `gateway` request (a relay socket whose stream the shared-address
     gateway `mcp.overdeck.ai` opened, `open.via: "gateway"`, PAN-6240) follows
     the same rule as `relay` and also needs `mcp.public.relay.shared`
     (`isPublicIngressOpen('gateway')`).
1. The path is not under `/api/` or `/events/` (the static SPA): pass.
2. `METHOD path` is on `REMOTE_GATE_ALLOWLIST`: pass. The list is
   `GET /api/health`, `GET /api/environment`, `OPTIONS` and
   `POST /api/dashboard/session`, `POST /api/pairing/exchange`, and
   `POST /api/webhooks/github` (HMAC-verified by its route).
3. `resolveDashboardCredential` returns a credential: pass when its scopes
   satisfy the route-scope table (see "Scopes"), else **403**
   `insufficient_scope`. This rule never falls back to peer trust. `GET
   /events/stream` also accepts its own `OVERDECK_EVENTS_TOKEN` bearer when that
   variable is set, so remote SSE consumers keep working, except from an isolated
   agent (PAN-7023). A credential that passes here meets one more fence, the next section.
4. The request is a trusted local caller (`isTrustedLocalCaller`, the same rule
   as the mint): pass. A literal-loopback peer whose last `X-Forwarded-For`
   entry is not a loopback address counts as remote, whatever the toggle says
   (PAN-6231). With `require_token_mint`, a literal-loopback peer that
   carries `X-Forwarded-For`, `X-Forwarded-Host` or `Forwarded` counts as
   remote; a managed-Traefik peer whose forwarded client is local stays local.
   Agent isolation (PAN-5754) narrows this rule twice:
   - **Peer rule (D-10).** On Linux, for a request with no credential from
     loopback or any of this machine's own addresses, `ensurePeerIdentityFresh` resolves once per connection whether
     a process in a live isolated launcher's tree owns the connection
     (`src/dashboard/server/isolated-peer.ts`: `/proc/net/tcp{,6}` inode, the
     roots in `~/.overdeck/isolation/roots/`, `/proc/<pid>/fd`). Such a
     connection is not a trusted local caller and never mints a session.
     `POST /api/agents/:id/lifecycle` with `x-overdeck-pty-token` is exempt
     (its handler checks the PTY token). With no live roots nothing in `/proc`
     is read; without `/proc/net/tcp` (macOS) the rule is off.
   - **Traefik (D-11).** While `agents.isolation.enabled` is true, a
     Traefik-forwarded request is never a trusted local caller; the mint
     answers **401** `{ "code": "isolation-sign-in" }`. A browser with the
     session cookie authenticates by credential and is unaffected.
5. Otherwise: **401** `{ "error": "unauthorized" }`.

The gate normalizes the path before deciding (query, absolute-form target,
percent escapes, repeated slashes, dot segments, case), because the router
matches `//api/x` to `/api/x`. Routes keep their own checks (Origin, CSRF,
internal-token-only routes); the gate adds a floor, it does not replace them.

`dashboard.require_token_mint` (boolean, default `false`) is read from raw
`~/.overdeck/config.yaml` by `src/lib/remote-access/config.ts` and cached until
a Settings save calls `invalidateRemoteAccessConfig()`, so the Settings toggle
(Access Tokens section) applies at once; a hand edit needs a restart.
`GET /api/settings` reports the enforced value.

### Machines and apps of somebody else (PAN-7886)

The owner can say that a linked machine or a connected app belongs to somebody else
(**Belongs to**, `GET` and `PUT /api/peer-owners`, only for a person's own credential). The
fact is a row of `peer_owners` in `overdeck.db` under the key of the peer:
`machine:<environmentId>`, `connector:<clientId>`, `oauth:<clientId>` or `token:<tokenId>`.
Without the row, or with `mine`, nothing here applies.

For a foreign peer, `foreignPeerDecision` (`src/dashboard/server/foreign-peer-fence.ts`) runs
last in the gate, after every other fence and after the scope check. In this order:

1. `/api/conversations/<name>/sign-in` and everything under `/api/to-approve`: refused, for
   every method.
2. `GET` and `HEAD` pass when the route needs a `read:` scope. Others are refused.
3. The open list passes: a machine or app that removes itself, the claim and the report of a
   bot task, and for a machine the bots that the owner shared with it.
4. A row of `HELD_ROUTES` is a message, an answer or a start. The gate does not pass it to its
   route. It gives the request and its JSON body (at most 256 KB) to the handler that
   `setHeldRequestHandler` stored, and answers what that handler answers. Without a handler:
   **503** `gate-not-here`.
5. Everything else: **403** `foreign-peer-fenced`, whatever the scopes, `admin` included.

So a new route is closed to a foreign peer. To change that, add it to `HELD_ROUTES` or to an
open list. `foreign-peer-fence.test.ts` lists every row of `ROUTE_SCOPES` that is not a read
`GET`, and fails for a new one until you list it there as open, held or refused.

On a socket, `authorizeDashboardUpgrade` answers a foreign peer **403** unless the upgrade needs
a `read:` scope, which only `/ws/rpc` does. There it gets only the methods with a `read:` scope,
also with `admin`. When the row cannot be read, no request and no upgrade passes.

## Webhook triggers and Tailscale Funnel

PAN-4648 adds webhook triggers (`src/lib/triggers/`, user docs
`configuration/triggers.mdx`). Two auth rules come with them.

**The hook route is outside the gate by path.** `POST /hooks/:id/:secret`
(`routes/trigger-hooks.ts`) is not under `/api/` or `/events/`, so rule 1 of the
remote request gate passes it with no credential and `REMOTE_GATE_ALLOWLIST`
does not change. The URL secret is the authorization: the route hashes it with
SHA-256 and compares it to the stored hash with `timingSafeEqual`, and an
unknown id and a wrong secret get the same `404`. The management routes
(`/api/triggers`, `routes/triggers.ts`) stay behind the gate at the default
`admin` scope.

**A Funnel request reaches only `POST /hooks/*`** (plus the ten public MCP
surfaces while `mcp.public.enabled` is on; see "Public MCP (PAN-4947)" below).
Tailscale Funnel proxies
public traffic to `127.0.0.1`, so with the default `require_token_mint: false` a
funneled request would look like the local operator. Every funneled request
carries `Tailscale-Funnel-Request: ?1`: tailscaled deletes any client-sent copy
and sets it (`ipn/ipnlocal/serve.go` `addTailscaleIdentityHeaders`), so the
header cannot be forged through Funnel. `publicIngressOf` (and
`publicIngressOfIncoming` for raw Node requests) in
`src/dashboard/server/public-ingress.ts` classifies it as `funnel` from that
header, after checking the relay socket tag; `ws-auth.ts`, which has no socket,
uses `hasFunnelHeader`. Then:

- the remote request gate answers **404** `{ "error": "not found" }` to a Funnel
  request for any method or (normalized) path other than `POST /hooks/*` and,
  while Public MCP is on, the ten public MCP surfaces (exact raw path), before
  any credential check, and `isTrustedLocalCaller` is never true for one;
- the session mint (`rejectUnauthorizedDashboardSessionMintRequest`) never
  treats a Funnel request as a trusted peer;
- `authorizeDashboardUpgrade` answers **403** to a Funnel request before any
  other check, so no `/ws/*` socket opens.

The gate keys on the Funnel marker, never on `X-Forwarded-*`, because Traefik
and Tailscale Serve add those for legitimate local and tailnet visitors too.

**Opening and closing the address (PAN-8471).** `src/lib/tailscale/funnel.ts` is
the one owner of port 8443, which bots (`/mcp`, `/.well-known`, `/oauth`) and
triggers (`/hooks`) share. `POST /api/tailscale/funnel` with
`{ surface: "bots" | "triggers", open: boolean }` answers **403** to every
credential but the root session, the internal token included: agents on this host
can read that token. `GET` reports the state to any admin credential. The rules:

- a mount is ours only when it proxies the same path of this dashboard's port.
  Anything else on 8443, a `tailscale` command that still runs in a terminal
  included, is foreign. Funnel is allowed for a whole port, so opening beside a
  foreign handler would publish it: the call is refused and names it, and Overdeck
  never changes it;
- opening trusts `https://<MagicDNS name>` first, which by itself makes token
  sign-in necessary, then adds the missing mounts, reads the port again, and for
  bots turns on `mcp.public.enabled` last. A failure takes back the mounts that
  the call added;
- closing bots turns `mcp.public.enabled` off first, unless the overdeck.ai relay
  uses it, and then removes only the mounts of that surface.

**Public MCP (PAN-4947).** With `mcp.public.enabled` on, rule 0 also admits the
ten `METHOD path` pairs in `PUBLIC_MCP_SURFACES` (`src/lib/mcp/public-mcp.ts`):
`POST /mcp`, the three `/.well-known` OAuth documents, the five
`/oauth/mcp/*` endpoints and `GET /mcp/bot-file`, a bot task's file link
(PAN-6363; its token rides in the query and is the whole authorization). The match is on the raw path before `?` or `#`, with
no decoding or normalization, so `/mcp/`, `//mcp`, `/api/../mcp` and `/%6Dcp`
stay 404. The switch is read from the operator's global `config.yaml` only
(`isPublicMcpEnabled()`, cached, fails closed); `stripProjectSecurity` drops
`mcp.public` from the project layer, and `savePublicMcpEnabled`
(`public-mcp-write.ts`) writes the one node and clears the cache. Then:

- `routes/mcp.ts` answers **403** `public MCP accepts only OAuth sign-ins` to a
  Funnel `POST /mcp` whose token has no `oauthClientId`;
- `public-mcp-funnel.ts`, a second global middleware, rate-limits each admitted
  request (60 per minute per OAuth token on `/mcp`, 60 per minute per
  `x-forwarded-for` address for the authorize status poll, 60 per minute per
  address for `GET /mcp/bot-file`, 20 per minute per address otherwise; **429** with `Retry-After`) and writes one best-effort
  activity entry only for a non-routine request (status 500 or a refusal,
  `emitActivityEntry` drops a failed write) with the OAuth client id and never
  a token; an authorize `client_id` that is not `odc_` plus 32 hex characters
  is logged as null. Every request, routine ones included, is counted per
  OAuth client in `public-mcp-usage.ts`
  (`<OVERDECK_HOME>/public-mcp-usage.json`, 10-minute buckets rolled into
  daily totals after 24 hours) and the client's first routine `POST /mcp` is
  announced in Activity (PAN-6731). It re-checks the
  gate's admit condition itself, so the order of the two middlewares does not
  matter;
- `GET`/`PUT /api/mcp/public` (`routes/mcp-public.ts`, internal token or root
  session only) report and set the switch, with the Funnel commands, the
  public `/mcp` URL and the per-client `usage` view from `public-mcp-usage.ts`
  (PAN-6731). Turning the switch off also removes the Funnel mounts of Public
  MCP, so an internal caller that turns it on again cannot reopen an old address.
- `GET`/`POST /api/tailscale/funnel` report, open and close the address (see
  "Opening and closing the address" above).
- `GET`/`PUT /api/mcp/relay` (`routes/mcp-relay.ts`, internal token or root
  session only, primary dashboard only) report and set the overdeck.ai relay
  switch; enabling claims the relay hostname from the account service. They also
  report and set the shared-address switch `mcp.public.relay.shared` (PAN-6240).
  Over the relay itself these routes are 404 like every non-public path.

**Public MCP over the overdeck.ai relay (PAN-5492).** The relay forwards a whole
TLS connection and this dashboard terminates it, so a relay visitor controls
every header, the Funnel header and `X-Forwarded-For` included. The MCP relay
ingress tags each decrypted socket with `markRelaySocket` before HTTP sees it,
and `publicIngressOf` reads that tag before any header: a tagged request is
`relay` whatever it sends. Over the relay, the same rules as Funnel apply, with
these differences. Rule 0 admits it only while `isPublicIngressOpen('relay')`
holds (`mcp.public.enabled`, `mcp.public.relay.enabled` and a valid hostname),
and never to `POST /hooks/*`. `isTrustedLocalCaller`, `isTrustedLocalNodeRequest`
and `isLoopbackPeer` are false for it, and its socket never reports a loopback
address. `public-mcp-funnel.ts` rate-limits it on the tag's client IP (from the
relay's `open` frame), never on `X-Forwarded-For`, and every audit entry's
`details` carry `"ingress":"funnel"`, `"ingress":"relay"` or `"ingress":"gateway"`. `/mcp` accepts only
OAuth tokens (**403** `PUBLIC_OAUTH_ONLY`), and the OAuth issuer is
`https://<mcp.public.relay.hostname>`, never derived from `Host`. Because the
relay exposes every path, the raw Node handlers refuse it too:
`setupRelayIngressGuard` answers every upgrade with **403** before any other
upgrade listener runs, the knowledge viewer proxy never proxies it, the wake
host answers **404**, and the account sign-in callback answers **404**. The
machine side is described in [MCP-RELAY.md](MCP-RELAY.md) ("Machine side").

**The shared-address gateway (PAN-6240).** A stream the relay's gateway at
`mcp.overdeck.ai` opened is tagged `via: 'gateway'`, and `publicIngressOf`
answers `gateway` for it. Every relay rule above applies to it unchanged
(`isRelaySocket` is true, so the raw handlers refuse it the same way, and the
OAuth issuer is the machine's own `https://<mcp.public.relay.hostname>`). Two
rules are added: rule 0 also needs `mcp.public.relay.shared`, and `/mcp` refuses
with **401** `invalid_token` a token whose sign-in came through the gateway on
any other ingress, and any other token on gateway ingress (`gatewayBindingRefused`,
D-8 in [MCP-RELAY.md](MCP-RELAY.md)).

## Threat model

**Defends:**
- LAN clients that can reach the dashboard's `0.0.0.0` API port. Before this
  gate, a GET upgrade with no `Origin` header passed origin validation
  outright, so any machine on the LAN got a live PTY on `/ws/terminal` by
  omitting the header — no browser, no credential.
- Non-browser clients that forge an `Origin` header the server would
  otherwise trust; the credential check still runs after origin validation.
- LAN clients calling `/api/*` or `/events/*` routes that check only
  `Origin`: the remote request gate answers them **401** unless they carry a
  credential (PAN-3762).
- A lost or stolen paired device: revoking it ends its HTTP access and its
  open connections at once, and the root internal token was never on it.
- A leaked access token: it reaches only the routes its scopes name, can never
  mint a session, a pairing credential or another token, and revoking it ends
  its access and open connections at once.
- Other Docker containers on this machine reaching the host dashboard
  (PAN-5697). A workspace dev stack container that calls the dashboard port
  directly gets **401** without a credential, whatever `X-Forwarded-For` it
  forges. With the default `traefik.bind`, one that calls Traefik's own address
  shows up as its own bridge IP, which is no gateway, so it gets **401** too.
  Before PAN-5697 any peer inside a host Docker bridge subnet was trusted.
  A dashboard that runs inside a container is not covered (see "Peer trust").
- LAN clients reaching the dashboard through Traefik with a forged `Host`
  header (PAN-4299). Traefik publishes 80/443/8080 on `127.0.0.1` by default
  (`traefik.bind` in `~/.overdeck/config.toml`), so other machines cannot
  connect. Even with `bind = "all"`, a Traefik request whose rightmost
  `X-Forwarded-For` entry is not loopback or a gateway of Traefik's networks
  gets **401** from the session mint and from the remote request gate. With
  `bind = "all"`, Overdeck writes the 80, 443 and 8080 port lines with the
  explicit IPv4 host address `0.0.0.0`, which requests no IPv6 `[::]` listener
  for those ports. A port line you add without a host address
  publishes on IPv6 as well, and IPv6 clients on it reach Traefik through
  docker-proxy as the bridge gateway. A container created from a compose file
  older than PAN-4299 still publishes the managed ports on `[::]` until
  `pan restart --traefik` recreates it; `pan doctor` reports that as
  **Traefik port binding**.

- Other machines reaching the `pan dev` UI server (PAN-6231). It listens on
  `127.0.0.1` unless Traefik has to reach it. Where it listens on every
  interface, its `/api` and `/ws` proxy appends the client's address to
  `X-Forwarded-For`, and a loopback request whose last entry is not loopback
  gets **401** from the session mint and from the remote request gate without a
  credential. The same rule covers any host-local reverse proxy that appends
  its client's address, with `require_token_mint` on or off.
- A page served from the dev UI port when no `pan dev` is running (PAN-6231).
  `http://localhost:<dashboard.port>` and its `127.0.0.1` twin are trusted
  origins only for an API started in development mode
  (`OVERDECK_MODE=development`, as `pan dev` starts it).

**Does NOT defend:**
- A teammate with `editor` or `owner` access (PAN-630): they steer agents and
  terminals that run as this machine's OS user, so they can run any command
  here. Give `viewer` to anyone you would not give a shell.
- Any process running on this machine. It can mint a session as a loopback
  peer with zero credentials, then use that cookie on every upgrade — this
  gate closes the LAN hole, not the local-machine trust boundary.
- Exposure through a local reverse proxy or tunnel that does not name its
  client, while `dashboard.require_token_mint` is `false` (the default): the
  proxy connects from loopback, so a request with no `X-Forwarded-For`, or one
  whose last entry is loopback, is a trusted local caller. Two host-local
  proxies in a row give that shape (a tunnel pointed at the `pan dev` UI port,
  for example): the last entry is the first proxy's loopback address. Turn the
  switch on whenever a proxy forwards outside traffic.
- A local TCP forwarder that adds no forwarding header (`socat`, `ssh -L`):
  its requests are indistinguishable from a local browser, so they mint even
  with `require_token_mint` on. A browser on this machine is never locked out
  (PAN-5344); the price is that the toggle only catches proxies that announce
  themselves, which every HTTP reverse proxy Overdeck sets up does.
- A host-local proxy pointed at the managed Traefik (port 80/443) instead of
  the dashboard port. Traefik strips the proxy's forwarding headers and
  appends the Docker-bridge gateway it accepted the connection from, so the
  request looks exactly like a browser on `overdeck.localhost` and is trusted
  even with `require_token_mint` on (PAN-5344). The same holds for clients that
  reach Traefik through docker-proxy as the bridge gateway (the IPv6 and
  pre-PAN-4299 container cases under "Defends"). Point a reverse proxy at
  `http://127.0.0.1:<dashboard port>`, as Overdeck's own Tailscale Serve
  setup does.

## Troubleshooting

The dashboard shows a destructive **"Dashboard session could not be
established (HTTP 401)"** banner (`data-phase="unauthorized"`) when
`ensureDashboardSession()` gets a 401 from any mint host — with the two-host
mint (PAN-3711), a 401 from either host is a failure (D-4), since a socket on
that host would otherwise fail regardless of the other host's mint. Two
distinct causes produce different symptoms:

- **Missing trusted-origin configuration** (`OVERDECK_TRAEFIK_*` /
  `OVERDECK_TRUSTED_ORIGINS` not set for this launch) — the *mint itself*
  403s on origin, which the frontend does not distinguish from an unreachable
  server, so it surfaces as `unreachable`/`delayed`, not `unauthorized`. Fix:
  correct the trusted-origin env for this launch path, or add the address
  from Settings → Anywhere (`~/.overdeck/trusted-origins.json`).
- **Non-loopback peer with no credential** — the mint's origin check passes
  but neither the internal token nor an existing session is present and the
  peer is not loopback or the managed Traefik forwarding a local browser, so
  the mint itself 401s → `unauthorized`. Through `overdeck.localhost` this
  also happens when the dashboard cannot read the `overdeck-traefik` container
  from Docker (the server logs `cannot read the overdeck-traefik container`
  once). Open `http://localhost:3011` instead, or make the Docker socket
  readable by the dashboard's user. Fix: open the dashboard through `pan up` (its `#overdeck_token`
  hash bootstrap mints once with the internal token) or from a browser
  actually running on this machine.

## 2026-05 post-mortem

The PAN-457 cookie/session gate was removed from `/ws/terminal` and `/ws/rpc`
in 2026-05 (the `// Hotfix for #1166` comments this issue's work items
delete) because it broke every Traefik (`overdeck.localhost`) terminal. Three
root causes, two already fixed on `main` before this issue started:

1. The mint required the one-time `#overdeck_token` URL-hash token that only
   `pan up` injects, so any tab that was not freshly bootstrapped by `pan up`
   could never mint. **Fixed**: loopback and Docker-bridge peers now
   auto-mint with zero steps (`isLoopbackPeer`).
2. The session token was random per boot, so a dashboard restart invalidated
   every open tab's cookie. **Fixed**: the token is HMAC-derived from the
   persisted internal token, so it survives restarts
   (`dashboard-auth.test.ts`, "keeps a previously-minted session cookie valid
   across a restart").
3. The frontend silently swallowed a mint 401 (`if (response.status === 401)
   return null`), so a failed mint looked like an ordinary connection issue
   and nobody diagnosed it as an auth failure. **Fixed by this issue**:
   `ensureDashboardSession()` now throws `DashboardSessionUnauthorizedError`
   on a 401, and the dashboard shows the `unauthorized` phase loudly instead
   of failing silently.
