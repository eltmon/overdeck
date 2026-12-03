# Connect service (`services/connect`, connect.overdeck.ai)

The overdeck.ai directory, the WebRTC introduction, the relay add-on's credentials and metering, and the webhook inbox for Overdeck Anywhere (PAN-2356; issue PRD `.pan/drafts/pan-2356.md`, epic PRD `.pan/drafts/pan-2350.md` D-3, D-15, D-18, D-20). A Cloudflare Worker with one Durable Object per account. Machine side: `docs/ANYWHERE-ARCHITECTURE.md`; user pages: `configuration/remote-access.mdx` ("Find your machines through overdeck.ai") and `configuration/triggers.mdx` ("Hold events with the directory inbox").

## What it is

- **One Durable Object per account** (`AccountDirectory`, SQLite storage), named by the account's `userId` (`DIRECTORY.idFromName(userId)`). It owns every directory socket of that account's machines.
- **The Worker** checks each device token through the account service's `AccountRpc.verifyDevice` (service binding `ACCOUNT`), then hands the socket to the account's Durable Object with the verified identity in `X-Connect-Identity`. The token comes from `Authorization` (machines) or, when that header is absent, from the `overdeck.bearer.<token>` WebSocket subprotocol (phones, whose WebView cannot set headers); the Worker echoes that exact subprotocol on the 101 so the browser keeps the socket. The token never reaches the Durable Object, which never reads `Authorization`.
- **It carries transport only** (D-15). Conversation bytes never cross it; it introduces two machines and steps aside. It never vouches for a key (D-18): linking needs the two-screen approval or a pairing code.
- Layout copies `services/share`: own Bun workspace (`@overdeck/connect-service`, FSL-1.1-MIT), Web APIs only, only `src/index.ts` imports `cloudflare:workers`, typechecked by `npm run typecheck:connect`, tests under `tests/unit/services/connect/` and `tests/integration/services/connect/`.

| File | Role |
| --- | --- |
| `src/index.ts` | Worker entry and the `AccountDirectory` class (delegates to `DirectoryHost`) |
| `src/routes.ts`, `src/http.ts` | `GET /healthz`, `GET /v1/directory` (upgrade), `POST /h/:id` |
| `src/account.ts` | Device token check through `AccountRpc` (401 / 403 `grant_expired` / 503) |
| `src/protocol.ts` | Decoder for machine and client frames by socket role: known keys only, 64 KiB frames, 64-char labels, 16 endpoints |
| `src/directory-state.ts` | Pure reducer: presence, the machine limit, signalling, approvals, relay metering, inbox frames |
| `src/client-state.ts` | Pure reducer for phone clients: registration, the 5-client cap, phone signalling, forget |
| `src/ice-relay.ts` | The `ice-servers` and `relay-usage` answers shared by both reducers |
| `src/push-state.ts` | Pure push decisions: registration, the `push` checks and rate limit, the `push-result` for a delivery outcome |
| `src/activity-state.ts` | Pure Live Activity decisions (PAN-4839): activity registration, machine reports, the summed push, its rate limit and outcomes |
| `src/push/` | Push I/O: `config.ts` (secrets, shared types), `jwt.ts` (base64url, PEM, JWS input), `http.ts` (2 s fetch timeout), `apns.ts`, `fcm.ts`, `deliver.ts` (provider choice, one retry; `deliverActivity` for Live Activity updates) |
| `src/directory.ts` | Durable Object glue: sockets, alarm, effects in order persist → register → send → close |
| `src/directory-store.ts` | SQLite schema, the `clients` upserts and the load that rebuilds the reducer state at wake-up |
| `src/relay-meter.ts`, `src/turn.ts` | Monthly relay usage; Cloudflare Realtime TURN credentials (600 s TTL) |
| `src/inbox.ts`, `src/inbox-intake.ts`, `src/seal.ts` | Inbox store, the public `POST /h/:id` route, `crypto_box_seal` in pure JS |
| `src/log.ts` | The only logger: frame type, environment id or client id, outcome; never a label, key or payload |
| `src/account-view.ts` | The account page's internal paths (PAN-4959): `ACCOUNT_PATHS`, `ACCOUNT_TABLES` and the `/account-view` builder |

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
- **Storage.** Phones and connectors live in the `clients` table. Its nullable `push_platform`, `push_token` and `aps_environment` columns hold the phone's push registration. A connector (`platform: 'node'`) never writes them, because `push-register` from a `node` client is `bad_frame`. Only `push-register` and `push-unregister` (and a dead-token answer) write them; `hello-client` never does, so a reconnect keeps the registration. They were created with the table by PAN-4829 because `CREATE TABLE IF NOT EXISTS` cannot add columns later.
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

