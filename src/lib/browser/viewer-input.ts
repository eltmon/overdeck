// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * A viewer's input reaching its tab (PAN-6038, FR-3, PRD §6.4, D-8). Ports t3code's
 * `dispatchViewerInput` (ServerBrowser.ts lines 3427–3647), `releaseViewerInput` (3360–3380),
 * `editingCommand` and the input queueing of `attachViewer` (3882–3915).
 *
 * Only the controller's input reaches the page; `takeControl` is accepted from any operating
 * viewer. Every input joins the tab's session control on the `human` lane in arrival order;
 * hover moves and same-direction wheel ticks waiting in the queue merge into one. Mouse, wheel
 * and keys go through the viewer's own CDP session; navigation through the page.
 *
 * Adaptations: no desktop view, copy-read or viewport presets; `resize` is Fill only
 * (D-8): clamped to the contract's viewport bounds and recorded in the tab snapshot and the
 * restore list. History and reload use the host's own steps, so restored history (P1) applies.
 *
 * PAN-6039 (P3): the chrome inputs go to chrome-input.ts. `adjust` from any operating viewer
 * runs at once, outside the queue; the other chrome inputs are the controller's and join the
 * `human` lane like page input.
 *
 * PAN-6051 (P15): the controller's `probe` (is the point under a tap editable?) is answered at
 * once, outside the queue, by editable-probe.ts, to that viewer only.
 */
import {
  BROWSER_STREAM_TEXT_LIMIT,
  BROWSER_VIEWPORT_MAX_AREA,
  BROWSER_VIEWPORT_MAX_DIMENSION,
  BROWSER_VIEWPORT_MIN_DIMENSION,
  type BrowserStreamInput,
  type BrowserViewportSize,
} from '@overdeck/contracts';
import { Effect } from 'effect';

import { dispatchChromeInput, isChromeInput } from './chrome-input.js';
import { handleDesignInput, isDesignInput, refuseDesignStart } from './design/design-session.js';
import { settleOnAuth } from './document-fetch.js';
import { answerDashboardHandoff } from './dashboard-handoff.js';
import { answerProbe } from './editable-probe.js';
import { answerExternalApp } from './external-app.js';
import type { BrowserHostInternals, ServerTab, ViewerState } from './host-types.js';
import { resolveDialog } from './page-dialogs.js';
import { resizeToFill } from './tab-viewport.js';
import { normalizePreviewUrl } from './preview-url.js';
import { grantDocumentExit } from './documents/document-exit.js';
import { recordViewerInput } from './captures/tab-recording.js';
import { chooseSelectOption, guardSelectPress, offerSelectMenu, releaseSelectHandle, stopSelectGuard } from './select-menu.js';
import { releaseControl, takeControl, withdrawSelectMenu } from './tab-control.js';
import { NAVIGATION_TIMEOUT_MS, report, reportLoaded } from './tab-page.js';

const VIEWER_NAVIGATION_OPTIONS = { waitUntil: 'commit', timeout: NAVIGATION_TIMEOUT_MS } as const;

/** The host steps viewer input uses; they run unqueued because the input already holds the lane. */
export interface ViewerInputDeps {
  /** The chrome features (PAN-6039) receive the host internals with their inputs. */
  readonly internals: BrowserHostInternals;
  readonly goHistory: (tab: ServerTab, delta: -1 | 1) => Promise<void>;
  readonly reload: (tab: ServerTab, options: { readonly ignoreCache: boolean }) => Promise<void>;
}

type Input<T extends BrowserStreamInput['type']> = Extract<BrowserStreamInput, { readonly type: T }>;

const noop = () => undefined;

// Linux/headless Chromium needs commands for Cmd editing shortcuts and Ctrl copy/cut.
const editingCommand = (key: string, modifiers: number) => {
  const modifier = modifiers & 0b0111;
  if (modifier !== 2 && modifier !== 4) return null;
  const lower = key.toLowerCase();
  const command =
    lower === 'c'
      ? 'copy'
      : lower === 'x'
        ? 'cut'
        : modifier !== 4
          ? null
          : lower === 'a'
            ? 'selectAll'
            : lower === 'z'
              ? modifiers & 8
                ? 'redo'
                : 'undo'
              : null;
  return command ? { commands: [command] } : null;
};

/** D-8: the controller's pane size, clamped to the contract's viewport bounds. */
export const clampFillViewport = (width: number, height: number): BrowserViewportSize => {
  const clamp = (value: number) =>
    Math.min(BROWSER_VIEWPORT_MAX_DIMENSION, Math.max(BROWSER_VIEWPORT_MIN_DIMENSION, Math.round(value)));
  const clampedWidth = clamp(width);
  let clampedHeight = clamp(height);
  if (clampedWidth * clampedHeight > BROWSER_VIEWPORT_MAX_AREA) {
    clampedHeight = Math.max(BROWSER_VIEWPORT_MIN_DIMENSION, Math.floor(BROWSER_VIEWPORT_MAX_AREA / clampedWidth));
  }
  return { width: clampedWidth, height: clampedHeight };
};

