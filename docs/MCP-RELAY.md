# MCP relay (`services/mcp-relay`, mcp-relay.overdeck.ai)

The MCP relay gives a machine a public HTTPS URL for Public MCP, `https://<label>.mcp.overdeck.ai/mcp`, without Tailscale Funnel: hosted bots such as Grok Bot connect to that URL, and the relay forwards the still-encrypted TLS to the machine that owns the hostname. The design is `.pan/drafts/PAN-5058.md` (D-5, D-6, D-11, D-16 to D-18, "Sibling S-B"); the wire contract shared with the account service and the machine is `packages/contracts/src/mcp-relay.ts`; this service was built in PAN-5491 (`.pan/drafts/PAN-5491.md`).

## What it is

- **Passthrough by SNI.** The relay reads the clear TLS ClientHello of each public connection, takes the server name (SNI), and copies every byte, the ClientHello included, unchanged to the machine that holds a tunnel for that hostname. The TLS session runs between the bot and the machine.
- **It never decrypts a user hostname.** The relay never holds a key or a certificate for `<label>.mcp.overdeck.ai`. The machine terminates that TLS with its own certificate.
- **It terminates TLS for one name only:** its control host `mcp-relay.overdeck.ai`, with a certificate it obtains itself through ACME TLS-ALPN-01. Machines reach the tunnel and stream endpoints there, and `/healthz` lives there.
- **Privacy (PAN-5058 D-18, PAN-6240).** At a machine's own address `https://<label>.mcp.overdeck.ai/mcp`, overdeck.ai forwards encrypted bytes and cannot read MCP traffic without a detectable attack. The shared address `https://mcp.overdeck.ai/mcp` is different: TLS ends at the relay, so overdeck.ai can read the MCP traffic that goes through it (see "Shared address `mcp.overdeck.ai`" below). A machine reaches the shared address only after its owner turns it on. The relay sees the hostname, the bot's IP address, timing and byte counts, as the TURN relay does. Overdeck controls the `mcp.overdeck.ai` DNS zone, so it could obtain a certificate for a user hostname and intercept; Certificate Transparency logs would expose that, and the machine watches them (S-G). Relay hostnames are public in CT logs; the random label reveals nothing about the user.
- **Shape.** One Node 22 process, one public TCP port, no build step: `node services/mcp-relay/src/main.ts` runs the TypeScript sources by Node type stripping. It runs as exactly one Fly.io machine, because the tunnel registry is in process memory.

| File | Role |
| --- | --- |
| `src/main.ts` | Process entry: env config, ACME issuer, `ControlTls`, `startRelay`, SIGTERM/SIGINT shutdown |
| `src/relay.ts` | `startRelay(options)`: the TCP listener, registry and control server (S-E's loopback test imports it) |
| `src/dispatch.ts` | Per connection: PROXY v2 header, ClientHello, routing |
| `src/proxy-v2.ts`, `src/client-hello.ts` | The two parsers |
| `src/tunnels.ts` | Tunnel and stream registry, limits, close codes, frame encoder |
| `src/control-server.ts` | `/healthz`, `/v1/tunnel`, `/v1/stream/<id>` on the control host |
| `src/splice.ts` | Byte copy between the public socket and the machine's data socket |
| `src/control-tls.ts`, `src/acme-issuer.ts` | Control-host certificate, TLS-ALPN-01 challenge, renewal |
| `src/config.ts`, `src/log.ts` | Env parsing and the JSON-line logger |

## Wire protocol

All paths are on `wss://mcp-relay.overdeck.ai`. Frames are JSON text messages of at most 4 KiB (`MAX_CONTROL_FRAME_BYTES`); the contracts file decodes them with `decodeControlFrame`.

1. **Tunnel.** The machine opens `wss://mcp-relay.overdeck.ai/v1/tunnel` (`RELAY_TUNNEL_PATH`) and sends `{"type":"hello","v":1,"ticket":"…"}` within 10 s. The ticket is the account service's relay ticket (`docs/ACCOUNT-SERVICE.md`), HMAC-signed with `MCP_RELAY_TICKET_KEY`; the relay verifies it with `verifyRelayTicket`. On success the relay answers `{"type":"ready","hostname":"<label>.mcp.overdeck.ai"}`.
   - **`hello.shared` (PAN-6240).** A machine that opts in to the shared address adds `"shared":{"label":"<display label>"}`. The label is 1 to 64 characters with no C0 or C1 control character and no leading or trailing whitespace (`isSharedLabel`, `MAX_SHARED_LABEL_CHARS`). A `shared` value of any other shape makes the whole frame a bad frame, so a malformed declaration never reads as "not shared". `refresh` does not carry it: changing the switch restarts the tunnel and sends a new `hello`.
   - **`ready.gateway` (PAN-6240).** The relay adds `"gateway":true` only while it runs the shared-address gateway, that is while `MCP_GATEWAY_HOSTNAME` is set (PAN-6243). Any other value makes the frame a bad frame. The machine reports it as `sharedAvailable`, and the dashboard shows the shared switch only while it holds or the switch is already on.
2. **Refresh.** Before the ticket expires the machine sends `{"type":"refresh","ticket":"…"}` with a new ticket. A refresh must carry the same hostname (hostnames are per device and never reassigned); it re-arms the tunnel's expiry at the new `exp` plus 30 s (`TICKET_GRACE_MS`). Without a valid refresh, the tunnel closes 30 s after its latest ticket's `exp`.
3. **Open.** For each public connection to the tunnel's hostname, the relay sends `{"type":"open","streamId":"<32 hex>","clientIp":"…","clientPort":…}` on the tunnel. The stream id is 128 random bits, sent only on that tunnel, single use, and valid for 10 s (`STREAM_OPEN_TIMEOUT_MS`).
   - **`open.via` (PAN-6240).** A stream the shared-address gateway opened carries `"via":"gateway"`. Any other value makes the frame a bad frame; a passthrough stream has no `via`.
4. **Stream.** The machine dials `wss://mcp-relay.overdeck.ai/v1/stream/<streamId>` (`RELAY_STREAM_PATH_PREFIX`). The relay writes the ClientHello bytes it already read, then copies both directions unchanged as binary WebSocket messages. An unknown, expired or already claimed id gets HTTP 404.
5. **Error.** Before a protocol close, the relay sends `{"type":"error","code":"…"}`.

**One tunnel per hostname.** A newer valid `hello` for the same hostname replaces the older tunnel. **Closing a tunnel closes its streams:** when a tunnel ends for any reason, every pending and active stream of that tunnel is closed, so a revoked device loses the relay within one ticket lifetime plus the grace even on long-lived connections.

| Situation | `error` code | Close code and reason |
| --- | --- | --- |
| No valid first frame within 10 s | none | 1008 `hello_timeout` |
| Binary message, undecodable frame, `refresh` before `hello`, second `hello` | `bad_frame` | 1008 `bad_frame` |
| Ticket malformed or bad signature; `refresh` ticket for another hostname | `bad_ticket` | 1008 `bad_ticket` |
| Ticket expired at `hello` or `refresh` | `expired` | 1008 `expired` |
| Ticket `exp` plus 30 s passed with no valid refresh | `expired` | 1008 `expired` |
| 1,000 tunnels open and this `hello` is for a new hostname | `busy` | 1013 `busy` |
| A newer tunnel for the same hostname | `replaced` | 4011 `replaced` (`TUNNEL_REPLACED_CLOSE_CODE`) |
| Relay shutting down | none | 1001 `shutdown` |
| A frame larger than 4 KiB | none | 1009 (sent by `ws` itself) |
| 32 streams already pending or active for the hostname | `busy` | none: the tunnel stays open, the new public connection is closed |

**Splice.** When one side ends, the relay ends the other side's writable and closes both only after that writable has flushed, so queued bytes still arrive. The public listener runs with `allowHalfOpen: true` for this reason. Half-close is not carried further: a WebSocket cannot half-close, and TLS ends with `close_notify` anyway.

## Machine side (PAN-5492)

The dashboard side of the relay lives in the MIT-licensed tree and shares no code with this service.

| Module | Role |
| --- | --- |
| `src/lib/config-yaml/mcp-config.ts`, `src/lib/mcp/public-mcp.ts`, `public-mcp-write.ts` | `mcp.public.relay: { enabled, hostname }`; the hostname is lowercased and kept only when it matches `RELAY_HOSTNAME_RE`. `isPublicIngressOpen('relay')` holds when `mcp.public.enabled`, `mcp.public.relay.enabled` and a valid hostname all hold. `savePublicMcpRelay` writes the block; enabling also sets `mcp.public.enabled: true`. |
| `src/dashboard/server/public-ingress.ts` | The relay socket tag (`markRelaySocket`) and `publicIngressOf`, which reads the tag before any header. |
| `src/dashboard/server/relay-ingress-guard.ts` | `setupRelayIngressGuard`, the first upgrade route (`upgrade-dispatcher.ts`): every upgrade on a relay socket gets 403 and reaches no other handler. |
| `src/lib/mcp/relay/client-hello.ts` | `readClientHello`: SNI and ALPN from the first bytes (at most 16 KiB and 64 records). |
| `src/lib/mcp/relay/tls-ingress.ts` | `acceptRelayStream` and the certificate slot. |
| `src/lib/mcp/relay/tunnel-client.ts` | `RelayTunnelClient`, `resolveRelayControlUrl`, `defaultRelaySocketFactories`. |
| `src/lib/mcp/relay/cert-store.ts` | The certificate files in `~/.overdeck/mcp-relay/`: secret writes, certificate inspection, `issued.json` and `acme-state.json` (PAN-5493). |
| `src/lib/mcp/relay/acme.ts` | The `CertificateAuthority` port, its error codes, `OVERDECK_ACME_DIRECTORY` resolution and the `acme-client` TLS-ALPN-01 adapter (PAN-5493). |
| `src/lib/mcp/relay/cert-manager.ts` | `RelayCertificateManager`: when to order, one order per process, the slot, back-off and status; `createDefaultRelayCertificates` (PAN-5493). |
| `src/lib/mcp/relay/ct-log.ts` | crt.sh lookup and parsing, serial normalization (PAN-5496). |
| `src/lib/mcp/relay/ct-state.ts` | `ct-watch.json` and `readRelayCtAlert` (PAN-5496). |
| `src/lib/mcp/relay/ct-watch.ts` | `runCtCheck`, `RelayCtWatch`, `createDefaultRelayCtWatch` (PAN-5496). |
| `src/dashboard/server/services/mcp-relay-service.ts` | The process singleton: start, stop, restart and status on a primary dashboard; `applyMcpRelayConfig()` after a config write (PAN-5494). |
| `src/dashboard/server/routes/mcp-relay.ts` | GET/PUT /api/mcp/relay: the Settings switch, the enable flow and the route status (PAN-5494); the shared-address switch (PAN-6240). |

**Tunnel client.** The client fetches a ticket from the account service (`getMcpRelayTicket`; the device token never reaches the relay), opens `/v1/tunnel` and sends `hello`. On `ready` it is `online`; a `ready` or a ticket for any other hostname stops it with `hostname_mismatch`. Every 300 s (`TICKET_REFRESH_MS`) it fetches a new ticket and sends `refresh`; a transient failure retries after 30 s while the tunnel stays open. For each `open` frame it dials `/v1/stream/<streamId>` with no `await` before the WebSocket stream exists, so the ClientHello the relay writes first is never lost. It keeps at most 32 streams, dials in flight included; a further `open` is ignored and the relay drops that connection after 10 s. It pings every 30 s and terminates a socket that missed a pong. A dropped socket reconnects after `min(60 s, 1 s × 2^(n−1))` with ±20 % jitter (1 s, 2 s, 4 s … 60 s); `ready` resets the count. It stops, with no reconnect, on close 4011 (`replaced`: another dashboard for this device took the hostname) and on a fatal ticket refusal: `relay_addon_required`, `unauthorized`, or a `refused` status below 500 other than 429 (`no_hostname`, `grant_expired`). A 429, a 5xx and `unreachable` are retried with back-off. Each socket event and each `await` checks a generation counter, so a replaced socket or a `stop()` during a ticket fetch changes nothing.

**TLS ingress.** For each stream the machine buffers the ClientHello (at most 16 KiB, within 10 s) and reads its SNI and ALPN list before it builds a TLS socket. It cannot use Node's callbacks for this: under TLS 1.3 `ALPNCallback` runs before `SNICallback`, but under TLS 1.2 `SNICallback` runs first and cannot know the ALPN list, so certificate choice by callback order would differ between versions. Then:

- An SNI other than the relay hostname, no SNI, or a malformed hello: the stream is closed.
- ALPN offers `acme-tls/1` (a TLS-ALPN-01 validator): the challenge context answers, the socket is ended and destroyed after the handshake, and HTTP never runs on it. Ending first matters under TLS 1.2, where the server's Finished is the last handshake flight.
- Otherwise the serving context answers with ALPN `http/1.1`. When the handshake completes with the right server name, the socket is tagged with the client IP from the `open` frame and handed to the HTTP server through `deliverHttpSocket` (`channel-listener.ts`). Without a serving context the stream is closed.

The handshake must finish within 10 s. The certificate slot (`relayCertificateSlot`) holds the serving and challenge contexts. The certificate manager (PAN-5493, below) fills it; while no certificate exists every non-ACME stream is closed.

**Control URL.** `OVERDECK_MCP_RELAY_URL` overrides `wss://mcp-relay.overdeck.ai` for a staging or loopback relay. It must be `wss:` (or `ws:` for `127.0.0.1`, `localhost` or `[::1]`) with path `/` and no credentials, query or fragment; anything else puts the service in error `bad_relay_url` without connecting.

**Service and status.** A primary dashboard starts the tunnel from `startAnywhere` when `isPublicIngressOpen('relay')` holds and an account is signed in; `stopAnywhere` stops it and destroys every relay socket it delivered. `getMcpRelayTunnelStatus()` returns `{ state: 'off' | 'connecting' | 'online' | 'error', error: { code, message } | null, hostname, hasCertificate, gatewayAvailable }`; `gatewayAvailable` is the last `ready`'s `gateway` and is false whenever the tunnel is not online. Error codes: `signed_out`, `account_unreadable`, `bad_relay_url`, `hostname_mismatch`, `replaced`, `relay_addon_required` (with the account service's message), `unauthorized`, and `refused:<error>`. No ticket, token or key appears in a status message or a log line; the service logs `[mcp-relay] state=<state> code=<code>` only.

