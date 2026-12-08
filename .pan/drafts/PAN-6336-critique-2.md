plan-digest: a85b4b3a725859e03bab222a6e1335945faf87566eac9fc9199f599b078580fd

## blocks-the-design: Installing view can stop polling before setup finishes

PRD §5.3 maps `engine_not_installed` to `engine_installing` only while the binary is missing, and §5.5 polls only while `status.engine.reason === 'engine_installing'`. But `runSetup` downloads Chromium before its Linux sandbox, library, and font checks (`src/lib/browser/setup.ts`, lines 260-305). As soon as the binary exists, `readHostStatus` can report `sandbox_blocked` (lines 41-49 of `src/lib/browser/host-status.ts`) while the install is still `Running`. That stops the proposed 2-second poll. The proposed `BrowserEngineInstall` handles ready, installing, and not-installed states, with no path for this other failure. After the job finishes, the pane can remain on a stale installing view and never show the host setup action. Keep `engine_installing` in status until the job is terminal, then explicitly transition the pane for any final non-ready reason, including `sandbox_blocked` and `missing_libraries`; test this transition.

## blocks-the-design: An unloaded AppArmor profile passes the CLI readiness check

`src/lib/browser/setup.ts`, lines 288-293, explicitly says a profile can exist on disk while it is unloaded. For a normal user, `sandboxBlocked` checks the file, not whether AppArmor loaded it (`src/lib/browser/preview-browser-host.ts`, lines 187-199). Thus `runSetup` returns `ready: true, needsRoot: false` with only a reload hint (`setup.ts`, lines 315-322). The draft CLI flow then prints “Browser engine ready” and never calls `planRootSteps`; `apparmor_parser -r` runs only when `needsRoot` is true. This makes `pan install` claim readiness while Chrome's sandbox can still fail. Add a loaded-profile check or a root reload path for this case, and avoid a ready result in `pan sync` until the profile is confirmed loaded.

## sharpens-framing: DevTools still tells users to run browser setup

The PRD §8 sweep leaves the DevTools dock prompt as a “config choice.” The actual dock text says `Run pan browser setup` (`src/dashboard/frontend/src/components/Stage/panes/browser/devtools/BrowserDevToolsDock.tsx`, lines 32-41), and the server still returns `fixCommand: 'pan browser setup'` (`src/dashboard/server/routes/browser-devtools.ts`, lines 170-178). `devtools_frontend_unavailable` can also mean the frontend could not be fetched or cached (`src/lib/browser/devtools-frontend.ts`, lines 300-306), which setup does not repair. Replace that command with an accurate action for the actual failure and include both files in the sweep.

## sharpens-framing: Existing browser host test must change with the contract

WI-3 changes `engine_not_installed.fixCommand` to `null`, but its file scope names only `engine.test.ts`. `src/lib/browser/__tests__/server-browser.test.ts`, lines 151-168, asserts that the same failure has `fixCommand: 'pan browser setup'`. The harness leaves `engineInstaller` absent (`src/lib/browser/__tests__/browser-host-fakes.ts`, lines 371-395), so the test will still reach the changed resolver and fail. Add that test to WI-3 and update its expected command to `null`.
