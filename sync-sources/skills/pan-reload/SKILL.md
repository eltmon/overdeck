---
name: pan-reload
description: Build Overdeck, then restart the dashboard only if the build succeeds.
---

# Pan Reload

Use this after code changes that should run in the local Overdeck dashboard.

## Command

```bash
pan reload
pan reload --green   # newest commit on main whose CI passed
pan reload --force   # explicit operator bypass of the deploy-window gate
```

`pan reload` fetches `origin/main`, creates a temporary detached worktree at that commit, and runs `bun install` followed by `npm run build` there — never in the primary working tree. If the primary tree has uncommitted changes or its `HEAD` differs from `origin/main`, the command notes that those changes are excluded and continues with the canonical build. If installation or build fails, it leaves the current dashboard running and exits non-zero; after a successful build, it keeps the detached worktree as the active deployment root and launches its `dist/dashboard/server.js` with its canonical runtime dependencies and workspace packages intact, leaves the primary checkout's `node_modules/` untouched, refreshes the primary `dist/` CLI mirror with a dependency link back to that deployment root, then restarts the dashboard and waits for `http://127.0.0.1:3011/api/health`. Deployments alternate between two fixed generation worktrees. A failure before the new process is left running restores the prior marker and primary `dist/` and removes the failed generation. A new dashboard proven to have exited before it became healthy counts as such a failure (PAN-3899): `kill(0)` reports the pid gone, or `ps` shows it as a zombie. The build is then never promoted, the global `pan` CLI is not repointed, and the next `pan restart` launches the last good build. That check needs the spawned pid; when the pid is unknown, or `ps` fails, the process counts as alive. A health timeout while the new process is still alive keeps the new deployment active, because that process is deliberately left running so a slow boot can finish or a failed boot can be inspected. Retries still reuse one of the two fixed slots, so failures cannot accumulate unbounded dependency trees.

`npm run build` already rebuilds the dashboard **server** bundle (via `build-post-cli.mjs` → `build:dashboard:server:bundle`), so `pan reload` picks up server/deacon code changes — you do **not** need a separate `npm run build:dashboard:server`. The `bun install` step runs first so a merge/rebase that added a runtime dependency (e.g. `chokidar`) can't produce a freshly-built server that boot-crashes with `ERR_MODULE_NOT_FOUND`.

## Options

- `--skip-build` — restart the current bundle without running `bun install` or `npm run build`.
- `--green` — build the newest commit on `origin/main` whose CI passed, instead of the tip. See "Deploy the newest green commit" below. Refused with `--skip-build` and while a `pan dev` session owns the dashboard.
- `--force` — explicitly bypass the deploy-window gate. Without it, a refused agent-issued reload queues the deploy, reports its age and distinct verification blockers, and self-fires at the next safe verification boundary. Do not retry-loop or use `--force` to interrupt healthy verification; reserve the bypass for exceptional operator recovery.
- `--health-timeout <ms>` — set the dashboard health-check budget. The default is `30000`.
- `--deacon` — accepted for symmetry; Deacon is always on after a reload.
- `--no-deacon` — refused before anything is built or stopped. A Deacon-off dashboard runs as a read-only peer, and a peer cannot hold the host dashboard port, so the reload would stop the running dashboard and leave none.
- `--resume` / `--no-resume` — enable or disable agent auto-resume on the reloaded dashboard.

Without `--resume`/`--no-resume`, `pan reload` keeps the running dashboard's resume gate (PAN-3899). Before it restarts anything it reads the gate from `/api/health` (`bootGates`, or the server's env markers for an older server), retrying once with a longer budget, and hands it to the replacement, so a deploy keeps the resume choice of the last `pan restart`. Only a dashboard of this checkout counts. The Deacon gate is not carried: reload always boots Deacon on, and stamps the resolved gates into the new server's env, so a stray `OVERDECK_DISABLE_DEACON` in the invoking shell cannot change it. It prints `Boot gates: …` and then where the resume gate came from. When the gate cannot be read (no answer, a non-JSON body, another checkout on the port), it says why and uses the default, `resume=on`. `OVERDECK_NO_RESUME`/`OVERDECK_RESUME` in the invoking shell do not affect `pan reload`; pass `--no-resume` instead.

## Supervisor (PAN-5729)

