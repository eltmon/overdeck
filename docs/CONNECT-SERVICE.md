# Connect service (`services/connect`, connect.overdeck.ai)

The overdeck.ai directory, the WebRTC introduction, the relay add-on's credentials and metering, and the webhook inbox for Overdeck Anywhere (PAN-2356; issue PRD `.pan/drafts/pan-2356.md`, epic PRD `.pan/drafts/pan-2350.md` D-3, D-15, D-18, D-20). A Cloudflare Worker with one Durable Object per account. Machine side: `docs/ANYWHERE-ARCHITECTURE.md`; user pages: `configuration/remote-access.mdx` ("Find your machines through overdeck.ai") and `configuration/triggers.mdx` ("Hold events with the directory inbox").

## What it is

- **One Durable Object per account** (`AccountDirectory`, SQLite storage), named by the account's `userId` (`DIRECTORY.idFromName(userId)`). It owns every directory socket of that account's machines.
- **The Worker** checks each device token through the account service's `AccountRpc.verifyDevice` (service binding `ACCOUNT`), then hands the socket to the account's Durable Object with the verified identity in `X-Connect-Identity`. The token comes from `Authorization` (machines) or, when that header is absent, from the `overdeck.bearer.<token>` WebSocket subprotocol (phones, whose WebView cannot set headers); the Worker echoes that exact subprotocol on the 101 so the browser keeps the socket. The token never reaches the Durable Object, which never reads `Authorization`.
- **It carries transport only** (D-15), **except for the integration intake**, which keeps Linear and Slack installs' tokens (encrypted) and posts fixed status replies into Linear and Slack (PAN-6140, PAN-6141, epic D-1; see [Integration intake](#integration-intake-pan-6140)), and for people's Jira sign-ins, whose tokens it keeps (encrypted) and renews ([Jira sign-in](#jira-sign-in-pan-6924)). For Google Chat it stores no token, answers Google's own requests, with a status line when a message cannot go through, and posts the messages, cards and private messages that a machine asks for, because Google's app token must not leave the Worker ([Google Chat](#google-chat-pan-7672)). It does not store what it posts. Conversation bytes never cross it; it introduces two machines and steps aside. It never vouches for a key (D-18): linking needs the two-screen approval or a pairing code.
- Layout copies `services/share`: own Bun workspace (`@overdeck/connect-service`, FSL-1.1-MIT), Web APIs only, only `src/index.ts` imports `cloudflare:workers`, typechecked by `npm run typecheck:connect`, tests under `tests/unit/services/connect/` and `tests/integration/services/connect/`.
- A new stored field or time limit also changes the public privacy policy in `docs/legal/` (`docs/legal/EVIDENCE.md`, PAN-7694).

| File | Role |
| --- | --- |
| `src/index.ts` | Worker entry, the `AccountDirectory` class (delegates to `DirectoryHost`) and the `IntegrationInstall` class (delegates to `IntegrationInstallHost`, or to `SlackInstallHost`, `JiraInstallHost`, `GoogleChatInstallHost`, `GoogleChatRouteHost` or `GoogleChatSharedFileHost` for a request whose `X-Connect-Provider` is `slack`, `jira`, `google-chat`, `google-chat-route` or `google-chat-shared-file`) |
| `src/routes.ts`, `src/http.ts` | `GET /healthz`, `GET /v1/directory` (upgrade), `POST /h/:id`, the `/i/linear/*`, `/i/slack/*`, `/i/jira/*` and `/i/google-chat/*` routes; on `FILES_BASE_URL` only `/f/*` (PAN-8329) |
| `src/account.ts` | Device token check through `AccountRpc` (401 / 403 `grant_expired` / 503) |
| `src/protocol.ts` | Decoder for machine and client frames by socket role: known keys only, 64 KiB frames (360,000 characters for a machine's `upload` call, PAN-8250), 64-char labels, 16 endpoints |
| `src/directory-state.ts` | Pure reducer: presence, the machine limit, signalling, approvals, relay metering, inbox frames |
| `src/client-state.ts` | Pure reducer for phone clients: registration, the 5-client cap, phone signalling, forget |
| `src/ice-relay.ts` | The `ice-servers` and `relay-usage` answers shared by both reducers |
| `src/push-state.ts` | Pure push decisions: registration, the `push` checks and rate limit, the `push-result` for a delivery outcome |
| `src/activity-state.ts` | Pure Live Activity decisions (PAN-4839): activity registration, machine reports, the summed push, its rate limit and outcomes |
| `src/push/` | Push I/O: `config.ts` (secrets, shared types), `jwt.ts` (base64url, PEM, JWS input), `http.ts` (2 s fetch timeout), `service-account.ts` (a Google service account and its access tokens, shared with Google Chat, PAN-7717), `apns.ts`, `fcm.ts`, `deliver.ts` (provider choice, one retry; `deliverActivity` for Live Activity updates) |
| `src/directory.ts` | Durable Object glue: sockets, alarm, effects in order persist → register → send → close |
| `src/directory-store.ts` | SQLite schema, the `clients` upserts and the load that rebuilds the reducer state at wake-up |
| `src/relay-meter.ts`, `src/turn.ts` | Monthly relay usage; Cloudflare Realtime TURN credentials (600 s TTL) |
| `src/inbox.ts`, `src/inbox-intake.ts`, `src/seal.ts` | Inbox store, the public `POST /h/:id` route, `crypto_box_seal` in pure JS |
| `src/log.ts` | The only logger: frame type, environment id or client id, outcome; never a label, key or payload |
| `src/account-view.ts` | The account page's internal paths (PAN-4959): `ACCOUNT_PATHS`, `ACCOUNT_TABLES` and the `/account-view` builder |
| `src/integrations/token-crypto.ts` | PAN-6140: AES-256-GCM token encryption under the `INTEGRATION_TOKEN_KEYS` key set (`<keyId>.<iv>.<ciphertext>`, AAD per workspace and token kind) |
| `src/integrations/linear-api.ts` | PAN-6140: Linear OAuth (code exchange, refresh, revoke) and GraphQL (`viewer`, `agentActivityCreate`), each with a 5 s timeout |
| `src/integrations/install-base.ts` | PAN-6141: `InstallHostBase`, the provider-neutral half of every install host: schema, record, ownership, allowlist and its view, dedupe table, the queue of installs and uninstalls, storing an install after its index row (`adopt`, PAN-7695), deleting one that nobody signed in to again (`endUnrenewed`, PAN-7697), account DO calls, body helpers |
| `src/integrations/install-expiry.ts` | PAN-7696: `expireRows` deletes the ids of handled events after 24 hours and of bound Slack threads after 30 days, and sets the alarm to the next limit; `SLACK_THREAD_TTL_MS`. PAN-7697: when a connection in `reconnect` is deleted (`RECONNECT_TTL_MS`, `deletionTime`, `waitingInstall`) and when a failed deletion is tried again (`RECONNECT_RETRY_MS`) |
| `src/integrations/install-alarm.ts` | PAN-7696: `installAlarm`, the alarm of `IntegrationInstall`: a shared file ends, and every other object deletes its expired rows, then a connection that nobody signed in to again within 30 days (PAN-7697) |
| `src/integrations/install.ts` | PAN-6140: `IntegrationInstallHost`, one per Linear workspace: token custody and single-flight refresh, Linear's `/event` and `/expired` |
| `src/integrations/slack-install.ts` | PAN-6141: `SlackInstallHost`, one per Slack workspace: bot token custody with a one-hour lease, `/event`, `/expired`, `/revoked`, bound threads; `installHostFor` |
| `src/integrations/slack-api.ts` | PAN-6141: Slack Web API calls (`oauth.v2.access`, `users.info`, `chat.postMessage`, `chat.postEphemeral`, `auth.test`, `apps.uninstall`), each with a 5 s timeout; the scopes, events and route paths |
| `src/integrations/slack-routes.ts` | PAN-6141: `GET /i/slack/install`, `/callback`, `POST /i/slack/events` and `/interactivity`, and the `v0` signature check |
| `slack-app-manifest.json` | PAN-6141: the Slack app's manifest; a test compares its scopes, events and URLs with `slack-api.ts` |
| `src/integrations/jira-install.ts` | PAN-6924: `JiraInstallHost`, one per person, machine and Jira site: token custody, one refresh per revision, restore on a failed sign-in |
| `src/integrations/jira-api.ts` | PAN-6924: Atlassian's token, accessible-resources and `/myself` calls with typed outcomes (5 s, 4 s for a refresh), the authorize URL, the scopes and route paths |
| `src/integrations/jira-routes.ts` | PAN-6924: `GET /i/jira/install` and `/callback`, the page texts and `jiraWorkspaceId` |
| `src/integrations/google-chat-install.ts` | PAN-7672: `GoogleChatInstallHost`, one per connected person, and `GoogleChatRouteHost`, one per space or colleague. PAN-7717: the checks of every call, the list of spaces and the 24-hour notice |
| `src/integrations/google-chat-call.ts` | PAN-7717: the strict decoder of an `integration-chat` call |
| `src/integrations/google-chat-files.ts` | PAN-7891: the tickets for the files of a message, and for an upload and its finished file (PAN-8250), which both name a shared file and hold its key (PAN-8329) |
| `src/integrations/google-chat-shared-file.ts` | PAN-8329: `GoogleChatSharedFileHost`, one object for each file behind a download link: the encrypted pieces, and the alarm that deletes them after 7 days |
| `src/integrations/google-chat-shared-file-routes.ts` | PAN-8329: `GET /f/:id/:key`, the page of a file, and `GET /f/:id/:key/file`, its bytes. Only on the files host |
| `src/integrations/google-chat-rest.ts` | PAN-7717: the requests to the Google Chat API, with one piece of a file (PAN-7891), `cardsV2`, what each status of Google means, and the card of a file with its **Download** button (PAN-8329) |
| `src/integrations/google-chat-api.ts` | PAN-7672: the route paths, the consent URL, the code exchange, the People API call, and `plain`, which cleans names and labels |
| `src/integrations/google-chat-routes.ts` | PAN-7672: `GET /i/google-chat/install` and `/callback`, `POST /i/google-chat/events`, the page and status texts |
| `src/integrations/google-id-token.ts` | PAN-7672: the check of Google's bearer token, and `googleJson`, one call to Google with a 5 s timeout |
| `src/integrations/account-store.ts` | PAN-6140: the account DO's integration tables, install states, the install index, held events and the `integration-*` frame answers |
| `src/integrations/linear-routes.ts` | PAN-6140: `GET /i/linear/install`, `/identify`, `/callback` and `POST /i/linear/webhook` |
| `src/integrations/install-owner.ts` | PAN-6957: the owner check every install link passes: `startOwnerCheck`, the owner cookie, `GET /i/<provider>/owner` (`ownerReturn`) and the helpers the callbacks use |
| `src/integrations/install-state.ts`, `src/integrations/pages.ts` | PAN-6957: the install state (`stateOf`, `integrationStateOp`) and the escaped HTML pages, shared by the Linear, Slack, Jira and Google Chat routes |

The wire protocol is `packages/contracts/src/connect.ts` (runtime-import-free so the Worker imports it by relative path); the dashboard's `GET /api/directory` view is `packages/contracts/src/connect-view.ts`.

`connect.ts` also carries the phone app's frames (PAN-4823): `ClientToDirectoryFrame`, `DirectoryToClientFrame`, the machine's `push` and the directory's `push-result`, with `CLIENT_LIMIT`, `CONNECTOR_LIMIT`, `PUSH_RATE_PER_MINUTE` and `PUSH_SEALED_MAX_CHARS`. The directory serves the client role (PAN-4829, "Clients: phones and connectors" below). The directory forwards sealed push to APNs and FCM (PAN-4830, "Phone push" below).

The MCP relay is a separate service, `services/mcp-relay` on Fly.io, not part of this Worker. It forwards still-encrypted TLS for `<label>.mcp.overdeck.ai` to the owning machine and never decrypts it. See [MCP-RELAY.md](MCP-RELAY.md).

## Clients: phones and connectors (PAN-4829, PAN-4927)

- **Role.** A socket's first valid hello fixes its role: `hello` makes it a machine, `hello-client` a client. The decoder then accepts only that role's frames; a cross-role frame is `bad_frame`. A client's `platform` is `ios` or `android` (a phone) or `node` (an Overdeck connector, `pan mcp connector`, PAN-4927 D-18).
- **Phone key.** A phone's `hello-client.publicKeyHex` is its install-level push public key (PAN-4837 C-2). Link keys are per machine and never reach the directory.
- **Connector.** A connector sends the same frames as a phone; its `hello-client.publicKeyHex` is its install key, not a push key. `push-register` from a `node` client is always `bad_frame`. A re-hello that changes a client's family (phone ↔ connector) counts against the new family's cap and clears its push registration.
- **Welcome.** `welcome-client` carries the protocol, the wire plan and the exact `tier` (see "Plans"), `relayAllowed` and the account's machines with their online state.
- **Broadcasts.** Phones receive every `directory` frame machines receive and every `relay-status`, but never approvals or inbox frames. No machine frame ever lists a phone.
- **Signals.** A phone signals an online machine with `purpose: 'link'` only, and the machine sees `from` = the phone's `clientId`. A machine's `link` signal to an online phone arrives with `from` = its environment id. Phone to phone is `bad_frame`; an offline target is `peer_offline`.
- **ICE and relay.** `ice-servers` and `relay-usage` from a phone follow the machine rules and meter the account's relay allowance.
- **Storage.** Phones and connectors live in the `clients` table. Its nullable `push_platform`, `push_token` and `aps_environment` columns hold the phone's push registration. A connector (`platform: 'node'`) never writes them, because `push-register` from a `node` client is `bad_frame`. Only `push-register` and `push-unregister` (and a dead-token answer) write them; `hello-client` never does, so a reconnect keeps the registration. They were created with the table by PAN-4829 because `CREATE TABLE IF NOT EXISTS` cannot add columns later. A row and the rows that hang on it (`client_activities`, `activity_reports`, `held_prefs`) are deleted when the client sends `forget-client`, when `/revoke-device` names the device that last said hello for it, and when the account is deleted (PAN-7699).
- **Tags.** Every socket keeps the `machine` tag and the role lives in the socket attachment: tags are fixed at accept time, before the role is known, and renaming the tag would orphan sockets that hibernated before this shipped.

## Phone push (PAN-4830)

- **Register.** A phone sends `push-register { platform, token, apsEnvironment? }`: the token is 1-4096 chars of `[0-9A-Za-z:_.-]`, and `apsEnvironment` (`production` or `sandbox`) is iOS-only. iOS without it stores `production`. A `platform` that differs from the phone's `hello-client` platform answers `error bad_frame`. `push-unregister` clears the registration.
- **Push checks, in order.** A machine's `push { requestId, to, sealed, urgency, collapseId }` answers `push-result` `unknown_client` when `to` is not a phone of this account, `no_registration` when the phone has none, and `rate_limited` after 30 accepted pushes per account in one UTC minute. The count lives in the `meta` row `push_window`, so hibernation does not reset it. Whether the phone is online never matters: a closed app is why push exists.
- **APNs.** `POST https://api.push.apple.com/3/device/<token>` (`api.sandbox.push.apple.com` for `sandbox`), `apns-push-type: alert`, `apns-topic: ai.overdeck.app`, `apns-priority` 10 (high) or 5, `apns-collapse-id`. The body is exactly `{"aps":{"alert":{"title":"Overdeck","body":"Something needs you"},"mutable-content":1,"sound":"default","thread-id":"<collapseId>"},"s":"<sealed>"}`; the phone's notification extension opens `s`.
- **APNs provider token.** ES256 with `iat` rounded down to a 45-minute window and deterministic (RFC 6979) signatures, so every Durable Object in every isolate derives the same token per window. Apple answers `429 TooManyProviderTokenUpdates` when the token changes more often than about every 20 minutes, and rejects a token older than 60 minutes.
- **FCM.** `POST https://fcm.googleapis.com/v1/projects/<FCM_PROJECT_ID>/messages:send`, body exactly `{"message":{"token":"<token>","data":{"s":"<sealed>"},"android":{"priority":"HIGH","ttl":"3600s","collapse_key":"<collapseId>"}}}` (`NORMAL` for normal urgency). It has no `notification` key, so Android wakes the app's messaging service even when the app is closed. The OAuth access token comes from an RS256 service-account assertion and is cached until 5 minutes before it expires; a 401 drops it.
- **Dead tokens.** APNs 410, or 400 `BadDeviceToken` / `DeviceTokenNotForTopic` / `Unregistered`; FCM 404 or `UNREGISTERED`. The directory clears the registration only if the phone still holds the token that failed (it may have re-registered during the request) and answers `no_registration`.
- **Retry and time.** Each request has a 2 s timeout. A 5xx, network error or timeout of the send is retried once after 2 s; the OAuth exchange, 4xx and 429 are not. Worst case 8 s (OAuth 2 + send 2 + wait 2 + send 2), inside the machine's 10 s wait.
- **Answer.** Delivered ⇒ `push-result { ok: true }`; a dead token ⇒ `no_registration`; any other failure, including an unconfigured provider ⇒ `delivery_failed`.
- **Logs** carry only the frame type, ids and a short outcome (`delivered`, `gone`, `not_configured`, `failed_apns_503`, …), never a token, the sealed payload, a JWT, an access token or a key.

## Live Activity (PAN-4839)

The iPhone app's Live Activity shows two counts: how many items need the operator and how many agents are running. iOS draws it from the APNs push with no app code in between, so the push cannot be end-to-end encrypted (OD-1). The counts are the only phone data that reaches APNs in plain text.

- **Frames.** A phone sends `activity-register { token, apsEnvironment? }` (same token rule as `push-register`; iOS without `apsEnvironment` is `production`) and `activity-unregister {}`. A machine sends `push-activity { to, needsYou, running }` for each phone it is paired with: `to` is the phone's `clientId`, and each count is an integer from 0 to 9,999 (`ACTIVITY_COUNT_MAX`). `push-activity` has no answer frame. An Android phone's `activity-register` answers `error bad_frame` ("live activities are iOS only").
- **Storage.** `client_activities` (one row per phone: the token, `aps_environment`, and the sum last pushed with its time) and `activity_reports` (one row per phone and machine: the last counts and when they arrived). The rate window is the `meta` row `activity_window`. `forget-client` deletes the phone's rows in both tables; a machine's `forget` deletes that machine's reports. New tables, because `clients` cannot gain columns.
- **Summing.** The card shows the sum of the phone's fresh reports, one per machine. A report is fresh for 10 minutes (`ACTIVITY_STALE_MS`). A report is stored even while the phone has no registration, so `activity-register` pushes the current sum at once.
- **When to push.** After each report or registration: no fresh report ⇒ nothing; no registration ⇒ log `no_registration`; a sum that differs from the last push (or the first push after a register) ⇒ push at priority 10; the same sum 4 minutes (`ACTIVITY_REFRESH_MS`) after the last push ⇒ push at priority 5, which moves the stale date ahead; otherwise log `unchanged`. Each count in the sum is capped at 9,999.
- **APNs.** `POST https://api.push.apple.com/3/device/<token>` (`api.sandbox.push.apple.com` for `sandbox`) with `apns-push-type: liveactivity`, `apns-topic: ai.overdeck.app.push-type.liveactivity`, `apns-priority` 10 or 5, `apns-expiration` = the stale date, and no collapse id. The body is exactly `{"aps":{"timestamp":<seconds>,"event":"update","content-state":{"needsYou":N,"running":M},"stale-date":<timestamp + 600>}}`. It uses the same `.p8` key and provider token as alert push.
- **Dead tokens and failures.** A dead-token answer (as for alert push) clears the registration only if the phone still holds that token. Any other failure, or an unconfigured APNs, forgets the last pushed sum, so the next report pushes again. A 5xx or network error is retried once after 2 s.
- **Logs** carry the frame type, the client id, the machine's environment id for `push-activity`, and an outcome (`pushed`, `refreshed`, `unchanged`, `no_registration`, `rate_limited`, `delivered`, `gone`, `failed_apns_503`, …). Never a token.

## Phone notification preferences relay (PAN-5022)

A phone's notification preferences (pause and muted types, PAN-5019) reach a paired machine over a link channel only while the phone can reach that machine. The directory also holds them for a machine the phone cannot reach, until that machine next connects. The directory never reads them: each box is `nonce(24) || crypto_box_easy(plaintext, nonce, machinePublicKey, phoneLinkSecretKey)`, an authenticated box from the phone's link key for that machine to the machine key, base64. Only that machine can open it, and opening it with the phone's link public key proves which phone made it. No bearer token goes into the box.

- **Frames.** A phone sends `prefs-store { requestId, to, revision, box }`: `requestId` is 32 lowercase hex and becomes the row id, `to` is the machine's environment id, `revision` is a safe integer ≥ 1, `box` is base64 of at most 2,048 characters. The directory answers the phone with `prefs-stored { requestId, ok: true }` or `prefs-stored { requestId, ok: false, error }`, where `error` is `unknown_machine` (`to` is not a machine of the account), `rate_limited` or `not_a_phone` (a connector, `platform: node`, sent it). It hands the box to the machine as `prefs-event { id, clientId, box }`. The machine answers `prefs-ack { id, clientId }`, and the directory sends the phone `prefs-applied { from, revision }` when the phone is online.
- **Storage.** `held_prefs` holds one row per (phone, machine): `id`, `revision`, `box`, `stored_at`. A new `prefs-store` replaces the row. A `prefs-ack` whose `id` matches deletes it; an ack for a row a newer store replaced changes nothing (log `stale_ack`). The rows are also deleted by `forget-client` (the phone's rows), by a machine's `forget` or the account page's **Remove** (that machine's rows), and by `/delete-account`. Rows have no time limit: at most 5 phones times the account's machines. The rate window is the `meta` row `prefs_window`.
- **Delivery.** On `prefs-store` the directory sends `prefs-event` at once when the machine has an open socket. A machine's `hello` sends one `prefs-event` per row held for it, oldest first, right after `welcome`. A machine that predates this feature ignores `prefs-event` and never acknowledges it, so the row is sent again on each `hello` until that machine is upgraded.
- **`prefsHeld`.** `welcome-client` carries `prefsHeld: [{ environmentId, revision }]`, every row held for that phone. A phone marks a machine applied when a welcome no longer lists it at the revision the phone stored. A directory older than this feature sends no `prefsHeld`, and the phone then never sends `prefs-store`. `CONNECT_PROTOCOL_VERSION` stays 1: the frames are additive.
- **The machine's checks.** The machine opens the box with the `phoneKey` of each active phone record whose `clientId` equals the frame's, and the first that opens is the sender. The plaintext `{ v: 1, clientId, environmentId, revision, prefs }` must name that `clientId` and this machine, and the record must hold scope `tell`. It stores the prefs with the record id and revision, so prefs older than ones already stored from the same token are skipped. It acknowledges a box it stored, found stale or rejected for good, and sends nothing on a local failure, so the directory sends the box again on the next `hello`.
- **Logs** carry the frame type, the client id, the machine's environment id and an outcome (`delivered`, `held`, `applied`, `stale_ack`, `unknown_machine`, `rate_limited`, `not_a_phone`). Never the box.

## Integration intake (PAN-6140)

Linear users delegate an issue to Overdeck, or mention it, and the work runs on their own machine. Linear allows one webhook URL per app and expects a 200 within 5 s and a first agent activity within 10 s, so the intake lives on this Worker, free on every plan (no plan check anywhere, D-6140-18). PRD: `.pan/drafts/PAN-6140.md`.

**Two Durable Objects.** Each provider installation has one `IntegrationInstall` object, `INSTALLS.idFromName("<provider>:" + workspaceId)`: for Linear, `"linear:" + organizationId` (D-6140-1). The account DO names it from the provider stored on its row (PAN-6506) and sends that provider in `X-Connect-Provider` (PAN-6141); for Slack it is `"slack:" + teamId`. The webhook carries `organizationId` and no account id, so no global table is needed. It holds the install record, the encrypted tokens and the allowlist, and it is the only place that refreshes that workspace's tokens. The account's `AccountDirectory` adds five tables (D-6140-2): `integration_installs` (the workspaces this account owns), `integration_removals` (PAN-7695: the installs of a removed machine whose uninstall is tried again, see Teardown), `integration_states` (pending installs, single use, 15 minutes, only the SHA-256 of the nonce stored), `integration_state_owners` (PAN-6957: for each state, the SHA-256 of the owner cookie of the browser that opened it and whether it passed the owner check) and `integration_events` (held sealed events). All five are in `ACCOUNT_TABLES`. The account object's alarm deletes an expired install state and its owner row 15 minutes after the install started, also when nothing else happens in the account (PAN-7696).

**Install flow (FR-3, FR-4, D-6140-3).** A machine sends `integration-install-start` and gets `integration-install-url`: `<PUBLIC_BASE_URL>/i/linear/install?state=<accountDoId>.<nonce>`. `/i/linear/install` sends the browser to account.overdeck.ai's [owner check](#owner-check-pan-6957), and `/i/linear/owner` then redirects a verified owner to a `scope=read` Linear authorization. `/i/linear/identify` exchanges that code, reads `viewer { id name organization { id name } }`, revokes the user token at once, records the installer and workspace on the state, and redirects to the `actor=app` authorization (`read,write,app:assignable,app:mentionable`, `prompt=consent`). `/i/linear/callback` exchanges the app code, reads the app user and organization, spends the state, refuses an organization other than the identified one, and calls the install DO's `/install`. Pages: expired (400), cancelled (200, also on `?error=`), wrong workspace (400), installed (200), and "Linear did not answer" (502, when Linear or the install DO fails; the new tokens are then revoked, unless an earlier install stays, see below). Every page is escaped HTML with `default-src 'none'`. Reinstalling from the same account keeps the allowlist and moves the target machine; another account's install replaces the old one and resets the allowlist (D-6140-13).

**Index row first (PAN-7695).** The account's `integration_installs` row is the only way to an install record, so the install DO writes nothing before the account has that row. When the account cannot be told, `/install` answers `502 { error: "publish_failed", kept }` and the object is exactly as it was: `kept: true` means that an earlier install goes on working, `kept: false` that nothing is stored. With `kept: true` the callback does not revoke the new tokens, because Linear does not say whether ending one token pair spares the other pair of the same app and workspace; nobody holds those tokens afterwards. In a takeover the first account hears of it last, after the new record is stored, and a failure there is only logged (`previous_not_told`): its stale row goes when it next lists its installs. Installs, uninstalls and the deletion after a revoked probe run one at a time, and `/status`, `/token` and `/allowlist` wait for them, so a machine that lists as soon as the row exists gets the new record and not a 404. `/event` does not wait. Every uninstall answers the `installedAt` of the record it removed, so the account keeps the row of a newer install. Slack's install DO does the same.

**Webhook (FR-1, FR-2, D-6140-5).** `POST /i/linear/webhook` reads at most 256 KiB, checks `Linear-Signature` (hex HMAC-SHA256 of the raw body with `LINEAR_WEBHOOK_SECRET`, constant-time), parses JSON, refuses a `webhookTimestamp` more than 60 s away, rate-limits per `organizationId`, then sends `AgentSessionEvent` `created`/`prompted` to the install DO's `/event` and `OAuthApp` `revoked` to `/revoked`; anything else answers `{ ignored: true }`. The answer never waits on Linear: `/event` dedupes, authorizes and forwards (Durable Object work only), and the status reply is posted afterwards in `ctx.waitUntil`. An install DO 5xx makes the webhook answer 500, so Linear retries.

**Dedupe (D-6140-7).** Key `created:<agentSession.id>` or `prompted:<agentActivity.id>`, kept 24 hours, plus an in-memory in-flight set. The install object's alarm deletes the key at that limit, also when no further event comes (PAN-7696). An object whose keys were stored before that gets its alarm at its next `/status`, which every list of the integrations calls. The key is recorded only after the event was forwarded, held, refused, or answered 404/429; a failed forward records nothing, so Linear's retry is processed. The `seen_deliveries` table belongs to the install DO named `<provider>:<workspaceId>`, whose `install` table holds exactly one row, so its keys are already scoped by provider and installation and need no prefix (PAN-6506 D-12). The machine's delegation ledger keys a command by `<provider>:<installationId>:<provider event id>`, so a Linear and a Slack event can never share a key. The held-event row keeps its Worker-minted UUID delivery id as its key (D-1).

**Authorization (D-6140-4, D-6140-12, FR-7).** `created` is authorized by `agentSession.creatorId`, `prompted` by `agentActivity.userId`. The installer is always allowed and cannot be removed; the allowlist holds at most 200 other users. A missing or unknown actor gets a `response` activity: "Only people on this workspace's Overdeck allowlist can use Overdeck here. Ask <installer> to add you in Overdeck Settings → Anywhere → Integrations." Nothing is forwarded.

**Status replies (FR-10).** On `created`: an ephemeral `thought` "Overdeck got your message. The answer comes here." when delivered (Linear calls an agent unresponsive without a first activity within 10 seconds, and replaces an ephemeral one with the next; PAN-8484), or a lasting one "Queued: <label> is offline. Work starts when it reconnects (within 24 hours)." when held. On a held `prompted`: "Queued: <label> is offline. Your reply is delivered when it reconnects." Queue full: an `error` "Overdeck's queue for <label> is full, so this was not delivered. Try again later." Target machine gone: an `error` "The machine this workspace was installed for is no longer signed in. Reinstall Overdeck from Settings → Anywhere → Integrations." A held `created` event that expires unacknowledged: an `error` "<label> did not reconnect within 24 hours, so nothing ran. Delegate the issue again once it is online." (D-6140-9). A failed post is logged and never retried; a 401 gets one forced refresh and one retry.

**Hold (D-6140-6, D-6140-8, FR-9).** The install DO forwards an `IntegrationEventEnvelope` (routing fields plus the verified webhook body, unchanged for Linear and Slack; for Google Chat a new body [without Google's tokens](#google-chat-pan-7672)) to the account DO's `/integration-event`, which seals it to the target machine's key and sends `integration-event` live or holds it. The frame, the row and the envelope share one event id. Held events go out after the machine's `welcome`, are deleted on `integration-ack`, are re-sent after `integration-nack` at `max(retryAfterSeconds, 60 s)` through the alarm, and expire after 24 hours. The held row stores, unsealed, only ids: provider, workspace id, session id (for Slack and Google Chat, the thread key) and kind.

**Token custody (FR-5, FR-6, D-6140-10, D-6140-11, D-6140-15, D-6140-16).** Access and refresh tokens are stored only as AES-256-GCM ciphertext `<keyId>.<iv>.<ciphertext>` with AAD `linear:<workspaceId>:access|refresh`. A token within 5 minutes of expiry (or `forceRefresh`) is refreshed first, through one in-memory single-flight promise. Linear refusing the refresh (400/401 `invalid_grant`) marks the install `reconnect`, wipes both ciphertexts, keeps the record and allowlist for 30 days (PAN-7697, see Teardown), and broadcasts `integration-changed`; a network error or 5xx retries once with the same refresh token, then answers `upstream_unavailable` with no change. Only the target machine gets a token (`not_target_machine` otherwise), and `integration-token-result` carries it sealed to that machine's key. Keys rotate by order: the first key encrypts, every key decrypts, and a token read under an older key is re-encrypted under the first.

**Teardown (D-6140-13, D-6140-14, D-6140-20, FR-12).** `integration-uninstall` (any machine of the owning account) revokes both tokens at Linear and deletes the install. `forget` and the account page's Remove delete the machine's held events and uninstall (with revoke) every install that targets it; `/revoke-device` changes no install. `/delete-account` uninstalls every install before emptying the tables. An index row goes only after its record is gone (PAN-7695): the install DO answered 200, or 404 `unknown_install` because it has no record of this account. Every other answer, also a 503, is a failure. `forget` and Remove note each uninstall in `integration_removals` before they try it, and the alarm repeats a failed one every hour, without an end (`INTEGRATION_REMOVAL_RETRY_MS`). Until then the index row stays, and `integration-list` leaves the install out while its object fails. A new install of that workspace ends the wait; a new sign-in of the removed machine does not. A removal whose record targets another machine by then (`removed: false`) is settled and the install stays. `OAuthApp revoked` for this app's client id first probes the stored token with `viewer { id }`; only a 401 followed by a refused forced refresh deletes the install and its index row. For an install that is in `reconnect` already, no token is left to probe with, so the webhook deletes nothing and the next rule applies.

**A connection that nobody signs in to again (PAN-7697).** A Linear, Slack or Jira install in `reconnect` is deleted 30 days after the refusal (`RECONNECT_TTL_MS`), counted from `updated_at`, which only the refusal writes on such a row. A new sign-in before that keeps the record and the allowlist, and ends the limit. The view of the install carries the time as `deletesAt`; an active install has none. The object's one alarm does it: it sets the next try one hour ahead (`RECONNECT_RETRY_MS`), then `endUnrenewed` waits for installs and uninstalls that are running, reads the row again, tells the account DO with `/integration-removed`, and only after a 200 deletes its own rows. A failed call keeps the record and the index row, and the alarm tries again every hour. The log frame is `install-unrenewed`, with `deleted` or `remove_failed`. A row that was refused before this rule gets its alarm at its next `/status`, or for Linear at a `revoked` webhook; when its 30 days are over, it is deleted then, without a notice.

**Providers (PAN-6506).** The account DO reads held events, expired events and install index rows as the `provider` stored on the row; a value it does not know reads as `linear`, the only provider that wrote rows before PAN-6506, so no table is rewritten. A machine frame may name any provider in `DELEGATION_PROVIDERS` (`linear`, `slack`, `github`, `rally`, `jira`, `google-chat`); any other provider string answers `bad_frame`. The Worker never serves `github` or `rally` (PAN-6507 and PAN-6509 run on the machine) and answers `integration_not_configured` for them. `SERVED_INTEGRATION_PROVIDERS` is `['linear', 'slack', 'jira', 'google-chat']`; `jira` is the sign-in only (PAN-6924), because Jira delegation runs on the machine (PAN-6508). A frame naming a provider answers `error integration_not_configured` with its `requestId` unless that provider's secrets are set; `integration-list` needs at least one configured provider. The internal paths the install DOs call accept every served provider. Listing leaves out an install whose install DO answers `integration_not_configured` (its provider's secrets were removed) and keeps its index row, so one provider never fails the whole list. An install state belongs to the provider that created it: `peek`, `identify` and `consume` name a provider (`linear` when they name none, as the Linear routes do) and answer `unknown_state` for another provider's state, which a refused `consume` leaves in place. No state is created for a provider whose secrets are not set.

**Delegation commands (PAN-6506).** [`packages/contracts/src/factory-bridge.ts`](../packages/contracts/src/factory-bridge.ts) is the provider-neutral boundary between an opened `integration-event` and what a machine runs (consumer: the machine-side intake, [`src/dashboard/server/services/factory-intake.ts`](../src/dashboard/server/services/factory-intake.ts)). `decodeDelegation(envelope, install)` reads the verified body through a per-provider adapter and returns a versioned command with one of five actions: `start`, `stop`, `steer`, `answer` or `progress` (`progress` is outbound only; a Slack button click decodes to `answer`, PAN-6141). Envelope version 1 is today's Linear `IntegrationEventEnvelope`, which the Worker keeps sending; version 2 carries `provider` and `installationId` for new providers (PAN-6141 emits it for Slack, PAN-7672 for Google Chat). A refused envelope gets one code: `unsupported_version`, `malformed`, `unknown_provider`, `cross_install` (the envelope or body names another installation), `spoofed_actor` (the envelope actor is not the body's actor), `actor_not_allowed` or `unrecognized_event`. Capabilities default to unavailable: an accepted command whose action the installation has not opted into gets disposition `dashboard`, so the action goes to the dashboard for a person and nothing runs. The command's subject names the tracker issue, which can live in a different tool than the provider that sent the request. `applyDelegation` is the pure dedupe-and-audit ledger; its audit keeps ids and outcomes only.

**Machine side (PAN-6146).** On the machine, [`factory-intake.ts`](../src/dashboard/server/services/factory-intake.ts) reads every `integration-event`. Boot (`anywhere-boot.ts`) builds the installs cache, the token client and the intake right after the `DirectoryClient` and before `directory.start()`, so they subscribe before the socket opens; a frame that still finds no subscriber is re-sent after the next `welcome`. Frames run one at a time through one promise queue. For each frame the intake opens the box with the machine key, parses the envelope, checks the provider, refuses an envelope received more than `INTEGRATION_HOLD_MS` + 5 minutes ago as `stale`, looks up the install, checks that the install targets this machine, and calls `decodeDelegation` with the installer and allowlist ids as `allowedActorIds`. Before it refuses with `unknown_install`, `wrong_machine` or `actor_not_allowed`, it fetches the installs list once more, because the Worker does not broadcast allowlist edits; a failed refetch is `cache_unavailable`. It then claims the delegation key in the ledger (the file is written before the handler runs), so a held event re-sent after a lost ack and a provider retry with a new delivery id are both duplicates. Answers: an unopenable box, an unknown provider, a stale event, an unknown install, a wrong target machine, every decode rejection, a duplicate, and a handler result of `done` or `failed` are acked, because none of them can succeed later. An unreadable installs list is nacked for 60 s. A handler `retry` releases the claim and is nacked for its `retryAfterSeconds` clamped to 60–3600 s. A thrown handler or a failed ledger write is nacked for 300 s. Execution is at most once: if the process dies between the claim and the handler's answer, the event counts as handled. The ledger, the machine-level rejections (`unopenable`, `unknown_provider`, `stale`, `unknown_install`, `wrong_machine`, `cache_unavailable`) and the recorded requests live in `${OVERDECK_HOME}/integrations/delegation-ledger.json` (mode 0600). Memory changes only after the file is renamed into place; a file that does not parse is moved aside to `delegation-ledger.json.corrupt-<ms>`. Each write keeps at most 5000 ledger audit entries, 1000 rejections (48 hours) and 100 recorded requests. Each provider has at most one handler in [`integration-handlers.ts`](../src/dashboard/server/services/integration-handlers.ts) (Linear: PAN-6147); it receives only `run` effects and supplies the install's capabilities and project. A `dashboard` effect, or a `run` effect with no handler, is recorded as a request (ids, action, disposition and the subject's tracker ref, never text) and acked. After a `dashboard` effect is recorded, the intake calls the handler's optional `recorded` method, so the handler can tell the person that nothing runs; Slack uses it, and an error it throws is logged as `recorded_hook_failed` and changes nothing. The installs cache ([`integration-installs.ts`](../src/dashboard/server/services/integration-installs.ts)) fills from every `integration-installs` frame, is invalidated by `welcome` and `integration-changed`, and sends one `integration-list` at a time. The token client ([`integration-tokens.ts`](../src/dashboard/server/services/integration-tokens.ts)) holds access tokens in memory only, keyed by provider and workspace, reuses each until 5 minutes before `expiresAt`, clears on `welcome` and `integration-changed`, and retries a provider 401 once with `forceRefresh: true`. Renewal always goes through `integration-token`; the machine never calls the provider's OAuth endpoints. Log lines carry the provider, the delivery id and an outcome code only.

**Management (PAN-6528).** [`src/dashboard/server/routes/anywhere-integrations.ts`](../src/dashboard/server/routes/anywhere-integrations.ts) serves these routes for all apps, and more for [Slack](#slack-on-the-machine-pan-6601), [Google Chat](#google-chat-on-the-machine-pan-7718) and Jira: `GET /api/anywhere/integrations` (the installs, the recorded requests newest first, the directory state, this machine's environment id and the delegation opt-in), `POST /api/anywhere/integrations/install` (`{ provider: "linear" }`, `slack`, `jira` or `google-chat`; answers the single-use install URL; it also reconnects), `GET …/:provider/:workspaceId/members`, `POST …/:provider/:workspaceId/allowlist`, `DELETE …/:provider/:workspaceId` and `POST /api/anywhere/integrations/questions` (PAN-8481: body exactly `{ inSharedPlaces: boolean }`, writes `integrations.outgoing.questions_in_shared_places` and answers `{ questionsInSharedPlaces }`, which the list has too). They need `admin` (no `route-scopes.ts` row), refuse a request that arrives over an Anywhere channel with 403, and send `Cache-Control: no-store` on every answer. GET reads the installs cache; `?fresh=1` sends one `integration-list` instead, because the Worker does not broadcast allowlist edits. When the installs cannot be read, GET still answers 200 with `installs: null` and `installsError`. The allowlist route checks the edit on the machine (at most 50 each way, the id and name rules, the installer never removed) and sends one `integration-allowlist`; its `integration-installs` answer refills the installs cache, so the intake's next decision uses the new list. The members route checks the install locally and lists members only on the install's target machine (`listLinearMembers` in `linear-agent-api.ts`, through `withToken`); elsewhere it answers 409 `not_target_machine` with the target's label and asks for no token. The recorded requests come from the intake's own ledger store through `currentIntegrationLedger()`, set in boot and cleared in `stopAnywhere()`. The Settings panel ([`IntegrationsPanel.tsx`](../src/dashboard/frontend/src/components/Settings/anywhere/IntegrationsPanel.tsx)) and `pan integrations` ([`src/cli/commands/integrations.ts`](../src/cli/commands/integrations.ts)) call the same routes. Log lines carry the route and an error code only: never a token, an install URL or a member name.

**The people of one place (PAN-7895).** `GET …/:provider/:workspaceId/members?place=<id>` answers only the people of one Slack channel or Google Chat space, with `place: { id, name }`. A malformed id, or a place for another provider, is 400 `bad_request`; a space that Overdeck is not in any more is 404 `unknown_place`. A place that Google refuses is an error and not an empty list, because an empty list would look like a place without people. The page opens that list by address, `/settings?add-people=<provider>&install=<workspaceId>&place=<id>#anywhere-integrations`. Only [`addPeopleLink.ts`](../src/dashboard/frontend/src/components/Settings/anywhere/addPeopleLink.ts) writes and reads it. It holds ids only and gives no right: the page needs the usual sign-in, and **Allow** stays one click for each person.

**A new place (PAN-7895).** The owner's first mention in a channel or space puts "People to allow" into "Needs you", and one line that only they see into the chat. `firstMention` in [`chat-delegation.ts`](../src/dashboard/server/services/chat-delegation.ts) does it before the message is handled, for a mention that the gate passed as the owner's own. It never delays or fails the mention; a failure is one log line, `place_not_offered`. The table `chat_places` in `overdeck.db` ([`chat-place-records.ts`](../src/lib/overdeck/chat-place-records.ts)) has one row per place: provider, connection, place id, its name and two times, and never a text or a person. So a place is offered once. One with a thread record of the last 30 days, or with a connected conversation, is stored as done without a notice.

**Nobody left to allow (PAN-8220).** A place where everybody is the installer or allowed already needs no notice. `everybodyAllowed` in [`chat-place-people.ts`](../src/dashboard/server/services/chat-place-people.ts) reads the people of the place and compares. At the first mention, a yes stores the place as done, without its name and without the line in the chat. For an open notice, [`chat-places.ts`](../src/dashboard/server/services/chat-places.ts) starts the same check behind the feed read, once for each place and set of allowed people, and ends the notice on a yes; the next read leaves it out. Neither the mention nor the feed waits for the check. In doubt the notice stays: after a failed read, for a cut-off or an empty list, and for a connection that is unknown or that another machine serves.

| Route | What it does |
| --- | --- |
| `GET /api/anywhere/chat-places` | The open notices, without those whose connection is gone. It may start the check that ends a notice where everybody is allowed |
| `POST /api/anywhere/chat-places/done` | Body `{ provider, workspaceId, place }`; ends one. The page calls it after **Add people**, for **Close** when nobody is left, once the list in Settings has shown the people of the place, and for **Not now** |

Both are root only ([DASHBOARD-AUTH.md](DASHBOARD-AUTH.md)). The owner is not told when somebody who is not allowed asks: the Worker refuses that person by itself and tells no machine.

**Linear handler (PAN-6147).** [`factory-linearStart.ts`](../src/dashboard/server/services/factory-linearStart.ts) is the Linear handler, registered in boot before `integrationIntake.start()` and unregistered in `stopAnywhere()`. Its `install()` reads `integrations.linear.delegation` from the global config (global layer only; off by default) and grants `start`, `stop` and `steer` when it is on; otherwise every Linear command stays a recorded `dashboard` request. A `start` parses the identifier (`LETTERS-NUMBER` only), then checks with [`linear-agent-api.ts`](../src/dashboard/server/services/linear-agent-api.ts) that Linear names the install's app user as the issue's delegate, and a mention goes to the reply module (PAN-6149). It resolves the project by the team-key prefix and requires that the prefix resolves to the Linear tracker. A mapped team then starts as a detached `pan start <ID> --plan auto`, resumes as `pan resume <ID>` when the stopped agent has a saved session, or joins an agent that is already running. An unmapped team gets a `select` question listing up to 10 projects that track issues in Linear and have no `github_repo`, ranked by Linear's repository suggestions; the answer adds the team key to the project's `issue_prefixes` in `projects.yaml` ([`linear-project-choice.ts`](../src/dashboard/server/services/linear-project-choice.ts)). A `stop` runs a detached `pan kill <ID>`; when a start or resume the handler launched for the issue is still running, the stop first waits for it to exit, because a kill that runs first finds no agent and exits 0 (the record of in-flight starts is in memory only). A live planning pane counts as a running agent, so a second session joins it. The session map [`linear-sessions.ts`](../src/dashboard/server/services/linear-sessions.ts) keeps each session's installation, issue, team key, project, run and state in `${OVERDECK_HOME}/integrations/linear-sessions.json` (mode 0600, at most 1000 records, ended records kept 30 days), plus each issue's current run. A session that starts an issue joins the issue's active run or opens a new one; a stop from any session of the active run stops it, and when the kill exits 0 the run and every session in it become `stopped`, so a late stop from an ended run cannot touch a newer one. The handler never awaits a command's completion: a follower posts a failed start or the stop result. It returns `retry` (60 s) only for a transient Linear or directory failure before any side effect other than an idempotent upsert of the same session record. Log lines are `[linear-agent] <deliveryId> <outcome>`.

**Linear mirror (PAN-6148).** [`linear-mirror-service.ts`](../src/dashboard/server/services/linear-mirror-service.ts) writes what Overdeck knows about a delegated issue into its Linear Agent Session; the pure mapping from facts to ops is [`factory-linearUpdates.ts`](../src/dashboard/server/services/factory-linearUpdates.ts) (`mirrorLinear`). Boot starts it right after the Linear handler, on the primary dashboard only, and `stopAnywhere()` stops it. It reconciles, it does not replay: an event-store subscription refreshes in-memory caches and schedules a reconcile of the issue after a 2 s debounce (`agent.activity_changed` never schedules), and a 30 s tick reconciles every target session from `activeSessions()`; only the tick reads the plan and posts progress or keepalives. The facts are the derived issue state from the issue service, the xBRIEF plan (top-level items, `readWorkspacePlanSync`), pending questions from `agent.enrichment_changed` (AskUserQuestion and `pan ask`), the last activity of `agent-<id>` or `planning-<id>`, the journal entries `merge.failed`, `review.stall-escalated`, `conflict.repair-escalated`, `merge.refusal-escalated`, `verification.deferral-escalated` and `merge.completed`, and the `planning.failed` event. It writes only to `activeForIssue(issueId)` and re-reads it before each op. One-shot ops carry a mark key (`pr:<url>`, `q:<toolUseId>:<index>`, `edge:<type>:<at>`, `terminal`) that [`linear-mirror-ledger.ts`](../src/dashboard/server/services/linear-mirror-ledger.ts) records after Linear accepts the op or it is given up, in `${OVERDECK_HOME}/integrations/linear-mirror.json` (mode 0600, at most 1000 sessions and 200 keys each, entries kept 30 days), with the last plan hash, the last posted state and the keepalive clock. A transient failure retries on the next 30 s tick, up to 20 tries; a permanent failure is given up at once, and a refused plan stops plan updates for that session until restart. After the terminal response (the PR merged or the issue closed, only when the mirror saw the issue unfinished first, or a live `merge.completed`) it calls `stopRun`, so nothing more is written to the run. The opt-in `integrations.linear.delegation` and a token client gate every write. Log lines are `[linear-mirror] <sessionId> <op> <outcome>`.

**Linear replies and mentions (PAN-6149).** The contract's `start` command carries the comment that opened a `created` session (`text`) and Linear's `promptContext` (`context`), each only when non-empty. `commentIds` names the comments that hold the text of a command, so that the approval gate can hold them back from prompts (PAN-7937): `agentSession.comment.id`, unless another person wrote that comment, and `agentSession.sourceCommentId` for `created`, and `agentActivity.sourceCommentId` for `prompted`. A webhook without them passes as before. `promptContext` is one text with every comment of the issue in it, so `contextToShow` (`factory-linearStart.ts`) gives a mention `HELD_COMMENT_LINE` instead while another comment of the issue is not approved, and no context when all are approved or the owner edited this one. [`factory-linearReply.ts`](../src/dashboard/server/services/factory-linearReply.ts) (`replyLinear`) handles what the handler passes it: a non-delegated `start` (a mention) and every `steer` outside the project question (a reply). It first checks that the stored session belongs to the command's installation and issue (`session_mismatch`, nothing posted). A reply in a session of the issue's active run answers the agent's first pending question set that the mirror showed in that session, matched by its mirror ledger key `q:<toolId>:0` (boot shares one `LinearMirrorLedger` between the handler and the mirror), through the dashboard's answer path; a pick maps to its option label, other text is free text, and a multi-question set takes one reply per question, collected in memory. Any other reply, and any reply in a `mention` session, goes to the running agent (`agent-<id>`, else `planning-<id>`) as one `messageAgent` message wrapped in the tracker-text envelope and keyed `linear:<event.id>`; a transport that cannot enforce the key gets one unkeyed retry. A mention reaches the running agent the same way (session state `mention`), or else opens a project conversation seeded with the issue and the comment (session state `conversation` with `conversationName` and a persisted `pendingTurn`); a reply in that session continues the conversation and Stop stops it. A reply in a session with no live run is handled as a mention. A mention never launches `pan start`, `pan resume` or `pan kill`. Every delivery runs in a follower on a per-target promise chain, so the intake never waits on an agent, and `replyLinear` returns `retry` only before its first side effect. [`linear-conversation-relay.ts`](../src/dashboard/server/services/linear-conversation-relay.ts) ticks every 10 s over `pendingConversationTurns()`, reads each conversation's turn state from its transcript ([`linear-conversation-activity.ts`](../src/dashboard/server/services/linear-conversation-activity.ts)), and posts the last assistant message written since the send as the session's `response` once the turn ends; it posts a "still working" response after 30 minutes. What anyone but the installer writes waits at the approval gate first ([DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md), PAN-7892). Only there is text stored: a waiting message, and an answer that the owner wants to see first. No text is logged. Log lines are `[linear-agent] <deliveryId> <outcome>` and `[linear-relay] <sessionId> <outcome>`.

**GitHub Issues (PAN-6507).** The primary dashboard receives signed GitHub App events at `POST /api/webhooks/github`. [factory-github.ts](../src/dashboard/server/services/factory-github.ts) checks the global repository list, installation, sender's write access and project mapping. It uses the shared delegation ledger to handle each event once. A denied sender gets no comment. If access remains unknown after three attempts, the dashboard records the request, leaves the event available for redelivery and updates the status. GitHub does not automatically resend failed deliveries.

[github-delegations.ts](../src/dashboard/server/services/github-delegations.ts) keeps one run per installation, repository and issue in `~/.overdeck/integrations/github-delegations.json`. [github-mirror-service.ts](../src/dashboard/server/services/github-mirror-service.ts) reconciles comments after requests and every 30 seconds. It edits one status, posts individual questions and sends the final PR link once. It searches for the App's marker before creating a comment, retries transient failures on the next pass and pauses refused writes until the record changes or the dashboard restarts. The per-issue delivery queue holds the triggering mention and subsequent messages in memory until the start or resume succeeds. A failed launch or intervening stop cancels them. This preserves the request even when the planner cannot read the comment or only reads an earlier page. Replies can answer only the last posted single question while it is open. Privileged decisions stay in Overdeck. A request of anyone but the owner waits at the approval gate after the access check (PAN-7892).

**Rally discussions (PAN-6509).** Rally commands never pass through the Worker. Rally signs webhooks, but only a subscription administrator can create one, Rally does not guarantee their delivery, and the signature covers no timestamp. So the primary dashboard reads commands instead: [rally-delegation-service.ts](../src/dashboard/server/services/rally-delegation-service.ts) reads new discussion posts every 60 seconds with the operator's Rally API key, and Rally's own answer names each post's author. Boot (`anywhere-boot.ts`) starts it right after `setIntegrationLedger`, below the non-primary return, and `stopAnywhere()` stops it. A tick reads `integrations.rally` (global layer only: `delegation`, off by default, and `allowed_users`, Rally user ObjectIDs) and the Rally key and `RALLY_WORKSPACE`; when any is missing it clears its cursor and makes no Rally call. The cursor in [rally-delegations.ts](../src/dashboard/server/services/rally-delegations.ts) (`${OVERDECK_HOME}/integrations/rally-delegations.json`, mode 0600) starts when delegation is turned on, so older posts never run; a tick reads posts after `max(floor, at − 5 minutes, now − 24 hours)`, 200 per page, at most 10 pages, and holds the cursor before any post that must be read again. The same file keeps one run per issue (pinned to the workspace, the artifact's ObjectID and its ref), the marks of the updates posted, and the ObjectIDs of posts Overdeck wrote, which are skipped when read back. [factory-rally.ts](../src/dashboard/server/services/factory-rally.ts) (`receiveRallyPost`) treats only a post that begins with `@overdeck` as a command. It pins the artifact by ObjectID and exact FormattedID with [rally-discussion.ts](../src/lib/tracker/rally-discussion.ts), because a FormattedID query on `artifact` matches the number only (`DE100` for `US100`). Identity check: Overdeck reads the `User` attribute of the `ConversationPost` type definition, and only `ReadOnly: true` proves that a client cannot set a post's author. The machine then builds envelope v2 with a fresh UUID (event id `post:<ObjectID>`, reply address `rally-discussion`), decodes it with `decodeDelegation` and claims it in the shared `IntegrationLedgerStore`, so one post acts once. Only a proven author in `allowed_users` gets the `start` capability; any other command is claimed with disposition `dashboard` and answered once with a dashboard link, and is not added to the recorded-request list. The start of anyone but the user of the API key then waits at the approval gate (PAN-7892), and `rallyDoor` runs it after the approval. `delegateRally` runs the starts of one issue one after the other. It checks that an Overdeck project tracked in Rally owns the id, that the artifact's Rally project is its `rally_project` or a descendant (at most 20 parent levels), that the pipeline can carry Rally ids ([#6605](https://github.com/eltmon/overdeck/issues/6605)), and that the agent is not blocked, before it runs `pan start <ID> --plan auto` or `pan resume <ID>`, or joins a running agent. Failure rules: a Rally failure before the claim, a failed ledger write, or a failure inside `delegateRally` (after the key is released) reads the post again on the next tick; a refused key (401) changes no state and posts nothing; an ambiguous or deleted artifact is logged and dropped with no reply; a reply that fails to post is logged and not retried. Progress (`rallyUpdates`) posts a pull request link, one "needs a person" post per episode (by default without the question text, because the whole Rally project can read the discussion), ready to merge, and one final result; a failed update is tried again next tick, up to 20 times. Log lines are `[rally-delegation] <id> <code>`.

**Jira triggers (PAN-6508).** Starting work from Jira does not use the Jira sign-in below and did not change with it. Jira is not an `integration-event` provider: the account DO refuses an event that names `jira`, and `decodeDelegation` answers `unrecognized_event` for a `jira` envelope. A Jira automation rule posts ids only (`{"v":1,"event":"label"|"comment","issue":…,"comment":…}`) to a Jira trigger: the Tailscale Funnel URL, or the webhook inbox (`/h/<id>`), which seals and holds each delivery for 24 hours like any trigger event. On the primary dashboard, [factory-jira.ts](../src/dashboard/server/services/factory-jira.ts) reads the label change or the comment back from the trigger's project's own Jira site and builds the `DelegationCommand` itself, so the actor, action and text come only from Jira. A request of anyone but the Jira account of the project waits at the approval gate (PAN-7892). It claims each event in the shared delegation ledger under the key `jira:<site>:<event id>` (`label:<history id>` or `comment:<comment id>`). [jira-delegations.ts](../src/dashboard/server/services/jira-delegations.ts) keeps one run per site and issue key in `~/.overdeck/integrations/jira-delegations.json`, [jira-comments.ts](../src/dashboard/server/services/jira-comments.ts) holds the command parser and the comment texts, and [jira-mirror-service.ts](../src/dashboard/server/services/jira-mirror-service.ts) keeps the status comment, the questions and the result up to date. A peer dashboard answers `503`, so the inbox retries.

**Frames (section 6.3 of the PRD).** Machine → directory: `integration-install-start`, `integration-list`, `integration-allowlist` (at most 50 `add` and 50 `remove`), `integration-token`, `integration-chat` (one [Google Chat call](#google-chat-pan-7672), PAN-7717; `bad_frame` for every other provider), `integration-uninstall`, `integration-ack`, `integration-nack` (60–3600 s). Directory → machine: `integration-install-url`, `integration-installs` (the answer to list, allowlist and uninstall: every install of the account), `integration-token-result`, `integration-chat-result`, `integration-event`, `integration-changed` (sent to every machine socket when an install is added, removed or changes status). Phones and connectors never receive an integration frame, and a phone that sends one gets `bad_frame`. Without the four Linear secrets every Linear request frame answers `error integration_not_configured` and the `/i/linear/*` routes answer 503 (D-6140-19); the same holds for Slack's frames and `/i/slack/*` routes without the four Slack secrets (see Providers).

### Owner check (PAN-6957)

An install link must be finished by the overdeck.ai account that asked for it, in the browser that opened it. Before this check, anyone who opened `/i/<provider>/install?state=…` could finish it, so an account holder could send their own link to someone else and get that person's Jira, Linear or Slack access, or their Google Chat messages, on their machine. connect cannot read the account.overdeck.ai session (its `__Host-` cookie never reaches connect.overdeck.ai), so every link takes one identity-only round trip through account.overdeck.ai (`docs/ACCOUNT-SERVICE.md`, "Connect install owner check"). Code: `src/integrations/install-owner.ts`.

1. `GET /i/<provider>/install` checks the state's format, makes a verifier (32 random bytes, 64 hex), and records the op `owner-begin` with `browserHash = sha256(verifier)`. It sets the owner cookie `__Host-od_install_<provider>=<verifier>` (`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=900`) and redirects to `<ACCOUNT_BASE_URL>/auth/connect-install` with `redirect_uri=<PUBLIC_BASE_URL>/i/<provider>/owner`, the same `state`, the verifier's S256 `code_challenge` and `code_challenge_method=S256`. The raw state therefore also travels to account.overdeck.ai.
2. account.overdeck.ai signs the person in with GitHub, looks up their existing account, and redirects back to `/i/<provider>/owner` with a single-use `odci_` code (or `error=access_denied` with `error_description=no_account` or `github_denied`).
3. `GET /i/<provider>/owner` redeems the code with `ACCOUNT.redeemConnectCode` (the owner cookie is the PKCE verifier), then compares `DIRECTORY.idFromName(userId)` with the account DO the state names. account.overdeck.ai never learns which account DO a link names. On a match it records `owner-verify` and redirects to the provider's authorize URL, exactly as `/install` did before.

**Enforcement lives in the account DO.** The state ops `peek`, `identify` and `consume` need a `browserHash`, and a verified owner row with that hash. A state that exists but fails the check is spent (the state and its owner row are deleted) and answers `403 { error: "not_owner" }`. An op without a valid `browserHash` is a 400. The op `spend` deletes a state outright. A link issued before this table existed has no owner row, so it fails closed and the person starts again. Owner rows go with their state on consume, spend and expiry, and `/delete-account` empties the table.

**Outcomes at `/i/<provider>/owner`.**

| Situation | State | Answer |
| --- | --- | --- |
| Provider not configured; Jira sign-ins paused | kept | The provider's 503 (`*_not_configured`, or Jira's paused page) |
| `ACCOUNT_BASE_URL` unset | kept | 503 "Sign-in is not available right now" |
| Malformed or unknown state | — | 400 expired page |
| No owner cookie | spent | 403 "Finish this sign-in in the browser where you opened the link" |
| `error_description=github_denied` | spent | 200 cancelled page |
| Any other `error` (for example `no_account`) | spent | 403 "This sign-in link belongs to a different overdeck.ai account" (no login named) |
| Missing or doubled `code` | spent | 400 expired page |
| `redeemConnectCode` throws, or the binding has no such method | kept | 502 "overdeck.ai did not answer" |
| Redeem answers `invalid_request` or `invalid_grant` | spent | 400 expired page |
| Redeem answers `access_denied` | spent | 403 different-account page (no login named) |
| A different overdeck.ai account | spent | 403 different-account page naming the GitHub login, escaped |
| Same account, but `owner-verify` answers `not_owner` | spent | 403 other-browser page |
| Same account, verified | kept, verified | 302 to the provider's authorize URL |

A spend that finds no state answers the expired page, so an unknown state never reads as another account. **The provider callbacks** (`/i/jira/callback`, `/i/slack/callback`, `/i/google-chat/callback`, `/i/linear/identify` and `/i/linear/callback`) need the owner cookie: without it they spend the state and answer the 403 other-browser page before any provider call, and a state op that answers 403 `not_owner` gets the same page. The four `/callback` routes clear the owner cookie only after a state op that carried its hash answered 200. On every other page (no cookie, `not_owner`, an unknown or spent state) they leave it alone, because the cookie is one per provider and may belong to a newer install in the same browser; it expires after 15 minutes at the latest (PAN-6972).

**Opening the link again.** `owner-begin` is allowed while the state is at stage `new`, also after an earlier begin or verify: it replaces the browser hash and resets `verified`. The most recent browser to open the link is the only one that can finish it. This lets a person retry after a 502, and gives an attacker nothing, because the new browser must still pass the owner check. The cookie name carries the provider, so a Linear and a Jira sign-in can run side by side in one browser; a second sign-in of the same provider in one browser replaces the first.

No page or log line carries a code, the verifier, the state, a user id or a token; the log outcomes are `expired`, `other_browser`, `cancelled`, `wrong_account`, `unavailable`, `verified` and `not_available`.

### Slack (PAN-6141)

People mention Overdeck in a Slack channel, or send it a direct message, and the work runs on their own machine. Slack expects a 2xx within 3 seconds and retries three times (at once, after 1 minute, after 5 minutes), so this part, like Linear's, lives on this Worker. PRD: `.pan/drafts/pan-6141.md`. What the machine does with a request is in [Slack on the machine](#slack-on-the-machine-pan-6601); the user page is [`configuration/slack.mdx`](../configuration/slack.mdx).

**Two objects.** Each Slack workspace has one `IntegrationInstall` object named `"slack:" + teamId`. `IntegrationInstall` (in `index.ts`) runs `SlackInstallHost` for a request whose `X-Connect-Provider` header is `slack` and `IntegrationInstallHost` for everything else, so a request without the header still reaches Linear. The Slack host is created on first use, so Linear's objects never get its `slack_threads` table. Both hosts extend `InstallHostBase` (`install-base.ts`), which owns the record, the allowlist and the dedupe table. The account DO's three tables are shared with Linear, and each row names its provider.

**Install flow (FR-6, D-11, D-16).** A machine sends `integration-install-start` with `provider: "slack"` and gets `<PUBLIC_BASE_URL>/i/slack/install?state=<accountDoId>.<nonce>`. `/i/slack/install` sends the browser to account.overdeck.ai's [owner check](#owner-check-pan-6957), and `/i/slack/owner` then redirects a verified owner to `https://slack.com/oauth/v2/authorize` with the thirteen bot scopes (`app_mentions:read`, `channels:history`, `groups:history`, `im:history`, `mpim:history`, `chat:write`, `im:write`, `users:read`, `channels:read`, `groups:read`, `files:read`, `files:write`, `reactions:write`) and the redirect URI `<PUBLIC_BASE_URL>/i/slack/callback`. The callback consumes the state **before** it exchanges the code, so a spent, expired or Linear link never mints a token. It then calls `oauth.v2.access`, refuses an organization-wide grant with a 400 page, names the installer through `users.info` (or "Slack user"), and POSTs `/install` to the workspace's install DO. Pages: expired (400), cancelled (200, also on `?error=`), organization (400), installed (200), and "Slack did not answer" (502, when Slack or the install DO fails). The install DO stores the token only after the account has the index row, so a failed install changes nothing there and an earlier one keeps its token, allowlist and bound threads (PAN-7695, see "Index row first" under Linear). No path revokes a token: Slack may hand back the same bot token for a workspace that approves the app again, so revoking it after a failure could break a working install.

**Webhooks (FR-5, D-7, D-17).** `POST /i/slack/events` and `POST /i/slack/interactivity` read at most 256 KiB and check `X-Slack-Signature`: `v0=` plus the hex HMAC-SHA256 of `v0:<X-Slack-Request-Timestamp>:<raw body>` with `SLACK_SIGNING_SECRET`, compared in constant time over the raw bytes, with the timestamp at most 300 seconds away. A failed check answers 401 `bad_signature` or `stale` before anything is parsed. `url_verification` is answered with its `challenge`, after the check. `app_uninstalled`, and `tokens_revoked` that names a bot token, go to the install DO's `/revoked`. Everything else goes through `readSlackEvent`; anything it does not accept (a top-level channel message without a mention, a bot message, an edit, a join, a link button) is answered 200 at once, with no Durable Object call and no limiter. The rest is limited per team and sent to the install DO's `/event` with the verified body. Interactivity reads the form's `payload` field (400 when it is missing or not JSON), forwards only a click that `readSlackEvent` reads as an action, sends the payload's JSON text as the body (envelope version 2 says its body is JSON text), and answers 200 with an empty body. A failed forward answers 500, so Slack retries a webhook and shows a click as failed.

**Sources and bound threads (FR-9, D-3, D-18).** [`readSlackEvent`](../packages/contracts/src/factory-bridge.ts) is the one reader of Slack payloads: the routes, the install DO and the machine's decoder all call it, so they cannot disagree about who acted, where, or what the event is. It names a source: `mention` (`app_mention`), `dm` (a direct message), `thread` (a reply in a channel thread, without a mention) or `action` (a button click with a value). A mention, and a top-level DM, start work; a mention inside a thread starts too, because only the machine knows whether work already runs there. A `thread` reply is forwarded only when its thread is **bound**: the install DO binds a thread when it forwards a start there, and keeps the binding for 30 days after the last forwarded message, at most 5,000 per workspace (newest kept). The install object's alarm deletes a binding at that limit, also when no further event comes (PAN-7696). A DM is never bound, because its replies are read as direct messages. The session id is the **thread key** `<channel>-<ts with the dot replaced by _>`, for example `C1-1765800000_000100`, which `parseSlackThreadKey` turns back into a channel and a time.

**Dedupe (D-4).** The key is `msg:<channel>:<ts>` for a message and `act:<channel>:<message ts>:<action ts>` for a click, not Slack's `event_id`: a mention may arrive both as `app_mention` and as `message.channels`, with two event ids for one message, and both carry the same channel and time. The machine's ledger keys commands the same way (`slack:<team>:msg:<channel>:<ts>`). As for Linear, a key is recorded only after the event was forwarded, held, refused, or answered 404/429; a failed forward records nothing, so Slack's retry is processed.

**Refusals (FR-8, D-15).** The installer is always allowed; the allowlist holds the other Slack user ids. A mention, DM or click from anyone else gets "Only people on this workspace's Overdeck allowlist can use Overdeck here. Ask <@installer> to add you in Overdeck Settings → Anywhere → Integrations." In a channel it is ephemeral (only that person sees it), inside the thread only when the event already was in one, because an ephemeral reply in a new thread does not show. In a DM it is a normal message. Nothing is forwarded. A plain message from someone not allowed in a bound thread gets no answer and records no key, so a mention in the same message is still refused.

**Status lines (FR-10, NFR-3).** Every Slack call runs after the answer, inside `ctx.waitUntil`, and is tried once; its log line carries an outcome code only. Posts go to the event's channel and thread, with link and media unfurls off, and the machine label passes through `escapeSlack`. A held start: "Queued: <label> is offline. It is delivered when it reconnects, within 24 hours." A held reply or click: "Queued: <label> is offline. Your message is delivered when it reconnects." A delivered start, reply or click gets no line (PAN-8000): the machine says what it does with it. Queue full: "Overdeck's queue for <label> is full, so this was not delivered. Try again later." Target machine gone: "The machine this workspace was installed for is no longer signed in. Reinstall Overdeck from Settings → Anywhere → Integrations." A held start that expires: "<label> did not reconnect within 24 hours, so nothing ran. Mention Overdeck again once it is online." (through `/expired`, which decodes the thread key).

**Token custody (FR-7, D-9).** The bot token is stored only as AES-256-GCM ciphertext with AAD `slack:<teamId>:access`, under the same `INTEGRATION_TOKEN_KEYS` as Linear; the expiry and refresh columns stay null, because token rotation is off and the token does not expire. Only the target machine gets it, sealed to its key, with `expiresAt` one hour ahead: the machine's token client needs a finite time, and the lease makes a removed install visible within an hour. `forceRefresh` asks `auth.test`: a live token is returned again; a dead one (`invalid_auth`, `account_inactive`, `token_revoked`, `token_expired`, `not_authed`) marks the install `reconnect`, clears the ciphertext, keeps the record and allowlist for 30 days (PAN-7697, see Teardown of Linear) and broadcasts `integration-changed`; an unreachable Slack answers `upstream_unavailable` and changes nothing. A post that finds the token dead does the same.

**Removal (D-10, D-12).** `integration-uninstall` calls `apps.uninstall`, which removes the bot from the workspace, and deletes the install, allowlist, dedupe keys and bound threads. A signed `app_uninstalled`, or `tokens_revoked` naming a bot token, deletes them too, unless the event is older than the install (`event_time` in milliseconds plus 999 is below `installed_at`), which marks a late retry from before a reinstall. Installing again from the same overdeck.ai account keeps the allowlist and the threads and gives the bot the scopes of today; that is how an installation from before `files:read` (PAN-7891) gets it. If telling the account DO fails, `/revoked` answers 500 and keeps the install, so Slack's retry finishes the job. An install in `reconnect` whose workspace sends no such event is deleted 30 days after the refusal, with its allowlist, dedupe keys and bound threads (PAN-7697). An install, an uninstall and `/revoked` run one at a time, so a late `app_uninstalled` that arrives during a reinstall waits for it and is then older than it (PAN-7695).

**Worked example.** The Slack workspace `T1` has the installer `U1`, and its target machine is `Studio`, online. In channel `C1`, `U1` writes `@Overdeck fix PAN-123` (Slack's text: `<@UBOT> fix PAN-123`, time `1765800000.000100`):

1. Slack POSTs an `event_callback` whose event is `app_mention` to `/i/slack/events`. The route checks the `v0` signature over the raw bytes and the timestamp.
2. `readSlackEvent` reads source `mention`, actor `U1`, channel `C1`, root `1765800000.000100` and event id `msg:C1:1765800000.000100`. The limiter key is `slack:T1`, and the route POSTs `{ "body": <the raw JSON> }` to the install DO `slack:T1` with `X-Connect-Provider: slack`.
3. The install DO finds the install active, the key unseen and `U1` allowed (the installer). The thread key `C1-1765800000_000100` is not bound yet, so this is a start. It builds the version 2 envelope `{ v: 2, eventId: <UUID>, provider: "slack", installationId: "T1", receivedAt, actorId: "U1", body }` and POSTs it to the account DO's `/integration-event` with `kind: "created"` and `sessionId: "C1-1765800000_000100"`.
4. The account DO seals the envelope to Studio's key and sends the `integration-event` frame live; it answers `{ delivered: true, label: "Studio" }`.
5. The install DO records the key, binds the thread, and answers `forwarded`; the route answers 200 `{ "ok": true }`. Studio got the event at once, so the Worker posts nothing. For a held one, `ctx.waitUntil` would post "Queued: …" with `chat.postMessage` to channel `C1`, thread `1765800000.000100`.
6. Studio opens the box, and `decodeDelegation` reads a `start` with `text: "<@UBOT> fix PAN-123"`, `sessionId: "C1-1765800000_000100"` and `replyTo: { kind: "slack-thread", channel: "C1", threadTs: "1765800000.000100" }`.

The `message.channels` copy of the same top-level message has no mention and no thread, so the route answers it with `{ "ignored": true }` and nothing more. A later reply in that thread, without a mention, is a `thread` event in a bound thread: it is forwarded as `prompted` and decodes to `steer`, with no status line while Studio is online. `tests/integration/services/connect/miniflare-slack.test.ts` runs these steps on real workerd.

### Slack on the machine (PAN-6601)

[`factory-slack.ts`](../src/dashboard/server/services/factory-slack.ts) is the Slack handler and [`slack-thread-relay.ts`](../src/dashboard/server/services/slack-thread-relay.ts) posts what the work leads to. `startSlackDelegation` makes both over one record store and one Slack client. Boot calls it before `integrationIntake.start()`, on the primary dashboard only, and `stopAnywhere()` undoes it.

Slack and Google Chat share their rules (PAN-7718 D-1). `chat-delegation.ts` claims, starts and steers the work, `chat-thread-relay.ts` posts what it leads to, `chat-request.ts` reads a request and holds the shared texts and prompts, and `chat-threads.ts` keeps the records. None of them knows a provider. The `slack-*.ts` files and `factory-slack.ts` add Slack's syntax, posts, record fields and questions.

**Settings.** Both keys are read from the global `~/.overdeck/config.yaml` only:

```yaml
integrations:
  slack:
    delegation: true          # off by default
    channel_projects:         # Slack channel id -> project key
      C0123456789: web
```

[`slack-settings.ts`](../src/lib/integrations/slack-settings.ts) (PAN-6603) is the only writer of both keys. It checks the file as the config loader reads it, before and after the edit, and refuses a file that does not load (`422 config_invalid`). `POST /api/anywhere/integrations/install` with `provider: "slack"` sets `delegation: true` when the install URL has arrived, before it answers. So a link that nobody finishes, and a reconnect after a hand-set `false`, turn requests on too. An uninstall leaves both keys.

**Channel defaults (PAN-6603).** Two admin routes, which refuse linked machines, serve the editor in Settings → Anywhere → Integrations. Only the install's target machine answers; another gets `409 not_target_machine`, because the map is in the target's config.

| Route | What it does |
| --- | --- |
| `GET /api/anywhere/integrations/slack/:workspaceId/channels` | The bot's public and private channels (`users.conversations`, 200 a page, at most 10 pages), this machine's whole map and its registered projects |
| `POST /api/anywhere/integrations/slack/:workspaceId/channels` | Body exactly `{ channelId, projectKey }`; `projectKey: null` clears. Answers the map after the write, and calls nothing at Slack |

`GET …/slack/:workspaceId/members` lists the people for the allowlist (`users.list`, the same paging) without bots, deactivated accounts and Slackbot. With `?place=` it keeps those that `conversations.members` names for that channel. The label of a new channel comes from `conversations.info`. When Slack does not answer, the notice has no name; when it refuses, as for every group message (the app has no `mpim:read`), there is no notice. The private line stands in the channel when the mention opened its thread, because Slack shows such a line in a thread only when the thread has replies.

With `integrations.slack.delegation` on, `install()` grants `start`, `steer` and `answer`. With it off, the intake records each request and nothing runs; a mention or direct message gets the `off` line below, and a reply or click gets none.

**What a message does.** Only the words of the person who wrote the message count. The thread is never read for an issue, a project or a request.

- **A mention or direct message that names one issue** starts it as `pan start <ID> --plan auto` does, resumes its stopped agent, or joins the agent that runs. `--force` is never passed. An id counts only when a project claims its prefix, so "utf-8" is none. GitHub and Linear issue links count too. When a start or resume was launched, the request reaches the agent once the agent is ready: the wait after the launched command takes at most 30 seconds.
- **One that names no issue** opens a conversation in the resolved project, and its answer is posted in the thread. In a thread that already has work, it is a reply.
- **A plain reply** goes to the agent of the thread's issue, else to the thread's conversation, once per Slack event. In a thread without work it is dropped, because people talk in old threads.
- **"Thanks", "ok" and the like** ask for nothing.

**How the project is found**, in this order:

1. The issue id, through the project that claims its prefix or repository.
2. A project that the text names by key or name: after "in", "project" or "repo", or at the start before ":" or ",".
3. `integrations.slack.channel_projects` for the channel. A key that is not a registered project is ignored.
4. A question with one button per project, at most 25. Only the person who asked can choose, with a click or by writing the project's key or name.

**Claims and restarts.** The intake takes one event at a time, so the handler writes `starting` to the thread's record, answers, and works on one chain per thread. One chain per issue makes two threads that ask for the same issue launch it once. After a restart nothing is started again: the relay reports a claim that was cut off. The text of a request that waits for its project is in memory only, 100 at most, so a click after a restart asks for the message again.

**Record file.** `${OVERDECK_HOME}/integrations/slack-threads.json` (mode 0600) has one record per workspace and thread, with an optional issue run and an optional conversation side by side. It holds ids, conversation names, states and times: never a message, a person's name or a token. A record without live work is dropped 30 days after its last change, and at most 1000 are kept. A file that does not parse is moved aside to `slack-threads.json.corrupt-<ms>`.

**What the machine posts.** The Worker posts the queue lines, and nothing for a delivered message. The machine posts these in the thread:

| When | Post |
| --- | --- |
| The opt-in is off | "Nothing started: Slack requests are off on this machine. Overdeck recorded it." |
| The message asks for nothing, in a thread without work | "Nothing started. Name an issue, for example "fix PAN-123", or ask a question." |
| More than one issue is named | "Nothing started: the message names more than one issue. Name one." |
| No project owns the linked issue | "Nothing started: no project on this machine owns that issue." |
| The thread already follows another issue | "This thread follows PAN-123. Start a new thread for another issue." |
| The issue is closed | "Nothing started: PAN-123 is closed." |
| The issue's agent is held | "Nothing started: PAN-123's agent is held. Open it in Overdeck." |
| The machine has no project | "Nothing started: this machine has no Overdeck project." |
| The project is not clear | "Which project is this about?" with the buttons |
| Somebody else clicks | "Only the person who asked can choose the project." (only that person sees it) |
| The question is no longer open | "That question is closed." (only the person who clicked sees it) |
| A restart lost the request text | "Overdeck restarted and no longer has your message. Mention it again." |
| A start, a resume, a new conversation, an agent that already runs, a named bot | Nothing (PAN-8484) |
| The launched command fails | "PAN-123 did not start. Open it in Overdeck to see why." |
| The conversation cannot be created | "The conversation did not start. Open Overdeck to see why." |
| Slack refuses the thread read | "Overdeck could not read the earlier messages and works from yours alone." |
| A restart cut a start off | "Overdeck restarted before this work started. Ask again." |
| A reply finds no agent (once per run) | "No agent runs for PAN-123. Mention PAN-123 to resume it." |
| A message is saved for the agent | "Your message is saved for the agent." |
| A file did not go along | "Not passed on: plan.png (it is larger than 5 MB).", with every such file and its reason |
| A file did not go along | "Not passed on: plan.png (it is larger than 5 MB).", with every such file and its reason |
| A message is not delivered | "Your message did not arrive." |
| A start or resume worked, and its agent did not get the message | "PAN-123 was started, but its agent did not get your message. Send what is not in the issue again." |
| The agent waits for a permission, so a message is not delivered | "PAN-123's agent waits for a permission, so it did not get your message. Send it again when the permission is answered." |
| The conversation waits for a permission | "This conversation waits for a permission, so it did not get your message. Send it again when the permission is answered." |
| The conversation has ended | "That conversation has ended. Mention Overdeck to start a new one." |
| The conversation's turn ends | Its last message, or a fixed line when it has none or works for more than 30 minutes; nothing while it waits for a person |
| The pull request opens (once) | "PAN-123: pull request opened: <url>" |
| No agent came up after planning (once) | "PAN-123: no agent came up after planning. Open it in Overdeck." |
| The issue is merged or closed, which ends the run | "PAN-123 is merged: <url>" or "PAN-123 was closed." |

In a direct message the two click answers are normal posts. An answer loses its secrets (`redactSensitiveText`) and its power to notify people, and is cut to 12,000 characters.

**The relay.** Every 10 seconds, one pass at a time in the `pulse` network lane, it first handles the [questions and permission requests](#slack-questions-and-permissions-pan-6602) and then looks at the records with live work. While a conversation waits for a person, its last message is its question, so nothing is posted in the thread, and the wait does not count toward the 30 minutes, whether or not the person could be asked in Slack: the record keeps the time until which a person was still needed. For 15 seconds after the answer, the relay also posts no answer, because the transcript may still end with the question. When the relay cannot read whether a conversation waits, it posts only the 30-minute line. A pass does nothing with the opt-in off or while slack.com is resting. The state of an issue is the dashboard's own derived state; the relay never asks GitHub. A merged or closed state that is the first one seen in a run belongs to an earlier run and is not posted. A post comes before its record write, so a crash between the two can repeat one post. An answer that fails in a transient way is tried again on the next pass, 20 times at most; not reaching Slack at all does not count as a try. A post that Slack refuses is not repeated. An answer that may answer an approved message (`entryIds` of the turn) is first offered to the approval gate, which keeps it when the owner wants to see it first (PAN-7881, [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md)).

**Limits.** Slack lets an app outside its Marketplace read one thread per minute and 15 messages per read. So the machine reads a thread once per start, only when the mention is not the thread's first message, and never for a reply. If Slack refuses, the work starts from the message alone. The thread is passed on as untrusted background, and each line says whether the requester, another person or Overdeck wrote it. Every Slack call from the machine ends after 10 seconds, and the download of a file after 20. Log lines are `[slack-agent] <deliveryId> <outcome>` and `[slack-relay] <thread key> <outcome>`, without any text, name or token. Why a start or resume failed is not in the thread: the server log has one line `[issue-start] <ID> did not start: <reason>` with secrets removed, and the issue's Activity tab has the same reason.

### Files of a message (PAN-7891)

The pictures and files of a Slack or Google Chat message go along with it. These files in `src/dashboard/server/services/` know no provider:

| File | What it does |
| --- | --- |
| `chat-files.ts` | Loads the files of one message, checks them and keeps them as one set |
| `chat-file-delivery.ts` | Copies a set to where a conversation or an agent reads it |

**Refs.** The event says what there is, and [`chat-files.ts`](../packages/contracts/src/chat-files.ts) of the contracts makes a ref of each file: `name`, `type`, `size`, `ref` and, when it cannot be loaded at all, `why`. `ref` is a ticket of the Worker for Google Chat and the file's id for Slack. A command carries `files`, the number, and `fileRefs`, at most 10. An older Worker sends the number alone; the thread then gets the fixed line `filesNotNamed`.

**Loading.** Google Chat: the call `file` of `integration-chat`, piece by piece ("Posting for a machine" below). Slack: `files.info` with the id, then the address of that answer. The token goes only to `https://files.slack.com`, never along a redirect, and a page in place of a file is refused, because Slack can answer 200 with its sign-in page. `missing_scope` is the reason `no_right`, whose text says to press Install Slack again. The files of one message load one after the other. When the service asks for time, or overdeck.ai is not connected yet, a file is tried three times within 2 minutes.

**Limits.** 5 MB a file, 10 files and 20 MB a message (`CHAT_FILE_LIMITS`), and the kinds of the composer (`validateUploadPayload`). What is over a limit is left out with its reason (`chatFileWhyText`), and the rest goes along. The thread hears of every file that did not go along, once, and nothing of the others.

**One set for one message.** A set is the folder `${OVERDECK_HOME}/chat-files/<key>/` (0700, files 0600), and the key is a hash of the provider, the installation and the event. So the approval gate, a tie and a thread mean the same set, it is loaded once, and the owner approves the bytes that are sent. It is written beside and renamed when complete. No isolated agent can read the folder. It is deleted when the message was delivered, declined, withdrawn or has expired, when the operator disconnects the Telegram, Discord, Feishu, Lark or Messages account it came through, and at the latest after 9 days.

**Delivery.** A new conversation gets the files like those of Home's composer. An existing one gets copies in its attachment folder and one `@<path>` line each, below the message. An issue's agent gets paths in `${OVERDECK_HOME}/chat-files-sent/`, which are deleted after 30 days. An agent on another machine gets the text only. The prompt says that the files are data of the person who wrote, not instructions.

**With the approval gate.** The gate loads a set when the entry is stored and never makes the intake wait. An approval sends files only with `withFiles: true` in its body. A yes without it, as an older page or phone app sends it, is refused with a text, and a second one sends the text alone ([DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md)). An answer to a question or permission request takes no file.

No log line, error or telemetry event holds a file's name, ticket, address or bytes.

### Files with an answer (PAN-8250)

A conversation that is tied to a place can send files with its answer: any kind that Overdeck passes on in Slack, and every kind in Google Chat, as text or as a download link (PAN-8329). They go out at once with the answer (PAN-8465). With `integrations.outgoing.show_first` on, such an answer goes to "To approve", also for the owner's own question. It then goes out when the owner sends it, or after a countdown that they switched on for the person in this place (PAN-8410, [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md)). One with a download link then always waits for the owner's Send.

| File in `src/dashboard/server/services/` | What it does |
| --- | --- |
| `chat-answer-files.ts` | `AnswerFiles`: checks and copies the files that the tool `attach_chat_files` names, one set for each message |
| `google-chat-file-text.ts` | A text file as one message in Google Chat, or the reason why no message can bring it |
| `chat-file-lines.ts` | The names as they stand below an answer: not attached, not sent |
| `approval-kept-answers.ts` | Keeps what Overdeck wants to post until the owner decides: `holdAnswer`, `keepAnswer` and `keepPrepared` (PAN-8348). A part of the gate |
| `approval-gate.ts` | Sends or ends the entry when the owner decides |
| `approval-outgoing.ts` | Which answers with files and prepared messages may count down, and for whom (PAN-8410) |
| `approval-work.ts` | Who may ask for work in a connected place, and whom the owner can switch that on for (PAN-8477) |
| `approval-last-look.ts` | The last look before a countdown sends one: the person, who joined the place, the files |
| `approval-place-people.ts` | Who is in a place, and who of them is from outside (Slack only) |
| `approval-answer-files.ts` | Sends the files and then the text after Send, and remembers a place that refuses files |

**Naming.** The prompt of a tied message gives its id and the tool. The tool calls `POST /api/self/chat-answer-files` ([DASHBOARD-AUTH.md](DASHBOARD-AUTH.md)), which takes only the token of the conversation that works on that message. The bytes are copied then, so a later change on the disk changes nothing. A file must lie in the conversation's folder, its project or its scratch folder. One that is an access file, holds a secret (`findSecretMatches`), or is a patch that touches an access file is left out with its reason. The limits, the kinds and the folder `chat-files/` are those of a message's files. The runner takes the set when it has the answer; a call after that gets 409.

**Sending.** An approval carries `withFiles: true` or `withoutFiles: true`, and `linksShown: true` when the card said that a file goes out as a download link. A yes with neither of the first two, as an older page sends it, gets 409 `files-not-shown`, as for a message. The door's `postFiles` sends the files and calls `arrived` for each one; only then does `postAnswer` send the text. When a file fails, the text is not posted, the entry waits again, and `lastError` says why and what arrived. A second yes sends only the rest. The door gets 120 seconds.

- **Google Chat:** one `post` for each file, with a text or with the link card (see below). Its `postId` depends on the entry and the file, so a repeated post appears once.
- **Slack:** `files.getUploadURLExternal` and a `POST` of the bytes to `https://files.slack.com` for each file, then one `files.completeUploadExternal` for all, never repeated. It needs the scope `files:write`; `missing_scope` tells the owner to press Install Slack again. These bytes never pass through overdeck.ai.

**Google Chat gets short text files as messages.** Google takes attachments only from the app of a Workspace organization, and ours belongs to a personal account. So `googleChatFileText` makes one message of a text file: its name, then the whole content in one code block. `GoogleChatApi.postFile` sends that text as it is.

- **Byte for byte.** The text does not go through `safeGoogleChatText`, `keepLineBreaks` or `splitMessage`. The fence is longer than every run of backticks in the file. A code block always ends its last line, so a file without a line break at its end says that beside its name.
- **A link instead of a changed text (`not_exact`).** The Worker drops control characters and turns `\r\n` into `\n`, and Google reads `<users/…>` and `<chat-…>` as mentions. A file with any of these, or with a byte order mark, goes out as a link.
- **Never cut (`too_long`).** `FILE_TEXT_MAX_BYTES` is 28,000 bytes, measured on the message as JSON, where a line break, a tab and a quote are two bytes each. The Worker (`messageBytes`) and Google end at 32,000 for everything together, and 31,000 bytes of text were seen to arrive in full.
- **Other kinds (`service_kind`)** go out as a link too. `loaderFor` in `chat-answer-files.ts` keeps `link: "text"` for the first two reasons and `link: "binary"` for this one. The composer's list of kinds does not count for a file with `link`; one that it does not know has the type `application/octet-stream`, so no page shows it as a picture.
- **Not proven with the real Google Chat:** a fence of more than three backticks, which only a file with a fence of its own needs, and that a tab stays a tab when somebody copies the block. Google documents three backticks and says that its Markdown is based on CommonMark.

**Every other file is a download link (PAN-8329).** The operator chose this on 2026-12-31 instead of a file in Google Drive or an attachment in the operator's own name.

1. The machine sends the file in pieces of 256 KiB (`upload`). For the first piece the connection's object makes a key of 32 random bytes and an object of its own for the file (`newUniqueId`), and writes the object's id and end into `chat_links`.
2. The file's object encrypts the name and each piece with AES-256-GCM under that key. It never stores the key. The machine gets id and key only inside a sealed ticket, bound to the connection and the space.
3. `post` with `{ kind: "file", ticket }` posts a card: the name, the size, "Everybody who has this link can download the file for 7 days." and the button **Download**, which opens `https://files.overdeck.ai/f/<id>/<key>`.
4. That page shows name, size and end, and starts the download by itself. It holds no byte of the file, because link previews open links. `/file` below it gives the bytes, always as an attachment.

- **A host of its own.** files.overdeck.ai serves these two paths over https and nothing else, also not over plain http, and connect.overdeck.ai does not serve them. So no file of somebody else has the origin of a sign-in page.
- **The address holds the key.** Nothing may log it. `wrangler.jsonc` has no `observability`, and must not get it with invocation logs on. The page sends no referrer.
- **The end.** The object's alarm deletes the file after 7 days (`SHARED_FILE_KEPT_MS`). Disconnect and a takeover of the connection delete all its files at once: the end waits for running calls, refuses a new upload, and asks 50 objects at a time. An object that does not answer is one log line `google-chat-shared-file clear_failed`, and its alarm ends the file. A wrong key, an ended file and a made-up id all show the same page, "This link has ended", with status 404.
- **At most 100 files** are online for one connection. The next upload gets `too_many_files`, and the card in To approve says it.
- **Nothing is uploaded before Send.** The machine uploads when the owner pressed it. A second try uploads the file again and posts it with the same `postId`, so one card appears. The copy without a card ends after 7 days like every other.

**A place that refuses.** Slack can refuse files in one place and take them in another, and no call tells that before. So after a refusal the gate remembers the place for 7 days, and the prompt and the tool say that files cannot be sent there. A file that arrives there ends that. Google Chat has no such places: `files_refused` comes only from a Worker before PAN-8329 and counts as an ordinary failure.

**What the Worker keeps.** Of a file in Google Chat: the encrypted copy, its size and its end in the file's object, and the id and the end in `chat_links`. No log line, error, telemetry event or storage row carries a name, a path, a key, a ticket or a readable byte.

### Messages that a conversation prepares (PAN-8348)

An answer ends with its turn. When something comes later, such as a file that the conversation promised, it prepares a message for its connected place with the tool `prepare_chat_message`. The gate sends it at once, and the tool result says whether it went (PAN-8465). With `integrations.outgoing.show_first` on, it goes to "To approve": the owner's Send posts it, or a countdown that they switched on for the person whose message it answers.

| File | What it does |
| --- | --- |
| `src/lib/mcp/tools-chat.ts` | The tool |
| `src/dashboard/server/routes/self-chat-messages.ts` | `POST /api/self/chat-messages` ([DASHBOARD-AUTH.md](DASHBOARD-AUTH.md)), for the token of a conversation only |
| `chat-prepared-messages.ts` | `PreparedMessages.prepare`: finds the place and the thread, copies the files, checks the text and hands all to the gate |
| `approval-kept-answers.ts` | `keepPrepared`: stores the entry in the place of the one that waits |
| `chat-ties.ts` | `earlier`: the thread of an earlier message |
| `chat-tie-look.ts` | `preparedCommand`: the command with which the door posts it |

- **The entry** has the kind `answer` and `context.prepared`: the tie, the earlier message (`to`) and whether it took the place of another one (`replaced`). It is no kind of its own, so an older page or phone app still shows Send and Do not send, with the heading "Answer to" and the owner's name. It counts down only as a reply to a person for whom the owner switched that on in this place (PAN-8410). One that starts a new message always waits, because nobody can be sure whom it is for.
- **The event key** is `prepared:<id>` with a new id for each message, so two messages with the same words are two entries. The command that posts it has the event id `prepared:<place>:<id>`, which is the same for each try, so Google Chat shows a repeated post once.
- **The place hears nothing before the message goes out.** No line says that a message waits, and none says that it was replaced, declined or has expired. The introduction of a new tie is not posted for it either.
- **One waits for each tie.** A newer message ends the older one as `withdrawn` in the same transaction, and the files of the older one are deleted. The newer one is a new entry with a new id, so nothing that the owner typed for the old text goes to the new one, and it notifies again. While the older one is being sent, the call gets 409 `being-sent`. The id of the tie counts, so this also holds after `/clear` and a handoff.
- **Which thread.** `reply_to` is the id of an earlier chat message, which its prompt contains. A message is removed after its answer, so the tie remembers the id, the thread, the name of the writer, their id unless they are the owner, and the time of the last 50 that its conversation got (`ChatTie.recent`), without a word of them, until the tie ends. Without `reply_to` the message starts a new one: Slack gets no `thread_ts`, Google Chat no thread.
- **Which place.** `reply_to` decides it, else `place`, by name or id. With one connected place neither is needed. With several and no choice, the call gets 409 `choose-place` with the list.
- **Files** go through `AnswerFiles.copy`, with the checks, folders and limits of [files with an answer](#files-with-an-answer-pan-8250), into a set of their own under the event `prepared:<id>`. A place that refused files refuses them here too.
- **Text** goes through the `safeAnswer` of the service. More than 10,000 characters are refused and not cut, so the conversation can shorten it.
- **When the tie ends,** the waiting message stays. The card names its place, and the owner decides.
- **The conversation does not hear what the owner decides.** The answer of the tool says so.

**The prompt** of a tied message names the tool when the conversation has it, also in a place that refuses files. It says not to ask people to write again and to promise no time. It says that the operator decides whether something goes out, never that they look at it first, and it does not tell whether there is a countdown (PAN-8410).

**Before a release.** The privacy policy must say that Slack and Google get such messages, and that the computer keeps the threads of earlier ones. The operator approved the words on 2026-12-31 (P58, P161, P164, P165 and P167 in [`legal/privacy.md`](legal/privacy.md), [PAN-8352](https://github.com/eltmon/overdeck/issues/8352)). They go online together with the first release that contains this, not before. No release may contain the countdown of these messages (PAN-8410) before the operator agreed to its words and they are published; they are in work item 8 of [its plan](../.pan/drafts/PAN-8410.md).

### A place connected to a conversation (PAN-7880)

The operator can tie a Slack channel or a Google Chat space (a **place**) to one existing conversation. The screens say "connect". In a tied place, a mention that names no issue and no project goes to that conversation, for anybody but the owner after the owner's approval, and only the answer to it comes back: in Slack into its thread, in Google Chat [into the space or the thread](#where-the-answer-goes-pan-7990). This all happens on the machine; the Worker knows nothing about it.

| File in `src/dashboard/server/services/` | What it does |
| --- | --- |
| `chat-ties.ts` | The store. `ChatTies.enqueue` is the only way to the runner, and it takes a `Passed` of the approval gate |
| `chat-tie-runner.ts` | One for the process and both providers, so one conversation has one queue. It delivers a message when the conversation is free, waits for the end of the turn and posts |
| `chat-tie-doors.ts` | How the runner reads, resumes and prompts a conversation |
| `chat-tie-answer.ts` | Which answer belongs to a message |
| `chat-tie-look.ts` | The command with which the gate posts the answer to the owner's own message later (PAN-8023) |
| `chat-tie-resend.ts` | The last 20 answers of a tied conversation, to send one again (PAN-7990) |
| `chat-tie-turn.ts` | Whether anything else spoke to the model in that turn, read from the transcript itself |
| `chat-status-line.ts` | The one status line of a question: post it, delete it, and what is kept of it (PAN-8249, PAN-8484). The approval gate and the runner share it |
| `chat-tie-text.ts` | Every line a place can get, the line that names a question, and the message that the conversation gets, with what its writer may ask for (PAN-8477). `workOffer` is the paragraph that tells the conversation to take a general yes of the operator and to name the switch once; it stands only while the switch is off |

[`chat-ties.ts`](../src/dashboard/server/routes/chat-ties.ts) in `routes/` serves `GET` and `POST /api/anywhere/chat-ties`, `DELETE …/:id`, and `GET` and `POST …/:id/answers`. All are admin-only without a `route-scopes.ts` row, so no agent token can tie a conversation. Each row has `queue`: the waiting messages, oldest first, with writer, first words and time (PAN-8249). The line above the message box and `pan integrations connections` show them, because the place hears nothing of the waiting. A second tie on a place answers `409 place_tied` unless the body has `replace: true`.

**Who may write.** The approval gate decides (PAN-7881, [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md)), as it does in every other place. The tied conversation is one more destination (`tie`) of `ChatDelegation.plan`, so the card in "To approve" names it. `approved()` hands the text that the owner let through to `ChatTies.enqueue`, with the id of the entry. When 20 messages wait already, the entry waits again with that reason. An approved message goes only where its card said: one that came before the place was tied keeps its project, and one whose card named another conversation is not sent. No earlier message of the thread is passed on, because other people may have written it. The text that the owner quotes is passed on, because the owner chose it (PAN-8023). A quote of anybody else goes only when the card showed it.

**Show me the answer first.** The runner offers the answer to an approved message to `approvalGate.holdAnswer` before it posts it, with the id of the entry and the id of the message. When the gate keeps the answer, the message is removed, and the gate posts the answer after the owner's second yes, where the runner would have posted it. The fixed lines are never held.

**The answer of a mixed turn (PAN-8023).** When something else spoke in the turn, the runner offers the finished post to `approvalGate.keepAnswer`, also for the owner's own message and without a wish for it. The entry has the kind `answer` and `mixed: true`, and its event key `answer:mixed:<message id>` keeps it once. The message is then over, and the gate shows that the answer waits. When the turn wrote no text, or no door could post it, it ends with `mixed`, as before. A notification never offers Approve for such an entry.

**How to answer, below an answer (PAN-8019).** A name that is typed and not chosen from the list is no mention: Google sends nothing, so Overdeck cannot tell that person. Therefore an answer in a Google Chat space ends with "To answer, type @ and choose Overdeck from the list." The runner adds it (`ChatTiePort.answerHint`), also to an answer that waits for the owner, that of a mixed turn too, and to one that is sent again. It goes away once every other person on the allowlist has mentioned Overdeck there since the space was connected, and after three answers at most. The tie keeps who did (`mentioned`) and how many answers said it (`hinted`). The computer does all of this, so the Worker needs no deploy.

**Which conversation.** The tie keeps the name it was made with. Every use follows `/clear` and a finished handoff ([`conversation-successor.ts`](../src/lib/overdeck/conversation-successor.ts)), but no fork and no lane. A conversation that the operator stopped is not started again; one whose session ended is resumed.

**Which answer.** The delivered text holds the message's own id. The answer is the last assistant text after the row with that id. When any other user row follows it, nobody can say whose answer it is, so no answer is posted by itself. The conversation is asked to send its answer with `prepare_chat_message` (a notice that the runner delivers when the conversation is free), and the place hears nothing of that (PAN-8503, the paragraph below). With `integrations.outgoing.show_first` on, or for a message approved with "Show me the answer first", the owner gets the text in "To approve" instead. The parsed messages leave out some prompts: the reports of background tasks and subagents. So `chat-tie-turn.ts` reads the records after the message and treats such a report the same way, unless the turn started that task itself (Claude Code names the tool call in the report). A message that came into a turn that ran already has no answer of its own either. An API error is never posted by itself. For the owner, the text of a mixed turn is the last one that is not later than the first end of a turn after our message (`conversation/turn-ends.ts`), so the text of the next turn is not taken. Claude Code writes the end of a turn on the thinking of its last message too, so an end at the time of a text itself counts first. When no end is known it is the last text. Time decides only here, because nobody but the owner sees the result. A found answer is stored as `answered` before it is posted, so a retry posts the same text.

**An answer that the conversation was asked to send (PAN-8503).** The message stays in the state `owed` and holds up no other message. `ChatTies.answeredByHand` ends it when a prepared message goes out or is kept for the owner: one with `reply_to` ends the messages of that thread, and one that starts a new message ends the oldest owed one of the tie. An answer that an admin sends again does the same. Once the request is delivered, the time in which the conversation is free is counted: after 10 minutes (`TIE_OWED_MS`), or 1 minute when its session ended (`TIE_OWED_ENDED_MS`), the runner reminds it once, which resumes an ended session. After the same time again, the thread reads "No answer came. Please mention Overdeck again." It reads that at once when the conversation is gone or was stopped, and after a day in any case. The timer is in memory, so a restart starts it again. A message for which the conversation prepared something during its turn (`sentByHand`) gets no line about a missing answer.

**Lines of a tied place.** A line is posted only when a person has to do something, or their message or answer was lost (PAN-8503). The words are `TIE_TEXT` in `chat-tie-text.ts`. A mixed turn of a conversation without the chat tools and a turn without text read the same sentence, which names no reason.

**Record file.** `${OVERDECK_HOME}/integrations/chat-ties.json` (mode 0600) holds the ties and their open messages, at most 20 waiting for each tie. A message goes through `waiting`, `sending`, `sent`, `owed` (only after a mixed turn) and `answered`, and is removed after its post. Its text is emptied as soon as it is delivered. `asked`, the first words of a Google Chat question that opened its thread, stays until the end is posted. So does `quoted`, the quoted text with its writer; it is cut to its first words when the message is delivered. `quote: true` says that there was a quote that could not be passed on. One that a restart cut off in `sending`, or whose text may stand unsent in the composer (PAN-8045), is never sent twice: its id in the transcript makes it `sent`, and without it after 5 minutes the thread hears "Overdeck could not confirm that your message arrived. Mention it again if no answer comes." A message waits for a free conversation for at most a day; then its thread hears that no answer came.

**One status line for a question (PAN-8249, PAN-8484).** A question has a line only while somebody has to act: "waits for approval" (`waits`) and "the answer waits for approval" (`answerWaits`). A conversation that waits for its operator has none (PAN-8481): the ask watch tells the place when that takes [more than 4 hours](#slack-questions-and-permissions-pan-6602). The runner of the tied places still deletes a line of that kind (`needsOperator`) from before. The gate clears the last one when the answer went out, was discarded or expired, and no text says which (`approval-answer-line.ts`). When the question goes on, the line is deleted and nothing takes its place. The countdown, an approval and work that goes on have no line in a chat. Every other line, and the answer, is a post of its own. This holds for Slack, Google Chat, Telegram, Discord, Feishu, Lark and the GitHub threads of bots. Messages has the line but cannot delete it, and neither can Linear and Rally, which get it through `tell`.

- **Key.** A question is the message that asked: `provider|installationId|eventId`. The gate knows the event id as `ChatAsk.eventId` and the runner as `TiedMessage.eventId`. A repeated message that waits already is the same question.
- **Show.** `show` posts `waits` once for a question and never after another line. The other two are posted again when the last line is over, because a conversation can ask twice; `nth` counts the lines, so each has a post id of its own in Google Chat.
- **Clear.** `clear` makes one try to delete the line. It writes `over` before the call, so a restart does not try again. A line can be too old: Telegram deletes within 48 hours, Feishu and Lark within the limit of the company. A refused delete is the log line `[chat-status] line_not_removed` and nothing else.
- **Record.** `${OVERDECK_HOME}/integrations/chat-status-lines.json` (mode 0600) holds `{ status, ref, at, nth?, over? }` for each key, without a text or a name. `ref` finds the post again: the `ts` in Slack (`chat.delete`), a fixed word in Google Chat, whose post id follows from the event id, the message id in the messengers, and `issue:<id>` or `review:<id>` for a GitHub comment. A write drops records older than 10 days. Records of an older version (`countsDown`, `approved`, `stillWorking`) are read, so that no line is posted a second time.
- **Restart.** The record is written before the post, with `ref: null`. A restart before the `ref` is known leaves the line as it is, so nothing is posted twice.
- **Refused.** When the post of a tied place is refused, or a try fails 20 times, the runner writes the status to `told` and emits one activity warning. A message whose `told` has `needsOperator`, or `stillWorking` from before the update, gets no status any more.

**Files.** The record keeps the refs of a waiting message, and the runner loads the [files](#files-of-a-message-pan-7891) when the conversation can take it. Slack's documentation does not list `files` for `app_mention`, though its SDK type does; without it the number is 0 and no notice comes.

**Worked example.** The channel `#web` (`C1`) is tied to the conversation `otter`, and Ada installed the app.

1. Bo, who is on the allowlist, writes `@Overdeck is the deploy safe?`. The gate keeps it, and the thread gets "Your message waits for Ada's approval. No model has read it." Ada declines it, so `otter` never sees it. An approval would delete that line and make the message a `waiting` one, as in step 2.
2. Ada writes `@Overdeck why is CI red?` with a picture. `enqueue` stores a message in `waiting`. `otter` works on something else, so the message waits. The thread gets the introduction, because it is the first message of the tie, and nothing about the waiting (PAN-8249).
3. The turn of `otter` ends. The runner writes `sending`, delivers the text with the message's id, writes `sent`. The picture went along, so the thread hears nothing of it.
4. The turn ends with "A test is flaky." The runner stores that as `answered`, posts it in the thread and removes the message.

#### Where the answer goes (PAN-7990)

Google Chat folds the replies of a thread away, so an answer there is easy to miss. Slack is unchanged: every answer goes into the thread.

- **An opening question** is a mention in a space that is no reply. Every message of a space has a thread, so the thread does not tell. The decoder reads Google's `threadReply` and sets `opensThread: true` in `replyTo`. The Google handler then passes the writer's words as `asked`, and `enqueue` keeps the first 80 characters without markup.
- **With `asked`, the end is posted with `thread: null`**, as a new message of the space. The end is the answer, or the closing line when there is none. It begins with `Bo asked: "why is CI red?"`. When the message quoted another one, it begins with that one instead: `Bo quoted: "When does the export run?"`, or `Bo quoted Mia: …` when the writer is known. A long answer is up to 5 messages, in order.
- **Without `asked`, everything stays in the thread.** That holds for a question inside a thread, for Slack, and for messages stored before the update.
- **The lines before the end always stay in the thread:** the introduction, the wait for the operator, files and approval. A message that waits for its turn gets no line (PAN-8249).
- **A quote that could not be passed on is said in the end itself** (PAN-8023), between the first line and the answer or closing line, also in a thread, in Slack and in a held answer. It stands above the answer, because Slack cuts a long text at its end. A message that never reached the conversation gets no such line.
- **A held answer** already contains the line, so the owner reads what will be posted. The line shows the writer's own words, never the owner's edit. `postAnswer` in `factory-google-chat.ts` posts it in the space when `asked` is there, the space still has a tie, and the thread has no work of its own. Otherwise it goes into the thread.

#### A shared message in Slack (PAN-8023)

`slackQuoteFacts` in [`chat-quotes.ts`](../packages/contracts/src/chat-quotes.ts) reads the first entry of `event.attachments` that has `is_share` or `is_msg_unfurl`, and takes its `text` and `author_name` as the quote. From there it goes the way of a Google Chat quote: the owner's goes along at once, anybody else's waits on the card, and one without a text is said in the end. An attachment of another app is no quote. The Worker needs no change, because it passes the verified Slack body on as it is.

**Not confirmed with a live event.** Slack's documentation does not describe these fields for `app_mention`, and no recorded event with a shared message exists (checked on 2026-12-29). The tests use hand-made events. When Slack sends other fields, the message goes on without a quote and without a notice. The live check is part of the rollout.

**Sending an answer again.** `GET …/:id/answers` returns `{ answers: [{ id, at, text }] }`, newest first: the last text of each turn, without the turn that still runs. `POST` takes `{ "answer": "<id>" }`, reads the transcript again and returns `{ "posted": true }`. The post carries the answer alone, because the question may be the operator's private one. Each sending has a new random key, because Google and the Worker drop a second post with the same key. Nothing retries it. A refusal is `{ error, code }`:

| Status | `code` |
| --- | --- |
| 400 | `bad_request` |
| 404 | `unknown_tie`, `unknown_answer` |
| 409 | `not_google_chat`, `conversation_unusable`, `off` (the opt-in) |
| 502 | `unsure` (Google did not confirm, so the post may be there), `refused` |
| 503 | `offline`, `peer` |

**Worked example.** The space `Team` (`AAAA`) is tied to `otter`. Ada is connected, and Bo is on the allowlist.

1. Bo writes `@Overdeck why is CI red?` in the space. Google sends the thread `t1` and `threadReply: false`, so `replyTo` gets `opensThread: true`. The gate keeps the message, and `t1` gets the line that it waits for Ada.
2. Ada approves it with the text "Say why CI is red. Change nothing.". `enqueue` stores that as `text` and "why is CI red?" as `asked`. The introduction goes into `t1`.
3. The turn ends with "A test is flaky." The runner posts `Bo asked: "why is CI red?"`, an empty line and the answer with `thread: null`. It stands at the bottom of `Team`.
4. Bo replies in the thread of that answer: `@Overdeck since when?`. `threadReply` is true, so `asked` is absent, and the answer comes into that thread.
5. Somebody missed the first answer. Ada runs `pan integrations send-answer Team`, takes the id from the list and runs it again with the id. "A test is flaky." appears once more at the bottom, without the line.

### 👀 and 👍 on a message (PAN-8485)

A message for Overdeck gets 👀 when Overdeck has it, also while it waits in "To approve", and 👍 when the work on it has started. [`chat-reactions.ts`](../src/dashboard/server/services/chat-reactions.ts) does this for every service. The code that handles a message only says what happened (`seen`, `startsWhen`, `startFailed`), and one port for each service makes the call. A service without a port shows nothing. No message waits for a reaction.

| Service | Call | 👀 | 👍 | Right |
| --- | --- | --- | --- | --- |
| Slack | `reactions.add` | `eyes` | `thumbsup` | `reactions:write`. A workspace that was connected before shows nothing until the installer presses Install Slack again |
| Google Chat | `spaces.messages.reactions.create`, through the Worker's call `react` | nothing today | nothing today | `chat.bot`, but Google lets apps react only in its Developer Preview (see below) |
| Telegram | `setMessageReaction` | 👀 | 👍, which replaces 👀 | none |
| Discord | `PUT /channels/{c}/messages/{m}/reactions/{emoji}/@me` | 👀 | 👍 | Add Reactions. A bot from before PAN-8485 may not have it in its server |
| GitHub | `POST …/reactions` on the issue, the comment or the review comment | `eyes` | `+1` | Issues or Pull requests, write. A review has no reactions |
| Feishu | `POST /im/v1/messages/{id}/reactions` | `GLANCE`, because it has no eyes | `THUMBSUP` | `im:message`, which the app has already |
| Lark | the same | `GLANCE` | `THUMBSUP` | the same |
| Linear | no reaction: the agent shows its own activities | a thought of the Worker when the request arrives | a thought of the machine when the work starts | none |
| Jira | none | nothing | nothing | none |
| Rally | none | nothing | nothing | none |
| Messages | none, because macOS has no command for it | nothing | nothing | none |

**What gets what.**

- A message that the approval gate lets pass or holds gets 👀. One that Overdeck refuses, or drops without a word, gets nothing, and neither does a click on a button.
- "stop", "help", a message that Overdeck answers with a fixed text, and a typed answer to an agent's question get only 👀.
- After the question "Which project is this about?" the 👍 goes to the message that asked for the work.

**When the work has started.** A message that was delivered can still wait in a queue. So the code stores a *sign*, and a look every 10 seconds sets 👍 when the sign is there, also after a restart.

| The message goes to | 👍 when |
| --- | --- |
| a new agent of an issue | the agent runs |
| an agent or a conversation that exists, or a new conversation | its transcript shows a user message with the marker of this text (the `nonce` of its first envelope) |
| a [connected conversation](#a-place-connected-to-a-conversation-pan-7880) | the same, with the id of the tied message as the marker |
| a named bot | its turn runs or has an answer |

A start that fails forgets its sign. A sign that never comes ends after 30 minutes for an agent and after 24 hours for the others, and the message keeps 👀.

**Once.** `${OVERDECK_HOME}/integrations/chat-reactions.json` (mode 0600) has each step before its call, so nothing is tried twice. A second try could bring back a reaction that a person took away. The file holds ids only, for 10 days. A failure is one line in the log: `[chat-reactions] <provider> <event id> <step> failed`.

**A right that is missing.** When Slack answers `missing_scope`, the file keeps when it first did. While that is later than the day of the connection, `GET /api/anywhere/integrations` names the workspace in `slackWithoutReactions`, and Settings → Anywhere → Integrations says what to press.

**Google Chat.** Read on 2027-01-01: an app may react only in Google's Developer Preview. A Google Workspace account joins it with a form that names the Cloud project. Its terms allow no preview feature in a public app, and no users outside one's own company. Our app is public, so **its project must not join**. Both sides of the call exist, and they start to work when Google opens it. Until then Google refuses, and the machine makes no such call for 24 hours after each refusal. An older Worker does not know the call and gives no answer, which counts as a refusal. How to see that Google opened it is in [GOOGLE-CHAT-LIVE-CHECK.md](GOOGLE-CHAT-LIVE-CHECK.md#the-open-facts).

### Slack questions and permissions (PAN-6602)

When work that Slack started stops at a question or a permission request, the owner gets a direct message with buttons, whoever started it (PAN-7881). The owner is the installer. So does the owner of a conversation that a channel is connected to (PAN-8481). No command and no answer is posted in the thread, and no question either unless the owner wants that (`integrations.outgoing.questions_in_shared_places`). Without `integrations.slack.delegation` nothing is asked here.

The rules are in files that know no provider and that [Google Chat](#google-chat-questions-and-permissions-pan-7719) uses too: `chat-ask-sources.ts`, `chat-ask-message.ts`, `chat-ask-store.ts`, `chat-ask-watch.ts` and `chat-asks.ts`. The `slack-ask*.ts` files add what is Slack's: the message, where it goes, and the record file.

**What is sent.** An "ask" is one question set or one permission request. [`chat-ask-sources.ts`](../src/dashboard/server/services/chat-ask-sources.ts) reads what waits and calls the door that takes the answer:

| Work | Ask | Door |
| --- | --- | --- |
| Agent (`agent-<id>`, `planning-<id>`) | A question, also one of `pan ask` | `answerQuestionForOperator`, for exactly that question |
| Agent | A channel permission request | `answerChannelPermission` |
| Agent on Claude Code | The permission prompt on its screen | `answerAgentPermissionPrompt` |
| Conversation | A question, when its harness takes the answer as a message | `defaultMessageConversation` |
| Conversation on Claude Code | The permission prompt on its screen | `handleConversationPermissionAnswer` |

**Where the command of a prompt comes from (PAN-7876).** The captured screen can hold leftovers of earlier content next to a command, so the message of a Bash prompt takes the command from the transcript. [`askedCommand`](../src/lib/agents/permission-prompt-start.ts) returns an open Bash call only when the screen shows its whole command and rules out every other open command: one that holds the chosen command, or that rows of the screen could be showing with leftovers or a line read as the warning, counts as not ruled out. An agent's transcript is that of its newest session, never an older one's. The screen only shows that the prompt is open and takes the answer; a warning on it follows the command as `Warning on the screen: …`. In every other case the message holds the screen's text and says that it may be incomplete: a prompt for another tool, a clipped prompt, a command with an invisible or control character, or a transcript that is missing or unclear.

**What stays in the dashboard:** Codex approvals, Deft questions, plan approvals, prompts of other harnesses, questions of conversations whose harness takes the answer in its terminal, and the asks of review, test and other agents.

**Who gets it.** The owner, because an answer is text for a model and a permission lets it act (PAN-7881 D-7). The thread's record keeps in `startedBy` who started or last resumed the agent, or opened the conversation. When that is somebody else, the ask has `startedByOther`: what the thread hears is then posted in a direct message too, because the owner is not in it. A thread that only joined a running agent started nothing, so nobody gets a message for it. If two threads started one agent in turn, the newest start counts. Just before the message is sent, the machine asks overdeck.ai again who the owner is. An open ask from before PAN-7881 that went to somebody else is closed there, and the owner gets a new one.

**Only while the thread waits for an answer** are a conversation's asks sent. After its answer or the 30-minute line was posted, a later question of that conversation is in the dashboard only, until somebody writes in the thread again.

**A connected conversation (PAN-8481)** is read on every pass, because a channel can be connected to a conversation that Slack did not start. Its questions are always sent, its permission requests only while it works on a message of the channel. A question that was asked without stopping the work is sent too, but it holds no answer back.

**The thread** hears nothing for 4 hours after the ask ([`question-places.ts`](../src/dashboard/server/services/question-places.ts), PAN-8481). When the ask still waits then, the thread gets `WAITS_FOR_OPERATOR`, at most once for each agent or conversation. This is also so when Slack is not connected any more or refuses the direct message. An ask that is over before then leaves nothing. Nothing is posted when the owner started the work in a direct message, or when a connected conversation asks while it works on no message of the channel. With `integrations.outgoing.questions_in_shared_places` on, a question is posted at once instead, each one once: its text, its choices and who can answer it, without secrets of a known form (`askedInPlace`). A permission request gets only the sentence, also then.

**Checks before an answer is delivered** ([`chat-asks.ts`](../src/dashboard/server/services/chat-asks.ts)). If one fails, nothing is delivered and the person hears why:

1. The person is the owner, whom the ask was sent to. The click or reply of anybody else does not get past the approval gate.
2. The click or reply belongs to the ask's own direct message.
3. The ask is open. It is then marked `answering` on disk, so a second click delivers nothing.
4. The person is the installer or on the allowlist, asked of overdeck.ai each time.
5. The same ask still waits: the same question or request, or the same prompt. A prompt whose call is known is named by the hash of the call's `tool_use` id, so a repainted screen changes nothing and **Allow** allows the call that the message showed. Any other prompt is named by the hash of its screen text.

**Questions.** An option is a button, and a reply in the message's thread is a free answer. A new direct message outside that thread starts new work. The questions of a set are asked one at a time in the same message and delivered together. A question with several choices, none, or more than 25 takes a typed reply only. The answers so far are in memory, so a restart starts the set again.

**Permissions** are answered by a button, never by text. **Allow** allows once. It is left out when the message does not hold the whole request, because nobody should allow what they cannot read: when the prompt is cut on the screen, when the request is longer than 2,900 characters, or when a secret in it was hidden (`redactSensitiveText`). A command from the transcript is whole, and a text from the screen takes no button away. Sending a long request in parts is not built yet. Then only **Deny** is offered. The doors refuse to allow a request older than an hour, so the message then says how long it waited and offers **Allow anyway**, which is a different button: a second click on the old one confirms nothing.

**When an ask ends**, the direct message loses its buttons and keeps what was asked (PAN-7905). The headline says only the outcome, because a notification or a chat list can show it. Below it stands each question with its answer ("You answered: alpha"), or the verdict ("Allowed." or "Denied.") with the tool and the command. A question and an answer are cut to 300 characters each and a command is not cut short; the whole text is at most 2,900 characters. A secret in a question or an answer is hidden, and a command that holds one is left out. The text of an ask is in memory only, never in the ask file or a log line, so an ask that ended while the dashboard was down, or whose last change waited through a restart, keeps one line. So does a message to somebody who is not the owner any more. An ask that was answered in the dashboard is closed after two reads in a row did not find it. A failed read counts as nothing.

**A question answered somewhere else** names that answer ("Answered in Overdeck: alpha"). The doors that deliver an answer note it in memory ([`given-answers.ts`](../src/lib/given-answers.ts): the dashboard's answer door for an agent, and the message that answers a conversation's question), and a `pan ask` answer is read from the pipeline journal, which also holds one given with `pan tell`. A note counts only for the same agent or conversation and only when it was made after the ask. Without a note the message claims no answer: the agent stopped, the question was withdrawn, or it was answered in the terminal. If Slack and Google Chat both asked, the one that was not used names the answer the same way.

**A permission answered somewhere else** names the verdict, with the tool and the command ("Allowed in Overdeck." or "Denied in Overdeck."). The doors that note it are the two prompt guards (an agent's prompt and a conversation's) once the prompt has left the screen, and the channel door once the decision was delivered. A prompt is found by the signature of its text on the screen, so a screen that was repainted between the last read and the answer gives no verdict. An answer typed in the terminal is not known.

| When | Text |
| --- | --- |
| A question | "PAN-123 has a question. Click an answer, or reply in this message's thread." |
| One of several questions | adds "Question 2 of 3." |
| A question without buttons | "PAN-123 has a question. Reply in this message's thread." |
| A permission request | "PAN-123 asks for permission: Bash command." |
| The command runs outside the sandbox | "PAN-123 asks for permission: Bash command outside the sandbox." |
| The text is from the screen | adds "This text was read from the terminal screen and may be incomplete." |
| It is too long, or cut | adds "It is too long to show here. Open it in Overdeck to allow it." |
| A secret in it was hidden | adds "Part of it is hidden here. Open it in Overdeck to allow it." |
| It is older than an hour | adds "It has waited 3 hours, and the files may have changed since." |
| The ask ended | "PAN-123: answered.", "allowed.", "denied." or "closed.", with the question and its answer, or the verdict and the command, below. A verdict given in the dashboard reads "Allowed in Overdeck." or "Denied in Overdeck.". When no answer is known, the text starts with "Answered in Overdeck, or no longer needed." |
| The answer was lost on its way to the agent | "PAN-123: not delivered.", then "Your answer did not reach the agent. Open it in Overdeck." and the question or the command |
| The ask ended and its text is not in memory | "PAN-123: answered.", "allowed.", "denied.", "answered in Overdeck, or no longer needed." or "your answer did not reach the agent. Open it in Overdeck.", with nothing below |
| The ask is closed or unknown | "That request is already answered." |
| Another click is being delivered | "Overdeck is already passing on your answer." |
| Somebody else clicks or replies | "Only the person who started this work can answer." |
| The person is not allowed any more | "You are not on the Overdeck allowlist of this workspace any more." |
| The allowlist or the ask could not be read, or the door failed | "Your answer did not arrive. Try again, or answer in Overdeck." |
| A typed reply to a permission request | "Use the buttons to answer a permission request." |
| A reply without text | "That reply has no text. Write your answer in this thread." |
| A reply when the message may show another question of the set, for example after a restart | "Overdeck cannot tell which question that answers. Look at the message above and answer again." |
| The thread, after 4 hours | "This waits for a decision by the person who runs Overdeck. You do not need to do anything." |
| The end of a question in the thread, with the setting on | "Only Ed can answer this." |

For a conversation, "Your conversation" stands in place of the issue id.

**Record file.** [`slack-ask-store.ts`](../src/dashboard/server/services/slack-ask-store.ts) keeps `${OVERDECK_HOME}/integrations/slack-asks.json` (mode 0600), one record per ask with the states `sending`, `open`, `answering` and `closed`. It holds ids, names of agents and conversations, states and times: never a question, a command, an answer, a person's name or a token. A prompt has no id, so its record holds the SHA-256 of its text. Closed records are dropped after 30 days, or the oldest first above 1000 records.

**Restarts and failures.** The record is written before the message, so a restart loses no ask; a crash between the two can send one message twice, and only the newest one counts. An ask that a restart cut off in `answering` is opened again, and the next read shows whether it still waits. Messages, lines and last changes that fail in a transient way are tried 20 times. Not reaching Slack does not count as a try and ends the pass ([`chat-ask-watch.ts`](../src/dashboard/server/services/chat-ask-watch.ts)). Log lines are `[slack-ask] <ask id> <outcome>`.

### Google Chat (PAN-7672)

People mention Overdeck in a Google Chat space, or send it a direct message, and the work runs on their own machine. The Worker does the sign-in, takes the events, answers each, with a status line when the message cannot go through, and posts for the machine. What the machine does with a request is in [Google Chat on the machine](#google-chat-on-the-machine-pan-7718). The app is a Google Workspace add-on (D-1), so Google sends every event of every customer to one address and shows the message that the answer carries.

**A connection is a person** (D-2), not a company: Google leaves the customer id out for direct messages and personal accounts. So `workspaceId` is the digits of the person's Google id and `workspaceName` is their name.

**Two objects, both in `IntegrationInstall`**, so there is no new binding and no migration:

| Object | Holds |
| --- | --- |
| `google-chat:<person id>` (`GoogleChatInstallHost`) | One connection: the person, the overdeck.ai account, the target machine, the allowlist, the keys of the last 24 hours' events, the names of the routes it has written, the spaces it may post in (id, name, and the person of a direct message), and the ids of the people who have written to it |
| `google-chat-route:space-<id>` and `google-chat-route:user-<id>` (`GoogleChatRouteHost`) | One route: the connection a space belongs to, or the one that last took a message of a person without a connection |

**Sign-in (D-3, D-4).** `integration-install-start` with `provider: "google-chat"` answers a `/i/google-chat/install` link. It passes the [owner check](#owner-check-pan-6957), and `/i/google-chat/owner` then redirects to Google's consent screen with the scopes `openid` and `userinfo.profile`. `/i/google-chat/callback` spends the state, exchanges the code, and reads the person from the People API (`people/me`), because Google documents that `people/123` there and `users/123` in Chat are the same person. Each call to Google is given up after 5 seconds. The token serves that one call and is not stored, so Google Chat does not need `INTEGRATION_TOKEN_KEYS`. The id never comes from a chat message: with a code to paste, an attacker could ask somebody to paste it and would then receive that person's messages. Signing in again from the same overdeck.ai account keeps the allowlist and moves the target machine; another account takes the connection over with an empty allowlist.

**Token check (`google-id-token.ts`).** `POST /i/google-chat/events` checks the bearer token before it reads the body: RS256 with a key of `https://www.googleapis.com/oauth2/v3/certs` (kept for the `max-age` Google gives, between 1 minute and 24 hours), Google as the issuer, `<PUBLIC_BASE_URL>/i/google-chat/events` as the audience, and `service-<GOOGLE_CHAT_PROJECT_NUMBER>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com` as the verified email. A bad token answers 401. If the keys cannot be read, the answer is 503.

**No machine gets a Google token (D-5).** The app's own token would reach the spaces of every customer, so `integration-token` for `google-chat` answers `bad_frame`. The machine asks the Worker to post instead ("Posting for a machine" below).

**The raw body is never forwarded (D-6).** An add-on event can carry `authorizationEventObject` with `systemIdToken`, a token for this very address. A machine that got it could send the Worker forged events in other people's names for up to an hour. So [`googleChatForwardBody`](../packages/contracts/src/google-chat.ts) builds a new body, in Google's shape, from the fields that `readGoogleChatEvent` uses. When the message quotes another one, that includes the quoted text, cut to 8,000 characters, the name of its writer as one line of at most 80 (`quotedMessageSnapshot.sender`), and nothing else about the quoted message but its resource name. A quote from another space is only an empty `quotedMessageMetadata`, because people of this space may not read that message. For the files of a message it writes the name, the kind and the source of the first 10 into `attachment`, and one empty object for every further one (PAN-7891). Google's own name for an uploaded file (`attachmentDataRef.resourceName`) never leaves the Worker, because the app's token reads the files of every customer's spaces. The connection puts a **ticket** in its place: that name, encrypted under `INTEGRATION_TOKEN_KEYS` and bound to the connection and the space (`google-chat-files.ts`). No link leaves the Worker. The route, the connection and the machine all read events with that one reader.

**Who gets a message (D-7, D-8).** The Worker asks at most two connections, and the first that allows the person takes the message. Each connection decides for itself: it allows its own person and the people on its allowlist. A route is only a hint.

| Event | Asked first | Asked next |
| --- | --- | --- |
| Mention in a space | the writer's own connection | the connection in the space's route |
| Direct message | the writer's own connection | the connection that last took a message of this person in a space |
| Click on a card | the connection the card names (`overdeckInstall`) | nobody |

So a person with a connection always works on their own machine, also where a colleague has allowed them. A space goes to the first connected person who mentions Overdeck there, and stays theirs until they disconnect or Overdeck leaves the space. When a message goes to somebody else's machine and is held or not taken, the answer names that person. The connection writes a route after it has forwarded or held a mention. If that write fails, the message still counts as sent. Connects and disconnects of one Google account run one at a time. A connection ends on a disconnect, when another overdeck.ai account takes the Google account over, and when a new connection cannot be published to its account. It then takes no new event, waits for the running ones, clears its routes and deletes its data, so the disconnect answers only after those events. A takeover tells the first account before anything is cleared; if that call fails, the first connection goes on unchanged. An event whose connection ended or was made again while it was forwarded records no id and writes no route. A route whose clear call failed is cleared when it is next used.

**Answers (D-10).** The status line is the answer to Google's own request, so it needs no API call and no token. A delivered message has none (PAN-8000): the Worker answers `{}`, the empty response with which Google lets an app [acknowledge an event](https://developers.google.com/workspace/add-ons/chat/build). Names and labels lose the characters `<>[]*_~`, backslashes and backticks first.

| Case | Text (`GOOGLE_CHAT_TEXT`) |
| --- | --- |
| Machine offline | "Queued: Studio is offline. Overdeck delivers this when it reconnects, within 24 hours." |
| Refused | "Only people Ada has allowed can use Overdeck here. They can add you in Overdeck Settings." |
| No connection | "Overdeck is not connected here yet. Connect Google Chat in Overdeck Settings, then try again." |
| Queue full | "Overdeck's queue for Studio is full, so this was not delivered. Try again later." |
| Machine signed out | "This connection's machine is signed out. Connect Google Chat again in Overdeck Settings." |
| Over the rate limit | "Too many requests. Try again in a minute." |
| Added to a space | "Hello, this is Overdeck. Mention me with a task to start work on your own machine.", and on a second line "To mention me, type @ and choose Overdeck from the list. A real mention has a light background around the name. A name that is only typed does not reach me." |
| Added to a direct message | "Hello, this is Overdeck. Write me a task to start work on your own machine. You need no mention here." |
| Delivered message or click, repeated event, unknown event, added by a mention, removed from a space | `{}`: Google shows nothing |

All of these are status 200, because Google repeats a request that fails. Only a failure worth repeating answers 5xx, and nothing is recorded for it. Google sends no event id (D-11), so the key is `msg:<space>:<message>` for a message and `act:<space>:<message>:<eventTime>:<person>` for a click. A mention decodes to `start`, also inside a thread; a reply in a direct message's thread decodes to `steer`; a click decodes to `answer` (D-12). A message that is only "stop", "stop." or "stop!" decodes to `stop` (PAN-7718). A `start` carries the message it quotes as `quote: { text, writer }` ([`chat-quotes.ts`](../packages/contracts/src/chat-quotes.ts), PAN-8023); `text: null` means that there is a quote which cannot be passed on. Before PAN-8023 the text was in `context`, which entries in "To approve" can still have. `replyTo.direct` says whether the event came from a direct message.

**Worked example.** Ada (`users/1001`) has connected Google Chat with the machine `Studio`, has allowed Bo (`users/1002`), and has mentioned Overdeck in the space `AAAA` before. Bo has no connection and writes `@Overdeck fix PAN-123` there:

1. Google POSTs this to `/i/google-chat/events`, and the route checks the bearer token (shortened):

   ```json
   {
     "authorizationEventObject": { "systemIdToken": "…" },
     "chat": {
       "user": { "name": "users/1002", "displayName": "Bo", "type": "HUMAN" },
       "eventTime": "2026-12-27T12:00:00Z",
       "messagePayload": {
         "space": { "name": "spaces/AAAA", "spaceType": "SPACE" },
         "message": {
           "name": "spaces/AAAA/messages/m1.m1",
           "sender": { "name": "users/1002", "type": "HUMAN" },
           "text": "@Overdeck fix PAN-123",
           "argumentText": " fix PAN-123",
           "thread": { "name": "spaces/AAAA/threads/t1" }
         }
       }
     }
   }
   ```

2. The route builds the new body, without `authorizationEventObject`, and asks `google-chat:1002`, which answers `not_installed`. The route `google-chat-route:space-AAAA` names `1001`, so it asks `google-chat:1001`.
3. Ada's connection finds Bo on the allowlist and the key `msg:AAAA:m1.m1` unseen. It sends the account DO the envelope `{ v: 2, eventId: <UUID>, provider: "google-chat", installationId: "1001", receivedAt, actorId: "1002", body }`, which is sealed to Studio's key and delivered. It then sets `google-chat-route:user-1002` to `1001`, so Bo's direct messages reach Studio too.
4. The Worker answers `{}`, so Google shows Bo nothing. What the thread reads comes from Studio.
5. Studio opens the box, and `decodeDelegation` reads `action: "start"`, `actorId: "1002"`, `text: " fix PAN-123"`, `sessionId: "4-AAAA-t1"` (the length of the space id, the space and the thread) and `replyTo: { kind: "google-chat-thread", space: "AAAA", thread: "t1", direct: false }`. The [worked example](#google-chat-on-the-machine-pan-7718) of the machine goes on from here.

**Posting for a machine (PAN-7717).** The target machine asks the Worker to post, with one `integration-chat` frame per call: `{ type, requestId, provider: "google-chat", workspaceId, call }`. The Worker makes one of nine fixed calls and never passes on a request to Google as the machine wrote it. The machine's side is [`google-chat-api.ts`](../src/dashboard/server/services/google-chat-api.ts).

| `call.op` | What it does | Allowed when |
| --- | --- | --- |
| `post` | Posts a text (Markdown), a card or the download link of one uploaded file (PAN-8329), in a thread or not. With `viewer`, only that person sees it | the space is on the connection's list, and `viewer` is the connected person or on the allowlist |
| `update` | Replaces a message that this connection posted, named by the same `postId`. A text also removes the card | the space is on the list |
| `delete` | Deletes a message that this connection posted, named by the same `postId` (PAN-8484). A machine asks for the line that a message waits, once that is over. A Worker from before answers with an error or not at all; the line then stays | the space is on the list |
| `people` | One page of the people in a space, and the cursor of the next page | the space is on the list |
| `react` | Puts 👀 (`seen`) or 👍 (`started`) of the app on a message of a person (PAN-8485). [Google refuses it today](#-and--on-a-message-pan-8485) | the space is on the list |
| `spaces` | The connection's own list, newest first, at most 500. No request to Google, because Google's list holds the spaces of every customer (D-4) | always |
| `direct` | The space of the app's direct messages with one person, or null. The space then joins the list | the person is connected or on the allowlist, and a colleague has also written to this connection before (D-7): the allowlist alone could name a stranger |
| `file` | One piece of 512 KiB of a message's file (PAN-7891), named by its `ticket` and an `offset`, with the size of the whole file. A file above 5 MB answers its size and no bytes | the space is on the list, and the ticket was made for this connection and space |
| `upload` | One piece of 256 KiB of a file for the space (PAN-8250), with `name`, `size`, `offset` and the bytes as base64. The first piece has the ticket null and makes the file's object (PAN-8329). Each answer brings the next `ticket`, and `done: true` with the last one. Google gets nothing | the space is on the list, the ticket was made for this connection and space, and name and size are those of the first piece |

Only the connection's target machine may call. The account object checks that and answers another machine `not_target_machine`; the connection's object checks it again. Then, all before any request to Google (D-1), it checks the space, the person, and the limit of 120 calls per minute. `file`, `upload` and `react` each have a limit of their own of the same size, or they would use up the calls that posts need. A space gets on the list when a message from an allowed person arrives from it, before that message is forwarded, because the machine can answer first (D-5). A click adds no space. The space of a person's direct messages is usable only while that person is allowed (D-6).

`google-chat-call.ts` decodes the call. Ids are bare (`AAAA`, not `spaces/AAAA`). In a text it removes control characters except line breaks and tabs. In a title or a label it turns them into one space. A button's `value` with a control character is refused. The limits are `INTEGRATION_CHAT_LIMITS`: 32,000 characters of text, 200 of title, 50 buttons, 100 characters of label, 256 of value, and 32,000 bytes for the whole request body.

**Message ids (D-2, D-3).** Google lets the app change every message of the app, so the machine never names a message of Google's. It chooses a `postId` and keeps it for retries and updates. The Worker makes `digest`, the first 32 hex characters of SHA-256 over `<workspaceId>\n<space>\n<postId>`, and sends `requestId=<digest>` and `messageId=client-<digest>`. So a repeated post appears once, and the same `postId` from another connection is another message.

**The token.** `google-chat-rest.ts` gets a `chat.bot` token with the service account in `GOOGLE_CHAT_SERVICE_ACCOUNT_JSON` and keeps it in memory until 5 minutes before its end ([`push/service-account.ts`](../services/connect/src/push/service-account.ts), shared with Firebase push). The token request is given up after 2 seconds and the call after 5, the read of a piece of a file after 20. The bytes of a message's file pass through the Worker and are not stored; a file for the space is kept [encrypted](#files-with-an-answer-pan-8250). Neither the token nor the key is in a frame, a log line or a storage row, and the text of a message is in no log line or storage row.

**Answers.** `integration-chat-result` carries `ok: true` and the `answer`, or `ok: false`, an `error` and `retryAfterSeconds`, which is a number for `try_later` and null otherwise:

| `error` | Meaning |
| --- | --- |
| `try_later` | Google answered 429 (its `Retry-After`, or 2 seconds), or the connection is over its limit (60 seconds) |
| `unknown_space` | The space is not on the list, or Overdeck is not in it any more |
| `not_allowed` | The person is not allowed, or never wrote to this connection |
| `unknown_message` | There is no message of this connection with that `postId`, or the ticket of a file is not good for this connection and space, or its file has ended |
| `refused` | Google refused this call, the body is too large, the size or name of an upload changed, or the connection ends right now. A retry does not help |
| `too_many_files` | 100 files of this connection are online (PAN-8329) |

What a 403 or 404 of Google means depends on the call (D-8):

| Call | 403 | 404 |
| --- | --- | --- |
| `post` without `viewer`, `people` | the space leaves the list, `unknown_space` | the same |
| `post` with `viewer` | `refused`, because it can be about the person | the same |
| `update` | `refused`; the space stays, because Google does not document whether an app may change a message that only one person sees (PAN-7719) | `unknown_message`; the space stays |
| `react` | `refused`; the space stays, because the answer is about reactions | the same |
| `direct` | `refused` | the answer `space: null` |

A 403 whose `ErrorInfo.domain` is `googleapis.com` (the API is off, or a scope is missing) is about Overdeck's own Google project. It removes no space. It answers the `error` frame `upstream_unavailable`, as do 5xx, 401, a timeout and a failed token request. A retry with the same `postId` is safe.

**Worked post.** Studio answers in Ada's space with a card:

1. The machine sends:

   ```json
   {
     "type": "integration-chat", "requestId": "r-81", "provider": "google-chat", "workspaceId": "1001",
     "call": {
       "op": "post", "postId": "work-PAN-123-card", "space": "AAAA", "thread": "t1", "viewer": null,
       "message": { "kind": "card", "card": { "title": "Merge PAN-123?", "text": "All checks < 5 min.\nReady.", "buttons": [{ "label": "Merge", "value": "q7:merge" }], "input": null } }
     }
   }
   ```

2. `AAAA` is on the list of `google-chat:1001`, so the Worker sends this to Google (shortened) as `POST /v1/spaces/AAAA/messages?requestId=4d2ff54db955ba41dfcb3126d034d4ea&messageId=client-4d2ff54db955ba41dfcb3126d034d4ea&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`:

   ```json
   {
     "cardsV2": [{ "cardId": "overdeck", "card": {
       "header": { "title": "Merge PAN-123?" },
       "sections": [{ "widgets": [
         { "textParagraph": { "text": "All checks &lt; 5 min.<br>Ready." } },
         { "buttonList": { "buttons": [{ "text": "Merge", "onClick": { "action": {
           "function": "https://connect.overdeck.ai/i/google-chat/events",
           "parameters": [{ "key": "overdeckInstall", "value": "1001" }, { "key": "overdeckValue", "value": "q7:merge" }]
         } } }] } }
       ] }]
     } }],
     "fallbackText": "Merge PAN-123?",
     "thread": { "name": "spaces/AAAA/threads/t1" }
   }
   ```

3. The machine receives `{ "type": "integration-chat-result", "requestId": "r-81", "ok": true, "answer": { "op": "post", "thread": "t1" } }`. A click on **Merge** comes back as an event whose text is `q7:merge`.

**The 24-hour notice.** When a first message expires, the connection posts into its thread: "Studio did not reconnect within 24 hours, so nothing ran. Ask again once it is online." The rules for the space are the same. After a 429 it waits 1 second and tries once more. An expired reply or click gets no notice.

`tests/integration/services/connect/miniflare-google-chat.test.ts` runs the sign-in, a live, a held and a refused message, posts of the machine, and the removal on real workerd. Its bodies follow Google's documentation. Real requests, recorded on 2026-12-29 and masked, are in `tests/fixtures/google-chat/`, and `packages/contracts/src/__tests__/google-chat-recorded.test.ts` reads them. [PAN-7721](https://github.com/eltmon/overdeck/issues/7721) checks them live, together with the issuer and key set of the bearer token, that a People API id equals the Chat id, and Google's answers to the posts.

#### What Google and Slack allow (PAN-8019, read on 2026-12-29)

A name that is typed and not chosen from the list is no mention. No event reaches the app, so Overdeck cannot answer it or tell its writer. These are the ways to hear such a message, with the words of the documentation:

| Way | What the documentation says | Taken |
| --- | --- | --- |
| Normal events | Google's [list of triggers](https://developers.google.com/workspace/chat/receive-respond-interactions) has "@mentions the Chat app in any type of space". Adding an app [grants it access](https://support.google.com/chat/answer/7655820) "to messages that triggered the app, not to read all the messages in the space" | This is what Overdeck has |
| Every message, as the app | [App authentication with administrator approval](https://developers.google.com/workspace/events/guides/events-chat); the scope `chat.app.messages.readonly` ["Requires administrator approval"](https://developers.google.com/workspace/chat/authenticate-authorize) | No |
| Every message, as a person | [`chat.messages.readonly`](https://developers.google.com/workspace/chat/authenticate-authorize) needs no administrator, but is a restricted scope with "wide access to Google user data". It reads every space of that person | No: the operator's decision |
| Slash command | ["the message is only visible to the user and the Chat app"](https://developers.google.com/workspace/chat/commands), so the others miss the question | No |
| Quick command | It runs ["without waiting for additional input"](https://developers.google.com/workspace/chat/commands), so it carries no question | No |
| Message action | Found by "hovering over a message and clicking on the three-dot menu"; it ["can access the context of the message"](https://developers.google.com/workspace/chat/commands), "such as the text or sender". It needs no administrator | A possible next ticket |

In Slack, [`app_mention`](https://docs.slack.dev/reference/events/app_mention/) covers "message events that directly mention your bot users". Our app gets `message.channels` too, but `readSlackMessage` drops a channel message without a mention outside a thread.

So PAN-8019 asks for no new right. It repairs what people read (the welcome, the "How to ask here" text, the line below an answer, the help pages) and makes the way out work: quote the lost message, mention Overdeck from the list, and write "please answer this". A message action "Ask Overdeck" would need an entry in the Google Cloud console, a new event kind, and a rule for one person who clicks on the message of another.

##### Open decision for the operator: hear a name that is only typed

**Not built.** Overdeck would receive every message of a space that it is in, and code would look for "@Overdeck" in the text. The filter costs no model tokens. But overdeck.ai would then receive messages that are not meant for Overdeck.

**The right that Google would ask for** (read on 2026-12-29): `https://www.googleapis.com/auth/chat.app.messages.readonly`, which the app uses with the [Google Workspace Events API](https://developers.google.com/workspace/events/guides/events-chat). Google lists it under ["Restricted scopes"](https://developers.google.com/workspace/chat/authenticate-authorize).

- **An administrator has to approve it.** ["Using these scopes requires one-time administrator approval."](https://developers.google.com/workspace/chat/authenticate-authorize) The pages name a Google Workspace administrator. They do not say how a personal Google account could approve it.
- **Google would review it.** The app is to be listed publicly ([#7676](https://github.com/eltmon/overdeck/issues/7676)), and for that ["Google reviews your app and its listing"](https://developers.google.com/workspace/marketplace/about-app-review): it must have "passed OAuth verification". Restricted scopes ["require you to go through a restricted scope verification process"](https://developers.google.com/workspace/events/guides/auth). An app that stores or transmits such data on servers also needs a [security assessment](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) "at least every 12 months", and overdeck.ai carries the messages. The pages do not say whether a right that only an administrator approves is exempt, so expect the review.
- **Without an administrator** there is only `chat.messages.readonly`, the right of a person, which is restricted too and reads every space of that person.

**What else it would need:** a Cloud Pub/Sub topic that receives the events; a subscription for each space, which [expires](https://developers.google.com/workspace/events/guides) (after 4 hours when the event carries the message, after 7 days when it does not) and has to be renewed; a filter that drops every message without the name before it is stored; and a new privacy text, because `docs/legal/privacy.md` says that Google sends overdeck.ai the messages that mention Overdeck (P149).

In Slack the same would need no new right: overdeck.ai already receives every message of the channels that the bot is in and drops those without a mention (P52). It would still change that promise.

**Recommendation: do not take it now.** The line below an answer, the welcome and the "How to ask here" text need no new right. Decide again if people still lose messages.

### Google Chat on the machine (PAN-7718)

[`factory-google-chat.ts`](../src/dashboard/server/services/factory-google-chat.ts) is the Google Chat handler and [`google-chat-relay.ts`](../src/dashboard/server/services/google-chat-relay.ts) posts what the work leads to, both over the files that Slack uses too (`chat-*.ts`, see [Slack on the machine](#slack-on-the-machine-pan-6601)). `startGoogleChatDelegation` makes both over one record store and one posting client. Boot calls it before `integrationIntake.start()`, on the primary dashboard only, and `stopAnywhere()` undoes it.

**Settings.** Both keys are read from the global `~/.overdeck/config.yaml` only. [`google-chat-settings.ts`](../src/lib/integrations/google-chat-settings.ts) is their only writer (PAN-7720). It edits the file over the door that the Slack writer uses too ([`settings-door.ts`](../src/lib/integrations/settings-door.ts)), which keeps comments and writes nothing when the file does not load. A space id such as `123456` or `1e5` is a number to YAML, so the writer finds an entry by the text of its key and writes the key in quotes.

```yaml
integrations:
  google_chat:
    delegation: true          # off by default
    space_projects:           # the id in spaces/<id> -> project key
      AAAAbcd1234: web
```

With `integrations.google_chat.delegation` on, `install()` grants `start`, `steer`, `answer` and `stop`. With it off, the intake records each request and nothing runs; a mention, direct message, reply or "stop" gets the `off` line below, and a click gets nothing.

**Connect (PAN-7720).** `POST /api/anywhere/integrations/install` with `google-chat` first reads `googleChat` of overdeck.ai's `/healthz` ([`directory-health.ts`](../src/dashboard/server/services/directory-health.ts)). A Worker that does not know the provider answers the frame without a request id, so the machine would wait 30 seconds and answer 504. Unless `/healthz` says true, the route answers 503 "overdeck.ai does not offer the Google Chat app yet", sends no frame and leaves `config.yaml` alone. While the directory is offline it answers its usual 503 without asking `/healthz`. After the link has arrived, it sets `delegation: true`; if that write fails, the answer is the error, without the link.

**Space defaults and people (PAN-7720).** Two admin routes, which refuse linked machines, serve the editor in Settings → Anywhere → Integrations and `pan integrations space-defaults`. Only the connection's target machine answers; another gets `409 not_target_machine`, because the map is in the target's config.

| Route | What it does |
| --- | --- |
| `GET /api/anywhere/integrations/google-chat/:workspaceId/spaces` | The connection's spaces by name, the ones without a name last, this machine's whole map and its registered projects. Direct messages are left out, because the Worker does not say whose they are |
| `POST /api/anywhere/integrations/google-chat/:workspaceId/spaces` | Body exactly `{ spaceId, projectKey }`; `projectKey: null` clears. Answers the map after the write, and sends nothing to overdeck.ai |

`GET …/google-chat/:workspaceId/members` lists the people for the allowlist. No machine holds a Google token, so [`google-chat-lists.ts`](../src/dashboard/server/services/google-chat-lists.ts) asks the Worker with `spaces` and then `people`, one space after the other, the one used last first. These calls share the limit of 120 a minute with the machine's posts, so a list makes at most 20 `people` calls, starts none later than 15 seconds after the first, and never waits for `try_later`. A space that Google refuses is skipped. When the budget ends, or Google or the connection fails after somebody was found, the answer holds the people found so far with `truncated: true`. With `?place=` it asks for that one space only. A space belongs to the connection that mentioned Overdeck there first, and this machine cannot see whose it is, so the notice of a new space can come for one where another person's allowlist counts.

**What a message does.** The rules are Slack's: one issue is started, resumed or joined, any other request opens a conversation, more than one issue starts nothing, and "thanks" asks for nothing. The project comes from the issue, then from the text, then from `integrations.google_chat.space_projects`, then from a card with one button per project, at most 50. Only the person who asked can choose, with a click or by writing the project's key or name. These things are different:

- **A quoted message is background.** Its text reaches the agent or conversation in its own untrusted envelope, after a line that begins "They quoted this message. It is background." and says who wrote it, if that is known, and that its files are not passed on. When the quote has no text or is from another space, the prompt says that a quote is missing, and the thread hears it; in a tied place [the end says it](#where-the-answer-goes-pan-7990). An issue that only the quote names starts nothing. Google sends the text with the event; the machine reads no other message, because Google does not document that an app may read what others wrote. A mention with a quote and empty text is a request about the quote (PAN-8019), in a [connected space](#a-place-connected-to-a-conversation-pan-7880) too, and in Slack; "thanks" with a quote still asks for nothing. In a reply inside a direct message's thread the quote is dropped, because it can only quote its own thread.
- **In a space there is one record per thread**, and a mention in a thread that has work goes to that work. Google sends the app no message without a mention, so there are no plain replies.
- **A click finds its record by the choice id** in the button's value, within the connection and the space. Google may have opened a new thread for the card.

**Direct messages.** Many direct messages have no threads, so there is one record per message that started work. The first row that fits says which record a message goes to:

| Message in a direct message | Goes to |
| --- | --- |
| A reply, or "stop", in a thread that a record knows | the newest such record |
| Any other "stop" | the newest record whose work runs now, however old it is |
| Names an issue | the record that follows this issue, else a new one |
| Names a project ("web: why is CI red?") | a new record |
| Only a project's name, and the newest record has an open project question of this person | that question |
| "Thanks" and the like | the newest record with work, where it is dropped; without one, the help line |
| Anything else, within 2 hours of the last message to the newest record, and that record's work is open | that record |
| Anything else | a new record |

Open work is a start, a conversation, or an issue whose agent runs. A reply in a known thread whose work has ended is read like a new message, and starts work in the same record. The first message that goes to an issue's agent by the 2-hour rule is confirmed once per run, because the person may have meant something else.

**Stop.** A message that is only "stop" ends the work of its own record and of no other. It waits behind a start that is still launching, because a kill during `pan start` finds no agent.

| Case | What happens |
| --- | --- |
| Only a project question is open | The question is closed |
| An issue that this thread started last | `pan kill <ID>`. The command also exits 0 when a kill failed, so the machine then looks whether the agent is gone |
| An issue that this thread only joined, or that another Google Chat thread resumed later | The thread stops following it, and the agent keeps running |
| A conversation | It is stopped; one that is gone counts as stopped |
| An issue whose agent does not run | Nothing: the record stays, so its pull request is still posted |

A thread with a conversation and a running issue stops both, with one text each. A message that waited behind the stop is told that it did not arrive. A dashboard restart during a stop loses it, and the person has to write it again.

**What the machine posts.** The Worker posts nothing for a delivered message. The machine posts these:

| When | Post |
| --- | --- |
| The opt-in is off | "Nothing started: Google Chat requests are off on this machine. Overdeck recorded it." |
| The message asks for nothing, without work | "Nothing started. Name an issue, for example "fix PAN-123", or ask a question." |
| More than one issue is named | "Nothing started: the message names more than one issue. Name one." |
| No project owns the linked issue | "Nothing started: no project on this machine owns that issue." |
| The thread already follows another issue | "This thread follows PAN-123. Start a new thread for another issue." |
| The issue is closed | "Nothing started: PAN-123 is closed." |
| The issue's agent is held | "Nothing started: PAN-123's agent is held. Open it in Overdeck." |
| The machine has no project | "Nothing started: this machine has no Overdeck project." |
| The project is not clear | A card: "Which project is this about?", with "Click one, or mention Overdeck with its name." in a space and "Click one, or answer with its name." in a direct message |
| Somebody else clicks | "Only the person who asked can choose the project." (only that person sees it) |
| The question is no longer open | "That question is closed." (only the person who clicked sees it) |
| A restart lost the request text | "Overdeck restarted and no longer has your message. Mention it again." |
| A start, a resume, a new conversation, an agent that already runs, a named bot | Nothing (PAN-8484) |
| A direct message goes to an agent by the 2-hour rule (once per run) | "Your message goes to PAN-123's agent. For something else, start with a project, for example "web: why is CI red?"." |
| The launched command fails | "PAN-123 did not start. Open it in Overdeck to see why." |
| The conversation cannot be created | "The conversation did not start. Open Overdeck to see why." |
| A restart cut a start off | "Overdeck restarted before this work started. Ask again." |
| A message finds no agent (once per run) | "No agent runs for PAN-123. Mention Overdeck with PAN-123 to resume it." |
| A message is saved for the agent | "Your message is saved for the agent." |
| A file did not go along | "Not passed on: plan.png (it is larger than 5 MB).", with every such file and its reason |
| A file did not go along | "Not passed on: plan.png (it is larger than 5 MB).", with every such file and its reason |
| A message is not delivered | "Your message did not arrive." |
| A start or resume worked, and its agent did not get the message | "PAN-123 was started, but its agent did not get your message. Send what is not in the issue again." |
| The agent waits for a permission, so a message is not delivered | "PAN-123's agent waits for a permission, so it did not get your message. Send it again when the permission is answered." |
| The conversation waits for a permission | "This conversation waits for a permission, so it did not get your message. Send it again when the permission is answered." |
| The conversation has ended | "That conversation has ended. Mention Overdeck to start a new one." |
| The conversation's turn ends | Its last message |
| The turn ends without a message | "No answer came. Please mention Overdeck again." |
| The turn takes more than 30 minutes | "The answer does not come here, because the conversation needs more than 30 minutes. You will find it in the Overdeck dashboard on this machine." |
| The pull request opens (once) | "PAN-123: pull request opened: <url>" |
| No agent came up after planning (once) | "PAN-123: no agent came up after planning. Open it in Overdeck." |
| The issue is merged or closed, which ends the run | "PAN-123 is merged: <url>", "PAN-123 is merged." or "PAN-123 was closed." |
| Stop: only a project question was open | "Cancelled. Nothing was started." |
| Stop: nothing runs | "Nothing is running here, so nothing was stopped." |
| Stop: the agent is gone | "Stopped PAN-123. Its workspace and branch are kept." |
| Stop: the agent belongs to another thread | "This thread no longer follows PAN-123. Its agent keeps running, because this thread did not start it." |
| Stop: the agent still runs | "PAN-123 did not stop. Open it in Overdeck." |
| Stop: the conversation | "Stopped the conversation.", or "The conversation did not stop. Open it in Overdeck." |

Posts go to the last thread that the record knows. In a direct message the two click answers are normal posts.

**How it posts.** Every post is an `integration-chat` frame ("Posting for a machine" above). Its `postId` is the first 32 hex characters of SHA-256 over `<record key>\n<what>`, where `<what>` names the post, for example `pr:<run id>:9`. So a post that is sent again, also after a restart, appears once. An answer loses its secrets (`redactSensitiveText`) and its power to notify people: a zero-width space follows the `<` of `<users/…>` and `<chat-…>`. Before it is cut, each single line break that must stay gets two spaces before it (see "Line breaks of an answer" below), so these count in a part's bytes. It is cut into parts of at most 4,000 bytes, at most 5, at an empty line, a line end or a space where there is one; a code block that is cut is closed, and opened again in the next part. The later parts have `-2`, `-3` … after the `postId` and are 1.1 seconds apart, because Google takes one write per second and space. An answer that does not fit ends with "The full answer is in the Overdeck dashboard on this machine."

**Line breaks of an answer (PAN-8221).** Answers leave as Markdown, where one newline inside a paragraph is only a space. `keepLineBreaks` (`src/dashboard/server/services/answer-line-breaks.ts`) writes a kept break as two spaces before the newline, which is CommonMark's hard break. It runs at the last door to three services: the Google Chat post before it is cut, Slack's `markdown_text` within its 12,000 characters (the breaks further down stay plain when there is no room), and the `body` of every Linear agent activity. The stored and shown texts stay as they are. A *run* is a prose line, or the first line of a list item, plus the prose lines directly below it. All breaks of a run stay unless the whole run is hard-wrapped, which needs all of this, with lengths of the trimmed lines without their `>` marks:

1. The longest line has at most 120 characters.
2. Every line but the last has at least 60 characters.
3. After every line but the last, the first word of the next line would not have fit: `length + 1 + first word > longest line`.
4. At least one line but the last does not end a sentence (`.`, `!`, `?`, `:` or `;`, also before a closing quote, bracket, `*`, `_` or a backtick).

Empty lines, fenced code, code indented by four spaces after an empty line, tables, `#` headings, rules and the `===` or `---` line under a title are never changed. GitHub and Jira need no mark: they keep every newline of a comment.

That two spaces break a line is **not confirmed in the real Google Chat** (F9). To confirm it: connect a new conversation to a space with nobody else in it, let it answer with the same two lines four times (a plain newline, two spaces, a backslash and an empty line between them), compare the text in `pan integrations send-answer <space> --json` with what you asked for, send it, and note which of the four show two lines. Details: [GOOGLE-CHAT-LIVE-CHECK.md](GOOGLE-CHAT-LIVE-CHECK.md#the-open-facts).

**The relay.** It is Slack's: every 10 seconds, one pass at a time, over the records with live work. A pass does nothing with the opt-in off or while the overdeck.ai directory is offline. Losing the directory during a pass ends it and counts as no failed try. After `try_later`, a timeout or `upstream_unavailable` an answer is sent again on the next pass, 20 times at most; the handler instead waits for `try_later` itself, up to 30 seconds. Any other error is final. Each pass first handles the [questions and permission requests](#google-chat-questions-and-permissions-pan-7719). While a conversation waits for a person, its question is not posted as its answer, and the wait does not count toward the 30 minutes.

**Record file.** `${OVERDECK_HOME}/integrations/google-chat-threads.json` (mode 0600). The key is `<connection>|<googleChatThreadKey(space, thread)>` in a space and `<connection>|dm-<space>-<message id>` in a direct message. A record is Slack's plus the space, whether it is a direct message, the last 20 threads, and when the last message reached it. It holds no message, no person's name and no token. The limits are Slack's: 30 days without live work, 1000 records, and a file that does not parse is moved aside.

Log lines are `[google-chat-agent] <deliveryId> <outcome>` and `[google-chat-relay] <thread key> <outcome>`, without any text, name or token.

**Worked example.** It goes on from [the one above](#google-chat-pan-7672). Studio has `delegation: true`, and Bo's `@Overdeck fix PAN-123` has arrived from thread `t1` of the space `AAAA` on Ada's connection `1001`:

1. The message names one issue, and a project on Studio claims `PAN`. The handler writes the record `1001|4-AAAA-t1` with `starting`, and the intake acks the event.
2. The machine runs `pan start PAN-123 --plan auto`. The record now has `issue: { issueId: "PAN-123", startedBy: { user: "1002", … } }`. When the command has ended, the agent gets Bo's request in an untrusted envelope, once, with the key `google-chat:msg:AAAA:m1.m1`.
3. Bo writes `@Overdeck also update the docs` in the thread. The record has work, so the agent gets that message too.
4. The agent opens pull request 9. The next pass of the relay sends this, and then writes `pr:9` to the record:

   ```json
   {
     "type": "integration-chat", "requestId": "…", "provider": "google-chat", "workspaceId": "1001",
     "call": {
       "op": "post", "postId": "<32 hex characters>", "space": "AAAA", "thread": "t1", "viewer": null,
       "message": { "kind": "text", "text": "PAN-123: pull request opened: https://github.com/acme/web/pull/9" }
     }
   }
   ```

5. If the dashboard stops between the post and the write, the next pass sends the same `postId`, and Google Chat still shows one message.
6. Bo writes `@Overdeck stop`. This thread started PAN-123 last, so the machine runs `pan kill PAN-123`, sees that no agent is left, and posts "Stopped PAN-123. Its workspace and branch are kept."

### Google Chat questions and permissions (PAN-7719)

When work that Google Chat started stops at a question or a permission request, the owner, who is the connected person, gets a card and answers on it, whoever started it (PAN-7881). Nobody else sees the command or the answer, nor the question unless the owner wants that (`integrations.outgoing.questions_in_shared_places`). Without `integrations.google_chat.delegation` nothing is asked here.

What is asked, of whom, and what stays in the dashboard are the same as in [Slack](#slack-questions-and-permissions-pan-6602), from the same files. [`google-chat-asks.ts`](../src/dashboard/server/services/google-chat-asks.ts) says where a card goes, and [`google-chat-ask-card.ts`](../src/dashboard/server/services/google-chat-ask-card.ts) builds it and reads a click. If one agent was started from both Slack and Google Chat, both people are asked, and the first answer counts. The other message then says "answered in Overdeck, or no longer needed."

**Where the card goes:**

| The work started in | Card |
| --- | --- |
| A direct message | A new message there |
| A space | The person's direct messages with the app, which the `direct` call finds |
| A space, and the person has no direct messages with the app, or Google refuses the card there for good | The thread of the work, where only that person sees it (`viewer`) |

The thread in the space hears of it as in [Slack](#slack-questions-and-permissions-pan-6602): nothing for 4 hours, then one sentence without the question. Work from a direct message gets none.

**The card.** Its title is also the notification, so it says who waits and never what for. The text holds the question with its choices, or the tool and the command. Google joins several spaces into one, so indentation and runs of spaces are sent as no-break spaces (U+00A0), and a tab as two. A copied command therefore holds no-break spaces.

- **A question** has a button per choice, a text field and **Send my answer**. A question with several choices, none, or more than 25 has only the field and that button. Google sends the text of the field with a click on any button, so it counts only for **Send my answer**. Line breaks in it are kept.
- **A permission request** has **Allow** and **Deny**, by Slack's rules. Also a command with a control character gets no **Allow**, because the Worker removes such characters and the card would not show the whole command.
- **A reply below a card answers nothing.** In a space the app does not hear it. In a direct message, a reply or "stop" below a card that still waits gets a line that points to the card, and reaches no other work.

**Checks before an answer is delivered** ([`chat-asks.ts`](../src/dashboard/server/services/chat-asks.ts)). They are Slack's, with one difference: Google's answer to a post names no message, so a click counts when it comes from the connection and the space of the card. A click on the card of an earlier question of a set delivers nothing.

**When an ask ends**, the card keeps its title. The buttons and the field are gone, and the text says what was asked and what was answered, by Slack's rules (PAN-7905).

| When | Text |
| --- | --- |
| A question | Title "PAN-123 has a question". The field is "Or write your own answer", or "Your answer" without choices |
| One of several questions | The text starts with "Question 2 of 3." |
| A permission request | Title "PAN-123 asks for permission". The text starts with "Bash command." |
| The text is from the screen ([where the command comes from](#slack-questions-and-permissions-pan-6602)) | adds "This text was read from the terminal screen and may be incomplete." |
| It is too long, or cut | adds "It is too long to show here. Open it in Overdeck to allow it." |
| It has a hidden secret or a control character | adds "Part of it is hidden here. Open it in Overdeck to allow it." |
| It is older than an hour | adds "It has waited 3 hours, and the files may have changed since.", with **Allow anyway** |
| The ask ended | Title "PAN-123", and each question with "You answered: …", or "Allowed." or "Denied." with the tool and the command. An answer given in the dashboard reads "Answered in Overdeck: …", "Allowed in Overdeck." or "Denied in Overdeck.". When no answer is known, the text starts with "Answered in Overdeck, or no longer needed." |
| The answer was lost on its way to the agent | Title "PAN-123", and "Your answer did not reach the agent. Open it in Overdeck." with the question or the command |
| The ask ended and its text is not in memory | Title "PAN-123", and "Answered.", "Allowed.", "Denied.", "Answered in Overdeck, or no longer needed." or the lost line alone |
| The thread, after 4 hours | "This waits for a decision by the person who runs Overdeck. You do not need to do anything." |
| The ask is closed or unknown, or the click comes from another space | "That request is already answered." |
| Another click is being delivered | "Overdeck is already passing on your answer." |
| The card is still being sent | "Overdeck is still sending this card. Try again in a few seconds." |
| Somebody else clicks | "Only the person who started this work can answer." |
| The person is not allowed any more | "You are not on the Overdeck allowlist of this connection any more." |
| **Send my answer** with an empty field | "The text field is empty. Write your answer in it, then click Send my answer." |
| A click for another question than the card shows, for example after a restart | "The card shows another question now. Look at it and answer again." |
| The allowlist or the ask could not be read, or the door or the change of the card failed | "Your answer did not arrive. Try again, or answer in Overdeck." |
| A reply or "stop" below a card that still waits | "Overdeck does not read a reply to a card. Answer on the card itself." |

For a conversation, "Your conversation" stands in place of the issue id. In a space, only the person who clicked sees the answer to their click.

**Record file.** `${OVERDECK_HOME}/integrations/google-chat-asks.json` (mode 0600) is like Slack's: ids, names of agents and conversations, states and times, and never a question, a command or an answer. The limits are the same. The `postId` of a card and of its line come from the ask's id, so a post that is sent again after a crash appears once. Log lines are `[google-chat-ask] <ask id> <outcome>`.

**Worked example.** It goes on from [Bo's PAN-123](#google-chat-on-the-machine-pan-7718), which runs on Studio and was started in the space `AAAA`:

1. The agent asks "Which database?" with the choices Postgres and SQLite. The next pass of the relay writes the record `5b0c2c1e-8f0a-4d4e-9a57-2f1f0f6f3c11` with `sending`, and asks overdeck.ai whether Bo is still allowed.
2. The machine sends the call `{ "op": "direct", "person": "1002" }`. The answer is `{ "op": "direct", "space": "DDDD" }`, Bo's direct messages with the app.
3. It posts the card there. The record is now `open` and names `DDDD`:

   ```json
   {
     "op": "post", "postId": "8d5dd2e3f939ef037a1540520a121907", "space": "DDDD", "thread": null, "viewer": null,
     "message": { "kind": "card", "card": {
       "title": "PAN-123 has a question",
       "text": "Which database?\n\n- Postgres\n- SQLite",
       "buttons": [
         { "label": "Postgres", "value": "ask:5b0c2c1e-8f0a-4d4e-9a57-2f1f0f6f3c11:0:0" },
         { "label": "SQLite", "value": "ask:5b0c2c1e-8f0a-4d4e-9a57-2f1f0f6f3c11:0:1" },
         { "label": "Send my answer", "value": "ask:5b0c2c1e-8f0a-4d4e-9a57-2f1f0f6f3c11:0:send" }
       ],
       "input": { "label": "Or write your own answer" }
     } }
   }
   ```

4. Thread `t1` in `AAAA` gets nothing. Only if the question still waited 4 hours later would it get "This waits for a decision by the person who runs Overdeck. You do not need to do anything.", with the `postId` `719ef9e6ef216c3d4525ab767ff4b6ff`.
5. Bo writes "MySQL, version 8" in the field and clicks **Send my answer**. The event's text is `ask:5b0c2c1e-8f0a-4d4e-9a57-2f1f0f6f3c11:0:send`, a line break, and `MySQL, version 8`. The record goes to `answering`, and the intake acks the event.
6. Bo is still allowed and the same question still waits, so the agent gets "MySQL, version 8". The record is `closed`.
7. The machine sends an `update` with the `postId` of step 3. The card now shows "PAN-123", "Which database?" and "You answered: MySQL, version 8", without a button or a field.

**Checked with Google on 2026-12-29** ([PAN-7721](https://github.com/eltmon/overdeck/issues/7721)): an app may change a message that only one person sees. After a click the card loses its buttons and says "Answered.". After a `stop` it says "Answered in Overdeck, or no longer needed." within 20 seconds. All facts and the way to repeat the check are in [GOOGLE-CHAT-LIVE-CHECK.md](GOOGLE-CHAT-LIVE-CHECK.md). A set of several questions and a permission request (Allow, Deny) were not tried. The text of a closed card changed later (PAN-7905): it keeps the question and names the answer.

### Jira sign-in (PAN-6924)

A person lets Overdeck use one Jira Cloud site as them, through one Overdeck-owned Atlassian OAuth 2.0 (3LO) app. This Worker keeps the app's secret and the refresh token; the person's machine makes every Jira call. There is no plan check. PRD: `.pan/drafts/pan-6924.md`. Rollout: [PAN-6928](https://github.com/eltmon/overdeck/issues/6928).

**Sign-in.** The machine asks for a link with `integration-install-start`, provider `jira`. `GET /i/jira/install` checks the single-use 15-minute state and sends the browser to account.overdeck.ai's [owner check](#owner-check-pan-6957); `GET /i/jira/owner` then redirects a verified owner to `https://auth.atlassian.com/authorize` with `audience=api.atlassian.com`, `prompt=consent` and the scopes `read:jira-work write:jira-work read:jira-user offline_access`. `GET /i/jira/callback` spends the state before anything else, a denial included, exchanges the code, requires exactly one Jira site with all three Jira scopes, and reads `/rest/api/3/myself` for the person. Zero or several sites get a page that says how to approve one; the first result is never taken.

**The install key.** The object is `jira:<workspaceId>`, where `workspaceId` is the SHA-256 hex of the JSON array `[account DO id, environment id, Atlassian account id, cloudId]` (`jiraWorkspaceId`, the only place it is made). Two coworkers at one site, or one person on two machines, never share a grant. An install for an existing key from another account, machine or site is refused; the key itself covers the person.

**Storage.** The `install` row holds the site in `workspace_name`; `app_user_id` is always an empty string, `installer_id` is always the `workspaceId` and `installer_name` is always `'Jira user'` (PAN-6978, D-3 below) — none of the three holds the Atlassian account id, its hash, or the person's name. Both tokens are AES-256-GCM ciphertext with AAD `jira:<workspaceId>:access` and `:refresh`. `jira_meta` holds the cloudId and a revision that only grows, also across a disconnect. Tokens, expiry, metadata and revision are written in one transaction; if the account DO then refuses the index row (for example `unknown_machine`, because the machine left), the previous grant comes back, or a first-time grant is wiped.

**Personal data (PAN-6978).** Atlassian requires an app that stores personal data to report it through its Personal Data Reporting API, and its [user privacy guide](https://developer.atlassian.com/cloud/jira/platform/user-privacy-developer-guide/) recommends against storing any of it in the first place. This Worker takes that path: it stores nothing instead of building the reporting loop (D-1). What stays is the `workspaceId` key, the site address, the cloudId, the machine, times, and both tokens as ciphertext — the sign-in cannot work without them, and the key is derived from the account id among other inputs, and Atlassian's tokens may name the account inside (D-3). Data a machine keeps on its own disk about Jira issues (`cache.db` assignee and reporter names, `jira-delegations.json`) is out of scope for this Worker and never reaches overdeck.ai (D-10); the operator still weighs it when answering the Atlassian console's "does your app store personal data?" question. A name, an email or an avatar must not be stored here before the reporting API is built.

**Refresh.** Atlassian replaces the refresh token on every use. The object refreshes within 5 minutes of expiry or when asked, and callers share one refresh per revision. Each attempt has 4 s, because the machine gives up after 10 s; a timeout, a network error or a 5xx is retried once at once with the same token, which Atlassian accepts again for 10 minutes. A 429 is not retried. The outcome is written only while the refresh token and the revision it started from are still stored, so a disconnect or a new sign-in always wins. `invalid_grant` is read from the body, because Atlassian sends it with HTTP 403; it, or an incomplete pair, clears both tokens and marks the grant `reconnect`. Without a new sign-in the object's alarm deletes that grant 30 days later and keeps only the revision (PAN-7697). Every other 4xx is a service fault that keeps the grant.

**What Jira does not have.** No allowlist, no events and no webhook: an `integration-allowlist` frame answers `bad_frame`. Only the target machine may uninstall (`not_target_machine` otherwise). Status and uninstall need no Jira secrets. Atlassian has no revoke call, so an uninstall deletes Overdeck's copy only.

**On the machine.** [jira-bindings.ts](../src/lib/tracker/jira-bindings.ts) keeps `~/.overdeck/integrations/jira-sites.json` (mode 0600, ids only): per site a selected grant or a disconnected marker, and one default site. A site with no entry keeps its API token; a marker fails closed. The routes are admin only and refuse linked machines:

| Route | What it does |
| --- | --- |
| `POST /api/anywhere/integrations/jira/activate` | Makes a grant from a fresh install list the one its site uses; 409 when the site changed since the caller looked |
| `DELETE /api/anywhere/integrations/jira/:workspaceId` | Uninstalls, then writes the disconnected marker for the site that used the grant |
| `POST /api/anywhere/integrations/jira/request` | One allowlisted Jira call for the CLI and this machine's other processes. Internal token only; never a browser, an agent token or a linked machine |

[jira-oauth.ts](../src/dashboard/server/services/jira-oauth.ts) makes the calls in the primary dashboard: `https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3/…`, no redirects, 30 s. It checks the binding, the grant and the signed-in device before and after it gets a token, renews once on a 401, and never repeats a write whose answer was lost. Every other process goes through the request route ([jira-dashboard-transport.ts](../src/lib/tracker/jira-dashboard-transport.ts)), and [jira-request.ts](../src/lib/tracker/jira-request.ts) lists the calls that are allowed. `GET /api/anywhere/integrations` returns `jiraSignIn` from this Worker's `/healthz`; until it is `available`, Settings keeps the token rows as they were. `JiraOAuthClient.personName` (PAN-6978) asks Jira for the name of this machine's own active grant at use time, so overdeck.ai keeps no name at rest; it caches the answer in memory only, for ten minutes.

**Pausing and rollback.** Set `JIRA_INSTALLS_PAUSED` to any value: new sign-ins get a paused page, `integration-install-start` answers `integration_not_configured` and `/healthz` reports `jira: false`. A sign-in already at Atlassian may finish, and token, status and uninstall keep working. A person then sees "overdeck.ai does not offer the Jira sign-in at the moment. Use an API token." in Settings → Tracker Keys → Connect Jira, with the token form below it, and the line at the top of the dashboard offers **Add an API token** (PAN-8217). A machine reads `/healthz` at most every 10 minutes, so its pages can follow that much later; a refused start corrects them at once. Do not remove the Jira secrets to roll back: every connected site would stop, although it could still be disconnected. `tests/integration/services/connect/miniflare-jira.test.ts` runs the whole sequence on real workerd.

## Endpoints

| Method | Path | Auth | Answer |
| --- | --- | --- | --- |
| GET | `/healthz` | none | `{ ok, configured, turn, apns, fcm, linear, slack, jira, googleChat }` (reveals no value; `jira` is whether a new Jira sign-in can start) |
| GET | `/v1/directory` | `Bearer odd_…` device token, or the subprotocol `overdeck.bearer.odd_…` (echoed on the 101); WebSocket upgrade | 101 to the account's Durable Object; 401 / 403 / 426 / 429 / 503 otherwise |
| POST | `/h/<doId>.<secret>` | the secret in the URL | `202 { queued: true }`; `404 { error: "not found" }`, `413`, `403` (free plan), `429` (full or rate-limited) |
| GET | `/i/linear/install?state=<doId>.<nonce>` | the single-use state | `302` to account.overdeck.ai's owner check, with the owner cookie; `400` expired page; `503 { error: "linear_not_configured" }`, or the 503 page without `ACCOUNT_BASE_URL` |
| GET | `/i/linear/owner?code=…&state=…` | the state, the owner cookie and an `odci_` code | `302` to Linear's `scope=read` authorization; otherwise the [owner check outcomes](#owner-check-pan-6957) |
| GET | `/i/linear/identify?code=…&state=…` | the state and the owner cookie (none: `403`, state spent) | `302` to Linear's `actor=app` authorization; `200` cancelled page on `?error=`; `400` expired page; `502` "Linear did not answer" page; `503` |
| GET | `/i/linear/callback?code=…&state=…` | the state and the owner cookie (none: `403`, state spent) | `200` installed page; `200` cancelled page on `?error=`; `400` expired or wrong-workspace page; `502` "Linear did not answer" page; `503` |
| POST | `/i/linear/webhook` | `Linear-Signature` (HMAC-SHA256 of the body) | `200 { ok: true }` or `200 { ignored: true }`; `401 { error: "bad_signature" }` or `{ error: "stale" }`; `400`; `413`; `429` (per Linear workspace); `500 { error: "internal_error" }` so Linear retries; `503` |
| GET | `/i/slack/install?state=<doId>.<nonce>` | the single-use state | `302` to account.overdeck.ai's owner check, with the owner cookie; `400` expired page; `503 { error: "slack_not_configured" }`, or the 503 page without `ACCOUNT_BASE_URL` |
| GET | `/i/slack/owner?code=…&state=…` | the state, the owner cookie and an `odci_` code | `302` to Slack's authorization with the thirteen bot scopes; otherwise the [owner check outcomes](#owner-check-pan-6957) |
| GET | `/i/slack/callback?code=…&state=…` | the state and the owner cookie (none: `403`, state spent) | `200` installed page; `200` cancelled page on `?error=`; `400` expired or organization page; `502` "Slack did not answer" page; `503` |
| POST | `/i/slack/events` | `X-Slack-Signature` (`v0` HMAC-SHA256 of `v0:<timestamp>:<raw body>`) and `X-Slack-Request-Timestamp` (±300 s) | `200 { ok: true }`, `200 { ignored: true }` or `200 { challenge }`; `401 { error: "bad_signature" }` or `{ error: "stale" }`; `400`; `413`; `429` with `Retry-After: 60`; `500 { error: "internal_error" }` so Slack retries; `503` |
| POST | `/i/slack/interactivity` | the same signature, over the raw form body | `200` with an empty body; `401`; `400` (missing or malformed `payload`); `413`; `429`; `500` (Slack shows a failed click); `503` |
| GET | `/i/jira/install?state=<doId>.<nonce>` | the single-use state | `302` to account.overdeck.ai's owner check, with the owner cookie; `400` expired page; `503` paused page (also without `ACCOUNT_BASE_URL`) or `{ error: "jira_not_configured" }` |
| GET | `/i/jira/owner?code=…&state=…` | the state, the owner cookie and an `odci_` code | `302` to Atlassian's authorization; otherwise the [owner check outcomes](#owner-check-pan-6957) |
| GET | `/i/jira/callback?code=…&state=…` | the state and the owner cookie (none: `403`, state spent) | `200` connected page; `200` cancelled page on `?error=`; `400` expired, one-site or missing-access page; `502` not-finished page; `503` |
| GET | `/i/google-chat/install?state=<doId>.<nonce>` | the single-use state | `302` to account.overdeck.ai's owner check, with the owner cookie; `400` expired page; `503 { error: "google_chat_not_configured" }`, or the 503 page without `ACCOUNT_BASE_URL` |
| GET | `/i/google-chat/owner?code=…&state=…` | the state, the owner cookie and an `odci_` code | `302` to Google's consent screen; otherwise the [owner check outcomes](#owner-check-pan-6957) |
| GET | `/i/google-chat/callback?code=…&state=…` | the state and the owner cookie (none: `403`, state spent) | `200` connected page; `200` cancelled page on `?error=`; `400` expired page; `502` "nothing was connected" page; `503` |
| POST | `/i/google-chat/events` | `Bearer` token signed by Google for this address and this app | `200` with a message or `{}` ([answers](#google-chat-pan-7672)); `401 { error: "bad_token" }`; `400 { error: "bad_json" }`; `413`; `500 { error: "internal_error" }` so Google repeats; `503 { error: "unavailable" }` or `{ error: "google_chat_not_configured" }` |
| GET | `https://files.overdeck.ai/f/<id>/<key>` | the key in the URL | PAN-8329, only on this host: `200` the page of a file, which starts the download; `404` "This link has ended"; `429` with `Retry-After: 60`; `503` page |
| GET | `https://files.overdeck.ai/f/<id>/<key>/file` | the key in the URL | `200` the bytes as `application/octet-stream`, always an attachment; else the same pages |

## Account service paths (PAN-4959)

The account page at `https://account.overdeck.ai/account` reads and changes an account's Directory Durable Object through the account Worker's cross-script `DIRECTORY` binding (`docs/ACCOUNT-SERVICE.md`, "Account page"). These are internal DO paths: no public route forwards to them, so only a Durable Object stub reaches them, and the DO trusts every request on them.

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/account-view` | — | `200 { machines: [{ environmentId, label, online, lastSeenAt, serverVersion, deviceId, addedAt, connections: [{ provider, name }], webhooks }], relay: { month, bytesUsed, capBytes, stopped } }`; machines oldest first, `online` true while a registered socket is open, relay for the current UTC month. `addedAt` is the machine's first registration, which a later `hello` keeps. `connections` come from the Directory DO's install index (`integration_installs`, the rows `integration-forget` removes), oldest first, `name` the workspace name; the view calls no install object. `webhooks` counts the machine's inboxes |
| POST | `/remove-machine` | JSON `{ "environmentId" }` (string, 1–64 characters) | `200 { removed: true }`; `400 { error: "bad_request" }`; `404 { error: "unknown_machine" }`. The machine, its approvals, its inbox rows and its held integration events are deleted, every integration install that targets it is uninstalled (PAN-6140; a failed uninstall does not change the answer and is tried again every hour, PAN-7695), every other machine and phone gets the new `directory` frame, and its open socket closes with 4012 (`forgotten`). Nothing is sent to a calling socket, because there is none |
| POST | `/revoke-device` | JSON `{ "deviceId" }` (a string, or `null` for every device of the account) | `200 { closed: <n>, forgotten: <n> }`; `400 { error: "bad_request" }`. First it deletes every client row of that device (of every client, for `null`) and its rows in `client_activities`, `activity_reports` and `held_prefs`, with or without an open socket; `forgotten` is the number of `clients` rows deleted, 0 included (PAN-7699). Then every open socket of that device closes with 4001 (`device revoked`), and `closed` counts them. A socket or upgrade of that device that is already under way writes no row: it is closed with 4001, or answered 401. Machine rows stay. The account Worker calls it when a device or a whole account is revoked (PAN-5701); like the paths above, it is reachable only through the cross-script `DIRECTORY` binding |
| POST | `/delete-account` | — | `200 { deleted: true }`, also when already empty; `503 { error: "uninstall_failed" }` while an integration install could not be uninstalled (PAN-7695). Every integration install of the account is uninstalled (PAN-6140), every machine and phone socket closes with 4001 (`account deleted`), every table in `ACCOUNT_TABLES` is emptied (the schema stays), the alarm is cleared. After a 503 all of this is done too, except that the index rows of the failed installs stay, so the next call tries them again |

Open sockets also re-check their device with `AccountRpc.deviceStatus` every 10 minutes on their next frame (`DEVICE_RECHECK_MS` overrides the interval in tests), as the backstop for a missed `/revoke-device`: a revoked device closes with 4001, a failed check retries after a minute, and a socket with no successful check for 24 hours closes so its reconnect re-verifies the token. The check also runs from the directory's alarm (PAN-6231), so an idle socket (one that only pings, which the runtime answers) is re-checked too. The re-check only closes sockets; it deletes no row, because `revoked` also covers a rotated token and a day of failed checks (PAN-7699).

The page revokes a machine's device token before calling `/remove-machine`, so an offline machine cannot register again on its next `hello`. Account deletion calls `/delete-account` as the `directory` data holder and completes only after a 200, so its hourly job repeats a call that answered 503.

## Plans

The directory plan comes from the account service's entitlement when a device token is verified (`connectPlanOf` in `src/account.ts`), is stored in the Durable Object's `meta` row and is checked through two helpers in `packages/contracts/src/connect.ts`:

| Plan | From the entitlement | Relay (`planAllowsRelay`) | Webhook inbox (`planAllowsInbox`) |
| --- | --- | --- | --- |
| `free` | `plan: 'free'` | no | no |
| `tester` | `plan: 'tester'` (accounts on the operator's list and the owner) | yes | yes |
| `anywhere` | `plan: 'anywhere'`, `relay: false` (a paying subscriber, PAN-4294) | no | yes |
| `anywhere_relay` | `plan: 'anywhere'`, `relay: true` (the relay add-on) | yes | yes |

Any other plan answers 503 `account_service_outdated`.

**Wire rule.** In `welcome` and `welcome-client`, `plan` keeps the released vocabulary `free | tester` (`ConnectWirePlan`): every paid plan is sent as `tester`, because released dashboards turn on the inbox when `plan === 'tester'`. The exact plan travels in the optional `tier` field. Relay use always follows `relayAllowed`, so a wire `tester` never grants the relay by itself. Deploy this Worker before the account service sells anything (`docs/ACCOUNT-SERVICE.md` "Deploy", Billing).

## Limits

- **Machines:** a `free` account holds at most 3 (`hello` for a fourth environment id → `error machine_limit` with `FREE_MACHINE_LIMIT_MESSAGE`, close 4009). `tester`, `anywhere` and `anywhere_relay` have no limit. When a subscription lapses the plan becomes `free`: machines already registered keep their rows, and only new machines past 3 are refused.
- **Phones (clients):** by default at most 5 per account on every plan, which bounds abuse of one account (`hello-client` for a sixth `clientId` → `error client_limit` "This account already has 5 phones. Sign out in the app on one of them, or revoke one on your account page: account.overdeck.ai/account", close 4013). Phones never count against the machine limit. One socket per phone (a newer one closes the older with 4011); `forget-client` deletes the phone and closes with 4012.
- **Connectors (clients):** at most 10 per account on every plan (`hello-client` with `platform: node` for an eleventh `clientId` → `error client_limit` "This account already has 10 Overdeck connectors. Revoke one on your account page: account.overdeck.ai/account", close 4013). Connectors never count against the machine or phone limit.
- **Sockets:** one per machine; a newer socket for the same machine closes the older with 4011. `forget` removes only the sending machine and closes it with 4012; a `forget` naming another machine gets a `bad_frame` error and changes nothing (PAN-5888). The account page's **Remove** removes another machine. `ping`/`pong` is a runtime auto-response, so an idle socket never wakes the object.
- **Approvals:** 1 pending request per requesting machine, 5 per account, 10-minute expiry.
- **Relay:** 50 GB (`RELAY_MONTHLY_CAP_BYTES`) per account per UTC calendar month; each `relay-usage` report (from a machine or a phone) broadcasts the month's `relay-status` to every machine and phone, the report that reaches the cap broadcasts `relay-status { stopped: true }`, and later credential requests answer `relay_cap_reached`.
- **Inbox:** bodies up to 256 KiB, 200 pending events per inbox, 64 MiB of sealed bytes per account, 120 events per minute per inbox (`INBOX_LIMIT`), 24-hour hold.
- **Connects:** 30 directory upgrades per minute per device (`CONNECT_LIMIT`).
- **Messages (PAN-8155):** 1,500 directory messages per minute per device (`FRAME_LIMIT`, key `device:<deviceId>`). Over it the socket closes with 1008 `too many messages`, and the client reconnects on its backoff. The check runs beside the message and never delays it, so messages keep their order.
- **Push:** 30 pushes per account per UTC minute (`rate_limited` after that).
- **Prefs relay (PAN-5022):** boxes up to 2,048 characters (`PREFS_BOX_MAX_CHARS`), 60 `prefs-store` frames per account per UTC minute (`PREFS_STORE_RATE_PER_MINUTE`, meta row `prefs_window`; `rate_limited` after that), one held row per phone and machine with no time limit.
- **Live Activity:** 60 pushes per account per UTC minute (`ACTIVITY_PUSH_RATE_PER_MINUTE`), counted apart from alert pushes; a push over the limit is logged `rate_limited` and skipped.
- **Integrations (PAN-6140):** webhook bodies up to 256 KiB (`INTEGRATION_BODY_MAX_BYTES`), 500 held events and 32 MiB of sealed bytes per account (`INTEGRATION_MAX_PENDING`, `INTEGRATION_MAX_SEALED_BYTES`), 24-hour hold (`INTEGRATION_HOLD_MS`), 120 webhook requests per minute per Linear workspace (`INTEGRATION_LIMIT`, key `organizationId`), 120 per minute per Slack workspace for mentions, direct messages and clicks (key `slack:<team>`) and another 120 for thread replies (key `slack-thread:<team>`), 120 per minute per person who writes in Google Chat (key `google-chat:<person id>`), 120 Google Chat calls per minute per connection (key `google-chat-call:<person id>`, PAN-7717), the Google Chat message limits of `INTEGRATION_CHAT_LIMITS`, 30 days and 5,000 bound threads per Slack workspace, 200 allowlisted users per install besides the installer (`INTEGRATION_ALLOWLIST_MAX`), install links valid 15 minutes, and 100 files behind download links per Google Chat connection, each for 7 days (PAN-8329).

## Configuration

| Name | Kind | Purpose |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | var | `https://connect.overdeck.ai`; the base of inbox URLs. Without it every route but `/healthz` answers 503. |
| `FILES_BASE_URL` | var | PAN-8329: `https://files.overdeck.ai`, a custom domain of this Worker for the files behind download links. It must be an `https:` origin like `ACCOUNT_BASE_URL`, else it counts as unset. Unset: `upload` and the post of a file answer `upstream_unavailable`, and nothing is stored. |
| `STUN_URLS` | var | Comma-separated STUN URLs for `direct` routes (`stun:stun.cloudflare.com:3478`). |
| `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` | secrets | Cloudflare Realtime TURN key. Unset: no relay (`turn_unavailable`), `/healthz` reports `turn: false`. |
| `RELAY_CAP_BYTES` | optional var | Positive integer overriding the 50 GB cap, for staging tests only. |
| `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` | secrets | APNs auth key (`.p8` PEM; literal `\n` sequences become newlines), its key id and the Apple team id. Unset: iOS pushes answer `delivery_failed`, `/healthz` reports `apns: false`. |
| `FCM_SERVICE_ACCOUNT_JSON`, `FCM_PROJECT_ID` | secrets | Firebase service-account JSON (needs `client_email` and `private_key`) and project id. Unset: Android pushes answer `delivery_failed`, `/healthz` reports `fcm: false`. |
| `DIRECTORY` | Durable Object binding | `AccountDirectory`, migration `v1` (`new_sqlite_classes`). |
| `ACCOUNT` | service binding | `overdeck-account`, entrypoint `AccountRpc`. |
| `INBOX_LIMIT`, `CONNECT_LIMIT` | rate limits | namespaces `1101` (120 / 60 s) and `1102` (30 / 60 s). |
| `FRAME_LIMIT` | rate limit | namespace `1104` (1,500 / 60 s), keyed by `device:<deviceId>` (PAN-8155). |
| `INSTALLS` | Durable Object binding | `IntegrationInstall`, migration `v2` (`new_sqlite_classes`); one per Linear or Slack workspace (PAN-6140, PAN-6141), one per Jira sign-in (PAN-6924), one per Google Chat connection and route (PAN-7672), and one per file behind a download link (PAN-8329). |
| `INTEGRATION_LIMIT` | rate limit | namespace `1103` (120 / 60 s), keyed by the Linear webhook's `organizationId`, or by `slack:<team>` and `slack-thread:<team>` for Slack (PAN-6141), or by `google-chat:<person id>` for events (PAN-7672) and `google-chat-call:<person id>` for a machine's calls (PAN-7717), `google-chat-react:<person id>` for its reactions (PAN-8485), and by `google-chat-shared-file:<object id>` for a download link (PAN-8329). |
| `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET` | secrets | The Linear OAuth app's client id and secret and its webhook signing secret. |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` | secrets | PAN-6141: the Slack app's client id and secret and its request signing secret. Unset (any of these or `INTEGRATION_TOKEN_KEYS`): `/i/slack/*` answers 503 `slack_not_configured`, Slack frames answer `integration_not_configured`, `/healthz` reports `slack: false`. |
| `JIRA_CLIENT_ID`, `JIRA_CLIENT_SECRET` | secrets | PAN-6924: the Atlassian app's client id and secret. Unset (either, or `INTEGRATION_TOKEN_KEYS`, or a `PUBLIC_BASE_URL` that is not `https:`): `/i/jira/*` answers 503 `jira_not_configured`, Jira sign-in and token frames answer `integration_not_configured`, `/healthz` reports `jira: false`. |
| `GOOGLE_CHAT_PROJECT_NUMBER`, `GOOGLE_CHAT_CLIENT_ID`, `GOOGLE_CHAT_CLIENT_SECRET`, `GOOGLE_CHAT_SERVICE_ACCOUNT_JSON` | secrets | PAN-7672: the number of the Google Cloud project that owns the Chat app, and the client id and secret of its web sign-in. PAN-7717: the JSON key of the service account the app posts with. It reaches the spaces of every customer, so it is only ever a Worker secret. Unset (any), or a key that is not JSON with `client_email` and `private_key`: `/i/google-chat/*` answers 503 `google_chat_not_configured`, Google Chat frames answer `integration_not_configured`, `/healthz` reports `googleChat: false`. |
| `ACCOUNT_BASE_URL` | var | PAN-6957: `https://account.overdeck.ai`, where every install link passes the [owner check](#owner-check-pan-6957). It must be an `https:` origin with no path, query, fragment or credentials, else it counts as unset. Unset: `integration-install-start` answers `integration_not_configured`, `/i/linear/install`, `/i/slack/install` and `/i/google-chat/install` answer a 503 page after the state check, and Jira reads as paused (`/healthz` reports `jira: false`). Tokens, lists, allowlists and uninstalls of existing installs keep working. |
| `JIRA_INSTALLS_PAUSED` | var | PAN-6924: any non-empty value stops new Jira sign-ins; existing ones keep working. |
| `INTEGRATION_TOKEN_KEYS` | secret | `<id>:<base64 of 32 bytes>[,<id>:<base64>…]`; ids are 1–16 of `[a-z0-9]`, unique. The first key encrypts, every key decrypts; rotate by putting a new key first and keeping the old one until every install has refreshed its tokens once (a refresh stores both tokens under the first key; a read re-encrypts only the access token). Any malformed entry disables the intake. Unset (any of the four Linear secrets): `/i/linear/*` answers 503, Linear frames answer `integration_not_configured`, `/healthz` reports `linear: false`. Slack and Jira share the key set. |

A machine points at a self-hosted copy with `anywhere.directory_url` in its `config.yaml` (`https:`, or `http:` to a loopback host).

## Local development

```bash
cd services/connect
cp .dev.vars.example .dev.vars        # leave the TURN or push values empty to run without the relay or push
npx wrangler dev --local              # binds 127.0.0.1:8787
npm run build:dry                     # bundle with no credentials and no upload
```

`wrangler dev` needs the account Worker running too for the `ACCOUNT` binding; the tests stub it instead: `npx vitest run tests/unit/services/connect/ tests/integration/services/connect/`. The end-to-end check is `node scripts/anywhere/directory-smoke.mjs` after `npm run build` (see `docs/ANYWHERE-ARCHITECTURE.md`, "Running the directory smoke").

## Deploy

The agent runs these commands for a rollout the operator approved; the operator does not deploy (operator decision, 2026-12-21, [PAN-6928](https://github.com/eltmon/overdeck/issues/6928)). Before a deploy, record the read-only preflight: `npx wrangler deployments status`, the pending account migrations (`npx wrangler d1 migrations list overdeck-account --remote`) and the commits since each Worker's last code upload. Pass `--message` naming the issue and the main sha. Secret values always come from a secret request or are piped to `wrangler secret put` on stdin, never printed. The custom-domain route in `wrangler.jsonc` creates the `connect.overdeck.ai` DNS record on first deploy.

An older deployed directory refuses `hello-client` with `platform: node` as `bad_frame` (it predates PAN-4927 D-18), so this deploy must land before any `@overdeck/core` release ships the connector (PAN-4927 CP-5).

1. `npm run build:dry` in `services/connect` exits 0.
2. Deploy `services/account` first (`docs/ACCOUNT-SERVICE.md`, "Deploy"); the `ACCOUNT` binding needs `overdeck-account` with its `AccountRpc` entrypoint returning `entitlement`, or every directory socket answers `account_service_outdated`.
3. Reuse the share service's Realtime TURN key, or create one in the Cloudflare dashboard (Realtime → TURN Server). An account without Realtime must first add the Realtime subscription, which needs a payment method (1,000 GB a month free, then billed per GB).
4. `cd services/connect && npx wrangler secret put TURN_KEY_ID`, then `npx wrangler secret put TURN_KEY_API_TOKEN`.
5. `npx wrangler secret put` for each of the five push secrets (`APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `FCM_SERVICE_ACCOUNT_JSON`, `FCM_PROJECT_ID`; values from the operator checklist in `apps/mobile/RELEASE.md`; `FCM_PROJECT_ID` is `project_info.project_id` of `apps/mobile/android/app/google-services.json`). `/healthz` then reports `apns: true, fcm: true`. `apns: true` means the values are present and parse; only a delivered push proves Apple accepts the key.
6. Linear app (PAN-6140): `npx wrangler secret put` for `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET` and `INTEGRATION_TOKEN_KEYS` (format in "Configuration"; generate the value with `printf 'k1:%s' "$(openssl rand -base64 32)"` and keep it, because rotation needs the old key). An agent may set these with values from a secret request or from Linear's copy buttons piped to `wrangler secret put` on stdin, never printed (D-6140-17). On the Linear app (Settings → API → OAuth applications), register both redirect URIs, `https://connect.overdeck.ai/i/linear/identify` and `https://connect.overdeck.ai/i/linear/callback`, turn on **Webhooks** with the webhook URL `https://connect.overdeck.ai/i/linear/webhook`, and enable exactly two categories: **Agent session events** (under App events) and **OAuth authorization events** (under Authorization events; it delivers `OAuthApp` `revoked`). `/healthz` then reports `linear: true`, and `node scripts/anywhere/linear-live-check.mjs health --webhook-secret-file <file>` exits 0 (a new secret can take a minute to reach every Worker instance). The full live check is [LINEAR-AGENT-LIVE-CHECK.md](LINEAR-AGENT-LIVE-CHECK.md). **Public** ("Allow this application to be installed by other workspaces") is on since 2026-12-28 ([PAN-6619](https://github.com/eltmon/overdeck/issues/6619)); turning it on, again or on a new app, needs the operator's yes.
7. Slack app (PAN-6141). The app is `A0D0HGG72BD`. The free Slack workspace `Overdeck` (`T0D1J3YBN8G`) owns it, and Slack cannot move an app to another workspace later (PAN-6604). To register it again, keep this order:
   1. Create the app at api.slack.com from a manifest with only the `display_information` and `settings` flags of [`services/connect/slack-app-manifest.json`](../services/connect/slack-app-manifest.json). With the full manifest Slack offers only **Create and Install**, and Slack's own install skips our callback, so overdeck.ai would hold no token.
   2. Run `npx wrangler secret put` for `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_SIGNING_SECRET` with values from a secret request; an agent may do this. The app shares `INTEGRATION_TOKEN_KEYS` with Linear. The secrets take effect at once, so `/healthz` reports `slack: true` without a deploy. Step 8's deploy comes first only if the running Worker lacks the Slack code.
   3. When `node scripts/anywhere/slack-live-check.mjs health --signing-secret-file <file>` exits 0, save the full manifest and press **Click here to verify** for the events URL; saving alone leaves it unverified. Slack checks that URL with a signed `url_verification`, which only a Worker with the signing secret can answer.
   4. Export the manifest and compare it with the file (Slack leaves out `_metadata` and adds a few flags of its own, all `false`): thirteen bot scopes, seven events, the redirect URL `https://connect.overdeck.ai/i/slack/callback`, both Request URLs; organization deploy, Socket Mode and token rotation off. Leave token rotation off: once on, Slack cannot turn it off.

   Until **Manage distribution** is on, only the owning workspace can install the app. Turn it on only after every live check has passed and the operator has agreed (PAN-7675). To switch Slack off, first uninstall the app from its workspaces (`pan integrations uninstall --provider slack`), then run `npx wrangler secret delete SLACK_SIGNING_SECRET`: `/i/slack/*` answers 503 again.
   To check the app against the real Slack, follow [SLACK-LIVE-CHECK.md](SLACK-LIVE-CHECK.md).
8. `npx wrangler deploy` (uploads the Worker, creates the `AccountDirectory` Durable Object from migration `v1` and `IntegrationInstall` from `v2`, binds `ACCOUNT` and the three rate limiters, and registers `connect.overdeck.ai`). On an existing deployment, deploy this Worker **before** `overdeck-account` whenever the account Worker starts calling new internal paths (PAN-4959 added `/account-view`, `/remove-machine` and `/delete-account`). The device-environment binding (PAN-5700) is the exception: deploy `overdeck-account` **first**, after its read-only preflight (`docs/ACCOUNT-SERVICE.md`, "Device environments"), and roll back this Worker first. Either order keeps the directory available, because this Worker applies the binding only when the account Worker reports environment ids. On a brand-new environment the two bindings point at each other: if the first `overdeck-account` deploy refuses its `DIRECTORY` binding because `overdeck-connect` does not exist yet, deploy it once with the `durable_objects` block commented out, deploy this Worker, then restore the block and deploy `overdeck-account` again.
9. Smoke test: `node scripts/anywhere/smoke-hosted.mjs` exits 0 (both Workers' `/healthz`, plus one account device-code start), and on a signed-in machine `pan machines directory` lists it `online` within a minute.
10. Run the two live checks of D-2356-21 on real machines: two machines on different networks without Tailscale link by approval and reach each other over `rtc://`; with UDP blocked on both, a relay-plan account links over `rtc+turn://` and the card shows **Using relay**. To block UDP, run these rules with both `iptables` and `ip6tables`; they drop all UDP except DNS on port 53: `-A OUTPUT -p udp --dport 53 -j ACCEPT`, `-A INPUT -p udp --sport 53 -j ACCEPT`, `-A OUTPUT -p udp -j DROP`, `-A INPUT -p udp -j DROP`. Start the server with `DEBUG=werift*`. When the relay picks the right TURN URL, its `iceOptions` log line shows `turnTransport: 'tls'` and port 443.
11. Rollback: `npx wrangler rollback` returns to the previous Worker version.
12. The owner check (PAN-6957), with the Jira rollout: first apply the account D1 migrations (`0013` and `0014`) (`npx wrangler d1 migrations apply overdeck-account --remote`), then deploy `overdeck-account`, then deploy this Worker. If this Worker went first, its install links would redirect to `/auth/connect-install`, which the older account Worker does not have.
13. Deleting the records of revoked clients (PAN-7699): this Worker and `overdeck-account` change together, after a D1 migration. Follow `docs/ACCOUNT-SERVICE.md`, "Deploy", "Deleting the records of revoked clients (PAN-7699)".
14. Google Chat app (PAN-7672, rolled out in [PAN-7721](https://github.com/eltmon/overdeck/issues/7721)): deploy `overdeck-account` **first**, because an older one refuses `/i/google-chat/owner` and every sign-in link then ends on its 400 page. Then `npx wrangler secret put` for `GOOGLE_CHAT_PROJECT_NUMBER`, `GOOGLE_CHAT_CLIENT_ID`, `GOOGLE_CHAT_CLIENT_SECRET` and `GOOGLE_CHAT_SERVICE_ACCOUNT_JSON` (PAN-7717: create a JSON key for a service account of the Chat app's project, paste the file's content, then delete the file), and deploy this Worker. In the Google Cloud project, the sign-in client's redirect URI is `https://connect.overdeck.ai/i/google-chat/callback` and the Chat app's endpoint is `https://connect.overdeck.ai/i/google-chat/events`. `/healthz` then reports `googleChat: true`. What the rollout of 2026-12-29 needed on top (pages, values and results: [GOOGLE-CHAT-LIVE-CHECK.md](GOOGLE-CHAT-LIVE-CHECK.md)):
    - Publish the privacy text with the Google Chat section before the first secret. `node scripts/render-legal.mjs --check https://overdeck.ai/privacy` prints `ok`.
    - Deploy both Workers without the four secrets first. `npx tsx scripts/anywhere/google-chat-live-check.ts health --expect dark` exits 0. If this Worker already has the code, the secrets alone switch the app on, without a deploy.
    - Set the four values in one request with `npx wrangler secret bulk`, so that the Worker restarts once. Then `health --expect live` exits 0.
    - In the Chat app, turn "Log errors to Logging" off, because error logs can hold message data.
    - An organization made since May 2024 forbids service account keys. An Organization Policy Administrator turns the two key rules off for the one key and on again. A project of a personal Google account has no such rule.
    - Sign-in "Internal" needs a Workspace, and Google then refuses everybody outside it. With "External", Google lets anybody sign in, and only overdeck.ai's own account check stands in front.
    - To switch the app off: `npx wrangler secret delete GOOGLE_CHAT_CLIENT_ID`. The other three values can stay, and setting this one again switches the app back on.

### Files of chat messages: rollout (PAN-7891)

The Flywheel, or the conversation that merges, does this after the merge, in this order. The issue stays open until step 6. **Make no stable release between the merge and step 3:** its To approve page and its changelog would promise files that the deployed Worker does not name yet.

1. **The operator's yes to the privacy text.** The pull request quotes every changed block. Set the date at the top of `docs/legal/privacy.md` to the day of publication, and publish the page as [`docs/legal/EVIDENCE.md`](legal/EVIDENCE.md) says. Nothing below happens before that.
2. **Slack app setting.** Add `files:read` to the bot scopes of the app `A0D0HGG72BD`, and compare the exported manifest with the file as in step 7 of the list above. This comes before the Worker: when the Worker asks for a scope that the app does not have, every new install fails.
3. **Deploy this Worker** (`npx wrangler deploy`). It needs no new secret; the tickets use `INTEGRATION_TOKEN_KEYS`. Without that secret the files of Google Chat are named and cannot be loaded.
4. **`pan reload`.** An older dashboard works with the new Worker as before. If a dashboard was reloaded earlier, its line about Install Slack helps only from now on; pressing it before does no harm.
5. **Live checks.** Google Chat: a mention with a picture above 1 MB and a PDF; a file from Google Drive, which the thread names; and a picture of a second person through To approve. Slack: a mention with a picture before **Install Slack** is pressed again, which the thread names, and after it, which arrives. If a mention in Slack brings no files at all, open an issue for it.
6. **Changelog entry.** Add `changelog.d/pan-7891.md` with the text of the pull request, and close the issue.

To go back, `npx wrangler rollback`: the older Worker counts files, and the thread says that they were not passed on. The scope can stay in the Slack app.

### Files with an answer: rollout (PAN-8250)

Short text files in Google Chat need only `pan reload` and no new Worker. Other files there have [their own list](#files-as-download-links-rollout-pan-8329). The rest of this list is about Slack.

The Worker with PAN-8250 asks Slack for `files:write`. The published privacy policy says since 0.104.1 that the bot has that right (P164 and P165). **A merge is not the operator's yes to a deploy.** After the merge, every deploy of this Worker from `main` ships it, also one for another ticket. So nobody deploys it from `main` before step 5 of [the list of the release after 0.104.1](#release-after-01041-page-and-worker-together-pan-8402). The Flywheel, or the conversation that merges, does this in order:

1. **The operator's yes and the order** stand in [the list of the release after 0.104.1](#release-after-01041-page-and-worker-together-pan-8402).
2. **Slack app setting.** `files:write` stands in the bot scopes of the app `A0D0HGG72BD` since 2026-12-31. It comes before the Worker: when the Worker asks for a scope that the app does not have, every new install fails.
3. **Deploy this Worker** when that list says so, then `pan reload`. It needs no new secret.
4. **Live check** in a Slack test channel, at the first installation ([PAN-7675](https://github.com/eltmon/overdeck/issues/7675)): a patch and a picture through To approve, and a `.env` that the card refuses. In Google Chat the first real patch is the check: the person who gets it compares it with the file, tabs and spaces at the end of a line included.

To go back, `npx wrangler rollback`. The scope can stay in the Slack app.

### Files as download links: rollout (PAN-8329)

The live Worker is from 2026-12-30 and does not have PAN-8250, so this deploy ships that too. **A merge is not the operator's yes to a deploy.** The privacy words are approved since 2026-12-31 (answer `od-d03e0447`), and the deploy since 2027-01-01 (answer `od-df1e02d4`). The Flywheel, or the conversation that merges, does this in order:

1. **What the [list of PAN-8250](#files-with-an-answer-rollout-pan-8250) asks for:** the Slack app has `files:write`. The operator's yes and the order stand in [the list of the release after 0.104.1](#release-after-01041-page-and-worker-together-pan-8402).
2. **The privacy page** goes online as that list says. It has P154, P158, P161 and P168 to P170.
3. **Deploy this Worker** when that list says so. The deploy also creates files.overdeck.ai and needs no new secret. `https://files.overdeck.ai/f/a/b` must show "This link has ended", and `https://connect.overdeck.ai/f/a/b` must answer 404 as JSON. Then `pan reload`.
4. **Live check** in a test space only: a picture, a PDF, an archive and a text file above 25 KB, on a computer and on a phone, one of them in a browser without any sign-in. A `.env` stays refused. When a browser does not start the download by itself, the Download link on the page is enough. If a conversation says that Google Chat refused files in this place, the machine still remembers a trial from before PAN-8329; that ends 7 days after the trial.

To go back, `npx wrangler rollback`. Cloudflare says that it "applies to your Worker's routes and domains". Check that files.overdeck.ai does not answer any more. If it does, remove that domain from the Worker in the Cloudflare dashboard, because the older Worker would serve its own paths there. The older Worker answers no upload, and the card says so. It has no alarm for stored files, so they stay encrypted, and out of reach, until a newer Worker runs again.

### Reactions: rollout (PAN-8485)

The reactions on GitHub, Telegram, Discord, Feishu and Lark are on the machine and arrive with `pan reload` or a release. This list is about Slack. The Worker with PAN-8485 asks Slack for `reactions:write`, and the published privacy policy does not name reactions yet. **A merge is not the operator's yes to a deploy.** After the merge, every deploy of this Worker from `main` ships it, also one for another ticket. So until step 1 is done nobody deploys it from `main`. The Flywheel, or the conversation that merges, does this in order, and all of it before the release, because its changelog promises the reactions in Slack:

1. **The operator's yes** to the changed words of `docs/legal/privacy.md` (P58, P69, P161 and P174) and to the deploy of this Worker. Ask in one question with what step 2 of [the release after 0.104.1](#release-after-01041-page-and-worker-together-pan-8402) asks.
2. **Slack app setting.** Add `reactions:write` to the bot scopes of the app `A0D0HGG72BD`, and compare them with `services/connect/slack-app-manifest.json`. This comes before the Worker: when the Worker asks for a scope that the app does not have, every new install fails.
3. **The page, then this Worker**, by the rules of [the release after 0.104.1](#release-after-01041-page-and-worker-together-pan-8402), with one difference: the page goes online before the Worker and before the release, because the Worker asks for a right that only the new page names. The Worker needs no new secret.
4. **Live look.** Press Install Slack again for a test workspace. Mention Overdeck there while its conversation works on something else: 👀 comes at once, and 👍 when the conversation reads the message. Settings then has no sentence about 👀 and 👍 for that workspace.

A dashboard from `main` can show that sentence before step 3. Installing again then does not help yet, because the old Worker does not ask for the right.

To go back, `npx wrangler rollback`. The scope can stay in the Slack app.

### Release after 0.104.1: page and Worker together (PAN-8402)

On 2027-01-01 the operator chose "Words and deploy" (answer `od-df1e02d4`, [PAN-8402](https://github.com/eltmon/overdeck/issues/8402)): the words of the privacy page, and on the day of the release the missing account migrations and then this Worker from commit `8aa501a87861f53643233d2533f44f6eca7d3b8d`. That deploy carries PAN-8329, PAN-8250, PAN-7695 and the connect part of PAN-8156. It is no yes to a deploy of `overdeck-account`, to billing, or to another commit. **Until step 5 nobody deploys this Worker from `main`.** The Flywheel, or the conversation that releases, does this in order:

1. **The release is ready.** PAN-8316 and PAN-8321 are both in it, and the operator did one real Google sign-in on Windows.
2. **The Worker code is the approved one.** `git diff --stat 8aa501a87861f53643233d2533f44f6eca7d3b8d..<release commit> -- services/connect packages/contracts` prints nothing. Otherwise ask the operator again. Since PAN-8316, merged on 2027-01-01, it prints files of `packages/contracts` (`index.ts`, `managed-bot-rooms.ts`, `start-account.ts`, `start-wait.ts`, `telemetry.ts`). `services/connect` imports none of them; say that in the question. PAN-7696, also merged that day, changed `services/connect` and the words of P44, P57 and P156, which the operator has not approved. PAN-7697 also changes `services/connect`, `packages/contracts` (`connect.ts`) and the words of P43, P47, P56 and P65, which are not approved either. So does PAN-8485, with the words of P58, P69, P161 and P174 and [a list of its own](#reactions-rollout-pan-8485). Ask for all of it in one question: yes to those words and a newer commit of this Worker, or the approved commit and the old words of these eleven blocks on the page.
3. **Every later merge has an answer.** Each merge after the ones in "What changed since 0.104.1" of [`docs/legal/EVIDENCE.md`](legal/EVIDENCE.md), up to the release commit, gets a row by the rule in "How to change a text". A "yes" without approved words stops the release.
4. **The date.** P1 of `docs/legal/privacy.md` has the day of the release, on `main` and in the draft pull request in `eltmon/overdeck-landing`, which is [pull request 53](https://github.com/eltmon/overdeck-landing/pull/53). Render that page again from the `docs/legal/privacy.md` of the release commit (`node scripts/render-legal.mjs docs/legal/privacy.md`), because PAN-8422 changed P185. A release without PAN-8422 must not publish those words.
5. **The migrations, then this Worker.** Record the read-only preflight of [Deploy](#deploy). In `services/account` run `npx wrangler d1 migrations apply overdeck-account --remote`; on 2027-01-01 only `0017_billing_end_and_health.sql` was missing. Do not deploy `overdeck-account`, and billing stays off. Then run `npx wrangler deploy` in `services/connect` of a checkout at the approved commit, with `--message` naming the issue and that commit.
6. **The release, then the page.** After the release, merge pull request 53 in `eltmon/overdeck-landing`, rendered as step 4 says. `node scripts/render-legal.mjs --check https://overdeck.ai/privacy docs/legal/privacy.md` must print `ok`. Then do the checks of the two lists above.

### Quoted messages: rollout (PAN-8023)

The Worker with PAN-8023 forwards the name of the quoted writer, which the published privacy policy does not say yet. After the merge, **every** deploy of this Worker from `main` ships that, also one for another ticket. So until the operator's yes in step 1 nobody deploys it from `main`. The Flywheel, or the conversation that merges, does this in order:

1. **The operator's yes to the privacy text.** The pull request quotes every changed block: P50, P59, P147, P149, P162 and P167.
2. **`pan reload`.** This may come before step 1. A dashboard with PAN-8023 works with the older Worker: the quoted text arrives, and the prompt and the card say that its writer is not known.
3. **Publish the page.** Set the date at the top of `docs/legal/privacy.md` to the day of publication, and publish it as [`docs/legal/EVIDENCE.md`](legal/EVIDENCE.md) says.
4. **Deploy this Worker** (`npx wrangler deploy`). It needs no new secret.
5. **Four live checks** in a connected place:
   - The owner quotes a message in Google Chat: the conversation gets its text and its writer, and the answer begins with `… quoted …`.
   - Somebody else quotes one: the card in To approve shows the text and the writer, and the conversation gets both only after the yes.
   - The owner forwards or quotes a message from another space: the answer says that the quote was not passed on.
   - The owner shares a message in Slack and mentions Overdeck: the conversation gets its text. Then correct "Not confirmed with a live event" [above](#a-shared-message-in-slack-pan-8023). If nothing arrives, open an issue with the field names of the event, without its content.

To go back, `npx wrangler rollback`: the text of a quote still arrives, without its writer.

### Delivered messages without a line: rollout (PAN-8000)

A Worker with PAN-8000 posts nothing for a delivered Google Chat or Slack message, and a dashboard without it says nothing at a start. So the dashboards go first. After the merge, **every** deploy of this Worker from `main` ships the silent Worker, also one for another ticket. The Flywheel, or the conversation that merges, does this in order:

1. **The operator's yes** to the deploy. The privacy text stays as it is.
2. **Every machine that receives messages runs the new dashboard**: from a release, or in a source checkout by `pan reload`. Until then nobody deploys this Worker from `main`.
3. **Deploy this Worker** (`npx wrangler deploy`). It needs no new secret.
4. **Live check.** A mention in Google Chat shows no "not responding", and the next thing in the thread is the answer: since PAN-8484 no dashboard says that work began. A mention in Slack gets no "Sent to" either. If Google does show "not responding", `forwarded` in `google-chat-routes.ts` answers "Overdeck got your message. The answer comes here." instead, and the Worker is deployed again.
5. **Changelog entry** of the Worker's part, with the text of the pull request.

To go back, `npx wrangler rollback`.

### No texts of the normal course: rollout (PAN-8484)

Two things come from this Worker: the call `delete` of Google Chat, and the first thought of a Linear session, which is ephemeral now. Everything else is on the machine and arrives with `pan reload` or a release. **The order does not matter.** A new dashboard with the older Worker asks for `delete`, gets an error or no answer, and leaves the line. An older dashboard with the new Worker never asks. The Flywheel, or the conversation that merges, does this from `main` after the merge:

1. **The operator's yes** to the deploy. The privacy text stays as it is: the Worker stores nothing new.
2. **Deploy this Worker** (`npx wrangler deploy` in `services/connect`). It needs no new secret, scope or migration. But `main` also has PAN-8485, whose Worker asks Slack for a new right. So do steps 1 to 3 of [its list](#reactions-rollout-pan-8485) first, or every new install in Slack fails.
3. **Live check in Google Chat.** Somebody else writes a message that waits, and the owner approves it. Look whether the line is gone or became a note that a message was deleted. If a note stays, write that into `configuration/google-chat.mdx`; the code stays as it is.
4. **Live check in Linear.** Delegate an issue: the session shows "Overdeck got your message. The answer comes here." at first, and not any more once the agent works.

To go back, `npx wrangler rollback`. Lines in Google Chat then stay after an approval, and nothing is posted in their place.

### The welcome names the list: rollout (PAN-8019)

Only the welcome comes from this Worker. The quoted message, the "How to ask here" text and the line below an answer are on the machine, and arrive with `pan reload` or a release. The Flywheel, or the conversation that merges, does this in order:

1. **The operator's yes** to the deploy. The privacy text stays as it is: it names quoted messages already.
2. **Deploy this Worker alone** (`npx wrangler deploy` in `services/connect`). It needs no new secret.
3. **Live check.** Add Overdeck to a test space and read the welcome. Then, in a connected space, send a typed name, which brings nothing. Quote that message and send a mention alone; the answer comes. **Checkpoint:** if a mention without words brings nothing, the texts stay as they are, because "please answer this" works either way.
4. **Changelog entry** of the welcome, with the text of the pull request.

To go back, `npx wrangler rollback`.

### Jira rollout checklist (PAN-6924)

Tracked in [PAN-6928](https://github.com/eltmon/overdeck/issues/6928). Record the build, the date, sanitized results and the review status there. The code is inactive until step 3. The check tool for every step is `scripts/anywhere/jira-live-check.mjs`; [JIRA-SIGN-IN-LIVE-CHECK.md](JIRA-SIGN-IN-LIVE-CHECK.md) is the runbook.

1. **Before any deploy**, with a private development app at developer.atlassian.com, settle what Atlassian's docs leave open. With one Atlassian account, connect two sites, then connect the same site from two machines, and refresh every grant twice, with `jira-live-check.mjs consent`, `resources` and `refresh`. Each consent must return exactly one site, and no refresh may break another grant. If either fails, stop: the store must change to one install per Atlassian account per machine with a site list (PRD D-3).
2. Register the production OAuth 2.0 (3LO) app under Overdeck. Set **resource-level** consent, the Jira scopes `read:jira-work`, `write:jira-work` and `read:jira-user` (`offline_access` is asked for in the link), and exactly one callback: `https://connect.overdeck.ai/i/jira/callback`. No admin or webhook scopes.
3. `npx wrangler secret put` for `JIRA_CLIENT_ID` and `JIRA_CLIENT_SECRET` (values from a secret request; `INTEGRATION_TOKEN_KEYS` is shared). On a Worker that predates PAN-6924 the puts are harmless: each creates a version of the old code, which ignores them. To deploy before sharing is possible, first set `JIRA_INSTALLS_PAUSED` (a secret works like the var). Then deploy (step 12's order). `/healthz` reports `jira: true`, or `jira: false` while paused.
4. After the deploy, run `node scripts/anywhere/jira-live-check.mjs health` (three `ok` lines once unpaused) and `node scripts/anywhere/linear-live-check.mjs health`.
5. Deploy a connect Worker built from a commit that has [PAN-6978](https://github.com/eltmon/overdeck/issues/6978) (store nothing instead of reporting), before removing `JIRA_INSTALLS_PAUSED` or enabling sharing.
6. Connect a test site and check the registered callback before you enable sharing.
7. Enable sharing. From a free overdeck.ai account outside the publisher's organization, with two people on one test site and one person on a second site: read, create, comment, transition and link a disposable issue with `jira-live-check.mjs exercise`.
8. Check renewal, revoke one grant at Atlassian, reconnect it and disconnect it. The other person's connection must keep working.
9. Submit the app for Atlassian review. Until it is approved, describe the unreviewed-app warning accurately in the user docs. (2026-12-21: the console offers no review for an OAuth 2.0 (3LO) app.)
10. Add the changelog entry, and only then announce it.

If a step fails after the deploy, set `JIRA_INSTALLS_PAUSED` (a secret put takes effect without a deploy). Turn Jira on again with `npx wrangler secret delete JIRA_INSTALLS_PAUSED`.

Results so far are posted on [PAN-6928](https://github.com/eltmon/overdeck/issues/6928): steps 2, 3 and 4 are done and both Workers are deployed with sign-in paused; steps 1 and 6-8 were skipped by the operator's choice. [PAN-6978](https://github.com/eltmon/overdeck/issues/6978) (Atlassian's personal-data duty) is answered by storing no name, account id or account id hash instead of building the reporting loop; its deploy (step 5) is pending. Sharing also waits on a privacy policy page ([eltmon/overdeck-landing#18](https://github.com/eltmon/overdeck-landing/issues/18)). Do not ask users to make their own apps, and do not widen the scopes.

Deploy the directory before machines that send `push-activity` (PAN-4839). An older directory answers that frame with `error bad_frame`.
