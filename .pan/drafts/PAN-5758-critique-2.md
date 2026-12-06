plan-digest: c07b472290161ca460b2521441f728e63ad6a25b56976cc2c9cd996a44e5c4e1

## blocks-the-design: Pairing dialog offers refused desktop IPs

`src/dashboard/server/routes/anywhere.ts:121` builds `/api/anywhere/status.addresses` from saved trusted origins, independently of the listener and the proposed endpoint filter. `src/dashboard/frontend/src/components/Settings/anywhere/PairDeviceDialog.tsx:65-83` treats every non-loopback address as reachable and selects the first by default; lines 142-153 then issue a fresh pairing link at that origin. Thus a desktop with a previously trusted LAN or Tailscale IP still offers and copies a new link to its loopback-bound port, which another device cannot open. The new `discoverEndpoints` filter never reaches this flow. Make the pairing choices bind-aware (while retaining reachable Tailscale Serve/proxy origins), and test a loopback desktop with a saved direct-IP origin.

## blocks-the-design: Empty HOST disables account sign-in

FR-2 and WI-1 treat empty or blank `HOST` as unset and bind a desktop server to `127.0.0.1`. `src/lib/env-loader.ts:21-38,80-86` can still leave `HOST=''` in `process.env`; `src/dashboard/server/services/account-sign-in.ts:119-121` reads that raw value and returns 409 because `''` is absent from `LOOPBACK_BINDS`, even though its callback targets `127.0.0.1` at lines 133-134. A whitespace-padded valid host has the same mismatch after the resolver trims it. Use the resolved bind host for this sign-in check, add empty/blank HOST tests, and revise D4 and the non-goal accordingly.
