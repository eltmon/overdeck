# overdeck.ai account service

Source: `services/account/`, licensed under FSL-1.1-MIT (`services/LICENSE.md`), not the repo's MIT license. Issue: PAN-4293. Design: `.pan/drafts/PAN-4293.md` (the PRD) and `.pan/drafts/anywhere-accounts.md` §6.9. Billing: PAN-4294, `.pan/drafts/PAN-4294.md`.

## What it is

A Cloudflare Worker at `https://account.overdeck.ai` that is the identity service for every hosted Overdeck feature: the hosted Session Vault (PAN-4297), the relay (PAN-2356) and shared sessions (PAN-658). It signs people in with GitHub (OAuth scope `read:user`; a sign-in for the shared MCP address `mcp.overdeck.ai` also asks for `user:email`, PAN-6242), mints revocable device tokens, and keeps the accounts and their plans, which the operator manages from an admin screen. The Worker var `SIGNUP_MODE` (PAN-5455) decides whether sign-up is open or invite-only. The committed `wrangler.jsonc` sets `open` since PAN-8155; without the var the Worker is invite-only.

**Sign-up is open** (PAN-8155): any GitHub account that is not blocked gets a **Free** account on its first sign-in, within the sign-up limits (see "Sign-up mode"). An account that exists can sign in if it is the owner, holds an unexpired grant in the `grants` table, or has a subscription row that is not revoked (a subscriber whose grant lapsed can still read and export). In invite mode everyone else sees the invite-only page and leaves one bounded "pending attempt" row that the operator can allow with one click. Paid plans (billing, PAN-4294) are built but not for sale. A refused sign-in has one of four reasons: `invite_only`, `account_blocked`, `signup_limited` or `account_deleting`.

What it stores (D1 database `overdeck-account`): users (GitHub numeric id, login, timestamps), grants, pending attempts, blocked accounts (GitHub id, login, time), device records (SHA-256 hashes of tokens, never the tokens), short-lived sign-in continuations and codes (hashed; for a bot sign-in that asks for a machine, also the machine the person picked and a hashed one-time picker token), admin sessions and account-page web sessions (hashed), gateway codes for the `mcp.overdeck.ai` sign-in (hashed code, account id, GitHub login, PKCE challenge, return address, and the account's email; valid for 5 minutes, and the row is deleted when the gateway redeems the code, when the account is deleted, or by the hourly cleanup after it expires, PAN-6242), connect codes for the connect.overdeck.ai install owner check (`connect_codes`: hashed code, account id, GitHub login, the install link's state, PKCE challenge and return address; valid for 5 minutes, and the row is deleted when connect redeems the code, when the account is deleted, or by the hourly cleanup after it expires, PAN-6957), deletion jobs and rate-limit counters (hashed client IPs). For billing it stores only Creem ids (customer, subscription, checkout), product keys, subscription statuses, paid-through times and processed webhook event ids: never card data, email, name or address.

A new stored field or time limit also changes the public privacy policy in `docs/legal/` (`docs/legal/EVIDENCE.md`, PAN-7694).

What it never stores: the GitHub access token (used once per sign-in and discarded), an email address outside a gateway code row, any plaintext token or code, raw client IPs, the vault key, a vault passphrase or any user content. It has no CORS headers: `/v1/*` is called by the local Overdeck server or CLI, never from a browser.

Runtime code uses Web APIs only; `src/index.ts` is the only module that imports `cloudflare:workers`.

## Sign-in flows

Both flows share the **GitHub leg**: `startGitHubLeg()` writes an `auth_requests` row keyed by `sha256(state)` (10-minute expiry) and sets `__Host-od_state=<state>`; `GET /auth/github/callback` requires cookie = `state`, consumes the row (single use), exchanges the code, reads `GET /user`, and dispatches to the flow. Each attempt of the exchange has 8 s and each attempt of the user read 5 s, body included. The code works once, so the exchange is repeated once, after 300 ms, when no status came back (a network error or the time limit). The user read is repeated up to twice, after 300 and 900 ms, when the answer did not arrive in full or the status is 500 or higher. Both calls are also repeated when GitHub limits requests (PAN-7903): a 429, or a 403 with `retry-after` or with `x-ratelimit-remaining: 0`. There are up to three such repeats, after 300, 600 and 1,200 ms; a `retry-after` of 2 s or less lengthens a shorter pause to it, and a longer one is ignored. These repeats are counted apart from the ones above. A repeat of the exchange is safe even if the limited answer used up the code: it then answers `bad_verification_code`, and no session, code, device or user is stored before both calls succeeded. A failed attempt writes one log line (see "Sign-in log"). When the sign-in fails after that, the answer is a 502 page with a **Try again** link: a new `auth_requests` row with the same purpose and payload, a new state cookie and the purpose's own GitHub scope, so the same sign-in continues without going back to the app. The page is titled "GitHub is limiting requests right now" when the last attempt was limited (PAN-7903), "GitHub did not answer" when it ended without a full answer or with 500 or higher, and "GitHub refused the sign-in" otherwise (also for a callback that had neither `code` nor `error`). The first limited page of a sign-in also continues by itself after 5 seconds, by a meta refresh to the same URL as its link (the pages have no script). That happens once: the reserved key `githubAutoRetry` in the new row's payload records it for every later leg, and the callback removes the key before any handler sees the payload. Then `resolveSignIn()` is the admission gate, in this order: an account being deleted is refused `account_deleting`; the owner, an active grant or a non-revoked subscription signs in (an active tester grant is never downgraded); a blocked GitHub id is refused with no pending row (`account_blocked` in open mode, `invite_only` in invite mode); in invite mode anyone else gets a pending attempt, no `users` row and `invite_only`; in open mode a new account must pass the sign-up limits (else `signup_limited`) and then gets a free grant. An admitted user row is created or its login refreshed.

**PKCE flow** (local dashboard: loopback redirect, the dashboard's Account card, PAN-4960: `POST /api/account/sign-in` + `GET /oauth/account/callback`, verifier held server-side, redirect `http://127.0.0.1:<port>/oauth/account/callback`; phone app: native redirect, PAN-4823; hosted share page: share redirect, PAN-4481). `GET /auth/start?redirect_uri&state&code_challenge&code_challenge_method=S256&platform&environment_id`. `redirect_uri` must be `http:` with host exactly `127.0.0.1`, `localhost` or `[::1]`, any port, no userinfo, no fragment; anything else is a 400 page with no redirect. The one other accepted `redirect_uri` is the phone app's private-use scheme redirect `ai.overdeck.app:/oauth/callback` (RFC 8252 §7.1), matched as the exact string: `ai.overdeck.app://oauth/callback`, another path, a query string or a different case is a 400. The third accepted `redirect_uri` is the hosted share page's callback `<SHARE_BASE_URL>/auth/callback` (for example `https://share.overdeck.ai/auth/callback`), also matched as the exact string, so another path, a query string or `http:` is a 400; with `SHARE_BASE_URL` unset it is refused. Each rule is its own function in `src/pkce.ts` (`validateLoopbackRedirect`, `NATIVE_APP_REDIRECT`, `validateShareRedirect`). The share redirect and `platform=web` come only as a pair: the share redirect with any other platform, or `platform=web` with any other redirect, is a 400 naming `platform`. The share Worker redeems the code over the service binding with `AccountRpc.redeemWebCode` instead of `/oauth/token`, because this service sends no CORS headers. After the GitHub leg a **local sign-in** (a loopback or native-scheme `redirect_uri`) stops at an Authorize step on this origin (PAN-6231): the resolved sign-in is held in `sign_in_confirmations` (hashed one-time `confirm_token`, 10 minutes), and a page names the device, where the sign-in was requested from and when (Cloudflare's location of the `/auth/start` request), and what the token can do. Nothing is minted until the person submits the `confirm_token` to `POST /auth/confirm` from the same origin (`sameOrigin`, as `/activate/confirm`); that route is single-use, re-checks the allowlist (D-11), mints the code and navigates the browser to `redirect_uri` by a meta refresh. The meta refresh, not a 302, is deliberate: the HTML CSP's `form-action` would block a form's redirect to a loopback port or a private-use scheme, but it does not govern a top-level navigation. A **share** sign-in (`platform=web`, the fixed `<SHARE_BASE_URL>/auth/callback` https origin) has no local listener a bystander could point at, so it skips the step and mints at once. Either way the browser reaches `redirect_uri` with `code=odc_…&state=…`, or a refusal or GitHub cancel sends `error=access_denied&error_description=invite_only|account_deleting|account_blocked|signup_limited|github_denied&state=…` (`account_blocked` and `signup_limited` are sent only in open mode). The client posts `grant_type=authorization_code&code&code_verifier&redirect_uri` to `/oauth/token`. Codes are single use (consumed before any check), expire after 5 minutes, and require the identical `redirect_uri` and a matching S256 verifier; the allowlist is re-checked before minting.

The service sends no `Access-Control-*` headers, so the phone app calls `/oauth/token` and `/v1/*` with native HTTP, not WebView `fetch`.

**Device flow** (CLI, SSH, headless; RFC 8628). `POST /oauth/device/code` with `platform` and `environment_id` (any valid platform except `web`, which is 400 `invalid_request`), plus optional `client_name` and `target_name` (the bot and the machine; cleaned by `deviceName()` and cut to 64 characters, stored as display-only claims on the `device_grants` row), returns `device_code` (`oddc_…`), `user_code` (`BCDF-GHJK`, 8 letters from `BCDFGHJKLMNPQRSTVWXZ`), `verification_uri` (`<base>/activate`), `verification_uri_complete`, `expires_in` 900 and `interval` 5. The person opens `verification_uri_complete`, which shows the confirm step at once (the names marked as claims from the device that asked, the device type and the code) with one **Authorize** button that starts the GitHub leg; a person who opens bare `/activate` types the code first and reaches the same confirm step. The confirm step also says where the code request came from and how long ago (PAN-5701): `POST /oauth/device/code` stores Cloudflare's `request.cf` city, region and country as `request_place` (cleaned like the names, never the IP), and the page says what a device token can do (removing another device or deleting the account needs the account page). The place is where the requesting device or bot runs, which can be a server rather than where the person is, so the page asks the person to authorize only if they just asked a device or bot to connect. A `GET /activate` never changes a grant, so a link preview approves nothing. Both `POST /activate` and `POST /activate/confirm` require an `Origin` header equal to `PUBLIC_BASE_URL`, so a cross-site form post cannot walk a signed-in browser through the confirm step and approve someone else's device code. The names live only on the `device_grants` row, which is deleted at token exchange or denial and purged by the hourly cron one hour past expiry. The CLI polls `/oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code`:

| Poll result | Meaning |
| --- | --- |
| `authorization_pending` | not approved yet |
| `slow_down` with `interval` | polled faster than the interval; the interval grew by 5 s |
| `access_denied` | not allowlisted, cancelled on GitHub, or the grant was removed before the poll |
| `expired_token` | the 15-minute code expired |
| 200 token response | approved; the row is deleted |

Clients read `verification_uri` from the response; the host is never hardcoded.

**Machine picker** (PAN-5800). `POST /oauth/device/code` accepts `pick_machine=1` (any other value is ignored and stores 0). A bot connector sends it when it signs in with no pairing message, so it names no machine. For such a **pick grant**, opening the activate link (or typing the code) goes straight to GitHub; that link GET counts one hit against the `activate` bucket and writes only the `auth_requests` row, never the grant. After GitHub, the callback's page lists the account's machines from the directory view (label, online or offline; an offline machine can be chosen), preselects the only machine when there is one, and has one **Connect** button. Because a person already signed in to GitHub passes GitHub with no click, the picker is the only consent page: it shows the bot's name as a claim, where the request came from and how long ago, what the token can do, and "If you did not start this sign-in, close this tab". It never shows `target_name`. With no machines, or when the directory cannot be read, it shows a message and a **Check again** button and no **Connect**. **Connect** posts to `POST /activate/machine` with a same-origin `Origin` and the one-time pick token (only its SHA-256 is stored, in `device_grants.pick_token_hash`). The server re-reads the directory view, checks that the chosen machine is on the account, approves the grant with one conditional update and records the machine as `target_environment_id` and `target_label` (the label comes from the directory, never the form). The callback page cannot be reloaded (its state is single use), so the way back is to reopen the activate link: that runs GitHub again and replaces the pick token, and the old picker form stops working. The token response then adds `target_environment_id` and `target_label`. The machine still has to approve the bot itself (`docs/ANYWHERE-ARCHITECTURE.md`); overdeck.ai approves nothing on the machine.

**Recent-removal notice** (PAN-5888). After GitHub, the service checks whether the grant's `environment_id` lost a device recently: a device of this account in that environment revoked by the person or the operator (`revoked_by` `user` or `operator`, not account deletion) within the last 30 days (`RECENT_REMOVAL_WINDOW_MS`; revoked rows are purged after 90), while no active device holds the environment now. If an active device holds it, a sign-in without proof gets a device that does not hold it (see "Device tokens"), so no notice is needed. When the check matches, every grant, pick grants included, stops at a step before anything else: the page says the device was removed on that date (UTC), asks the person to connect it again only if they are signing that device in themselves, and has one **Connect this device again** button. The button posts to `POST /activate/continue` with a same-origin `Origin` and a one-time step token, stored as its SHA-256 in `device_grants.step_token_hash`. One conditional update uses the token, records the time as `device_grants.removal_confirmed_at` and, for a grant without `pick_machine`, approves it. A pick grant gets a fresh pick token and its machine picker, where **Connect** approves it as before. Reopening the activate link runs GitHub again, replaces the step token and voids an earlier pick token. The token exchange runs the same check again for every grant, because the environment binds there: when a device in the environment was removed after the grant's confirmation, or at all for a grant that showed no step, `/oauth/token` answers 400 `access_denied` with a description that asks the person to sign in again, and the next sign-in shows the step. Only the device flow needs the step: the PKCE flow returns its code to a loopback address, the phone app's scheme or the share page, so its code reaches the device that started the sign-in, not a remote requester.

