# Fly Sprites as linked machines

PAN-5838. A **Sprite** is Fly's persistent agent VM (`https://api.sprites.dev/v1`). Overdeck can start one
as a **linked machine**: it installs this machine's exact `pan`, runs `pan serve` on the Sprite, and links
home to it one way over the Sprite's public HTTPS URL, the same way it links a
[Fly machine](fly-provider.md#fly-machines-linked). User docs:
[Fly Sprites](../configuration/linked-machines.mdx#fly-sprites).

## Overview

| | Fly Machine (`add-fly`) | Sprite (`add-sprite`) |
| --- | --- | --- |
| API | Machines API, `https://api.machines.dev/v1` | Sprites API, `https://api.sprites.dev/v1` |
| Billing | Fixed size, billed while started (about $13.39/month for the default size) | CPU and memory actually used, only while `running`; nothing while `warm` or `cold` |
| Image | Overdeck's `pan-workspace` image | Fly's stock Ubuntu image (Node, Claude Code, Codex, `gh`, `tmux` preinstalled) |
| Size | `[remote.fly] vm_size`, `vm_memory` | Fixed: 8 vCPU, 100 GB disk, memory managed by the platform |
| Region | `[remote.fly] region` | No choice |
| Idle behavior | Runs until stopped; Overdeck's heartbeat and watchdog stop it | Pauses by itself when nothing runs (no heartbeat, no watchdog) |
| Route | `wss://<app>.fly.dev/ws/link?fly-instance=<id>` | `wss://<Sprite URL host>/ws/link` |
| Harnesses | Claude Code and Codex | Claude Code only |
| Store | `~/.overdeck/fly-machines.json` | `~/.overdeck/sprite-machines.json` |

## Prerequisites

- `[remote] enabled = true` in `~/.overdeck/config.toml`.
- A Sprites API token. A Fly.io token does not work against the Sprites API. Overdeck takes the
  first of these that exists:
  1. the environment variable named by `[remote.sprites] api_token_env`, default `SPRITE_TOKEN` (the name
     `fly sprites` reads). A rejection of this token is final: Overdeck never mints in its place.
  2. the stored token file `~/.overdeck/sprite-token.json` (mode 600), when it was saved for the same
     organization. `pan machines sprite-token --stdin` writes it.
  3. a token minted from your Fly login (`FLY_API_TOKEN`, else `fly auth login`'s stored login) with
     `POST /v1/organizations/<org>/tokens`, as flyctl does. Overdeck saves it to the token file.
     A stored or minted token that the Sprites API rejects is replaced by one more mint (one mint
     in flight at a time, and none for 60 s after a failed mint).

  The Sprites token never goes onto the Sprite. No token value appears in a log line, an activity
  entry, an error message or a command line.

## Configuration

```toml
[remote.sprites]
org = "personal"                       # Sprites organization slug (default "personal")
api_token_env = "SPRITE_TOKEN"         # env var holding a Sprites token (default SPRITE_TOKEN)
machine_idle_minutes = 30              # idle window before the sweep deletes a Sprite (default 30, 0 = off)
api_url = "https://api.sprites.dev"    # Sprites API base URL (default)
```

`normalizeRemoteConfig` (`src/lib/config.ts`) refuses a negative or non-number `machine_idle_minutes`,
an `api_url` that is not `https://`, and an empty `org` or `api_token_env`.

## Adding a Sprite

```bash
pan machines add-sprite [--project <key>] [--message <text>] [--model <id>] [--effort <level>] [--json]
```

The CLI posts `POST /api/machines/sprites`; the dashboard runs `addSpriteMachine`
(`src/dashboard/server/services/sprite-machine-service.ts`). It refuses before anything is created when
remote is off, no token source exists, `harness` is anything but `claude-code`, `--message` has no
`--project`, or `remote.max_concurrent_agents` is full (Sprites count toward it). Then
`provisionSprite` (`src/lib/anywhere/sprites/provision.ts`):

1. creates `overdeck-sprite-<8 hex>` with `url_settings.auth = "public"`; the record is written at once;
2. checks Node 22 or newer (`node-too-old`);
3. installs `tmux` and `gh` with `sudo -n apt-get` when missing (`packages-failed`);
4. creates `/workspace`, owned by the Sprite user;
5. installs this machine's `@overdeck/core` version with `npm install -g --prefix "$HOME/.local"`
   (`version-mismatch`);
6. writes the identity and install-kind files in the Sprite's Overdeck home;
7. copies Claude Code and GitHub credentials and configures Claude Code through the shared VM setup
   (`src/lib/remote/vm-setup.ts`; `credentials-failed` without Claude credentials);
8. registers `pan serve` as the Sprite **Service** `pan-serve` with `http_port: 3011`, then waits up to
   120 s for `/api/health` (`server-not-ready`);
9. reads a pairing code from `pan pair --json` (`pairing-failed`).

Home then links one way to `wss://<Sprite URL host>/ws/link`. With `--project` it clones the project
into `/workspace/<key>` through the Sprites exec API; with `--message` it starts a Claude Code
conversation there through the link. Any failure deletes the Sprite, removes the link and forgets the
record.

`pan serve` runs as a Service, not a detached process, so the runtime keeps it across a pause and starts
it again after a cold wake or on an incoming URL request.

The Sprite URL is public. Through it, only the `/ws/link` upgrade is answered, and the link authenticates
both ends with its own Noise IK handshake. With `OVERDECK_PUBLIC_LINK_ONLY=1` the remote request gate
(`src/dashboard/server/remote-request-gate.ts`) answers 404 to every request that arrives without a channel
unless it comes from a local peer with no forwarding header. A live check on 2026-12-03 (spike note, run 6)
showed that the Sprite edge never meets that condition: it connects from `10.0.0.2` on the Sprite's
`spr0` network, not from loopback; it always adds `X-Forwarded-For` and `X-Forwarded-Host`; and the Sprite
has no `/.dockerenv`. Unauthenticated `GET /`, `GET /api/environment` and `POST /api/dashboard/session`
through the URL all answered 404 with no cookie, while `/ws/link` upgraded and loopback requests inside
the Sprite (the health check, `pan pair`) answered 200. The same variable also keeps the Sprite from
advertising its private addresses, so home reaches it only over the public URL.

## Lifetime and cost

No heartbeat and no watchdog run on a Sprite: a Sprite stops billing compute by itself when nothing runs
on it. While it is linked, home's channel keeps it running, so an idle linked Sprite would bill memory.
The deacon's sweep (`sweepSpriteMachines`, `src/lib/remote/sprite-machine-loops.ts`, every 60 s)
therefore deletes a Sprite, removes its link and forgets its record when:

1. provisioning never linked it within 30 minutes;
2. the Sprites API answers 404 for it (it is already gone);
3. no linked conversation on it has been active for `remote.sprites.machine_idle_minutes` (default 30;
   0 turns the idle check off).

Any other API error keeps the record; a rejected token is reported per Sprite. A Sprite that hosts a
running linked work agent is never removed for idleness. `pan machines unlink sprite-<hex>` deletes the
Sprite; `--keep-server` keeps it running and only forgets it.

Parking an idle linked Sprite instead of deleting it is #5911. Overdeck takes no checkpoints; the
Sprites platform's own automatic checkpoints cover recovery on the Sprite side.

The Claude credential refresh (`refreshClaudeCredentialsForActiveRemoteAgents`, every 60 s) copies
home's rotated Claude credentials to every Sprite as it does to Fly machines.

## Limits

- Claude Code conversations only. Codex needs a sign-in sync loop that only Fly machines have;
  `add-sprite` refuses another harness with `harness-unsupported`.
- No region choice; the size is fixed (8 vCPU, 100 GB disk).
- Projects are cloned into `/workspace/<key>`; GitHub projects only.
- No Docker.
- `pan start --remote` does not start work agents on Sprites yet (#5910).

## Verified facts

From the live spike on 2026-12-03 (`.pan/notes/pan-5838-sprites-spike.md`):

- A WebSocket through the Sprite URL works when the server is the `ws` library, which `pan serve` uses
  for `/ws/link`. A hand-written WebSocket server got 502 at the Sprite's edge, so the `sprite://` proxy
  route (WI-11) was not built.
- The stock image runs as user `sprite` with home `/home/sprite`, Node v24.22.1, `tmux`, `gh`, `git`,
  `curl`, `python3`, `claude` and `codex`. `sudo -n` works without a password.
- `sudo` has no `npm` on its PATH, and the default npm prefix's `bin` directory is not on PATH, so pan
  installs into `$HOME/.local`, which is first on PATH for exec and Services alike.
- A Service runs as `sprite` with the same HOME and PATH as exec.
- A detached child (`setsid nohup … </dev/null >/dev/null 2>&1 &`) outlives its exec.
- An idle Sprite went `cold` 153 s after its last exec; a request to its URL woke it and the Service
  answered in 226 ms.
- An open WebSocket through the Sprite URL kept it `running` for 90 s idle and with 15 s traffic.
- An exec command travels in the WebSocket URL: a 35 KB query passed and a 70 KB one got HTTP 414, so
  `SpritesApiClient.exec` refuses a query over 32 KB with a clear message.
- Through the public URL, `pan serve` with `OVERDECK_PUBLIC_LINK_ONLY=1` answers 404 to every request
  but the `/ws/link` upgrade: the edge connects from `10.0.0.2`, not loopback, and adds `X-Forwarded-For`.
- Token mint from both a fresh `flyctl auth token` and the stored Fly login answered 201; while the
  Fly organization had an unpaid bill it answered 403 `billing_past_due`.

## Follow-ups

- #5910 work agents on Sprites (`pan start --remote --machine sprites`, `remote.provider`).
- #5911 let linked Sprites sleep (park instead of delete).
- #5912 dashboard dialogs, the paid-resources row and the `pan doctor` row.
- #5896 Sprite cost events (`SpritesApiClient` `onLifecycle` is the seam).
