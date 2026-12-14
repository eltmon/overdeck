# PAN-6150 install, allowlist and revocation (WI-7, FR-2, D-6140-20, PAN-6528 checkpoint)

All commands ran on the test machine through `~/.overdeck-linear-check/lc` (branch build, port 3411).

| Check | Status | Evidence |
| --- | --- | --- |
| D-6140-20 part 1: revoking the identify-step token does not uninstall | **passed** | Install 1 still listed 2 min later |
| Member list works with the app-actor token (PAN-6528 checkpoint) | **passed** | members route answered 4 members; allow and disallow by name exit 0 |
| D-6140-20 part 2: revoking the app in Linear removes the install | **passed** | gone 64 s after the revoke |
| Reconnect (reinstall through the same install route) | **passed** | Install 2 active |

## Install 1

- `lc pan integrations install --json` → a link on `https://connect.overdeck.ai/i/linear/install` with one `state` parameter (the value is not recorded). Opened in the operator's Chrome; both Linear screens approved: the identify step (`scope=read`), then the app-actor step (`scope=read,write,app:assignable,app:mentionable`, `actor=app`, team access "All public teams"). The callback page said "Overdeck installed".
- `lc pan integrations list --json`: workspace `2bc0f8d3-1ba0-4fc1-9c2b-eaedba3fcdd2` ("Overdeck"), status `active`, `installedAt` `2026-12-14T15:26:06.442Z`, target environment `c8d3da11-9f95-4967-b36f-a19579df6cf0` (the test machine), installer always allowed, allowlist empty.
- At `2026-12-14T15:28:10Z` (2 min 4 s later) the same install was still listed `active` with the same install time. The identify step's user token is revoked during the install (PAN-6140 D-6140-3), and that revocation did not uninstall.

## Member list and allowlist

- `GET /api/anywhere/integrations/linear/<workspaceId>/members` answered `members` with 3 entries before the second user joined (the installer and two Linear app users) and 4 after. App users in the list are filed as [#6574](https://github.com/eltmon/overdeck/issues/6574).
- Before the second user existed, `lc pan integrations allow "<app user>"` and `disallow` by exact name both exited 0 and the allowlist returned to empty.
- Second Linear user: a Gmail plus alias of the operator, invited as an admin at `2026-12-14T15:39:20.157Z` (Linear's free plan invites admins only; the role does not affect Overdeck's allowlist), user `938fd44c-1b71-48ed-a249-10f8cd7c832f`. The operator passed Linear's human check and entered the emailed sign-in code; the agent did the rest.
  - `lc pan integrations allow "<second user's exact name>"`: exit 0; the allowlist then held `938fd44c-…`.
  - `lc pan integrations disallow "<second user's exact name>"`: exit 0; the allowlist is empty again. The second user stays off the allowlist for E-AC-6.

## Revocation and reinstall

- Linear → workspace Settings → Applications → Overdeck → menu → "Revoke access" → "Revoke" at `2026-12-14T15:28:30Z`.
- `lc pan integrations list --json` showed no install at `2026-12-14T15:29:34Z`, 64 s after the revoke (bound: 2 min).
- Install 2 (same route, both Linear screens approved again): `installedAt` `2026-12-14T15:30:34.913Z`, status `active`, same target environment. D-10 counts from this time: the E-AC-8 check is due at or after `2026-12-15T15:40:35Z`.