`tests/unit/lib/mcp/relay/relay-loopback.test.ts` runs this service's `startRelay` and the machine side together on loopback with a test CA, which proves wire compatibility without a deploy.

`tests/integration/mcp-relay/loopback.test.ts` (PAN-5494) runs the whole chain on loopback: the relay, the relay service with a real certificate manager and a test CA, the request gate, OAuth and `/mcp`. An OAuth client signs in and calls `initialize` and `tools/list` through the relay, and the test checks that the bytes the relay forwarded hold no plaintext.

**Bot task file links (PAN-6363).** `GET /mcp/bot-file?t=<token>` is the tenth Public MCP surface: the download link a bot gets when it claims a bot task. While the relay tunnel is online the link uses this machine's own address `https://<label>.mcp.overdeck.ai`, so the bytes pass the relay as TLS ciphertext like every other stream. A bot signed in through the shared address `mcp.overdeck.ai` downloads from that machine address too: the gateway forwards only `POST /mcp`, and the link needs no bearer, so no relay or gateway change is needed. `tests/integration/mcp-relay/bot-tasks-loopback.test.ts` runs a send, claim, download through the relay and report on the loopback chain.

**Shared address on the machine (PAN-6240).** These rules let the relay's gateway reach the machine at `mcp.overdeck.ai` without weakening the machine's own address.