## Endpoints

| Method | Path | Auth | Answer |
| --- | --- | --- | --- |
| GET | `/healthz` | none | `{ ok, configured, turn, apns, fcm }` (reveals no value) |
| GET | `/v1/directory` | `Bearer odd_…` device token, or the subprotocol `overdeck.bearer.odd_…` (echoed on the 101); WebSocket upgrade | 101 to the account's Durable Object; 401 / 403 / 426 / 429 / 503 otherwise |
| POST | `/h/<doId>.<secret>` | the secret in the URL | `202 { queued: true }`; `404 { error: "not found" }`, `413`, `403` (free plan), `429` (full or rate-limited) |

## Account service paths (PAN-4959)

The account page at `https://account.overdeck.ai/account` reads and changes an account's Directory Durable Object through the account Worker's cross-script `DIRECTORY` binding (`docs/ACCOUNT-SERVICE.md`, "Account page"). These are internal DO paths: no public route forwards to them, so only a Durable Object stub reaches them, and the DO trusts every request on them.

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/account-view` | — | `200 { machines: [{ environmentId, label, online, lastSeenAt, serverVersion, deviceId }], relay: { month, bytesUsed, capBytes, stopped } }`; machines oldest first, `online` true while a registered socket is open, relay for the current UTC month |
| POST | `/remove-machine` | JSON `{ "environmentId" }` (string, 1–64 characters) | `200 { removed: true }`; `400 { error: "bad_request" }`; `404 { error: "unknown_machine" }`. The machine, its approvals and its inbox rows are deleted, every other machine and phone gets the new `directory` frame, and its open socket closes with 4012 (`forgotten`). Nothing is sent to a calling socket, because there is none |
| POST | `/revoke-device` | JSON `{ "deviceId" }` (a string, or `null` for every device of the account) | `200 { closed: <n> }`; `400 { error: "bad_request" }`. Every open socket of that device closes with 4001 (`device revoked`). The account Worker calls it when a device or a whole account is revoked (PAN-5701); like the paths above, it is reachable only through the cross-script `DIRECTORY` binding |
| POST | `/delete-account` | — | `200 { deleted: true }`, also when already empty. Every machine and phone socket closes with 4001 (`account deleted`), every table in `ACCOUNT_TABLES` is emptied (the schema stays), the alarm is cleared |

Open sockets also re-check their device with `AccountRpc.deviceStatus` every 10 minutes on their next frame (`DEVICE_RECHECK_MS` overrides the interval in tests), as the backstop for a missed `/revoke-device`: a revoked device closes with 4001, a failed check retries after a minute, and a socket with no successful check for 24 hours closes so its reconnect re-verifies the token. The check runs only when a socket sends a frame; the connect Worker has no alarm sweep, so an idle socket (one that only pings, which the runtime answers) relies on the `/revoke-device` push alone. Shared Sessions rooms do sweep idle viewers from their alarm (`docs/SHARED-SESSIONS.md`).

The page revokes a machine's device token before calling `/remove-machine`, so an offline machine cannot register again on its next `hello`. Account deletion calls `/delete-account` as the `directory` data holder and completes only after a 200.

## Plans

The directory plan comes from the account service's entitlement when a device token is verified (`connectPlanOf` in `src/account.ts`), is stored in the Durable Object's `meta` row and is checked through two helpers in `packages/contracts/src/connect.ts`:

| Plan | From the entitlement | Relay (`planAllowsRelay`) | Webhook inbox (`planAllowsInbox`) |
| --- | --- | --- | --- |
| `free` | `plan: 'free'` | no | no |
| `tester` | `plan: 'tester'` (invited testers and the owner) | yes | yes |
| `anywhere` | `plan: 'anywhere'`, `relay: false` (a paying subscriber, PAN-4294) | no | yes |
| `anywhere_relay` | `plan: 'anywhere'`, `relay: true` (the relay add-on) | yes | yes |

Any other plan answers 503 `account_service_outdated`.

**Wire rule.** In `welcome` and `welcome-client`, `plan` keeps the released vocabulary `free | tester` (`ConnectWirePlan`): every paid plan is sent as `tester`, because released dashboards turn on the inbox when `plan === 'tester'`. The exact plan travels in the optional `tier` field. Relay use always follows `relayAllowed`, so a wire `tester` never grants the relay by itself. Deploy this Worker before the account service sells anything (`docs/ACCOUNT-SERVICE.md` "Deploy", Billing).

## Limits

- **Machines:** a `free` account holds at most 3 (`hello` for a fourth environment id → `error machine_limit` "The free account includes 3 machines", close 4009). `tester`, `anywhere` and `anywhere_relay` have no limit. When a subscription lapses the plan becomes `free`: machines already registered keep their rows, and only new machines past 3 are refused.
- **Phones (clients):** at most 5 per account on every plan (`hello-client` for a sixth `clientId` → `error client_limit` "This account already has 5 phones. Remove one in the app or on a machine.", close 4013). Phones never count against the machine limit. One socket per phone (a newer one closes the older with 4011); `forget-client` deletes the phone and closes with 4012.
- **Connectors (clients):** at most 10 per account on every plan (`hello-client` with `platform: node` for an eleventh `clientId` → `error client_limit` "This account already has 10 Overdeck connectors. Remove one in Settings → Anywhere → Bots.", close 4013). Connectors never count against the machine or phone limit.
- **Sockets:** one per machine; a newer socket for the same machine closes the older with 4011. `forget` removes only the sending machine and closes it with 4012; a `forget` naming another machine gets a `bad_frame` error and changes nothing (PAN-5888). The account page's **Remove** removes another machine. `ping`/`pong` is a runtime auto-response, so an idle socket never wakes the object.
- **Approvals:** 1 pending request per requesting machine, 5 per account, 10-minute expiry.
- **Relay:** 50 GB (`RELAY_MONTHLY_CAP_BYTES`) per account per UTC calendar month; each `relay-usage` report (from a machine or a phone) broadcasts the month's `relay-status` to every machine and phone, the report that reaches the cap broadcasts `relay-status { stopped: true }`, and later credential requests answer `relay_cap_reached`.
- **Inbox:** bodies up to 256 KiB, 200 pending events per inbox, 64 MiB of sealed bytes per account, 120 events per minute per inbox (`INBOX_LIMIT`), 24-hour hold.
- **Connects:** 30 directory upgrades per minute per device (`CONNECT_LIMIT`).
- **Push:** 30 pushes per account per UTC minute (`rate_limited` after that).
- **Live Activity:** 60 pushes per account per UTC minute (`ACTIVITY_PUSH_RATE_PER_MINUTE`), counted apart from alert pushes; a push over the limit is logged `rate_limited` and skipped.

## Configuration

| Name | Kind | Purpose |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | var | `https://connect.overdeck.ai`; the base of inbox URLs. Without it every route but `/healthz` answers 503. |
| `STUN_URLS` | var | Comma-separated STUN URLs for `direct` routes (`stun:stun.cloudflare.com:3478`). |
| `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` | secrets | Cloudflare Realtime TURN key. Unset: no relay (`turn_unavailable`), `/healthz` reports `turn: false`. |
| `RELAY_CAP_BYTES` | optional var | Positive integer overriding the 50 GB cap, for staging tests only. |
| `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` | secrets | APNs auth key (`.p8` PEM; literal `\n` sequences become newlines), its key id and the Apple team id. Unset: iOS pushes answer `delivery_failed`, `/healthz` reports `apns: false`. |
| `FCM_SERVICE_ACCOUNT_JSON`, `FCM_PROJECT_ID` | secrets | Firebase service-account JSON (needs `client_email` and `private_key`) and project id. Unset: Android pushes answer `delivery_failed`, `/healthz` reports `fcm: false`. |
| `DIRECTORY` | Durable Object binding | `AccountDirectory`, migration `v1` (`new_sqlite_classes`). |
| `ACCOUNT` | service binding | `overdeck-account`, entrypoint `AccountRpc`. |
| `INBOX_LIMIT`, `CONNECT_LIMIT` | rate limits | namespaces `1101` (120 / 60 s) and `1102` (30 / 60 s). |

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

