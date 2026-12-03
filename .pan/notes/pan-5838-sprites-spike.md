# PAN-5838 WI-1 spike: live Sprites evidence

Ran 2026-12-03 from home (Node 22.22.0, `ws` from the workspace) against `https://api.sprites.dev/v1`,
org path `personal`. Seven runs: run 0 blocked on billing, runs 1–6 on six short-lived Sprites, plus one
probe exec during run 1. Runs 4 and 5 ran during WI-6 and before `pan done`, and run 6 answered the
review, to settle questions the first runs left open. No token value appears in this note; token lengths and HTTP statuses only.

## Decisions applied

| PRD WI-1 rule | Result | Consequence |
| --- | --- | --- |
| Step 4 passed ⇒ D-4 route stands; WI-11 `cancelled` | **Applied.** A WebSocket through `wss://<Sprite URL host>/ws/link` echoes when the server is the `ws` library (run 2, run 3). | Route stays `wss://<url host>/ws/link`. `proxy-route-fallback` is cancelled with this note's path. |
| `sudo -n true` failed ⇒ `--prefix "$HOME/.local"` | Did not apply: `sudo -n true` printed `0`. | See the **deviation** below: `sudo -n npm` does not work, so WI-6 must install pan as the `sprite` user. |
| `node --version` below v22 ⇒ `node-too-old` | Did not apply: `v24.22.1` (major 24). | WI-6's check passes on the stock image. |
| Detached child did not survive ⇒ foreground exec | Did not apply: the child survived in both forms (step 7). | `detached()` plus polling works on a Sprite. |
| Sprite never read `warm` within 3 min ⇒ record and `pan tell conv-flywheel` before WI-6 | **Fired literally.** The status never read `warm`; it read `cold` 153 s after the last exec (step 8). | A notice, not a stop: the Sprite did pause (it went `cold`, which bills no compute). Told conv-flywheel. |
| Mint from stored token failed but fresh passed | Did not apply: both returned 201. | WI-3's mint path is confirmed. |
| The mint failed ⇒ skip live-mint test | Did not apply after billing was settled (run 0 failure was billing, not auth). | — |

