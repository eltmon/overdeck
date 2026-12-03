plan-digest: 926f566faf41ef32e8b9d7a5f62af2bf19fc0a524d049d64655ad129a9c2882e

## blocks-the-design: IPv6 wildcard may publish dead IPv4 routes

WI-1 makes `bindHostAcceptsAddress('::', '100.101.1.2')` true and treats `''` as another unconditional wildcard. But endpoint discovery only publishes IPv4 interfaces (`src/lib/anywhere/endpoints.ts`, lines 66–77), while the HTTP listener uses the configured host directly (`src/dashboard/server/server.ts`, lines 253–260). The PRD's own glossary says `::` is dual stack only “on most hosts.” On a host with IPv6-only listening, `HOST=::` (or an empty host that resolves to IPv6-only) therefore advertises IPv4 routes the listener refuses, violating FR-4. Make IPv4 publication conditional on an actual IPv4-capable bind, or conservatively suppress it for ambiguous IPv6 binds. Replace the WI-1 test that unconditionally expects `('::', IPv4)` to be true.

## sharpens-framing: Empty HOST does not retain precedence

D1/FR-2 say any set `HOST` wins unchanged, and WI-1 explicitly treats `''` as a supported wildcard. In `src/dashboard/server/config.ts`, line 69, `loadOverdeckEnv()` runs before the new resolver, but `src/lib/env-loader.ts`, lines 80–86, checks `if (process.env[key])`. Thus an existing `HOST=''` is overwritten by a nonempty `HOST` in `~/.overdeck.env`; the resolver cannot honor the explicit value. The planned tests only exercise nonempty `HOST`, and `tests/unit/dashboard/config.test.ts`, lines 16–20, mocks the loader out. Either change the loader's presence check to preserve empty variables and test this case, or narrow the stated precedence rule and remove `''` from the supported wildcard set.
