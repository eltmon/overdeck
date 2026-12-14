# PAN-6150 test machine (WI-6, D-4, D-5, FR-3)

Set up 2026-12-14 15:05 to 15:40 UTC.

## Machine

- Home `~/.overdeck-linear-check`, reached as `OVERDECK_HOME=/tmp/odk-lc` (symlink). Port `3411`.
- Server: `~/.overdeck-linear-check/server.js`, a symlink to the workspace's `dist/dashboard/server.js`, built by `npm run build` at branch head `f60182c337a` (main merged in, PAN-6528 included). Started with `~/.overdeck-linear-check/lc setsid nohup node ~/.overdeck-linear-check/server.js`. Deacon on.
- Wrapper `~/.overdeck-linear-check/lc` (mode 0700) as D-4, with one addition: `PATH="/tmp/odk-lc/bin:$PATH"`, where `bin/pan` runs the branch CLI (`node <workspace>/dist/cli/index.js`).
  - Deviation and finding: D-4's wrapper runs the globally installed `pan`, which is the released version and has no `integrations` command (`lc pan integrations --help` printed the root usage). The shim makes every test-machine `pan` call, and the `pan` calls of the agents the test server spawns, run the release candidate. The server was restarted after the change.
- Environment ids (`GET /api/environment`): test machine `c8d3da11-9f95-4967-b36f-a19579df6cf0`, main dashboard (3011) `e91ffda1-431a-483d-a6e4-a72079516ea4`. They differ.
- Signed in with `lc pan account login` (device flow, code approved in the operator's Chrome): `Access: active`.
- `lc pan machines directory`: the test machine (`c8d3da11-…`) is listed `online`, next to the main dashboard (`e91ffda1-…`). Both carry the host label `eltmon-z790`.
  - Finding: right after `pan account login`, `lc pan machines directory` still answered "Sign in with pan account login to find your machines through overdeck.ai." for over 10 s. It listed the machines only after the test server restarted. The running server does not pick up a sign-in made by the CLI.

## Config (test machine only)

- `/tmp/odk-lc/config.yaml` (mode 0600): the main `~/.overdeck/config.yaml` with `integrations.linear.delegation: true`, `tracker_keys.linear` removed, and `traefik.enabled: false`.
  - Deviation: Traefik is off so the test server cannot start or reconfigure a second Traefik next to the main dashboard's. The test machine is reached only on `127.0.0.1:3411`.
- `/tmp/odk-lc/projects.yaml` holds only `llc`:

```yaml
projects:
  llc:
    name: Linear live check
    path: /home/eltmon/Projects/overdeck-linear-check
    tracker: linear
    issue_prefixes:
      - LLC
    gitlab_repo: eltmon/overdeck-linear-check
    quality_gates:
      noop:
        command: "true"
```

- Test project repository: private GitLab project `eltmon/overdeck-linear-check` (`glab repo create overdeck-linear-check --private --readme`), cloned at `~/Projects/overdeck-linear-check`, default branch `main`.

## Main dashboard unchanged (FR-3, AC-9)

- `~/.overdeck/config.yaml` has no `integrations.linear`; `~/.overdeck/projects.yaml` has no `llc`.
- `tracker_keys.linear` SHA-256 is still `398f5257cbc1b453dd78dc7e8c2d77cf8b3a7f20eb1f3432752f887061533176`, the same as in `preflight.md`.
- `/tmp/odk-lc/config.yaml` has no `tracker_keys.linear`.