- **The switch.** `mcp.public.relay.shared` (default `false`), written by `savePublicMcpRelay({ shared })`; a patch without `shared` keeps it. It needs the relay switch: `isPublicIngressOpen('gateway')` holds only when `isPublicIngressOpen('relay')` does and `shared` is on. Turning the relay off takes the machine off the shared address and keeps the saved `shared` for next time.
- **The declaration.** While the switch is on, the tunnel client asks `shared()` before each connect and sends `hello.shared` with the machine's display label (`directoryLabel` of the environment identity). An unreadable identity sends no `shared` and logs `[mcp-relay] shared label unavailable` once.
- **Gateway refusal.** A stream with `open.via: "gateway"` while `isPublicIngressOpen('gateway')` is false is destroyed before a byte is read, and the service logs `[mcp-relay] gateway stream refused: shared off` (no IP).
- **Gateway tag.** Otherwise the TLS ingress runs as for passthrough, and the delivered socket is tagged `via: 'gateway'` (`markRelaySocket`; a passthrough socket is `via: 'passthrough'`). `publicIngressOf` then answers `gateway`. A gateway socket is still a relay socket, so the upgrade guard answers 403, the remote request gate admits only the ten Public MCP surfaces (and only while `isPublicIngressOpen('gateway')` holds), it is never a trusted local caller, and OAuth metadata uses the machine's own issuer `https://<label>.mcp.overdeck.ai`.
- **Binding (D-8).** A client registered over gateway ingress is stored with `ingress: "gateway"` in `mcp-oauth.json`, and every access token minted for it carries `publicIngress: "gateway"`. `POST /mcp` answers 401 `{"error":"invalid_token"}` with `WWW-Authenticate: Bearer error="invalid_token"` for a gateway token on any other ingress (the relay's own address, Funnel or the local dashboard) and for any other token on gateway ingress (`gatewayBindingRefused`). The authorize page, the approval card and the Sign-ins list name such a sign-in as coming through mcp.overdeck.ai and say that overdeck.ai can read its MCP traffic.
- **Standing approval (D-16).** `mcp.public.relay.shared_auto_approve` (`read`, `message` or `operate`; any other value, `approve` included, reads as unset) approves a sign-in at that level without a person, and writes one `warn` activity entry "MCP sign-in approved automatically through the shared address (level <level>)", only when both the client was registered through the gateway and the authorize request itself arrived over gateway ingress (the route passes `publicIngressOf(request)` to `authorize()`). A gateway client's sign-in started at the machine's own address, over Funnel or locally, and any client registered outside the gateway, always wait for the operator. It has no write door: set it in `~/.overdeck/config.yaml`, and only on a review machine with sample data.
- **Route.** `GET /api/mcp/relay` also answers `shared` (the saved switch, also while the relay is off), `sharedAvailable`, `sharedUrl` (`https://mcp.overdeck.ai/mcp`) and `sharedAutoApprove`. `PUT` takes `{ "enabled"?: boolean, "shared"?: boolean }` with at least one (400 otherwise). `shared: true` when the relay is off after the request answers 409 `relay_off` and writes nothing; `{ "shared": … }` alone saves only the shared switch and applies once.

**Dashboard switch (PAN-5494).** Settings → Anywhere → "Public MCP through overdeck.ai" drives `GET`/`PUT /api/mcp/relay` (`routes/mcp-relay.ts`). Both answer only the internal token or the root session (no `route-scopes.ts` row, so the remote gate keeps them `admin`), and a `PUT` on a dashboard that is not the primary one answers 409 `not_primary` and writes nothing, because only the primary runs the tunnel. `PUT { "enabled": true }` reads the signed-in account, claims the hostname from the account service (always, so a re-registered device gets its new hostname), saves `mcp.public.relay` with the claimed hostname, and calls `applyMcpRelayConfig()`. `PUT { "enabled": false }` saves the switch off, keeps the hostname, applies, and never reads the account. `PUT`s run one at a time. `applyMcpRelayConfig()` restarts the service with the deps `startAnywhere` gave it, and does nothing until a start with a certificate factory has run, so a config write never starts a tunnel without one. `PUT /api/mcp/public` also calls it after its save, so turning Public MCP off stops the tunnel and the certificate manager, and turning it on restarts them while `mcp.public.relay.enabled` is still true; a failed apply is logged as `[mcp-relay] apply failed` and the route still answers 200.

The route reports one state; the first matching row wins:

| Condition | `state` | `error` |
| --- | --- | --- |
| the relay switch or `mcp.public.enabled` is off | `off` | none |
| not the primary dashboard | `error` | "Only the primary dashboard on this machine can run the overdeck.ai relay." |
| no saved hostname | `error` | "No relay hostname is saved. Turn the relay off and on again." |
| the tunnel is in error | `error` | the tunnel's message |
| the tunnel is online with a serving certificate | `online` | none |
| the tunnel is online without one | `certificate` | the certificate manager's last error |
| otherwise (`off` or `connecting` tunnel) | `connecting` | none |

The answer also carries `hostname`, `url` (`https://<hostname>/mcp`), `certificateExpiresAt`, `certificateRetryAt` and `ctAlert` (`null` until the first Certificate Transparency check, then `true` while an unexpired certificate this machine did not obtain is logged; see "Certificate Transparency watch"). A refused enable writes nothing and answers `{ error, message }`: 409 `signed_out`, 500 `account_unreadable`, 403 `relay_addon_required` (the account service's message), 409 `unauthorized`, 409 for a refused claim below 500 (for example `hostname_limit`) and 502 at 500 or above, 502 `account_unreachable`, and 500 `config_write_failed`. No answer carries the access token.

## Machine certificates (PAN-5493)

The machine gets and renews its own Let's Encrypt certificate for its relay hostname with ACME TLS-ALPN-01. The validator's `acme-tls/1` handshake reaches the machine through the passthrough relay and the TLS ingress above, which answers it from the slot's challenge context. The private key is generated on the machine and never leaves it.

**Files.** Everything lives in `~/.overdeck/mcp-relay/` (`<OVERDECK_HOME>/mcp-relay/`), mode 0700. Every file is mode 0600 and is written through a temporary sibling and a rename.

| File | Contents |
| --- | --- |
| `acme-account.pem` | The ACME account key (ECDSA P-256), created on the first order. |
| `acme-account-gts.pem` | The Google Trust Services ACME account key (ECDSA P-256), created on the first fallback order (PAN-5495). |
| `cert-key.pem` | The serving certificate's private key (ECDSA P-256, new for every order). |
| `cert.pem` | The serving certificate chain. The key and certificate are replaced as a pair (key first); a mismatched pair loads as "no certificate". |
| `issued.json` | Every certificate this machine obtained (schema below). |
| `acme-state.json` | The back-off after a failed order: `{ "v": 1, "hostname", "failures", "retryAt", "primaryFailures", "primaryRateLimited" }` (ms). `primaryFailures` and `primaryRateLimited` are the fallback counters (PAN-5495); a file without them reads as `0` and `false`. Deleted after a success. |
| `ct-watch.json` | The last successful Certificate Transparency check and every unknown certificate seen (PAN-5496). |

**When it orders.** The manager checks when the tunnel goes `online` (the first `ready` frame, and every reconnect) and every 12 h. It orders only while the tunnel is online, because validation reaches the machine only through it. A stored certificate that parses, covers the hostname, matches its key and has not expired is served. It is renewed (and still served until the replacement arrives) when either holds:

- its remaining lifetime is below `min(30 days, lifetime / 3)`: 30 days for a 90-day Let's Encrypt certificate, the last third for a shorter one;
- `issued.json` has no entry for its serial from the configured CA. This replaces a certificate from Let's Encrypt staging once the directory is production again.

Every order asks for exactly one identifier, the relay hostname (common name and the only SAN), so a renewal is exempt from Let's Encrypt's per-domain limit. At most one order runs per dashboard process, across managers: a restart during an order waits for it and then reads its certificate from disk. A new certificate replaces the serving context without a restart; streams already open keep the old one. The challenge context is in the slot only while an order runs.

**Back-off.** A failed order waits 1 h, then 2 h, 4 h, 8 h, 16 h, and 24 h for every later failure. `acme-state.json` keeps the wait across dashboard restarts (every `pan reload` restarts the dashboard), because Let's Encrypt's limit of 5 failed authorizations per hostname per hour has no override. An order that has not settled after 15 minutes fails with `order_timeout`, and its late result is discarded. To retry at once after fixing the cause, delete `~/.overdeck/mcp-relay/acme-state.json`, then turn the relay off and on (or restart the dashboard).

**Local challenge verification.** Unlike the relay's own control-host certificate, the machine leaves `acme-client`'s local challenge check on. Before it asks Let's Encrypt to validate, it dials `<hostname>:443` through public DNS and the relay back to its own TLS ingress. A missing DNS record, a relay that is down or a dropped tunnel then fails locally, the authorization is deactivated, and Let's Encrypt never counts a failed validation. The cost is one extra TLS round trip per order.

**Directory.** `OVERDECK_ACME_DIRECTORY` overrides `https://acme-v02.api.letsencrypt.org/directory`, for example with `https://acme-staging-v02.api.letsencrypt.org/directory`. It must be `https:` (or `http:` for `127.0.0.1`, `localhost` or `[::1]`, such as a local Pebble) with no credentials; anything else fails the order with `bad_acme_directory`. The CA id recorded in `issued.json` is the directory URL's host. No contact email is sent. Tests never reach a real CA: `loadAcmeCertificateAuthority` refuses under Vitest unless a test injects the module.

**`issued.json` (contract for S-F and S-G).** Entries are appended in obtain order and never removed. Each entry is written before the certificate files are replaced, so a crash never leaves a served certificate without a record. A missing or unparsable file reads as empty.

```json
{ "v": 1, "certificates": [
  { "hostname": "abcdefghijk2.mcp.overdeck.ai", "serial": "03a1f2…", "notBefore": "2026-12-03T13:00:00.000Z",
    "notAfter": "2027-03-03T13:00:00.000Z", "ca": "acme-v02.api.letsencrypt.org", "obtainedAt": "2026-12-03T13:05:00.000Z" } ] }
```

`serial` is the certificate's serial number in lowercase hex without colons.

**Status.** `getMcpRelayCertificateStatus()` in `mcp-relay-service.ts` returns:

```ts
{
  state: 'none' | 'valid' | 'ordering' | 'waiting';
  expiresAt: string | null;      // ISO notAfter of the serving certificate
  nextAttemptAt: string | null;  // ISO retry time while a back-off is pending
  error: { code: 'rate_limited' | 'order_failed' | 'bad_acme_directory' | 'fallback_unavailable' | 'order_timeout' | 'store_failed'; message: string } | null;
}
```

An order running is `ordering`; otherwise a pending back-off is `waiting`; otherwise a serving certificate is `valid`; otherwise `none`. `error` keeps the last failure until the next success. With no manager running the status is `none`.

**Logs.** One line per transition, never a key, certificate or key authorization: `[mcp-relay] cert=loaded expiresAt=<iso>`, `cert=ordering ca=<primary|fallback>`, `cert=issued expiresAt=<iso> ca=<CA id>`, and `cert=failed code=<code> ca=<primary|fallback> retryAt=<iso> message=<first 200 characters of the CA's error>`. A failed write of `acme-state.json` logs `cert=state-write-failed message=<first 200 characters>` and does not stop the manager.

**Wiring.** `startAnywhere` passes `createDefaultRelayCertificates` to `startMcpRelayTunnel` as `deps.certificates`; without it the service orders nothing. `restartMcpRelayTunnel()` reuses the last deps, so the routes call `applyMcpRelayConfig()`, never a bare `startMcpRelayTunnel()`, after a config write.

`tests/unit/lib/mcp/relay/cert-alpn-loopback.test.ts` runs a real manager and the real TLS ingress with a fake CA: during the order an `acme-tls/1` handshake gets the challenge certificate, and afterwards the issued certificate answers `http/1.1`.

## Fallback CA: Google Trust Services (PAN-5495)

Let's Encrypt allows 50 new certificates per 7 days for all of `overdeck.ai`, and every relay hostname is under `mcp.overdeck.ai`. When Let's Encrypt refuses, the machine gets its certificate from Google Trust Services (GTS), a second free ACME CA with its own limits. GTS directory: `https://dv.acme-v02.api.pki.goog/directory`; its CA id in `issued.json` is `dv.acme-v02.api.pki.goog`. The deploy runbook's CAA records already allow `pki.goog`.

**When the fallback is on.** Only with the default primary: the fallback is off while `OVERDECK_ACME_DIRECTORY` is set, so a check against Let's Encrypt staging or a local Pebble never ends in a real GTS certificate. No variable points the fallback at another directory.

**When it is used.** An order goes to GTS when the primary has answered `rate_limited`, or has failed three orders in a row (any failure code) since the last success. The primary failure that switches to GTS waits 60 seconds before the first GTS order, instead of the 1 h back-off, so a new user at the weekly limit gets a certificate in about a minute. Every other failure keeps the 1 h doubling back-off above, and `failures` keeps counting. After any successful order the next order goes to Let's Encrypt again. A GTS failure with `fallback_unavailable` also sends the next order to Let's Encrypt; any other GTS failure (for example `order_failed`) sends it to GTS again. The counters live in `acme-state.json` (`primaryFailures`, `primaryRateLimited`), so a restart keeps them.

**EAB keys.** GTS refuses a new ACME account without External Account Binding (EAB). The machine has no Google credential, so it asks the account service for one EAB key (`POST /v1/mcp-relay/eab`, `docs/ACCOUNT-SERVICE.md`) with its device token. Before each GTS order the machine asks GTS whether its account key, `acme-account-gts.pem`, already has an account; that request sends no EAB. Only when it has none does the machine fetch an EAB key and register. An EAB key registers one account, and a GTS account does not expire, so a machine normally uses one EAB key ever. The key stays in memory for that one request and is never written to disk or logged.

**GTS certificates are kept.** A stored certificate whose `issued.json` entry has `"ca": "dv.acme-v02.api.pki.goog"` is served and renewed on the normal schedule; it is not re-ordered because its CA is not the primary. With the fallback off (`OVERDECK_ACME_DIRECTORY` set), only the configured directory's certificates count, so a GTS certificate is replaced from that directory, the same rule as for a staging certificate.

**`fallback_unavailable`.** The EAB key could not be obtained: the machine is signed out, the account has no relay add-on, the account service has no `GTS_SERVICE_ACCOUNT_JSON` (`/healthz` shows `"gtsEab":false`), Google refused, or the network failed. The Settings panel shows the message as is: the add-on message, or `Google Trust Services is unavailable: <reason>`, never a token or key.

**Logs.** `cert=ordering ca=<primary|fallback>`, `cert=issued expiresAt=<iso> ca=<CA id>` and `cert=failed code=<code> ca=<primary|fallback> retryAt=<iso> message=…`.

## Certificate Transparency watch (PAN-5496)

Overdeck controls the `mcp.overdeck.ai` DNS zone, so it could obtain a certificate for a user's relay hostname and decrypt that user's MCP traffic at the relay. Every publicly trusted certificate is logged in Certificate Transparency (CT) logs, so such a certificate is public evidence. The machine looks for that evidence once a day and warns the user. This watch is what makes the privacy claim "at a machine's own address, overdeck.ai cannot read MCP traffic without a detectable attack" true. It does not cover the shared address `mcp.overdeck.ai`, where overdeck.ai holds the certificate and can read the traffic by design; that certificate names only `mcp.overdeck.ai`, so the watch never counts it (PAN-6240 D-20).

**Two queries.** Each run asks crt.sh for `https://crt.sh/?q=<hostname>&output=json` and for `https://crt.sh/?q=*.mcp.overdeck.ai&output=json` (the zone wildcard, `'*.' + hostname.slice(hostname.indexOf('.') + 1)`). An exact-hostname query does not return a wildcard certificate that covers the hostname, and a `*.mcp.overdeck.ai` certificate would be the cheapest interception for the zone owner (one certificate for every user), so the wildcard needs its own query. No legitimate Overdeck component obtains a zone wildcard: machines order one exact name each, and the relay's own certificate is for `mcp-relay.overdeck.ai`, outside the zone. Requests carry only `User-Agent: overdeck-ct-watch` and `Accept: application/json`; both names sent are already public in CT logs.

**Unknown certificates.** A crt.sh row counts only when its `common_name` or one of its `name_value` lines (lowercased, trimmed) equals the hostname or the zone wildcard. crt.sh lists a precertificate and its certificate as two rows with the same serial, so rows are deduplicated by serial. A counted row is unknown when its normalized serial (lowercase, no colons or whitespace, no leading zeros; crt.sh keeps a leading `00` byte that `issued.json` does not) matches no serial of an `issued.json` entry for this hostname. Entries for a past hostname of this machine never make a row known.

**Schedule.** `RelayCtWatch` ticks every 10 minutes while the relay service runs (relay switch on, primary dashboard); the first tick is 10 minutes after start. A tick does nothing until `issued.json` has an entry for the hostname. The first run is due 10 minutes after the earliest `obtainedAt` for the hostname, later runs 24 hours after the last successful run (`checkedAt` in `ct-watch.json`), so the due time survives dashboard restarts. A dashboard that restarts more often than every 10 minutes for a whole day skips that day's run.

**Failures.** A network error, a 60-second timeout, a status other than 200, a body over 2 MiB, or a body that is not a JSON array, on either query, writes nothing, emits nothing and leaves `ctAlert` as it was. The run is retried no sooner than 1 hour later (in memory only, so the first due tick after a restart may retry at once). crt.sh often answers `502 Bad Gateway`; an outage only delays detection and is never recorded as a clean run. `[]` is a clean answer.

**`ct-watch.json`** (mode 0600, in `~/.overdeck/mcp-relay/`):

```json
{ "v": 1, "hostname": "abcdefghijk2.mcp.overdeck.ai", "checkedAt": "2026-12-06T10:00:00.000Z",
  "unknown": [ { "serial": "4a3f…", "issuer": "C=US, O=Let's Encrypt, CN=R11", "names": ["abcdefghijk2.mcp.overdeck.ai"],
                 "notBefore": "2026-12-01T00:00:00.000Z", "notAfter": "2027-03-01T00:00:00.000Z",
                 "crtShId": 123456, "firstSeenAt": "2026-12-06T10:00:00.000Z", "reported": true } ] }
```

`serial` is normalized. Unknown certificates are appended and never removed. A missing or unparsable file, `v !== 1` or another hostname reads as `{ checkedAt: null, unknown: [] }`; a malformed `unknown` element is dropped.

**`ctAlert`.** `GET /api/mcp/relay` (and the `PUT` answer) reads `ct-watch.json` for the saved hostname on every request, so the warning shows while the relay is off and right after a restart. `null`: no saved hostname or no successful run on record. `false`: the last run was clean, or every unknown certificate has expired. `true`: at least one unknown certificate has not expired. Settings → Anywhere then shows "A certificate for this hostname that this machine did not request appeared in a public Certificate Transparency log. Turn the relay off and report it."

**Activity entry.** Each unknown certificate produces one `error` activity entry, ever, with id `mcp-relay-ct:<hostname>:<serial>`, message `Certificate Transparency shows a certificate for <hostname> that this machine did not request`, details `{ hostname, serial, issuer, names, notBefore, notAfter, crtShId }`, link `/settings/anywhere`, and a desktop notification. An entry that could not be confirmed stays `reported: false` and is tried again on the next successful run. An expired unknown certificate still gets its entry but does not hold `ctAlert`.

**Logs.** `[mcp-relay] ct=clean`, `ct=alert unknown=<count of unexpired unknown certificates>`, `ct=failed reason=<network|timeout|http_status|too_large|bad_json>`, and `ct=state-write-failed message=<first 200 characters>` (counted as a failed run).

**Wiring.** `startAnywhere` passes `createDefaultRelayCtWatch` to `startMcpRelayTunnel` as `deps.ctWatch`; the service starts the watch after the certificate manager and stops it in `stopMcpRelayTunnel`. Without the factory nothing queries crt.sh, so tests never reach it.

**False alarms and no dismiss.** Two rare cases make the machine's own certificate look unknown. An order that failed with `order_timeout` but was issued later by the CA, or a process killed between issuance and the `issued.json` write, leaves no `issued.json` entry: the certificate's issuer is Let's Encrypt and its `notBefore` is near a `cert=failed code=order_timeout` log line. And a lost `issued.json`, followed by a new order, keeps only the newest serial. There is no acknowledge button: the warning clears when that certificate expires (at most 90 days for Let's Encrypt). Anything else, above all a `*.mcp.overdeck.ai` certificate or an issuer that is not Let's Encrypt, is a real alarm.

## Shared address `mcp.overdeck.ai` (PAN-6240)

Catalogs such as the ChatGPT and Codex directory need one fixed HTTPS endpoint for every user. The shared address `https://mcp.overdeck.ai/mcp` is that endpoint: the relay ends TLS there, runs a gateway with its own OAuth server, and forwards each request to the user's chosen machine over that machine's tunnel. The design is `.pan/drafts/PAN-6240.md`; the gateway is built in #6243 and described in "Gateway (PAN-6243)" below. This issue ships the wire fields and every machine-side rule (see "Shared address on the machine" above).

**Request path.**

```
ChatGPT ──TLS──▶ mcp.overdeck.ai:443 (relay, TLS ends here, gateway)
                    │  POST /mcp with the gateway's own token
                    │  1. verify the token; label and account from it
                    │  2. a tunnel for the label exists, declared shared, and belongs to the account
                    │  3. open a stream to the machine with via: "gateway"
                    ▼
machine tunnel ◀── open {streamId, clientIp, clientPort, via:"gateway"}
machine ──wss──▶ /v1/stream/<id>          (the machine dials, as for passthrough)
gateway ──TLS client (SNI <label>.mcp.overdeck.ai, public CA check)──▶ machine TLS ingress
                    │  POST /mcp with the machine's token
                    ▼
machine: gateway ingress admits only Public MCP while the shared switch holds; the token must be a gateway sign-in's token
```

**Sign-in sequence.**

1. The client registers at the gateway (`POST /oauth/register`).
2. The client opens the gateway's `GET /oauth/authorize`; the browser signs in to overdeck.ai with GitHub through the account service (#6242).
3. The gateway shows the account's machines whose tunnel declared `shared`; the user picks one.
4. The gateway registers an OAuth client at that machine over a gateway stream, so the machine stores it with `ingress: "gateway"`, and sends the browser through the machine's own authorize page. The owner approves in the dashboard (or `shared_auto_approve` approves).
5. The machine redirects to `https://mcp.overdeck.ai/oauth/machine-callback`; the gateway exchanges the machine's code at the machine's token endpoint and returns its own tokens to the client.

**Rules in short.**

- **Gateway to machine (D-5).** One stream per forwarded request. The machine is the TLS server with its own certificate; the gateway checks it against the public CAs. Every request is authorized by a machine-issued OAuth token.
- **Unreachable machine (D-13).** No tunnel, a tunnel without `shared`, or a tunnel for another account: `POST /mcp` answers 503 with `Retry-After: 30`; token and refresh answer 503 `temporarily_unavailable`.
- **Rate limits (D-14).** In gateway memory: per client IP for register, authorize and token; per machine hostname 120 `POST /mcp` per minute and at most 16 concurrent forwarded requests, so passthrough keeps half of the 32 streams.
- **Logs (D-15).** One `gateway_request` line per request (see "Logs").
- **Cost (D-21).** Forwarded bytes cross the relay twice, as for passthrough, and are not metered against the relay allowance in this release.
- **What overdeck.ai can read.** At `https://<label>.mcp.overdeck.ai/mcp` it sees only the hostname, client IP, timing and byte counts. At `https://mcp.overdeck.ai/mcp` it can read every MCP request and response, the account, and the email at sign-in.

**Chosen labels (not built).** A chosen label such as `mybrand.mcp.overdeck.ai` would need: an allocation rule in the account service (uniqueness across accounts, a reserved-word and trademark list beyond `RESERVED_RELAY_LABELS`, a rename policy that never reuses a released name for another account), a wider `RELAY_HOSTNAME_RE` in contracts and in the relay, and nothing new for certificates because each machine already orders its own exact-name certificate (renaming means a new order and a CT entry under the new name). A chosen name is public in CT logs, so the UI must say so. Operator priority 2026-12-06: very low. Nothing is built.

## Gateway (PAN-6243)

The gateway is `services/mcp-relay/src/gateway/`. It runs only while `MCP_GATEWAY_HOSTNAME` is set; without it the relay is unchanged on the wire. TLS for the gateway host ends in the relay with its own ACME certificate, and `src/gateway/server.ts` (an `http.Server` that never listens, like the control server) routes each request by exact method and raw path. The PRD is `.pan/drafts/PAN-6243.md`. The registry keeps each tunnel's ticket `userId` and its `hello.shared` declaration; a `refresh` whose ticket carries another `userId` closes the tunnel with `bad_ticket`, so a tunnel's account never changes under the gateway.

**Routes.** The limit key is the client IP from the PROXY v2 header, except for `/mcp`.

| Method and path | Route name | Limit bucket |
| --- | --- | --- |
| `GET /.well-known/oauth-protected-resource`, `GET /.well-known/oauth-protected-resource/mcp` | `metadata` | none |
| `GET /.well-known/oauth-authorization-server`, `GET /.well-known/openid-configuration` (the same body) | `metadata` | none |
| `GET /.well-known/openai-apps-challenge` (`text/plain`, or 404 when unset) | `challenge` | none |
| `POST /oauth/register` | `register` | `register` |
| `GET /oauth/authorize` | `authorize` | `sign_in` |
| `GET /oauth/account-callback` | `account_callback` | `sign_in` |
| `GET`, `POST /oauth/review-login` (404 unless `MCP_GATEWAY_REVIEW_LOGIN` is set) | `review_login` | `sign_in` for GET; POST counts `review_login` |
| `GET`, `POST /oauth/pick` | `pick` | `sign_in` |
| `GET /m/<host label>/oauth/mcp/authorize` | `machine_page` | `sign_in` |
| `GET /m/<host label>/oauth/mcp/authorize/status` | `machine_status` | `status` |
| `GET /oauth/machine-callback` | `machine_callback` | `sign_in` |
| `POST /oauth/token`, `POST /oauth/revoke` | `token`, `revoke` | `token` |
| `GET /oauth/userinfo` (answered from the sealed token, no machine fetch) | `userinfo` | none |
| `GET /oauth/jwks` | `jwks` | none |
| `POST`, `GET`, `DELETE /mcp` (GET and DELETE answer 405) | `mcp` | `mcp`, per machine hostname |
| anything else (404 `not found`) | `not_found` | none |

The gateway's own pages send `Referrer-Policy: same-origin`, never `no-referrer`: under `no-referrer` a browser sends `Origin: null` on the page's own form POST, and `POST /oauth/pick` and `POST /oauth/review-login` accept only `Origin: <gateway origin>`. A refused limit answers 429 with `Retry-After`: JSON `{"error":"rate_limited"}` on API routes, the page "Too many attempts. Try again later." on HTML routes. A handler that throws answers 500 `{"error":"server_error"}`. The gateway sends no CORS header.

**Sealed values.** The gateway stores no client and no token; it verifies these with `MCP_GATEWAY_KEY` (`src/gateway/seal.ts`). `mac = base64url(HMAC-SHA256(MCP_GATEWAY_KEY, typ + "|" + payload [+ "|" + machine token]))`, compared in constant time.

| Value | Format | Payload (base64url JSON) |
| --- | --- | --- |
| Client id | `odgc_<payload>.<mac("client")>`, at most 2,048 characters | `{ v: 1, n: <client name>, r: [<redirect URIs>], t: <issued-at seconds> }` |
| Access token | `odga_<payload>.<mac("access")>.<machine access token>` | `{ v: 1, label, uid, em, lg, mc: <machine client id>, cid: <22-char SHA-256 of the client id>, oi: 0 or 1 }` |
| Refresh token | `odgr_<payload>.<mac("refresh")>.<machine refresh token>` | the same as the access token |

A machine token is accepted as 1 to 512 base64url characters, whatever its prefix. A token is refreshed only with the `client_id` it was issued to.

**Flows and codes.** A sign-in in progress is a flow in gateway memory for 15 minutes, bound to the browser by the cookie `__Host-odg_flow=<flow id>.<nonce>` (`Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=900`; the flow keeps only the nonce's SHA-256). A newer sign-in in the same browser replaces the cookie, and the older one fails its next step. A gateway code lives 60 seconds and is used once. An expired flow or code is refused at once and leaves memory within 15 seconds: a sweep runs every 15 seconds while the gateway holds any flow or code, so the email of an abandoned sign-in does not wait for another request (PAN-7122). At most 10,000 flows and 10,000 codes exist at a time.

**Sign-in sequence.**

1. The client registers: `POST /oauth/register` answers a sealed `odgc_` client id. The machine's registration rules apply; ChatGPT's and Claude's callbacks are https and register as is.
2. `GET /oauth/authorize` checks the client and its return address (else a 400 page, no redirect), then `response_type`, the S256 challenge, `state`, `resource` (absent or `<gateway origin>/mcp`) and `nonce`; those errors redirect to the client with `iss`. Unknown scope words are ignored. It sets the flow cookie and shows the landing page.
3. "Continue with overdeck.ai" goes to `<MCP_GATEWAY_ACCOUNT_URL>/auth/mcp-gateway?redirect_uri=<gateway origin>/oauth/account-callback&state=<flow id>&code_challenge=…&code_challenge_method=S256` (#6242). The callback redeems the code at `POST <account>/v1/mcp-gateway/identity` with `Authorization: Bearer <MCP_GATEWAY_SECRET>` and the PKCE verifier. Or "App reviewer sign-in" signs in as the configured identity.
4. The picker lists the account's machines whose tunnel declared `shared`; "Check again" (`GET /oauth/pick`) re-renders it. `POST /oauth/pick` needs `Origin: <gateway origin>`.
5. The gateway registers a machine client at the chosen machine (`POST /oauth/mcp/register` over a gateway stream, `redirect_uris: ["<gateway origin>/oauth/machine-callback"]`) and answers 303 to `/m/<host label>/oauth/mcp/authorize?flow=<flow id>`.
6. That page is the machine's own authorize page. The gateway builds the machine query from the flow (it ignores every other browser parameter), copies only `content-type`, `content-security-policy`, `cache-control`, `referrer-policy` and `x-frame-options`, and never `set-cookie`. The page's relative status poll reaches `/m/<host label>/oauth/mcp/authorize/status`, which forwards only `request`. Every proxied request checks again that the machine is shared and owned by the signed-in account.
7. After the owner approves, `/oauth/machine-callback` stores a gateway code and redirects to the client with `code`, the client's `state` and `iss`.
8. `POST /oauth/token` takes the code once, exchanges the machine code at the machine's `POST /oauth/mcp/token` with the client's own `code_verifier`, and answers sealed `odga_`/`odgr_` tokens; with `openid` it adds an ES256 `id_token` (`iss`, `sub` = account id, `aud` = client id, `email`, `email_verified: true`, `preferred_username`, `nonce` when sent; a refresh re-issues it without `nonce`). `POST /oauth/revoke` forwards the wrapped token to its machine and answers 200 `{}`, or 503 `temporarily_unavailable` when the machine cannot be reached.

**`/mcp`.** Checks run in this order: the token seal (missing: 401 with `WWW-Authenticate: Bearer resource_metadata="<gateway origin>/.well-known/oauth-protected-resource/mcp"`; invalid: the same plus `error="invalid_token"`), then the tunnel, then the per-hostname limit, then the 1 MiB body cap (413), then one machine fetch. Only `content-type`, `accept`, `mcp-session-id`, `mcp-protocol-version`, `last-event-id` and `content-length` go to the machine, with `authorization: Bearer <machine token>`. Only `content-type`, `mcp-session-id`, `cache-control` and `retry-after` come back, and the body (SSE included) streams without buffering. A machine 401 becomes 401 with `error="invalid_token"`. No free gateway stream for the machine answers 429 with `Retry-After: 1`. An unreachable machine answers 503 with `Retry-After: 30` and a JSON-RPC error whose message is one of:

- no tunnel, or the machine did not answer: "The Overdeck machine for this sign-in is offline. Try again when it is online."
- tunnel without `shared`: "The Overdeck machine for this sign-in is not reachable through mcp.overdeck.ai. Turn on Reachable through mcp.overdeck.ai in Settings → Anywhere on that machine."
- tunnel of another account: "The Overdeck machine for this sign-in belongs to another overdeck.ai account."

**Machine fetch.** Each request to a machine (register, authorize page, status, token, revoke, `/mcp`) is one gateway stream (`open.via: "gateway"`, with the gateway client's address as `clientIp`), one TLS client connection that checks the machine's own certificate against Node's default CA store, and one HTTP/1.1 request with `Connection: close` (`src/gateway/upstream.ts`). The two ends of the stream pair are linked, so a finished fetch frees the machine's stream slot at once.

**Files.** The `id_token` key is `<MCP_RELAY_DATA_DIR>/gateway/id-token-key.pem` (EC P-256, PKCS#8, file 0600 in a 0700 directory), created on first start; its `kid` is the RFC 7638 thumbprint. The gateway host's certificate is under `<MCP_RELAY_DATA_DIR>/gateway-host/` (`key.pem`, `cert.pem`), ordered and renewed like the control host's with the same ACME account key.

**Restarts and keys.** A relay restart loses only the sign-ins in progress (flows and codes). Issued client ids and tokens keep working while `MCP_GATEWAY_KEY` is unchanged; changing it signs every client out.

## Routing

For each accepted TCP connection:

1. **Client address.** With `MCP_RELAY_PROXY_PROTOCOL=v2` (Fly) the connection must start with a PROXY protocol v2 header; anything else is closed and logged `bad_proxy`. A `PROXY` command gives the client address; a `LOCAL` command (health checks) uses the socket's address. With `off` (a VPS, local runs, tests) no header is read and the socket's address is used.
2. **ClientHello.** The relay reads the ClientHello, at most 16 KiB in at most 64 TLS records, within 10 s of the connection.
3. **Route by SNI.**
   - `mcp-relay.overdeck.ai` → TLS terminates in the relay (below).
   - The gateway host (`MCP_GATEWAY_HOSTNAME`, PAN-6243), while the gateway runs → TLS terminates in the relay with the gateway host's own certificate (TLS-ALPN-01 as for the control host), and the connection goes to the gateway with the client address.
   - A name matching `RELAY_HOSTNAME_RE` with a live tunnel → a stream on that tunnel.
   - Anything else, no SNI, or no tunnel → the connection is closed without sending a byte (`conn_refused` with `unknown_host`, `no_sni`, `no_tunnel` or `busy`).

**Control host and ACME.** When the ClientHello for the control host offers ALPN `acme-tls/1` and an ACME order holds a TLS-ALPN-01 challenge, the relay completes that handshake with the challenge certificate and closes. With `acme-tls/1` and no pending challenge, it closes. Otherwise it terminates TLS with the serving certificate (ALPN `http/1.1`) and hands the connection to the control server. Before the first certificate exists, only TLS-ALPN-01 handshakes succeed, so tunnels cannot connect for about a minute after the first deploy. A connection that closes before sending any byte is not logged: Fly's TCP check does that every 15 s.

## Limits

| Limit | Value | Constant |
| --- | --- | --- |
| Control-host connection must complete a WebSocket upgrade (`/healthz` is answered in this window) | 10 s | `controlUpgradeTimeoutMs` in `src/tunnels.ts` |
| `hello` after the tunnel upgrade | 10 s | `helloTimeoutMs` in `src/tunnels.ts` |
| PROXY header and ClientHello read | 10 s | `clientHelloTimeoutMs` in `src/tunnels.ts` |
| ClientHello size | 16 KiB | `MAX_CLIENT_HELLO_BYTES` in `src/client-hello.ts` |
| TLS records one ClientHello may span (real clients use one or two) | 64 | `MAX_CLIENT_HELLO_RECORDS` in `src/client-hello.ts` |
| PROXY v2 header | 16-byte header, an address block of at most 36 bytes, and at most 2,048 bytes of TLVs | `MAX_PROXY_V2_TLV_BYTES` in `src/proxy-v2.ts` |
| Streams per hostname (pending plus active) | 32 | `maxStreamsPerHostname` in `src/tunnels.ts` |
| Tunnels per process | 1,000 | `maxTunnels` in `src/tunnels.ts` |
| Stream open (machine dials the data socket) | 10 s | `streamOpenTimeoutMs` in `src/tunnels.ts` (`STREAM_OPEN_TIMEOUT_MS`) |
| Stream idle (no byte in either direction) | 5 min | `streamIdleMs` in `src/tunnels.ts` |
| Ticket grace after `exp` | 30 s | `ticketGraceMs` in `src/tunnels.ts` (`TICKET_GRACE_MS`) |
| Control frame size | 4 KiB | `MAX_CONTROL_FRAME_BYTES` (contracts) |
| Data-socket WebSocket message size | 1 MiB | `MAX_DATA_MESSAGE_BYTES` in `src/control-server.ts` |
| WebSocket close handshake wait | 2 s | `WS_CLOSE_TIMEOUT_MS` in `src/control-server.ts` |
| WebSocket compression | off on both socket kinds | `perMessageDeflate: false` |
| Gateway `register` (per client IP) | 20 per 10 min | `GATEWAY_LIMITS` in `src/gateway/limits.ts` |
| Gateway `sign_in`: authorize, account callback, reviewer form, pick, machine page, machine callback (per client IP) | 30 per 10 min | `GATEWAY_LIMITS` |
| Gateway `status`: the proxied status poll (per client IP) | 60 per min | `GATEWAY_LIMITS` |
| Gateway `token`: token and revoke (per client IP) | 120 per 10 min | `GATEWAY_LIMITS` |
| Gateway `review_login`: reviewer password attempts (per client IP) | 10 per 15 min | `GATEWAY_LIMITS` |
| Gateway `mcp`: `POST /mcp` (per machine hostname) | 120 per min | `GATEWAY_LIMITS` |
| Gateway streams in flight per machine hostname (passthrough keeps 16 of the 32) | 16 | `MAX_GATEWAY_STREAMS_PER_HOSTNAME` in `src/gateway/upstream.ts` |
| Gateway machine connect (the machine dials and the TLS handshake ends) | 10 s | `UPSTREAM_CONNECT_TIMEOUT_MS` in `src/gateway/upstream.ts` |
| Gateway `/mcp` request body | 1 MiB | `MAX_MCP_BODY_BYTES` in `src/gateway/mcp-forward.ts` |
| Gateway flows in progress, gateway codes | 10,000 each | `DEFAULT_MAX_FLOWS`, `DEFAULT_MAX_CODES` in `src/gateway/flows.ts` |

## Configuration

Environment variables only; `main.ts` prints one `mcp-relay: <problem>` line per bad variable to stderr and exits 1. A problem names the variable and the rule, never the value.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MCP_RELAY_TICKET_KEY` | required, secret | 32 random bytes in standard base64. The same value as the account Worker's `MCP_RELAY_TICKET_KEY` (`docs/ACCOUNT-SERVICE.md`). Never on the command line, never in the image, never logged |
| `MCP_RELAY_LISTEN_HOST` | `0.0.0.0` | Listen address |
| `MCP_RELAY_LISTEN_PORT` | `8443` | Listen port; `0` picks a free port |
| `MCP_RELAY_PROXY_PROTOCOL` | `v2` | `v2` behind Fly's `proxy_proto` handler, `off` everywhere else |
| `MCP_RELAY_DATA_DIR` | `/data` | Volume for the control-host certificate and the ACME account key |
| `MCP_RELAY_ACME_DIRECTORY` | Let's Encrypt production | An `https:` ACME directory URL; the first deploy uses Let's Encrypt staging |
| `MCP_RELAY_ACME_EMAIL` | none | Optional contact address for the ACME account |
| `MCP_GATEWAY_HOSTNAME` | unset (gateway off) | The shared-address gateway host, `mcp.overdeck.ai` in production: a lowercase DNS name other than the control host and the per-machine names. Unset: the gateway is off and no other `MCP_GATEWAY_*` variable is read |
| `MCP_GATEWAY_KEY` | required with the hostname, secret | 32 random bytes in standard base64; seals client ids and tokens. Changing it signs every client out |
| `MCP_GATEWAY_SECRET` | required with the hostname, secret | 32 random bytes in standard base64; the bearer the gateway sends to the account service. The same value as the account Worker's `MCP_GATEWAY_SECRET` |
| `MCP_GATEWAY_ACCOUNT_URL` | `https://account.overdeck.ai` | The account service: an https origin with no path, query or fragment |
| `MCP_GATEWAY_OPENAI_CHALLENGE` | unset (404) | 1 to 512 visible ASCII characters served at `/.well-known/openai-apps-challenge` |
| `MCP_GATEWAY_REVIEW_LOGIN` | unset (no reviewer sign-in) | JSON `{"username","passwordSha256","userId","email"}`: username 1 to 64 of `A-Za-z0-9._-`, `passwordSha256` 64 lowercase hex, `userId` 1 to 128 characters, an email. Adds "App reviewer sign-in" to the landing page |

## Logs

One JSON object per line on stdout: `{"ts":"<ISO time>","event":"…",…}`.

- **Events:** `listening`, `tunnel_open`, `tunnel_close`, `stream_end`, `conn_refused`, `cert_loaded`, `cert_issued`, `cert_failed`, `shutdown`; with the shared-address gateway (#6243), `gateway_request`.
- **Allowed fields:** `ts`, `event`, `hostname`, `streamId`, `bytesIn`, `bytesOut`, `durationMs`, `outcome`, `tunnels`, `port`, `expiresAt`, and on `gateway_request` only `route`, `status` and `accountId`. The `LogFields` type in `src/log.ts` is the allow-list, so nothing else compiles. `gateway_request` (PAN-6240 D-15) carries `route` (a fixed route name, never the raw path), `status`, `durationMs`, `bytesIn`, `bytesOut`, `outcome`, and when known `hostname` and `accountId`.
- **Never logged:** a ticket, a key, a certificate, a client IP address, a user id (except the account id on `gateway_request`) or a device id. A gateway line also never carries a body, a token, a code, a sealed value, an email, a query string or a header value.
- **`stream_end`** carries `bytesIn` (public to machine, the ClientHello included), `bytesOut`, `durationMs` and `outcome` (`closed`, `idle_timeout` or `error`). There is no metering beyond this line.
- **`conn_refused` outcomes:** `bad_proxy`, `bad_hello`, `hello_timeout`, `closed_early`, `no_sni`, `unknown_host`, `no_tunnel`, `busy`, `stream_timeout`, `no_cert`, `no_challenge`. For the gateway host, `no_cert` and `no_challenge` carry `hostname: <gateway host>`.
- **`gateway_request` routes:** `metadata`, `challenge`, `register`, `authorize`, `account_callback`, `review_login`, `pick`, `machine_page`, `machine_status`, `machine_callback`, `token`, `revoke`, `userinfo`, `jwks`, `mcp`, `not_found`. `outcome` defaults to `ok` below status 400 and `error` from 400; a route sets a more exact one. On `/mcp`: `ok`, `bad_token`, `no_tunnel`, `not_shared`, `wrong_account`, `rate_limited`, `busy`, `too_large`, `unreachable`, `machine_401`. On the sign-in and token routes, among others: `unknown_client`, `bad_redirect`, `invalid_request`, `expired`, `access_denied`, `account_failed`, `forbidden`, `bad_login`, `machine_refused`, `too_many`, `invalid_grant`, `temporarily_unavailable` causes (`no_tunnel`, `busy`, `unreachable`, `not_shared`).

## Control-host certificate

- **Files.** `<MCP_RELAY_DATA_DIR>/control/` (mode 0700) holds `account-key.pem`, `key.pem` and `cert.pem` (mode 0600, written to a `.tmp` sibling and renamed). Keys are ECDSA P-256.
- **Renewal.** At start and every 12 h the relay orders a certificate when there is no readable certificate for `mcp-relay.overdeck.ai` or fewer than 30 days remain. One order at a time; the order runs in the background and the relay serves the old certificate meanwhile.
- **Back-off.** A failed order waits 1 h, then 2 h, 4 h, 8 h, 16 h, then 24 h for every later failure. Success resets it. A restart retries at once.
- **ACME details.** TLS-ALPN-01 only, on port 443, with `skipChallengeVerification` because a Fly machine may not reach its own public IPv4.
- **First deploy against staging.** Point `MCP_RELAY_ACME_DIRECTORY` at `https://acme-staging-v02.api.letsencrypt.org/directory` until CP-3 passes, then delete the staging files (Deploy step 8). Let's Encrypt's production rate limits (https://letsencrypt.org/docs/rate-limits/) count certificates per registered domain, so `overdeck.ai` shares them with the machines' own certificates for `*.mcp.overdeck.ai` names; the control host needs about one certificate every 60 days, and the override in step 9 covers the rest.

## Local development

`main.ts` runs by Node's built-in TypeScript type stripping, which is on by default from Node 22.18.0. On Node 22.6 to 22.17, add `--experimental-strip-types` to the `node` command.

```bash
npm run typecheck:mcp-relay
npx vitest run tests/unit/services/mcp-relay/
MCP_RELAY_TICKET_KEY="$(openssl rand -base64 32)" MCP_RELAY_PROXY_PROTOCOL=off \
  MCP_RELAY_LISTEN_HOST=127.0.0.1 MCP_RELAY_LISTEN_PORT=8443 MCP_RELAY_DATA_DIR=/tmp/mcp-relay \
  node --disable-warning=ExperimentalWarning services/mcp-relay/src/main.ts
docker build -f services/mcp-relay/Dockerfile -t overdeck-mcp-relay .
```

Tests never run ACME: they start the relay with `fixedControlCert` and a throwaway CA from `services/mcp-relay/test-support/test-ca.ts`. The image builds from the repo root; `services/mcp-relay/Dockerfile.dockerignore` is an allow-list, so only the relay sources and `packages/contracts/src/mcp-relay.ts` enter the build context.

## Deploy (operator only)

Operator-only. **No agent deploys**, and no agent runs any `fly` command that creates, changes or deploys anything, or changes DNS. These steps cost money or touch production (PAN-5058 D-17). Run them from the repo root. The app name `overdeck-mcp-relay` and region `iad` in `services/mcp-relay/fly.toml` are defaults you may change; keep them consistent across the steps.

1. **App.** `fly apps create overdeck-mcp-relay`. Expected: `fly apps list` lists `overdeck-mcp-relay`.
2. **Volume.** `fly volumes create mcp_relay_data --app overdeck-mcp-relay --region iad --size 1`. Expected: `fly volumes list --app overdeck-mcp-relay` lists `mcp_relay_data` in `iad`.
3. **Dedicated IPv4.** `fly ips allocate-v4 --app overdeck-mcp-relay` (a dedicated IPv4, billed monthly; CP-3 confirms raw TCP on 443 works with it), then `fly ips allocate-v6 --app overdeck-mcp-relay`. Expected: `fly ips list --app overdeck-mcp-relay` shows a dedicated (not shared) IPv4 address and an IPv6 address.
4. **DNS records, before the first deploy.** The relay orders its certificate at start and a failed order waits 1 h, so DNS must resolve first. In the `overdeck.ai` zone, DNS only (no proxying): `A mcp-relay` and `A *.mcp` to the dedicated IPv4, `AAAA mcp-relay` and `AAAA *.mcp` to the IPv6, and `CAA overdeck.ai` allowing `letsencrypt.org` and `pki.goog` (`0 issue "letsencrypt.org"`, `0 issue "pki.goog"`). Expected: `dig +short mcp-relay.overdeck.ai` and `dig +short abcdefghijk2.mcp.overdeck.ai` print the IPv4; `dig +short CAA overdeck.ai` prints both CAA records.
5. **Secret.** Stage the same value as the account Worker's `MCP_RELAY_TICKET_KEY` (`docs/ACCOUNT-SERVICE.md` "Deploy") through standard input, so the key never appears in a command's arguments or in shell history: `read -rs KEY && printf 'MCP_RELAY_TICKET_KEY=%s\n' "$KEY" | fly secrets import --app overdeck-mcp-relay --stage; unset KEY`, then paste the key and press Enter. Expected: `fly secrets list --app overdeck-mcp-relay` lists `MCP_RELAY_TICKET_KEY`.
6. **Staging deploy.** `fly deploy . --config services/mcp-relay/fly.toml --dockerfile services/mcp-relay/Dockerfile --ignorefile services/mcp-relay/Dockerfile.dockerignore --ha=false --env MCP_RELAY_ACME_DIRECTORY=https://acme-staging-v02.api.letsencrypt.org/directory`. Expected: the deploy finishes with one machine, and `fly logs --app overdeck-mcp-relay` shows `"event":"listening","port":8443` and, within a few minutes, `"event":"cert_issued"`. Every later deploy also passes `--ha=false`.
7. **Scale to one.** `fly scale count 1 --app overdeck-mcp-relay`. Expected: `fly status` lists exactly one machine. Never scale above 1: tunnels live in one process's memory and the volume pins the machine.
8. **Staging cleanup, after CP-3 passes.** `fly ssh console --app overdeck-mcp-relay -C "rm -rf /data/control"`, then redeploy with step 6's command without the `--env MCP_RELAY_ACME_DIRECTORY=…` override. Expected: `fly logs` shows a new `cert_issued` from Let's Encrypt production, and `curl -sv https://mcp-relay.overdeck.ai/healthz` verifies the certificate without `-k`.
9. **Let's Encrypt override.** Before launch, file the rate-limit override for `overdeck.ai` with the form linked from https://letsencrypt.org/docs/rate-limits/ (machines obtain their own certificates for `*.mcp.overdeck.ai` names). Expected: Let's Encrypt confirms the override for the registered domain.

**Shared address DNS (before the gateway-enabled relay deploy, #6243).** In the `overdeck.ai` zone, DNS only, add `A mcp` to the dedicated IPv4 and `AAAA mcp` to the IPv6 (PAN-6240 D-19). `*.mcp.overdeck.ai` does not cover `mcp.overdeck.ai` itself. The records must exist and resolve before the relay that runs the gateway (`MCP_GATEWAY_HOSTNAME` set) starts, because it orders the `mcp.overdeck.ai` certificate at start and a failed order backs off, as for the control host (step 4). Expected, before that deploy: `dig +short mcp.overdeck.ai` prints the IPv4. Until the gateway runs, the relay closes connections for `mcp.overdeck.ai` without sending a byte, like any other unknown name.

**Gateway deploy (after the shared address DNS resolves, #6243).**

1. **Secrets.** Stage `MCP_GATEWAY_KEY` (32 fresh random bytes, `openssl rand -base64 32`) and `MCP_GATEWAY_SECRET` (the same value as the account Worker's `MCP_GATEWAY_SECRET`) through standard input as in step 5: `read -rs KEY && printf 'MCP_GATEWAY_KEY=%s\n' "$KEY" | fly secrets import --app overdeck-mcp-relay --stage; unset KEY`, and the same for `MCP_GATEWAY_SECRET`. Expected: `fly secrets list --app overdeck-mcp-relay` lists both.
2. **Hostname.** Set `MCP_GATEWAY_HOSTNAME=mcp.overdeck.ai`, and optionally `MCP_GATEWAY_OPENAI_CHALLENGE` and `MCP_GATEWAY_REVIEW_LOGIN` (a secret, staged like step 1), in `[env]` of `services/mcp-relay/fly.toml` or with `--env` on the deploy. The key and the secret are never in `[env]`.
3. **Deploy** with step 6's command (without the staging override). Expected: `fly logs` shows `"event":"cert_issued","hostname":"mcp.overdeck.ai"`, and `curl -s https://mcp.overdeck.ai/.well-known/oauth-authorization-server` prints `"issuer":"https://mcp.overdeck.ai"`.

## CP-3: Fly raw TCP on 443 (operator checkpoint)

PAN-5058 CP-3: confirm that a dedicated IPv4 with a handler-less `proxy_proto` v2 service on 443 delivers raw TLS and the PROXY header to the relay. Prerequisites: Deploy steps 1-7 done, ACME on staging. Replace `<ipv4>` with the dedicated IPv4.

- **(a) Certificate.** `fly logs --app overdeck-mcp-relay` shows `"event":"cert_issued"`. Pass: the line is present.
- **(b) Health.** `curl -sk --resolve mcp-relay.overdeck.ai:443:<ipv4> https://mcp-relay.overdeck.ai/healthz`. Pass: `{"ok":true,"tunnels":0}`.
- **(c) No tunnel.** `openssl s_client -connect <ipv4>:443 -servername abcdefghijk2.mcp.overdeck.ai </dev/null`. Pass: the connection closes with no certificate presented, and `fly logs` shows `"event":"conn_refused"` with `"hostname":"abcdefghijk2.mcp.overdeck.ai"` and `"outcome":"no_tunnel"`, which proves both the PROXY header and the SNI reached the relay.
- **(d) No PROXY errors.** Pass: `fly logs` has no `"outcome":"bad_proxy"` line for the connections in (b) and (c).

Result, 2026-12-05 22:37 UTC, IPv4 `149.248.220.45`, ACME staging ([#5602 comment](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7446969271)):

| Check | Result |
| --- | --- |
| (a) Certificate | Passed: `cert_issued` for `mcp-relay.overdeck.ai` at 22:37:29Z, issuer `(STAGING) Baloney Bulgur YE2`. |
| (b) Health | Passed: `{"ok":true,"tunnels":0}` over IPv4 and IPv6. |
| (c) No tunnel | Passed: no peer certificate; `conn_refused` for `abcdefghijk2.mcp.overdeck.ai` with `no_tunnel` at 22:37:51Z. |
| (d) No PROXY errors | Passed: no `bad_proxy` line. |

Step 8 followed at 22:38:54Z: a production `cert_issued`, `curl -s https://mcp-relay.overdeck.ai/healthz` verifies without `-k`, issuer Let's Encrypt `YE2`, valid to 2027-03-05. Deviation from step 4: no CAA records were added, because `overdeck.ai` has none today and a CAA set naming only `letsencrypt.org` and `pki.goog` could block the certificates of the zone's other hosts (apex and `www` on Vercel, `docs` on Mintlify). Step 9 (the Let's Encrypt override) is still the operator's.

**Fallback (VPS).** If CP-3 fails on Fly, use any small VPS with a public IPv4 and Docker. Build the same image (Local development), then run it under Docker's restart policy (or a systemd unit that runs the same command):

```bash
# The key goes into a 0600 env file, not into the command line or shell history.
read -rs KEY && (umask 077 && printf 'MCP_RELAY_TICKET_KEY=%s\nMCP_RELAY_PROXY_PROTOCOL=off\n' "$KEY" > /srv/mcp-relay.env); unset KEY
docker run -d --restart unless-stopped --name mcp-relay -p 443:8443 -v /srv/mcp-relay:/data \
  --env-file /srv/mcp-relay.env overdeck-mcp-relay
```

Point the step 4 `A` records at the VPS. For the `AAAA` records, either point them at the VPS's IPv6 address (and publish port 443 on IPv6) or delete them; an `AAAA` record left on Fly sends IPv6 clients to the old relay. Check with `dig +short A mcp-relay.overdeck.ai` and `dig +short AAAA mcp-relay.overdeck.ai` (and the same for `abcdefghijk2.mcp.overdeck.ai`), then repeat checks (a) to (c), reading `docker logs mcp-relay` instead of `fly logs`. The relay code does not change.

## CP-T and CP-L: gateway live checks (operator, after the gateway deploy)

- **CP-T: the image trusts the machines' certificates.** Inside the built image, run `node -e` with `tls.connect` to a machine's `<host label>.mcp.overdeck.ai`, once for a machine with a Let's Encrypt certificate and once for one with a Google Trust Services certificate, using Node's default CA store. Expected: both handshakes verify. Fallback: add the ISRG and GTS roots to the image and set `NODE_EXTRA_CA_CERTS`.
- **CP-L: real assistants end to end.** Connect ChatGPT (developer mode, custom MCP server `https://mcp.overdeck.ai/mcp`) and Claude (custom connector) through sign-in, the picker, the approval and a tool call. Fallback: record the client's exact error under #6243 and fix the gateway before S-C's submission.

## CP-4: operator live checks (after S-B, S-C, S-D and S-E ship)

Operator only. Agents never run these steps (PAN-5058 NFR-9, D-17). Prerequisites: Deploy steps 1-9 done, CP-3 passed, an overdeck.ai account with the relay add-on signed in on the machine.

0. **Staging certificate (operator, CP-D).** Start the dashboard with `OVERDECK_ACME_DIRECTORY=https://acme-staging-v02.api.letsencrypt.org/directory` and turn the relay on. Within a minute of `state=online` the dashboard log shows `[mcp-relay] cert=issued`, and `~/.overdeck/mcp-relay/issued.json` has an entry with `"ca": "acme-staging-v02.api.letsencrypt.org"`. `openssl s_client -connect <label>.mcp.overdeck.ai:443 -servername <label>.mcp.overdeck.ai </dev/null` shows a staging issuer. Then restart the dashboard without the override: the staging certificate has no production record, so the machine orders a production certificate.

   **0b. Google Trust Services certificate (operator, CP-F, PAN-5495).** Needs the account service deployed with `GTS_SERVICE_ACCOUNT_JSON` (`/healthz` shows `"gtsEab":true`). Start the dashboard without `OVERDECK_ACME_DIRECTORY`, stop it, delete `~/.overdeck/mcp-relay/cert.pem`, and write `~/.overdeck/mcp-relay/acme-state.json` as `{ "v":1, "hostname":"<host>", "failures":3, "retryAt":<now in ms>, "primaryFailures":3, "primaryRateLimited":false }`. Start the dashboard. Pass: the log shows `cert=ordering ca=fallback`, then `cert=issued expiresAt=<iso> ca=dv.acme-v02.api.pki.goog`, and `openssl s_client -connect <host>:443 -servername <host> </dev/null` shows a Google Trust Services issuer. The GTS account is registered without a contact email; if GTS refuses that (the log shows `cert=failed code=order_failed ca=fallback` with GTS's message), record the message here and file a follow-up issue for an operator-configured contact.

1. Settings → Anywhere → "Public MCP through overdeck.ai": turn the switch on. Pass: the panel shows `Connecting to the overdeck.ai relay…`, then `Connected. Getting a certificate for <label>.mcp.overdeck.ai…`, then `Online.` with the URL and `Certificate expires <date>.`; `fly logs` shows `tunnel_open` for the hostname.
2. `openssl s_client -connect <label>.mcp.overdeck.ai:443 -servername <label>.mcp.overdeck.ai </dev/null`. Pass: the issuer is Let's Encrypt (production), and the certificate's serial is in `~/.overdeck/mcp-relay/issued.json`.
3. From a computer without Tailscale: `curl -s https://<label>.mcp.overdeck.ai/.well-known/oauth-authorization-server`. Pass: JSON whose `issuer` is `https://<label>.mcp.overdeck.ai`. Then `curl -s -o /dev/null -w '%{http_code}' https://<label>.mcp.overdeck.ai/api/health`. Pass: `404`.
4. Grok Bot (the operator signed in): add a custom MCP server with the URL from the panel, approve the sign-in card, ask it to list conversations. Pass: the call succeeds, the client's row under Settings → Anywhere → Public MCP → Requests by client counts the call, and the first sign-in shows `MCP sign-in granted to …` and, on first use, `Public MCP: … connected for the first time` in Activity (PAN-6731). Record the result under #5602. A Claude connect may also show one `MCP POST /mcp 400 expected version probe: server/discover 2026-07-28`; that is the expected 2026-07-28 probe, not a failure (see docs/DASHBOARD-AUTH.md "Why `/mcp` answers 400").
5. `fly logs` shows a `stream_end` line for the hostname with `outcome: "closed"`, and no line holds a token.
6. Turn the switch off. Pass: the panel shows `Off. The relay sends nothing to this machine.`, `fly logs` shows the tunnel closed, the same `openssl` command gets no certificate, and turning it on again shows the same URL.
7. On an account without the add-on, turn the switch on. Pass: the panel shows the add-on message and the switch stays off.

Results, recorded from the #5602 result comments:

| Step | Date | Result |
| --- | --- | --- |
| 0 | 2026-12-07 | Not run: it needs a dashboard restart with a staging ACME override, and only the operator may restart the dashboard. Set at the 2026-12-07 22:00 UTC cutoff ([comment](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7497964752)). |
| 0b | 2026-12-07 | Not run: not reported in any #5602 result comment up to the 2026-12-07 22:00 UTC cutoff. This step is PAN-5495's CP-F check. |
| 1 | 2026-12-06 | Passed, about 15:14 UTC: the panel showed `Online.`, the URL and `Certificate expires 3/6/2027`; `fly logs` showed `tunnel_open` for the hostname ([comment](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7464267805)). |
| 2 | 2026-12-06 | Passed, 20:22 UTC: the issuer is Let's Encrypt `YE2` (production), and `issued.json` holds the same serial with `"ca": "acme-v02.api.letsencrypt.org"` ([comment](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7464267805)). |
| 3 | 2026-12-06 | Passed, 20:22 UTC: the metadata `issuer` is `https://<label>.mcp.overdeck.ai` and `/api/health` returns `404`, from a machine without Tailscale ([comment](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7464267805)). |
| 4 | 2026-12-06 | Passed, 20:42 to 20:43 UTC: Grok Bot listed conversations, with `Public MCP POST /mcp 200` and ingress `relay`. This is the CP-1 run ([comment](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7464622805)). |
| 5 | 2026-12-06 | Passed, 20:22 UTC: `stream_end` lines for the hostname with `"outcome":"closed"`, and no line holds a token ([comment](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7464267805)). |
| 6 | 2026-12-06 | Passed, 20:47 to 20:49 UTC: off showed `Off. The relay sends nothing to this machine.`, `fly logs` showed `tunnel_close` and `openssl` got no certificate; on again showed the same URL and certificate ([comment](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7464676670)). |
| 7 | 2026-12-07 | Not run: it needs a second account without the add-on, and creating accounts needs operator approval. Set at the 2026-12-07 22:00 UTC cutoff ([comment](https://github.com/eltmon/overdeck/issues/5602#issuecomment-7497964752)). |

CP-4 cannot gate `pan done`.

## Troubleshooting

- **`bad_proxy` on every connection.** A client that does not send a PROXY header reached a relay in `v2` mode, or `MCP_RELAY_PROXY_PROTOCOL=v2` is set on a VPS with no proxy in front. On a VPS set `off`. On Fly, check that `services/mcp-relay/fly.toml` still has `handlers = ["proxy_proto"]` with `version = "v2"`.
- **`cert_failed`.** Check DNS (step 4), the CAA records, and Let's Encrypt rate limits; the `outcome` field holds the first 200 characters of the ACME error. Orders back off 1 h, 2 h, 4 h and so on up to 24 h. After fixing DNS, `fly machine restart <machine id> --app overdeck-mcp-relay` retries the order at once instead of waiting for the back-off.
- **Machine certificate `waiting`.** The dashboard log shows `[mcp-relay] cert=failed code=<code> retryAt=<iso> message=…`. Usual causes: no DNS record for `*.mcp.overdeck.ai` (the local challenge check fails before Let's Encrypt is asked), the relay is down, the tunnel went offline during the order, or `rate_limited` from Let's Encrypt. After fixing the cause, delete `~/.overdeck/mcp-relay/acme-state.json` and turn the relay off and on (or restart the dashboard) to retry at once.
- **Machine certificate error `fallback_unavailable`.** The machine tried Google Trust Services and could not get an EAB key. Check that the machine is signed in (`pan account status`), that the account has the relay add-on, and that `https://account.overdeck.ai/healthz` shows `"gtsEab":true`; when it shows `false`, set `GTS_SERVICE_ACCOUNT_JSON` (`docs/ACCOUNT-SERVICE.md` "Deploy"). The next order goes to Let's Encrypt again.
- **Tunnels refused `bad_ticket`.** The relay's `MCP_RELAY_TICKET_KEY` differs from the account Worker's. Set the same value on both (`docs/ACCOUNT-SERVICE.md` "Deploy", step 5 here).
- **Tunnels refused `expired`.** The machine's clock or the account Worker's ticket clock is off, or the machine did not refresh in time.
- **Bots get a closed connection.** `fly logs` shows `conn_refused` with `no_tunnel` (the machine's tunnel is down) or `busy` (32 streams already open for that hostname).
