# PAN-6150 preflight (WI-3, D-2)

Run 2026-12-14 10:20 UTC. Branch head at check time: `5be949ce453f98fec938572257c8d95f3b8bd7ae` (after `pan sync-main PAN-6150`: already up to date with main).

| # | Check | Command | Result |
| --- | --- | --- | --- |
| 1a | PAN-6528 merged | `gh issue view 6528 --json state` | **fail**: `OPEN`, no pull request yet |
| 1b | `pan integrations` exists in the branch build | `node dist/cli/index.js integrations --help` | **fail**: exits 0, but prints the root usage, not an `integrations` page. `node dist/cli/index.js integrations list` answers `error: unknown command 'integrations'` and exits 1. `--help` alone is not a valid probe for this verb. `npm run build` was not rerun after `pan sync-main` (main brought no change); the `dist` probed was built at 05:11 local by the test prebuild. The source agrees: `git grep "'integrations'" -- src/cli` finds no command registration. |
| 2a | wrangler signed in | `cd services/connect && npx wrangler whoami` | pass (exit 0) |
| 2b | Deployed Worker code is current | `npx wrangler deployments status`, `npx wrangler versions list` | **fail**: see below |
| 3 | glab signed in | `glab auth status` | pass (gitlab.com, exit 0) |
| 4 | AC-9 baseline of the main dashboard | `node -e` with the `yaml` package on `~/.overdeck/config.yaml` and `~/.overdeck/projects.yaml` | recorded below |

## Check 2b: deployed code against main

- Active version (100%): `e97ad140-7a8d-4e98-80f4-f51bec5f28f9`, source `Upload`, so it is itself the nearest code upload.
- Deployed code upload created: `2026-12-08T11:14:12.871Z`.
- Main's last connect commit: `35ec269c289` (PAN-6506, "Make delegation independent of the tracker and messaging channel"), committed `2026-12-14T01:17:08+00:00`.
- The upload predates main's last connect commit, so the deployed Worker does not contain all of main's connect code. A Worker deploy is operator-only (`docs/CONNECT-SERVICE.md` "Deploy").

### Check 2b reassessed (2026-12-14, after the operator's answer)

The mechanical D-2 rule fails, but the gap does not affect a Linear-only live check, so no Worker deploy is required for this issue. Since the deployed upload, `services/connect` changed in one commit, `35ec269c289` (PAN-6506), in `src/protocol.ts`, `src/integrations/account-store.ts` and `packages/contracts/src/connect.ts`. The change widens the accepted provider from the literal `linear` to `DELEGATION_PROVIDERS`, answers an unserved provider `integration_not_configured`, and names the install Durable Object `<provider>:<workspaceId>`. For `provider: "linear"` that name is `linear:<workspaceId>`, the same as the deployed code, and every Linear frame, route and stored row behaves the same. The later main commit `21f5012c08a` (PAN-2608) touches only `services/account`. Deviation from D-2: the live items wait only on PAN-6528, not on a Worker deploy.

## Check 4: AC-9 baseline (main dashboard, before the run)

- `tracker_keys.linear` SHA-256: `398f5257cbc1b453dd78dc7e8c2d77cf8b3a7f20eb1f3432752f887061533176` (the digest only; the key is never printed).
- `integrations.linear` exists in `~/.overdeck/config.yaml`: `false`.
- `llc` project in `~/.overdeck/projects.yaml`: `false`.

## Outcome

Checks 1a, 1b and 2b fail. Per D-2, the agent raised `pan ask PAN-6150` naming both prerequisites and blocked the live items with `pan task block --on PAN-6528`. After the reassessment above, only PAN-6528 remains. PAN-6528 had no plan, workspace or agent; its dependency PAN-6146 is merged, so the agent started it with `pan start PAN-6528 --plan auto` (2026-12-14). The code items (`ic2-candidate-type`, `live-check-tool`) are complete.