The supervisor (`127.0.0.1:3012`, the Force Restart fallback) follows the build too. When a new generation becomes the active deployment, `pan reload` points `~/.overdeck/deployments/dashboard/current` at it (a symlink, replaced atomically). The supervisor's systemd unit, launchd agent or plain process runs `current/dist/supervisor/server.js`, so it is never pinned to a generation that a later reload rebuilds in place. After the new dashboard is healthy, the reload repoints the unit or plist at that path (only the bundle path changes; node, `PATH` and `OVERDECK_TRUSTED_ORIGINS` stay), restarts the supervisor, and waits up to 15 s for a new supervisor process to report the new commit on `/health`. It prints `✓ Supervisor restarted on build <sha12> (<manager>)`. The dashboard runs in its own unit and stays up during the supervisor restart.

If the supervisor restart fails, or the supervisor still reports another build, the reload exits 1, like a failed CLI repoint (PAN-3538). The dashboard is not rolled back: it is healthy on the new build. `pan doctor` (**Supervisor Build**) flags a supervisor whose build differs from the dashboard's. A supervisor that is not running is not started; `pan up` starts it. A reload whose new dashboard is alive but unverified moves the link but leaves the supervisor running.

The first reload that deploys this change runs the previous CLI, which neither restarts the supervisor nor retargets its unit. Run a second reload to put the supervisor on the new build. A manual `systemctl --user restart overdeck-supervisor.service` after the first reload restarts whatever generation the unit's `ExecStart=` still names: the previous build when that is the generation the dashboard ran from, the new build only when it happens to be the generation the first reload rebuilt. The second reload works in either case and also moves the unit to the stable path.

## Operator restart hold (PAN-5007)

While `pan restart hold` is active, `pan reload` refuses with exit 1 before it fetches or builds anything, and prints the hold's reason. The refused reload is not queued. A reload that was already waiting at the gate when the hold was set does not restart; if it was already approved, it restarts by itself after the release (PAN-5057). **Never run `pan restart release` for a hold you did not set unless the operator asks you to**; report the refusal instead. Check with `pan restart hold --status`.

## Deploy the newest green commit (PAN-7036)

`pan reload --green` builds the newest commit on `origin/main` that is both green (its CI passed) and strictly newer, by git ancestry, than the commit the running dashboard was built from — never the tip, which is often red, running or cancelled while PRs merge faster than main's CI finishes. CI state comes from the running dashboard's `GET /api/github/ci/:owner/:repo` (`greenCommits`), never from `gh`.

Three outcomes:

- **A green commit newer than the running build exists:** it is built and restart approval is requested as usual. Exit 0.
- **None exists, or the dashboard already runs the tip:** nothing is built or restarted; it prints why and exits 0. Run it again on a later tick.
- **The answer is unknown** (an older dashboard without `greenCommits`, the dashboard unreachable or a peer, the running build is not on `origin/main`, or GitHub's CI state for `main` has not been read yet): nothing is built, a failed reload is recorded, it prints the reason and exits 1. The dashboard's version is read up to three times (8 s limit each, 5 s pause; a JSON answer without a version is not read again), and the activity feed shows the row "No green build was deployed".

A waiting reload of a commit at least as new as the one `--green` would pick covers it (PAN-4888): the second `--green` exits 0 without building. `pan dev` has no commit that passed CI to compare against its own working tree, so `--green` is refused while it owns the dashboard; plain `pan reload` still hot-restarts it.

## Concurrent reloads

A `pan reload` fetches and resolves `origin/main` before it takes the restart lock, records that commit in the lock, and builds exactly that commit (PAN-4888). What a second reload does depends on who holds the lock:

- **A waiting reload of an older commit:** the newer reload asks it to step aside, waits up to 20 minutes for the lock, then builds its own commit and asks for approval itself. The replaced reload restores the previous build, restarts nothing, records no restart status, and exits 0.
- **A waiting reload of the same or a newer commit:** the second reload exits 0 without building, because the waiting one already ships everything it would.
- **A waiting reload whose history diverged** (for example after a force-push to `main`): the second reload is refused with exit 2 and a `have diverged` message.
- **`pan restart`, the supervisor, `pan connect`, or a reload started by an older CLI:** the second reload is refused with exit 2, `restart in progress (held by PID <pid> (<caller>))`, as before. A `--skip-build` reload is refused the same way.

A reload whose request the operator already approved is never replaced. The replaced reload leaves the restart gate through an atomic withdraw (`POST /api/restart-gate/withdraw`) that the server refuses once an approval covers the request; it then restarts as approved. When a `pan dev` session owns the dashboard, `pan reload` signals it without fetching anything.

The restart banner shows `build <sha12>` for each waiting request, so an approval never ships a build you cannot see.

## Notes

- Do not use `pkill`, `fuser`, or manual port cleanup. The command uses the dashboard lifecycle code.
- The dashboard serves the UI on port `3010` and the API on port `3011` by default.
- The dashboard must run the built `dist/dashboard/server.js` under Node 22.
