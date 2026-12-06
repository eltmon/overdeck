# Browser host upstream ledger (PAN-6037, PAN-6038)

The browser host ports code from [t3code](https://github.com/pingdotgg/t3code) (MIT, Copyright (c) 2026 T3 Tools Inc., `licenses/t3code-LICENSE`) and [Orca](https://github.com/stablyai/orca) (MIT, Copyright (c) 2026 Lovecast Inc., `licenses/orca-LICENSE`). The operator approved porting from both on 2026-12-05 (epic PAN-6035, CP-8). This table lists every ported file, built from the files' own headers.

## Provenance header

Every ported file and ported test starts with the upstream's license line and one `upstream:` line per upstream file merged into it:

```ts
// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserContexts.ts @ c60c07ab2a1
```

For Orca the first line is `// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)`. `scripts/upstream-ports.json` holds the same records, and `npm run lint:upstream-ports` checks that every file still carries its header.

## Syncing with upstream

To see what changed upstream in a ported file since its port, run `git log` from the recorded SHA in the upstream checkout:

```bash
git -C ~/Projects/t3code fetch && git -C ~/Projects/t3code log c60c07ab2a1..origin/main -- apps/server/src/preview/Manager.ts
git -C ~/Projects/orca fetch && git -C ~/Projects/orca log fff4828f226..origin/main -- src/main/power/awake-clock.ts
```

Add `-p` for the diffs, then apply what applies by hand. Ports keep upstream names, constants and order so these diffs map onto the Overdeck file. After a sync, record the new SHA in the file's `upstream:` line, in this table and in `scripts/upstream-ports.json`. `bash scripts/upstream-port-diff.sh t3code` (or `orca`) lists the same commits for every recorded file at once.

Divergence: **verbatim** (code unchanged apart from imports and style), **adapted** (changed for Overdeck; what changed is named), **adapted (split)** (part of a larger upstream file, spread over several Overdeck files), **structure only** (a small part ported inside Overdeck code).

## Ported files

| Overdeck path | Upstream | Upstream path(s) | SHA | Divergence |
| --- | --- | --- | --- | --- |
| `packages/contracts/src/browser-automation.ts` | t3code | `packages/contracts/src/previewAutomation.ts` | `3001ddd865` | adapted (PAN-6042): TabTargetInput through SnapshotMetadata renamed BrowserAutomation*; V1, recording, host, broker, request/response and error classes dropped; one target union, 22 actions, 50 s timeout cap; effects, query, screenshot, access settings and error codes added |
| `packages/contracts/src/browser-viewport-presets.ts` | t3code | `packages/shared/src/previewViewport.ts`, `packages/contracts/src/preview.ts` | `3001ddd865` | adapted (PAN-6042): preset table and resolver verbatim, renamed Browser*; preset ids and setting union from preview.ts; legacy stored ids dropped; structural resolver input |
| `packages/contracts/src/browser.ts` | t3code | `packages/contracts/src/preview.ts` | `c60c07ab2a1` | adapted: nav status, fixed viewport, host setup, list result and event base only; Overdeck owner, lifecycle, snapshot, events, failure reasons and status added |
| `src/dashboard/frontend/src/components/Stage/panes/browser/AgentBrowserCursor.tsx` | t3code | `apps/web/src/components/preview/AgentBrowserCursor.tsx` | `3001ddd865` | adapted (PAN-6042): AgentCursorMark only; position mapped by BrowserStreamView; agent label added; CSS module in --info |
| `src/dashboard/frontend/src/components/Stage/panes/browser/agentBrowserCursorLogic.ts` | t3code | `apps/web/src/components/preview/agentBrowserCursorLogic.ts` | `3001ddd865` | verbatim opacity rule; cursorController added (PAN-6042) |
| `src/lib/browser/__tests__/net-errors.test.ts` | t3code | `apps/server/src/preview/ServerBrowserPage.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/preview-browser-host.test.ts` | t3code | `apps/server/src/preview/PreviewBrowserHost.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/preview-url.test.ts` | t3code | `packages/shared/src/preview.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/server-browser-contexts.slow.test.ts` | t3code | `apps/server/src/preview/ServerBrowserContexts.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/server-browser-contexts.test.ts` | t3code | `apps/server/src/preview/ServerBrowserContexts.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/tab-manager.test.ts` | t3code | `apps/server/src/preview/Manager.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/agent-actions.ts` | t3code | `apps/server/src/preview/ServerBrowserPage.ts` | `3001ddd865` | adapted (split, PAN-6042): click, type, hover, select, drag, setInputFiles, press, scroll, stopUnresponsiveScript, evaluate, waitFor; Overdeck targets and D-24 error codes |
| `src/lib/browser/agent-effects.ts` | orca | `src/main/browser/agent-browser/observation/agent-browser-action-effects.ts` | `3747d15f3d9` | adapted (PAN-6042): runWithActionEffects and settle on Playwright page events and host tab events; Overdeck effects shape; passkey and print effects not ported |
| `src/lib/browser/agent-refs.ts` | t3code | `apps/server/src/preview/ServerBrowserPage.ts` | `3001ddd865` | adapted (split, PAN-6042): refs, generations, targetLocator, PointerReporter, scrollIntoView, targetPoint; find targets, xpath= and BrowserAgentError added |
| `src/lib/browser/agent-sessions.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `3001ddd865` | adapted (split, PAN-6042): AGENT_TAB_LIMIT, AGENT_TAB_IDLE_MS, freeIdleAgentSlot, pointerFor, recordAction; keyed by agent id; D-6 current tab and 60 s sweep added |
| `src/lib/browser/agent-snapshot.ts` | t3code | `apps/server/src/preview/ServerBrowserPage.ts` | `3001ddd865` | adapted (split, PAN-6042): capture, runSnapshot, masking, captureViewport, shrinkPng; screenshot only on request; Orca snapshot flags and untrusted marker added |
| `src/lib/browser/engine.ts` | t3code | `apps/server/src/preview/PreviewBrowser.ts`<br>`packages/shared/src/HostProcess.ts` | `c60c07ab2a1` | structure only: chromePlatform and the libc probe ported; engine resolution is Overdeck code |
| `src/lib/browser/host-process.ts` | t3code | `packages/shared/src/HostProcess.ts` | `c60c07ab2a1` | adapted: Platform, Environment and UserId only |
| `src/lib/browser/host-types.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split): ServerTab subset |
| `src/lib/browser/lifecycle/__tests__/browser-page-idle-discard.test.ts` | Orca | `src/main/browser/guest-lifecycle/browser-page-idle-discard.test.ts` | `fff4828f226` | adapted (ported test) |
| `src/lib/browser/lifecycle/awake-clock.ts` | Orca | `src/main/power/awake-clock.ts`<br>`src/main/power/system-power-lifecycle.ts` | `fff4828f226` | adapted: system-power-lifecycle folded in; no powerMonitor; onWake source publishes resume |
| `src/lib/browser/lifecycle/browser-guest-discard-protection.ts` | Orca | `src/shared/browser/guest-lifecycle/browser-guest-discard-protection.ts` | `fff4828f226` | adapted: types and reasons kept, Electron IPC API dropped, agent reason added |
| `src/lib/browser/lifecycle/browser-guest-priority-index.ts` | Orca | `src/shared/browser/guest-lifecycle/browser-guest-priority-index.ts` | `fff4828f226` | verbatim |
| `src/lib/browser/lifecycle/browser-memory-saver.ts` | Orca | `src/shared/browser/guest-lifecycle/browser-memory-saver.ts` | `fff4828f226` | adapted: policy from browser.memory_saver config |
| `src/lib/browser/lifecycle/browser-page-guest-recovery.ts` | Orca | `src/renderer/src/components/browser-pane/host-guest/recovery/browser-page-guest-recovery.ts` | `fff4828f226` | adapted: page handle for WebviewTag, setTimeout, async reload falls back to replace |
| `src/lib/browser/lifecycle/browser-page-idle-discard.ts` | Orca | `src/main/browser/guest-lifecycle/browser-page-idle-discard.ts` | `fff4828f226` | adapted: Electron singleton dropped; sources injected |
| `src/lib/browser/lifecycle/browser-page-idle-episode.ts` | Orca | `src/main/browser/guest-lifecycle/browser-page-idle-episode.ts` | `fff4828f226` | verbatim (imports adjusted) |
| `src/lib/browser/lifecycle/browser-page-urgent-discard.ts` | Orca | `src/main/browser/guest-lifecycle/browser-page-urgent-discard.ts`<br>`src/main/memory/system-memory-pressure.ts` | `fff4828f226` | verbatim (SystemMemoryLevel type inlined) |
| `src/lib/browser/lifecycle/browser-system-resume.ts` | Orca | `src/renderer/src/components/browser-pane/host-guest/recovery/browser-system-resume.ts` | `fff4828f226` | adapted: fed by the awake clock instead of window.api |
| `src/lib/browser/net-errors.ts` | t3code | `apps/server/src/preview/ServerBrowserPage.ts` | `c60c07ab2a1` | verbatim (parseNetError and NET_ERROR_CODES only) |
| `src/lib/browser/popups.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split): adoptPopup; denied schemes and cap are Overdeck |
| `src/lib/browser/preview-browser-host.ts` | t3code | `apps/server/src/preview/PreviewBrowserHost.ts` | `c60c07ab2a1` | adapted: AppArmor profile pinned to one escaped binary path instead of a glob; parseMissingLibraries split out so setup can probe as the invoking user; sandboxBlocked checks the pinned path; sandbox off only via browser.sandbox; Overdeck messages |
| `src/lib/browser/preview-url.ts` | t3code | `packages/shared/src/preview.ts`<br>`packages/shared/src/hostClassification.ts` | `c60c07ab2a1` | adapted: normalizePreviewUrl, isLoopbackHost and their loopback helpers only |
| `src/lib/browser/recovery.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split): reopenCrashedTab; engine loss and wake are Overdeck |
| `src/lib/browser/server-browser-contexts.ts` | t3code | `apps/server/src/preview/ServerBrowserContexts.ts`<br>`packages/contracts/src/browserProfile.ts` | `c60c07ab2a1` | adapted: no connectDesktopPage; sandbox option; channel "chromium"; stubWorkerBadges returns whether it hooked |
| `src/lib/browser/server-browser.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split): tab-lifecycle core only |
| `src/lib/browser/setup.ts` | t3code | `apps/server/src/cli/browser.ts` | `c60c07ab2a1` | adapted: Effect CLI command → async function; Playwright Chromium instead of chrome-headless-shell |
| `src/lib/browser/tab-diagnostics.ts` | t3code | `apps/server/src/preview/ServerBrowserPage.ts`, `apps/server/src/preview/ServerBrowser.ts` | `3001ddd865` | adapted (split, PAN-6042): DIAGNOSTIC_BUFFER_LIMIT, withoutDataPayload, consoleText, pushBounded and the console/response/requestfailed listeners; buffers on ServerTab |
| `src/lib/browser/tab-manager.ts` | t3code | `apps/server/src/preview/Manager.ts` | `c60c07ab2a1` | adapted: keyed by tabId with owner field; restored tabs; setLifecycle and popupBlocked; reveal/adjust dropped; resize ported in PAN-6038 without an event |
| `src/lib/browser/tab-page.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split): setUpTab page wiring, report, reportLoaded |
| `packages/contracts/src/browser-stream.ts` | t3code | `packages/client-runtime/src/preview/serverBrowserStream.ts`, `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (PAN-6038): `PreviewStreamInput` and `ServerBrowserViewerOutput` as Effect Schemas; Overdeck `tab`, `stats`, `unavailable`, `externalApp(Closed)`, agent identity and dialog origin; `viewport{setting}`, `probe`, `pointer`, `clipboard`, `download` deferred |
| `src/dashboard/frontend/src/components/Stage/panes/browser/BrowserStreamView.tsx` | t3code | `apps/web/src/browser/ServerBrowserSurface.tsx` | `c60c07ab2a1` | adapted (PAN-6038): pagePoint, rAF coalescing, click counter, size observer and keyboard sentinel; touch, probe, agent cursor, clipboard and downloads dropped; Overdeck UI |
| `src/dashboard/frontend/src/lib/browserStream.ts` | t3code | `packages/client-runtime/src/preview/serverBrowserStream.ts` | `c60c07ab2a1` | adapted (PAN-6038): no gt-i18n or DeviceHubAccess; schema-decoded outputs through one `onOutput`; unauthorized retries; dashboard upload route with CSRF |
| `src/dashboard/server/routes/browser-stream.ts` | t3code | `apps/server/src/preview/ServerBrowserStream.ts` | `c60c07ab2a1` | adapted (PAN-6038): Effect beta.73 `socket.runRaw`; dashboard admin auth with 4401 revocation; schema-decoded input; `unavailable` + 4503; `stats`; upload route streams to `~/.overdeck/tmp` |
| `src/lib/browser/__tests__/frame-window.test.ts` | t3code | `apps/server/src/preview/PreviewFrameWindow.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/session-control.test.ts` | t3code | `apps/server/src/preview/SessionControl.test.ts` | `c60c07ab2a1` | adapted (ported test): takeover from another viewer (D-6) |
| `src/lib/browser/document-fetch.ts` | t3code | `apps/server/src/preview/PdfDocumentNavigation.ts`, `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | structure only (PAN-6038): Fetch interception without the PDF branch; requestAuth, settleOnAuth, dismissal on navigation |
| `src/lib/browser/file-chooser.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split, PAN-6038): chooser offer, close and answer; always listens instead of toggling interception |
| `src/lib/browser/frame-window.ts` | t3code | `apps/server/src/preview/PreviewFrameWindow.ts` | `c60c07ab2a1` | verbatim |
| `src/lib/browser/page-dialogs.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split, PAN-6038): `page.on('dialog')` and resolveDialog; page origin added |
| `src/lib/browser/select-menu.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split, PAN-6038): select scripts, guard, offer, choose; withdrawal on main-frame navigation |
| `src/lib/browser/session-control.ts` | t3code | `apps/server/src/preview/SessionControl.ts` | `c60c07ab2a1` | adapted (PAN-6038): agent assigned later with a label (`setAgent`); take from another viewer allowed (D-6) |
| `src/lib/browser/tab-control.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split, PAN-6038): broadcastControl, dialogStatus, pushFileChooser, take/release; agent identity, auto-take, claimForAgent, system lane |
| `src/lib/browser/viewer-input.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split, PAN-6038): dispatchViewerInput, releaseViewerInput, editingCommand, input queueing; Fill resize only; no copy-read or probe |
| `src/lib/browser/viewer.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split, PAN-6038): attachViewer screencast, ack pacing, motion quality, stills, output queue; no desktop, recording, pointer, clipboard, download or probe |
