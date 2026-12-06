/**
 * Per-tab mute and the audible indicator (PAN-6039 WI-10, D-13, FR-18). Chromium runs with
 * `--mute-audio`, so a streamed tab plays no sound anywhere; mute still stops the page's media
 * elements (and is what P14 will apply natively), persists in the restore list, and survives
 * reloads, restores and Memory Saver frees.
 *
 * A mute library runs in every document's `overdeck-chrome` world (page script cannot see it):
 * muting sets `muted = true` on every `<audio>`/`<video>`, on new ones (a `MutationObserver`)
 * and on any that starts playing (a capture `play` listener), keeping each element's own value
 * in a `WeakMap`; unmuting restores it, so an element the page muted stays muted. While the tab
 * is muted a second new-document script mutes each new document at its start. The probe's
 * `media` events set the snapshot's `audible`.
 *
 * Checkpoint CP-M: the isolated world can set `muted` on the page's media elements
 * (tab-audio.slow.test.ts); no main-world fallback is needed.
 */
import { Effect } from 'effect';

import { onProbeEvent } from './chrome-probe.js';
import { CHROME_PROBE_WORLD } from './chrome-probe-script.js';
import type { BrowserHostInternals, ServerTab, TabChromeFeature } from './host-types.js';

/** Defines `__overdeckMute(on)` once per document of the world. */
export const MUTE_LIBRARY = `(() => {
  if (globalThis.__overdeckMute) return;
  const originals = new WeakMap();
  let on = false;
  const muteOne = (element) => {
    if (!originals.has(element)) originals.set(element, element.muted);
    element.muted = true;
  };
  const media = () => document.querySelectorAll("audio, video");
  const observer = new MutationObserver((records) => {
    if (!on) return;
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof HTMLMediaElement) muteOne(node);
        else if (node instanceof Element) node.querySelectorAll("audio, video").forEach(muteOne);
      }
    }
  });
  document.addEventListener("play", (event) => {
    if (on && event.target instanceof HTMLMediaElement) muteOne(event.target);
  }, true);
  globalThis.__overdeckMute = (next) => {
    on = next;
    if (on) {
      media().forEach(muteOne);
      observer.observe(document, { childList: true, subtree: true });
    } else {
      observer.disconnect();
      for (const element of media()) {
        if (!originals.has(element)) continue;
        element.muted = originals.get(element);
        originals.delete(element);
      }
    }
    return on;
  };
})()`;

const muteCall = (on: boolean) => `${MUTE_LIBRARY}; globalThis.__overdeckMute(${on})`;

interface AudioState {
  /** The new-document script that mutes each new document, while the tab is muted. */
  mutedScript: string | null;
  stopMedia: (() => void) | null;
}

const states = new WeakMap<ServerTab, AudioState>();

const stateOf = (tab: ServerTab): AudioState => {
  let state = states.get(tab);
  if (!state) {
    state = { mutedScript: null, stopMedia: null };
    states.set(tab, state);
  }
  return state;
};

/** Runs the mute switch in the main frame's `overdeck-chrome` world. */
async function evaluateMute(tab: ServerTab, on: boolean): Promise<void> {
  const { frameTree } = (await tab.cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
  const world = (await tab.cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: CHROME_PROBE_WORLD })) as {
    executionContextId: number;
  };
  await tab.cdp.send('Runtime.evaluate', { expression: muteCall(on), contextId: world.executionContextId });
}

/** Mutes or unmutes the tab's page now and every document it loads next. */
export async function setTabMuted(tab: ServerTab, muted: boolean): Promise<void> {
  const state = stateOf(tab);
  if (muted && state.mutedScript === null) {
    const added = (await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: muteCall(true),
      worldName: CHROME_PROBE_WORLD,
    })) as { identifier?: string };
    state.mutedScript = added.identifier ?? null;
  } else if (!muted && state.mutedScript !== null) {
    const identifier = state.mutedScript;
    state.mutedScript = null;
    await tab.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
  tab.chrome.muted = muted;
  await evaluateMute(tab, muted);
}

const publishAudible = (tab: ServerTab, internals: BrowserHostInternals, audible: boolean) => {
  if (tab.chrome.audible === audible) return;
  tab.chrome.audible = audible;
  void Effect.runPromise(Effect.ignore(internals.manager.setChrome(tab.tabId, { audible })));
};

export const feature: TabChromeFeature = {
  install: async (tab, internals) => {
    const state = stateOf(tab);
    state.stopMedia = onProbeEvent(tab, 'media', ({ audible }) => publishAudible(tab, internals, audible));
    await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: MUTE_LIBRARY, worldName: CHROME_PROBE_WORLD, runImmediately: true });
    // A muted tab stays muted across a reload, a restore and a Memory Saver free.
    if (tab.chrome.muted) await setTabMuted(tab, true);
  },
  input: (tab, _viewer, message, internals) =>
    Effect.promise(async () => {
      if (message.type !== 'adjust' || message.muted === undefined) return false;
      await setTabMuted(tab, message.muted);
      await Effect.runPromise(Effect.ignore(internals.manager.setChrome(tab.tabId, { muted: message.muted })));
      internals.updateStored(tab.tabId, { chrome: { viewportSetting: tab.chrome.viewportSetting, muted: message.muted } });
      // `adjust` may carry other features' fields too, so every feature sees it.
      return false;
    }),
  dispose: (tab) => {
    states.get(tab)?.stopMedia?.();
    states.delete(tab);
  },
};