Operator-only. **No agent deploys** and no agent runs any of the commands below. One exception: step 5's `wrangler secret put` for the five push secrets may be run by an agent with values the operator delivered through a secret request (PAN-4841 D-3). `wrangler deploy` and `wrangler rollback` stay operator-only. The custom-domain route in `wrangler.jsonc` creates the `connect.overdeck.ai` DNS record on first deploy.

An older deployed directory refuses `hello-client` with `platform: node` as `bad_frame` (it predates PAN-4927 D-18), so this deploy must land before any `@overdeck/core` release ships the connector (PAN-4927 CP-5).

1. `npm run build:dry` in `services/connect` exits 0.
2. Deploy `services/account` first (`docs/ACCOUNT-SERVICE.md`, "Deploy"); the `ACCOUNT` binding needs `overdeck-account` with its `AccountRpc` entrypoint returning `entitlement`, or every directory socket answers `account_service_outdated`.
3. Reuse the share service's Realtime TURN key, or create one in the Cloudflare dashboard (Realtime → TURN Server). An account without Realtime must first add the Realtime subscription, which needs a payment method (1,000 GB a month free, then billed per GB).
4. `cd services/connect && npx wrangler secret put TURN_KEY_ID`, then `npx wrangler secret put TURN_KEY_API_TOKEN`.
5. `npx wrangler secret put` for each of the five push secrets (`APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `FCM_SERVICE_ACCOUNT_JSON`, `FCM_PROJECT_ID`; values from the operator checklist in `apps/mobile/RELEASE.md`; `FCM_PROJECT_ID` is `project_info.project_id` of `apps/mobile/android/app/google-services.json`). `/healthz` then reports `apns: true, fcm: true`. `apns: true` means the values are present and parse; only a delivered push proves Apple accepts the key.
6. `npx wrangler deploy` (uploads the Worker, creates the `AccountDirectory` Durable Object from migration `v1`, binds `ACCOUNT` and both rate limiters, and registers `connect.overdeck.ai`). On an existing deployment, deploy this Worker **before** `overdeck-account` whenever the account Worker starts calling new internal paths (PAN-4959 added `/account-view`, `/remove-machine` and `/delete-account`). The device-environment binding (PAN-5700) is the exception: deploy `overdeck-account` **first**, after its read-only preflight (`docs/ACCOUNT-SERVICE.md`, "Device environments"), and roll back this Worker first. Either order keeps the directory available, because this Worker applies the binding only when the account Worker reports environment ids. On a brand-new environment the two bindings point at each other: if the first `overdeck-account` deploy refuses its `DIRECTORY` binding because `overdeck-connect` does not exist yet, deploy it once with the `durable_objects` block commented out, deploy this Worker, then restore the block and deploy `overdeck-account` again.
7. Smoke test: `node scripts/anywhere/smoke-hosted.mjs` exits 0 (both Workers' `/healthz`, plus one account device-code start), and on a signed-in machine `pan machines directory` lists it `online` within a minute.
8. Run the two live checks of D-2356-21 on real machines: two machines on different networks without Tailscale link by approval and reach each other over `rtc://`; with UDP blocked on both, a relay-plan account links over `rtc+turn://` and the card shows **Using relay**. To block UDP, run these rules with both `iptables` and `ip6tables`; they drop all UDP except DNS on port 53: `-A OUTPUT -p udp --dport 53 -j ACCEPT`, `-A INPUT -p udp --sport 53 -j ACCEPT`, `-A OUTPUT -p udp -j DROP`, `-A INPUT -p udp -j DROP`. Start the server with `DEBUG=werift*`. When the relay picks the right TURN URL, its `iceOptions` log line shows `turnTransport: 'tls'` and port 443.
9. Rollback: `npx wrangler rollback` returns to the previous Worker version.

Deploy the directory before machines that send `push-activity` (PAN-4839). An older directory answers that frame with `error bad_frame`.
