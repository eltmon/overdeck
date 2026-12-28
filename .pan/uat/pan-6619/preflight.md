# PAN-6619 preflight (WI-1)

Run 2026-12-27, about 23:12 to 23:18 UTC. Branch `feature/pan-6619`, built from plan commit `95d6b542043`
(main `b1806720841`) with `node scripts/gate-admitted.mjs chain:build -- npm run build` (exit 0).

## Connect Worker

- Active version (100%): `fc04aa05-bbf1-48ac-a297-6d0a114c1388`, deployed 2026-12-23 14:27:50 UTC as
  `v0.100.0` (`b6baf9b8bcc`, the commit the deployment message names).
- `services/connect` commits on main (`b1806720841`) that it does not contain: **none**
  (`git log b6baf9b8bcc..origin/main -- services/connect` prints nothing). No deploy is needed.
- `node scripts/anywhere/linear-live-check.mjs health`: `ok healthz`, `ok install-unconfigured`,
  `ok webhook-bad-signature`, then `FAILED webhook-stale: no webhook secret`, exit 1. Expected without the secret.

## Machines

`GET /api/environment` answered on all three, with three different environment ids.

| Dashboard | Port | Environment id |
| --- | --- | --- |
| Machine A (original) | 3411 | `c8d3da11-9f95-4967-b36f-a19579df6cf0` |
| Machine B (second) | 3412 | `1baaa153-e43d-4e46-8482-4bc62ba831c0` |
| Main dashboard | 3011 | `e91ffda1-431a-483d-a6e4-a72079516ea4` |

Both test servers run this workspace's `dist/` through `server.js` and `bin/pan` links in their homes. Do not remove or
rebuild this workspace while they are in use. To start one again (after a reboot, first recreate the `/tmp` link), run
from its project directory, with no agent variables in the environment:

```bash
ln -sfn ~/.overdeck-linear-check /tmp/odk-lc
cd ~/Projects/overdeck-linear-check && env -i HOME="$HOME" PATH="<node bin>:$HOME/.local/bin:/usr/bin:/bin" \
  ~/.overdeck-linear-check/lc setsid nohup node ~/.overdeck-linear-check/server.js >> ~/.overdeck-linear-check/server.log 2>&1 &
```

Machine B is the same with `-b`, `odk-lcb`, `lcb` and `overdeck-linear-check-b`.

### Machine A state

- All old `LLC` and `UNM` agents are `stopped` after the start. None resumed.
- At the start, A's backlog auto-trigger spawned a new `sequencer-llc` agent (23:16 UTC). The check does not need it, so
  `lc pan kill sequencer-llc` stopped it. The test project's `main` gained one `backlog sequence` commit.
  After a restart, look at `lc pan status` again.
- `lc pan integrations list --json`: one Linear install, `active`, `installedAt` 2026-12-14T15:30:34.913Z, target
  environment `c8d3da11-…`. This is an early look; `public-verify` records the baseline with a real reply.
- `lc pan machines directory`: the main dashboard and machine A are `online`. Machine B is not signed in yet.

### Machine B state

- New home `~/.overdeck-linear-check-b` with its own `environment-id.json`. No `account.json` or key file was copied.
- `config.yaml` is machine A's with `tracker_keys.linear` removed (mode 0600); `integrations.linear.delegation: true`,
  `traefik.enabled: false`. `projects.yaml` holds only `lcb` (`~/Projects/overdeck-linear-check-b`, team key `LCB`).
- `lcb pan status`: no agents.
- **Warning for `public-verify`:** without its own key, B already reads a real Linear workspace through the host's
  `LINEAR_API_KEY` (its server log counts that workspace's issues at start). B has no install, so no delegation can
  reach it now. Set B's `tracker_keys.linear` and restart B before the first delegation.

## Main dashboard baseline

- `tracker_keys.linear` SHA-256: `398f5257cbc1b453dd78dc7e8c2d77cf8b3a7f20eb1f3432752f887061533176` (digest only; the
  same value as the first live check's).
- `~/.overdeck/config.yaml` has no `integrations.linear`; `~/.overdeck/projects.yaml` has no `llc` or `lcb`.