/** Lifts every key and button the viewer still holds, so a handoff leaves nothing pressed. */
export const releaseViewerInput = async (viewer: ViewerState) => {
  for (const { key, code } of viewer.pressedKeys.values()) {
    await viewer.session.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code }).catch(noop);
  }
  viewer.pressedKeys.clear();
  for (const [button, point] of viewer.pressedButtons) {
    await viewer.session
      .send('Input.dispatchMouseEvent', { type: 'mouseReleased', button, ...point, buttons: 0, clickCount: 1 })
      .catch(noop);
  }
  viewer.pressedButtons.clear();
  const press = viewer.selectPress;
  viewer.selectPress = null;
  if (press) releaseSelectHandle(viewer, viewer.session, press);
  withdrawSelectMenu(viewer);
};

/** PAN-6039 D-6: the size goes through tab-viewport.ts, which ignores it unless the setting is Fill. */
const resizeTab = async (tab: ServerTab, message: Input<'resize'>, deps: ViewerInputDeps) => {
  const size = await resizeToFill(tab, clampFillViewport(message.width, message.height));
  if (size === null) return;
  await Effect.runPromise(Effect.ignore(deps.internals.manager.resize({ tabId: tab.tabId, viewport: size })));
  deps.internals.updateStored(tab.tabId, { viewport: size });
};

/** Stopping a committed document need not emit Playwright's load or requestfailed events. */
const settleStoppedNavigation = (tab: ServerTab, generation: number, deps: ViewerInputDeps) => {
  if (tab.navigationGeneration !== generation || !tab.loading) return;
  tab.loading = false;
  if (tab.page.url() === 'about:blank') report(deps.internals, tab, { _tag: 'Idle' });
  else void reportLoaded(deps.internals, tab);
};

/** Sends one input to the page. The caller holds the tab's `human` lane. */
export const dispatchViewerInput = async (
  tab: ServerTab,
  viewer: ViewerState,
  message: BrowserStreamInput,
  deps: ViewerInputDeps,
): Promise<void> => {
  const session = viewer.session;
  switch (message.type) {
    case 'mouse': {
      const left = message.button === 'left';
      // WI-7: a left press on a dropdown select is guarded so its native popup never opens.
      if (left && message.action === 'down') {
        const stale = viewer.selectPress;
        viewer.selectPress = null;
        if (stale) releaseSelectHandle(viewer, session, stale);
        // PAN-6040: under the Design Mode overlay a press selects; it never opens a menu.
        if (!tab.dialog && !tab.design?.active) {
          viewer.selectPress = await guardSelectPress(session, message.x, message.y).catch(() => null);
        }
      }
      const guarded = left && message.action === 'down' ? viewer.selectPress : null;
      const type = message.action === 'down' ? 'mousePressed' : message.action === 'up' ? 'mouseReleased' : 'mouseMoved';
      // PAN-6219 (D-6): stamped before the release, because Chromium raises the click (and the
      // dashboard hand-off script reports it) while it processes this input.
      if (left && message.action === 'up') viewer.activatedAt = Date.now();
      try {
        await session.send('Input.dispatchMouseEvent', {
          type,
          x: message.x,
          y: message.y,
          button: message.button,
          buttons: message.buttons,
          clickCount: message.clickCount,
          modifiers: message.modifiers,
        });
      } finally {
        if (guarded) await stopSelectGuard(session, guarded);
      }
      // PAN-6052 (D-7): the person's cursor and press ring in the tab's recording; never awaited.
      recordViewerInput(tab, message);
      if (message.button !== 'none') {
        if (message.action === 'down') viewer.pressedButtons.set(message.button, { x: message.x, y: message.y });
        if (message.action === 'down' && message.button === 'right') viewer.contextPoint = { x: message.x, y: message.y };
        else if (message.action === 'up') viewer.pressedButtons.delete(message.button);
      }
      const press = left && message.action === 'up' ? viewer.selectPress : null;
      if (press) {
        viewer.selectPress = null;
        await offerSelectMenu(viewer, press);
        releaseSelectHandle(viewer, session, press);
      }
      return;
    }
    case 'wheel':
      viewer.scrolledAt = Date.now();
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: message.x,
        y: message.y,
        deltaX: message.deltaX,
        deltaY: message.deltaY,
        modifiers: message.modifiers,
      });
      return;
    case 'key': {
      const { key, code, modifiers } = message;
      if (message.action === 'up') {
        await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers });
        viewer.pressedKeys.delete(code || key);
        return;
      }
      const text = message.text;
      // PAN-6219 (D-6): Enter on a focused link raises its click while Chromium handles this key-down.
      if (key === 'Enter') viewer.activatedAt = Date.now();
      await session.send('Input.dispatchKeyEvent', {
        type: text ? 'keyDown' : 'rawKeyDown',
        key,
        code,
        modifiers,
        ...(text ? { text, unmodifiedText: text } : {}),
        ...editingCommand(key, modifiers),
        windowsVirtualKeyCode: message.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0),
      });
      recordViewerInput(tab, message);
      viewer.pressedKeys.set(code || key, { key, code });
      return;
    }
    case 'text':
      await session.send('Input.insertText', { text: message.text.slice(0, BROWSER_STREAM_TEXT_LIMIT) });
      return;
    case 'resize':
      await resizeTab(tab, message, deps);
      return;
    // A stalled navigation must not block a corrected URL or further viewer input.
    case 'navigate': {
      let url: string;
      try {
        url = normalizePreviewUrl(message.url);
      } catch {
        return;
      }
      tab.pendingInitialRequestUrl = null;
      grantDocumentExit(tab);
      tab.control.trackUntilHandoff(settleOnAuth(tab, () => tab.page.goto(url, VIEWER_NAVIGATION_OPTIONS)).catch(noop));
      return;
    }
    case 'history':
      tab.pendingInitialRequestUrl = null;
      tab.control.trackUntilHandoff(deps.goHistory(tab, message.delta).catch(noop));
      return;
    case 'reload':
      tab.pendingInitialRequestUrl = null;
      tab.control.trackUntilHandoff(deps.reload(tab, { ignoreCache: message.ignoreCache === true }).catch(noop));
      return;
    case 'stopLoading': {
      const generation = tab.navigationGeneration;
      await session.send('Page.stopLoading');
      settleStoppedNavigation(tab, generation, deps);
      return;
    }
    case 'selectMenu':
      await chooseSelectOption(viewer, message.id, message.index);
      return;
    default:
      return;
  }
};

