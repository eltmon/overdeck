plan-digest: 7395a3d6ae92328f08c5620b73150159c7fa8f6998edbc623e2bc416a65fc580

## sharpens-framing: single-press test does not exercise the race

The current controller still installs in a passive effect (`src/dashboard/frontend/src/components/explorer/code/useCodePaneSave.ts:103`), yet `npx vitest run src/components/explorer/code/__tests__/ExternalChangeBanner.test.tsx -t 'a refused save whose re-read lands after Reload from disk raises no banner'` passed (1 passed, 10 skipped). `renderChanged()` waits for `screen.findByTestId('external-change-banner')` at `ExternalChangeBanner.test.tsx:118-124`, which can flush the passive install before the key press at lines 185-187. The added `writeFile` assertion improves failure diagnosis but does not turn this integration test into a timing regression test. State in FR-5/WI-2 that it checks ordinary single-press behavior; keep the proposed layout-effect probe as the deterministic race guard.

## sharpens-framing: probe skips the actual writable transition

The proposed `SaveProbe` mounts `useCodePaneSave` with `writable: true`. The real pane mounts with `load.status === 'loading'` (`CodePane.tsx:74`) and becomes writable only after `setLoad({ status: 'ready', result })` at line 109; the `writable` calculation is at line 170. The current dependency array does include `writable` (`useCodePaneSave.ts:132`), so the fix is plausible, but the tests described as exercising *the commit that makes the pane writable* test an initial mount instead. Render the probe first with `writable: false`, then rerender with `writable: true` and fire the action from the layout effect on that transition. The old passive install should still fail all three tests.

## sharpens-framing: explicit saves on project roots differ from FR-1

FR-1 says a Ctrl/Cmd+S in a writable code pane writes through `codeSaveQueue` with `allowMissing: true`. For a project root, `useCodePaneSave.ts:108-117` instead calls `ensureEditRoot`, and `savePending()` enqueues on the edit root with `allowMissing: false` (`useCodePaneSave.ts:64-67`). The PRD also says to leave that path unchanged, while its probe uses an issue root. Narrow FR-1 to non-project writable roots and describe the existing project-root handoff separately, so an implementer does not try to satisfy a conflicting universal requirement.