**Gateway sign-in** (PAN-6242). The shared MCP address `mcp.overdeck.ai` runs a gateway in the MCP relay (`services/mcp-relay/src/gateway/`, `docs/MCP-RELAY.md`) that needs to know which overdeck.ai account signs in and its email, but is not a device. `GET /auth/mcp-gateway?redirect_uri&state&code_challenge&code_challenge_method=S256` accepts only `redirect_uri` equal to `<MCP_GATEWAY_BASE_URL>/oauth/account-callback`, a `state` of 1 to 500 characters, a 43-character base64url `code_challenge` and `code_challenge_method=S256`; anything else is a 400 page with no redirect, and with the gateway configuration missing or invalid the route answers 503 `{"error":"mcp_gateway_not_configured"}`. A valid request starts the GitHub leg with purpose `mcp-gateway` and scope `read:user user:email`. After GitHub, `resolveSignIn()` admits the identity as for the PKCE flow (a refused attempt is recorded with `last_flow` `pkce`). A refusal redirects to the gateway with `error=access_denied&error_description=<reason>&state`, and a cancel on GitHub with `error_description=github_denied`. Only an admitted identity's email is read: the entry of `GET https://api.github.com/user/emails` with `primary` and `verified` both true when the address is usable (3 to 254 characters, contains `@`, no whitespace or control character), otherwise the GitHub noreply address `<githubId>+<login>@users.noreply.github.com`. A limited answer to that call is repeated as in the GitHub leg; any other failure (not 200, a body that is not a list, a network error, or no answer within 10 s) ends after one attempt. When the call fails, no code is made: the email is sealed into the gateway's tokens, so a transient error must not leave a wrong address. The answer is then the GitHub leg's 502 page with its **Try again** link (PAN-7903), which says "The sign-in is not finished yet." instead of "Nothing was changed.", because the account was already admitted. On success the service stores a gateway code `odgw_` + 64 hex (only its SHA-256, single use, 5 minutes) and redirects with `code&state`. The gateway redeems it at `POST /v1/mcp-gateway/identity` with `Authorization: Bearer <MCP_GATEWAY_SECRET>` and a form `code`, `code_verifier`, `redirect_uri`. The bearer is checked first, in constant time (a wrong or missing one → 401 `unauthorized`, the code is untouched); a body that is not form-encoded or an empty `code` → 400 `invalid_request`. Then the code row is deleted before any other check, so a failed redemption still uses it up: an unknown, used or expired code, another `redirect_uri`, a malformed verifier or a failed S256 check → 400 `invalid_grant`; an account deleted, being deleted or no longer allowed → 400 `access_denied`. Success → 200 `{"userId","githubLogin","email","emailVerified":true}`. No device row or device token is created.

**Connect install owner check** (PAN-6957). An integration install link from connect.overdeck.ai (`/i/<provider>/install?state=<accountDoId>.<nonce>`, for Jira, Linear, Slack or Google Chat) must be finished by the overdeck.ai account that asked for it. connect cannot read this service's session, so every link first comes here for an identity-only sign-in (`docs/CONNECT-SERVICE.md`, "Owner check"). `GET /auth/connect-install?redirect_uri&state&code_challenge&code_challenge_method=S256` accepts only a `redirect_uri` equal to one of `<CONNECT_BASE_URL>/i/linear/owner`, `/i/slack/owner`, `/i/jira/owner` and `/i/google-chat/owner`, a `state` matching `<64 hex>.<32 hex>`, a 43-character base64url `code_challenge` and `code_challenge_method=S256`; anything else is a 400 page with no redirect, and with `CONNECT_BASE_URL` unset or invalid the route answers a 503 page. A valid request starts the GitHub leg with purpose `connect-install` and the default scope (`read:user`). After GitHub the handler only **looks the person up**; it never calls `resolveSignIn()`. The GitHub id must have a `users` row that is not being deleted and must pass `isAllowed()` (the owner, an unexpired grant or a live subscription). So the connect-install sign-in creates no device, no grant, no users row and no pending attempt, in invite mode and in open sign-up mode alike: a stranger who opens someone else's link gets no free account. Anyone else is sent back with `error=access_denied&error_description=no_account&state`, and a cancel on GitHub with `error_description=github_denied`. An allowed user gets a connect code `odci_` + 64 hex (only its SHA-256 is stored, single use, 5 minutes) and a 302 to `redirect_uri` with `code&state`. connect redeems the code over its `ACCOUNT` service binding with `AccountRpc.redeemConnectCode` (see "RPC contract") and compares the account with the link's owner itself; this service never learns which connect account object a link names. The link's raw state is stored in `auth_requests.payload` (valid for 10 minutes; the row is deleted when GitHub returns the browser) and `connect_codes.client_state` (valid for 5 minutes; the row is deleted when connect redeems the code or the account is deleted). The hourly cleanup deletes either row after it expires, so an abandoned sign-in's row can stay stored for up to about an hour past that.

## Device tokens

A device token is `odd_` + 64 lowercase hex characters (256 random bits). Only its SHA-256 hex hash is stored, in `devices.token_hash`; the plaintext exists only in the token response. The token response is `{"access_token","token_type":"Bearer","device_id","label"}`, plus `target_environment_id` and `target_label` for a device-code grant that picked a machine (see "Machine picker").

Each row carries a server-minted `device_id` (UUID v4), `platform` (`^((linux|darwin|win32)-(x64|arm64)|(ios|android)-arm64|web)$`; `web` is a browser signed in on the hosted share page, PAN-4481), a label (default "Linux device" / "macOS device" / "Windows device" / "iPhone" / "Android phone" / "Web browser", never the hostname; renamable, 1–64 characters, no control characters) and the client's opaque `environment_id` (lowercase UUID v4 from `${OVERDECK_HOME}/environment-id.json`). Signing in again rotates a device's token in place (same `device_id`, same label, old token dead) only when the client proves it is that device: `POST /oauth/token` (either grant) carries an optional `current_token`, the token the client holds, and it must belong to an active device of the same user and `environment_id`. The CLI (`pan account login`), the connector sign-in and the dashboard's Account card send it. Without that proof nothing existing changes and a new device row is added. Each row records whether it holds its environment (`environment_bound`): at most one active device per `(user, environment_id)` does, and `verifyDevice` reports `environmentId: ''` for the others, so the connect directory refuses them as machines. A device that does not hold its environment takes it only through a proven sign-in (its own token as `current_token`) at a time when no other active device holds it. Revoking the holder alone never moves the environment. To recover a machine whose stored token does not hold its environment, remove the machine on the account page (that revokes the device holding it), then sign in again on the machine. `GET /v1/devices` reports `environmentBound` for each device. `last_used_at` is written at most once per device per 5 minutes.

Revocation is a column write (`revoked_at`, `revoked_by` ∈ `user | operator | account-deletion`); verification is one D1 lookup with no cache in front of it, so a revoked token is refused on the next request.

## Rate limits

Fixed windows per (bucket, `sha256(CF-Connecting-IP)`) in the `rate_limits` table. Exceeding a limit returns 429 with `Retry-After` (seconds to window end): JSON `{"error":"rate_limited"}` on `/oauth/*`, an HTML page elsewhere.

| Bucket | Applies to | Limit |
| --- | --- | --- |
| `auth-start` | `GET /auth/start`, `GET /auth/mcp-gateway`, `GET /auth/connect-install` | 20 per 10 min |
| `auth-confirm` | `POST /auth/confirm` (the local sign-in Authorize step) | 30 per 10 min |
| `github-callback` | `GET /auth/github/callback` | 30 per 10 min |
| `device-code` | `POST /oauth/device/code` | 10 per 10 min |
| `token` | `POST /oauth/token` | 120 per 10 min |
| `activate` | `POST /activate`, `POST /activate/confirm`, `POST /activate/machine`, `POST /activate/continue`, and `GET /activate?user_code=` of a pick grant | 30 per 15 min |
| `activate-fail` | wrong user codes on `POST /activate` and on `GET /activate?user_code=` | 10 per 15 min |
| `admin-login` | `POST /admin/login` | 10 per 10 min |
| `account-login` | `POST /account/login` | 10 per 10 min |
| `account-action` | `POST /account/logout`, `POST /account/machines/:environmentId/remove`, `POST /account/machines/:environmentId/remove/confirm`, `POST /account/devices/:deviceId/revoke`, `POST /account/delete`, `POST /account/delete/confirm` | 30 per 15 min |
| `billing-action` | `POST /account/billing/checkout`, `POST /account/billing/relay`, `POST /account/billing/portal` | 20 per 15 min |
| `mcp-relay` | `POST /v1/mcp-hostname`, `DELETE /v1/mcp-hostname`, `POST /v1/mcp-relay/ticket`, `POST /v1/mcp-relay/eab`, counted per device (key `sha256("device:" + deviceId)`), JSON 429 | 30 per 1 min |
| `mcp-relay-eab` | `POST /v1/mcp-relay/eab` keys minted, per device (key `sha256("device:" + deviceId)`), counted after every other check, JSON 429 (PAN-5495) | 10 per 24 h |
| `signup` | new-account attempts in open mode, per IP | 5 per 24 h |
| `signup-global` | new-account attempts in open mode, all clients, key `global` (not a hashed IP) | 200 per 24 h |

The two sign-up buckets count new-account attempts: `resolveSignIn` hits them for a GitHub id that has no `users` row, never for a sign-in of an existing account, and never in invite mode. An attempt counts even when it is refused. `signup` is hit first, so an attempt the global bucket refuses has already used one of that IP's five, and five such attempts hold the IP until its own window ends, even if the global window resets earlier. A sign-up refused by them gets the sign-up paused page or `signup_limited`, not a 429 from the route.

`/v1/*` routes have no bucket except the four MCP relay routes, and `GET /admin` is not rate limited (they need a valid token or session). `POST /v1/mcp-gateway/identity` needs the gateway secret instead (PAN-6242). The MCP relay routes count the `mcp-relay` bucket inside the handler after the device token is checked, keyed on the device instead of the IP, and answer a JSON 429 `{"error":"rate_limited"}`. `POST /webhooks/creem` is not rate limited either: Creem retries on its own schedule and the signature check is the gate.

**Team changes (PAN-8155).** One account may make 500 team changes in 24 hours (`TEAM_CHANGES_PER_DAY` in `src/factory-teams.ts`). The key is the account: `teamChangesLeft` counts the `org_events` rows with its `actor_id` from the last 24 hours (index `org_events_actor`, migration `0016_org_events_actor.sql`), so no bucket and no other data is stored. Over the limit, creating a team, adding a project, inviting, accepting an invitation, changing a role and giving access answer 429 `{"error":"rate_limited"}` with `Retry-After: 3600` and write nothing. Removing a member, revoking an invitation and removing access always work. Reads and refused changes do not count.

## Sign-in log

Each failed attempt of the GitHub calls of the callback writes one line to the Worker's log, with these eight fields and no others (PAN-7872, PAN-7903):

```json
{"frame":"github-callback","purpose":"pkce","step":"exchange","reason":"refused","status":200,"retryAfterS":null,"githubError":"bad_verification_code","attempt":1}
```

- `frame`: always `github-callback`.
- `purpose`: the sign-in flow: `pkce`, `device`, `admin`, `account`, `mcp-gateway` or `connect-install`.
- `step`: `exchange` (code for token), `user` (`GET /user`) or `email` (`GET /user/emails`, the `mcp-gateway` purpose only).
- `reason` and `status`: see the table.
- `retryAfterS`: the seconds of GitHub's `retry-after` header on an answer other than 200; `null` without one, for a date or for anything else.
- `githubError`: for a refused exchange, GitHub's `error` word if it matches `^[a-z_]{1,64}$`, else `other`; otherwise `null`.
- `attempt`: the number of the attempt, from 1. It is 0 for a callback that had neither `code` nor `error`, which calls nobody (`step` `exchange`, `reason` `refused`, `status` `null`).

| What happened | `reason` | `status` | Look at |
| --- | --- | --- | --- |
| network error or time limit before the status | `no_answer` | `null` | GitHub's status page, or the route from Cloudflare to GitHub |
| status 200, then the body stalls or breaks off | `no_answer` | `200` | the same |
| any other status than 200, unless it is a limit (next row) | `http` | that status | 500 or higher: GitHub is down. 401 or 403: the OAuth App or its secret |
| 429, or 403 with `retry-after` or `x-ratelimit-remaining: 0` | `limited` | `429` or `403` | GitHub limits requests, probably for the outgoing address that this Worker shares with other Cloudflare Workers (not proven) |
| exchange: status 200 with an `error` field | `refused` | `200` | `githubError`: `bad_verification_code` is a used or expired code, `incorrect_client_credentials` the Worker secrets, `redirect_uri_mismatch` `PUBLIC_BASE_URL` or the OAuth App |
| status 200, but no JSON, no token or no valid identity | `unreadable` | `200` | a change in GitHub's answer, or a page that something in between returned |

The line never holds the code, a state, the token, the login, an id, an address, a URL or GitHub's `error_description`.

**Counting limits (PAN-7903).** An entry with `reason` `limited` and `attempt` 4 or higher is usually a person who saw the "GitHub is limiting requests right now" page. If more than three sign-ins in 7 days end on that page, propose to the operator a small Fly.io app with an outgoing address of our own (about 6 USD a month; the client secret would pass through it). Nothing is bought or set up without the operator's yes.

**Where to read it.** Cloudflare dashboard, Worker `overdeck-account`, **Observability**, search for `github-callback`. Cloudflare keeps logs for 7 days. The Worker's other `console.error` lines are stored there too. `wrangler.jsonc` turns invocation logs off (they hold each request's URL and headers) and redacts query strings from request URLs; both settings must stay.

## API