/**
 * Handles one decoded viewer message: control changes at once, page input in arrival order on
 * the `human` lane. Input from a viewer that does not control the tab is dropped.
 */
export const handleViewerInput = async (
  tab: ServerTab,
  viewer: ViewerState,
  message: BrowserStreamInput,
  deps: ViewerInputDeps,
): Promise<void> => {
  // PAN-6040 (FR-15): a viewer that cannot use Design Mode is told why.
  if (message.type === 'designStart' && (!viewer.canOperate || tab.control.controller !== viewer.id)) {
    return refuseDesignStart(viewer);
  }
  if (!viewer.canOperate) return;
  if (message.type === 'takeControl') return takeControl(tab, viewer);
  // PAN-6039: viewport, zoom, appearance and mute are any operating viewer's, and wait for no page input.
  if (message.type === 'adjust') return Effect.runPromise(dispatchChromeInput(tab, viewer, message, deps.internals));
  if (tab.control.controller !== viewer.id) return;
  if (message.type === 'releaseControl') return releaseControl(tab, viewer, () => releaseViewerInput(viewer));
  if (message.type === 'ack') return;
  // PAN-6051 D-6: a read that must answer before the finger lifts, so it never waits in the queue.
  if (message.type === 'probe') return answerProbe(viewer, message);
  if (message.type === 'externalApp') return answerExternalApp(tab, message.id);
  if (message.type === 'dashboardHandoff') return answerDashboardHandoff(tab, viewer, message.id);
  // Answered at once, not queued: queued input may itself be waiting on this dialog.
  if (message.type === 'dialog') {
    return resolveDialog(tab, {
      accept: message.accept,
      promptText: message.promptText,
      authChallengeId: message.authChallengeId,
      username: message.username,
      password: message.password,
    });
  }
  if (isChromeInput(message)) {
    return tab.control.human(viewer.id, () => Effect.runPromise(dispatchChromeInput(tab, viewer, message, deps.internals)));
  }
  // PAN-6040 (NFR-2): Design Mode commands join the same lane as the viewer's clicks.
  if (isDesignInput(message)) {
    return tab.control.human(viewer.id, () => handleDesignInput(tab, viewer, message, deps.internals.warn));
  }
  const dispatch = (input: BrowserStreamInput) => dispatchViewerInput(tab, viewer, input, deps);
  if (message.type === 'mouse' && message.action === 'move' && message.button === 'none' && message.buttons === 0) {
    return tab.control.humanLatest(viewer.id, `hover:${message.modifiers}`, message, dispatch);
  }
  if (message.type === 'wheel') {
    // A reversal stays separate so scrolling clamped at an edge behaves as if unmerged.
    return tab.control.humanLatest<Input<'wheel'>>(
      viewer.id,
      `wheel:${message.x}:${message.y}:${message.modifiers}:${Math.sign(message.deltaX)}:${Math.sign(message.deltaY)}`,
      message,
      dispatch,
      (waiting, next) => ({ ...next, deltaX: waiting.deltaX + next.deltaX, deltaY: waiting.deltaY + next.deltaY }),
    );
  }
  return tab.control.human(viewer.id, () => dispatch(message));
};
