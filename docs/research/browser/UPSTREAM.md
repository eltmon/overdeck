# Browser host upstream ledger (PAN-6037, PAN-6038, PAN-6044)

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
| `packages/contracts/src/browser-profile.ts` | t3code | `packages/contracts/src/browserProfile.ts` | `0ac6e29b503e` | adapted (PAN-6044): kinds add ephemeral, imported, managed; incognito is ephemeral; local TrimmedNonEmptyString with the synchronous transform; scope, identity, site settings, certificate failures and permission requests added; resolveBrowserProfiles and findBrowserProfile not ported |
| `packages/contracts/src/browser.ts` | t3code | `packages/contracts/src/preview.ts` | `c60c07ab2a1` | adapted: nav status, fixed viewport, host setup, list result and event base only; Overdeck owner, lifecycle, snapshot, events, failure reasons and status added |
| `src/lib/browser/__tests__/net-errors.test.ts` | t3code | `apps/server/src/preview/ServerBrowserPage.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/preview-browser-host.test.ts` | t3code | `apps/server/src/preview/PreviewBrowserHost.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/preview-url.test.ts` | t3code | `packages/shared/src/preview.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/server-browser-contexts.slow.test.ts` | t3code | `apps/server/src/preview/ServerBrowserContexts.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/server-browser-contexts.test.ts` | t3code | `apps/server/src/preview/ServerBrowserContexts.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/__tests__/tab-manager.test.ts` | t3code | `apps/server/src/preview/Manager.test.ts` | `c60c07ab2a1` | adapted (ported test) |
| `src/lib/browser/cookie-clear.ts` | Orca | `src/main/browser/cookies/policy/cookie-import-exclusions.ts`<br>`src/main/browser/cookies/policy/cookie-domain-normalization.ts` | `7ea5734d99fd` | adapted (PAN-6044): NON_TRANSPLANTABLE_DOMAINS as GOOGLE_COOKIE_DOMAINS / isGoogleCookieDomain; normalizeCookieDomain verbatim; clearProfileCookies is Overdeck code; isGoogleSourceBoundCookie not ported |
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
| `src/lib/browser/server-browser-contexts.ts` | t3code | `apps/server/src/preview/ServerBrowserContexts.ts`<br>`packages/contracts/src/browserProfile.ts` | `c60c07ab2a1` | adapted: no connectDesktopPage; sandbox option; channel "chromium"; stubWorkerBadges returns whether it hooked. PAN-6044: partitionDirectory and partitionKey; closeContext; onContextOpen; presentAsChrome/chromeIdentity became presentIdentity on site-identity.ts |
| `src/lib/browser/server-browser.ts` | t3code | `apps/server/src/preview/ServerBrowser.ts` | `c60c07ab2a1` | adapted (split): tab-lifecycle core only |
| `src/lib/browser/setup.ts` | t3code | `apps/server/src/cli/browser.ts` | `c60c07ab2a1` | adapted: Effect CLI command → async function; Playwright Chromium instead of chrome-headless-shell |
| `src/lib/browser/site-display.ts` | Orca, t3code | Orca `src/shared/browser/site-settings/browser-page-zoom.ts`<br>Orca `src/shared/browser/site-settings/browser-site-display.ts`<br>t3code `apps/server/src/preview/ServerBrowser.ts` | Orca `7ea5734d99fd`, t3code `0ac6e29b503e` | structure only (PAN-6044): zoom presets and nearest-preset rule; site key keeps a non-default port (Orca ignores ports); applyZoom from t3code takes a percent; applyAppearance via setEmulatedMedia |
| `src/lib/browser/site-identity.ts` | Orca | `src/shared/browser/identity/browser-site-hosts.ts`<br>`src/main/browser/identity/browser-site-user-agent.ts` | `7ea5734d99fd` | adapted (PAN-6044): Native/Cleaned become standard/chrome; Teams rule dropped (only removed an Electron token); identityFor absorbs P1's chromeIdentity; header rewrite for Fetch.continueRequest |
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
| `packages/contracts/src/browser-note-format.ts` | orca | `src/shared/browser/annotations/browser-element-clipboard.ts`<br>`src/shared/browser/annotations/browser-annotation-output.ts` | `7ea5734d99f` | adapted (PAN-6040): onto BrowserNote; Priority, Screenshot, Style changes and Regions added; componentName/source fallbacks; doc-preview heading dropped |
| `src/dashboard/frontend/src/browser-page/element-context/index.ts` | orca | `src/main/browser/element-grab/grab-guest-foundation-script.ts`<br>`src/shared/browser/element-grab/browser-composed-tree-script.ts`<br>`src/main/browser/element-grab/grab-guest-content-script.ts`<br>`src/main/browser/element-grab/grab-guest-element-context-script.ts`<br>`src/main/browser/element-grab/grab-guest-react-script.ts` | `7ea5734d99f` | adapted (PAN-6040): string scripts rewritten into TypeScript, same names; React walk moved to the page world; HTML snippet scrubs input values and secret attributes |
| `src/dashboard/frontend/src/browser-page/overlay/dom-nav.ts` | orca | `src/shared/browser/element-grab/browser-dom-navigation.ts` | `7ea5734d99f` | adapted (PAN-6040): parent/child/previous/next mapped onto up/down/left/right; overlay exclusion by attribute |
| `src/dashboard/frontend/src/browser-page/overlay/host.ts` | t3code | `apps/desktop/src/preview/PickPreload.ts` | `0ac6e29b50` | adapted (split, PAN-6040): popover host, closed shadow root, constructed sheets, top-layer re-parenting; no interactive UI |
| `src/dashboard/frontend/src/browser-page/overlay/index.ts` | t3code | `apps/desktop/src/preview/PickPreload.ts` | `0ac6e29b50` | adapted (split, PAN-6040): startAnnotation event handling and teardown; state reported through a CDP binding; editor, toolbar, voice and strokes left upstream |
| `src/dashboard/frontend/src/browser-page/overlay/pick-target.ts` | t3code | `apps/desktop/src/preview/PickTarget.ts`<br>`apps/desktop/src/preview/PickPreload.ts` | `0ac6e29b50` | verbatim (PickTarget.ts); pickFromPoint adapted to take the document |
| `src/dashboard/frontend/src/browser-page/overlay/region.ts` | t3code | `apps/desktop/src/preview/PickPreload.ts` | `0ac6e29b50` | adapted (split, PAN-6040): selectElementsInRect returns the elements |
| `src/dashboard/frontend/src/browser-page/overlay/selection.ts` | orca + t3code | `apps/desktop/src/preview/PickPreload.ts`<br>`apps/desktop/src/preview/AnnotationIds.ts`<br>`src/main/browser/element-grab/grab-guest-element-context-script.ts` | `0ac6e29b50`, `7ea5734d99f` | adapted (split, PAN-6040): ids, boxes, labels, visibleElementRect, unionRects; Orca stable-class label filter; per-document ids |
| `src/dashboard/frontend/src/browser-page/overlay/style-tweaks.ts` | t3code | `apps/desktop/src/preview/PickPreload.ts` | `0ac6e29b50` | adapted (split, PAN-6040): setStyleForSelected and seeding; per-property change records; exact style-attribute restore |
| `src/dashboard/frontend/src/browser-page/overlay/styles.ts` | t3code | `apps/desktop/src/preview/Annotation.css`<br>`apps/desktop/src/preview/PickPreload.ts` | `0ac6e29b50` | structure only (PAN-6040): Annotation.css reduced to outline, label and region rules as a string |
| `src/dashboard/frontend/src/browser-page/page-world/index.ts` | orca + t3code | `apps/desktop/src/preview/PageWorld.ts`<br>`apps/desktop/src/preview/PickPreload.ts`<br>`src/main/browser/element-grab/grab-guest-react-script.ts` | `0ac6e29b50`, `7ea5734d99f` | adapted (PAN-6040): PageWorld elementContext with PickPreload field checks plus Orca getReactMetadata; no passkey bridge |
| `src/dashboard/frontend/src/components/Stage/panes/browser/design/NoteDictation.tsx` | t3code | `apps/web/src/components/preview/PreviewAnnotationSpeech.tsx` | `0ac6e29b50` | structure only (PAN-6040): recording UI over Overdeck useVoiceTranscription; no consent, chord or cleanup |
| `src/dashboard/frontend/src/lib/markup/markup-canvas-render.ts` | orca | `src/renderer/src/components/browser-pane/annotate/drawing/markup-canvas-render.ts` | `7ea5734d99f` | verbatim (PAN-6040): import paths flattened |
| `src/dashboard/frontend/src/lib/markup/markup-drawing-model.ts` | orca | `src/renderer/src/components/browser-pane/annotate/drawing/markup-drawing-model.ts` | `7ea5734d99f` | verbatim (PAN-6040): import paths flattened |
| `src/dashboard/frontend/src/lib/markup/markup-gesture.ts` | orca | `src/renderer/src/components/browser-pane/annotate/drawing/markup-gesture.ts` | `7ea5734d99f` | verbatim (PAN-6040): import paths flattened |
| `src/dashboard/frontend/src/lib/markup/markup-screenshot-compose.ts` | orca | `src/renderer/src/components/browser-pane/annotate/capture/markup-screenshot-compose.ts` | `7ea5734d99f` | verbatim (PAN-6040): import paths flattened |
| `src/dashboard/frontend/src/lib/markup/markup-shape-hit-test.ts` | orca | `src/renderer/src/components/browser-pane/annotate/drawing/markup-shape-hit-test.ts` | `7ea5734d99f` | verbatim (PAN-6040): import paths flattened |
| `src/dashboard/frontend/src/lib/markup/markup-shape-render.ts` | orca | `src/renderer/src/components/browser-pane/annotate/drawing/markup-shape-render.ts` | `7ea5734d99f` | verbatim (PAN-6040): import paths flattened |
| `src/lib/browser/design/grab-payload.ts` | orca | `src/main/browser/element-grab/browser-grab-payload.ts`<br>`src/shared/browser/element-grab/browser-grab-types.ts` | `7ea5734d99f` | adapted (PAN-6040): returns { page, target: BrowserElementContext }; page-world fields clamped; server document URL preferred; doc-preview and Kagi helpers dropped |
| `src/lib/browser/design/screenshot.ts` | orca + t3code | `apps/desktop/src/preview/Manager.ts`<br>`src/main/browser/element-grab/browser-grab-screenshot.ts` | `0ac6e29b50`, `7ea5734d99f` | adapted (PAN-6040): normalizeCaptureRect, out-of-view rule and capture retry onto Page.captureScreenshot clips; Orca padded crop; PNG-only downscale |