Every response carries `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`; HTML responses also carry `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'` and `Referrer-Policy: same-origin` (not `no-referrer`: that would make browsers send `Origin: null` on the service's own form posts, which the `/activate` and `/admin` Origin checks must refuse). Request bodies over 16 KiB → 413 (64 KiB on `POST /webhooks/creem`). Unknown path → 404 `{"error":"not_found"}`; wrong method → 405 with `Allow`; `OPTIONS` → 405. When `PUBLIC_BASE_URL`, `GITHUB_CLIENT_ID` or `GITHUB_CLIENT_SECRET` is missing, every route except `/healthz` returns 503 `{"error":"not_configured","missing":[…]}`; `/admin*` also returns 503 listing `OWNER_GITHUB_ID` when that is unset or non-numeric.

| Method | Path | Auth | Request → response |
| --- | --- | --- | --- |
| GET | `/healthz` | — | → 200 `{"ok":true,"configured":<bool>,"mcpRelay":<bool>,"gtsEab":<bool>,"mcpGateway":<bool>}`; `mcpRelay` is true when `MCP_RELAY_TICKET_KEY` decodes to 32 bytes; `gtsEab` is true when `GTS_SERVICE_ACCOUNT_JSON` parses into a usable service account (PAN-5495); `mcpGateway` is true when `MCP_GATEWAY_BASE_URL` is an https origin and `MCP_GATEWAY_SECRET` decodes to 32 bytes (PAN-6242) |
| GET | `/healthz/deletions` | — | → 200 `{"ok":true,"overdue":<bool>}`; `overdue` is true when a deletion job is open for 24 hours or more (PAN-7698); no rate-limit bucket; behind the configuration gate |
| GET | `/healthz/billing` | — | → 200 `{"ok":true,"failing":<bool>}`; `failing` is true when payment events from Creem do not arrive ("Webhook alert" below, PAN-8156). No id, count or name; behind the configuration gate |
| GET | `/auth/start` | — | PKCE start (see above) → 302 to GitHub, or 400 page |
| POST | `/auth/confirm` | — | The local sign-in Authorize step (PAN-6231): same-origin, one-time `confirm_token` → the client via a meta refresh, or a 400/403 page |
| GET | `/auth/mcp-gateway` | — | gateway sign-in start (see "Gateway sign-in") → 302 to GitHub; 400 page; 503 `mcp_gateway_not_configured` |
| GET | `/auth/connect-install` | — | connect install owner check start (see "Connect install owner check", PAN-6957) → 302 to GitHub; 400 page; 503 page without `CONNECT_BASE_URL` |
| GET | `/auth/github/callback` | state cookie | → the flow's redirect or page; 502 page with a **Try again** link when GitHub fails (the first "limiting" page also continues by itself) |
| POST | `/oauth/token` | — | form `grant_type=…`, optional `current_token` (see "Device tokens") → token response or 400 `{"error":…}` (`invalid_request`, `invalid_grant`, `access_denied`, `unsupported_grant_type`, RFC 8628 codes) |
| POST | `/oauth/device/code` | — | form `platform`, `environment_id`, optional `client_name`, `target_name`, `pick_machine` → device code response |
| GET | `/activate` | — | `?user_code=` of a pending grant → the confirm step, or for a pick grant → 302 to GitHub (counts against `activate`); a wrong or expired code → the form with an error (400, counts against `activate-fail`); no code → the form |
| POST | `/activate` | same-origin `Origin` | form `user_code` → confirm page, or for a pick grant → 302 to GitHub, or the form with an error; 403 page cross-site |
| POST | `/activate/confirm` | same-origin `Origin` | form `user_code` → 302 to GitHub; 403 page cross-site |
| POST | `/activate/machine` | same-origin `Origin` | form `pick_token`, optional `environment_id` → the confirmation page; no `environment_id` → the picker again; an unknown machine → the picker with an error (400); the directory unreadable → the picker with an error (503); an expired or used token → 400 page; 403 page cross-site |
| POST | `/activate/continue` | same-origin `Origin` | form `step_token` of the recent-removal step → the device-connected page; an expired or used token → 400 page; 403 page cross-site |
| GET | `/v1/me` | Bearer (expired grant allowed) | → `{ userId, githubId, githubLogin, deviceId, entitlement, access: { status: "active" \| "grant_expired", expiresAt } }` |
| GET | `/v1/devices` | Bearer | → `{ devices: [{ deviceId, label, platform, environmentId, createdAt, lastUsedAt, current }] }` (the caller's active devices, oldest first) |
| PATCH | `/v1/devices/:id` | Bearer | JSON `{"label"}` → the device, or 400 `invalid_label`. 403 `forbidden` when `:id` is not the calling device (PAN-5888) |
| DELETE | `/v1/devices/:id` | Bearer (expired grant allowed) | Sign-out: → 204. 403 `forbidden` when `:id` is not the calling device; a device token revokes only itself (PAN-5888). The account page removes other devices |
| DELETE | `/v1/account` | Bearer (expired grant allowed) | 403 `forbidden`; nothing is deleted. A device token cannot delete the account: use the account page's **Delete account** (PAN-5888) |
| POST | `/v1/mcp-hostname` | Bearer + relay add-on | → 201 `{"hostname"}` (allocated) or 200 (already active); 403 `relay_addon_required` with `message`; 409 `hostname_limit` with `message`; 429 `rate_limited` |
| DELETE | `/v1/mcp-hostname` | Bearer + relay add-on | → 204 (also when none was active); 403 `relay_addon_required`; 429 `rate_limited` |
| POST | `/v1/mcp-relay/ticket` | Bearer + relay add-on | → 200 `{"ticket","hostname","expiresAt"}`; 404 `no_hostname`; 503 `relay_not_configured`; 403 `relay_addon_required`; 429 `rate_limited` |
| POST | `/v1/mcp-relay/eab` | Bearer + relay add-on | → 200 `{"keyId","hmacKey"}` (a one-time Google Trust Services EAB key); 404 `no_hostname`; 503 `gts_not_configured`; 502 `gts_unavailable`; 403 `relay_addon_required`; 429 `rate_limited` |
| POST | `/v1/mcp-gateway/identity` | Bearer `MCP_GATEWAY_SECRET` | form `code`, `code_verifier`, `redirect_uri` → 200 `{"userId","githubLogin","email","emailVerified":true}`; 400 `invalid_request` / `invalid_grant` / `access_denied`; 401 `unauthorized`; 503 `mcp_gateway_not_configured` (PAN-6242) |
| GET | `/admin` | owner session | the admin screen, or the sign-in page |
| POST | `/admin/login` | — | → 302 to GitHub (purpose `admin`) |
| POST | `/admin/logout` | owner session + csrf | → 302 `/admin` |
| POST | `/admin/grants` | owner session + csrf | form `username`, `note`, `expires`, `cap_gb` → 303 `/admin`, or the page with an error |
| POST | `/admin/grants/:githubId/revoke` | owner session + csrf | → 303 `/admin` |
| POST | `/admin/subscriptions/:subscriptionId/end` | owner session + csrf | **End plan** (PAN-8156) → 303 `/admin`, or 404 page. A second click changes nothing |
| POST | `/admin/pending/:githubId/allow` | owner session + csrf | → 303 `/admin`, or 404 page |
| POST | `/admin/blocks` | owner session + csrf | form `username` → 303 `/admin`; 400 page (invalid username, or the owner), 404 page (GitHub user not found), 502 page (GitHub lookup failed or rate limited) |
| POST | `/admin/blocks/:githubId/unblock` | owner session + csrf | → 303 `/admin`, or 404 page when the account is not blocked |
| GET | `/account` | web session | the account page, or the sign-in page |
| POST | `/account/login` | same-origin `Origin` | → 302 to GitHub (purpose `account`); 403 page cross-site |
| POST | `/account/logout` | web session + csrf | → 302 `/account`, cookie cleared |
| POST | `/account/machines/:environmentId/remove` | web session + csrf | → the question page (PAN-7909); nothing is removed yet. The account page with 404 when the machine is not listed, 503 when the directory is unavailable |
| POST | `/account/machines/:environmentId/remove/confirm` | web session + csrf | form `shown` (the question's sentence about what goes) → 303 `/account`; the question with 409 when that sentence is different or missing; the account page with 404 or 503 as above |
| POST | `/account/devices/:deviceId/revoke` | web session + csrf | → 303 `/account`; the page with 404 "That device is already signed out." when the device is not an active device of the user (PAN-5888) |
| POST | `/account/delete` | web session + csrf | → the confirm page |
| POST | `/account/delete/confirm` | web session + csrf | form `confirm` (the GitHub login, any case) → "Your account is being deleted." with the cookie cleared, or the confirm page with 400 |
| POST | `/account/billing/checkout` | web session + csrf | form `plan` (`monthly` \| `annual` \| `founding`), `relay` (`0` \| `1`) → 200 interstitial with one link to Creem's checkout; the page with 400 "Choose a plan.", 409 (already paid, or founding sold out), 502 (Creem failed) or 503 (billing off) |
| POST | `/account/billing/relay` | web session + csrf | form `action` (`add` \| `remove`) → 303 `/account`; the page with 404 (no paid subscription), 409 (subscription cancelled), 502 or 503 |
| POST | `/account/billing/portal` | web session + csrf | → 200 interstitial with one link to the Creem customer portal; the page with 404 (no subscription), 502 or 503 |
| POST | `/webhooks/creem` | `creem-signature` HMAC | raw Creem event → 200 `{"ok":true}` (also for events ignored as not ours), 200 `{"ok":true,"duplicate":true}`, 400 `invalid_event`, 401 `invalid_signature`, 503 `unknown_subscription` (Creem retries) or 503 `billing_not_configured` |

Bearer failures: `invalid_token`, `device_revoked` and `account_deleted` → 401 `{"error":<code>}` with `WWW-Authenticate: Bearer error="invalid_token"`; an expired grant → 403 `{"error":"grant_expired"}` except where noted.

## RPC contract

`src/index.ts` exports `class AccountRpc extends WorkerEntrypoint<Env>` with `verifyDevice(token: string): Promise<VerifyResult>`, `deviceStatus(deviceId: string): Promise<DeviceStatusResult>` (PAN-5701: `{ active: true }`, or `{ active: false, reason }` for an unknown device, a revoked device or a deleted account; the connect and share Workers use it to re-check open sockets), for the vault Worker (PAN-4297) `vaultEntitlement(userId: string): Promise<VaultEntitlementResult>` (`{ ok: true, entitlement }` by the same rule as `verifyDevice`, or `{ ok: false, error }` with `account_deleted`, also for an unknown account, or `no_access`), and, for the share Worker's browser sign-in (PAN-4481), `redeemWebCode(input: RedeemWebCodeInput): Promise<RedeemResult>` and `signOutDevice(token: string): Promise<SignOutResult>`, and, for the connect Worker's install owner check (PAN-6957), `redeemConnectCode(input: RedeemConnectCodeInput): Promise<RedeemConnectCodeResult>`. Other Workers reach it through a service binding (`"services": [{ "binding": "ACCOUNT", "service": "overdeck-account", "entrypoint": "AccountRpc" }]`), never over the public internet. Types live in `src/contract.ts`:

```ts
type VerifyResult =
  | { ok: true; userId: string; githubId: number; githubLogin: string; deviceId: string; entitlement: Entitlement }
  | { ok: false; error: 'invalid_token' | 'device_revoked' | 'grant_expired' | 'account_deleted' };
interface AccountDataHolder { deleteAccountData(userId: string): Promise<{ deleted: true }> }
interface RedeemWebCodeInput { code: string; codeVerifier: string; redirectUri: string }
type RedeemResult =
  | { ok: true; accessToken: string; deviceId: string; label: string }
  | { ok: false; error: 'invalid_request' | 'invalid_grant' | 'access_denied' };
type SignOutResult = { ok: true } | { ok: false; error: VerifyError };
interface RedeemConnectCodeInput { code: string; codeVerifier: string; redirectUri: string; state: string }
type RedeemConnectCodeResult =
  | { ok: true; userId: string; githubLogin: string }
  | { ok: false; error: 'invalid_request' | 'invalid_grant' | 'access_denied' };
```

`redeemWebCode` applies exactly the rules of `POST /oauth/token` (single use, 5-minute expiry, identical redirect, S256 verifier, allowlist re-check) and refuses with `invalid_request` any `redirectUri` that is not the share redirect. `signOutDevice` revokes the token's own device with `revoked_by = 'user'`; a device whose grant lapsed still signs out.

`redeemConnectCode` (PAN-6957) answers `invalid_request` when `CONNECT_BASE_URL` is unset or the `redirectUri` is not one of the three owner URLs. Otherwise it deletes the `connect_codes` row first, so a code is single use even when the redeem fails. A missing or expired row, another `redirectUri` or `state`, a malformed verifier or a failed S256 check answers `invalid_grant`; an account deleted, being deleted or no longer allowed answers `access_denied`. Success answers `{ ok: true, userId, githubLogin }` and mints nothing.

`verifyDevice` is one D1 statement per call (no cache; the subscription rows join in as a JSON subquery), so revocation is immediate. `entitlement` comes from `entitlementFor(grant, billing, owner)` and has the shape below; `GET /v1/me` returns the same object. The values follow the precedence table in "Billing" below: a paying account is `anywhere`; otherwise a grant whose `entitlement` column is `free` is `free`, any other grant and the owner are `tester`.

```ts
interface Lapse { lapsedAt: number; graceEndsAt: number; deletesAt: number } // ms since epoch
interface Entitlement {
  plan: 'free' | 'tester' | 'anywhere';
  storageBytesCap: number;
  maxDevices: number | null;        // directory machines; null = unlimited
  relay: boolean;                   // relay fallback allowed
  inbox: boolean;                   // webhook inbox allowed
  vaultMaxMachines: number | null;  // machines syncing the hosted vault; null = unlimited
  lapse: Lapse | null;              // only when plan is 'free' and a lapsed subscription exists
}
```

### The free entitlement (PAN-2356)

An allowlisted account is `tester` unless its grant says `free`; `tester` carries the paid Anywhere tiers (unlimited directory machines, the relay add-on and the webhook inbox) at no charge. A **free** account is an allowlisted GitHub id whose grant row has `entitlement = 'free'`; the connect service (`docs/CONNECT-SERVICE.md`) then limits it to 3 directory machines and refuses the relay and the inbox. An open sign-up (PAN-5455) writes exactly such a grant, with `granted_via = 'open-signup'` and a NULL storage cap (1 GiB for `free`). Set or clear it with Wrangler (operator only):

```bash
cd services/account
npx wrangler d1 execute overdeck-account --remote --command "UPDATE grants SET entitlement = 'free' WHERE github_id = 12345"
npx wrangler d1 execute overdeck-account --remote --command "UPDATE grants SET entitlement = 'tester' WHERE github_id = 12345"
```

The change applies on the account's next `verifyDevice`, so a connected machine sees it when its directory socket next reconnects.

### Sign-up mode (PAN-5455)

`SIGNUP_MODE` is a Worker var, `open` in the committed `wrangler.jsonc` (PAN-8155; "Sign-up is open" says how it was opened and how to close it). `parseSignupMode` trims and lowercases it: `open` means open, and unset, empty or `invite` means invite. Any other value also means invite, and the admin screen shows a warning naming the raw value; a typo never returns 503 or opens sign-up.

**Admission** (`src/sign-in.ts` `resolveSignIn`, `src/signup.ts` `admitOpenSignup`), for an identity that is not the owner and has no active grant or live subscription:

1. A blocked GitHub id is refused and writes nothing. The reason is `account_blocked` in open mode and `invite_only` in invite mode, so invite mode sends no new wire value.
2. In invite mode the rest is as before: the `pkce` and `device` purposes write a pending attempt, the account page writes none, and the reason is `invite_only`.
3. In open mode a **new account** (no `users` row for the GitHub id) must pass the per-IP `signup` bucket, then the `signup-global` bucket. A refusal returns `signup_limited` and writes no grant, no `users` row and no pending attempt. The per-IP bucket is hit first, so an IP over its limit never uses up the global allowance.
4. In open mode the identity then gets a `free` grant with `granted_via = 'open-signup'`, no expiry and a NULL cap, and any pending attempt for it is deleted, in one batch. An **expired** grant is overwritten (entitlement `free`, `granted_at` now, no expiry, NULL cap, note kept); an active grant is never overwritten. An identity with a `users` row is not new, so it does not count against the limits.

Every later gate (`isAllowed` at minting, `lookupDevice`, the account-page session check, billing's refusal check) reads the grant row, so none of them reads the mode. Switching back to invite keeps every open-signup grant: only new sign-ups return to the pending-attempt flow. Open mode never writes a pending attempt; rows left from invite mode expire after 30 days.

The limits are code constants in `LIMITS` (`src/rate-limit.ts`): 5 new accounts per 24 hours per client IP and 200 in total per 24 hours. The window is a fixed window from its first hit, not a UTC day. The per-IP key is the hashed full address, so an IPv6 client that rotates addresses inside its /64 is held only by the global cap.

**Blocks** (`blocked_accounts`, `src/grants.ts`). A block row is keyed by GitHub id. **Revoke** (admin screen, `revokeGrant`) now also blocks the account, in both modes, so a revoked account cannot sign up again. **Block an account** blocks any GitHub account by username, with or without a grant, and revokes it the same way. **Add an account** and **Allow** lift a block in the same batch as the grant; **Unblock** lifts it and grants nothing. The owner cannot be blocked. Self-deletion does not block, and a block survives account deletion.

Revoking devices also closes their open directory sockets at once (PAN-5701): `revokeDevice`, `revokeAllForUser` and the operator grant revoke push `POST /revoke-device` to the account's Directory object in the connect Worker, which also deletes the client records of those devices: name, key and push token of a phone or connector (PAN-7699). The answer `{ closed, forgotten }` confirms the deletion, and only then `devices.directory_forgotten_at` is set (`src/directory-forget.ts`); a 200 without a number in `forgotten` is an older connect Worker and confirms nothing. The hourly cron pushes every revoked device without that value again, oldest first, 25 a run, one attempt each, until the directory confirms it; devices of an account deletion are left to the deletion job. The connect and share Workers' 10-minute `deviceStatus` re-check closes the sockets of a device in the meantime; it deletes nothing. A grant that lapses on its own is not pushed and is not part of the re-check yet: those sockets see it when they reconnect.

## Billing

PAN-4294. Creem (`https://api.creem.io`, test mode `https://test-api.creem.io`) is the payment provider and merchant of record. Code: `services/account/src/billing/`. Billing is on only when `CREEM_API_KEY`, `CREEM_WEBHOOK_SECRET`, `CREEM_API_BASE` and `CREEM_PRODUCTS` are all set and valid (`parseBillingConfig`); otherwise every billing route answers 503 and the account page keeps "Billing is not available yet.".

**Products.** Creem's upgrade call works on single-item subscriptions only, so each combination is its own Creem product. `CREEM_PRODUCTS` maps these six keys to Creem product ids:

| Key | Price |
| --- | --- |
| `anywhere_monthly` | &#36;10 a month |
| `anywhere_monthly_relay` | &#36;13 a month with the relay |
| `anywhere_annual` | &#36;96 a year |
| `anywhere_annual_relay` | &#36;126 a year with the relay |
| `founding_annual` | &#36;60 a year (founding price) |
| `founding_annual_relay` | &#36;90 a year with the relay (founding price) |

Adding or removing the relay moves the subscription to the paired key with `proration-charge-immediately`: adding it charges the difference for the rest of the period at once, and removing it refunds that difference at once (both seen in test mode, PAN-8156). Switching between monthly and annual is not offered in-app: the user cancels in the Creem portal and subscribes again. The display prices live in `billing/catalog.ts` and must match the Creem products; Creem's checkout shows the binding price.

**Founding price.** Annual only, locked while subscribed. A founding checkout is refused when founding subscription rows plus open founding reservations younger than 60 minutes reach 500, or when `FOUNDING_ENDS_AT` is set and has passed. The count and the reservation insert are one SQL statement, so two checkouts cannot both take the 500th place. A reservation that is replaced or fails is expired, never deleted, so a late payment on its Creem link still maps to the user.

**Entitlement.** First match wins (GiB = 1024³ bytes):

| Case | plan | storageBytesCap | maxDevices | relay | inbox | vaultMaxMachines | lapse |
| --- | --- | --- | --- | --- | --- | --- | --- |
| paid access, any account including the owner | `anywhere` | max(100 GiB, grant cap) | null | the product's relay | true | null | null |
| owner | `tester` | 5 GiB | null | true | true | null | null |
| active grant `free` | `free` | grant cap or 1 GiB | 3 | false | false | 2 | from billing |
| any other active grant | `tester` | grant cap or 5 GiB | null | true | true | null | null |
| no active grant, a subscription row not revoked | `free` | 1 GiB | 3 | false | false | 2 | from billing |

**Paid access.** A subscription row gives paid access while it is not revoked, has a `paid_through`, and either its status is `active`, `trialing`, `scheduled_cancel` or `canceled` and now is before `paid_through`, or its status is `past_due` and now is before `paid_through` + 7 days (Creem is retrying the card). `paused`, `unpaid`, `expired` and unknown statuses give none. `canceled` keeps access to the end of the paid period because the portal cancels immediately. **End plan** sets `ended_at`, and access ends there when that is earlier; no later event clears it. When several rows give access, one that is not `canceled` wins over a `canceled` one, and after that the later end wins, so a new plan counts from its first day (PAN-8156). `paid_through` moves only forward, and only from `subscription.paid` and `checkout.completed` events, whatever order they arrive in.

**Lapse.** When no row gives paid access and a non-revoked row was paid at some point, `lapsedAt` is when the last access ended, `graceEndsAt` = `lapsedAt` + 30 days and `deletesAt` = `lapsedAt` + 60 days. At `lapsedAt` the plan becomes `free` at once: the relay and the inbox stop, and registered directory machines keep their rows (the directory refuses only new machines past 3). Subscribing again before `deletesAt` restores everything. The hosted vault enforces the rest (contract item 6 below). While no `VAULT` is bound, the page says only "Your Anywhere plan ended on <date>. You can subscribe again at any time."

**Plan changes on connected machines (PAN-8156).** `deviceStatus` answers the plan too. The directory asks it again every 10 minutes for each open socket (`DEVICE_RECHECK_MS`) and closes a socket whose plan changed with code 1012. The machine or phone connects again and gets the new plan with its `hello`. So a purchase, a change of the relay and a lapse reach every connected device within 10 minutes.

**Webhook.** `POST /webhooks/creem` checks `creem-signature` (lowercase hex HMAC-SHA256 of the raw body, compared in constant time), skips an event id it has already applied, and writes the change and the `billing_events` row in one batch, so a failed apply is retried by Creem. `checkout.completed` completes our `checkouts` row, found by `request_id` (we send our checkout id) or by `metadata.overdeck_checkout_id`. `subscription.*` events find the user by `metadata.overdeck_user_id`, then the existing subscription row, then the checkout that created it; never by email. An unresolved subscription answers 503 (Creem tries five times in about 6.6 hours, then stops) and is listed on the admin screen from `billing_unresolved`. Product, status and customer follow only the newest event (`created_at` ≥ the row's `last_event_at`). An unknown product and event types this service does not use (`refund.created`, `dispute.created` and others) are recorded and ignored. A subscription that resolves to a deleted or missing user, or to a revoked one (not the owner, no grant row and no subscription row that is not revoked), is stored revoked with a cancel requested and answered `{"ok":true,"cancelled":"gone"|"revoked"}`: its payment may land after the deletion's billing holder or the revoke already ran. The cancel is sent at once and retried by the hourly cron, so the account is not charged again and is not re-admitted.

**Account-page actions.** Checkout, relay and portal are the `/account/billing/*` routes above. Checkout and portal answer an interstitial page with one link to Creem instead of a redirect, because the page's CSP allows form posts only to the service itself and GitHub.

**Refunds.** A refund or dispute does not end paid access by itself, because a refund can be partial or for the relay only. The operator refunds in the Creem dashboard and then presses **End plan** on the admin screen ("Running the paid plans" below).

**Webhook alert (PAN-8156).** `GET /healthz/billing` answers `failing: true` when one of these is true: an event no account matched is older than an hour and was tried again within the last day; a running subscription's paid time ended more than a day ago without news; or Creem calls a checkout completed whose event never arrived. The hourly cron asks Creem for the third one, for checkouts that are 1 to 8 hours old. `scripts/ci/account-deletion-watch.mjs` reads the route and opens one GitHub issue, without an id or a count. Code: `src/billing/health.ts`.

### Running the paid plans

What to do when a buyer writes or an alert opens. Two pages are needed: the [admin screen](https://account.overdeck.ai/admin) and the Creem dashboard, store Overdeck, with Test Mode **off**. Find the person on the admin screen by their GitHub login; the table **Paid plans** shows their subscription id, which finds them in Creem. Never put a login, an e-mail address or a subscription id into a GitHub issue.

| What happened | Where to look | What to press | What to write to the buyer |
| --- | --- | --- | --- |
| **They want their money back** | Creem: the subscription's payments | In Creem, refund the payment. A relay that was added later is a payment of its own: refund both. Then **End plan** on the admin screen. For a refund of the relay only, do not press **End plan** | "I refunded <amount>. Your Anywhere plan ended today and your account is a free account now. You can buy again at any time." |
| **A dispute (chargeback)** | Creem sends you an e-mail and shows the dispute | Answer it in Creem. If you accept it, press **End plan**. Do not refund as well, because the bank already returned the money. **Revoke** only for fraud: it also blocks the account | Nothing while the dispute is open; Creem handles it |
| **"I paid, but I have no plan"** | Admin screen: **Paid checkouts without a webhook event** and **Webhook events not matched to an account** | In Creem, open the webhook, find the event and send it again. The row goes away and the plan is there | "Your payment arrived, but the message about it did not. Your plan is active now. Connected machines follow within 10 minutes." |
| **"My plan does not work on my machine"** | **Paid plans** shows the plan. Ask for the output of `pan account status` | Nothing, if `Plan:` is right. If it shows `Free account`, the machine is signed in to another GitHub account: compare the login | "Run `pan account logout` and `pan account login` with the account that bought the plan." |
| **Their payment fails** | **Paid plans** shows "Past due" | Nothing. The plan works for 7 more days while Creem tries the card again | "Your card was refused. Change it under Manage billing on account.overdeck.ai/account." |
| **"Creem says my access has ended"** | **Paid plans** shows the plan with "paid through <date>" | Nothing. The Creem portal says this when it cancels at once; our plan still runs to that date | "Your plan keeps working until <date>. Creem's page is about the subscription, which will not renew." |
| **They cancelled by mistake** | Creem: status `scheduled_cancel` or `canceled` | Nothing | `scheduled_cancel`: "Resume it under Manage billing." `canceled`: "Buy the plan again; the new one starts today." |

**The alert "payment webhooks from Creem are failing".** Go through these in order:

1. Open the admin screen and note which section has rows: events, renewals or paid checkouts.
2. In Creem, open the webhook for `https://account.overdeck.ai/webhooks/creem`. It must be enabled. Look at its last deliveries.
3. Answers with 401 mean a wrong secret: `CREEM_API_KEY="$(cat <key file>)" npx tsx scripts/anywhere/creem-setup.ts --mode live --install-secret` puts the right one into the Worker. Answers with 503 `unknown_subscription` mean that no account belongs to the event: someone bought through a link that is not ours, or the account is deleted. Refund such a payment.
4. Send the failed events again from Creem. Creem itself stops after five tries, about 6.6 hours.
5. A renewal without news: if Creem shows a newer payment, send its event again. If Creem no longer has the subscription, press **End plan**.
6. When the sections are empty, close the GitHub issue by hand. Nothing closes it for you, and no new alert opens while it is open, so a later failure would stay silent. An event no account matched stops counting one day after its last try. If Creem can no longer send the event of a paid checkout, its row goes away 7 days after the checkout expired; before that, make sure that the buyer has the plan or their money back.

An account that was just deleted can leave one payment record for up to an hour, because Creem's own message about the cancel arrives after the deletion; the hourly job removes it.

**Subscription cancels failing** lists plans that must be cancelled at Creem and are not. Cancel them by hand in the Creem dashboard, otherwise the person is charged again.

## Hosted vault contract

Fixed here for PAN-4297, which implements it in `services/vault` ([VAULT-SERVICE.md](VAULT-SERVICE.md)):

1. **Auth.** Every vault request carries `Authorization: Bearer odd_…`. The vault calls `env.ACCOUNT.verifyDevice(token)` and refuses anything but `ok: true`.
2. **Storage cap.** One Durable Object per vault holds `usedBytes`. Before it accepts an object `PUT`, the vault calls `quotaDecision(entitlement, usedBytes, incomingBytes)` from `services/account/src/contract.ts`; `{ allowed: false, reason: 'quota_exceeded', capBytes, usedBytes }` → 507 `{"error":"quota_exceeded","capBytes":…,"usedBytes":…}` and nothing is written. The rule is exactly `usedBytes + incomingBytes > storageBytesCap`. An object counts with its size, at least 8 KiB, and `usedBytes` includes what running uploads have reserved. Refs do not count; they have their own allowance. Re-putting an existing id is free (content-addressed). The cap comes from the entitlement: 1 GiB for `free`, 5 GiB (5,368,709,120 bytes) for `tester` and the owner, at least 100 GiB for `anywhere`; the operator may set a different cap per grant on the admin screen.
3. **CAS.** Refs live in the per-vault Durable Object's storage and change only in batches (`POST /v1/refs/batch`). Each op names the version it expects, the SHA-256 hex of the ref's value, or `null` for a ref that must not exist. All refs of a batch change in one transaction; one mismatch → 412 and nothing is written.
4. **Chunks** live in R2 under content-derived keys; immutable.
5. **Deletion.** The vault's RPC entrypoint implements `AccountDataHolder.deleteAccountData(userId)` idempotently, deleting every R2 object and the Durable Object's storage for that user's vault within 24 hours. It throws until nothing is left, so the job keeps the holder and asks again. The account service's optional `VAULT` service binding points at it (`"services": [{ "binding": "VAULT", "service": "overdeck-vault", "entrypoint": "VaultRpc" }]`).
6. **Lapse** (PAN-4294). When `entitlement.lapse` is set the account was a subscriber. During the grace period (`lapsedAt` to `graceEndsAt`) all vault data stays readable and `pan vault migrate` works; writes follow the free cap, so a vault over 1 GiB is read-only. During the export window (`graceEndsAt` to `deletesAt`) the same holds and the account page warns of deletion. At `deletesAt` a vault holding more than the free cap is deleted entirely and the account continues as Free; a vault within the cap is kept. The vault asks `AccountRpc.vaultEntitlement` itself, because an idle vault gets no request: once a week while it holds more than 1 GiB, and again at `deletesAt`. Only a fresh answer with `deletesAt` in the past deletes it. `vaultMaxMachines` limits how many machines sync the vault (2 on `free`, unlimited otherwise). This deletion is the vault's job; `pan vault migrate` is never gated.

## MCP relay hostnames and tickets (PAN-5490)

The MCP relay gives a hosted bot a public HTTPS MCP URL without Tailscale: TLS passes through the relay at `<label>.mcp.overdeck.ai` to the machine (design: `.pan/drafts/PAN-5058.md`). This service owns the hostname registry and signs the relay tickets. The wire rules shared with the relay and the dashboard are in `packages/contracts/src/mcp-relay.ts`.

- **Hostnames.** A relay hostname is `<label>.mcp.overdeck.ai`. The label matches `^[a-z][a-z2-7]{11}$`; the server picks it at random and never allocates the reserved labels (`relay`, `mcp`, `www`, `api`, `admin`, `status`).
- **One per device, sticky.** The `mcp_hostnames` table holds at most one active hostname per device. `POST /v1/mcp-hostname` returns the device's active hostname, or allocates one. A proven re-sign-in keeps the device id, so it keeps the hostname. A released row is kept, so a released label is never allocated again; when the account is deleted, the row loses its account and device ids (see "Account deletion").
- **Limit.** At most 5 active hostnames per account. The count and the insert are one SQL statement, so concurrent claims cannot pass it.
- **Release.** A hostname is released by `DELETE /v1/mcp-hostname`, by a device revoke (`DELETE /v1/devices/:id`, sign-out, Remove machine on the account page), by an operator revoke or block (every hostname of the account), and by account deletion (every hostname of the account).
- **Guard order.** Each of the four routes checks the device token first (401, or 403 `grant_expired`), then the per-device `mcp-relay` rate limit (429), then the relay add-on (403 `relay_addon_required`). The ticket route then needs `MCP_RELAY_TICKET_KEY` (503 `relay_not_configured`) and an active hostname (404 `no_hostname`).
- **Tickets.** A relay ticket is `<base64url(payloadJson)>.<base64url(HMAC-SHA256(key, payloadJsonBytes))>`, with base64url unpadded and the key `MCP_RELAY_TICKET_KEY`. The payload is `{ v: 1, hostname, userId, deviceId, iat, exp }` with times in milliseconds, and `exp` is `iat` plus 10 minutes. The machine presents the ticket to the relay; the device token never goes to the relay. The relay verifies the ticket with the same key.
- **Google Trust Services EAB keys (PAN-5495).** `POST /v1/mcp-relay/eab` gives the machine one External Account Binding key for its fallback CA (`docs/MCP-RELAY.md` "Fallback CA: Google Trust Services"). Guard order: the same three checks as above, then `GTS_SERVICE_ACCOUNT_JSON` (503 `gts_not_configured`), then an active hostname (404 `no_hostname`), then the per-device `mcp-relay-eab` bucket (429 with `Retry-After`), counted last so a refused request never uses one of the device's 10 daily keys. The service signs an RS256 assertion with the service account's key, exchanges it at `https://oauth2.googleapis.com/token` for an access token (scope `cloud-platform`, cached until 5 minutes before it expires), and calls `POST https://publicca.googleapis.com/v1/projects/<project_id>/locations/global/externalAccountKeys`. Each Google call times out after 10 s; a refusal or a bad answer is 502 `gts_unavailable` with a short `detail` code. No key is stored, and the access token, the service-account key and the HMAC key are never logged.
- **Messages.** A refused add-on check answers `{"error":"relay_addon_required","message":"Public MCP through overdeck.ai needs the relay add-on. Add it on account.overdeck.ai/account#plans, or publish Public MCP with Tailscale Funnel."}`. The limit answers `{"error":"hostname_limit","message":"This account already has 5 relay hostnames. Remove a machine you no longer use on your account page, then try again."}`.

## Organizations (PAN-2608)

An organization (UI label **Team**) is one opt-in shared instance: accounts, the projects they share, and who may do what. It lives here because this service already holds verified identities and answers while a member's machine is offline. Org rows reference only `users.user_id`; `github_login` is display only. The allowlist (`grants`) and the service owner (`isOwner()`) are unrelated: an org never puts anyone on the allowlist, and no org code calls `isOwner()`. The logic is `src/factory-teams.ts`; the handlers are `src/teams-api.ts`.

**Tables** (`migrations/0013_orgs.sql`; times are INTEGER milliseconds):

| Table | Holds |
| --- | --- |
| `orgs` | `org_id` (UUID), `name` (1..80 chars), `created_by`, `created_at`, `dissolved_at` (set when the last member's account is deleted) |
| `org_members` | one row per member: `org_role` `owner`, `admin` or `member`, and `joined_at`; primary key `(org_id, user_id)` |
| `org_projects` | `project_id` (UUID, the only project id stable across machines), `name`, optional `repo` hint (`owner/name`, display only), `registered_by`, `registered_at` |
| `org_access` | durable access: `scope` `instance` (every project, `project_id = ''`) or `project` (one project), and `access_role` `owner`, `editor` or `viewer`; a CHECK refuses an `instance` row that names a project |
| `org_invitations` | `code_hash` (SHA-256 of the `odi_<64 hex>` code; the code itself is never stored), `invitee_github_id`, `org_role` `admin` or `member`, optional access, `expires_at` (created + 7 days), `accepted_at` and `accepted_by`, `revoked_at` |
| `org_events` | the append-only membership history: `actor_id`, `action`, `subject_id`, `detail` JSON (role names, project and invitation ids; never a code) |

**Routes.** All JSON, all `Authorization: Bearer <device token>`, all after `authenticateRequest` (401 for a bad token, 403 `grant_expired` for an expired grant). Then: an unknown or dissolved org → 404 `org_not_found`; a caller who is not a member → 403 `not_a_member`; a role refusal → 403 `forbidden`; a bad body → 400 `invalid_request` with `field`. No route reads a header, query or body field about session roles, so a session role (PAN-658) can never raise a durable one. No route has a rate-limit bucket; the routes that add rows or give access (A1, A4, A6, A8, A9, and A10 with a role) answer 429 `rate_limited` after 500 changes of one account in 24 hours (see "Rate limits").

| # | Method and path | Body | Success | Other errors |
| --- | --- | --- | --- | --- |
| A1 | `POST /v1/orgs` | `{ name, project: { name, repo? } }` | 201 `{ org, project, membership }`; the creator is org `owner` with `instance` access `owner` | — |
| A2 | `GET /v1/orgs` | — | 200 `{ orgs: [{ orgId, name, orgRole }] }`, live orgs only | — |
| A3 | `GET /v1/orgs/:orgId` | — | 200 `{ org, projects, members, invitations? }`; `invitations` (pending only, never a code) for owners and admins | — |
| A4 | `POST /v1/orgs/:orgId/projects` | `{ name, repo? }` | 201 `{ project }`; owner or admin | — |
| A5 | `GET /v1/orgs/:orgId/membership?project=<projectId>` | — | 200 `{ ok: true, orgId, projectId, orgRole, access, accessSource }` | 404 `project_not_found` |
| A6 | `POST /v1/orgs/:orgId/invitations` | `{ githubLogin, projectId, orgRole, access }`, where `access` is `{ scope, role }` or null | 201 `{ invitationId, code, expiresAt, invitee: { githubId, githubLogin } }`; the only response that carries a code | 404 `unknown_account`, 409 `ambiguous_login`, 409 `already_member`, 404 `project_not_found` |
| A7 | `DELETE /v1/orgs/:orgId/invitations/:invitationId` | — | 204 | 404 `invitation_not_found` (unknown, revoked or accepted) |
| A8 | `POST /v1/invitations/accept` | `{ code }` | 200 `{ org, project, membership }` | in this order: 404 `invitation_not_found`, 410 `invitation_revoked`, 409 `invitation_used`, 410 `invitation_expired`, 403 `wrong_account`, 404 `org_not_found`, 409 `already_member` |
| A9 | `PATCH /v1/orgs/:orgId/members/:userId` | `{ orgRole }` | 200 `{ member }`; owners only; an unchanged role appends no event | 404 `member_not_found`, 409 `last_owner` |
| A10 | `PUT /v1/orgs/:orgId/members/:userId/access` | `{ scope, projectId?, role }`, where `role: null` removes the row | 200 `{ member }`; an unchanged role appends no event | 404 `member_not_found`, 404 `project_not_found` |
| A11 | `DELETE /v1/orgs/:orgId/members/:userId` | — | 204; also deletes the member's access rows | 404 `member_not_found`, 409 `last_owner` |
| A12 | `GET /v1/orgs/:orgId/events?limit=<1..200>` | — | 200 `{ events: [{ eventId, at, action, actor, subject, detail }] }`, newest first, default 100; owners and admins | 400 `invalid_request` with field `limit` |

**Effective access** for a project is the higher of the member's `instance` row and that project's row (`owner` > `editor` > `viewer`); the instance row wins a tie, and `accessSource` names the row used. An org role alone gives `access: null`.

**Role rules (D-6)**, enforced only in `factory-teams.ts` and `teams-api.ts`:

| Action | org owner | org admin | org member |
| --- | --- | --- | --- |
| Read org, projects, members | yes | yes | yes |
| Read membership history, pending invitations | yes | yes | no |
| Register a project | yes | yes | no |
| Invite with org role `member` | yes | yes | no |
| Invite with org role `admin` | yes | no | no |
| Revoke a pending invitation | yes | yes | no |
| Set or remove an access row | yes | yes (not on an owner or admin) | no |
| Change an org role | yes | no | no |
| Remove a `member` | yes | yes | self only |
| Remove an `admin` or `owner` | yes | self only | — |

**Writes.** Every mutation writes its rows and its one event in one `DB.batch`, so a failure leaves no partial rows. The last-owner guard is part of the write's own predicate (`org_role <> 'owner' OR (SELECT COUNT(*) … org_role = 'owner') > 1`), never a separate read, so two owners demoting each other at once cannot both succeed. An accept consumes the code with one conditional update; the member, access and event inserts are guarded on that update, so two concurrent accepts consume a code at most once, and a member-row conflict rolls the whole batch back as 409 `already_member`. A repeated request changes nothing and appends no event.

**Invitee lookup (D-4).** A6 resolves `githubLogin` (a leading `@` is ignored) to the live `users` row with that login, case ignored. No row → 404 `unknown_account`: the person must sign in to overdeck.ai once. Two rows (a stale login another account later took) → 409 `ambiguous_login`. The invitation stores that row's immutable `github_id`, and A8 compares the accepting account's `github_id`, so a later login rename cannot redirect an invitation. No call goes to GitHub.

## Account deletion

Deleting an account (the account page's **Delete account**) first takes the account out of every org (`removeAccountFromOrgs`, PAN-2608 D-8, one idempotent batch): pending invitations addressed to its `github_id` are revoked; its `org_members` and `org_access` rows are deleted with a `member.left` event each; in each org it leaves with members but no owner, the earliest-joined admin, else the earliest-joined member, becomes owner with an `owner.promoted` event; and each org it leaves empty gets `dissolved_at`, so A5 then answers 404 `org_not_found`. Then it runs one batch: `users.deleted_at` set, every device revoked (`revoked_by = 'account-deletion'`), the account's MCP relay hostnames released, the grant and pending row deleted, every web session, `mcp.overdeck.ai` gateway code (PAN-6242), connect code, sign-in code, device grant and sign-in confirmation deleted, and a `deletion_jobs` row opened listing the bound data holders (`billing` when billing is configured, then `vault` when `VAULT` is bound, then `directory` when `DIRECTORY` is bound; `[]` when none is). The job runs immediately via `ctx.waitUntil` and again every hour (see `src/maintenance.ts`): each pending holder is asked to `deleteAccountData(userId)`; a failure increments `attempts` and stores a 200-character `last_error`; a holder that is no longer bound stays pending with `last_error = 'holder <name> not bound'`. The `directory` holder calls `POST /delete-account` on the account's Directory Durable Object in the connect Worker, which closes every machine and phone socket and empties its tables (machine labels, public keys, phone push tokens, approvals, relay use, sealed inbox events); a non-200 is recorded as `directory delete failed: HTTP <status>`. It answers 503 while a connection to Linear, Slack, Google Chat or Jira could not be removed; everything else is empty by then, and the next hourly pass tries the connections that are left (PAN-7695). The `billing` holder asks Creem to cancel, mode `immediate`, each of the user's subscriptions Creem has not ended (a 404 counts as cancelled), then deletes the user's `subscriptions` and `checkouts` rows; while any cancel fails, the job keeps `billing` pending with `last_error = 'billing cancel pending'` and the failing row shows on the admin screen. No refund is issued by code. Before the holders, each pass of the job removes the account's ids from the rows that stay (below). When no holder remains and that clean-up succeeded, the user's device and user rows are deleted and `completed_at` is set; a failed clean-up increments `attempts`, stores `last_error` starting `forget rows:` and leaves the job open for the next pass. With no holders bound the job completes in the same request. Every device token of a deleting account is refused as `account_deleted` until the rows are gone, then as `invalid_token`. The admin screen flags jobs older than 24 hours as overdue. A block row is not deleted (PAN-5455 D-9), so a blocked account stays blocked after deletion; an account that deleted itself can sign up again in open mode as a new account.

**Rows that stay (PAN-7698).** `forgetDeletedAccounts` (`src/forget-accounts.ts`) is one set-based batch that treats every id without a live `users` row (`deleted_at IS NULL`) as deleted. It runs at the start of each job pass and once every hour, so it also cleans up accounts deleted before it existed. The id of a deleted account or its device becomes the constant `deleted-account`; the API shows it with a null login. What happens to each row:

| Row | What happens |
| --- | --- |
| `mcp_hostnames` | The label and its times stay, so the label is never allocated again; the account id and device id are replaced |
| `org_events` of a team that has members | Stays for the other members; `actor_id` and `subject_id` are replaced |
| `orgs.created_by`, `org_projects.registered_by`, `org_invitations.created_by` | Replaced; the team and its pending invitations go on |
| `org_invitations` addressed to or accepted by the account | Deleted, because it holds the GitHub id; the history keeps the event |
| A team without members (`dissolved_at` set) | Deleted with its projects, invitations, access rows and history |
| `blocked_accounts` | Keeps the GitHub id and login, so the block survives and the operator can lift it |
| `deletion_jobs` | Kept for 30 days after completion, to show that the deletion was done |
| Restore history, log lines | Kept |

**Overdue alert (PAN-7698).** `.github/workflows/account-deletion-watch.yml` runs `scripts/ci/account-deletion-watch.mjs` every six hours. It reads `GET /healthz/deletions` and, when a deletion is overdue or the route cannot be read, opens one GitHub issue assigned to the repository owner, so GitHub also sends them mail. It runs outside the Worker, so it also works when the Worker's cron is dead; it needs no secret of its own, and the issue holds no account id. While the route answers 404 it only prints a notice.

Grant expiry, operator revoke and deletion are distinct: an **expired grant** keeps the devices and makes `verifyDevice` answer `grant_expired` (re-allowing restores access without a new sign-in); an **operator revoke** deletes the grant, blocks the GitHub id (PAN-5455) and revokes every device of that account (`revoked_by = 'operator'`), keeping the user row, and marks its subscriptions revoked and cancels them in Creem (failed cancels retry hourly); **deletion** is the above.

The hourly cron (`0 * * * *`) also purges expired `auth_requests`, `auth_codes`, `gateway_codes`, `connect_codes` (PAN-6957), `admin_sessions` and `user_sessions`; `device_grants` one hour past expiry; `pending_attempts` 30 days after their last attempt; devices revoked 90 days ago; rate-limit windows older than their bucket's window, and at least an hour (24 hours for `signup` and `signup-global`); and deletion jobs completed 30 days ago; `billing_events` and `billing_unresolved` rows 30 days old; unpaid `checkouts` 7 days after they expired; and subscription rows of a user that no longer exists once their cancel succeeded. When billing is configured it also retries pending Creem cancels and asks Creem about checkouts that are 1 to 8 hours old and have no event (PAN-8156). Before the purge, it pushes up to 25 revoked devices that the directory has not confirmed (PAN-7699).

**Restore history.** A deleted row leaves the live database, not its history. D1 [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) is always on and can restore the database to any minute within the last 7 days (Workers Free) or 30 days (Workers Paid). Any text that promises a retention time for account data must allow for it (PAN-7088): `configuration/mcp.mdx` and `docs/legal/privacy.md` say "up to 30 days". A restore also brings deleted accounts back: before a Time Travel restore, save the `deletion_jobs` rows, and delete those accounts again afterwards.

## Account page

`https://account.overdeck.ai/account` (PAN-4959), server-rendered HTML with no JavaScript, for any allowlisted user or subscriber. Every value is escaped; prices appear only in the Billing section, and only when billing is configured.

**Sign-in.** Without a valid web session the page shows "Sign in with GitHub" (in open mode the line above it adds "Signing in with a GitHub account that has no overdeck.ai account creates a free one."), which posts to `/account/login` and runs the GitHub leg with purpose `account`. Then, in order: an account being deleted gets 403 "This account is being deleted."; the owner, an active grant or a subscriber with a row that is not revoked gets a session; an existing user whose grant expired also gets a session (as `GET /v1/me` allows), so they can still see the page and delete the account; anyone else gets the invite-only page and **no** pending-attempt row (invitations keep coming from device and PKCE sign-ins). In open mode a new GitHub account is admitted as a free account and gets a session; a blocked account gets the 403 "Account blocked" page and a new account over the sign-up limits the 429 "Sign-up paused" page. The device flow renders the same two pages. A session lives in `user_sessions` (SHA-256 of the cookie value, a random csrf token, 12 hours), cookie `__Host-od_account` (`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200`). A session of a user who has neither a grant row nor a non-revoked subscription (for example after an operator revoke) renders "Access to this account was removed." and is deleted. Every POST except `/account/login` must carry the session's `csrf` field and an `Origin` equal to `PUBLIC_BASE_URL`, else 403 "Request rejected."; `/account/login` checks the `Origin` only.

Sections, top to bottom:

1. "Your Overdeck account", "Signed in as <login> (GitHub id <id>)" and **Sign out**.
2. **Plan:** "Anywhere with the relay", "Anywhere", "Free account" or "Tester", from `entitlementFor` of the grant row (whether or not it expired) and the subscription rows; for a paid plan "Paid through <date>" and, on a founding price, "Founding price, locked while you stay subscribed."; access "No expiry", "Expires on <date>" or "Expired on <date>"; "Paid plans are invite-only for now." only when billing is not configured ("Paid plans are not available yet." in open mode).
3. **Relay:** for Tester, "<used> of <cap> GB relay traffic this month" (decimal GB) and "Resets on <first of next month> (UTC).", plus "Relay allowance used; it resets on <date>." when the relay is stopped; for Free, "The relay is not included in the free account."; for Anywhere without the add-on, "The relay is not included in your plan."
4. **Machines:** "<n> of 3 machines" (Free) or "<n> machines" (Tester and Anywhere), and a table of the account's directory machines oldest first (label, Online/Offline, last seen, Overdeck version, **Remove**). Under each label a second line gives the operating system, from D1 `devices.platform` (revoked rows included, so a signed-out machine keeps it), and the time the machine was added, so two machines with one label can be told apart; an unknown part is left out.

   **Remove** asks first, on a page of its own (PAN-7909). The question names the machine, Online or Offline, the last-seen time, a warning when it is online, and everything that goes with it: its Linear, Slack, Google Chat and Jira connections, the number of webhook addresses and the Public MCP address. With nothing attached it says so; when the connect Worker sends no list (an older one) it says that it could not read it, never that there is nothing. **Remove this machine** sends the sentence it showed, and if what is attached differs by then, the question comes again. It then revokes that machine's device token and forgets it in the Directory DO: its open socket closes with 4012, the other machines and phones get the updated directory, and on a free account the slot is free again. "Sign in on it again to add it back."
   **This browser's machine** (PAN-7909): the dashboard's **Manage account** link carries `?machine=<environment id>` when the browser runs on that machine (`canSignIn`, a root session from a trusted local request). The page marks the row with that id, and the question, "This browser's machine". It is only a hint: it marks a row the account already has and decides nothing, and a dashboard reached through an SSH port forward looks local. The value travels in hidden fields through sign-in, question, removal and Cancel. A value that is not an environment id is dropped, an id that is not in the account shows nothing, and it is stored nowhere but in the sign-in's `auth_requests` payload for the length of the GitHub leg.
5. **Devices** (PAN-5888): every active device of the account oldest first (label, type, signed-in time, last used, **Revoke**), or "No device is signed in." Revoke signs that device out (`revoked_by = 'user'`), closes its directory sockets and deletes the directory record of its phone or connector (PAN-7699); a revoked machine stays listed under Machines until it is removed there. This is how a phone, a connector, a browser sign-in or any other device is signed out from elsewhere, because a device token revokes only itself.
6. **Billing:** with billing not configured, "Billing is not available yet. Paid plans are invite-only for now." (in open mode, "Billing is not available yet."). Otherwise:
   - **No paid access:** a form posting to `/account/billing/checkout` with the plans "&#36;10 a month", "&#36;96 a year (&#36;8 a month)" and, while founding places remain, "&#36;60 a year, founding price" followed by "<n> founding places left"; a checkbox "Add the relay: +&#36;3 a month or +&#36;30 a year, 50 GB of relay traffic a month"; and **Subscribe**. After Creem sends the user back (`?checkout=done`) and before the webhook arrives: "Payment received. Your plan changes as soon as Creem confirms it, usually within a minute." A former subscriber also gets **Manage billing**.
   - **Paid:** "<product>, <price>", **Add the relay** or **Remove the relay** (for a subscription cancelled in the portal, "Cancelled. Ends on <date>." and the plan choices instead, with "A new plan starts and is charged today. The days left on the cancelled plan are not added."; for one that Creem ends at the end of the period, "You can resume it in Manage billing."), and **Manage billing (card, invoices, cancel)**; when the last payment failed, "Your last payment failed. Creem is retrying it; update your card in Manage billing."
   - **Lapsed** (above the subscribe form): during the grace period "Your Anywhere plan ended on <date>. Until <date> your hosted data stays readable and subscribing again restores everything."; during the export window "Hosted vault data above the free 1 GB will be deleted on <date>. Export it now with pan vault migrate, or subscribe again."; after it "Hosted vault data above the free 1 GB was deleted on <date>."
7. **Delete account:** a two-step delete. The confirm page asks for the GitHub login (any letter case); a match runs the deletion described above, ends every web session and clears the cookie; a mismatch answers 400 "Type your GitHub login to confirm."

Machines and relay use come from the account's Directory Durable Object in the connect Worker, through the `DIRECTORY` binding (`src/directory-view.ts`); the plan comes from D1, never from the directory. When `DIRECTORY` is unbound, or the call throws or answers non-200, the page still renders, Relay and Machines say "Machines and relay use are unavailable right now." and no Remove button is shown; a Remove in that state answers 503.

## Admin screen

`https://account.overdeck.ai/admin`, server-rendered HTML with no JavaScript. **Sign-in:** a "Sign in with GitHub" button runs the GitHub leg with purpose `admin`; a session is created only when the GitHub id equals `OWNER_GITHUB_ID` (cookie `__Host-od_admin`, `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200`); anyone else gets "This page is for the Overdeck operator." and no row. Every admin POST must carry the session's `csrf` form field and an `Origin` equal to `PUBLIC_BASE_URL`, else 403.

Sections, top to bottom:

1. Header "Overdeck accounts (open sign-up)", or "Overdeck accounts (invite-only)" in invite mode, with sign-out. The sign-in page before it says "Overdeck accounts".
2. "Owner (always allowed): GitHub id …" — the owner has no grant row.
3. The sign-up line: "Sign-up: open. New accounts in the last 24 hours: <used> of <limit>." with "The window resets at <time>." while a window is live, or in invite mode "Sign-up: invite-only. Set SIGNUP_MODE to "open" to let any GitHub account create a free account." An unknown `SIGNUP_MODE` adds a warning line naming the value.
4. **Accounts:** login (GitHub link), GitHub id, granted date, entitlement, storage cap ("5 GB", "1 GB" for a free grant, or the set value), note, expires (date, "never", or "expired" in the warning color), active devices, last seen, **Revoke**. Newest first, at most 200 rows (`ACCOUNTS_TABLE_LIMIT`); with more grants a line says "Showing the newest 200 of <total> accounts. Block any account by username below."
5. **Add an account:** GitHub username (resolved to its numeric id with an unauthenticated `GET https://api.github.com/users/<username>`; 404 → "GitHub user not found.", 403/429 → "GitHub rate limit reached; try again in a few minutes."), optional note (≤ 200 characters), optional expiry date (end of that UTC day), optional storage cap in whole GB (1–1000; empty = default 5). Re-adding an account updates its note, expiry and cap.
6. **Pending sign-in attempts:** login, GitHub id, first seen, last seen, attempts, flow, **Allow** — "Allowing an account lets it sign in. Ask the person to sign in again." Allow creates a `tester` grant with the default cap; it does not mint a token.
7. **Account deletions in progress:** user id, requested at, age in hours, holders pending, attempts, last error; rows older than 24 hours show "overdue".
8. **Block an account:** a GitHub username (resolved like Add an account) and **Block**. The owner cannot be blocked (400).
9. **Blocked accounts:** login, GitHub id, blocked time and **Unblock**, newest first. "A blocked account cannot sign in or sign up. Revoke blocks an account. Add an account, Allow or Unblock lifts the block."

When billing is configured, the screen also shows "Founding places sold: <n> of 500" under the owner line, a **Billing** column in Accounts ("Anywhere annual with the relay, paid through <date>", "Past due", "Lapsed on <date>" or "—"), and, when they have rows: **Subscribers without an invite** (login, GitHub id, billing; built from every grant, not only the displayed rows), **Subscription cancels failing** (login, subscription id, attempts, error; "Cancel these by hand in the Creem dashboard.") and **Webhook events not matched to an account** (event id, type, subscription id, first seen, attempts; "Creem stops after five attempts, about 6.6 hours. Correct the cause, then send the event again from the Creem dashboard."). **Paid plans** lists every account with paid access and its **End plan** button; **Running subscriptions without news about their renewal** and **Paid checkouts without a webhook event** show what the webhook alert is about (PAN-8156).

**Revoke** deletes the grant, blocks the account and revokes every device token of that account at once. The storage cap shown per grant is what the hosted vault enforces on every write.

## Configuration

| Name | Where | Meaning |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | `wrangler.jsonc` `vars` (committed) | `https://account.overdeck.ai`; used for redirect URIs, `verification_uri` and the admin `Origin` check |
| `SHARE_BASE_URL` | `wrangler.jsonc` `vars` (committed) | `https://share.overdeck.ai`; its `/auth/callback` is the third accepted PKCE `redirect_uri` (PAN-4481). Optional: unset refuses the share redirect |
| `GITHUB_CLIENT_ID` | secret (`wrangler secret put`) | the GitHub OAuth App's client id |
| `GITHUB_CLIENT_SECRET` | secret | the OAuth App's client secret |
| `OWNER_GITHUB_ID` | secret | the operator's numeric GitHub id; unset or non-numeric disables the admin screen (503) and the owner bypass |
| `DB` | D1 binding | database `overdeck-account`, migrations in `services/account/migrations/` |
| `VAULT` | optional service binding | the hosted vault's RPC entrypoint (PAN-4297); [#8162](https://github.com/eltmon/overdeck/issues/8162) turns it on after the vault Worker is deployed |
| `CREEM_API_KEY` | secret | Creem API key (test-mode key against the test API). Billing is off until all four Creem values are valid |
| `CREEM_WEBHOOK_SECRET` | secret | the signing secret of the Creem webhook pointing at `/webhooks/creem` |
| `CREEM_API_BASE` | `wrangler.jsonc` `vars` (committed) | `https://api.creem.io`; `https://test-api.creem.io` for a test deployment |
| `CREEM_PRODUCTS` | var (set by the operator once the products exist) | JSON object mapping each of the six product keys to its Creem product id |
| `GTS_SERVICE_ACCOUNT_JSON` | optional secret (PAN-5495) | The JSON key file of a Google Cloud service account with the Public CA External Account Key Creator role (`roles/publicca.externalAccountKeyCreator`) in a project with the Public Certificate Authority API enabled; mints Google Trust Services EAB keys for the MCP relay fallback CA. Unset or unusable: `/healthz` shows `"gtsEab":false` and the EAB route answers 503 `gts_not_configured` |
| `MCP_RELAY_TICKET_KEY` | optional secret (PAN-5490) | 32 random bytes, standard base64; signs relay tickets. The MCP relay (PAN-5491) holds the same value. Unset or not 32 bytes: `/healthz` shows `"mcpRelay":false` and the ticket route answers 503 `relay_not_configured` |
| `MCP_GATEWAY_BASE_URL` | `wrangler.jsonc` `vars` (committed, PAN-6242) | `https://mcp.overdeck.ai`; must be an https origin (no path, query or credentials). Its `/oauth/account-callback` is the only `redirect_uri` `GET /auth/mcp-gateway` accepts |
| `CONNECT_BASE_URL` | `wrangler.jsonc` `vars` (committed, PAN-6957) | `https://connect.overdeck.ai`; must be an https origin (no path, query, fragment or credentials). Its `/i/linear/owner`, `/i/slack/owner`, `/i/jira/owner` and `/i/google-chat/owner` are the only `redirect_uri` values `GET /auth/connect-install` accepts. Unset or invalid: that route answers a 503 page and `redeemConnectCode` answers `invalid_request` |
| `MCP_GATEWAY_SECRET` | optional secret (PAN-6242) | 32 random bytes, standard base64; the relay sends it as a bearer to `POST /v1/mcp-gateway/identity`, and the relay's `MCP_GATEWAY_SECRET` holds the same value. Unset or invalid (or an invalid `MCP_GATEWAY_BASE_URL`): `/healthz` shows `"mcpGateway":false` and both gateway routes answer 503 `mcp_gateway_not_configured` |
| `SIGNUP_MODE` | optional var (PAN-5455) | `open` (committed since PAN-8155) or `invite` (the default when unset). Any other value keeps invite and shows a warning on the admin screen. Set it in `wrangler.jsonc` `vars`, see "Sign-up is open" |
| `FOUNDING_ENDS_AT` | optional var | ISO 8601 date-time when the founding price ends; unset means no date limit yet. An unparseable value turns billing off |
| `DIRECTORY` | optional cross-script Durable Object binding (`wrangler.jsonc` `durable_objects`) | class `AccountDirectory` with `script_name` `overdeck-connect`: the account page reads machines and relay use from it, Remove forgets a machine in it, and deletion empties it (PAN-4959). Absent in unit tests and local dev, where the page says machines are unavailable |

No value has a hardcoded default. Local development reads the same names from `services/account/.dev.vars` (gitignored); `.dev.vars.example` holds placeholders.

## Local development

```bash
cp services/account/.dev.vars.example services/account/.dev.vars   # fill in a GitHub OAuth App for local use
npm --prefix services/account run migrate:local                   # wrangler d1 migrations apply overdeck-account --local
npm --prefix services/account run dev                             # wrangler dev --local
npm run typecheck:account                                         # tsc against @cloudflare/workers-types
npx vitest run tests/unit/services/account/                       # unit tests on a node:sqlite D1 shim (no workerd)
npx vitest run tests/integration/services/account/                # real workerd via Miniflare, GitHub stubbed
npm --prefix services/account run build:dry                       # wrangler deploy --dry-run --outdir dist (no credentials)
```

Unit tests (`tests/unit/services/account/`) drive `handle()` directly with an injected clock and fetch (`Deps`), so expiry, throttles and rate-limit windows never wait. The D1 shim (`helpers/d1.ts`) implements only `prepare/bind/first/all/run/batch`; runtime code must not use other D1 methods. The integration test bundles the Worker with `wrangler deploy --dry-run`, loads it into Miniflare with a local D1, stubs GitHub through `outboundService`, and runs the PKCE and device flows end to end (`tests/helpers/account/account-worker.ts`). `open-signup-miniflare.test.ts` does the same with `SIGNUP_MODE` open: every sign-in flow, both sign-up limits, a blocked and a listed account.

Agents run `wrangler dev --local`, the local migrations and `wrangler deploy --dry-run` freely. They also run the remote migrations and the deploy below for a rollout the operator approved; the operator does not deploy (operator decision, 2026-12-21, [PAN-6928](https://github.com/eltmon/overdeck/issues/6928)).

## Deploy

Run by the agent for an approved rollout, with `--message` naming the issue and the main sha. The custom-domain route in `wrangler.jsonc` creates the `account.overdeck.ai` DNS record in the Cloudflare zone on first deploy (the apex stays on Vercel). Before starting, confirm the bundle builds with no credentials: `npm --prefix services/account run build:dry` exits 0.

1. Create a GitHub OAuth App (GitHub → Settings → Developer settings → OAuth Apps): homepage `https://account.overdeck.ai`, authorization callback URL `https://account.overdeck.ai/auth/github/callback`. Leave **Enable Device Flow** off: `pan account login` runs this service's own device flow, which uses GitHub's ordinary web callback. Note the client id and generate a client secret.
2. `cd services/account && npx wrangler login` (opens the browser for the Cloudflare account that owns the `overdeck.ai` zone). On an account that has never had a Worker, open **Workers & Pages** in the Cloudflare dashboard once first: that creates the account's `workers.dev` subdomain, without which `wrangler deploy` fails with code 10063.
3. `npx wrangler d1 create overdeck-account`, paste the printed `database_id` into `wrangler.jsonc` (replacing the all-zero placeholder), and commit that change.
4. `npx wrangler d1 migrations apply overdeck-account --remote` (applies every pending file in `migrations/`: `0001_init.sql`, then `0002_account_page.sql`, which adds `user_sessions` and rebuilds `auth_requests` for the `account` purpose, then `0003_device_grant_names.sql`, which adds the nullable `client_name`/`target_name` columns to `device_grants`). An existing deployment runs the same command to apply whichever migrations are new. Apply `0003_device_grant_names.sql` before deploying the Worker that writes the new columns; a Worker deployed first answers 500 to every device-code request. The previous Worker runs fine on the migrated schema (the columns are nullable). The same order holds for `0005_device_grant_place.sql` (PAN-5701), which adds the nullable `request_place` column: apply it, then deploy the Worker that writes it. `0006_device_environment_bound.sql` adds `devices.environment_bound` (default 1, so every existing device keeps its environment) and narrows the one-active-device-per-environment unique index to rows that hold it; apply it before deploying the Worker that writes the column. The previous Worker runs on the migrated schema. Before rolling the account Worker back past this change, revoke the active devices with `environment_bound = 0`: an older Worker would report their environment to the directory. `0008_device_grant_machine.sql` (PAN-5800) adds `pick_machine`, `target_environment_id`, `target_label` and `pick_token_hash` to `device_grants`; apply it before deploying the Worker that writes them. The previous Worker runs on the migrated schema (the columns are nullable or defaulted). `0009_mcp_hostnames.sql` (PAN-5490) adds the `mcp_hostnames` table. Apply it before deploying the Worker built from this change: that Worker writes the table not only on the relay routes but also on sign-out, device revoke, Remove machine, operator revoke or block and account deletion, and every one of those answers 500 until the table exists. The previous Worker ignores the table. `0010_device_grant_removal_confirmed.sql` (PAN-5888) adds the nullable `device_grants.step_token_hash` and `removal_confirmed_at`; apply it before deploying the Worker that writes them, which answers 500 on the recent-removal step until the columns exist. The previous Worker runs on the migrated schema. `0011_gateway_codes.sql` (PAN-6242) creates `gateway_codes` and rebuilds `auth_requests` to accept the `mcp-gateway` purpose; apply it before deploying the Worker that writes them, which answers 500 on `GET /auth/mcp-gateway` until then. The previous Worker runs on the migrated schema. `0012_sign_in_confirmation.sql` (PAN-6231) creates `sign_in_confirmations` for the local sign-in Authorize step; apply it before deploying the Worker that writes it, which answers 500 on a local `/auth/start` GitHub callback until the table exists. The previous Worker runs on the migrated schema (it ignores the table). `0014_connect_codes.sql` (PAN-6957) creates `connect_codes` and rebuilds `auth_requests` to accept the `connect-install` purpose; apply it, then deploy this Worker (with the committed `CONNECT_BASE_URL` var), and only then deploy `overdeck-connect`, whose install links redirect to `GET /auth/connect-install` (`docs/CONNECT-SERVICE.md`, "Deploy" step 12). The previous Worker runs on the migrated schema.
5. `npx wrangler secret put GITHUB_CLIENT_ID` (it reads the value from stdin, so `printf %s <value> | npx wrangler secret put …` works too), then `npx wrangler secret put GITHUB_CLIENT_SECRET`, then `npx wrangler secret put OWNER_GITHUB_ID` (your numeric GitHub id, from `https://api.github.com/users/<login>` → `id`).
6. To enable relay tickets: `openssl rand -base64 32 | npx wrangler secret put MCP_RELAY_TICKET_KEY`, and keep the value for the relay's Fly secret (PAN-5491). After the deploy in the next step, `/healthz` shows `"mcpRelay":true`.

   To enable the `mcp.overdeck.ai` gateway sign-in (PAN-6242): `openssl rand -base64 32`, put the value with `npx wrangler secret put MCP_GATEWAY_SECRET`, and stage the same value as the relay's `MCP_GATEWAY_SECRET` (`docs/MCP-RELAY.md` "Deploy"). After the deploy `/healthz` shows `"mcpGateway":true`.

   To enable the Google Trust Services fallback CA (PAN-5495): create a Google Cloud project, enable the Public Certificate Authority API (`gcloud services enable publicca.googleapis.com`), create a service account, grant it `roles/publicca.externalAccountKeyCreator` (`gcloud projects add-iam-policy-binding <project> --member serviceAccount:<email> --role roles/publicca.externalAccountKeyCreator`), create a JSON key for it (`gcloud iam service-accounts keys create key.json --iam-account <email>`), run `npx wrangler secret put GTS_SERVICE_ACCOUNT_JSON < key.json`, then delete `key.json`. After the deploy in the next step, `/healthz` shows `"gtsEab":true`.
7. Deploy `overdeck-connect` first (`docs/CONNECT-SERVICE.md` "Deploy"): this Worker's `DIRECTORY` binding names its `AccountDirectory` class and the internal paths the account page calls. Then `npx wrangler deploy` (uploads the Worker, binds D1 and `DIRECTORY`, registers the hourly cron and the `account.overdeck.ai` custom domain).
8. Smoke test: `curl -s https://account.overdeck.ai/healthz` shows `"configured":true` (after the connect Worker is deployed too, `node scripts/anywhere/smoke-hosted.mjs` checks both services and starts one device sign-in); `pan account login` then `pan account status` shows your GitHub login; open `https://account.overdeck.ai/admin`, sign in with GitHub as the owner, add one tester by username, and have them sign in.
9. Rollback: `npx wrangler rollback` returns to the previous Worker version (the D1 schema is additive and stays).

**Device environments (PAN-5700).** From this release `verifyDevice` returns each device's `environmentId`, and the connect Worker accepts a directory `hello` only for that environment; a device the account Worker reports as unbound (`''`) is refused, and an account Worker without the field leaves registration as it was before this change (logged as `legacy_unbound` for machines, phones and connectors). Either deploy order keeps the directory available, but the protection starts only once this Worker is deployed:

- **Preflight (read-only):** `npx wrangler d1 execute overdeck-account --remote --command "SELECT COUNT(*) AS unbound FROM devices WHERE revoked_at IS NULL AND (environment_id IS NULL OR environment_id = '')"` must report `0`. An active device without an environment would be refused by the directory after the deploy.
- **Order:** deploy this account Worker **before** `overdeck-connect` for this change.
- **Rollback:** roll back `overdeck-connect` first, then this Worker.

**Billing (PAN-4294).** Deploy `overdeck-connect` with the paid-plan support first: until the Creem values below are set nobody can buy, so an older connect Worker never sees the `anywhere` plan. Then:

1. Apply `0004_billing.sql` (`npx wrangler d1 migrations apply overdeck-account --remote`) and deploy this Worker.
2. Go through the billing cases on the test deployment ("Test deployment" below). The live Worker never uses Creem's test mode: its accounts would get paid plans from test cards.
3. Create the live products and the webhook with `scripts/anywhere/creem-setup.ts --mode live`, then set `CREEM_API_KEY` and `CREEM_WEBHOOK_SECRET` as secrets and `CREEM_PRODUCTS` (and optionally `FOUNDING_ENDS_AT`) as vars in `wrangler.jsonc`.

A refund issued in the Creem dashboard does not end access by itself: also press **End plan** on the admin screen ("Running the paid plans" above). Going live step by step, with each approval, is in [PAN-8223](https://github.com/eltmon/overdeck/issues/8223).

**Deleting the records of revoked clients (PAN-7699).** The connect Worker's `/revoke-device` now deletes the client records and answers `forgotten`; this Worker records that answer and retries from the cron. The rows of devices revoked before this change are deleted by the same cron, because their `directory_forgotten_at` starts as NULL. Either Worker order is safe once the migration is applied. It must be live before **2027-02-01**: phones exist since 2026-11-03 and a revoked device row is purged after 90 days, after which its directory record can no longer be found.

1. `npx wrangler d1 migrations apply overdeck-account --remote` (`0015_device_directory_forgotten.sql` adds `devices.directory_forgotten_at`). It comes before this Worker, which writes the column on every revoke and would answer 500 without it. The previous Worker ignores the column.
2. Deploy `overdeck-connect`, then this Worker.
3. After the next full hours (25 devices an hour) this returns `0`: `npx wrangler d1 execute overdeck-account --remote --command "SELECT COUNT(*) FROM devices WHERE revoked_at IS NOT NULL AND directory_forgotten_at IS NULL AND COALESCE(revoked_by, '') != 'account-deletion'"`

**Open sign-up (PAN-5455).** Apply `0007_open_signup.sql` (`npx wrangler d1 migrations apply overdeck-account --remote`) before deploying this Worker. It rebuilds `grants` so `granted_via` accepts `'open-signup'`, copying every row, and creates `blocked_accounts`. The new Worker reads `blocked_accounts` on every refused sign-in and writes it on Add, Allow and Revoke, so a Worker deployed first answers 500 to those requests. The previous Worker runs fine on the migrated schema.

**Account deletion (PAN-7698).** No migration, and no order with the connect Worker. After the deployment, `curl https://account.overdeck.ai/healthz/deletions` shows `"overdue":false`, and one hour later this read-only query gives 0: `npx wrangler d1 execute overdeck-account --remote --command "SELECT COUNT(*) FROM org_events WHERE actor_id <> 'deleted-account' AND actor_id NOT IN (SELECT user_id FROM users)"`. A rollback does not bring removed ids back.

**GitHub limits (PAN-7903).**

1. Deploy this Worker alone. No migration, and no order with other Workers.
2. Make one failed attempt as in "Sign-in log (PAN-7872)" step 3. The stored line has `"retryAfterS":null` and no code.
3. Sign in once in a browser. A real 429 cannot be forced, so say in the issue that it was not seen live.
4. In the Cloudflare dashboard, count the entries with `reason` `limited` since 2026-12-29 02:09 UTC and again 7 days later, and write both numbers in the issue. Before this change a limit is stored as `http` with `status` 429.

**Sign-in log (PAN-7872).** These steps follow the operator's yes to the deploy and to privacy block P163:

1. Note the live version with `npx wrangler deployments list` (on 2026-12-29: `5b1f7d10-37c5-49b6-9146-c99924d4c865`).
2. Publish P163 as `docs/legal/EVIDENCE.md` says, then deploy this Worker. No migration, and no order with other Workers.
3. Make one failed attempt. `curl -si -X POST -H 'Origin: https://account.overdeck.ai' https://account.overdeck.ai/account/login` prints the state cookie. Then request `/auth/github/callback?code=0123456789abcdef0123&state=<state>` with that cookie. The answer is 502 "GitHub refused the sign-in" with a link. Then sign in once in a browser.
4. Open the stored entry of that attempt ("Sign-in log" says where). If it holds the made-up code, a query string, a cookie or an IP address, set `observability.enabled` and `logs.enabled` to `false`, deploy again, and take P163 back. Do not use `wrangler rollback` for this: Cloudflare does not document what it does to log settings.

### Sign-up is open

`"SIGNUP_MODE": "open"` is in `vars` in `services/account/wrangler.jsonc` ([PAN-8155](https://github.com/eltmon/overdeck/issues/8155)). A var set only in the Cloudflare dashboard is replaced by the committed `vars` at the next deploy, because `wrangler.jsonc` has no `keep_vars`. For the same reason, a deploy of a `main` without this line closes sign-up again: until the PAN-8155 pull request is merged, deploy this Worker from its branch only.

**Deploy order** (the rollout of PAN-8155). Nothing is deployed or merged before step 1:

1. The operator says go, and says yes to the two changed sentences of the privacy policy (P84 and P86, `docs/legal/EVIDENCE.md`).
2. Deploy the connect Worker, then the share Worker. The share Worker needs `WEB_SESSION_KEY`, or a stranger cannot join a session in the browser. If `https://share.overdeck.ai/healthz` says `"web":false`, set it first: `cd services/share && openssl rand -hex 32 | npx wrangler secret put WEB_SESSION_KEY`. After the deploy it says `"web":true`.
3. Look for old accounts that could come back. Accounts revoked before migration `0007` have no block. This is read only:

   ```bash
   cd services/account
   npx wrangler d1 execute overdeck-account --remote --command "SELECT github_id, github_login FROM users WHERE deleted_at IS NULL AND github_id NOT IN (SELECT github_id FROM grants) AND github_id NOT IN (SELECT github_id FROM blocked_accounts)"
   ```

   The owner has no grant, so the owner is in the result. Show the operator any other row; **Block an account** on `/admin` keeps it out.
4. Apply `0016_org_events_actor.sql` (`npx wrangler d1 migrations apply overdeck-account --remote`), then deploy this Worker (`npx wrangler deploy`). Check: `/admin` says "Sign-up: open.", and one sign-in works.
5. Merge the pull request, then the one of the landing site.

**What limits a free account.** 5 new accounts per IP and 200 in total per 24 hours; 3 machines; no relay, also not in a shared session it hosts; no webhook inbox; 1,500 directory messages a minute per device; 3,000 shared-session messages a minute; 500 team changes per 24 hours. **Block an account** on `/admin` ends an account that misuses these.

**Close it again.** Do these in this order:

1. `cd services/account && npx wrangler rollback` returns to the previous Worker version, which had no `SIGNUP_MODE`. New sign-ups stop at once. The index of migration `0016` stays and does no harm. If the previous version is already an open one, skip this step.
2. Remove the `SIGNUP_MODE` line from `wrangler.jsonc`, merge that, and deploy. Without this step the next deploy opens sign-up again.
3. `/admin` says "Sign-up: invite-only."

Accounts that exist keep their access: open-signup grants stay valid, and only new sign-ups return to the pending-attempt flow.

## Test deployment

`env.test` in `services/account/wrangler.jsonc` and `services/connect/wrangler.jsonc` describes a second pair of Workers for billing cases in Creem's test mode (PAN-8156). It shares no host, database, Durable Object or service with the live pair, and `tests/unit/services/account/test-environment.test.ts` checks that. **Every command here has `--env test`.** Without it Wrangler acts on the live Worker or the live database.

What Cloudflare gets: one D1 database (`overdeck-account-test`), two Workers (`overdeck-account-test`, `overdeck-connect-test`), two hosts with their DNS records and certificates (`account-test.overdeck.ai`, `connect-test.overdeck.ai`) and one hourly cron. It fits the plan the live Workers already use, so it adds no new cost. It has no GitHub sign-in, no TURN key and no push or chat secret: the accounts are written by the check tool, and a relay request of a plan with the relay answers `turn_unavailable`.

Create it in this order, with the operator's yes. The two Workers name each other, so the first upload of the account Worker has no `DIRECTORY` binding:

```bash
cd services/account
npx wrangler d1 create overdeck-account-test                                 # put the id into env.test and commit it
npx wrangler d1 migrations apply overdeck-account-test --env test --remote
npx wrangler deploy --env test                                               # refused because of DIRECTORY? see below
cd ../connect && npx wrangler deploy --env test
cd ../account && npx wrangler deploy --env test
```

If Cloudflare refuses the first deploy because `overdeck-connect-test` does not exist, take `durable_objects` out of `env.test` of the account Worker, deploy, put it back without a commit in between, and go on with the connect Worker.

Then switch billing on. The key is a Creem **test** key in a private file; it never stands in a command:

```bash
CREEM_API_KEY="$(cat <key file>)" npx tsx scripts/anywhere/creem-setup.ts --mode test --install-secret   # prints CREEM_PRODUCTS for env.test
cd services/account
npx wrangler secret put CREEM_API_KEY --env test < <key file>
npx wrangler deploy --env test                                               # after CREEM_PRODUCTS stands in env.test vars
```

**The check tool.** `scripts/anywhere/billing-live-check.ts` refuses every host but the two test hosts and `test-api.creem.io`, or Workers on this computer. `--home` is a folder of its own; it holds the tokens in files with mode 0600, and one signed-in Overdeck home per buyer (`<home>/user-<n>`).

| Command | What it does |
| --- | --- |
| `seed --users <n>` | Writes the admin and `n` buyers with a free account, two devices and a web session each. A second run adds only new buyers and renews the sessions |
| `seed --founding <n>` | Makes exactly `n` seeded founding rows; `0` removes them |
| `agree --user <n> --expect free\|tester\|anywhere\|anywhere_relay` | One line for each place that shows or applies the plan: the account page, `/v1/me`, `pan account status`, the machine limit, the relay, the inbox and the MCP host name. Exit 1 when one differs |
| `replay --file <event.json> [--times <n>]` | Signs a stored event with the webhook secret, which it reads from Creem with `CREEM_API_KEY`, and sends it |
| `shift --user <n> --days <d>` | Moves the paid time of one buyer into the past |

To try it without a deployment, apply the migrations with `--local`, run `npx wrangler dev --env test --local` in both service folders on two ports with the four Creem values as `--var`, and pass `--account http://127.0.0.1:<port> --connect http://127.0.0.1:<port>`. `replay` then reads `CREEM_WEBHOOK_SECRET` from the environment.

**Remove it** when the cases are done: `npx wrangler delete --env test` in `services/account`, then in `services/connect`, then `npx wrangler d1 delete overdeck-account-test`. Read the name in each question before you answer it. Delete the test webhook in Creem and revoke the test key.

## Client

`pan account login | status | logout` (PAN-4330) is the machine-side client, in `src/lib/account/` (`client.ts` for the HTTP calls, `store.ts` for the token file) plus `src/cli/commands/account/`. Sign-in is optional. The vault on overdeck.ai also uses the token file ([SESSION-VAULT.md](SESSION-VAULT.md#the-vault-on-overdeckai)).

- `login` runs the device flow, prints `verification_uri` from the device-code response (never a hardcoded host) and the user code, polls for the token, calls `GET /v1/me`, and writes `${OVERDECK_HOME}/account.json` (mode `0600`). The device-code request is retried after a network error (3 attempts, waiting 1 s then 2 s; an HTTP error response is not retried), and every network-error message from `client.ts` appends fetch's cause code and message, for example `fetch failed (ECONNRESET: socket hang up)`.
- `status` reports the signed-in GitHub login, this device, and access status from a fresh `GET /v1/me`; `--json` omits the token.
- `logout` calls `DELETE /v1/devices/<deviceId>` and deletes the token file whether or not the revoke succeeded.
- `client.ts` also exports `claimMcpHostname`, `releaseMcpHostname` and `getMcpRelayTicket` for the dashboard's relay switch (PAN-5492, PAN-5494); each returns a tagged result and never puts the token in an error.

The base URL resolves in order: `--base-url`, then `OVERDECK_ACCOUNT_URL`, then `https://account.overdeck.ai`; it is stored in the token file so `status` and `logout` always target the machine's own signed-in service. See [`/cli/account`](/cli/account) for the full command reference.