**Deviation for WI-6 (sudo + npm).** The PRD rule says "else it uses `sudo -n npm install -g`". On the
stock image `sudo -n npm --version` prints `sudo: npm: command not found`: root's PATH
(`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin`) does not include `/.sprite/bin`.
As the `sprite` user, `npm install -g is-number@7.0.0` exited 0 and `npm ls -g` listed it; `test -w` on
`$(npm config get prefix)/lib/node_modules` reported writable. So WI-6 runs `npm install -g` **without
sudo**, into `--prefix "$HOME/.local"` (run 4: the default prefix's `bin` is not on PATH); `sudo -n` stays valid for `apt-get` and for `mkdir`/`chown /workspace` (D-10). `tmux` and `gh` are
already present, so the apt step installs nothing on today's image.

## Run 0: mint blocked by billing (10:26 UTC)

| Step | Result |
| --- | --- |
| `flyctl auth token` | exit 0, 665 chars, no `FlyV1 ` prefix; stderr: "The 'fly auth token' command is deprecated. Use 'fly tokens create' instead." |
| Mint from fresh `flyctl auth token` | **403** `billing_past_due`: "Your organization has unpaid charges. Please update your payment method" |
| Mint from `~/.fly/config.yml` `access_token` | **403** `billing_past_due` (same string as the fresh token) |

Nothing was minted or created. The operator settled the bill (decision `od-64d6418f`) and runs 1–3 followed.
A billing 403 means the `FlyV1 <token>` header shape is accepted; WI-3 should surface `billing_past_due`
as its own message, not as a rejected token.

## Run 1: Sprite `overdeck-spike-e023d7f5` (13:02–13:08 UTC)

### Step 1 and step 9: mint twice

| Source | Status | Result |
| --- | --- | --- |
| Fresh `flyctl auth token` output, header `FlyV1 <token>` | **201** | body keys `["token"]`, token length 114 |
| `~/.fly/config.yml` `access_token` as stored | **201** | body keys `["token"]`, token length 114 |

The stored and fresh Fly tokens were the same string on this machine, so the two mints do not tell the
two sources apart; both shapes work.

### Step 2: create

`POST /v1/sprites {"name":"overdeck-spike-e023d7f5","url_settings":{"auth":"public"}}` → **201**:

```json
{"id":"sprite-5ee4925a-e92b-42b1-9cf4-c0d010e68846","name":"overdeck-spike-e023d7f5","status":"cold",
 "version":"0.0.5","url":"https://overdeck-spike-e023d7f5-bo7au.sprites.app",
 "url_settings":{"auth":"public"},"organization":"eltmon-eltmon","environment_version":null,
 "last_running_at":null,"last_warming_at":null}
```

`GET` right after: 200, status `cold`. Note for WI-5/D-12: the response's `organization` is
`eltmon-eltmon`, while the token path used `personal`. The record's `org` should store the response's
`organization` value.

### Step 3: environment over WebSocket exec

Exec framing matched §3: binary frames `[1|2|3][payload]`, exit code in `payload[0]`. Text frames were JSON
debug lines (`{"msg":"session_created cmd=/bin/sh",…,"type":"debug"}`), ignored. Each exec took 190–730 ms.

| Command | Exit | Output |
| --- | --- | --- |
| `id -un` | 0 | `sprite` |
| `printf %s "$HOME"` | 0 | `/home/sprite` |
| `node --version` | 0 | `v24.22.1` |
| `npm config get prefix` | 0 | `/.sprite/languages/node/nvm/versions/node/v24.22.1` |
| `sudo -n true; echo $?` | 0 | `0` |
| `command -v tmux gh python3 curl git claude` | 0 | `/usr/bin/tmux` only: `/bin/sh` (dash) `command -v` with several names stops after the first; re-probed one by one below |
| `uname -a; os-release; nproc; free -m` | 0 | `Linux … 6.12.119-fly … x86_64`, `Ubuntu 26.04.1 LTS`, `8` CPUs, `15995` MB total memory |

Per-tool probe (separate exec, run 1, same Sprite): `tmux=/usr/bin/tmux`, `gh=/.sprite/bin/gh`,
`python3=/.sprite/bin/python3`, `curl=/usr/bin/curl`, `git=/usr/bin/git`,
`claude=/home/sprite/.local/bin/claude`, `codex=/home/sprite/.local/bin/codex`, `npm=/.sprite/bin/npm`;
`2.1.319 (Claude Code)`, `gh version 2.79.0`, `Python 3.13.17`. `command -v node` → `/.sprite/bin/node`.
The `sprite` user's PATH is `/home/sprite/.local/bin:/.sprite/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` (run 2).

### Step 4: Service + WebSocket through the Sprite URL (hand-written echo server)

- Script written with exec (`2377` bytes). `PUT /v1/sprites/<name>/services/ws-echo`
  `{"cmd":"/.sprite/bin/node","args":["/home/sprite/ws-echo.mjs"],"http_port":3011}` → **200**, NDJSON
  `{"type":"started"}` then `{"type":"stdout","data":"ws-echo listening on 3011\n"}`.
- `GET /services` → 200, `ws-echo` `status: running`, `http_port: 3011`.
- `GET https://<url host>/hello` → **200** `ws-echo ok GET /hello` (plain HTTP routes to the Service).
- `wss://<url host>/` with `ws` client → **502 Bad Gateway** ×3, each about 5.2 s.
- `curl -i localhost:3011/` on the Sprite → `HTTP/1.1 200 OK`.

Run 2 shows the 502 came from this hand-written server, not from the Sprite URL (see run 2).

### Step 5: hold

Skipped in run 1 because step 4 failed there; done on the URL in run 3 and on the proxy in run 2.

### Step 6: TCP proxy

`wss://api.sprites.dev/v1/sprites/<name>/proxy`, init `{"host":"localhost","port":3011}` → text answer
`{"status":"connected","target":"10.0.0.1:3011"}`; then raw `GET / HTTP/1.1 … Upgrade: websocket` →
`HTTP/1.1 101 Switching Protocols`; masked frame `ping` → echoed `ping`. **Passed.** Raw TCP bytes pass
both ways, so a `tcp://` preamble would reach `pan serve`'s first-byte dispatcher
(`src/dashboard/server/channel-listener.ts`, `0x00` ⇒ secure channel) unchanged if WI-11 were ever needed.

### Step 7: detached child

| Variant | Exec | Child |
| --- | --- | --- |
| A, the PRD's literal `setsid nohup sh -c 'sleep 45; echo done > /tmp/detached.ok' &` (stdout not redirected), not polled | **did not return**: hit the 20 s deadline (the child holds the exec's stdout open) | status `running` at 25 s and 48 s; `/tmp/detached.ok` = `done` at 50 s: **survived** |
| B, `… </dev/null >/dev/null 2>&1 &` (the shape of `detached()` in `src/lib/anywhere/fly/provision-shared.ts`), polled by exec every 10 s | returned exit 0 in **183 ms** | file absent at 10/20/31/41 s, present at **51 s**: **survived** |

