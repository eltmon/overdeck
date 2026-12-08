plan-digest: ee7eaef6110c4fe75188d9cf42db07fc26fbcb1b251752bf5fe10e0804c3ca07

## blocks-the-design: Button bypasses the public-link-only restriction

The PRD says no automatic install when `OVERDECK_PUBLIC_LINK_ONLY=1` (FR-2, line 116; D-5, line 190), and §5.2 rule 3 checks that flag only in `onEngineMissing`. The same section's rule 8 makes `request()` call `start('button')` after checking only resolution and uid. The new POST route calls `request()` directly (§5.4), so an operator click on a public-link-only server starts a Chromium download there. `src/lib/browser/bridge/bridge-registry.ts:119-139` confirms this mode selects the home browser bridge for agents. Add the environment check to `request()` (return 409), and cover it with a route or installer test. If the restriction applies to every trigger, enforce it in `start()` as well.

## blocks-the-design: Sync can call an unusable Linux engine ready

PRD §5.6 step 2 returns immediately whenever `mode === 'sync'` and `resolveEngine()` is ready. But `src/lib/browser/engine.ts:249-284` checks that the Chromium executable exists and is executable; it does not check AppArmor, shared libraries or fonts. `src/lib/browser/setup.ts:285-333` discovers those missing host steps and returns `needsRoot`, while `src/lib/browser/host-status.ts:41-49` can still report `sandbox_blocked`. After a download succeeds but a Linux root step fails or is deferred, the next full `pan sync` will print “Browser engine ready” and never retry or report the remaining setup. Change the early return to require a ready host on Linux, using `runSetup` or a host-readiness check; keep the skip only when no host work remains. Add a test for a ready executable with `needsRoot` on sync.

## sharpens-framing: Install mode downloads Chromium beside a usable external engine

PRD §5.6 step 2 skips setup only for a ready engine in `sync` mode. In `src/lib/browser/engine.ts:266-284`, `browser.engine: auto` can resolve a configured external executable as ready when bundled Chromium is absent. Yet `src/lib/browser/setup.ts:260-273` downloads bundled Chromium for any setting except `external`. Thus `pan install` on an already usable `auto` plus external configuration downloads about 170 MB for no user benefit, contrary to the step's idempotence claim. Skip setup for a ready engine in both modes, while preserving the separate Linux host-readiness check above.

## sharpens-framing: Desktop boot test seam cannot express its acceptance case

The proposed `BrowserEngineInstaller` interface in PRD §5.2 exposes `state`, `start`, `onEngineMissing` and `request`, but no `resolve` or `uid`. The same section declares `installBrowserEngineAtDesktopBoot(installer?: BrowserEngineInstaller)` and desktop-boot-install.ac1 asks for “an installer whose resolve answers engine_not_installed and uid 1000.” That fake cannot satisfy the declared interface, and the helper has no specified source for the injected resolution or uid. Give the boot helper explicit injectable `resolve` and `uid` dependencies, or specify that it uses the default resolver and test through injected host dependencies; then state exactly how the public-link-only guard applies at boot.