`detached()` already redirects all three streams, so WI-6 can use it unchanged. (The `pgrep` columns
in the raw log matched the probe's own shell; the file is the evidence.)

### Step 8: idle with the Service defined

After the last exec, `GET` status every 10 s: `running` at 10…143 s, **`cold` at 153 s**. It never read
`warm` between polls. The polls are API reads, not requests to the Sprite. Then
`GET https://<url host>/wake` → **200** `ws-echo ok GET /wake` in **226 ms**; status afterwards `running`:
a URL request wakes a cold Sprite and the Service answers.

### Step 10: delete and revoke

`DELETE /v1/sprites/overdeck-spike-e023d7f5` → **204**; `GET` → **404**.

## Run 2: Sprite `overdeck-spike-457af46e` (13:11–13:13 UTC)

Settles the step-4 502, runs the hold on the proxy, and checks the npm install path.

- Mint → **201** (114 chars). Create → **201**.
- npm: `sudo -n sh -c 'command -v npm node'` → `npm-or-node-missing-under-sudo`; `sudo -n npm --version` →
  `sudo: npm: command not found`; prefix dirs `root root drwxr-xr-x`, `test -w` → `prefix-writable`;
  `npm install -g is-number@7.0.0` as `sprite` → exit 0, `npm ls -g` lists `is-number@7.0.0`.
- Logging echo server as Service `ws-echo` (200); `GET /hello` → 200.
- URL WebSocket with the hand-written server: default client → 502 (5233 ms); `perMessageDeflate: false`
  → 502 (5337 ms); path `/ws/link` → 502 (5239 ms). The backend log shows **every upgrade arrived**:
  `{"ev":"upgrade","httpVersion":"1.1","url":"/ws/link","connection":"Upgrade","upgrade":"websocket","hasKey":true,"version":"13","ext":null}`.
  The edge forwards the upgrade, then answers 502 after about 5 s. The same server's 101 passes through
  the proxy (run 1 step 6), so the failure is in how the edge handles this server's answer; the cause was
  not traced further because the `ws` library passes.
- `npm install ws@8` on the Sprite; `DELETE /services/ws-echo` → 204; Service `ws-lib` (the `ws`
  library's `WebSocketServer`, the same library `pan serve`'s `/ws/link` listener uses) on `http_port: 3011`
  → 200. `wss://<url host>/ws/link` → echo `ping` **passed**; backend log shows the upgrade.
- Proxy hold: open + upgrade → `101`; echo at 0 s passed; status `running` at 30 s and 60 s, **`cold` at 90 s**
  with the proxy socket still open and idle; echo at 90 s still **passed** (`ping-90`). An idle proxy socket
  does not keep the Sprite running, and it survives the pause.
- `DELETE` → **204**; `GET` → **404**.

## Run 3: Sprite `overdeck-spike-036023c2` (13:14–13:17 UTC): step 5 on the real route

- Mint → **201**. Create → **201**. `ws-lib` Service on 3011 → 200. `wss://<url host>/ws/link` echo passed.
- Idle hold: status `running` at 30, 60 and 90 s; socket never closed; echo at 90 s passed in 40 ms.
- Heartbeat traffic (one echo every 15 s for 90 s, like the link supervisor's 15 s heartbeat): every echo
  passed (39–43 ms), status `running` at every read.
- `DELETE` → **204**; `GET` → **404**.

An open WebSocket through the Sprite URL keeps the Sprite `running`, which bears out D-7's statement that
a linked Sprite keeps billing while linked (parking it is #5911).

## Run 4: Sprite `overdeck-spike-2561dd48` (13:39 UTC): where global npm commands land

Run during WI-6, because the run 2 deviation left one question open: do commands from `npm install -g`
land on PATH?

- `npm install -g cowsay@1.6.0` as `sprite` → exit 0, but `command -v cowsay` → **not on PATH**. The link
  lands in `$(npm config get prefix)/bin` (`/.sprite/languages/node/nvm/versions/node/v24.22.1/bin`), which
  is not in PATH. `/.sprite/bin` holds fixed language shims only.
- `sudo -n apt-get --version` → `apt 3.2.1`; `sudo -n -l` → `(ALL) NOPASSWD: ALL` with
  `secure_path=/usr/local/sbin:…:/snap/bin` (why `sudo npm` is not found).
- A Service (`/bin/sh -c 'env | sort …'`) runs as `sprite` in `/home/sprite` with `HOME=/home/sprite` and
  the same PATH as exec: `/home/sprite/.local/bin:/.sprite/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`.
- `DELETE` → **204**; `GET` → **404**; the run's token revoke → **204**.

**Decision for WI-6:** install with `npm install -g --prefix "$HOME/.local" @overdeck/core@<version>` (the
PRD's no-sudo form). `$HOME/.local/bin` is first on PATH for both exec and Services, so `pan` resolves with
no PATH prefix. `sudo -n` stays for `apt-get` and `/workspace`.

## Run 5: Sprite `overdeck-spike-c9e35405` (14:40 UTC): exec command size

The exec command travels in the WebSocket URL's query string (Fly's exec takes it in a POST body), and
the Claude credentials command is about 5 KB once encoded, more than run 1's largest (about 3 KB).

| base64 payload | URL query length | Result |
| --- | --- | --- |
| 8 KB | 8 781 | exit 0, decoded bytes match |
| 16 KB | 17 447 | exit 0, decoded bytes match |
| 32 KB | 34 919 | exit 0, decoded bytes match |
| 64 KB | 69 621 | **HTTP 414** on the upgrade |
| 128 KB | 139 205 | **HTTP 414** on the upgrade |

`DELETE` → **204**; `GET` → **404**; the run's token revoke → **204**. Consequence: `SpritesApiClient.exec`
refuses a query over 32 KB with a clear 413 message; every command provisioning sends today is far below it.

## Run 6: Sprite `overdeck-sprite-7838b347` (15:29 UTC): the public URL against real `pan serve`

Run for review finding 1 (PR #5942): does the public Sprite URL keep `pan serve` link-only? This run used
the branch's own `provisionSprite` (`src/lib/anywhere/sprites/provision.ts`) with the real Sprites client,
so it is also the first end-to-end provisioning on a live Sprite. Only credential sync was stubbed
(`{ claude: true, github: false }`), so no real credential reached the Sprite; the token came from a
fresh mint into a scratch `OVERDECK_HOME`.

Provisioning: create, Node check, `/workspace`, `npm install -g --prefix "$HOME/.local" @overdeck/core@0.93.0`
(the published version equal to this branch's), identity files, `configureClaudeCode`, the `pan-serve`
Service with `OVERDECK_PUBLIC_LINK_ONLY=1`, `/api/health`, and `pan pair --json` all succeeded in 72 s.
The route was `wss://overdeck-sprite-7838b347-bo7au.sprites.app/ws/link` and the pairing code had the
`odp_<64 hex>` shape.

Unauthenticated requests from home through `https://<Sprite URL host>`:

| Request | Status | Body | Set-Cookie |
| --- | --- | --- | --- |
| `GET /` | **404** | `{"error":"not found"}` | none |
| `GET /api/health` | **404** | `{"error":"not found"}` | none |
| `GET /api/environment` | **404** | `{"error":"not found"}` | none |
| `GET /api/machines` | **404** | `{"error":"not found"}` | none |
| `POST /api/dashboard/session` | **404** | `{"error":"not found"}` | none |
| `GET /conversations` | **404** | `{"error":"not found"}` | none |
| `POST /api/conversations` | **404** | `{"error":"not found"}` | none |
| WebSocket upgrade `/ws/link` | **opened** | — | — |

From inside the Sprite over loopback, `curl http://127.0.0.1:3011/api/health` and `/api/environment` → 200
(the in-VM health check and `pan pair` keep working). `test -e /.dockerenv` → **absent**.

What the edge delivers to the process on port 3011 (a recorder Service swapped in for `pan-serve`, for one
plain request and one `/ws/link` upgrade):

- `remoteAddress` **`10.0.0.2`**, `localAddress` `127.0.0.1`, `localPort` 3011. The Sprite's interfaces are
  `lo` (127.0.0.1) and `spr0` (10.0.0.1/24): the edge reaches the server from the `spr0` network, never
  from loopback.
- Headers on both: `x-forwarded-for` (a chain of four addresses, not recorded here), `x-forwarded-host:
  <Sprite URL host>`, `x-forwarded-port: 443`, `x-forwarded-proto`, `x-forwarded-ssl: on`,
  `sprite-client-ip`, `via: 1.1 fly.io`, `host: relay.sprites.dev`.

Why every route answers 404: with `OVERDECK_PUBLIC_LINK_ONLY=1`, rule 0b of `remoteGateRejection`
(`src/dashboard/server/remote-request-gate.ts`) refuses any request without a channel unless it comes
from a local peer **and** carries no forwarding header. Both conditions fail independently here:
`10.0.0.2` is not loopback, `/.dockerenv` is absent so the container-network rule does not apply, and
the edge always adds `X-Forwarded-For` and `X-Forwarded-Host`. The session mint route is never reached.

`DELETE` → 204; `GET` → **404**; the run's token revoke → **204**.

## Token revocation (ac6)

`DELETE https://api.sprites.dev/v1/organizations/personal/tokens` body `{"token":"…"}`, header
`Authorization: FlyV1 <fly token>`:

| Token | Status |
| --- | --- |
| Run 1, minted from fresh `flyctl auth token` | **204** |
| Run 1, minted from stored `access_token` | **204** |
| Run 1 probe token (per-tool exec) | **204** |
| Run 2 token | first attempt **401** `{"error":"unauthorized"}`; retried about 1 min later → **204**; afterwards a `GET /v1/sprites` with that token → 401 |
| Run 3 token | **204** |
| Run 4 token | **204** |
| Run 5 token | **204** |
| Run 6 token | **204** |

Every minted token is revoked; no Sprite remains (each `GET` answered 404). WI-3 should retry a revoke
that answers 401 once, as the run 2 first attempt shows a transient refusal.

## Facts for later items

- Sprite create answers `status: cold`; exec and URL requests wake it in well under a second.
- `pan serve` must answer WebSocket upgrades through the `ws` library (it already does); a hand-written 101
  answer gets 502 at the Sprite edge.
- Service `PUT` answers 200 with an NDJSON event stream (`started`, then the Service's `stdout`). Every run
  stopped reading after `started`, so whether the stream ends by itself was not observed.
- `DELETE /services/<name>` → 204.
- The Sprite went `cold` 153 s after the last exec (run 1) and between 60 and 90 s with only an idle proxy
  socket open (run 2); it never read `warm` in either.
